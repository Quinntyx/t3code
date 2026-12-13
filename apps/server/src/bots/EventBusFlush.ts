import { type EventBusError, type EventListenerId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import {
  type BufferedThreadWakeEntry,
  type RemoteBufferRow,
  type EventBusDeliveryState,
  buildEventGroup,
} from "./EventBusDeliveryState.ts";
import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventListenerRow,
  MAX_EVENT_DELIVERY_ATTEMPTS,
  type StreamEventRow,
  decodeRawWebhookRequestOption,
} from "./EventBusModel.ts";
import type { DeliveryTrigger } from "./EventBusPolicies.ts";

export function makeEventBusFlush(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  state: EventBusDeliveryState,
) {
  const {
    sql,
    listenerMutationPermit,
    inFlightThreadFlushes,
    executorRef,
    nowDateTime,
    notifyChanged,
  } = rt;
  const {
    decodeEventRow,
    decodeListenerRow,
    reconcileThreadWaitProjection,
    validateActiveListener,
  } = guards;
  const {
    hasOtherActiveBlockersForThread,
    settleBufferedEntries,
    deliveryClaim,
    consolidateWakes,
    decideForRow,
    admitsEntry,
    gapCarrier,
    decodeRemoteEntries,
    pinBufferedBatch,
    disarmEarlierBlocker,
    loadLocalBufferOverflowGap,
    clearLocalBufferOverflowGaps,
    bufferedAction,
    loadValidatedBufferedThreadWakeEntries,
    finalizeDeliveredListeners,
  } = state;

  const flushBufferedForListener = Effect.fn("EventBusService.flushBufferedForListener")(function* (
    listenerId: EventListenerId,
    reason: "debounce" | "resumed" | "retry",
  ) {
    const claim = deliveryClaim();
    if (!claim.take(listenerId)) return;
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const executor = yield* Ref.get(executorRef);
        if (executor === null) return;
        const nowDt = yield* nowDateTime;
        const now = DateTime.formatIso(nowDt);

        const prepared = yield* listenerMutationPermit.withPermits(1)(
          Effect.gen(function* () {
            const listenerRows = yield* sql<EventListenerRow>`
              SELECT * FROM event_listeners WHERE listener_id = ${listenerId}
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
            const liveRow = listenerRows[0];
            if (!liveRow || liveRow.enabled !== 1 || liveRow.quarantined === 1) {
              return null;
            }
            const liveListener = yield* decodeListenerRow(liveRow).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (liveListener === null || !liveListener.enabled) return null;

            const otherBlockersActive =
              liveListener.action.kind === "thread_wake"
                ? yield* hasOtherActiveBlockersForThread(
                    liveListener.action.threadId,
                    liveListener.id,
                  )
                : false;
            const claimedDbRevision = liveRow.revision ?? 1;
            const flushTrigger: DeliveryTrigger =
              reason === "debounce"
                ? "flush_debounce"
                : reason === "resumed"
                  ? "flush_resumed"
                  : "flush_retry";
            const matchReasons =
              reason === "debounce" ? (["debounce"] as const) : (["paused", "debounce"] as const);

            const localBufferedRows = yield* sql<
              StreamEventRow & { readonly retry_key: string | null }
            >`
              SELECT s.*, d.retry_key FROM event_deliveries d
              JOIN event_stream s ON s.event_id = d.event_id
              WHERE d.listener_id = ${listenerId} AND d.status = 'buffered'
                AND (${sql.in("d.buffer_reason", matchReasons)} OR d.buffer_reason IS NULL)
              ORDER BY s.created_at ASC, s.seq ASC
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
            const remoteBufferedRows = yield* sql<RemoteBufferRow>`
              SELECT delivery_id, listener_id, remote_log_id, event_json, gap_json, retry_key
              FROM event_remote_buffered_deliveries
              WHERE listener_id = ${listenerId} AND ${sql.in("buffer_reason", matchReasons)}
              ORDER BY buffered_at ASC, rowid ASC
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
            const rawEntries: Array<BufferedThreadWakeEntry> = localBufferedRows.map((row) => ({
              event: decodeEventRow(row),
              listenerId,
              rawWebhookRequestJson: row.raw_webhook_request_json ?? null,
              retryKey: row.retry_key,
            }));
            rawEntries.push(...decodeRemoteEntries(remoteBufferedRows));
            const entries: BufferedThreadWakeEntry[] = [];
            const mismatchedEntries: BufferedThreadWakeEntry[] = [];
            const retryKey = rawEntries.find((entry) => entry.retryKey)?.retryKey;
            for (const entry of rawEntries) {
              if (retryKey && entry.retryKey !== retryKey) continue;
              if (admitsEntry(liveListener, entry)) entries.push(entry);
              else mismatchedEntries.push(entry);
            }
            if (mismatchedEntries.length)
              yield* settleBufferedEntries(mismatchedEntries, "dropped", "ignored", now);

            if (entries.length === 0) {
              if (reason === "debounce") {
                yield* sql`
                  UPDATE event_listeners
                  SET debounce_started_at = NULL, debounce_flush_at = NULL
                  WHERE listener_id = ${listenerId}
                    AND (debounce_flush_at IS NULL OR debounce_flush_at = ${liveRow.debounce_flush_at})
                `.pipe(Effect.ignore);
              }
              if (reason === "retry") {
                yield* sql`
                  UPDATE event_listeners
                  SET flush_retry_at = NULL, flush_attempts = 0
                  WHERE listener_id = ${listenerId}
                `.pipe(Effect.ignore);
              }
              return null;
            }
            const preDecision = decideForRow({
              liveRow,
              liveListener,
              trigger: flushTrigger,
              otherBlockersActive,
              hasMatchedEvents: entries.some((entry) => !gapCarrier(entry)),
              hasGap: entries.some((entry) => entry.gap !== undefined),
              nowMs: DateTime.toEpochMillis(nowDt),
              nowIso: now,
            });
            if (preDecision.kind === "drop") return null;
            // If another blocker is active on the target thread (whether flushing from pause OR
            // an expired debounce window), transition pending rows to buffer_reason='blocked',
            // clear debounce/retry timers so runDueWork never hot-loops, and disarm THIS gate.
            if (preDecision.kind === "buffer_blocked") {
              let reconcileThreadId: ThreadId | null = null;
              const local = yield* sql`
                UPDATE event_deliveries SET buffer_reason = 'blocked'
                WHERE listener_id = ${listenerId} AND status = 'buffered'
                  AND (${sql.in("buffer_reason", matchReasons)} OR buffer_reason IS NULL)
                RETURNING event_id
              `.pipe(Effect.orElseSucceed(() => []));
              const remote = yield* sql`
                UPDATE event_remote_buffered_deliveries SET buffer_reason = 'blocked'
                WHERE listener_id = ${listenerId} AND ${sql.in("buffer_reason", matchReasons)}
                RETURNING delivery_id
              `.pipe(Effect.orElseSucceed(() => []));
              if ((local.length || remote.length) && preDecision.disarmSelf) {
                const disarmed = yield* disarmEarlierBlocker(
                  liveListener,
                  claimedDbRevision,
                  now,
                ).pipe(
                  Effect.orElseSucceed(() => ({
                    updated: false as const,
                    revision: claimedDbRevision,
                  })),
                );
                if (disarmed.updated) {
                  if (liveListener.once && liveListener.owner.kind === "thread") {
                    reconcileThreadId = liveListener.owner.threadId;
                  }
                  yield* notifyChanged;
                }
              }
              yield* sql`
                UPDATE event_listeners
                SET debounce_started_at = NULL,
                    debounce_flush_at = NULL,
                    flush_retry_at = NULL,
                    flush_attempts = 0
                WHERE listener_id = ${listenerId}
              `.pipe(Effect.ignore);
              return { kind: "deferred_blocked" as const, reconcileThreadId };
            }
            const dispatchAllowed = yield* validateActiveListener(liveListener, "default").pipe(
              Effect.result,
            );
            if (dispatchAllowed._tag === "Failure") {
              yield* settleBufferedEntries(entries, "dropped", "ignored", now);
              yield* sql`
                UPDATE event_listeners
                SET debounce_started_at = NULL, debounce_flush_at = NULL, flush_retry_at = NULL, flush_attempts = 0
                WHERE listener_id = ${listenerId}
                  AND (debounce_flush_at IS NULL OR debounce_flush_at = ${liveRow.debounce_flush_at})
              `.pipe(Effect.ignore);
              return null;
            }

            const gap =
              entries.find((entry) => entry.gap !== undefined)?.gap ??
              (yield* loadLocalBufferOverflowGap([listenerId]));
            const wakes = yield* consolidateWakes(
              claim,
              liveListener,
              now,
              preDecision.kind === "execute" && preDecision.consolidateThreadBlocked,
            );
            const lastRawJson = entries.findLast(
              (e) => e.rawWebhookRequestJson !== null,
            )?.rawWebhookRequestJson;
            const rawWebhookDecoded =
              typeof lastRawJson === "string"
                ? decodeRawWebhookRequestOption(lastRawJson)
                : { _tag: "None" as const };
            return {
              kind: "ready" as const,
              liveListener,
              isGapOnly: preDecision.kind === "execute" && preDecision.isGapOnly,
              entries,
              ...wakes,
              gap: gap ?? wakes.overflowGap,
              rawWebhookRequest:
                rawWebhookDecoded._tag === "Some" ? rawWebhookDecoded.value : undefined,
              claimedDbRevision,
              claimedDebounceFlushAt: liveRow.debounce_flush_at ?? null,
              priorFlushAttempts: liveRow.flush_attempts ?? 0,
            };
          }),
        );

        if (prepared === null) return;
        if (prepared.kind === "deferred_blocked") {
          if (prepared.reconcileThreadId !== null) {
            yield* reconcileThreadWaitProjection(prepared.reconcileThreadId).pipe(Effect.ignore);
          }
          return;
        }
        const {
          liveListener,
          entries,
          consolidatedBuffered,
          consolidatedSnapshots,
          hasRemainingSiblingGroups,
          gap,
          rawWebhookRequest,
          claimedDbRevision,
          claimedDebounceFlushAt,
          priorFlushAttempts,
        } = prepared;
        const flushEntries = [...consolidatedBuffered, ...entries];
        const group = buildEventGroup(
          flushEntries,
          reason === "debounce" && !consolidatedBuffered.length ? "debounce" : "resumed",
          { gap, fallbackNow: now },
        );
        const action = bufferedAction(flushEntries, group);
        const outcome = yield* executor({
          ...action,
          listener: liveListener,
          ...(rawWebhookRequest !== undefined ? { rawWebhookRequest } : {}),
        });
        if (outcome === "retry") {
          const nextAttempts = priorFlushAttempts + 1;
          const exhaustedResult = yield* listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              if (nextAttempts >= MAX_EVENT_DELIVERY_ATTEMPTS) {
                yield* Effect.logWarning(
                  "Buffered listener flush exceeded max retries; failing buffered entries",
                  { listenerId, attempts: nextAttempts },
                );
                const drainedSettlement = yield* settleBufferedEntries(
                  entries,
                  "failed",
                  "failed",
                  now,
                );
                const disarmBlocked = !prepared.isGapOnly && liveListener.blocking === true;
                const disarmOnce = liveListener.once === true;
                const shouldDisarmWait = disarmBlocked || disarmOnce;
                const updatedRows = yield* sql<{ readonly revision: number }>`
                  UPDATE event_listeners
                  SET flush_retry_at = NULL,
                      flush_attempts = 0,
                      enabled = ${disarmOnce ? 0 : liveListener.enabled ? 1 : 0},
                      blocking = ${disarmBlocked ? 0 : liveListener.blocking ? 1 : 0},
                      await_mode = ${shouldDisarmWait ? "none" : (liveListener.awaitMode ?? "none")},
                      revision = revision + ${shouldDisarmWait ? 1 : 0},
                      updated_at = ${now}
                  WHERE listener_id = ${listenerId}
                    AND revision = ${claimedDbRevision}
                  RETURNING revision
                `.pipe(
                  Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly revision: number }>),
                );
                yield* sql`
                  UPDATE event_listeners
                  SET debounce_started_at = NULL, debounce_flush_at = NULL
                  WHERE listener_id = ${listenerId}
                    AND NOT EXISTS (
                      SELECT 1 FROM event_deliveries d
                      WHERE d.listener_id = ${listenerId}
                        AND d.status = 'buffered'
                        AND (d.buffer_reason = 'debounce' OR d.buffer_reason IS NULL)
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM event_remote_buffered_deliveries r
                      WHERE r.listener_id = ${listenerId}
                        AND r.buffer_reason = 'debounce'
                    )
                `.pipe(Effect.ignore);
                yield* notifyChanged;
                const reconcile = new Set<ThreadId>(drainedSettlement.reconcileThreadIds);
                const unblocked = new Set<ThreadId>(drainedSettlement.unblockedThreadIds);
                if (updatedRows.length > 0) {
                  if (shouldDisarmWait && liveListener.owner.kind === "thread") {
                    reconcile.add(liveListener.owner.threadId);
                  }
                  if (disarmBlocked) {
                    if (liveListener.owner.kind === "thread") {
                      unblocked.add(liveListener.owner.threadId);
                    }
                    if (liveListener.action.kind === "thread_wake") {
                      unblocked.add(liveListener.action.threadId);
                    }
                  }
                }
                return {
                  reconcileThreadIds: [...reconcile],
                  unblockedThreadIds: [...unblocked],
                };
              }
              yield* pinBufferedBatch(entries, action.deliveryKey ?? action.event.id);
              const backoffSeconds = 30 * 2 ** (nextAttempts - 1);
              const retryAt = DateTime.formatIso(
                DateTime.addDuration(nowDt, Duration.seconds(backoffSeconds)),
              );
              yield* sql`
                UPDATE event_listeners
                SET flush_retry_at = ${retryAt},
                    flush_attempts = ${nextAttempts}
                WHERE listener_id = ${listenerId}
              `.pipe(Effect.ignore);
              return null;
            }),
          );
          if (exhaustedResult !== null) {
            for (const tid of exhaustedResult.reconcileThreadIds) {
              yield* reconcileThreadWaitProjection(tid).pipe(Effect.ignore);
            }
            for (const tid of exhaustedResult.unblockedThreadIds) {
              yield* flushBufferedForThread(tid, "resumed").pipe(Effect.ignore);
            }
          }
          return;
        }

        const allDeliveredEntries = [...entries, ...consolidatedBuffered];
        const settled = yield* listenerMutationPermit.withPermits(1)(
          Effect.gen(function* () {
            yield* clearLocalBufferOverflowGaps([
              listenerId,
              ...consolidatedBuffered.map((entry) => entry.listenerId),
            ]);
            return yield* finalizeDeliveredListeners({
              primary: {
                listener: liveListener,
                claimedDbRevision,
                clearDebounceIfMatch: claimedDebounceFlushAt,
                clearFlushRetry: true,
                isGapOnly: prepared.isGapOnly,
              },
              deliveredEntries: allDeliveredEntries,
              consolidatedSnapshots,
              outcome,
              now,
            });
          }),
        );
        yield* afterSettlement(settled, {
          siblingThread:
            hasRemainingSiblingGroups && liveListener.action.kind === "thread_wake"
              ? liveListener.action.threadId
              : undefined,
        });
      }),
      claim.release,
    );
  });

  const flushBufferedForThread = Effect.fn("EventBusService.flushBufferedForThread")(function* (
    threadId: ThreadId,
    reason: "resumed" = "resumed",
  ): Effect.fn.Return<void, EventBusError> {
    if (inFlightThreadFlushes.has(threadId)) return;
    inFlightThreadFlushes.add(threadId);
    const claim = deliveryClaim();
    yield* Effect.ensuring(
      Effect.gen(function* () {
        while (true) {
          const executor = yield* Ref.get(executorRef);
          if (executor === null) return;
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);

          const prepared = yield* listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              if (yield* hasOtherActiveBlockersForThread(threadId)) {
                return null;
              }
              const {
                consolidatedBuffered: validEntries,
                consolidatedSnapshots: touchedSnapshots,
                overflowGap,
                hasRemainingSiblingGroups,
              } = yield* loadValidatedBufferedThreadWakeEntries(threadId, now, claim);

              if (validEntries.length === 0) {
                yield* sql`
                  DELETE FROM event_thread_flush_retries WHERE thread_id = ${threadId}
                `.pipe(Effect.ignore);
                return null;
              }

              const carrierListener = touchedSnapshots.get(validEntries[0]!.listenerId)!.listener;
              const retryRows = yield* sql<{ readonly attempts: number }>`
                SELECT attempts FROM event_thread_flush_retries WHERE thread_id = ${threadId}
              `.pipe(
                Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly attempts: number }>),
              );
              const lastRawWebhookJson =
                validEntries.findLast((entry) => entry.rawWebhookRequestJson !== null)
                  ?.rawWebhookRequestJson ?? null;
              const rawWebhookDecoded =
                lastRawWebhookJson !== null
                  ? decodeRawWebhookRequestOption(lastRawWebhookJson)
                  : { _tag: "None" as const };
              return {
                entries: validEntries,
                gap: overflowGap,
                carrierListener,
                touchedSnapshots,
                hasRemainingSiblingGroups,
                priorAttempts: retryRows[0]?.attempts ?? 0,
                rawWebhookRequest:
                  rawWebhookDecoded._tag === "Some" ? rawWebhookDecoded.value : undefined,
              };
            }),
          );

          if (prepared === null) return;
          const group = buildEventGroup(prepared.entries, reason, {
            gap: prepared.gap,
            fallbackNow: now,
          });
          const action = bufferedAction(prepared.entries, group);
          const outcome = yield* executor({
            ...action,
            listener: prepared.carrierListener,
            ...(prepared.rawWebhookRequest !== undefined
              ? { rawWebhookRequest: prepared.rawWebhookRequest }
              : {}),
          });
          if (outcome === "retry") {
            const nextAttempts = prepared.priorAttempts + 1;
            const exhaustedSettlement = yield* listenerMutationPermit.withPermits(1)(
              Effect.gen(function* () {
                if (nextAttempts >= MAX_EVENT_DELIVERY_ATTEMPTS) {
                  yield* Effect.logWarning(
                    "Thread unblock flush exceeded max retries; failing buffered entries",
                    { threadId, attempts: nextAttempts },
                  );
                  const drainedSettlement = yield* settleBufferedEntries(
                    prepared.entries,
                    "failed",
                    "failed",
                    now,
                  );
                  yield* sql`
                    DELETE FROM event_thread_flush_retries WHERE thread_id = ${threadId}
                  `.pipe(Effect.ignore);
                  yield* notifyChanged;
                  return drainedSettlement;
                }
                const backoffSeconds = 30 * 2 ** (nextAttempts - 1);
                yield* pinBufferedBatch(prepared.entries, action.deliveryKey ?? action.event.id);
                const retryAt = DateTime.formatIso(
                  DateTime.addDuration(nowDt, Duration.seconds(backoffSeconds)),
                );
                yield* sql`
                  INSERT INTO event_thread_flush_retries (thread_id, retry_at, attempts, updated_at)
                  VALUES (${threadId}, ${retryAt}, ${nextAttempts}, ${now})
                  ON CONFLICT(thread_id) DO UPDATE SET
                    retry_at = excluded.retry_at,
                    attempts = excluded.attempts,
                    updated_at = excluded.updated_at
                `.pipe(Effect.ignore);
                return null;
              }),
            );
            if (exhaustedSettlement !== null) {
              for (const tid of exhaustedSettlement.reconcileThreadIds) {
                yield* reconcileThreadWaitProjection(tid).pipe(Effect.ignore);
              }
              for (const tid of exhaustedSettlement.unblockedThreadIds) {
                if (tid !== threadId) {
                  yield* flushBufferedForThread(tid, "resumed").pipe(Effect.ignore);
                }
              }
            }
            return;
          }

          const settled = yield* listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              yield* sql`
                DELETE FROM event_thread_flush_retries WHERE thread_id = ${threadId}
              `.pipe(Effect.ignore);
              yield* clearLocalBufferOverflowGaps(
                prepared.entries.map((entry) => entry.listenerId),
              );
              return yield* finalizeDeliveredListeners({
                deliveredEntries: prepared.entries,
                consolidatedSnapshots: prepared.touchedSnapshots,
                outcome,
                now,
              });
            }),
          );
          yield* afterSettlement(settled);
          if (!prepared.hasRemainingSiblingGroups) {
            return;
          }
        }
      }),
      Effect.map(claim.release, () => {
        inFlightThreadFlushes.delete(threadId);
      }),
    );
  });
  const afterSettlement = Effect.fn("EventBusService.afterSettlement")(function* (
    settled: Effect.Success<ReturnType<typeof finalizeDeliveredListeners>>,
    options: {
      readonly siblingThread?: ThreadId | undefined;
      readonly batchNotification?: boolean;
    } = {},
  ) {
    for (const tid of settled.affectedThreadIds)
      yield* reconcileThreadWaitProjection(tid).pipe(Effect.ignore);
    if (!options.batchNotification) yield* notifyChanged;
    const unblocked = new Set(settled.unblockedThreadIds);
    if (options.siblingThread) unblocked.add(options.siblingThread);
    for (const tid of unblocked) yield* flushBufferedForThread(tid).pipe(Effect.ignore);
  });
  return { afterSettlement, flushBufferedForListener, flushBufferedForThread };
}
