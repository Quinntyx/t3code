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
  source: Schema.Literals(["hub", "claude"]),
  threadId: ThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  model: Schema.String,
  delegate: Schema.Int,
  startedAtMs: Schema.NullOr(Schema.Int),
  finishedAtMs: Schema.NullOr(Schema.Int),
  uncachedInputTokens: Schema.Int,
  cachedInputTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  outputTokens: Schema.Int,
  reasoningTokens: Schema.Int,
  incomplete: Schema.Int,
  unidentified: Schema.Int,
  sourceId: Schema.NullOr(Schema.String),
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
    /**
     * In one snapshot: every hub row of the threads, linked to the turn that saw its response, and
     * Claude's own figures for each seen response that has no hub row yet, with its hub.
     */
    readonly usageForThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<
      ReadonlyArray<ProxyUsageRow & { readonly sourceId: string | null }>,
      ProxyUsageRequestsRepositoryError
    >;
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
  const readUsage = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: StoredRow,
    execute: (threadIds) => sql`
      SELECT
        'hub' AS "source",
        requests.thread_id AS "threadId",
        requests.driver AS "driver",
        requests.provider_instance_id AS "providerInstanceId",
        responses.provider_turn_id AS "providerTurnId",
        COALESCE(responses.model, requests.response_model, requests.model) AS "model",
        requests.agent_id IS NOT NULL AS "delegate",
        requests.started_at_ms AS "startedAtMs",
        requests.finished_at_ms AS "finishedAtMs",
        requests.input_uncached_tokens AS "uncachedInputTokens",
        requests.cache_read_tokens AS "cachedInputTokens",
        requests.cache_write_tokens AS "cacheCreationTokens",
        requests.output_tokens AS "outputTokens",
        MIN(requests.reasoning_tokens, requests.output_tokens) AS "reasoningTokens",
        requests.unclassified_tokens > 0 OR requests.quality <> 'complete' AS "incomplete",
        requests.response_id IS NULL AS "unidentified",
        NULL AS "sourceId"
      FROM proxy_usage_requests AS requests
      LEFT JOIN proxy_usage_responses AS responses
        ON responses.thread_id = requests.thread_id
        AND responses.response_id = requests.response_id
      WHERE ${sql.in("requests.thread_id", threadIds)}
      UNION ALL
      SELECT
        'claude',
        responses.thread_id,
        responses.driver,
        responses.provider_instance_id,
        responses.provider_turn_id,
        responses.model,
        responses.delegate,
        NULL,
        NULL,
        MAX(
          responses.input_tokens
            - responses.cached_input_tokens
            - responses.cache_creation_tokens,
          0
        ),
        responses.cached_input_tokens,
        responses.cache_creation_tokens,
        responses.output_tokens,
        MIN(responses.reasoning_tokens, responses.output_tokens),
        0,
        0,
        responses.source_id
      FROM proxy_usage_responses AS responses
      WHERE ${sql.in("responses.thread_id", threadIds)}
        AND NOT EXISTS (
          SELECT 1 FROM proxy_usage_requests AS requests
          WHERE requests.thread_id = responses.thread_id
            AND requests.response_id = responses.response_id
        )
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
                  ${record.ledgerId}, ${record.seq}, ${request.request_id ?? ""}, ${record.threadId},
                  ${record.driver}, ${record.providerInstanceId}, ${request.model ?? record.model},
                  ${request.response_model}, ${record.responseId}, ${request.service_tier},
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
                -- A recreated ledger has drained nothing yet.
                drained_at_ms = CASE
                  WHEN excluded.ledger_id <> proxy_usage_cursors.ledger_id
                    THEN excluded.drained_at_ms
                  ELSE COALESCE(excluded.drained_at_ms, proxy_usage_cursors.drained_at_ms)
                END
            `;
          }),
        )
        .pipe(Effect.mapError(toSqlOrDecodeError("saveProxyUsagePage")));
    }),

    // Streamed usage only grows, so each counter keeps its largest report.
    observe: Effect.fn("ProxyUsageRequestsRepository.observe")(function (observations) {
      return sql
        .withTransaction(
          Effect.forEach(
            observations,
            ({ usage, ...observation }) => sql`
              INSERT INTO proxy_usage_responses (
                thread_id, response_id, provider_turn_id, source_id, driver,
                provider_instance_id, delegate, model, input_tokens, cached_input_tokens,
                cache_creation_tokens, output_tokens, reasoning_tokens
              )
              VALUES (
                ${observation.threadId}, ${observation.responseId}, ${observation.providerTurnId},
                ${observation.sourceId}, ${observation.driver}, ${observation.providerInstanceId},
                ${observation.delegate ? 1 : 0}, ${usage.model}, ${usage.inputTokens},
                ${usage.cachedInputTokens}, ${usage.cacheCreationTokens}, ${usage.outputTokens},
                ${usage.reasoningTokens ?? 0}
              )
              ON CONFLICT (thread_id, response_id) DO UPDATE SET
                input_tokens = MAX(input_tokens, excluded.input_tokens),
                cached_input_tokens = MAX(cached_input_tokens, excluded.cached_input_tokens),
                cache_creation_tokens = MAX(cache_creation_tokens, excluded.cache_creation_tokens),
                output_tokens = MAX(output_tokens, excluded.output_tokens),
                reasoning_tokens = MAX(reasoning_tokens, excluded.reasoning_tokens)
            `,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(toSqlOrDecodeError("saveProxyUsageObservations")));
    }),

    usageForThreads: Effect.fn("ProxyUsageRequestsRepository.usageForThreads")(
      function (threadIds) {
        if (threadIds.length === 0) return Effect.succeed([]);
        return readUsage(threadIds).pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) =>
            rows.map(
              ({
                delegate,
                incomplete,
                unidentified,
                uncachedInputTokens,
                cachedInputTokens,
                cacheCreationTokens,
                outputTokens,
                reasoningTokens,
                ...row
              }) => ({
                ...row,
                delegate: delegate === 1,
                incomplete: incomplete === 1,
                unidentified: unidentified === 1,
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
          Effect.mapError(toSqlOrDecodeError("readProxyUsage")),
        );
      },
    ),
  });
});

export const layer = Layer.effect(ProxyUsageRequestsRepository, make);
