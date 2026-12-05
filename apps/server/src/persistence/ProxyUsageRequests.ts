import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import type { ProxyUsageRecord, ProxyUsageRow } from "../usage/proxyUsage.ts";
import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type ProxyUsageRequestsRepositoryError,
} from "./Errors.ts";

/** A hub as configured; a changed URL starts its own cursor. */
export interface ProxyUsageSource {
  readonly sourceId: string;
  readonly url: string;
}

export const ProxyUsageImportState = Schema.Struct({
  ledgerId: Schema.String,
  cursor: Schema.Int,
  /** T3 time at which the last import that reached the end of the hub's ledger began. */
  drainedAtMs: Schema.NullOr(Schema.Int),
});
export type ProxyUsageImportState = typeof ProxyUsageImportState.Type;

export const ProxyUsageGap = Schema.Struct({ fromMs: Schema.Int, toMs: Schema.Int });
export type ProxyUsageGap = typeof ProxyUsageGap.Type;

export interface ProxyUsagePage {
  readonly source: ProxyUsageSource;
  readonly ledgerId: string;
  readonly cursor: number;
  readonly records: ReadonlyArray<ProxyUsageRecord>;
  /** Set when this page reached the end of the hub's ledger. */
  readonly drainedAtMs?: number;
  /** Rows the hub dropped before T3 imported them, as a span of T3 time. */
  readonly gap?: ProxyUsageGap;
}

const MINUTE_MS = 60_000;

const AggregatedRow = Schema.Struct({
  threadId: ThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  delegate: Schema.Int,
  serviceTier: Schema.NullOr(Schema.String),
  startedAtMs: Schema.Int,
  finishedAtMs: Schema.Int,
  uncachedInputTokens: Schema.Int,
  cachedInputTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  outputTokens: Schema.Int,
  reasoningTokens: Schema.Int,
  incomplete: Schema.Int,
});

export class ProxyUsageRequestsRepository extends Context.Service<
  ProxyUsageRequestsRepository,
  {
    readonly importState: (
      source: ProxyUsageSource,
    ) => Effect.Effect<ProxyUsageImportState | null, ProxyUsageRequestsRepositoryError>;
    readonly gaps: (
      sourceId: string,
    ) => Effect.Effect<ReadonlyArray<ProxyUsageGap>, ProxyUsageRequestsRepositoryError>;
    /** Stores a page and advances its source's cursor together, so a crash replays the page. */
    readonly savePage: (
      page: ProxyUsagePage,
    ) => Effect.Effect<void, ProxyUsageRequestsRepositoryError>;
    /** Requests summed per thread, model and minute, so a read stays small however many ran. */
    readonly rowsForThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ProxyUsageRow>, ProxyUsageRequestsRepositoryError>;
  }
>()("t3/persistence/ProxyUsageRequests/ProxyUsageRequestsRepository") {}

