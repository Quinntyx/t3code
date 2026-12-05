import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";

import type {
  ProxyUsageObservation,
  ProxyUsageRecord,
  ProxyUsageRow,
  ProxyUsageTurnCoverage,
} from "../usage/proxyUsage.ts";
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

export interface ProxyUsagePage {
  readonly source: ProxyUsageSource;
  readonly ledgerId: string;
  readonly cursor: number;
  readonly records: ReadonlyArray<ProxyUsageRecord>;
  /** Set when this page reached the end of the hub's ledger. */
  readonly drainedAtMs?: number;
}

const StoredRow = Schema.Struct({
  threadId: ThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  model: Schema.String,
  delegate: Schema.Int,
  startedAtMs: Schema.Int,
  finishedAtMs: Schema.Int,
  uncachedInputTokens: Schema.Int,
  cachedInputTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  outputTokens: Schema.Int,
  reasoningTokens: Schema.Int,
  incomplete: Schema.Int,
});

const StoredCoverage = Schema.Struct({
  providerTurnId: ProviderTurnId,
  sourceId: Schema.String,
  observed: Schema.Int,
  matched: Schema.Int,
});

export class ProxyUsageRequestsRepository extends Context.Service<
  ProxyUsageRequestsRepository,
  {
    readonly importState: (
      source: ProxyUsageSource,
    ) => Effect.Effect<ProxyUsageImportState | null, ProxyUsageRequestsRepositoryError>;
    /** Stores a page and advances its source's cursor together, so a crash replays the page. */
    readonly savePage: (
      page: ProxyUsagePage,
    ) => Effect.Effect<void, ProxyUsageRequestsRepositoryError>;
    readonly observe: (
      observations: ReadonlyArray<ProxyUsageObservation>,
    ) => Effect.Effect<void, ProxyUsageRequestsRepositoryError>;
    /** Each stored request of the threads, with the turn whose response it is, when known. */
    readonly rowsForThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ProxyUsageRow>, ProxyUsageRequestsRepositoryError>;
    readonly coverageForThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ProxyUsageTurnCoverage>, ProxyUsageRequestsRepositoryError>;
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

  // Unclassified tokens are left out of every price-bearing total and flag the row instead.
  const readRows = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: StoredRow,
    execute: (threadIds) => sql`
      SELECT
        requests.thread_id AS "threadId",
        requests.driver AS "driver",
        requests.provider_instance_id AS "providerInstanceId",
        responses.provider_turn_id AS "providerTurnId",
        COALESCE(requests.response_model, requests.model) AS "model",
        requests.agent_id IS NOT NULL AS "delegate",
        requests.started_at_ms AS "startedAtMs",
        requests.finished_at_ms AS "finishedAtMs",
        requests.input_uncached_tokens AS "uncachedInputTokens",
        requests.cache_read_tokens AS "cachedInputTokens",
        requests.cache_write_tokens AS "cacheCreationTokens",
        requests.output_tokens AS "outputTokens",
        MIN(requests.reasoning_tokens, requests.output_tokens) AS "reasoningTokens",
        requests.unclassified_tokens > 0 OR requests.quality <> 'complete' AS "incomplete"
      FROM proxy_usage_requests AS requests
      LEFT JOIN proxy_usage_responses AS responses
        ON responses.response_id = requests.response_id
      WHERE ${sql.in("requests.thread_id", threadIds)}
    `,
  });

  const readCoverage = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: StoredCoverage,
    execute: (threadIds) => sql`
      SELECT
        responses.provider_turn_id AS "providerTurnId",
        MIN(responses.source_id) AS "sourceId",
        COUNT(*) AS "observed",
        COUNT(
          CASE WHEN EXISTS (
            SELECT 1 FROM proxy_usage_requests AS requests
            WHERE requests.response_id = responses.response_id
          ) THEN 1 END
        ) AS "matched"
      FROM proxy_usage_responses AS responses
      WHERE ${sql.in("responses.thread_id", threadIds)}
      GROUP BY responses.provider_turn_id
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

    observe: Effect.fn("ProxyUsageRequestsRepository.observe")(function (observations) {
      return sql
        .withTransaction(
          Effect.forEach(
            observations,
            (observation) => sql`
              INSERT OR IGNORE INTO proxy_usage_responses (
                response_id, thread_id, provider_turn_id, source_id
              )
              VALUES (
                ${observation.responseId}, ${observation.threadId},
                ${observation.providerTurnId}, ${observation.sourceId}
              )
            `,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(toSqlOrDecodeError("saveProxyUsageObservations")));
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

    coverageForThreads: Effect.fn("ProxyUsageRequestsRepository.coverageForThreads")(
      function (threadIds) {
        if (threadIds.length === 0) return Effect.succeed([]);
        return readCoverage(threadIds).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(toSqlOrDecodeError("readProxyUsageCoverage")),
        );
      },
    ),
  });
});

export const layer = Layer.effect(ProxyUsageRequestsRepository, make);
