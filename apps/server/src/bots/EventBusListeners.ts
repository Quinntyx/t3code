import {
  AutomationId,
  CommandId,
  EnvironmentId,
  type EventBusError,
  type EventListenerAwaitMode,
  EventListenerId,
  type EventListenerUpsertInput,
  LIFETIME_LISTENER_PREFIX,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  StreamEventId,
  eventListenerCapabilities,
  canonicalizeEventListenerAction,
  isProtectedSystemListenerId,
  isRuntimeModeAbove,
  isTimeSnoozeListenerId,
  threadWatchSourceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventListenerRow,
  type EventListenerUpsertOptions,
  computeNextFireAt,
  decodeAction,
  decodeSourceConfig,
  decodeUrgencyTier,
  encodeAction,
  encodeFilters,
  encodeScopeColumns,
  eventBusError,
  mapEventError,
  listenerSettings,
  listenerLifecycle,
  ownerIdOf,
  scheduleListenerId,
} from "./EventBusModel.ts";
import { type ThreadLifecycleTrigger, decideListenerLifecycleAction } from "./EventBusPolicies.ts";
import type { EventBusService } from "./EventBusService.ts";

const isManagedListener = (kind: string | null | undefined) =>
  kind === "quota_resume" ||
  kind === "pull_request_watch" ||
  kind === "thread_watch" ||
  kind === "time_snooze";

