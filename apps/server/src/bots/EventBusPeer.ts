import {
  EnvironmentId,
  EventListenerId,
  ThreadId,
  type EventBusError,
  type EventPeerCursor,
  type EventPeerPullInput,
  type EventPeerPullResult,
  type StreamEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventListenerRow,
  type PeerPullRestriction,
  type PeerThreadPullGrant,
  REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS,
  type RemoteSubscribedListener,
  type StreamEventRow,
  encodeScopeColumns,
  eventBusError,
  mapEventError,
} from "./EventBusModel.ts";

interface EventPeerCursorRow {
  readonly source_environment_id: string;
  readonly source_id: string;
  readonly remote_log_id: string | null;
  readonly last_seen_seq: number;
  readonly last_pulled_at: string | null;
  readonly last_gap_at: string | null;
  readonly last_gap_reason: string | null;
  readonly updated_at: string;
}

const DEFAULT_PULL_LIMIT = 50;
const MAX_PULL_LIMIT = 200;
const REDACTED_PAYLOAD_KEY_RE =
  /(authorization|cookie|token|secret|password|api[-_]?key|x-hub-signature|x-signature)/i;

function redactPeerValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth > 8) {
    return "[redacted: max depth exceeded]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPeerValue(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    clean[key] = REDACTED_PAYLOAD_KEY_RE.test(key)
      ? "[redacted]"
      : redactPeerValue(entry, depth + 1);
  }
  return clean;
}

function redactPeerPayload(
  isWebhook: boolean,
  eventType: string,
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (isWebhook || eventType.startsWith("webhook.")) {
    return { redacted: true, reason: "webhook_payload_redacted_for_peer" };
  }
  return redactPeerValue(payload, 0) as Readonly<Record<string, unknown>>;
}

function decodePeerCursorRow(row: EventPeerCursorRow): EventPeerCursor {
  return {
    sourceEnvironmentId: EnvironmentId.make(row.source_environment_id),
    sourceId: row.source_id,
    remoteLogId: row.remote_log_id,
    lastSeenSeq: row.last_seen_seq,
    lastPulledAt: row.last_pulled_at,
    lastGapAt: row.last_gap_at,
    lastGapReason: row.last_gap_reason,
  };
}

