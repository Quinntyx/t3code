import {
  DEFAULT_EVENT_URGENCY,
  type EventBusError,
  type EventEmitResult,
  type EventListener,
  type EventListenerAction,
  EventListenerId,
  type EventListenerOwner,
  type EventListenerSystemKind,
  type EventScope,
  type EventSourceId,
  type EventUrgency,
  type ProviderInteractionMode,
  type RuntimeMode,
  type StreamEvent,
  StreamEventId,
  ThreadId,
  canonicalizeEventListenerAction,
  eventSourceCapabilities,
  isOneShotActionAllowedForScope,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  type EventBusGuards,
  assertCanMutateStreamEvent,
  assertEventTypeAllowedForAuthority,
} from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventCallerAuthority,
  type EventListenerRow,
  REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS,
  type StreamEventRow,
  clampEventTitle,
  clampListenerName,
  decodeScopeColumns,
  decodeSourceConfig,
  decodeUrgencyTier,
  deriveOwnerForOneShotAction,
  encodeAction,
  encodeFilters,
  encodePayloadJsonSafe,
  insertStreamEvent,
  type PendingEvent,
  encodeScopeColumns,
  eventBusError,
  mapEventError,
  ownerIdOf,
  parsePayloadJson,
} from "./EventBusModel.ts";
import type { EventBusService } from "./EventBusService.ts";

