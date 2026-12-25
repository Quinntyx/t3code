import {
  EnvironmentId,
  type EventBusError,
  type EventGroupGap,
  type EventGroupReason,
  EventListenerId,
  type StreamEvent,
  StreamEventId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import * as Metrics from "../observability/Metrics.ts";
import {
  buildEventGroup,
  makeEventBusDeliveryState,
  remoteGapEvent,
} from "./EventBusDeliveryState.ts";
import { makeEventBusFlush } from "./EventBusFlush.ts";
import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventListenerRow,
  type EventRemoteDeliveryResult,
  MAX_EVENT_DELIVERY_ATTEMPTS,
  type StreamEventRow,
  decodeRawWebhookRequestOption,
  encodeScopeColumns,
  eventMatchesListener,
  mapEventError,
} from "./EventBusModel.ts";
import { makeEventBusSweep } from "./EventBusSweep.ts";

export function makeEventBusDispatch(rt: EventBusRuntime, guards: EventBusGuards) {
  const {
    sql,
    mutationPermit,
    listenerMutationPermit,
    eventDispatchPermit,
    inFlightEvents,
    executorRef,
    nowDateTime,
    notifyChanged,
    allocateNextEventSeq,
  } = rt;
  const {
    decodeEventRow,
    decodeListenerRow,
    reconcileThreadWaitProjection,
    cleanupDrainedEvents,
    validateActiveListener,
  } = guards;

  const state = makeEventBusDeliveryState(rt, guards);
  const {
    hasOtherActiveBlockersForThread,
    verifyEventSourceLive,
    isOverriddenBySpecificBotListener,
    deliveryClaim,
    consolidateWakes,
    decideForRow,
    disarmEarlierBlocker,
    insertLocalBufferedDeliveries,
    clearLocalBufferOverflowGaps,
    buildRemoteDeliveryKey,
    recordRemoteReceipts,
    insertRemoteBufferedDeliveries,
    finalizeDeliveredListeners,
  } = state;

  const { afterSettlement, flushBufferedForListener, flushBufferedForThread } = makeEventBusFlush(
    rt,
    guards,
    state,
  );

  const allocatePublishedEventSeqIfNeeded = Effect.fn(
    "EventBusService.allocatePublishedEventSeqIfNeeded",
  )(function* (currentRow: StreamEventRow, event: StreamEvent, now: string) {
    if ((currentRow.seq ?? 0) > 0) {
      return event;
    }
    const publishedSeq = yield* mutationPermit
      .withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const checkRows = yield* sql<{ readonly seq: number }>`
              SELECT seq FROM event_stream WHERE event_id = ${event.id}
            `;
            const existingSeq = checkRows[0]?.seq ?? 0;
            if (existingSeq > 0) return existingSeq;
            const nextSeq = yield* allocateNextEventSeq;
            yield* sql`
              UPDATE event_stream
              SET seq = ${nextSeq}
              WHERE event_id = ${event.id} AND seq = 0
            `;
            if (currentRow.source_id !== null) {
              yield* sql`
                UPDATE event_sources
                SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
                WHERE source_id = ${currentRow.source_id}
              `;
            }
            return nextSeq;
          }),
        ),
      )
      .pipe(mapEventError("Could not allocate event publication seq."));
    return { ...event, seq: publishedSeq } satisfies StreamEvent;
  });

  const deliverRemoteEventGroup = Effect.fn("EventBusService.deliverRemoteEventGroup")(
    function* (input: {
      readonly listenerId: EventListenerId;
      readonly sourceEnvironmentId?: EnvironmentId;
      readonly remoteLogId?: string | null;
      readonly expectedRevision?: number;
      readonly events: ReadonlyArray<StreamEvent>;
      readonly gap?: EventGroupGap | undefined;
      readonly reason: EventGroupReason;
    }): Effect.fn.Return<EventRemoteDeliveryResult, EventBusError> {
      if (input.events.length === 0 && input.gap === undefined) {
        return { status: "dropped" };
      }
      const claim = deliveryClaim();
      if (!claim.take(input.listenerId)) {
        return { status: "retry" };
      }
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          const executor = yield* Ref.get(executorRef);
          if (executor === null) {
            return { status: "retry" as const };
          }
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);

          const prepared = yield* listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              const rows = yield* sql<EventListenerRow & { readonly pending_retry: number }>`
                SELECT l.*, EXISTS (
                  SELECT 1 FROM event_remote_buffered_deliveries b
                  WHERE b.listener_id = l.listener_id AND b.retry_key IS NOT NULL AND b.buffer_reason = 'paused'
                ) AS pending_retry
                FROM event_listeners l WHERE l.listener_id = ${input.listenerId}
                `.pipe(mapEventError("Could not load remote listener."));
              const liveRow = rows[0];
              if (!liveRow || liveRow.quarantined === 1 || liveRow.paused_by_archive === 1) {
                return { kind: "dropped" as const };
              }
              const claimedDbRevision = liveRow.revision ?? 1;
              if (
                input.expectedRevision !== undefined &&
                claimedDbRevision !== input.expectedRevision
              ) {
                return { kind: "retry" as const };
              }
              const liveListener = yield* decodeListenerRow(liveRow);
              if (
                input.sourceEnvironmentId !== undefined &&
                liveListener.sourceEnvironmentId !== input.sourceEnvironmentId
              ) {
                return { kind: "retry" as const };
              }

              // Re-verify events against the LIVE listener binding (peer, source, scope, pattern,
              // filters, and server provenance) so an edit while the pull was in flight can never
              // deliver old-binding events under the new binding.
              let rematchedEvents = input.events.filter((evt) =>
                eventMatchesListener(liveListener, evt),
              );
              // Filter out any remote events already durably receipted for this (peer, log, listener)
              // so a failed cursor write followed by new arrivals never replays delivered content.
              const remoteOrigin = {
                sourceEnvironmentId:
                  input.sourceEnvironmentId ?? liveListener.sourceEnvironmentId ?? null,
                remoteLogId: input.remoteLogId ?? null,
              };
              if (
                remoteOrigin.sourceEnvironmentId !== null &&
                input.remoteLogId != null &&
                input.remoteLogId.length > 0 &&
                rematchedEvents.length > 0
              ) {
                const candidateSeqs = rematchedEvents
                  .map((evt) => evt.seq)
                  .filter((seq): seq is number => typeof seq === "number" && seq > 0);
                if (candidateSeqs.length > 0) {
                  const receiptRows = yield* sql<{ readonly seq: number }>`
                    SELECT seq FROM event_remote_receipts
                    WHERE source_environment_id = ${remoteOrigin.sourceEnvironmentId}
                      AND log_id = ${input.remoteLogId}
                      AND listener_id = ${liveListener.id}
                      AND ${sql.in("seq", candidateSeqs)}
                  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly seq: number }>));
                  if (receiptRows.length > 0) {
                    const seenSeqs = new Set(receiptRows.map((row) => row.seq));
                    rematchedEvents = rematchedEvents.filter(
                      (evt) => evt.seq === undefined || !seenSeqs.has(evt.seq),
                    );
                  }
                }
              }
              if (liveListener.enabled && liveRow.pending_retry) {
                if (liveRow.flush_retry_at && liveRow.flush_retry_at > now)
                  return { kind: "retry" as const };
                return {
                  kind: "resume_retry" as const,
                  hasMore: rematchedEvents.length > 0,
                  postRevision: claimedDbRevision,
                };
              }
              const otherBlockersActive =
                liveListener.action.kind === "thread_wake"
                  ? yield* hasOtherActiveBlockersForThread(
                      liveListener.action.threadId,
                      liveListener.id,
                    )
                  : false;
              const decision = decideForRow({
                liveRow,
                liveListener,
                trigger: "live",
                otherBlockersActive,
                hasMatchedEvents: rematchedEvents.length > 0,
                hasGap: input.gap !== undefined,
                nowMs: DateTime.toEpochMillis(nowDt),
                nowIso: now,
              });
              if (decision.kind === "drop") {
                return { kind: "dropped" as const, postRevision: claimedDbRevision };
              }
              if (decision.kind === "buffer_paused") {
                yield* insertRemoteBufferedDeliveries(
                  liveListener,
                  rematchedEvents,
                  input.gap,
                  "paused",
                  now,
                  remoteOrigin,
                );
                yield* notifyChanged;
                return { kind: "buffered" as const, postRevision: claimedDbRevision };
              }

              const dispatchAllowed = yield* validateActiveListener(liveListener, "default").pipe(
                Effect.result,
              );
              if (dispatchAllowed._tag === "Failure") {
                yield* Effect.logWarning(
                  "Skipping remote event listener blocked at dispatch time",
                  {
                    listenerId: liveListener.id,
                    reason: dispatchAllowed.failure.message,
                  },
                );
                return { kind: "dropped" as const, postRevision: claimedDbRevision };
              }

              if (decision.kind === "buffer_blocked") {
                yield* insertRemoteBufferedDeliveries(
                  liveListener,
                  rematchedEvents,
                  input.gap,
                  "blocked",
                  now,
                  remoteOrigin,
                );
                if (decision.disarmSelf) {
                  const disarmed = yield* disarmEarlierBlocker(
                    liveListener,
                    claimedDbRevision,
                    now,
                  );
                  yield* notifyChanged;
                  return {
                    kind: "satisfied_buffered" as const,
                    postRevision: disarmed.revision,
                    reconcileThreadId:
                      disarmed.updated && liveListener.once && liveListener.owner.kind === "thread"
                        ? liveListener.owner.threadId
                        : null,
                  };
                }
                yield* notifyChanged;
                return { kind: "buffered" as const, postRevision: claimedDbRevision };
              }

              if (decision.kind === "buffer_debounce") {
                yield* insertRemoteBufferedDeliveries(
                  liveListener,
                  rematchedEvents,
                  input.gap,
                  "debounce",
                  now,
                  remoteOrigin,
                );
                yield* sql`
                  UPDATE event_listeners
                  SET debounce_started_at = ${decision.startedAt},
                      debounce_flush_at = ${decision.flushAt}
                  WHERE listener_id = ${liveListener.id}
                `.pipe(mapEventError("Could not persist debounce schedule."));
                yield* notifyChanged;
                return { kind: "buffered" as const, postRevision: claimedDbRevision };
              }

              return {
                kind: "ready" as const,
                liveListener,
                rematchedEvents,
                remoteOrigin,
                claimedDbRevision,
                isGapOnly: decision.isGapOnly,
                ...(yield* consolidateWakes(
                  claim,
                  liveListener,
                  now,
                  decision.consolidateThreadBlocked,
                )),
              };
            }),
          );

          if (prepared.kind === "resume_retry") {
            yield* claim.release;
            yield* flushBufferedForListener(input.listenerId, "retry");
            if (prepared.hasMore) return { status: "retry" as const };
            const remaining = yield* sql`
              SELECT 1 FROM event_remote_buffered_deliveries
              WHERE listener_id = ${input.listenerId} AND retry_key IS NOT NULL LIMIT 1
            `.pipe(mapEventError("Could not check pending peer deliveries."));
            return remaining.length
              ? { status: "retry" as const }
              : { status: "delivered" as const, postRevision: prepared.postRevision };
          }
          if (prepared.kind === "retry") return { status: "retry" as const };
          if (prepared.kind === "dropped") {
            return {
              status: "dropped" as const,
              ...(prepared.postRevision !== undefined
                ? { postRevision: prepared.postRevision }
                : {}),
            };
          }
          if (prepared.kind === "buffered") {
            return { status: "delivered" as const, postRevision: prepared.postRevision };
          }
          if (prepared.kind === "satisfied_buffered") {
            if (prepared.reconcileThreadId !== null) {
              yield* reconcileThreadWaitProjection(prepared.reconcileThreadId).pipe(Effect.ignore);
            }
            return { status: "delivered" as const, postRevision: prepared.postRevision };
          }

          const {
            liveListener,
            rematchedEvents,
            remoteOrigin,
            claimedDbRevision,
            isGapOnly,
            consolidatedBuffered,
            consolidatedSnapshots,
            overflowGap,
            hasRemainingSiblingGroups,
          } = prepared;
          const group = buildEventGroup(
            consolidatedBuffered,
            consolidatedBuffered.length ? "resumed" : input.reason,
            {
              gap: input.gap ?? overflowGap,
              fallbackNow: now,
              live: rematchedEvents,
              remoteLogId: input.remoteLogId ?? "",
            },
          );
          const carrierEvent = group.events.at(-1) ?? remoteGapEvent(liveListener, group.gap, now);

          const remoteDeliveryKey = buildRemoteDeliveryKey({
            ...remoteOrigin,
            events: rematchedEvents,
            gap: group.gap,
          });
          const outcome = yield* executor({
            event: carrierEvent,
            group,
            listener: liveListener,
            deliveryKey: remoteDeliveryKey,
          });
          if (outcome === "retry") {
            if (rematchedEvents.length && input.remoteLogId) {
              yield* listenerMutationPermit.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* sql`
                    SELECT 1 FROM event_listeners
                    WHERE listener_id = ${liveListener.id} AND revision = ${claimedDbRevision}
                  `.pipe(mapEventError("Could not check remote listener revision."));
                  if (current.length)
                    yield* insertRemoteBufferedDeliveries(
                      liveListener,
                      rematchedEvents,
                      input.gap,
                      "paused",
                      now,
                      {
                        ...remoteOrigin,
                        retryKey: remoteDeliveryKey,
                      },
                    );
                }),
              );
            }
            return { status: "retry" as const };
          }

          const settledResult = yield* listenerMutationPermit
            .withPermits(1)(
              sql.withTransaction(
                Effect.gen(function* () {
                  const result = yield* finalizeDeliveredListeners({
                    primary: {
                      listener: liveListener,
                      claimedDbRevision,
                      clearFlushRetry: true,
                      isGapOnly,
                    },
                    deliveredEntries: consolidatedBuffered,
                    consolidatedSnapshots,
                    outcome,
                    now,
                  });
                  yield* clearLocalBufferOverflowGaps(
                    consolidatedBuffered.map((entry) => entry.listenerId),
                  );
                  yield* recordRemoteReceipts({
                    ...remoteOrigin,
                    listenerId: liveListener.id,
                    events: rematchedEvents,
                    now,
                  });
                  return result;
                }),
              ),
            )
            .pipe(Effect.result);
          if (settledResult._tag === "Failure") {
            yield* Effect.logWarning(
              "Failed to persist remote delivery settlement and receipts; scheduling retry",
              { listenerId: liveListener.id },
            );
            return { status: "retry" as const };
          }
          const settled = settledResult.success;
          yield* afterSettlement(settled, {
            siblingThread:
              hasRemainingSiblingGroups && liveListener.action.kind === "thread_wake"
                ? liveListener.action.threadId
                : undefined,
          });
          return {
            status: "delivered" as const,
            postRevision: settled.primaryPostRevision ?? claimedDbRevision,
          };
        }),
        claim.release,
      );
    },
  );

  const dispatchSingleScopeEventBatch = Effect.fn("EventBusService.dispatchSingleScopeEventBatch")(
    function* (events: ReadonlyArray<StreamEvent>) {
      if (events.length === 0) return;
      const executor = yield* Ref.get(executorRef);
      if (executor === null) return;
      const claimedEvents: Array<StreamEvent> = [];
      yield* eventDispatchPermit.withPermits(1)(
        Effect.sync(() => {
          for (const event of events) {
            if (!inFlightEvents.has(event.id)) {
              inFlightEvents.add(event.id);
              claimedEvents.push(event);
            }
          }
        }),
      );
      if (claimedEvents.length === 0) return;

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);
          const firstEvent = claimedEvents[0]!;
          const scopeCols = encodeScopeColumns(firstEvent.scope);

          // Enforce live source state and policy per event before dispatching to any listener.
          const liveEvents: Array<StreamEvent> = [];
          const sourceRows = new Map<StreamEventId, StreamEventRow>();
          let batchMutatedVisibleState = false;
          for (const evt of claimedEvents) {
            const rows = yield* sql<StreamEventRow>`
            SELECT * FROM event_stream WHERE event_id = ${evt.id}
`.pipe(mapEventError("Could not read event stream row."));
            const currentRow = rows[0];
            if (!currentRow || currentRow.status !== "pending" || currentRow.quarantined === 1)
              continue;
            if (currentRow.deliver_at > now) continue;
            if (currentRow.next_retry_at !== null && currentRow.next_retry_at > now) continue;
            const liveSource = yield* verifyEventSourceLive(currentRow, scopeCols, now);
            if (liveSource.cancelled) continue;
            const publishedEvt = yield* allocatePublishedEventSeqIfNeeded(
              currentRow,
              decodeEventRow(currentRow),
              now,
            );
            liveEvents.push(publishedEvt);
            sourceRows.set(evt.id, currentRow);
            batchMutatedVisibleState ||=
              currentRow.source_id !== null ||
              (currentRow.seq ?? 0) === 0 ||
              currentRow.deliver_at > currentRow.created_at;
          }
          if (liveEvents.length === 0) return;
          const candidateRows = yield* sql<EventListenerRow>`
                SELECT * FROM event_listeners
                WHERE quarantined = 0
                  AND paused_by_archive = 0
                  AND source_environment_id IS NULL
                  AND (enabled = 1 OR (user_paused = 1 AND pause_behavior = 'buffer'))
                  AND (
                    scope_kind = 'global'
                    OR (scope_kind = ${scopeCols.scopeKind} AND scope_id IS ${scopeCols.scopeId})
                  )
`.pipe(mapEventError("Could not query event listeners."));
          const retryEventIds = new Set<StreamEventId>();
          for (const row of candidateRows) {
            const initialListener = yield* decodeListenerRow(row).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (initialListener === null) continue;
            const initialMatched = liveEvents.filter((evt) =>
              eventMatchesListener(initialListener, evt),
            );
            if (initialMatched.length === 0) continue;

            const claim = deliveryClaim();
            if (initialListener.once && !claim.take(initialListener.id)) {
              for (const evt of initialMatched) retryEventIds.add(evt.id);
              continue;
            }

            yield* Effect.ensuring(
              Effect.gen(function* () {
                const claimed = yield* listenerMutationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const liveRows = yield* sql<EventListenerRow>`
                      SELECT * FROM event_listeners WHERE listener_id = ${initialListener.id}
                    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
                    const liveRow = liveRows[0];
                    if (!liveRow || liveRow.quarantined === 1 || liveRow.paused_by_archive === 1) {
                      return null;
                    }
                    const liveListener = yield* decodeListenerRow(liveRow).pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (liveListener === null) return null;
                    const isPausedBuffer =
                      !liveListener.enabled &&
                      liveRow.user_paused === 1 &&
                      (liveListener.pauseBehavior ?? "buffer") === "buffer";
                    if (!liveListener.enabled && !isPausedBuffer) return null;

                    const existingDeliveries = yield* sql<{ readonly event_id: string }>`
                      SELECT event_id FROM event_deliveries
                      WHERE listener_id = ${liveListener.id}
                        AND ${sql.in(
                          "event_id",
                          liveEvents.map((evt) => evt.id),
                        )}
                    `.pipe(
                      Effect.orElseSucceed(
                        () => [] as ReadonlyArray<{ readonly event_id: string }>,
                      ),
                    );
                    const alreadyDeliveredSet = new Set(existingDeliveries.map((d) => d.event_id));
                    const matchedEvents: Array<StreamEvent> = [];
                    for (const evt of liveEvents) {
                      if (alreadyDeliveredSet.has(evt.id)) continue;
                      if (!eventMatchesListener(liveListener, evt)) continue;
                      if (yield* isOverriddenBySpecificBotListener(liveListener, evt, scopeCols)) {
                        continue;
                      }
                      const original = sourceRows.get(evt.id);
                      if (!original) continue;
                      if ((yield* verifyEventSourceLive(original, scopeCols, now)).cancelled) {
                        sourceRows.delete(evt.id);
                        continue;
                      }
                      matchedEvents.push(evt);
                    }
                    if (matchedEvents.length === 0) return null;

                    const dispatchAllowed = yield* validateActiveListener(
                      liveListener,
                      "default",
                    ).pipe(Effect.result);
                    if (dispatchAllowed._tag === "Failure") {
                      yield* Effect.logWarning("Skipping event listener blocked at dispatch time", {
                        listenerId: liveListener.id,
                        eventId: matchedEvents[0]!.id,
                        reason: dispatchAllowed.failure.message,
                      });
                      return null;
                    }

                    const claimedDbRevision = liveRow.revision ?? 1;
                    const otherBlockersActive =
                      liveListener.action.kind === "thread_wake"
                        ? yield* hasOtherActiveBlockersForThread(
                            liveListener.action.threadId,
                            liveListener.id,
                          )
                        : false;
                    const decision = decideForRow({
                      liveRow,
                      liveListener,
                      trigger: "live",
                      otherBlockersActive,
                      hasMatchedEvents: matchedEvents.length > 0,
                      hasGap: false,
                      nowMs: DateTime.toEpochMillis(nowDt),
                      nowIso: now,
                    });
                    if (decision.kind === "drop") return null;
                    if (
                      decision.kind === "buffer_paused" ||
                      decision.kind === "buffer_blocked" ||
                      decision.kind === "buffer_debounce"
                    ) {
                      const reason =
                        decision.kind === "buffer_paused"
                          ? "paused"
                          : decision.kind === "buffer_blocked"
                            ? "blocked"
                            : "debounce";
                      yield* insertLocalBufferedDeliveries(
                        liveListener.id,
                        matchedEvents.map((e) => e.id),
                        reason,
                        now,
                      );
                      let reconcileThreadId: ThreadId | null = null;
                      if (decision.kind === "buffer_blocked" && decision.disarmSelf) {
                        const disarmed = yield* disarmEarlierBlocker(
                          liveListener,
                          claimedDbRevision,
                          now,
                        );
                        if (
                          disarmed.updated &&
                          liveListener.once &&
                          liveListener.owner.kind === "thread"
                        ) {
                          reconcileThreadId = liveListener.owner.threadId;
                        }
                      }
                      if (decision.kind === "buffer_debounce") {
                        yield* sql`
                        UPDATE event_listeners
                        SET debounce_started_at = ${decision.startedAt},
                            debounce_flush_at = ${decision.flushAt}
                        WHERE listener_id = ${liveListener.id}
                      `.pipe(mapEventError("Could not persist debounce schedule."));
                      }
                      return { mode: "buffered" as const, reconcileThreadId };
                    }
                    return {
                      mode: "execute" as const,
                      liveListener,
                      matchedEvents,
                      claimedDbRevision,
                      ...(yield* consolidateWakes(
                        claim,
                        liveListener,
                        now,
                        decision.consolidateThreadBlocked,
                      )),
                    };
                  }),
                );
                if (claimed === null) return;
                batchMutatedVisibleState = true;
                if (claimed.mode === "buffered") {
                  if (claimed.reconcileThreadId !== null) {
                    yield* reconcileThreadWaitProjection(claimed.reconcileThreadId).pipe(
                      Effect.ignore,
                    );
                  }
                  return;
                }

                const {
                  liveListener,
                  matchedEvents,
                  claimedDbRevision,
                  consolidatedBuffered,
                  consolidatedSnapshots,
                  overflowGap,
                  hasRemainingSiblingGroups,
                } = claimed;
                const group = buildEventGroup(
                  consolidatedBuffered,
                  consolidatedBuffered.length ? "resumed" : "immediate",
                  { gap: overflowGap, fallbackNow: now, live: matchedEvents },
                );
                const primaryEvent = matchedEvents[matchedEvents.length - 1]!;
                const raw = sourceRows.get(primaryEvent.id)?.raw_webhook_request_json;
                const request = raw == null ? undefined : decodeRawWebhookRequestOption(raw);
                const outcome = yield* executor({
                  event: primaryEvent,
                  group,
                  listener: liveListener,
                  ...(request?._tag === "Some" ? { rawWebhookRequest: request.value } : {}),
                });
                if (
                  primaryEvent.isWebhook === true ||
                  (primaryEvent.sourceId !== null && primaryEvent.eventType.startsWith("webhook."))
                ) {
                  yield* Metrics.increment(Metrics.webhookRunsTotal, {
                    outcome:
                      outcome === "handled"
                        ? "started"
                        : outcome === "retry"
                          ? "failed"
                          : "skipped",
                  }).pipe(Effect.ignore);
                }
                if (outcome === "retry") {
                  for (const evt of matchedEvents) retryEventIds.add(evt.id);
                  return;
                }
                const settled = yield* listenerMutationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    for (const evt of matchedEvents) {
                      yield* sql`
                      INSERT OR IGNORE INTO event_deliveries (
                        event_id, listener_id, outcome, status, buffer_reason, buffered_at, delivered_at
                      ) VALUES (${evt.id}, ${liveListener.id}, ${outcome}, 'delivered', NULL, NULL, ${now})
                    `.pipe(Effect.ignore);
                    }
                    yield* clearLocalBufferOverflowGaps(
                      consolidatedBuffered.map((entry) => entry.listenerId),
                    );
                    return yield* finalizeDeliveredListeners({
                      primary: {
                        listener: liveListener,
                        claimedDbRevision,
                        clearFlushRetry: true,
                      },
                      deliveredEntries: consolidatedBuffered,
                      consolidatedSnapshots,
                      outcome,
                      now,
                    });
                  }),
                );
                yield* afterSettlement(settled, {
                  batchNotification: true,
                  siblingThread:
                    hasRemainingSiblingGroups && liveListener.action.kind === "thread_wake"
                      ? liveListener.action.threadId
                      : undefined,
                });
              }),
              claim.release,
            );
          }

          for (const evt of liveEvents) {
            const original = sourceRows.get(evt.id);
            if (!original) continue;
            if (!retryEventIds.has(evt.id)) {
              yield* sql`
                UPDATE event_stream
                SET status = 'delivered', delivered_at = ${now}, next_retry_at = NULL
                WHERE event_id = ${evt.id} AND status = 'pending' AND deliver_at = ${original.deliver_at}
              `.pipe(Effect.ignore);
            } else {
              batchMutatedVisibleState = true;
              const nextAttempts = original.attempts + 1;
              if (nextAttempts < MAX_EVENT_DELIVERY_ATTEMPTS) {
                const backoffSeconds = 30 * 2 ** (nextAttempts - 1);
                const nextRetryAt = DateTime.formatIso(
                  DateTime.addDuration(nowDt, Duration.seconds(backoffSeconds)),
                );
                yield* sql`
                  UPDATE event_stream
                  SET attempts = ${nextAttempts},
                      next_retry_at = ${nextRetryAt}
                  WHERE event_id = ${evt.id} AND status = 'pending'
                `.pipe(Effect.ignore);
                continue;
              }
              yield* Effect.logWarning(
                "Batch event delivery exceeded max retries; marking failed",
                {
                  eventId: evt.id,
                  eventType: evt.eventType,
                  attempts: nextAttempts,
                },
              );
              yield* sql`
                  UPDATE event_stream
                  SET status = 'failed',
                      attempts = ${nextAttempts},
                      next_retry_at = NULL
                  WHERE event_id = ${evt.id} AND status = 'pending'
                `.pipe(Effect.ignore);
            }
            const pairedSettlement = yield* listenerMutationPermit.withPermits(1)(
              cleanupDrainedEvents([evt.id]),
            );
            if (
              pairedSettlement.reconcileThreadIds.length > 0 ||
              pairedSettlement.unblockedThreadIds.length > 0
            ) {
              batchMutatedVisibleState = true;
            }
            for (const tid of pairedSettlement.reconcileThreadIds) {
              yield* reconcileThreadWaitProjection(tid).pipe(Effect.ignore);
            }
            for (const tid of pairedSettlement.unblockedThreadIds) {
              yield* flushBufferedForThread(tid, "resumed").pipe(Effect.ignore);
            }
          }
          if (batchMutatedVisibleState) {
            yield* notifyChanged;
          }
        }),
        Effect.sync(() => {
          for (const evt of claimedEvents) {
            inFlightEvents.delete(evt.id);
          }
        }),
      );
    },
  );

  const dispatchSingleEvent = Effect.fn("EventBusService.dispatchSingleEvent")(function* (
    event: StreamEvent,
  ) {
    yield* dispatchSingleScopeEventBatch([event]);
  });
  const dispatchEventBatch = Effect.fn("EventBusService.dispatchEventBatch")(function* (
    events: ReadonlyArray<StreamEvent>,
  ) {
    if (events.length === 0) return;
    const groupsByScope = Map.groupBy(events, (event) => {
      const cols = encodeScopeColumns(event.scope);
      return `${cols.scopeKind}:${cols.scopeId ?? ""}`;
    });
    for (const bucket of groupsByScope.values()) {
      yield* dispatchSingleScopeEventBatch(bucket);
    }
  });

  const { runDueWork } = makeEventBusSweep(rt, guards, {
    dispatchSingleEvent,
    flushBufferedForListener,
    flushBufferedForThread,
  });

  return {
    dispatchSingleEvent,
    dispatchEventBatch,
    flushBufferedForListener,
    flushBufferedForThread,
    deliverRemoteEventGroup,
    runDueWork,
  };
}