export function makeEventBusPeer(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  deps: {
    readonly flushBufferedForThread: (
      threadId: ThreadId,
      reason?: "resumed",
    ) => Effect.Effect<void, EventBusError>;
  },
) {
  const { sql, listenerMutationPermit, nowIso, notifyChanged } = rt;
  const {
    validateActiveListener,
    decodeEventRow,
    decodeListenerRow,
    loadBufferedCountMap,
    reconcileThreadWaitProjection,
  } = guards;
  const { flushBufferedForThread } = deps;
  const lifecycleEventTypes = [...REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS];

  const pullEventsForPeer = Effect.fn("EventBusService.pullEventsForPeer")(function* (
    input: EventPeerPullInput,
    localEnvironmentId: EnvironmentId | null,
    restriction?: PeerPullRestriction,
  ): Effect.fn.Return<EventPeerPullResult, ReturnType<typeof eventBusError>> {
    const scope = input.scope ?? { kind: "global" as const };
    const isGlobalScope = scope.kind === "global";
    const scopeCols = encodeScopeColumns(scope);
    const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_PULL_LIMIT), MAX_PULL_LIMIT);

    // Read metadata, bounds, and page rows inside a single SQLite snapshot so latestSeq and
    // returned events are strictly consistent and advancing to latestSeq on !hasMore never skips.
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const metaRows = yield* sql<{
            readonly log_id: string;
            readonly pruned_through_seq: number | null;
          }>`
            SELECT log_id, pruned_through_seq FROM event_stream_meta WHERE singleton = 1
          `;
          const logId = metaRows[0]?.log_id ?? "";
          const globalPrunedThroughSeq = metaRows[0]?.pruned_through_seq ?? 0;
          const scopeKey = scopeCols.scopeId ?? "";
          const scopePruneRows = yield* sql<{
            readonly pruned_through_seq: number;
            readonly pruned_system_lifecycle_seq: number;
          }>`
            SELECT pruned_through_seq, pruned_system_lifecycle_seq
            FROM event_stream_scope_prunes
            WHERE scope_kind = ${scopeCols.scopeKind} AND scope_key = ${scopeKey}
            LIMIT 1
          `;
          const scopePrunedThroughSeq = isGlobalScope
            ? globalPrunedThroughSeq
            : (scopePruneRows[0]?.pruned_through_seq ?? 0);
          const scopePrunedSystemLifecycleSeq = scopePruneRows[0]?.pruned_system_lifecycle_seq ?? 0;
          const sourcePrunedThroughSeq =
            input.sourceId !== undefined
              ? isGlobalScope
                ? ((yield* sql<{ readonly pruned_through_seq: number | null }>`
                      SELECT MAX(pruned_through_seq) AS pruned_through_seq
                      FROM event_stream_source_prunes
                      WHERE source_id = ${input.sourceId}
                    `)[0]?.pruned_through_seq ?? 0)
                : ((yield* sql<{ readonly pruned_through_seq: number }>`
                      SELECT pruned_through_seq
                      FROM event_stream_source_prunes
                      WHERE scope_kind = ${scopeCols.scopeKind}
                        AND scope_key = ${scopeKey}
                        AND source_id = ${input.sourceId}
                      LIMIT 1
                    `)[0]?.pruned_through_seq ?? 0)
              : 0;

          const originClause =
            localEnvironmentId === null
              ? sql`created_by_environment_id IS NULL`
              : sql`(created_by_environment_id IS NULL OR created_by_environment_id = ${localEnvironmentId})`;
          const nonQuarantinedClause = sql`event_stream.quarantined = 0`;
          const logReset =
            input.expectedLogId !== undefined &&
            input.expectedLogId.length > 0 &&
            input.expectedLogId !== logId;
          // Apply a grant's minSeq floor only to the logId it was issued against; after a log
          // reset the new log starts at seq 1 and logReset signals the watcher to reconcile.
          const grantAppliesToCurrentLog =
            restriction?.logId == null || restriction.logId === logId;
          const grantMinSeq = grantAppliesToCurrentLog ? (restriction?.minSeq ?? 0) : 0;
          const effectiveAfterSeq = Math.max(logReset ? 0 : input.afterSeq, grantMinSeq);
          const scopeFilterClauses = isGlobalScope
            ? []
            : [
                sql`scope_kind = ${scopeCols.scopeKind}`,
                scopeCols.scopeId === null
                  ? sql`scope_id IS NULL`
                  : sql`scope_id = ${scopeCols.scopeId}`,
              ];
          const lifecycleRestrictionClauses =
            restriction?.systemLifecycleOnly === true
              ? [
                  sql`created_by_system = 1`,
                  sql`created_by_thread_id IS NULL`,
                  sql`created_by_bot_id IS NULL`,
                  sql`${sql.in("event_type", lifecycleEventTypes)}`,
                ]
              : [];

          let oldestAvailableSeq = 0;
          let latestSeq = 0;
          if (restriction !== undefined) {
            // Fenced peers must only observe sequence bounds derived from their authorized view
            // (never unrelated environment activity or pruning metadata prior to grantMinSeq).
            const authorizedBoundConditions = [
              sql`seq > ${grantMinSeq}`,
              ...scopeFilterClauses,
              sql`status <> 'cancelled'`,
              originClause,
              nonQuarantinedClause,
              ...(input.sourceId !== undefined
                ? [sql`COALESCE(published_source_id, source_id) = ${input.sourceId}`]
                : []),
              ...lifecycleRestrictionClauses,
            ];
            const authBoundsRows = yield* sql<{
              readonly min_seq: number | null;
              readonly max_seq: number | null;
            }>`
              SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq
              FROM event_stream
              WHERE ${sql.and(authorizedBoundConditions)}
            `;
            const minAuthSeq = authBoundsRows[0]?.min_seq ?? 0;
            const maxAuthSeq = authBoundsRows[0]?.max_seq ?? 0;
            // Use the view-specific prune watermark: full-scope grants read scopePrunedThroughSeq,
            // source-filtered pulls read sourcePrunedThroughSeq, and systemLifecycleOnly grants
            // bound against scopePrunedSystemLifecycleSeq so out-of-view pruning never leaks.
            const viewPrunedThroughSeq =
              input.sourceId !== undefined
                ? restriction.systemLifecycleOnly === true
                  ? Math.min(sourcePrunedThroughSeq, scopePrunedSystemLifecycleSeq)
                  : sourcePrunedThroughSeq
                : restriction.systemLifecycleOnly === true
                  ? scopePrunedSystemLifecycleSeq
                  : scopePrunedThroughSeq;
            const effectivePrunedThrough =
              viewPrunedThroughSeq > grantMinSeq ? viewPrunedThroughSeq : 0;
            oldestAvailableSeq =
              effectivePrunedThrough > 0
                ? effectivePrunedThrough + 1
                : minAuthSeq > 0
                  ? minAuthSeq
                  : 0;
            latestSeq = Math.max(
              maxAuthSeq,
              effectivePrunedThrough,
              grantMinSeq,
              logReset ? 0 : input.afterSeq,
            );
          } else {
            const boundsRows = yield* sql<{
              readonly min_seq: number | null;
              readonly max_seq: number | null;
            }>`
              SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq
              FROM event_stream
              WHERE seq > 0
                AND status <> 'cancelled'
                AND ${originClause}
                AND ${nonQuarantinedClause}
            `;
            const scopeBoundConditions = [
              sql`seq > 0`,
              ...scopeFilterClauses,
              sql`status <> 'cancelled'`,
              originClause,
              nonQuarantinedClause,
              ...(input.sourceId !== undefined
                ? [sql`COALESCE(published_source_id, source_id) = ${input.sourceId}`]
                : []),
            ];
            const scopeBoundsRows = yield* sql<{
              readonly min_seq: number | null;
              readonly max_seq: number | null;
            }>`
              SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq
              FROM event_stream
              WHERE ${sql.and(scopeBoundConditions)}
            `;
            const minScopeSurvivingSeq = scopeBoundsRows[0]?.min_seq ?? 0;
            const effectiveScopePrunedThrough =
              input.sourceId === undefined ? scopePrunedThroughSeq : sourcePrunedThroughSeq;
            oldestAvailableSeq =
              effectiveScopePrunedThrough > 0
                ? effectiveScopePrunedThrough + 1
                : minScopeSurvivingSeq > 0
                  ? minScopeSurvivingSeq
                  : 0;
            latestSeq = Math.max(
              input.sourceId === undefined ? (boundsRows[0]?.max_seq ?? 0) : 0,
              scopeBoundsRows[0]?.max_seq ?? 0,
              input.sourceId === undefined ? globalPrunedThroughSeq : 0,
              effectiveScopePrunedThrough,
            );
          }

          const authorizedPrunedThroughSeq =
            input.sourceId !== undefined
              ? restriction?.systemLifecycleOnly === true
                ? Math.min(sourcePrunedThroughSeq, scopePrunedSystemLifecycleSeq)
                : sourcePrunedThroughSeq
              : restriction?.systemLifecycleOnly === true
                ? scopePrunedSystemLifecycleSeq
                : scopePrunedThroughSeq;
          const canSubstantiateRetentionGap =
            restriction === undefined || authorizedPrunedThroughSeq > grantMinSeq;
          // Distinguish a known anchored cursor on the same log (including afterSeq === 0 when a
          // watch armed before the first event on this log) from an unanchored initial pull.
          const hasAnchoredCursor =
            input.afterSeq > 0 ||
            (input.expectedLogId !== undefined &&
              input.expectedLogId.length > 0 &&
              input.expectedLogId === logId);
          const retentionGap =
            !logReset &&
            hasAnchoredCursor &&
            authorizedPrunedThroughSeq > 0 &&
            effectiveAfterSeq < authorizedPrunedThroughSeq &&
            canSubstantiateRetentionGap;

          const queryLimit = limit + 1;
          const conditions = [
            sql`seq > ${effectiveAfterSeq}`,
            ...scopeFilterClauses,
            sql`status <> 'cancelled'`,
            originClause,
            nonQuarantinedClause,
            ...(input.sourceId !== undefined
              ? [sql`COALESCE(published_source_id, source_id) = ${input.sourceId}`]
              : []),
            ...lifecycleRestrictionClauses,
          ];
          const rows = yield* sql<StreamEventRow>`
            SELECT * FROM event_stream
            WHERE ${sql.and(conditions)}
            ORDER BY seq ASC
            LIMIT ${queryLimit}
          `;

          const hasMore = rows.length > limit;
          const pageRows = hasMore ? rows.slice(0, limit) : rows;
          const events: Array<StreamEvent> = pageRows.map((row) => {
            const decoded = decodeEventRow(row);
            const isWebhook = row.is_webhook === 1 || decoded.eventType.startsWith("webhook.");
            return {
              ...decoded,
              ...(isWebhook ? { title: decoded.eventType } : {}),
              payload: redactPeerPayload(isWebhook, decoded.eventType, decoded.payload),
            };
          });

          return {
            logId,
            oldestAvailableSeq,
            latestSeq,
            logReset,
            retentionGap,
            events,
            hasMore,
          };
        }),
      )
      .pipe(mapEventError("Could not pull peer events."));
  });

  const getPeerCursor = Effect.fn("EventBusService.getPeerCursor")(function* (
    sourceEnvironmentId: EnvironmentId,
    sourceId: string,
  ): Effect.fn.Return<EventPeerCursor | null, ReturnType<typeof eventBusError>> {
    const rows = yield* sql<EventPeerCursorRow>`
      SELECT * FROM event_peer_cursors
      WHERE source_environment_id = ${sourceEnvironmentId}
        AND source_id = ${sourceId}
    `.pipe(mapEventError("Could not read peer cursor."));
    const row = rows[0];
    return row ? decodePeerCursorRow(row) : null;
  });

  const upsertPeerCursor = Effect.fn("EventBusService.upsertPeerCursor")(function* (input: {
    readonly sourceEnvironmentId: EnvironmentId;
    readonly sourceId: string;
    readonly remoteLogId: string | null;
    readonly lastSeenSeq: number;
    readonly lastGapReason?: string | null;
    readonly expectedListenerId?: EventListenerId;
    readonly expectedListenerRevision?: number;
    readonly expectedPreviousLogId?: string | null;
    readonly expectedPreviousSeq?: number;
  }): Effect.fn.Return<EventPeerCursor | null, ReturnType<typeof eventBusError>> {
    const now = yield* nowIso;
    const gapAt = input.lastGapReason ? now : null;
    return yield* listenerMutationPermit.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (
              input.expectedListenerId !== undefined &&
              input.expectedListenerRevision !== undefined
            ) {
              const listenerRows = yield* sql<{ readonly revision: number | null }>`
                SELECT revision FROM event_listeners WHERE listener_id = ${input.expectedListenerId}
              `;
              const liveRevision = listenerRows[0]?.revision ?? null;
              if (liveRevision === null || liveRevision !== input.expectedListenerRevision) {
                return null;
              }
            }
            if (
              input.expectedPreviousLogId !== undefined ||
              input.expectedPreviousSeq !== undefined
            ) {
              const existingRows = yield* sql<EventPeerCursorRow>`
                SELECT * FROM event_peer_cursors
                WHERE source_environment_id = ${input.sourceEnvironmentId}
                  AND source_id = ${input.sourceId}
              `;
              const existing = existingRows[0] ?? null;
              const currentLogId = existing?.remote_log_id ?? null;
              const currentSeq = existing?.last_seen_seq ?? 0;
              if (
                input.expectedPreviousLogId !== undefined &&
                currentLogId !== input.expectedPreviousLogId
              ) {
                return null;
              }
              if (
                input.expectedPreviousSeq !== undefined &&
                currentSeq !== input.expectedPreviousSeq
              ) {
                return null;
              }
            }
            yield* sql`
              INSERT INTO event_peer_cursors (
                source_environment_id, source_id, remote_log_id, last_seen_seq,
                last_pulled_at, last_gap_at, last_gap_reason, updated_at
              ) VALUES (
                ${input.sourceEnvironmentId}, ${input.sourceId}, ${input.remoteLogId}, ${input.lastSeenSeq},
                ${now}, ${gapAt}, ${input.lastGapReason ?? null}, ${now}
              )
              ON CONFLICT(source_environment_id, source_id) DO UPDATE SET
                remote_log_id = excluded.remote_log_id,
                last_seen_seq = excluded.last_seen_seq,
                last_pulled_at = excluded.last_pulled_at,
                last_gap_at = COALESCE(excluded.last_gap_at, event_peer_cursors.last_gap_at),
                last_gap_reason = COALESCE(excluded.last_gap_reason, event_peer_cursors.last_gap_reason),
                updated_at = excluded.updated_at
            `;
            const savedRows = yield* sql<EventPeerCursorRow>`
              SELECT * FROM event_peer_cursors
              WHERE source_environment_id = ${input.sourceEnvironmentId}
                AND source_id = ${input.sourceId}
            `;
            const saved = savedRows[0];
            if (!saved) {
              return yield* eventBusError("Peer cursor disappeared after save.");
            }
            return decodePeerCursorRow(saved);
          }),
        )
        .pipe(mapEventError("Could not persist peer cursor.")),
    );
  });

  const listRemoteSubscribedListeners = Effect.fn("EventBusService.listRemoteSubscribedListeners")(
    function* (
      sourceEnvironmentId?: EnvironmentId,
      options?: { readonly includePaused?: boolean },
    ): Effect.fn.Return<ReadonlyArray<RemoteSubscribedListener>, ReturnType<typeof eventBusError>> {
      const includePaused = options?.includePaused === true;
      // Default returns only active (enabled) remote subscriptions. When `includePaused` is set
      // (used during active peer pull sweeps), also include explicitly user-paused remote listeners
      // so peer pulls honor `pauseBehavior: "buffer" | "drop"` and advance cursors cleanly, while
      // never matching consumed one-shot listeners or disarmed blockers (`user_paused = 0`).
      const listConditions = [
        sourceEnvironmentId === undefined
          ? sql`source_environment_id IS NOT NULL`
          : sql`source_environment_id = ${sourceEnvironmentId}`,
        sql`quarantined = 0`,
        sql`paused_by_archive = 0`,
        sql`paused_by_unlink = 0`,
        includePaused ? sql`(enabled = 1 OR user_paused = 1)` : sql`enabled = 1`,
      ];
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners
        WHERE ${sql.and(listConditions)}
        ORDER BY created_at ASC
      `.pipe(mapEventError("Could not list remote listeners."));
      const bufferedMap = yield* loadBufferedCountMap();
      return yield* Effect.forEach(rows, (row) =>
        decodeListenerRow(row, bufferedMap.get(row.listener_id) ?? 0).pipe(
          Effect.map((decoded): RemoteSubscribedListener => ({
            ...decoded,
            revision: row.revision ?? 1,
          })),
        ),
      );
    },
  );

  const pausePeerSubscriptions = Effect.fn("EventBusService.pausePeerSubscriptions")(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<number, ReturnType<typeof eventBusError>> {
    const paused = yield* listenerMutationPermit.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* nowIso;
        // Thread pull grants die with this session. Only a fresh authorized wait can rearm a watch.
        const rows = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const paused = yield* sql<{
                readonly listener_id: string;
                readonly system_kind: string | null;
                readonly owner_kind: string;
                readonly owner_id: string;
                readonly blocking: number;
                readonly action_kind: string;
                readonly action_thread_id: string | null;
              }>`
                UPDATE event_listeners
                SET enabled = 0, revision = revision + 1, updated_at = ${now},
                    paused_by_unlink = CASE WHEN system_kind = 'thread_watch' THEN 0 ELSE 1 END,
                    await_mode = CASE WHEN system_kind = 'thread_watch' THEN 'none' ELSE await_mode END,
                    paused_by_archive = 0, user_paused = 0
                WHERE source_environment_id = ${environmentId}
                  AND (enabled = 1 OR (system_kind = 'thread_watch' AND
                       (paused_by_archive = 1 OR user_paused = 1 OR paused_by_unlink = 1)))
                  AND quarantined = 0
                RETURNING listener_id, system_kind, owner_kind, owner_id, blocking, action_kind,
                          json_extract(action_config_json, '$.threadId') AS action_thread_id
              `;
              const retired = paused
                .filter((row) => row.system_kind === "thread_watch")
                .map((row) => row.listener_id);
              if (retired.length > 0) {
                yield* sql`DELETE FROM event_remote_buffered_deliveries WHERE ${sql.in("listener_id", retired)}`;
              }
              return paused;
            }),
          )
          .pipe(mapEventError("Could not pause peer subscriptions."));
        if (rows.length > 0) yield* notifyChanged;
        return rows;
      }),
    );

    const reconcileThreads = new Set<ThreadId>();
    const unblockedThreads = new Set<ThreadId>();
    for (const row of paused) {
      if (row.owner_kind === "thread") {
        const threadId = ThreadId.make(row.owner_id);
        reconcileThreads.add(threadId);
        if (row.blocking === 1) {
          unblockedThreads.add(threadId);
        }
      }
      if (
        row.blocking === 1 &&
        row.action_kind === "thread_wake" &&
        typeof row.action_thread_id === "string" &&
        row.action_thread_id.length > 0
      ) {
        unblockedThreads.add(ThreadId.make(row.action_thread_id));
      }
    }
    for (const threadId of reconcileThreads) {
      yield* reconcileThreadWaitProjection(threadId).pipe(Effect.ignore);
    }
    for (const threadId of unblockedThreads) {
      yield* flushBufferedForThread(threadId, "resumed").pipe(Effect.ignore);
    }
    return paused.length;
  });

  const resumePeerSubscriptions = Effect.fn("EventBusService.resumePeerSubscriptions")(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<number, ReturnType<typeof eventBusError>> {
    const resumed = yield* listenerMutationPermit.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const rows = yield* sql<EventListenerRow>`
          SELECT *
          FROM event_listeners
          WHERE source_environment_id = ${environmentId}
            AND paused_by_unlink = 1
            AND user_paused = 0
            AND paused_by_archive = 0
            AND quarantined = 0
        `.pipe(mapEventError("Could not load unlinked peer subscriptions."));
        if (rows.length === 0) return [] as ReadonlyArray<EventListenerRow>;
        const resumableRows: Array<EventListenerRow> = [];
        for (const row of rows) {
          const decoded = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
          if (decoded === null) continue;
          const allowed = yield* validateActiveListener(decoded, "default").pipe(Effect.result);
          if (allowed._tag === "Success") {
            resumableRows.push(row);
          }
        }
        if (resumableRows.length === 0) return [] as ReadonlyArray<EventListenerRow>;
        const ids = resumableRows.map((row) => EventListenerId.make(row.listener_id));
        yield* sql`
          UPDATE event_listeners
          SET enabled = 1, paused_by_unlink = 0, revision = revision + 1, updated_at = ${now}
          WHERE ${sql.in("listener_id", ids)}
        `.pipe(mapEventError("Could not resume peer subscriptions."));
        yield* notifyChanged;
        return resumableRows;
      }),
    );

    const reconcileThreads = new Set<ThreadId>();
    for (const row of resumed) {
      if (row.owner_kind === "thread") {
        reconcileThreads.add(ThreadId.make(row.owner_id));
      }
    }
    for (const threadId of reconcileThreads) {
      yield* reconcileThreadWaitProjection(threadId).pipe(Effect.ignore);
    }
    return resumed.length;
  });

  const grantPeerThreadPullAccess = Effect.fn("EventBusService.grantPeerThreadPullAccess")(
    function* (grantKey: string, threadId: ThreadId, minSeq = 0, expectedLogId?: string) {
      const now = yield* nowIso;
      const boundedMinSeq = Math.max(0, Math.floor(minSeq));
      let effectiveLogId = expectedLogId;
      if (effectiveLogId === undefined) {
        const metaRows = yield* sql<{ readonly log_id: string }>`
          SELECT log_id FROM event_stream_meta WHERE singleton = 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly log_id: string }>));
        effectiveLogId = metaRows[0]?.log_id ?? undefined;
      }
      yield* sql`
        INSERT INTO event_peer_thread_grants (peer_environment_id, thread_id, min_seq, log_id, granted_at)
        VALUES (${grantKey}, ${threadId}, ${boundedMinSeq}, ${effectiveLogId ?? null}, ${now})
        ON CONFLICT(peer_environment_id, thread_id) DO UPDATE SET
          min_seq = CASE
            WHEN event_peer_thread_grants.log_id IS NOT NULL
              AND excluded.log_id IS NOT NULL
              AND event_peer_thread_grants.log_id <> excluded.log_id
            THEN excluded.min_seq
            ELSE MIN(event_peer_thread_grants.min_seq, excluded.min_seq)
          END,
          log_id = COALESCE(excluded.log_id, event_peer_thread_grants.log_id),
          granted_at = excluded.granted_at
      `.pipe(mapEventError("Could not persist peer thread pull grant."));
    },
  );

  const getPeerThreadPullGrant = Effect.fn("EventBusService.getPeerThreadPullGrant")(function* (
    grantKey: string,
    threadId: ThreadId,
  ): Effect.fn.Return<PeerThreadPullGrant | null, ReturnType<typeof eventBusError>> {
    const rows = yield* sql<{ readonly min_seq: number | null; readonly log_id: string | null }>`
      SELECT min_seq, log_id FROM event_peer_thread_grants
      WHERE peer_environment_id = ${grantKey}
        AND thread_id = ${threadId}
      LIMIT 1
    `.pipe(mapEventError("Could not check peer thread pull grant."));
    const row = rows[0];
    if (!row) return null;
    // Refresh grant recency on active pulls so long-lived remote thread watches never hit 30-day expiry.
    const now = yield* nowIso;
    yield* sql`
      UPDATE event_peer_thread_grants
      SET granted_at = ${now}
      WHERE peer_environment_id = ${grantKey}
        AND thread_id = ${threadId}
    `.pipe(Effect.ignore);
    return { minSeq: row.min_seq ?? 0, logId: row.log_id ?? null };
  });

  const hasPeerThreadPullGrant = Effect.fn("EventBusService.hasPeerThreadPullGrant")(function* (
    grantKey: string,
    threadId: ThreadId,
  ) {
    const grant = yield* getPeerThreadPullGrant(grantKey, threadId);
    return grant !== null;
  });

  const revokePeerThreadPullGrants = Effect.fn("EventBusService.revokePeerThreadPullGrants")(
    function* (grantKey: string) {
      yield* sql`
        DELETE FROM event_peer_thread_grants
        WHERE peer_environment_id = ${grantKey}
      `.pipe(mapEventError("Could not revoke peer thread pull grants."));
    },
  );

  return {
    pullEventsForPeer,
    getPeerCursor,
    upsertPeerCursor,
    listRemoteSubscribedListeners,
    pausePeerSubscriptions,
    resumePeerSubscriptions,
    grantPeerThreadPullAccess,
    getPeerThreadPullGrant,
    hasPeerThreadPullGrant,
    revokePeerThreadPullGrants,
  };
}