export function makeEventBusStream(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  deps: {
    readonly dispatchSingleEvent: (event: StreamEvent) => Effect.Effect<void, EventBusError>;
    readonly dispatchEventBatch: (
      events: ReadonlyArray<StreamEvent>,
    ) => Effect.Effect<void, EventBusError>;
    readonly settleAffectedThreads: (input: {
      readonly reconcileThreadIds?: ReadonlyArray<ThreadId>;
      readonly unblockedThreadIds?: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<void>;
  },
) {
  const {
    sql,
    managedPolicyOption,
    mutationPermit,
    listenerMutationPermit,
    eventDispatchPermit,
    inFlightEvents,
    nowDateTime,
    notifyChanged,
    makeId,
  } = rt;
  const {
    decodeEventRow,
    decodeListenerRow,
    cleanupPairedEventListeners,
    enablePairedEventListeners,
    assertListenerScopeAllowed,
    validateActionAndCeilings,
    assertOwnerCanReadEventRow,
    assertEventCallerAuthority,
  } = guards;
  const { dispatchSingleEvent, dispatchEventBatch, settleAffectedThreads } = deps;

  const validateEmitSourceBinding = Effect.fn("EventBusService.validateEmitSourceBinding")(
    function* (
      sourceId: EventSourceId,
      scope: EventScope,
      scopeCols: ReturnType<typeof encodeScopeColumns>,
      effectiveAuthority: EventCallerAuthority,
    ) {
      const sourceRows = yield* sql<{
        readonly source_id: string;
        readonly kind: string;
        readonly scope_kind: string;
        readonly scope_id: string | null;
        readonly config_json: string;
        readonly created_by_agent: number | null;
        readonly quarantined: number;
      }>`
        SELECT source_id, kind, scope_kind, scope_id, config_json, created_by_agent, quarantined
        FROM event_sources
        WHERE source_id = ${sourceId}
      `.pipe(mapEventError("Could not load source for event emit."));
      const sourceRow = sourceRows[0];
      if (!sourceRow || sourceRow.quarantined === 1) {
        return yield* eventBusError("Event source not found.");
      }
      if (
        sourceRow.scope_kind !== scopeCols.scopeKind ||
        sourceRow.scope_id !== scopeCols.scopeId
      ) {
        return yield* eventBusError("Event scope must match the event source scope.");
      }
      if (effectiveAuthority.kind !== "system" && effectiveAuthority.kind !== "source") {
        const config = yield* decodeSourceConfig(sourceRow.config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          config === null ||
          !eventSourceCapabilities({ id: sourceRow.source_id, config }).canTrigger
        ) {
          return yield* eventBusError(
            `Event source '${sourceRow.kind}' cannot be triggered or spoofed via direct emit.`,
          );
        }
        if (sourceRow.kind === "webhook" && managedPolicyOption._tag === "Some") {
          const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
          if (deniedOrg !== undefined) {
            return yield* eventBusError(
              `Webhook event sources are blocked by ${deniedOrg} policy.`,
            );
          }
        }
        yield* assertEventCallerAuthority(effectiveAuthority, "source_trigger", scope, {
          createdByAgent: sourceRow.created_by_agent === 1,
        });
      }
      return { isWebhook: sourceRow.kind === "webhook" };
    },
  );

  const countEventDeliveries: EventBusService["Service"]["countEventDeliveries"] = Effect.fn(
    "EventBusService.countEventDeliveries",
  )(function* (eventId) {
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM event_deliveries
      WHERE event_id = ${eventId} AND outcome = 'handled'
    `.pipe(mapEventError("Could not count event deliveries."));
    return rows[0]?.count ?? 0;
  });

  const emit: EventBusService["Service"]["emit"] = Effect.fn("EventBusService.emit")(
    function* (input, origin) {
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      const explicitEventId =
        origin?.authority?.kind === "system" && origin.eventId !== undefined
          ? origin.eventId
          : null;
      const eventId = explicitEventId ?? StreamEventId.make(yield* makeId("evt"));

      if (explicitEventId !== null) {
        const existingRows = yield* sql<StreamEventRow>`
          SELECT * FROM event_stream WHERE event_id = ${explicitEventId} LIMIT 1
        `.pipe(mapEventError("Could not check existing event id."));
        const existingRow = existingRows[0];
        if (existingRow !== undefined) {
          const decodedExisting = decodeEventRow(existingRow);
          const existingDeliverMs = Date.parse(existingRow.deliver_at);
          if (
            existingRow.status === "pending" &&
            existingRow.quarantined !== 1 &&
            !Number.isNaN(existingDeliverMs) &&
            existingDeliverMs <= DateTime.toEpochMillis(nowDt)
          ) {
            yield* dispatchSingleEvent(decodedExisting);
            const reloaded = yield* sql<StreamEventRow>`
              SELECT * FROM event_stream WHERE event_id = ${explicitEventId} LIMIT 1
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
            return { event: reloaded[0] ? decodeEventRow(reloaded[0]) : decodedExisting };
          }
          return { event: decodedExisting };
        }
      }

      let copiedRow: StreamEventRow | null = null;
      let copiedOneShotAction: EventListenerAction | undefined = undefined;
      if (input.copyFromEventId !== undefined) {
        const sourceEventRows = yield* sql<StreamEventRow>`
        SELECT * FROM event_stream WHERE event_id = ${input.copyFromEventId}
      `.pipe(mapEventError("Could not load event to copy."));
        copiedRow = sourceEventRows[0] ?? null;
        if (!copiedRow || copiedRow.quarantined === 1) {
          return yield* eventBusError(`Event to copy not found: ${input.copyFromEventId}`);
        }
        const effectiveOwner =
          origin.authority.kind === "agent" ? origin.authority.owner : undefined;
        if (effectiveOwner !== undefined) {
          yield* assertOwnerCanReadEventRow(effectiveOwner, copiedRow, origin.authority);
          if (copiedRow.event_type === "thread.lifetime_expired" && input.eventType === undefined) {
            return yield* eventBusError("System thread lifetime events cannot be cloned directly.");
          }
        }
        if (input.oneShotAction === undefined) {
          const pairedRows = yield* sql<EventListenerRow>`
          SELECT * FROM event_listeners
          WHERE paired_event_id = ${input.copyFromEventId} AND quarantined = 0
          ORDER BY created_at ASC
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
          if (pairedRows[0]) {
            const decoded = yield* decodeListenerRow(pairedRows[0]).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (decoded !== null) {
              copiedOneShotAction = decoded.action;
            }
          }
        }
      }

      const eventType = input.eventType ?? copiedRow?.event_type;
      const scope =
        input.scope ??
        (copiedRow ? decodeScopeColumns(copiedRow.scope_kind, copiedRow.scope_id) : undefined);
      if (!eventType || !scope) {
        return yield* eventBusError(
          "eventType and scope are required unless copyFromEventId is provided.",
        );
      }

      // Unified caller authority check at the EventBusService boundary.
      yield* assertEventCallerAuthority(
        origin.authority,
        origin.requireFutureDeliverAt === true ? "schedule" : "emit",
        scope,
      );

      let deliverAt = now;
      let deliverMs = DateTime.toEpochMillis(nowDt);
      if (input.deliverAt !== undefined) {
        const parsed = DateTime.make(input.deliverAt);
        if (parsed._tag === "None") {
          return yield* eventBusError(`Invalid deliverAt timestamp: ${input.deliverAt}`);
        }
        deliverAt = DateTime.formatIso(parsed.value);
        deliverMs = DateTime.toEpochMillis(parsed.value);
      }
      if (origin.requireFutureDeliverAt === true) {
        if (input.deliverAt === undefined || deliverMs <= DateTime.toEpochMillis(nowDt)) {
          return yield* eventBusError(
            "Scheduled events require a future deliverAt timestamp or positive delaySeconds; use event_emit for immediate delivery.",
          );
        }
      }

      const effectiveAuthority = origin.authority;
      yield* assertEventTypeAllowedForAuthority(effectiveAuthority, eventType);

      const scopeCols = encodeScopeColumns(scope);
      const sourceId = input.sourceId !== undefined ? input.sourceId : null;
      let isWebhook = eventType.startsWith("webhook.") || copiedRow?.is_webhook === 1;
      if (sourceId !== null) {
        const validatedSource = yield* validateEmitSourceBinding(
          sourceId,
          scope,
          scopeCols,
          effectiveAuthority,
        );
        if (validatedSource.isWebhook) {
          isWebhook = true;
        }
      }

      const urgency: EventUrgency =
        input.urgency ??
        (copiedRow
          ? decodeUrgencyTier(copiedRow.urgency, DEFAULT_EVENT_URGENCY)
          : DEFAULT_EVENT_URGENCY);
      const eventTitle = clampEventTitle(input.title ?? copiedRow?.title ?? "");
      const payload = input.payload ?? (copiedRow ? parsePayloadJson(copiedRow.payload_json) : {});

      // Explicit `null` clears any paired one-shot action when cloning; `undefined` inherits it.
      const shouldStripCopiedOneShotAction = (action: EventListenerAction): boolean => {
        switch (action.kind) {
          case "thread_unsnooze":
            return effectiveAuthority.kind !== "system";
          case "thread_wake":
          case "thread_interrupt":
            return scope.kind !== "thread" || scope.threadId !== action.threadId;
          case "bot_inbox":
          case "bot_spawn_thread":
          case "bot_dream":
          case "room_message":
          case "spawn_thread":
            return false;
          default: {
            const _exhaustive: never = action;
            return _exhaustive;
          }
        }
      };
      const effectiveOneShotAction =
        input.oneShotAction === null
          ? undefined
          : (input.oneShotAction ??
            (copiedOneShotAction !== undefined &&
            shouldStripCopiedOneShotAction(copiedOneShotAction)
              ? undefined
              : copiedOneShotAction));

      let pairedListener: EventListener | undefined = undefined;
      let preparedListener:
        | {
            readonly listenerId: EventListenerId;
            readonly owner: EventListenerOwner;
            readonly ceiling: RuntimeMode;
            readonly interactionCeiling: ProviderInteractionMode;
            readonly canonicalAction: EventListenerAction;
            readonly actionJson: string;
            readonly filterJson: string;
            readonly name: string;
            readonly systemKind: EventListenerSystemKind | null;
          }
        | undefined = undefined;

      if (effectiveOneShotAction !== undefined) {
        if (
          effectiveOneShotAction.kind === "thread_unsnooze" &&
          effectiveAuthority.kind !== "system"
        ) {
          return yield* eventBusError("Only system callers may schedule a thread_unsnooze action.");
        }
        const forbidSpawning =
          effectiveAuthority.kind === "agent" && effectiveAuthority.forbidThreadSpawning === true;
        if (
          forbidSpawning &&
          (effectiveOneShotAction.kind === "spawn_thread" ||
            effectiveOneShotAction.kind === "bot_spawn_thread")
        ) {
          return yield* eventBusError(
            "This caller is fenced to a linked environment and cannot schedule events that spawn threads.",
          );
        }
        const listenerOwner =
          effectiveAuthority.kind === "agent"
            ? effectiveAuthority.owner
            : deriveOwnerForOneShotAction(effectiveOneShotAction);
        if (
          effectiveAuthority.kind !== "agent" &&
          !isOneShotActionAllowedForScope(scope, effectiveOneShotAction)
        ) {
          return yield* eventBusError(
            `One-shot action '${effectiveOneShotAction.kind}' is not compatible with '${scope.kind}' scope.`,
          );
        }
        const ceiling: RuntimeMode =
          effectiveAuthority.kind === "agent" ? effectiveAuthority.runtimeMode : "full-access";
        const interactionCeiling: ProviderInteractionMode =
          effectiveAuthority.kind === "agent" ? effectiveAuthority.interactionMode : "default";
        const oneShotSystemKind: EventListenerSystemKind | null =
          effectiveAuthority.kind === "system" && effectiveOneShotAction.kind === "thread_unsnooze"
            ? "time_snooze"
            : null;
        yield* assertListenerScopeAllowed(listenerOwner, scope, effectiveOneShotAction);
        yield* validateActionAndCeilings(
          effectiveOneShotAction,
          ceiling,
          true,
          interactionCeiling,
          { systemKind: oneShotSystemKind },
        );
        const canonicalAction = canonicalizeEventListenerAction(effectiveOneShotAction);
        const actionJson = yield* encodeAction(canonicalAction).pipe(
          mapEventError("Could not encode paired one-shot action."),
        );
        const filterJson = yield* encodeFilters([{ fieldPath: "eventId", equals: eventId }]).pipe(
          mapEventError("Could not encode paired one-shot filter."),
        );
        const listenerId = EventListenerId.make(yield* makeId("evtlis"));
        const name = clampListenerName(eventTitle, `One-shot ${eventType}`);
        preparedListener = {
          listenerId,
          owner: listenerOwner,
          ceiling,
          interactionCeiling,
          canonicalAction,
          actionJson,
          filterJson,
          name,
          systemKind: oneShotSystemKind,
        };
      }

      const isImmediateEvent = deliverMs <= DateTime.toEpochMillis(nowDt);
      const writeTx = sql
        .withTransaction(
          Effect.gen(function* () {
            const inserted = yield* insertStreamEvent(
              rt,
              {
                id: eventId,
                sourceId,
                eventType,
                scope,
                urgency,
                title: eventTitle,
                payload,
                ...(isWebhook ? { isWebhook: true } : {}),
              },
              now,
              { origin, deliverAt },
            );
            if (isImmediateEvent && sourceId !== null) {
              yield* sql`
                UPDATE event_sources
                SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
                WHERE source_id = ${sourceId}
              `;
            }
            if (preparedListener !== undefined) {
              yield* sql`
              INSERT INTO event_listeners (
                listener_id, name, enabled, paused_by_archive, quarantined, once, system_kind, paired_event_id,
                is_catch_all_thread_listener, owner_kind, owner_id,
                scope_kind, scope_id, source_id, event_type_pattern, min_urgency, filter_json,
                action_kind, action_config_json, runtime_mode_ceiling, interaction_mode_ceiling,
                last_triggered_at, trigger_count, created_at, updated_at
              ) VALUES (
                ${preparedListener.listenerId}, ${preparedListener.name}, 1, 0, 0, 1, ${preparedListener.systemKind}, ${eventId},
                0, ${preparedListener.owner.kind}, ${ownerIdOf(preparedListener.owner)},
                ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${sourceId},
                ${eventType}, 1, ${preparedListener.filterJson},
                ${preparedListener.canonicalAction.kind}, ${preparedListener.actionJson},
                ${preparedListener.ceiling}, ${preparedListener.interactionCeiling}, NULL, 0, ${now}, ${now}
              )
            `;
            }
            return inserted;
          }),
        )
        .pipe(mapEventError("Could not emit event onto stream."));
      const event =
        preparedListener !== undefined
          ? yield* mutationPermit.withPermits(1)(listenerMutationPermit.withPermits(1)(writeTx))
          : yield* writeTx;

      if (preparedListener !== undefined) {
        const savedListenerRows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${preparedListener.listenerId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
        if (savedListenerRows[0]) {
          pairedListener = yield* decodeListenerRow(savedListenerRows[0]).pipe(
            Effect.orElseSucceed(() => undefined),
          );
        }
      }

      const nowMs = DateTime.toEpochMillis(nowDt);
      if (deliverMs <= nowMs) {
        yield* dispatchSingleEvent(event);
        const reloaded = yield* sql<StreamEventRow>`
        SELECT * FROM event_stream WHERE event_id = ${eventId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
        return {
          event: reloaded[0] ? decodeEventRow(reloaded[0]) : event,
          ...(pairedListener === undefined ? {} : { listener: pairedListener }),
        };
      }

      yield* notifyChanged;
      return {
        event,
        ...(pairedListener === undefined ? {} : { listener: pairedListener }),
      };
    },
  );

  const emitBatch: EventBusService["Service"]["emitBatch"] = Effect.fn("EventBusService.emitBatch")(
    function* (inputs, origin) {
      if (inputs.length === 0) return [];
      if (inputs.length === 1) {
        const singleEventId = origin.eventIds?.[0] ?? origin.eventId;
        return [
          yield* emit(inputs[0]!, {
            ...origin,
            ...(singleEventId !== undefined ? { eventId: singleEventId } : {}),
          }),
        ];
      }
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      const effectiveAuthority = origin.authority;
      const preparedItems: PendingEvent[] = [];
      const existingResults = new Map<number, EventEmitResult>();
      const replayPendingEvents: Array<StreamEvent> = [];
      for (let index = 0; index < inputs.length; index += 1) {
        const input = inputs[index]!;
        const eventType = input.eventType?.trim() ?? "";
        if (!eventType) {
          return yield* eventBusError("Event type is required.");
        }
        yield* assertEventTypeAllowedForAuthority(effectiveAuthority, eventType);
        const scope = input.scope;
        if (!scope) {
          return yield* eventBusError("Event scope is required for batch emit.");
        }
        yield* assertEventCallerAuthority(effectiveAuthority, "emit", scope);
        const scopeCols = encodeScopeColumns(scope);
        const sourceId = input.sourceId ?? null;
        let isWebhook = eventType.startsWith("webhook.");
        if (sourceId !== null) {
          const validatedSource = yield* validateEmitSourceBinding(
            sourceId,
            scope,
            scopeCols,
            effectiveAuthority,
          );
          if (validatedSource.isWebhook) isWebhook = true;
        }
        const deterministicId =
          effectiveAuthority.kind === "system" ? origin.eventIds?.[index] : undefined;
        if (deterministicId !== undefined) {
          const existingRows = yield* sql<StreamEventRow>`
            SELECT * FROM event_stream WHERE event_id = ${deterministicId} LIMIT 1
          `.pipe(mapEventError("Could not check existing batch event."));
          if (existingRows[0]) {
            const decodedExisting = decodeEventRow(existingRows[0]);
            existingResults.set(index, { event: decodedExisting });
            if (existingRows[0].status === "pending" && existingRows[0].quarantined !== 1) {
              replayPendingEvents.push(decodedExisting);
            }
            continue;
          }
        }
        const eventId = deterministicId ?? StreamEventId.make(yield* makeId("evt"));
        const urgency: EventUrgency = input.urgency ?? DEFAULT_EVENT_URGENCY;
        const title = clampEventTitle(input.title ?? "");
        const payload = (input.payload ?? {}) as Record<string, unknown>;
        preparedItems.push({
          id: eventId,
          sourceId,
          eventType,
          scope,
          urgency,
          title,
          payload,
          ...(isWebhook ? { isWebhook: true } : {}),
        });
      }

      if (preparedItems.length === 0) {
        if (replayPendingEvents.length > 0) {
          yield* dispatchEventBatch(replayPendingEvents);
        }
        return inputs.map((_, index) => existingResults.get(index)!);
      }

      const insertedEvents = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const results: Array<StreamEvent> = [];
            const touchedSourceIds = new Set<string>();
            for (const item of preparedItems) {
              results.push(yield* insertStreamEvent(rt, item, now, { origin }));
              if (item.sourceId !== null) touchedSourceIds.add(item.sourceId);
            }
            for (const sid of touchedSourceIds) {
              yield* sql`
                UPDATE event_sources
                SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
                WHERE source_id = ${sid}
              `;
            }
            return results;
          }),
        )
        .pipe(mapEventError("Could not emit event batch onto stream."));

      yield* dispatchEventBatch([...replayPendingEvents, ...insertedEvents]);
      const ids = insertedEvents.map((e) => e.id);
      const reloadedRows = yield* sql<StreamEventRow>`
        SELECT * FROM event_stream WHERE ${sql.in("event_id", ids)}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
      const reloadedMap = new Map(reloadedRows.map((row) => [row.event_id, decodeEventRow(row)]));
      const insertedResults = insertedEvents.map((evt) => ({
        event: reloadedMap.get(evt.id) ?? evt,
      }));
      let cursor = 0;
      return inputs.map((_, index) => existingResults.get(index) ?? insertedResults[cursor++]!);
    },
  );

  const editEvent: EventBusService["Service"]["editEvent"] = Effect.fn("EventBusService.editEvent")(
    function* (input, callerOwner, authority) {
      const prepared = yield* eventDispatchPermit.withPermits(1)(
        mutationPermit.withPermits(1)(
          listenerMutationPermit.withPermits(1)(
            Effect.gen(function* () {
              const nowDt = yield* nowDateTime;
              const now = DateTime.formatIso(nowDt);
              if (inFlightEvents.has(input.eventId)) {
                return yield* eventBusError(
                  "Event is already being delivered and cannot be edited.",
                );
              }
              const rows = yield* sql<StreamEventRow>`
              SELECT * FROM event_stream WHERE event_id = ${input.eventId}
            `.pipe(mapEventError("Could not load event to edit."));
              const existing = rows[0];
              if (!existing) {
                return yield* eventBusError("Event not found.");
              }
              if (existing.quarantined === 1) {
                return yield* eventBusError(
                  "Quarantined legacy events cannot be edited, resumed, or cancelled.",
                );
              }
              if (existing.status !== "pending" && existing.status !== "paused") {
                return yield* eventBusError(
                  "Only pending or paused scheduled events can be edited.",
                );
              }
              if ((existing.seq ?? 0) > 0) {
                return yield* eventBusError(
                  "Published events cannot be edited or cancelled once sequenced onto the append-only stream.",
                );
              }
              const existingScope = decodeScopeColumns(existing.scope_kind, existing.scope_id);
              yield* assertEventCallerAuthority(authority, "emit", existingScope);
              yield* assertCanMutateStreamEvent(authority, existing);
              if (callerOwner !== undefined && callerOwner.kind !== "global") {
                if (
                  existing.source_id !== null ||
                  existing.created_by_system === 1 ||
                  existing.event_type === "thread.lifetime_expired"
                ) {
                  return yield* eventBusError(
                    "System or source-generated events cannot be edited by this caller.",
                  );
                }
                const allowed =
                  (callerOwner.kind === "thread" &&
                    ((existing.scope_kind === "thread" &&
                      existing.scope_id === callerOwner.threadId) ||
                      (existing.scope_kind === "global" &&
                        existing.created_by_thread_id === callerOwner.threadId))) ||
                  (callerOwner.kind === "room" &&
                    existing.scope_kind === "channel" &&
                    existing.scope_id === callerOwner.roomId) ||
                  (callerOwner.kind === "bot" &&
                    ((existing.scope_kind === "bot" && existing.scope_id === callerOwner.botId) ||
                      ((existing.scope_kind === "channel" ||
                        existing.scope_kind === "global" ||
                        existing.scope_kind === "thread") &&
                        existing.created_by_bot_id === callerOwner.botId)));
                if (!allowed) {
                  return yield* eventBusError(
                    "You can only edit pending or paused events you own or within your scope.",
                  );
                }
              }

              if (input.cancel === true) {
                yield* sql`
                UPDATE event_stream
                SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
                WHERE event_id = ${input.eventId} AND status IN ('pending', 'paused')
              `.pipe(mapEventError("Could not cancel scheduled event."));
                const settlement = yield* cleanupPairedEventListeners(input.eventId);
                yield* notifyChanged;
                return {
                  event: decodeEventRow({ ...existing, status: "cancelled", next_retry_at: null }),
                  shouldDispatchNow: false,
                  reconcileThreadIds: settlement.reconcileThreadIds,
                  unblockedThreadIds: settlement.unblockedThreadIds,
                };
              }

              let nextDeliverAt = existing.deliver_at;
              let nextDeliverMs = DateTime.toEpochMillis(nowDt) + 1;
              if (input.pullForward === true) {
                nextDeliverAt = now;
                nextDeliverMs = DateTime.toEpochMillis(nowDt);
              } else if (input.deliverAt !== undefined) {
                const parsed = DateTime.make(input.deliverAt);
                if (parsed._tag === "None") {
                  return yield* eventBusError(`Invalid deliverAt timestamp: ${input.deliverAt}`);
                }
                nextDeliverAt = DateTime.formatIso(parsed.value);
                nextDeliverMs = DateTime.toEpochMillis(parsed.value);
              } else {
                const existingParsed = DateTime.make(existing.deliver_at);
                if (existingParsed._tag === "Some") {
                  nextDeliverMs = DateTime.toEpochMillis(existingParsed.value);
                }
              }

              const nextStatus: "pending" | "paused" =
                input.pullForward === true
                  ? "pending"
                  : input.paused !== undefined
                    ? input.paused
                      ? "paused"
                      : "pending"
                    : existing.status === "paused"
                      ? "paused"
                      : "pending";
              const nextTitle = clampEventTitle(input.title ?? existing.title);
              const nextUrgency =
                input.urgency !== undefined
                  ? String(input.urgency)
                  : String(decodeUrgencyTier(existing.urgency, DEFAULT_EVENT_URGENCY));
              const nextPayloadJson =
                input.payload !== undefined
                  ? encodePayloadJsonSafe(input.payload)
                  : existing.payload_json;

              const pauseSettlement = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    let settlement: {
                      readonly reconcileThreadIds: ReadonlyArray<ThreadId>;
                      readonly unblockedThreadIds: ReadonlyArray<ThreadId>;
                    } | null = null;
                    if (existing.status === "paused" && nextStatus === "pending") {
                      yield* enablePairedEventListeners(input.eventId);
                    } else if (existing.status === "pending" && nextStatus === "paused") {
                      settlement = yield* cleanupPairedEventListeners(input.eventId, "disable");
                    }
                    yield* sql`
                      UPDATE event_stream
                      SET deliver_at = ${nextDeliverAt},
                          title = ${nextTitle},
                          urgency = ${nextUrgency},
                          payload_json = ${nextPayloadJson},
                          status = ${nextStatus},
                          paused_by_archive = 0,
                          next_retry_at = NULL
                      WHERE event_id = ${input.eventId} AND status IN ('pending', 'paused')
                    `;
                    return settlement;
                  }),
                )
                .pipe(mapEventError("Could not update scheduled event."));

              const updatedEvent = decodeEventRow({
                ...existing,
                deliver_at: nextDeliverAt,
                title: nextTitle,
                urgency: nextUrgency,
                payload_json: nextPayloadJson,
                status: nextStatus,
                next_retry_at: null,
              });
              const pairedThreadRows = yield* sql<{ readonly owner_id: string }>`
                SELECT DISTINCT owner_id FROM event_listeners
                WHERE paired_event_id = ${input.eventId} AND owner_kind = 'thread'
              `.pipe(
                Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly owner_id: string }>),
              );
              return {
                event: updatedEvent,
                shouldDispatchNow:
                  nextStatus === "pending" && nextDeliverMs <= DateTime.toEpochMillis(nowDt),
                reconcileThreadIds: [
                  ...pairedThreadRows.map((row) => ThreadId.make(row.owner_id)),
                  ...(pauseSettlement?.reconcileThreadIds ?? []),
                ],
                unblockedThreadIds: pauseSettlement?.unblockedThreadIds ?? [],
              };
            }),
          ),
        ),
      );

      yield* settleAffectedThreads({
        reconcileThreadIds: prepared.reconcileThreadIds ?? [],
        unblockedThreadIds: prepared.unblockedThreadIds ?? [],
      });

      if (prepared.shouldDispatchNow) {
        yield* dispatchSingleEvent(prepared.event);
        const reloaded = yield* sql<StreamEventRow>`
        SELECT * FROM event_stream WHERE event_id = ${input.eventId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
        return { event: reloaded[0] ? decodeEventRow(reloaded[0]) : prepared.event };
      }

      yield* notifyChanged;
      return { event: prepared.event };
    },
  );

  const cancelEvent: EventBusService["Service"]["cancelEvent"] = Effect.fn(
    "EventBusService.cancelEvent",
  )(function* (input, options) {
    const outcome = yield* eventDispatchPermit.withPermits(1)(
      mutationPermit.withPermits(1)(
        listenerMutationPermit.withPermits(1)(
          Effect.gen(function* () {
            if (inFlightEvents.has(input.eventId)) {
              return { result: { eventId: input.eventId, cancelled: false }, settlement: null };
            }
            const existingRows = yield* sql<StreamEventRow>`
              SELECT * FROM event_stream WHERE event_id = ${input.eventId} LIMIT 1
            `.pipe(mapEventError("Could not load scheduled event."));
            const existing = existingRows[0];
            if (!existing) {
              return { result: { eventId: input.eventId, cancelled: false }, settlement: null };
            }
            if (existing.quarantined === 1) {
              return yield* eventBusError("Quarantined legacy events cannot be cancelled.");
            }
            const existingScope = decodeScopeColumns(existing.scope_kind, existing.scope_id);
            yield* assertEventCallerAuthority(options.authority, "emit", existingScope);
            yield* assertCanMutateStreamEvent(options.authority, existing);
            const rows = yield* sql<{ readonly event_id: string }>`
              UPDATE event_stream
              SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
              WHERE event_id = ${input.eventId}
                AND status IN ('pending', 'paused')
                AND seq = 0
              RETURNING event_id
            `.pipe(mapEventError("Could not cancel scheduled event."));
            const settlement =
              rows.length > 0 ? yield* cleanupPairedEventListeners(input.eventId) : null;
            yield* notifyChanged;
            return {
              result: { eventId: input.eventId, cancelled: rows.length > 0 },
              settlement,
            };
          }),
        ),
      ),
    );
    if (outcome.settlement !== null) {
      yield* settleAffectedThreads(outcome.settlement);
    }
    return outcome.result;
  });

  const cancelCallerOwnedEvent: EventBusService["Service"]["cancelCallerOwnedEvent"] = Effect.fn(
    "EventBusService.cancelCallerOwnedEvent",
  )(function* (input) {
    const outcome = yield* eventDispatchPermit.withPermits(1)(
      mutationPermit.withPermits(1)(
        listenerMutationPermit.withPermits(1)(
          Effect.gen(function* () {
            if (inFlightEvents.has(input.eventId)) {
              return { result: { eventId: input.eventId, cancelled: false }, settlement: null };
            }
            const existingRows = yield* sql<StreamEventRow>`
              SELECT * FROM event_stream WHERE event_id = ${input.eventId}
            `.pipe(mapEventError("Could not load event to cancel."));
            const existing = existingRows[0];
            if (
              !existing ||
              existing.quarantined === 1 ||
              (existing.status !== "pending" && existing.status !== "paused") ||
              (existing.seq ?? 0) > 0 ||
              existing.source_id !== null ||
              existing.created_by_system === 1 ||
              existing.event_type === "thread.lifetime_expired"
            ) {
              return { result: { eventId: input.eventId, cancelled: false }, settlement: null };
            }
            const existingScope = decodeScopeColumns(existing.scope_kind, existing.scope_id);
            const authCheck = yield* assertEventCallerAuthority(
              input.authority,
              "emit",
              existingScope,
            ).pipe(Effect.result);
            if (authCheck._tag === "Failure") {
              return { result: { eventId: input.eventId, cancelled: false }, settlement: null };
            }
            const rows =
              input.owner.kind === "global"
                ? yield* sql<{ readonly event_id: string }>`
                    UPDATE event_stream
                    SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
                    WHERE event_id = ${input.eventId}
                      AND status IN ('pending', 'paused')
                      AND seq = 0
                      AND source_id IS NULL
                      AND created_by_system = 0
                      AND event_type != 'thread.lifetime_expired'
                    RETURNING event_id
                  `.pipe(mapEventError("Could not cancel scheduled event."))
                : input.owner.kind === "bot"
                  ? yield* sql<{ readonly event_id: string }>`
                      UPDATE event_stream
                      SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
                      WHERE event_id = ${input.eventId}
                        AND status IN ('pending', 'paused')
                        AND seq = 0
                        AND source_id IS NULL
                        AND created_by_system = 0
                        AND event_type != 'thread.lifetime_expired'
                        AND (
                          (scope_kind = 'bot' AND scope_id = ${input.owner.botId})
                          OR ((scope_kind = 'channel' OR scope_kind = 'global' OR scope_kind = 'thread') AND created_by_bot_id = ${input.owner.botId})
                        )
                      RETURNING event_id
                    `.pipe(mapEventError("Could not cancel caller-owned bot event."))
                  : input.owner.kind === "room"
                    ? yield* sql<{ readonly event_id: string }>`
                        UPDATE event_stream
                        SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
                        WHERE event_id = ${input.eventId}
                          AND status IN ('pending', 'paused')
                          AND seq = 0
                          AND source_id IS NULL
                          AND created_by_system = 0
                          AND event_type != 'thread.lifetime_expired'
                          AND scope_kind = 'channel'
                          AND scope_id = ${input.owner.roomId}
                        RETURNING event_id
                      `.pipe(mapEventError("Could not cancel caller-owned channel event."))
                    : yield* sql<{ readonly event_id: string }>`
                        UPDATE event_stream
                        SET status = 'cancelled', paused_by_archive = 0, next_retry_at = NULL, raw_webhook_request_json = NULL
                        WHERE event_id = ${input.eventId}
                          AND status IN ('pending', 'paused')
                          AND seq = 0
                          AND source_id IS NULL
                          AND created_by_system = 0
                          AND event_type != 'thread.lifetime_expired'
                          AND (
                            (scope_kind = 'thread' AND scope_id = ${input.owner.threadId})
                            OR (scope_kind = 'global' AND created_by_thread_id = ${input.owner.threadId})
                          )
                        RETURNING event_id
                      `.pipe(mapEventError("Could not cancel caller-owned thread event."));
            const settlement =
              rows.length > 0 ? yield* cleanupPairedEventListeners(input.eventId) : null;
            if (rows.length > 0) {
              yield* notifyChanged;
            }
            return {
              result: { eventId: input.eventId, cancelled: rows.length > 0 },
              settlement,
            };
          }),
        ),
      ),
    );
    if (outcome.settlement !== null) {
      yield* settleAffectedThreads(outcome.settlement);
    }
    return outcome.result;
  });

  const getStreamFrontier: EventBusService["Service"]["getStreamFrontier"] = Effect.fn(
    "EventBusService.getStreamFrontier",
  )(function* () {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const metaRows = yield* sql<{
            readonly log_id: string;
            readonly pruned_through_seq: number | null;
          }>`
            SELECT log_id, pruned_through_seq FROM event_stream_meta WHERE singleton = 1
          `;
          const maxRows = yield* sql<{ readonly max_seq: number | null }>`
            SELECT MAX(seq) AS max_seq FROM event_stream WHERE seq > 0
          `;
          return {
            logId: metaRows[0]?.log_id ?? "",
            latestSeq: Math.max(maxRows[0]?.max_seq ?? 0, metaRows[0]?.pruned_through_seq ?? 0),
          };
        }),
      )
      .pipe(mapEventError("Could not read event stream frontier."));
  });

  const getScopedStreamFrontier: EventBusService["Service"]["getScopedStreamFrontier"] = Effect.fn(
    "EventBusService.getScopedStreamFrontier",
  )(function* (scope, options) {
    const scopeCols = encodeScopeColumns(scope);
    const scopeKey = scopeCols.scopeId ?? "";
    const systemLifecycleOnly = options?.systemLifecycleOnly === true;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const metaRows = yield* sql<{ readonly log_id: string }>`
            SELECT log_id FROM event_stream_meta WHERE singleton = 1
          `;
          const scopePruneRows = yield* sql<{
            readonly pruned_through_seq: number | null;
            readonly pruned_system_lifecycle_seq: number | null;
          }>`
            SELECT pruned_through_seq, pruned_system_lifecycle_seq
            FROM event_stream_scope_prunes
            WHERE scope_kind = ${scopeCols.scopeKind} AND scope_key = ${scopeKey}
          `;
          const conditions = [
            sql`seq > 0`,
            sql`status <> 'cancelled'`,
            sql`quarantined = 0`,
            sql`scope_kind = ${scopeCols.scopeKind}`,
            sql`scope_id IS ${scopeCols.scopeId}`,
            ...(systemLifecycleOnly
              ? [
                  sql`created_by_system = 1`,
                  sql`created_by_thread_id IS NULL`,
                  sql`created_by_bot_id IS NULL`,
                  sql.in("event_type", [...REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS]),
                ]
              : []),
          ];
          const maxRows = yield* sql<{ readonly max_seq: number | null }>`
            SELECT MAX(seq) AS max_seq FROM event_stream WHERE ${sql.and(conditions)}
          `;
          const prunedWatermark = systemLifecycleOnly
            ? (scopePruneRows[0]?.pruned_system_lifecycle_seq ?? 0)
            : (scopePruneRows[0]?.pruned_through_seq ?? 0);
          return {
            logId: metaRows[0]?.log_id ?? "",
            latestSeq: Math.max(maxRows[0]?.max_seq ?? 0, prunedWatermark),
          };
        }),
      )
      .pipe(mapEventError("Could not read scoped event stream frontier."));
  });

  const listUpcomingForScope: EventBusService["Service"]["listUpcomingForScope"] = Effect.fn(
    "EventBusService.listUpcomingForScope",
  )(function* (scope, limit = 50) {
    const bounded = Math.max(1, Math.min(200, limit));
    const scopeCols = encodeScopeColumns(scope);
    const rows = yield* sql<StreamEventRow>`
              SELECT * FROM event_stream
              WHERE status IN ('pending', 'paused') AND quarantined = 0 AND scope_kind = ${scopeCols.scopeKind} AND scope_id IS ${scopeCols.scopeId}
              ORDER BY deliver_at ASC
              LIMIT ${bounded}
            `;
    return rows.map(decodeEventRow);
  }, mapEventError("Could not list upcoming events."));

  const listUpcomingCreatedByThread: EventBusService["Service"]["listUpcomingCreatedByThread"] =
    Effect.fn("EventBusService.listUpcomingCreatedByThread")(function* (threadId, limit = 50) {
      const bounded = Math.max(1, Math.min(200, limit));
      const rows = yield* sql<StreamEventRow>`
          SELECT * FROM event_stream
          WHERE status IN ('pending', 'paused')
            AND quarantined = 0
            AND scope_kind = 'global'
            AND created_by_thread_id = ${threadId}
          ORDER BY deliver_at ASC
          LIMIT ${bounded}
        `;
      return rows.map(decodeEventRow);
    }, mapEventError("Could not list thread-created global upcoming events."));

  return {
    countEventDeliveries,
    emit,
    emitBatch,
    editEvent,
    cancelEvent,
    cancelCallerOwnedEvent,
    getStreamFrontier,
    getScopedStreamFrontier,
    listUpcomingForScope,
    listUpcomingCreatedByThread,
  };
}