function toSqlOrDecodeError(operation: string) {
  return (cause: unknown): ProxyUsageRequestsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readImportState = SqlSchema.findAll({
    Request: Schema.Struct({ sourceId: Schema.String, url: Schema.String }),
    Result: ProxyUsageImportState,
    execute: ({ sourceId, url }) => sql`
      SELECT ledger_id AS "ledgerId", cursor AS "cursor", drained_at_ms AS "drainedAtMs"
      FROM proxy_usage_cursors
      WHERE source_id = ${sourceId} AND url = ${url}
    `,
  });

  const readGaps = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProxyUsageGap,
    execute: (sourceId) => sql`
      SELECT from_ms AS "fromMs", to_ms AS "toMs"
      FROM proxy_usage_gaps
      WHERE source_id = ${sourceId}
    `,
  });

  // Unclassified tokens are left out of every price-bearing total and flag the row instead.
  const readRows = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: AggregatedRow,
    execute: (threadIds) => sql`
      SELECT
        thread_id AS "threadId",
        driver AS "driver",
        provider_instance_id AS "providerInstanceId",
        COALESCE(response_model, model) AS "model",
        agent_id IS NOT NULL AS "delegate",
        COALESCE(response_service_tier, service_tier) AS "serviceTier",
        MIN(started_at_ms) AS "startedAtMs",
        MAX(finished_at_ms) AS "finishedAtMs",
        SUM(input_uncached_tokens) AS "uncachedInputTokens",
        SUM(cache_read_tokens) AS "cachedInputTokens",
        SUM(cache_write_tokens) AS "cacheCreationTokens",
        SUM(output_tokens) AS "outputTokens",
        SUM(MIN(reasoning_tokens, output_tokens)) AS "reasoningTokens",
        MAX(unclassified_tokens > 0 OR quality <> 'complete') AS "incomplete"
      FROM proxy_usage_requests
      WHERE ${sql.in("thread_id", threadIds)}
      GROUP BY
        thread_id,
        driver,
        provider_instance_id,
        COALESCE(response_model, model),
        agent_id IS NOT NULL,
        COALESCE(response_service_tier, service_tier),
        CAST(started_at_ms / ${MINUTE_MS} AS INTEGER)
    `,
  });

  return ProxyUsageRequestsRepository.of({
    importState: Effect.fn("ProxyUsageRequestsRepository.importState")(function (source) {
      return readImportState(source).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(toSqlOrDecodeError("readProxyUsageImportState")),
      );
    }),

    gaps: Effect.fn("ProxyUsageRequestsRepository.gaps")(function (sourceId) {
      return readGaps(sourceId).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(toSqlOrDecodeError("readProxyUsageGaps")),
      );
    }),

    savePage: Effect.fn("ProxyUsageRequestsRepository.savePage")(function (page) {
      const { source, ledgerId, cursor, records } = page;
      return sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Effect.forEach(
              records,
              ({ request, ...record }) => sql`
                INSERT OR IGNORE INTO proxy_usage_requests (
                  ledger_id, seq, request_id, thread_id, driver, provider_instance_id, model,
                  response_model, response_id, service_tier, response_service_tier, agent_id,
                  parent_agent_id, failed, started_at_ms, finished_at_ms, quality,
                  input_uncached_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
                  reasoning_tokens, unclassified_tokens
                )
                VALUES (
                  ${record.ledgerId}, ${record.seq}, ${request.request_id}, ${record.threadId},
                  ${record.driver}, ${record.providerInstanceId}, ${request.model},
                  ${request.response_model}, ${request.response_id}, ${request.service_tier},
                  ${request.response_service_tier}, ${request.agent_id},
                  ${request.parent_agent_id}, ${request.failed ? 1 : 0}, ${record.startedAtMs},
                  ${record.finishedAtMs}, ${request.tokens.quality},
                  ${request.tokens.input_uncached}, ${request.tokens.cache_read},
                  ${request.tokens.cache_write}, ${request.tokens.output},
                  ${request.tokens.reasoning}, ${request.tokens.unclassified}
                )
              `,
              { discard: true },
            );
            if (page.gap !== undefined) {
              yield* sql`
                INSERT INTO proxy_usage_gaps (source_id, from_ms, to_ms)
                VALUES (${source.sourceId}, ${page.gap.fromMs}, ${page.gap.toMs})
              `;
            }
            yield* sql`
              INSERT INTO proxy_usage_cursors (source_id, url, ledger_id, cursor, drained_at_ms)
              VALUES (
                ${source.sourceId}, ${source.url}, ${ledgerId}, ${cursor},
                ${page.drainedAtMs ?? null}
              )
              ON CONFLICT (source_id, url) DO UPDATE SET
                ledger_id = excluded.ledger_id,
                cursor = excluded.cursor,
                drained_at_ms = COALESCE(excluded.drained_at_ms, proxy_usage_cursors.drained_at_ms)
            `;
          }),
        )
        .pipe(Effect.mapError(toSqlOrDecodeError("saveProxyUsagePage")));
    }),

    rowsForThreads: Effect.fn("ProxyUsageRequestsRepository.rowsForThreads")(function (threadIds) {
      if (threadIds.length === 0) return Effect.succeed([]);
      return readRows(threadIds).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) =>
          rows.map(
            ({
              delegate,
              incomplete,
              uncachedInputTokens,
              cachedInputTokens,
              cacheCreationTokens,
              outputTokens,
              reasoningTokens,
              ...row
            }): ProxyUsageRow => ({
              ...row,
              delegate: delegate === 1,
              incomplete: incomplete === 1,
              totals: {
                uncachedInputTokens,
                cachedInputTokens,
                cacheCreationTokens,
                outputTokens,
                reasoningTokens,
              },
            }),
          ),
        ),
        Effect.mapError(toSqlOrDecodeError("readProxyUsageRows")),
      );
    }),
  });
});

export const layer = Layer.effect(ProxyUsageRequestsRepository, make);
