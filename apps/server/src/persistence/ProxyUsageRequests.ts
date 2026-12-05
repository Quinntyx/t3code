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
  ThreadId,
  type UsageTokenTotals,
} from "@t3tools/contracts";

import type { ProxyUsageRow } from "../usage/proxyUsage.ts";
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
  readonly sourceId: string;
  readonly cursor: ProxyUsageCursor;
  readonly rows: ReadonlyArray<ProxyUsageRow & { readonly seq: number }>;
}

const StoredRow = Schema.Struct({
  threadId: ThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  agentId: Schema.NullOr(Schema.String),
  startedAtMs: Schema.Int,
  finishedAtMs: Schema.Int,
  uncachedInputTokens: Schema.Int,
  cachedInputTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  outputTokens: Schema.Int,
  reasoningTokens: Schema.Int,
});

export class ProxyUsageRequestsRepository extends Context.Service<
  ProxyUsageRequestsRepository,
  {
    readonly cursor: (
      sourceId: string,
    ) => Effect.Effect<ProxyUsageCursor | null, ProxyUsageRequestsRepositoryError>;
    /** Stores a page and advances its source's cursor together, so a crash replays the page. */
    readonly savePage: (
      page: ProxyUsagePage,
    ) => Effect.Effect<void, ProxyUsageRequestsRepositoryError>;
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
    execute: (sourceId) => sql`
      SELECT ledger_id AS "ledgerId", cursor AS "cursor"
      FROM proxy_usage_cursors
      WHERE source_id = ${sourceId}
    `,
  });

  const readRows = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: StoredRow,
    execute: (threadIds) => sql`
      SELECT
        thread_id AS "threadId",
        driver AS "driver",
        provider_instance_id AS "providerInstanceId",
        model AS "model",
        agent_id AS "agentId",
        started_at_ms AS "startedAtMs",
        finished_at_ms AS "finishedAtMs",
        uncached_input_tokens AS "uncachedInputTokens",
        cached_input_tokens AS "cachedInputTokens",
        cache_creation_tokens AS "cacheCreationTokens",
        output_tokens AS "outputTokens",
        reasoning_tokens AS "reasoningTokens"
      FROM proxy_usage_requests
      WHERE ${sql.in("thread_id", threadIds)}
      ORDER BY started_at_ms
    `,
  });

  return ProxyUsageRequestsRepository.of({
    cursor: Effect.fn("ProxyUsageRequestsRepository.cursor")(function (sourceId) {
      return readCursor(sourceId).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(toSqlOrDecodeError("readProxyUsageCursor")),
      );
    }),

    savePage: Effect.fn("ProxyUsageRequestsRepository.savePage")(function ({
      sourceId,
      cursor,
      rows,
    }) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Effect.forEach(
              rows,
              (row) => sql`
                INSERT OR IGNORE INTO proxy_usage_requests (
                  source_id, ledger_id, seq, thread_id, driver, provider_instance_id, model,
                  agent_id, started_at_ms, finished_at_ms, uncached_input_tokens,
                  cached_input_tokens, cache_creation_tokens, output_tokens, reasoning_tokens
                )
                VALUES (
                  ${sourceId}, ${cursor.ledgerId}, ${row.seq}, ${row.threadId}, ${row.driver},
                  ${row.providerInstanceId}, ${row.model}, ${row.agentId}, ${row.startedAtMs},
                  ${row.finishedAtMs}, ${row.totals.uncachedInputTokens},
                  ${row.totals.cachedInputTokens}, ${row.totals.cacheCreationTokens},
                  ${row.totals.outputTokens}, ${row.totals.reasoningTokens}
                )
              `,
              { discard: true },
            );
            yield* sql`
              INSERT INTO proxy_usage_cursors (source_id, ledger_id, cursor)
              VALUES (${sourceId}, ${cursor.ledgerId}, ${cursor.cursor})
              ON CONFLICT (source_id) DO UPDATE SET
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
              uncachedInputTokens,
              cachedInputTokens,
              cacheCreationTokens,
              outputTokens,
              reasoningTokens,
              ...row
            }): ProxyUsageRow => ({
              ...row,
              totals: {
                uncachedInputTokens,
                cachedInputTokens,
                cacheCreationTokens,
                outputTokens,
                reasoningTokens,
              } satisfies UsageTokenTotals,
            }),
          ),
        ),
        Effect.mapError(toSqlOrDecodeError("readProxyUsageRows")),
      );
    }),
  });
});

export const layer = Layer.effect(ProxyUsageRequestsRepository, make);