export function makeEventBusListeners(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  deps: {
    readonly settleAffectedThreads: (input: {
      readonly reconcileThreadIds?: ReadonlyArray<ThreadId>;
      readonly unblockedThreadIds?: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<void>;
    readonly flushBufferedForListener: (
      listenerId: EventListenerId,
      reason: "debounce" | "resumed",
    ) => Effect.Effect<void, EventBusError>;
    readonly flushBufferedForThread: (
      threadId: ThreadId,
      reason?: "resumed",
    ) => Effect.Effect<void, EventBusError>;
  },
) {
  const {
    sql,
    threadManagementOption,
    peerLinksOption,
    localEnvironmentId,
    mutationPermit,
    listenerMutationPermit,
    nowIso,
    notifyChanged,
    makeId,
    peerFrontierCapturerRef,
  } = rt;
  const {
    decodeListenerRow,
    updateThreadListenerWait,
    reconcileThreadWaitProjection,
    assertListenerScopeAllowed,
    assertDecodedListenerScopeAllowed,
    validateActiveListener,
    validateLocalSourceBinding,
    validateActionAndCeilings,
    assertEventCallerAuthority,
    loadAccessibleAutomation,
    loadBufferedCountMap,
  } = guards;
  const { flushBufferedForListener, flushBufferedForThread } = deps;

  const withListenerWriteLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    mutationPermit.withPermits(1)(listenerMutationPermit.withPermits(1)(effect));

  const discardBacklog = Effect.fn("EventBusService.discardBacklog")(function* (
    listenerId: EventListenerId,
    now: string,
  ) {
    const dropped = yield* sql<{ readonly event_id: string }>`
      UPDATE event_deliveries SET status = 'dropped', outcome = 'ignored', delivered_at = ${now}
      WHERE listener_id = ${listenerId} AND status = 'buffered' RETURNING event_id
    `.pipe(mapEventError("Could not discard buffered events."));
    yield* sql`DELETE FROM event_remote_buffered_deliveries WHERE listener_id = ${listenerId}`.pipe(
      mapEventError("Could not discard remote events."),
    );
    const ids = dropped.map((row) => StreamEventId.make(row.event_id));
    return { ids, settlement: yield* guards.cleanupDrainedEvents(ids) };
  });

  // Callers hold both write permits. Flush only after the surrounding transaction commits and releases them.
  const writeListener = Effect.fn("EventBusService.writeListener")(function* (
    input: EventListenerUpsertInput,
    options: EventListenerUpsertOptions,
  ) {
    const now = yield* nowIso;
    const listenerId = input.id ?? EventListenerId.make(yield* makeId("evtlis"));
    const existingRows = yield* sql<EventListenerRow>`
          SELECT * FROM event_listeners WHERE listener_id = ${listenerId}
        `.pipe(mapEventError("Could not load event listener."));
    const existing = existingRows[0] ?? null;
    if (existing !== null && existing.quarantined === 1) {
      return yield* eventBusError("Quarantined legacy event listener cannot be modified.");
    }
    const isExistingSystemProtected = isManagedListener(existing?.system_kind);
    if (options.authority.kind !== "system") {
      if (listenerId.startsWith(LIFETIME_LISTENER_PREFIX)) {
        return yield* eventBusError("System lifetime listeners cannot be modified directly.");
      }
      if (
        options.authority.kind === "agent" &&
        (isProtectedSystemListenerId(listenerId) || isExistingSystemProtected)
      ) {
        return yield* eventBusError(
          "System-managed lifetime, quota resume, PR watch, thread watch, and snooze listeners cannot be created or modified by agents.",
        );
      }
      if (existing === null && isProtectedSystemListenerId(listenerId)) {
        return yield* eventBusError(
          "Protected system listener IDs can only be created by the system.",
        );
      }
      if (options.systemKind !== undefined && options.systemKind !== null) {
        return yield* eventBusError(
          "Only system callers may assign system_kind on an event listener.",
        );
      }
      if (input.action.kind === "thread_unsnooze") {
        return yield* eventBusError(
          "Only system callers may create or update a thread_unsnooze listener.",
        );
      }
      // Non-system UI edits on system-managed listeners may adjust operational knobs
      // (pauseBehavior, debounceMs, maxWaitMs, awaitMode, blocking, enabled, name),
      // but must never alter structural binding fields (scope, peer, source, pattern, filters, action).
      if (existing !== null && isExistingSystemProtected) {
        const decodedExisting = yield* decodeListenerRow(existing);
        const incomingScopeCols = encodeScopeColumns(input.scope);
        const existingScopeCols = encodeScopeColumns(decodedExisting.scope);
        const incomingSourceEnv =
          input.sourceEnvironmentId !== undefined
            ? input.sourceEnvironmentId
            : (decodedExisting.sourceEnvironmentId ?? null);
        const incomingSourceId = input.sourceId ?? null;
        const existingSourceId = decodedExisting.sourceId ?? null;
        const incomingFiltersJson = yield* encodeFilters(input.filters ?? []).pipe(
          mapEventError("Could not encode listener filters."),
        );
        const existingFiltersJson = yield* encodeFilters(decodedExisting.filters).pipe(
          mapEventError("Could not encode existing listener filters."),
        );
        const incomingActionJson = yield* encodeAction(
          canonicalizeEventListenerAction(input.action),
        ).pipe(mapEventError("Could not encode listener action."));
        const existingActionJson = yield* encodeAction(
          canonicalizeEventListenerAction(decodedExisting.action),
        ).pipe(mapEventError("Could not encode existing listener action."));
        if (
          incomingScopeCols.scopeKind !== existingScopeCols.scopeKind ||
          incomingScopeCols.scopeId !== existingScopeCols.scopeId ||
          incomingSourceEnv !== (decodedExisting.sourceEnvironmentId ?? null) ||
          incomingSourceId !== existingSourceId ||
          input.eventTypePattern !== decodedExisting.eventTypePattern ||
          incomingFiltersJson !== existingFiltersJson ||
          incomingActionJson !== existingActionJson
        ) {
          return yield* eventBusError(
            "Structural binding fields of system-managed listeners cannot be modified directly.",
          );
        }
      }
    }
    const ownerId = ownerIdOf(input.owner);
    const ownerChanged =
      existing !== null &&
      (existing.owner_kind !== input.owner.kind || existing.owner_id !== ownerId);
    if (ownerChanged && options.allowOwnerTransfer !== true) {
      return yield* eventBusError("Cannot change the owner of an existing event listener.");
    }
    if (
      options.authority.kind === "agent" &&
      (input.owner.kind !== options.authority.owner.kind ||
        ownerId !== ownerIdOf(options.authority.owner))
    ) {
      return yield* eventBusError(
        "Agent callers may only create or modify event listeners owned by themselves.",
      );
    }

    const enabledRequested =
      input.enabled ??
      (existing ? existing.enabled === 1 || existing.automation_suspended === 1 : true);
    const nextAutomationId =
      input.automationId !== undefined ? input.automationId : (existing?.automation_id ?? null);
    const automationRow =
      nextAutomationId !== null
        ? yield* loadAccessibleAutomation(AutomationId.make(nextAutomationId), options.authority)
        : null;
    const automationEnabled = automationRow === null || automationRow.enabled === 1;
    const enabled = automationEnabled ? enabledRequested : false;
    const automationSuspended = !automationEnabled && enabledRequested ? 1 : 0;
    const once = input.once ?? (existing ? existing.once === 1 : false);
    const current = existing ? listenerSettings(existing) : null;
    const awaitMode = input.awaitMode ?? current?.awaitMode ?? "none";
    const blocking = input.blocking ?? existing?.blocking === 1;
    const pauseBehavior = input.pauseBehavior ?? current?.pauseBehavior ?? "buffer";
    const debounceMs =
      input.debounceMs !== undefined ? input.debounceMs : (existing?.debounce_ms ?? null);
    const maxWaitMs =
      input.maxWaitMs !== undefined ? input.maxWaitMs : (existing?.max_wait_ms ?? null);
    const systemKind =
      options.systemKind !== undefined ? options.systemKind : (current?.systemKind ?? null);
    const pairedEventId =
      options.pairedEventId !== undefined
        ? options.pairedEventId
        : (existing?.paired_event_id ?? null);

    if (current?.managedInactive && options.authority.kind !== "system")
      return yield* eventBusError(
        "This listener is inactive. Use the original schedule or watch instead.",
      );
    if (
      pauseBehavior === "drop" &&
      !eventListenerCapabilities({ id: listenerId, systemKind, filters: input.filters }).canDiscard
    )
      return yield* eventBusError(
        "A run completion can only be delivered once. Buffer it while paused or cancel the watch.",
      );
    const rawCeiling = input.runtimeModeCeiling ?? current?.runtimeModeCeiling ?? "full-access";
    const ceiling: RuntimeMode =
      options.authority?.kind === "agent" &&
      isRuntimeModeAbove(rawCeiling, options.authority.runtimeMode)
        ? options.authority.runtimeMode
        : rawCeiling;
    const rawInteractionCeiling =
      options.interactionModeCeiling ??
      input.interactionModeCeiling ??
      current?.interactionModeCeiling ??
      "default";
    const interactionCeiling: ProviderInteractionMode =
      options.authority?.kind === "agent" && options.authority.interactionMode === "plan"
        ? "plan"
        : rawInteractionCeiling;

    const sourceEnvironmentId =
      input.sourceEnvironmentId !== undefined
        ? input.sourceEnvironmentId
        : (existing?.source_environment_id ?? null);
    const localSourceId = sourceEnvironmentId === null ? (input.sourceId ?? null) : null;
    const remoteSourceId = sourceEnvironmentId !== null ? (input.sourceId ?? null) : null;

    if (sourceEnvironmentId !== null) {
      if (localEnvironmentId !== null && sourceEnvironmentId === localEnvironmentId) {
        return yield* eventBusError("Cannot subscribe to the local environment as a remote peer.");
      }
      if (systemKind !== "thread_watch" && input.scope.kind !== "global") {
        return yield* eventBusError(
          "Remote peer event subscriptions must use global scope (thread-scoped peer pulls are reserved for thread watches).",
        );
      }
      if (peerLinksOption._tag === "Some" && options.authority?.kind !== "system") {
        const peerLinkOpt = yield* peerLinksOption.value
          .get(EnvironmentId.make(sourceEnvironmentId))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(peerLinkOpt)) {
          return yield* eventBusError(
            `Remote peer environment '${sourceEnvironmentId}' is not linked.`,
          );
        }
      }
    }

    yield* assertEventCallerAuthority(options.authority, "listener_upsert", input.scope);
    if (
      options.authority.kind === "agent" &&
      options.authority.forbidGlobalScope === true &&
      sourceEnvironmentId !== null
    ) {
      return yield* eventBusError(
        "This caller is fenced to a linked environment and cannot subscribe to another peer's events.",
      );
    }
    if (
      options.authority.kind === "agent" &&
      options.authority.forbidThreadSpawning === true &&
      (input.action.kind === "spawn_thread" || input.action.kind === "bot_spawn_thread")
    ) {
      return yield* eventBusError(
        "This caller is fenced to a linked environment and cannot register listeners that spawn threads.",
      );
    }

    yield* assertListenerScopeAllowed(input.owner, input.scope, input.action, {
      allowRemoteThreadScope: sourceEnvironmentId !== null && systemKind === "thread_watch",
    });
    yield* validateActionAndCeilings(input.action, ceiling, enabled, interactionCeiling, {
      systemKind,
    });

    const scopeCols = encodeScopeColumns(input.scope);
    let localSourceEnabled = true;
    if (localSourceId !== null) {
      const sourceRows = yield* sql<{
        readonly scope_kind: string;
        readonly scope_id: string | null;
        readonly enabled: number;
        readonly quarantined: number;
      }>`
            SELECT scope_kind, scope_id, enabled, quarantined FROM event_sources WHERE source_id = ${localSourceId}
          `.pipe(mapEventError("Could not validate event listener source."));
      const sourceRow = sourceRows[0];
      if (!sourceRow || sourceRow.quarantined === 1) {
        return yield* eventBusError("Selected event source not found.");
      }
      if (
        sourceRow.scope_kind !== scopeCols.scopeKind ||
        sourceRow.scope_id !== scopeCols.scopeId
      ) {
        return yield* eventBusError(
          "Event listener scope must match the selected event source scope.",
        );
      }
      localSourceEnabled = sourceRow.enabled === 1;
    }

    const filterJson = yield* encodeFilters(input.filters ?? []).pipe(
      mapEventError("Could not encode listener filters."),
    );
    const canonicalAction = canonicalizeEventListenerAction(input.action);
    const actionJson = yield* encodeAction(canonicalAction).pipe(
      mapEventError("Could not encode listener action."),
    );
    const minUrgency =
      input.minUrgency ?? (existing ? decodeUrgencyTier(existing.min_urgency, 1) : 1);
    const isCatchAllThreadListener =
      options.isCatchAllThreadListener !== undefined
        ? options.isCatchAllThreadListener
          ? 1
          : 0
        : (existing?.is_catch_all_thread_listener ?? 0);

    const listenerNextFireAt =
      options.nextFireAt !== undefined ? options.nextFireAt : (existing?.next_fire_at ?? null);
    let discarded: Effect.Success<ReturnType<typeof discardBacklog>> | undefined;
    let bindingChanged = false;
    if (existing === null) {
      const userPaused = enabledRequested ? 0 : 1;
      yield* sql`
            INSERT INTO event_listeners (
              listener_id, automation_id, automation_suspended, name, enabled, user_paused, revision, flush_attempts,
              paused_by_archive, paused_by_unlink, quarantined, once,
              await_mode, blocking, pause_behavior, debounce_ms, max_wait_ms,
              debounce_started_at, debounce_flush_at, system_kind,
              paired_event_id, next_fire_at, is_catch_all_thread_listener, owner_kind, owner_id,
              scope_kind, scope_id, source_environment_id, source_id, remote_source_id,
              event_type_pattern, min_urgency, filter_json,
              action_kind, action_config_json, runtime_mode_ceiling, interaction_mode_ceiling,
              last_triggered_at, trigger_count, created_at, updated_at
            ) VALUES (
              ${listenerId}, ${nextAutomationId}, ${automationSuspended}, ${input.name}, ${enabled ? 1 : 0}, ${userPaused}, 1, 0,
              0, 0, 0, ${once ? 1 : 0},
              ${awaitMode}, ${blocking ? 1 : 0}, ${pauseBehavior}, ${debounceMs}, ${maxWaitMs},
              NULL, NULL, ${systemKind},
              ${pairedEventId}, ${listenerNextFireAt}, ${isCatchAllThreadListener}, ${input.owner.kind}, ${ownerId},
              ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${sourceEnvironmentId},
              ${localSourceId}, ${remoteSourceId},
              ${input.eventTypePattern}, ${minUrgency}, ${filterJson},
              ${canonicalAction.kind}, ${actionJson}, ${ceiling}, ${interactionCeiling},
              NULL, 0, ${now}, ${now}
            )
          `.pipe(mapEventError("Could not create event listener."));
    } else {
      const userPaused = enabledRequested
        ? 0
        : input.enabled === false
          ? 1
          : (existing.user_paused ?? 0);
      bindingChanged =
        (existing.source_environment_id ?? null) !== sourceEnvironmentId ||
        (existing.source_id ?? null) !== localSourceId ||
        (existing.remote_source_id ?? null) !== remoteSourceId ||
        existing.scope_kind !== scopeCols.scopeKind ||
        (existing.scope_id ?? null) !== scopeCols.scopeId ||
        existing.event_type_pattern !== input.eventTypePattern ||
        decodeUrgencyTier(existing.min_urgency, 1) !== minUrgency ||
        existing.filter_json !== filterJson ||
        existing.action_kind !== canonicalAction.kind ||
        existing.action_config_json !== actionJson;
      const nextPausedByArchive =
        enabled || input.enabled === true ? 0 : (existing.paused_by_archive ?? 0);
      const nextPausedByUnlink =
        enabled || input.enabled === true ? 0 : (existing.paused_by_unlink ?? 0);
      yield* sql`
            UPDATE event_listeners
            SET automation_id = ${nextAutomationId},
                automation_suspended = ${automationSuspended},
                name = ${input.name},
                enabled = ${enabled ? 1 : 0},
                user_paused = ${userPaused},
                revision = revision + 1,
                flush_attempts = 0,
                paused_by_archive = ${nextPausedByArchive},
                paused_by_unlink = ${nextPausedByUnlink},
                once = ${once ? 1 : 0},
                await_mode = ${awaitMode},
                blocking = ${blocking ? 1 : 0},
                pause_behavior = ${pauseBehavior},
                debounce_ms = ${debounceMs},
                max_wait_ms = ${maxWaitMs},
                debounce_started_at = ${bindingChanged ? null : existing.debounce_started_at},
                debounce_flush_at = ${bindingChanged ? null : existing.debounce_flush_at},
                flush_retry_at = ${bindingChanged ? null : existing.flush_retry_at},
                system_kind = ${systemKind},
                paired_event_id = ${pairedEventId},
                next_fire_at = ${listenerNextFireAt},
                is_catch_all_thread_listener = ${isCatchAllThreadListener},
                owner_kind = ${input.owner.kind},
                owner_id = ${ownerId},
                scope_kind = ${scopeCols.scopeKind},
                scope_id = ${scopeCols.scopeId},
                source_environment_id = ${sourceEnvironmentId},
                source_id = ${localSourceId},
                remote_source_id = ${remoteSourceId},
                event_type_pattern = ${input.eventTypePattern},
                min_urgency = ${minUrgency},
                filter_json = ${filterJson},
                action_kind = ${canonicalAction.kind},
                action_config_json = ${actionJson},
                runtime_mode_ceiling = ${ceiling},
                interaction_mode_ceiling = ${interactionCeiling},
                updated_at = ${now}
            WHERE listener_id = ${listenerId}
          `.pipe(mapEventError("Could not update event listener."));
      if (bindingChanged) discarded = yield* discardBacklog(listenerId, now);
      if (
        options.pairedEventId !== undefined &&
        existing.paired_event_id !== null &&
        existing.paired_event_id !== pairedEventId
      ) {
        yield* sql`
              UPDATE event_stream
              SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
              WHERE event_id = ${existing.paired_event_id}
                AND seq = 0
                AND status IN ('pending', 'paused')
            `.pipe(Effect.ignore);
      }
      if (ownerChanged && existing.owner_kind === "thread") {
        yield* updateThreadListenerWait(
          ThreadId.make(existing.owner_id),
          [listenerId],
          "none",
        ).pipe(Effect.ignore);
      }
    }

    const savedRows = yield* sql<EventListenerRow>`
          SELECT * FROM event_listeners WHERE listener_id = ${listenerId}
        `.pipe(mapEventError("Could not reload event listener."));
    const saved = savedRows[0];
    if (!saved) return yield* eventBusError("Saved event listener missing.");
    const bufferedCount = existing ? ((yield* loadBufferedCountMap()).get(listenerId) ?? 0) : 0;
    const wasBlocking = existing !== null && existing.enabled === 1 && existing.blocking === 1;
    const isStillBlocking = enabled && blocking;
    const unblockedThreadIds = new Set<ThreadId>();
    if (wasBlocking && !isStillBlocking && existing !== null) {
      if (existing.owner_kind === "thread") {
        unblockedThreadIds.add(ThreadId.make(existing.owner_id));
      }
      if (existing.action_kind === "thread_wake") {
        const existingAction = yield* decodeAction(existing.action_config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (existingAction?.kind === "thread_wake") {
          unblockedThreadIds.add(existingAction.threadId);
        }
      }
    }
    const shouldFlushListener =
      existing !== null &&
      !bindingChanged &&
      enabled &&
      (existing.enabled !== 1 ||
        (existing.debounce_ms != null &&
          (debounceMs === null || debounceMs < existing.debounce_ms)));
    return {
      listener: yield* decodeListenerRow(saved, bufferedCount),
      // Orchestration can write to the same database, so project waits outside SQL transactions.
      projectWait:
        input.owner.kind === "thread"
          ? updateThreadListenerWait(
              input.owner.threadId,
              [listenerId],
              enabled && localSourceEnabled ? awaitMode : "none",
              {
                strict:
                  options.authority.kind === "agent" &&
                  awaitMode !== "none" &&
                  localSourceEnabled &&
                  enabled &&
                  input.id !== undefined,
                ...(options.nextFireAt !== undefined && { nextFireAt: options.nextFireAt }),
              },
            )
          : Effect.void,
      afterCommit: Effect.gen(function* () {
        if (discarded) yield* deps.settleAffectedThreads(discarded.settlement);
        yield* notifyChanged;
        if (shouldFlushListener)
          yield* flushBufferedForListener(listenerId, "resumed").pipe(Effect.ignore);
        for (const threadId of unblockedThreadIds) {
          yield* flushBufferedForThread(threadId, "resumed").pipe(Effect.ignore);
        }
      }),
    };
  });

  const upsertListener: EventBusService["Service"]["upsertListener"] = Effect.fn(
    "EventBusService.upsertListener",
  )(function* (input, options) {
    const { listener, afterCommit } = yield* withListenerWriteLock(
      writeListener(input, options).pipe(Effect.tap(({ projectWait }) => projectWait)),
    );
    yield* afterCommit;
    return { listener };
  });

  const assertSetListenerEnabledAuthorized = Effect.fn(
    "EventBusService.assertSetListenerEnabledAuthorized",
  )(function* (
    existing: EventListenerRow,
    input: Parameters<EventBusService["Service"]["setListenerEnabled"]>[0],
    options: Parameters<EventBusService["Service"]["setListenerEnabled"]>[1],
  ) {
    if (options.authority.kind !== "system") {
      if (input.listenerId.startsWith(LIFETIME_LISTENER_PREFIX)) {
        return yield* eventBusError("System lifetime listeners cannot be paused or resumed.");
      }
      if (
        existing.system_kind === "time_snooze" ||
        existing.action_kind === "thread_unsnooze" ||
        isTimeSnoozeListenerId(input.listenerId)
      ) {
        return yield* eventBusError(
          "Time-snooze listeners cannot be paused or resumed directly; unsnooze the thread instead.",
        );
      }
      if (options.authority.kind === "agent" && isProtectedSystemListenerId(input.listenerId)) {
        return yield* eventBusError(
          "System-managed lifetime, quota resume, PR watch, and thread watch listeners cannot be toggled by agents.",
        );
      }
    }
    if (existing.quarantined === 1) {
      return yield* eventBusError("Quarantined legacy event listener cannot be modified.");
    }
    if (options.authority.kind === "agent" && isManagedListener(existing.system_kind)) {
      return yield* eventBusError(
        "System-managed quota resume, PR watch, thread watch, and snooze listeners cannot be toggled by agents.",
      );
    }
    if (
      options.authority.kind === "agent" &&
      (existing.owner_kind !== options.authority.owner.kind ||
        existing.owner_id !== ownerIdOf(options.authority.owner))
    ) {
      return yield* eventBusError("Caller does not own that event listener.");
    }
    const decoded = yield* decodeListenerRow(existing);
    if (decoded.managedInactive && options.authority.kind !== "system")
      return yield* eventBusError(
        "This listener is inactive. Use the original schedule or watch instead.",
      );
    if (input.discardBuffered && !eventListenerCapabilities(decoded).canDiscard)
      return yield* eventBusError(
        "Cannot discard a watched run completion. Resume or cancel the watch instead.",
      );
    if (
      input.enabled &&
      decoded.sourceEnvironmentId !== undefined &&
      peerLinksOption._tag === "Some" &&
      options.authority.kind !== "system"
    ) {
      const peerLinkOpt = yield* peerLinksOption.value
        .get(decoded.sourceEnvironmentId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(peerLinkOpt)) {
        return yield* eventBusError(
          `Remote peer environment '${decoded.sourceEnvironmentId}' is not linked.`,
        );
      }
    }
    return decoded;
  });

  const exclusiveSchedule = (
    listenerId: EventListenerId,
    row: Pick<EventListenerRow, "owner_kind" | "owner_id" | "source_id" | "source_environment_id">,
  ) =>
    row.owner_kind === "bot" &&
    row.source_id !== null &&
    row.source_environment_id == null &&
    listenerId === scheduleListenerId(row.source_id)
      ? sql`
          source_id = ${row.source_id} AND scope_kind = 'bot' AND scope_id = ${row.owner_id}
          AND kind IN ('timer_interval', 'timer_fixed_time') AND quarantined = 0
          AND NOT EXISTS (
            SELECT 1 FROM event_listeners other WHERE other.source_id = event_sources.source_id
              AND other.listener_id <> ${listenerId} AND other.quarantined = 0
          )`
      : null;

  const setListenerEnabled: EventBusService["Service"]["setListenerEnabled"] = Effect.fn(
    "EventBusService.setListenerEnabled",
  )(function* (input, options) {
    // Verify caller authorization BEFORE any outbound remote frontier capture RPC so an
    // unauthorized caller can never induce peer network activity, and fail explicitly when a
    // remote discard/drop cutoff cannot be captured instead of silently discarding post-resume events.
    let preCapturedRemoteFrontier: {
      readonly environmentId: EnvironmentId;
      readonly revision: number;
      readonly logId: string;
      readonly latestSeq: number;
    } | null = null;
    if (input.enabled) {
      const preRows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${input.listenerId}
      `.pipe(mapEventError("Could not load event listener."));
      const preRow = preRows[0];
      if (!preRow) return yield* eventBusError("Event listener not found.");
      const preDecoded = yield* assertSetListenerEnabledAuthorized(preRow, input, options);
      if (
        preDecoded.sourceEnvironmentId !== undefined &&
        (input.discardBuffered === true || preDecoded.pauseBehavior === "drop")
      ) {
        const capturer = yield* Ref.get(peerFrontierCapturerRef);
        const captured =
          capturer !== null
            ? yield* capturer(preDecoded).pipe(Effect.orElseSucceed(() => null))
            : null;
        if (captured === null) {
          return yield* eventBusError(
            "Cannot capture remote peer frontier to discard backlog while peer environment is unreachable. Try again once connected, or switch pause behavior to buffer and resume without discarding.",
          );
        }
        preCapturedRemoteFrontier = {
          environmentId: preDecoded.sourceEnvironmentId,
          revision: preRow.revision ?? 1,
          logId: captured.logId,
          latestSeq: captured.latestSeq,
        };
      }
    }

    const result = yield* withListenerWriteLock(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const rows = yield* sql<EventListenerRow>`
          SELECT * FROM event_listeners WHERE listener_id = ${input.listenerId}
        `.pipe(mapEventError("Could not load event listener."));
        const existing = rows[0];
        if (!existing) return yield* eventBusError("Event listener not found.");
        const decoded = yield* assertSetListenerEnabledAuthorized(existing, input, options);
        if (input.enabled) {
          yield* validateActiveListener(decoded, "plan");
          yield* validateLocalSourceBinding(decoded);
          if (existing.automation_id) {
            const automation = yield* loadAccessibleAutomation(
              AutomationId.make(existing.automation_id),
              options.authority,
            );
            if (automation.enabled !== 1) {
              return yield* eventBusError(
                "Automation is paused. Resume it before enabling this event listener.",
              );
            }
          }
        }
        // Validate remote discard frontier against the exact listener revision and peer BEFORE
        // discarding any local buffered rows, then commit discard + cursor + enable atomically.
        const needsRemoteDiscard =
          input.enabled &&
          decoded.sourceEnvironmentId !== undefined &&
          (input.discardBuffered === true || decoded.pauseBehavior === "drop");
        const capturedMatches =
          needsRemoteDiscard &&
          preCapturedRemoteFrontier !== null &&
          preCapturedRemoteFrontier.environmentId === decoded.sourceEnvironmentId &&
          preCapturedRemoteFrontier.revision === (existing.revision ?? 1);
        if (needsRemoteDiscard && !capturedMatches) {
          return yield* eventBusError(
            preCapturedRemoteFrontier !== null &&
              preCapturedRemoteFrontier.revision !== (existing.revision ?? 1)
              ? "Event listener binding changed while capturing remote frontier; retry resume."
              : "Cannot capture remote peer frontier to discard backlog while peer environment is unreachable. Try again once connected, or switch pause behavior to buffer and resume without discarding.",
          );
        }
        const discarded = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (input.enabled && input.discardBuffered === true) {
                yield* sql`
                  UPDATE event_listeners
                  SET debounce_started_at = NULL, debounce_flush_at = NULL, flush_retry_at = NULL, flush_attempts = 0
                  WHERE listener_id = ${input.listenerId}
                `;
              }
              if (capturedMatches && preCapturedRemoteFrontier !== null) {
                const cursorKey = `listener:${input.listenerId}`;
                yield* sql`
                  INSERT INTO event_peer_cursors (
                    source_environment_id, source_id, remote_log_id, last_seen_seq,
                    last_pulled_at, last_gap_at, last_gap_reason, updated_at
                  ) VALUES (
                    ${preCapturedRemoteFrontier.environmentId},
                    ${cursorKey},
                    ${preCapturedRemoteFrontier.logId},
                    ${preCapturedRemoteFrontier.latestSeq},
                    ${now},
                    NULL,
                    NULL,
                    ${now}
                  )
                  ON CONFLICT(source_environment_id, source_id) DO UPDATE SET
                    remote_log_id = excluded.remote_log_id,
                    last_seen_seq = excluded.last_seen_seq,
                    last_pulled_at = excluded.last_pulled_at,
                    updated_at = excluded.updated_at
                `;
              }
              yield* sql`
                UPDATE event_listeners
                SET enabled = ${input.enabled ? 1 : 0},
                    automation_suspended = 0,
                    user_paused = ${input.enabled ? 0 : 1},
                    revision = revision + 1,
                    flush_attempts = 0,
                    paused_by_archive = 0,
                    paused_by_unlink = 0,
                    updated_at = ${now}
                WHERE listener_id = ${input.listenerId}
              `;
              const schedule = exclusiveSchedule(input.listenerId, existing);
              if (
                schedule &&
                (input.syncExclusiveBotTimerSource ?? options.authority.kind === "user")
              ) {
                const exclusiveSourceRows = yield* sql<{
                  readonly source_id: string;
                  readonly config_json: string;
                }>`
                  SELECT source_id, config_json FROM event_sources WHERE ${schedule}
                `.pipe(mapEventError("Could not check exclusive bot timer source."));
                const exclusiveSource = exclusiveSourceRows[0];
                if (exclusiveSource) {
                  const parsedConfig = yield* decodeSourceConfig(exclusiveSource.config_json).pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  const nextFireAt =
                    input.enabled && parsedConfig !== null
                      ? computeNextFireAt(parsedConfig, DateTime.makeUnsafe(now))
                      : null;
                  yield* sql`
                    UPDATE event_sources
                    SET enabled = ${input.enabled ? 1 : 0},
                        next_fire_at = ${nextFireAt},
                        paused_by_archive = 0,
                        updated_at = ${now}
                    WHERE source_id = ${exclusiveSource.source_id}
                  `.pipe(mapEventError("Could not toggle exclusive bot timer source."));
                }
              }
              return input.enabled && input.discardBuffered
                ? yield* discardBacklog(input.listenerId, now)
                : undefined;
            }),
          )
          .pipe(mapEventError("Could not toggle event listener."));
        if (decoded.owner.kind === "thread") {
          yield* reconcileThreadWaitProjection(decoded.owner.threadId);
        }
        yield* notifyChanged;
        const exhausted = decoded.pairedEventId && discarded?.ids.includes(decoded.pairedEventId);
        const shouldFlushListener = input.enabled && input.discardBuffered !== true;
        const unblockedThreadIds = new Set<ThreadId>();
        if (!input.enabled && decoded.blocking === true) {
          if (decoded.owner.kind === "thread") {
            unblockedThreadIds.add(decoded.owner.threadId);
          }
          if (decoded.action.kind === "thread_wake") {
            unblockedThreadIds.add(decoded.action.threadId);
          }
        }
        return {
          listener: {
            ...decoded,
            enabled: input.enabled && !exhausted,
            ...(exhausted
              ? { managedInactive: true, blocking: false, awaitMode: "none" as const }
              : {}),
            ...(input.discardBuffered === true ? { bufferedCount: 0 } : {}),
            updatedAt: now,
          },
          shouldFlushListener,
          discarded,
          unblockedThreadIds: [...unblockedThreadIds],
        };
      }),
    );

    // Flush outside the write lock so EventBusDispatch can acquire listenerMutationPermit cleanly.
    if (result.discarded) yield* deps.settleAffectedThreads(result.discarded.settlement);
    if (result.shouldFlushListener) {
      yield* flushBufferedForListener(input.listenerId, "resumed").pipe(Effect.ignore);
    }
    for (const unblockedThreadId of result.unblockedThreadIds) {
      yield* flushBufferedForThread(unblockedThreadId, "resumed").pipe(Effect.ignore);
    }
    return { listener: result.listener };
  });

  const deleteListener: EventBusService["Service"]["deleteListener"] = Effect.fn(
    "EventBusService.deleteListener",
  )(function* (input, options) {
    const deletion = yield* withListenerWriteLock(
      Effect.gen(function* () {
        if (options.authority.kind !== "system") {
          if (input.listenerId.startsWith(LIFETIME_LISTENER_PREFIX)) {
            return yield* eventBusError("System lifetime listeners cannot be deleted directly.");
          }
          if (options.authority.kind === "agent" && isProtectedSystemListenerId(input.listenerId)) {
            return yield* eventBusError(
              "System-managed lifetime, quota resume, PR watch, and thread watch listeners cannot be deleted directly by agents.",
            );
          }
        }
        const existingRows = yield* sql<{
          readonly quarantined: number;
          readonly owner_kind: string;
          readonly owner_id: string;
          readonly blocking: number;
          readonly paired_event_id: string | null;
          readonly system_kind: string | null;
          readonly source_id: string | null;
          readonly source_environment_id: string | null;
          readonly scope_kind: string;
          readonly scope_id: string | null;
          readonly action_kind: string;
          readonly action_thread_id: string | null;
        }>`
          SELECT quarantined, owner_kind, owner_id, blocking, paired_event_id, system_kind, source_id,
                 source_environment_id, scope_kind, scope_id, action_kind,
                 json_extract(action_config_json, '$.threadId') AS action_thread_id
          FROM event_listeners
          WHERE listener_id = ${input.listenerId}
        `.pipe(mapEventError("Could not load event listener before delete."));
        const row = existingRows[0];
        if (row?.quarantined === 1) {
          return yield* eventBusError("Quarantined legacy event listener cannot be deleted.");
        }
        if (
          row !== undefined &&
          options.authority.kind === "agent" &&
          isManagedListener(row.system_kind)
        ) {
          return yield* eventBusError(
            "System-managed quota resume, PR watch, thread watch, and snooze listeners cannot be deleted directly by agents.",
          );
        }
        if (
          row !== undefined &&
          options.authority.kind === "agent" &&
          (row.owner_kind !== options.authority.owner.kind ||
            row.owner_id !== ownerIdOf(options.authority.owner))
        ) {
          return yield* eventBusError("Caller does not own that event listener.");
        }
        const discarded = yield* discardBacklog(input.listenerId, yield* nowIso);
        let prWatchToCancel: {
          readonly threadId: ThreadId;
          readonly host: string;
          readonly repository: string;
          readonly number: number;
        } | null = null;
        if (
          row?.system_kind === "pull_request_watch" &&
          row.owner_kind === "thread" &&
          row.source_id !== null
        ) {
          const sourceRows = yield* sql<{ readonly config_json: string }>`
            SELECT config_json FROM event_sources WHERE source_id = ${row.source_id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly config_json: string }>));
          const configJson = sourceRows[0]?.config_json;
          if (configJson !== undefined) {
            const decodedConfig = yield* decodeSourceConfig(configJson).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (decodedConfig !== null && decodedConfig.kind === "pull_request") {
              prWatchToCancel = {
                threadId: ThreadId.make(row.owner_id),
                host: decodedConfig.host,
                repository: decodedConfig.repository,
                number: decodedConfig.number,
              };
            }
          }
          yield* sql`DELETE FROM event_sources WHERE source_id = ${row.source_id}`.pipe(
            Effect.ignore,
          );
        } else if (row?.system_kind === "thread_watch") {
          const pairedSourceId =
            row.source_id ??
            (row.owner_kind === "thread" &&
            row.source_environment_id !== null &&
            row.scope_kind === "thread" &&
            row.scope_id !== null
              ? threadWatchSourceId(
                  ThreadId.make(row.owner_id),
                  ThreadId.make(row.scope_id),
                  EnvironmentId.make(row.source_environment_id),
                )
              : null);
          if (pairedSourceId !== null) {
            yield* sql`DELETE FROM event_sources WHERE source_id = ${pairedSourceId}`.pipe(
              Effect.ignore,
            );
          }
        }
        yield* sql`DELETE FROM event_listeners WHERE listener_id = ${input.listenerId}`.pipe(
          mapEventError("Could not delete event listener."),
        );
        const schedule = row && exclusiveSchedule(input.listenerId, row);
        if (schedule && (input.syncExclusiveBotTimerSource ?? options.authority.kind === "user")) {
          yield* sql`DELETE FROM event_sources WHERE ${schedule}
          `.pipe(mapEventError("Could not delete exclusive bot timer source."));
        }
        if (
          row?.paired_event_id !== null &&
          row?.paired_event_id !== undefined &&
          (row.system_kind === "quota_resume" || row.system_kind === "time_snooze")
        ) {
          yield* sql`
            UPDATE event_stream
            SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
            WHERE event_id = ${row.paired_event_id}
              AND seq = 0
              AND status IN ('pending', 'paused')
          `.pipe(Effect.ignore);
        }
        if (row?.owner_kind === "thread") {
          yield* updateThreadListenerWait(ThreadId.make(row.owner_id), [input.listenerId], "none");
        }
        yield* notifyChanged;
        const unblockedThreadIds = new Set<ThreadId>();
        if (row?.blocking === 1) {
          if (row.owner_kind === "thread") {
            unblockedThreadIds.add(ThreadId.make(row.owner_id));
          }
          if (
            row.action_kind === "thread_wake" &&
            typeof row.action_thread_id === "string" &&
            row.action_thread_id.length > 0
          ) {
            unblockedThreadIds.add(ThreadId.make(row.action_thread_id));
          }
        }
        return {
          unblockedThreadIds: [...unblockedThreadIds],
          discarded,
          prWatchToCancel,
        };
      }),
    );
    yield* deps.settleAffectedThreads(deletion.discarded.settlement);
    if (deletion.prWatchToCancel !== null && threadManagementOption._tag === "Some") {
      const cancelId = yield* makeId("eventbus-pr-unwatch");
      yield* threadManagementOption.value
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(cancelId),
          threadId: deletion.prWatchToCancel.threadId,
          host: deletion.prWatchToCancel.host,
          repository: deletion.prWatchToCancel.repository,
          number: deletion.prWatchToCancel.number,
          watching: false,
        })
        .pipe(Effect.ignore);
    }
    for (const unblockedThreadId of deletion.unblockedThreadIds) {
      yield* flushBufferedForThread(unblockedThreadId, "resumed").pipe(Effect.ignore);
    }
    return { listenerId: input.listenerId };
  });

  const awaitListeners: EventBusService["Service"]["awaitListeners"] = Effect.fn(
    "EventBusService.awaitListeners",
  )(function* (input) {
    if (input.listenerIds.length === 0) {
      return { matched: [], unmatched: [] };
    }
    const targetMode: EventListenerAwaitMode =
      input.awaitMode ?? (input.awaited ? "working" : "none");
    const isEnteringWait = targetMode !== "none";
    const rows = yield* sql<EventListenerRow>`
      SELECT * FROM event_listeners
      WHERE owner_kind = 'thread'
        AND owner_id = ${input.threadId}
        AND quarantined = 0
        AND ${sql.in("listener_id", input.listenerIds)}
        AND (${isEnteringWait ? 1 : 0} = 0 OR enabled = 1)
    `.pipe(mapEventError("Could not load thread event listeners."));
    const initialMatched: Array<EventListenerId> = [];
    for (const row of rows) {
      if (!isEnteringWait) {
        initialMatched.push(EventListenerId.make(row.listener_id));
        continue;
      }
      const decoded = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
      if (!decoded) continue;
      const scopeCheck = yield* assertDecodedListenerScopeAllowed(decoded).pipe(Effect.result);
      if (scopeCheck._tag === "Failure") continue;
      const sourceCheck = yield* validateLocalSourceBinding(decoded, {
        requireEnabled: true,
      }).pipe(Effect.result);
      if (sourceCheck._tag === "Failure") continue;
      initialMatched.push(decoded.id);
    }
    const orderIndex = new Map<string, number>(input.listenerIds.map((id, index) => [id, index]));
    initialMatched.sort(
      (a, b) =>
        (orderIndex.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (orderIndex.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    let matched: ReadonlyArray<EventListenerId> = initialMatched;
    if (initialMatched.length > 0) {
      const now = yield* nowIso;
      // Validate and apply the Orchestrator wait projection BEFORE persisting await_mode in
      // SQLite so a strict failure (deleted thread / dispatch rejection) never strands SQLite.
      yield* updateThreadListenerWait(input.threadId, initialMatched, targetMode, {
        strict: isEnteringWait,
      });
      const persistAwait = yield* listenerMutationPermit
        .withPermits(1)(
          sql`
            UPDATE event_listeners
            SET await_mode = ${targetMode}, updated_at = ${now}
            WHERE ${sql.in("listener_id", initialMatched)}
          `.pipe(mapEventError("Could not persist listener await_mode.")),
        )
        .pipe(Effect.result);
      if (persistAwait._tag === "Failure") {
        yield* reconcileThreadWaitProjection(input.threadId).pipe(Effect.ignore);
        return yield* persistAwait.failure;
      }
      if (isEnteringWait) {
        const stillEnabledRows = yield* sql<{ readonly listener_id: string }>`
          SELECT listener_id FROM event_listeners
          WHERE owner_kind = 'thread'
            AND owner_id = ${input.threadId}
            AND quarantined = 0
            AND ${sql.in("listener_id", initialMatched)}
            AND enabled = 1
        `.pipe(mapEventError("Could not reconcile thread event listener wait state."));
        const stillEnabledSet = new Set(stillEnabledRows.map((r) => r.listener_id));
        const firedDuringRegister = initialMatched.filter((id) => !stillEnabledSet.has(id));
        if (firedDuringRegister.length > 0) {
          yield* updateThreadListenerWait(input.threadId, firedDuringRegister, "none", {
            strict: false,
          }).pipe(Effect.ignore);
        }
        matched = initialMatched.filter((id) => stillEnabledSet.has(id));
      }
      yield* notifyChanged;
    }
    const matchedSet = new Set<string>(matched);
    return {
      matched,
      unmatched: input.listenerIds.filter((id) => !matchedSet.has(id)),
    };
  }, mutationPermit.withPermits(1));

  const applyThreadLifecycle = Effect.fn("EventBusService.applyThreadLifecycle")(function* (
    threadId: ThreadId,
    trigger: ThreadLifecycleTrigger,
  ) {
    const unblockedThreadIds = yield* withListenerWriteLock(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const rows = yield* sql<{
          readonly listener_id: string;
          readonly await_mode: string;
          readonly blocking: number;
          readonly system_kind: string | null;
          readonly paired_event_id: string | null;
          readonly action_kind: string;
          readonly action_thread_id: string | null;
        }>`
          SELECT listener_id, await_mode, blocking, system_kind, paired_event_id,
                 action_kind, json_extract(action_config_json, '$.threadId') AS action_thread_id
          FROM event_listeners
          WHERE owner_kind = 'thread'
            AND owner_id = ${threadId}
            AND quarantined = 0
        `.pipe(mapEventError("Could not load thread listeners."));
        if (rows.length === 0) return [] as ReadonlyArray<ThreadId>;

        const deleteIds: Array<EventListenerId> = [];
        const clearAwaitIds: Array<EventListenerId> = [];
        const pairedEventIds: Array<string> = [];
        const unblocked = new Set<ThreadId>();
        let disablePairedSources = false;

        for (const row of rows) {
          const decision = decideListenerLifecycleAction(listenerLifecycle(row), trigger);
          if (decision === "keep") continue;
          const id = EventListenerId.make(row.listener_id);
          if (decision === "clear_await") {
            clearAwaitIds.push(id);
            continue;
          }
          deleteIds.push(id);
          if (decision === "remove_watch") disablePairedSources = true;
          if (decision === "cancel_timer" && row.paired_event_id !== null) {
            pairedEventIds.push(row.paired_event_id);
          }
          if (row.blocking === 1) {
            unblocked.add(threadId);
            if (
              row.action_kind === "thread_wake" &&
              typeof row.action_thread_id === "string" &&
              row.action_thread_id.length > 0
            ) {
              unblocked.add(ThreadId.make(row.action_thread_id));
            }
          }
        }
        if (deleteIds.length === 0 && clearAwaitIds.length === 0) return [];
        if (clearAwaitIds.length > 0) {
          yield* sql`
            UPDATE event_listeners
            SET await_mode = 'none', revision = revision + 1, updated_at = ${now}
            WHERE ${sql.in("listener_id", clearAwaitIds)}
          `.pipe(mapEventError("Could not update thread listener state."));
        }
        if (deleteIds.length > 0) {
          yield* sql`
            DELETE FROM event_listeners
            WHERE ${sql.in("listener_id", deleteIds)}
          `.pipe(mapEventError("Could not delete lifecycle thread listeners."));
        }
        if (pairedEventIds.length > 0) {
          yield* sql`
            UPDATE event_stream
            SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
            WHERE ${sql.in("event_id", pairedEventIds)}
              AND seq = 0
              AND status IN ('pending', 'paused')
          `.pipe(Effect.ignore);
        }
        if (disablePairedSources) {
          yield* sql`
            UPDATE event_sources
            SET enabled = 0, updated_at = ${now}
            WHERE scope_kind = 'thread'
              AND scope_id = ${threadId}
              AND (source_id LIKE 'evtsrc:pr:%' OR kind = 'thread_watch')
          `.pipe(Effect.ignore);
        }
        yield* reconcileThreadWaitProjection(threadId);
        yield* notifyChanged;
        return [...unblocked];
      }),
    );

    for (const unblockedThreadId of unblockedThreadIds) {
      yield* flushBufferedForThread(unblockedThreadId, "resumed").pipe(Effect.ignore);
    }
  });

  const onThreadUnsnoozed: EventBusService["Service"]["onThreadUnsnoozed"] = (threadId) =>
    applyThreadLifecycle(threadId, "unsnoozed");

  const onThreadStopped: EventBusService["Service"]["onThreadStopped"] = (threadId) =>
    applyThreadLifecycle(threadId, "stopped");

  const onThreadSettled: EventBusService["Service"]["onThreadSettled"] = (threadId) =>
    applyThreadLifecycle(threadId, "settled");

  const onThreadManualMessage: EventBusService["Service"]["onThreadManualMessage"] = (threadId) =>
    applyThreadLifecycle(threadId, "manual_message");

  const listListenersForOwner: EventBusService["Service"]["listListenersForOwner"] = Effect.fn(
    "EventBusService.listListenersForOwner",
  )(function* (owner) {
    const ownerId = ownerIdOf(owner);
    const rows = yield* sql<EventListenerRow>`
      SELECT * FROM event_listeners
      WHERE owner_kind = ${owner.kind} AND owner_id = ${ownerId} AND quarantined = 0
      ORDER BY created_at ASC
    `.pipe(mapEventError("Could not list owner listeners."));
    const bufferedMap = yield* loadBufferedCountMap();
    return yield* Effect.forEach(rows, (row) =>
      decodeListenerRow(row, bufferedMap.get(row.listener_id) ?? 0),
    );
  });

  const listActiveListenersBySource: EventBusService["Service"]["listActiveListenersBySource"] =
    Effect.fn("EventBusService.listActiveListenersBySource")(function* (sourceId) {
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners
        WHERE source_id = ${sourceId}
          AND enabled = 1
          AND quarantined = 0
          AND paused_by_archive = 0
        ORDER BY created_at ASC
      `.pipe(mapEventError("Could not list listeners for event source."));
      const bufferedMap = yield* loadBufferedCountMap();
      return yield* Effect.forEach(rows, (row) =>
        decodeListenerRow(row, bufferedMap.get(row.listener_id) ?? 0),
      );
    });

  return {
    writeListener,
    upsertListener,
    setListenerEnabled,
    deleteListener,
    awaitListeners,
    onThreadUnsnoozed,
    onThreadStopped,
    onThreadSettled,
    onThreadManualMessage,
    listListenersForOwner,
    listActiveListenersBySource,
  };
}
