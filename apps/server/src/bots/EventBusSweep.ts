import {
  DEFAULT_EVENT_URGENCY,
  type EventBusError,
  EventListenerId,
  EventSourceId,
  type StreamEvent,
  StreamEventId,
  ThreadId,
  isReservedSystemEventType,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { isMissedFixedTimeRun } from "../events/Schedule.ts";
import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventSourceRow,
  REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS,
  type StreamEventRow,
  computeNextFireAt,
  decodeScopeColumns,
  decodeSourceConfig,
  decodeUrgencyTier,
  insertStreamEvent,
  mapEventError,
} from "./EventBusModel.ts";
import type { EventBusService } from "./EventBusService.ts";

export function makeEventBusSweep(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  deps: {
    readonly dispatchSingleEvent: (event: StreamEvent) => Effect.Effect<void, EventBusError>;
    readonly flushBufferedForListener: (
      listenerId: EventListenerId,
      reason: "resumed" | "debounce" | "retry",
    ) => Effect.Effect<void, EventBusError>;
    readonly flushBufferedForThread: (
      threadId: ThreadId,
      reason?: "resumed",
    ) => Effect.Effect<void, EventBusError>;
  },
) {
  const {
    sql,
    mutationPermit,
    listenerMutationPermit,
    sweepPermit,
    executorRef,
    nowDateTime,
    makeId,
  } = rt;
  const { activeListenerSourceSql, decodeEventRow, releaseThreadWaitsForListeners } = guards;
  const { dispatchSingleEvent, flushBufferedForListener, flushBufferedForThread } = deps;
  let lastRetentionPruneMs = Number.NEGATIVE_INFINITY;

  const runDueWork: EventBusService["Service"]["runDueWork"] = Effect.fn(
    "EventBusService.runDueWork",
  )(function* () {
    const executor = yield* Ref.get(executorRef);
    if (executor === null) {
      return;
    }
    const nowDt = yield* nowDateTime;
    const now = DateTime.formatIso(nowDt);

    // Step 1: Fire due recurring timer sources atomically using the live source row inside the claim transaction.
    // Non-timer sources (e.g. quota_refill) store predicted next_fire_at for forecasts only and emit via their own producer.
    const dueSourceIds = yield* sql<{ readonly source_id: string }>`
      SELECT source_id FROM event_sources
      WHERE enabled = 1
        AND quarantined = 0
        AND kind IN ('timer_interval', 'timer_fixed_time')
        AND next_fire_at IS NOT NULL
        AND next_fire_at <= ${now}
      ORDER BY next_fire_at ASC
    `.pipe(mapEventError("Could not scan due event sources."));

    const step1EventIds = new Set<string>();
    for (const { source_id: sourceId } of dueSourceIds) {
      const eventId = StreamEventId.make(yield* makeId("evt"));
      const createdEvent = yield* mutationPermit
        .withPermits(1)(
          sql.withTransaction(
            Effect.gen(function* () {
              const liveRows = yield* sql<EventSourceRow>`
                SELECT * FROM event_sources
                WHERE source_id = ${sourceId}
                  AND enabled = 1
                  AND quarantined = 0
                  AND kind IN ('timer_interval', 'timer_fixed_time')
                  AND next_fire_at IS NOT NULL
                  AND next_fire_at <= ${now}
              `;
              const liveRow = liveRows[0];
              if (!liveRow) return null;
              const config = yield* decodeSourceConfig(liveRow.config_json).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (config === null) return null;
              const nextFireAt = computeNextFireAt(config, nowDt);
              // Skip fixed-time occurrences missed by more than the grace window instead of firing late.
              if (config.kind === "timer_fixed_time" && liveRow.next_fire_at !== null) {
                const dueDtOpt = DateTime.make(liveRow.next_fire_at);
                if (
                  dueDtOpt._tag === "Some" &&
                  isMissedFixedTimeRun(
                    {
                      type: "fixed_time",
                      timeOfDay: config.timeOfDay,
                      ...(config.weekdays ? { weekdays: config.weekdays } : {}),
                    },
                    dueDtOpt.value,
                    nowDt,
                  )
                ) {
                  yield* sql`
                    UPDATE event_sources
                    SET next_fire_at = ${nextFireAt}, updated_at = ${now}
                    WHERE source_id = ${liveRow.source_id}
                  `;
                  return null;
                }
              }
              const defaultEventType =
                config.kind === "timer_interval"
                  ? "timer.interval"
                  : config.kind === "timer_fixed_time"
                    ? "timer.fixed_time"
                    : "timer.tick";
              const eventType = config.eventType ?? defaultEventType;
              if (isReservedSystemEventType(eventType)) {
                return null;
              }
              const scope = decodeScopeColumns(liveRow.scope_kind, liveRow.scope_id);
              const payload = {
                sourceId: liveRow.source_id,
                sourceKind: config.kind,
                firedAt: now,
              };
              const urgency = decodeUrgencyTier(liveRow.default_urgency, DEFAULT_EVENT_URGENCY);
              yield* sql`
                UPDATE event_sources
                SET next_fire_at = ${nextFireAt},
                    last_fired_at = ${now},
                    fire_count = fire_count + 1,
                    updated_at = ${now}
                WHERE source_id = ${liveRow.source_id}
              `;
              return yield* insertStreamEvent(
                rt,
                {
                  id: eventId,
                  sourceId: EventSourceId.make(liveRow.source_id),
                  eventType,
                  scope,
                  urgency,
                  title: "",
                  payload,
                },
                now,
              );
            }),
          ),
        )
        .pipe(Effect.orElseSucceed(() => null));

      if (createdEvent !== null) {
        step1EventIds.add(createdEvent.id);
        yield* dispatchSingleEvent(createdEvent).pipe(Effect.ignore);
      }
    }

    // Step 2: Deliver due pending events in the stream (including one-shot future timers and due retries).
    const dueEvents = yield* sql<StreamEventRow>`
      SELECT * FROM event_stream
      WHERE status = 'pending'
        AND quarantined = 0
        AND deliver_at <= ${now}
        AND (next_retry_at IS NULL OR next_retry_at <= ${now})
      ORDER BY COALESCE(next_retry_at, deliver_at) ASC
      LIMIT 100
    `.pipe(mapEventError("Could not scan due stream events."));

    for (const row of dueEvents) {
      if (step1EventIds.has(row.event_id)) continue;
      yield* dispatchSingleEvent(decodeEventRow(row)).pipe(Effect.ignore);
    }

    // Step 2b: Flush due debounced batches, due flush retries, and any unblocked thread wakes.
    const dueDebounceListeners = yield* sql<{ readonly listener_id: string }>`
      SELECT listener_id FROM event_listeners
      WHERE enabled = 1
        AND quarantined = 0
        AND debounce_flush_at IS NOT NULL
        AND debounce_flush_at <= ${now}
        AND (flush_retry_at IS NULL OR flush_retry_at <= ${now})
      ORDER BY debounce_flush_at ASC
      LIMIT 50
    `.pipe(mapEventError("Could not scan due debounced listeners."));

    for (const { listener_id: listenerId } of dueDebounceListeners) {
      yield* flushBufferedForListener(EventListenerId.make(listenerId), "debounce").pipe(
        Effect.ignore,
      );
    }

    const dueRetryListeners = yield* sql<{ readonly listener_id: string }>`
      SELECT listener_id FROM event_listeners
      WHERE enabled = 1
        AND quarantined = 0
        AND flush_retry_at IS NOT NULL
        AND flush_retry_at <= ${now}
      ORDER BY flush_retry_at ASC
      LIMIT 50
    `.pipe(mapEventError("Could not scan due retry listeners."));

    for (const { listener_id: listenerId } of dueRetryListeners) {
      yield* flushBufferedForListener(EventListenerId.make(listenerId), "retry").pipe(
        Effect.ignore,
      );
    }

    // Self-heal any 'paused' buffered deliveries whose listener is now enabled, or any 'debounce'
    // buffered deliveries whose debounce_flush_at was cleared (e.g. after a crash or overlap).
    const strandedPausedListeners = yield* sql<{ readonly listener_id: string }>`
      SELECT DISTINCT l.listener_id
      FROM event_listeners l
      WHERE l.enabled = 1
        AND l.quarantined = 0
        AND l.paused_by_archive = 0
        AND l.paused_by_unlink = 0
        AND l.user_paused = 0
        AND (l.flush_retry_at IS NULL OR l.flush_retry_at <= ${now})
        AND (
          EXISTS (
            SELECT 1 FROM event_deliveries d
            WHERE d.listener_id = l.listener_id
              AND d.status = 'buffered'
              AND (
                d.buffer_reason = 'paused'
                OR (d.buffer_reason = 'debounce' AND l.debounce_flush_at IS NULL)
              )
          )
          OR EXISTS (
            SELECT 1 FROM event_remote_buffered_deliveries r
            WHERE r.listener_id = l.listener_id
              AND (
                r.buffer_reason = 'paused'
                OR (r.buffer_reason = 'debounce' AND l.debounce_flush_at IS NULL)
              )
          )
        )
      LIMIT 50
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly listener_id: string }>));

    for (const { listener_id: listenerId } of strandedPausedListeners) {
      yield* flushBufferedForListener(EventListenerId.make(listenerId), "resumed").pipe(
        Effect.ignore,
      );
    }

    const unblockedThreads = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM (
        SELECT COALESCE(json_extract(l.action_config_json, '$.threadId'), l.owner_id) AS thread_id
        FROM event_deliveries d
        INNER JOIN event_listeners l ON l.listener_id = d.listener_id
        WHERE d.status = 'buffered'
          AND d.buffer_reason = 'blocked'
          AND l.quarantined = 0
          AND l.paused_by_archive = 0
          AND l.user_paused = 0
          AND l.paused_by_unlink = 0
          AND l.action_kind = 'thread_wake'
        UNION
        SELECT r.thread_id AS thread_id
        FROM event_remote_buffered_deliveries r
        INNER JOIN event_listeners l ON l.listener_id = r.listener_id
        WHERE r.buffer_reason = 'blocked'
          AND r.thread_id <> ''
          AND l.quarantined = 0
          AND l.paused_by_archive = 0
          AND l.user_paused = 0
          AND l.paused_by_unlink = 0
      ) candidates
      WHERE candidates.thread_id IS NOT NULL
        AND candidates.thread_id <> ''
        AND NOT EXISTS (
          SELECT 1 FROM event_thread_flush_retries tr
          WHERE tr.thread_id = candidates.thread_id
            AND tr.retry_at > ${now}
        )
        AND NOT EXISTS (
          SELECT 1 FROM event_listeners b
          WHERE b.enabled = 1
            AND b.quarantined = 0
            AND b.paused_by_archive = 0
            AND b.blocking = 1
            AND ${activeListenerSourceSql("b")}
            AND (
              (b.owner_kind = 'thread' AND b.owner_id = candidates.thread_id)
              OR (b.action_kind = 'thread_wake' AND json_extract(b.action_config_json, '$.threadId') = candidates.thread_id)
            )
        )
      LIMIT 50
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));

    for (const { thread_id: threadId } of unblockedThreads) {
      yield* flushBufferedForThread(ThreadId.make(threadId), "resumed").pipe(Effect.ignore);
    }

    // Step 3: Periodically bound history growth by pruning terminal events, orphaned paired
    // one-shot listeners, and webhook receipts older than 7 days (gated by publication/delivery
    // time, never deleting rows still referenced by buffered local deliveries).
    const nowMs = DateTime.toEpochMillis(nowDt);
    if (nowMs - lastRetentionPruneMs >= 3_600_000) {
      lastRetentionPruneMs = nowMs;
      const retentionCutoff = DateTime.formatIso(
        DateTime.subtractDuration(nowDt, Duration.days(7)),
      );
      const lifecycleEventTypes = [...REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS];
      yield* mutationPermit
        .withPermits(1)(
          listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              const prunableStreamCondition = sql`
                event_stream.status IN ('delivered', 'cancelled', 'failed')
                AND event_stream.quarantined = 0
                AND COALESCE(event_stream.delivered_at, event_stream.deliver_at) < ${retentionCutoff}
                AND NOT EXISTS (
                  SELECT 1 FROM event_deliveries d
                  WHERE d.event_id = event_stream.event_id AND d.status = 'buffered'
                )
              `;
              const prunedPaired = yield* sql<{
                readonly listener_id: string;
                readonly owner_kind: string;
                readonly owner_id: string;
              }>`
                SELECT listener_id, owner_kind, owner_id
                FROM event_listeners
                WHERE paired_event_id IS NOT NULL
                  AND quarantined = 0
                  AND (
                    paired_event_id IN (
                      SELECT event_stream.event_id FROM event_stream
                      WHERE ${prunableStreamCondition}
                    )
                    OR (
                      event_listeners.created_at < ${retentionCutoff}
                      AND NOT EXISTS (
                        SELECT 1 FROM event_stream s
                        WHERE s.event_id = event_listeners.paired_event_id
                      )
                    )
                  )
              `;
              if (prunedPaired.length > 0) {
                yield* releaseThreadWaitsForListeners(prunedPaired);
              }
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  const maxPrunedRows = yield* sql<{ readonly max_seq: number | null }>`
                    SELECT MAX(event_stream.seq) AS max_seq FROM event_stream
                    WHERE event_stream.seq > 0
                      AND ${prunableStreamCondition}
                  `;
                  const maxPrunedSeq = maxPrunedRows[0]?.max_seq ?? 0;
                  if (maxPrunedSeq > 0) {
                    yield* sql`
                      UPDATE event_stream_meta
                      SET pruned_through_seq = MAX(pruned_through_seq, ${maxPrunedSeq})
                      WHERE singleton = 1
                    `;
                  }
                  yield* sql`
                    INSERT INTO event_stream_scope_prunes (
                      scope_kind, scope_key, pruned_through_seq, pruned_system_lifecycle_seq
                    )
                    SELECT event_stream.scope_kind,
                           COALESCE(event_stream.scope_id, '') AS scope_key,
                           MAX(event_stream.seq) AS max_seq,
                           MAX(
                             CASE
                               WHEN event_stream.created_by_system = 1
                                 AND event_stream.created_by_thread_id IS NULL
                                 AND event_stream.created_by_bot_id IS NULL
                                 AND ${sql.in("event_stream.event_type", lifecycleEventTypes)}
                               THEN event_stream.seq
                               ELSE 0
                             END
                           ) AS max_system_lifecycle_seq
                    FROM event_stream
                    WHERE event_stream.seq > 0
                      AND ${prunableStreamCondition}
                    GROUP BY event_stream.scope_kind, COALESCE(event_stream.scope_id, '')
                    ON CONFLICT(scope_kind, scope_key) DO UPDATE SET
                      pruned_through_seq = MAX(
                        event_stream_scope_prunes.pruned_through_seq,
                        excluded.pruned_through_seq
                      ),
                      pruned_system_lifecycle_seq = MAX(
                        event_stream_scope_prunes.pruned_system_lifecycle_seq,
                        excluded.pruned_system_lifecycle_seq
                      )
                    `;
                  // Track per-source pruning watermarks so source-filtered peer pulls accurately
                  // report retention gaps instead of assuming zero pruned history.
                  yield* sql`
                    INSERT INTO event_stream_source_prunes (
                      scope_kind, scope_key, source_id, pruned_through_seq
                    )
                    SELECT event_stream.scope_kind,
                           COALESCE(event_stream.scope_id, '') AS scope_key,
                           COALESCE(event_stream.published_source_id, event_stream.source_id) AS source_id,
                           MAX(event_stream.seq) AS max_seq
                    FROM event_stream
                    WHERE event_stream.seq > 0
                      AND COALESCE(event_stream.published_source_id, event_stream.source_id) IS NOT NULL
                      AND ${prunableStreamCondition}
                    GROUP BY
                      event_stream.scope_kind,
                      COALESCE(event_stream.scope_id, ''),
                      COALESCE(event_stream.published_source_id, event_stream.source_id)
                    ON CONFLICT(scope_kind, scope_key, source_id) DO UPDATE SET
                      pruned_through_seq = MAX(
                        event_stream_source_prunes.pruned_through_seq,
                        excluded.pruned_through_seq
                      )
                    `;
                  if (prunedPaired.length > 0) {
                    const prunedIds = prunedPaired.map((row) => row.listener_id);
                    yield* sql`
                      DELETE FROM event_listeners WHERE ${sql.in("listener_id", prunedIds)}
                    `;
                  }
                  yield* sql`
                    DELETE FROM event_stream
                    WHERE ${prunableStreamCondition}
                  `;
                  yield* sql`
                    DELETE FROM webhook_deliveries
                    WHERE received_at < ${retentionCutoff}
                      AND NOT EXISTS (
                        SELECT 1 FROM event_sources qs
                        WHERE qs.source_id = webhook_deliveries.source_id AND qs.quarantined = 1
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM event_stream retained
                        WHERE retained.event_id = webhook_deliveries.event_id
                      )
                  `;
                  yield* sql`
                    DELETE FROM event_spawn_claims
                    WHERE created_at < ${retentionCutoff}
                  `;
                  yield* sql`
                    DELETE FROM event_remote_receipts
                    WHERE delivered_at < ${retentionCutoff}
                  `;
                  const grantCutoff = DateTime.formatIso(DateTime.subtract(nowDt, { days: 30 }));
                  yield* sql`
                    DELETE FROM event_peer_thread_grants
                    WHERE granted_at < ${grantCutoff}
                  `;
                }),
              );
            }),
          ),
        )
        .pipe(Effect.ignore);
    }
  }, sweepPermit.withPermits(1));

  return { runDueWork };
}
