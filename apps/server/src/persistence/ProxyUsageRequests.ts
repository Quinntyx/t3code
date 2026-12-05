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

export const ProxyUsageCursor = Schema.Struct({
  ledgerId: Schema.String,
  cursor: Schema.Int,
});
export type ProxyUsageCursor = typeof ProxyUsageCursor.Type;

export interface ProxyUsagePage {
  /** The hub as configured; a changed URL starts its own cursor. */
  readonly sourceKey: string;
  readonly cursor: ProxyUsageCursor;
  readonly records: ReadonlyArray<ProxyUsageRecord>;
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
    readonly cursor: (
      sourceKey: string,
    ) => Effect.Effect<ProxyUsageCursor | null, ProxyUsageRequestsRepositoryError>;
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

  const readCursor = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProxyUsageCursor,
    execute: (sourceKey) => sql`
      SELECT ledger_id AS "ledgerId", cursor AS "cursor"
      FROM proxy_usage_cursors
      WHERE source_key = ${sourceKey}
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
        started_at_ms / ${MINUTE_MS}
    `,
  });

  return ProxyUsageRequestsRepository.of({
    cursor: Effect.fn("ProxyUsageRequestsRepository.cursor")(function (sourceKey) {
      return readCursor(sourceKey).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(toSqlOrDecodeError("readProxyUsageCursor")),
      );
    }),

    savePage: Effect.fn("ProxyUsageRequestsRepository.savePage")(function ({
      sourceKey,
      cursor,
      records,
    }) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Effect.forEach(
              records,
              ({ request, ...record }) => sql`
                INSERT OR IGNORE INTO proxy_usage_requests (
                  ledger_id, seq, request_id, tag, thread_id, driver, provider_instance_id,
                  model, response_model, response_id, service_tier, response_service_tier,
                  agent_id, parent_agent_id, failed, started_at_ms, finished_at_ms, quality,
                  input_uncached_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
                  reasoning_tokens, unclassified_tokens
                )
                VALUES (
                  ${record.ledgerId}, ${record.seq}, ${request.request_id}, ${request.tag},
                  ${record.threadId}, ${record.driver}, ${record.providerInstanceId},
                  ${request.model}, ${request.response_model}, ${request.response_id},
                  ${request.service_tier}, ${request.response_service_tier},
                  ${request.agent_id}, ${request.parent_agent_id}, ${request.failed ? 1 : 0},
                  ${record.startedAtMs}, ${record.finishedAtMs}, ${request.tokens.quality},
                  ${request.tokens.input_uncached}, ${request.tokens.cache_read},
                  ${request.tokens.cache_write}, ${request.tokens.output},
                  ${request.tokens.reasoning}, ${request.tokens.unclassified}
                )
              `,
              { discard: true },
            );
            yield* sql`
              INSERT INTO proxy_usage_cursors (source_key, ledger_id, cursor)
              VALUES (${sourceKey}, ${cursor.ledgerId}, ${cursor.cursor})
              ON CONFLICT (source_key) DO UPDATE SET
                ledger_id = excluded.ledger_id,
                cursor = excluded.cursor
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
