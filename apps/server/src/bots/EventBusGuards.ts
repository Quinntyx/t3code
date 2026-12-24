import {
  AutomationId,
  BotId,
  BotRoomId,
  CommandId,
  DEFAULT_EVENT_URGENCY,
  EnvironmentId,
  type EventBusError,
  type EventFilterPredicate,
  type EventListener,
  type EventListenerAction,
  type EventListenerAwaitMode,
  EventListenerId,
  type EventListenerOwner,
  type EventListenerSystemKind,
  type EventScope,
  type EventSource,
  EventSourceId,
  type EventSourceScope,
  type OrchestrationV2AwaitedEventListener,
  type ProviderInteractionMode,
  type RuntimeMode,
  type StreamEvent,
  StreamEventId,
  ThreadId,
  canonicalizeEventListenerAction,
  eventListenerCapabilities,
  isReservedSystemEventType,
  isRuntimeModeAbove,
  isTimeSnoozeListenerId,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  type AutomationRow,
  type EventBusRuntime,
  type EventCallerAuthority,
  type EventListenerRow,
  type EventSourceRow,
  type StreamEventRow,
  clampListenerName,
  clampSourceName,
  decodeAction,
  decodeFilters,
  decodeOwnerColumns,
  decodeScopeColumns,
  decodeSourceConfig,
  decodeSourceForecastOption,
  decodeSourceScopeColumns,
  decodeStreamStatus,
  decodeUrgencyTier,
  encodeScopeColumns,
  eventBusError,
  isSystemLiveModeListenerKind,
  mapEventError,
  ownerIdOf,
  listenerSettings,
  persistedRuntimeMode,
  parsePayloadJson,
} from "./EventBusModel.ts";

export function assertEventTypeAllowedForAuthority(
  authority: EventCallerAuthority,
  eventType: string,
): Effect.Effect<void, EventBusError> {
  if (authority.kind !== "system" && isReservedSystemEventType(eventType)) {
    return eventBusError(
      `Event type '${eventType}' is reserved for server lifecycle producers and cannot be emitted directly.`,
    );
  }
  return Effect.void;
}

export function assertCanMutateStreamEvent(
  authority: EventCallerAuthority,
  existing: Pick<StreamEventRow, "event_type" | "created_by_system">,
): Effect.Effect<void, EventBusError> {
  if (
    authority.kind !== "system" &&
    (existing.created_by_system === 1 || isReservedSystemEventType(existing.event_type))
  ) {
    return eventBusError(
      `System-managed event '${existing.event_type}' cannot be edited or cancelled directly.`,
    );
  }
  return Effect.void;
}

export function makeEventBusGuards(rt: EventBusRuntime) {
  const { sql, random, managedPolicyOption, threadManagementOption, nowIso } = rt;

  const decodeSourceRow = Effect.fn("EventBusService.decodeSourceRow")(function* (
    row: EventSourceRow,
  ) {
    const config = yield* decodeSourceConfig(row.config_json).pipe(
      mapEventError("Could not decode event source config."),
    );
    const forecastOpt =
      typeof row.forecast_json === "string" && row.forecast_json.length > 0
        ? decodeSourceForecastOption(row.forecast_json)
        : { _tag: "None" as const };
    return {
      id: EventSourceId.make(row.source_id),
      ...(row.automation_id ? { automationId: AutomationId.make(row.automation_id) } : {}),
      name: clampSourceName(row.name, row.source_id),
      ...(row.icon ? { icon: row.icon } : {}),
      enabled: row.enabled === 1,
      defaultUrgency: decodeUrgencyTier(row.default_urgency, DEFAULT_EVENT_URGENCY),
      scope: decodeSourceScopeColumns(row.scope_kind, row.scope_id),
      config,
      nextFireAt: row.next_fire_at,
      ...(forecastOpt._tag === "Some" && forecastOpt.value.length > 0
        ? { forecast: forecastOpt.value }
        : {}),
      lastFiredAt: row.last_fired_at,
      fireCount: row.fire_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } satisfies EventSource;
  });

  const decodeEventRow = (row: StreamEventRow): StreamEvent => {
    const decodedStatus = decodeStreamStatus(row.status);
    const effectiveSourceId = row.published_source_id ?? row.source_id;
    return {
      id: StreamEventId.make(row.event_id),
      ...(typeof row.seq === "number" && Number.isInteger(row.seq) && row.seq >= 0
        ? { seq: row.seq }
        : {}),
      ...(row.is_webhook === 1 ? { isWebhook: true } : {}),
      sourceId: effectiveSourceId ? EventSourceId.make(effectiveSourceId) : null,
      eventType: row.event_type,
      scope: decodeScopeColumns(row.scope_kind, row.scope_id),
      urgency: decodeUrgencyTier(row.urgency, DEFAULT_EVENT_URGENCY),
      ...(row.created_by_thread_id
        ? { createdByThreadId: ThreadId.make(row.created_by_thread_id) }
        : {}),
      ...(row.created_by_bot_id ? { createdByBotId: BotId.make(row.created_by_bot_id) } : {}),
      ...(row.created_by_environment_id
        ? { createdByEnvironmentId: EnvironmentId.make(row.created_by_environment_id) }
        : {}),
      ...(row.created_by_system === 1 ? { createdBySystem: true } : {}),
      title: row.title,
      payload: parsePayloadJson(row.payload_json),
      deliverAt: row.deliver_at,
      status: decodedStatus._tag === "Some" ? decodedStatus.value : "pending",
      createdAt: row.created_at,
      deliveredAt: row.delivered_at,
    };
  };

  const decodeListenerRow = Effect.fn("EventBusService.decodeListenerRow")(function* (
    row: EventListenerRow,
    bufferedCount?: number,
  ) {
    const filters = yield* decodeFilters(row.filter_json).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<EventFilterPredicate>),
    );
    const rawAction = yield* decodeAction(row.action_config_json).pipe(
      mapEventError("Could not decode event listener action."),
    );
    const action = canonicalizeEventListenerAction(rawAction);
    const { systemKind, ...settings } = listenerSettings(row);
    return {
      id: EventListenerId.make(row.listener_id),
      ...(row.automation_id ? { automationId: AutomationId.make(row.automation_id) } : {}),
      name: clampListenerName(row.name, row.listener_id),
      enabled: row.enabled === 1,
      once: row.once === 1,
      ...settings,
      ...(!eventListenerCapabilities({ id: row.listener_id, systemKind, filters }).canDiscard
        ? { pauseBehavior: "buffer" as const }
        : {}),
      blocking: row.blocking === 1,
      ...(typeof row.debounce_ms === "number" && row.debounce_ms >= 0
        ? { debounceMs: row.debounce_ms }
        : {}),
      ...(typeof row.max_wait_ms === "number" && row.max_wait_ms > 0
        ? { maxWaitMs: row.max_wait_ms }
        : {}),
      ...(bufferedCount !== undefined ? { bufferedCount } : {}),
      ...(systemKind !== null ? { systemKind } : {}),
      ...(row.paired_event_id ? { pairedEventId: StreamEventId.make(row.paired_event_id) } : {}),
      ...(row.is_catch_all_thread_listener === 1 ? { isCatchAllThreadListener: true } : {}),
      owner: decodeOwnerColumns(row.owner_kind, row.owner_id),
      scope: decodeScopeColumns(row.scope_kind, row.scope_id),
      ...(row.source_environment_id
        ? { sourceEnvironmentId: EnvironmentId.make(row.source_environment_id) }
        : {}),
      sourceId:
        row.source_id || row.remote_source_id
          ? EventSourceId.make((row.source_id ?? row.remote_source_id)!)
          : null,
      eventTypePattern: row.event_type_pattern,
      minUrgency: decodeUrgencyTier(row.min_urgency, 1),
      filters,
      action,
      lastTriggeredAt: row.last_triggered_at,
      triggerCount: row.trigger_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } satisfies EventListener;
  });

  const resolveAwaitedListenerEntries = Effect.fn("EventBusService.resolveAwaitedListenerEntries")(
    function* (
      listenerIds: ReadonlyArray<EventListenerId>,
      explicitNextFireAt?: string | null,
    ): Effect.fn.Return<ReadonlyArray<OrchestrationV2AwaitedEventListener>> {
      if (listenerIds.length === 0) return [];
      const rows = yield* sql<{
        readonly listener_id: string;
        readonly name: string;
        readonly listener_next_fire_at: string | null;
        readonly paired_event_id: string | null;
        readonly source_kind: string | null;
        readonly source_name: string | null;
        readonly source_next_fire_at: string | null;
        readonly paired_deliver_at: string | null;
      }>`
        SELECT
          l.listener_id,
          l.name,
          l.next_fire_at AS listener_next_fire_at,
          l.paired_event_id AS paired_event_id,
          s.kind AS source_kind,
          s.name AS source_name,
          s.next_fire_at AS source_next_fire_at,
          e.deliver_at AS paired_deliver_at
        FROM event_listeners l
        LEFT JOIN event_sources s ON s.source_id = l.source_id
        LEFT JOIN event_stream e ON e.event_id = l.paired_event_id
        WHERE ${sql.in("l.listener_id", listenerIds)}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
      const rowMap = new Map(rows.map((r) => [r.listener_id, r] as const));
      return listenerIds.map((listenerId): OrchestrationV2AwaitedEventListener => {
        const row = rowMap.get(listenerId);
        const label = row?.name.trim() || row?.source_name?.trim() || "Awaiting event";
        const nextFireAt =
          explicitNextFireAt !== undefined
            ? explicitNextFireAt
            : (row?.listener_next_fire_at ??
              row?.paired_deliver_at ??
              row?.source_next_fire_at ??
              null);
        const sourceKind =
          row?.source_kind ?? (isTimeSnoozeListenerId(listenerId) ? "timer" : null);
        return {
          listenerId,
          label,
          ...(sourceKind ? { sourceKind } : {}),
          ...(nextFireAt !== null ? { nextFireAt } : {}),
          ...(row?.paired_event_id
            ? { pairedEventId: StreamEventId.make(row.paired_event_id) }
            : {}),
        };
      });
    },
  );

  const updateThreadListenerWait = Effect.fn("EventBusService.updateThreadListenerWait")(function* (
    threadId: ThreadId,
    listenerIds: ReadonlyArray<EventListenerId>,
    awaitMode: EventListenerAwaitMode,
    options?: {
      readonly strict?: boolean;
      readonly entries?: ReadonlyArray<OrchestrationV2AwaitedEventListener>;
      readonly nextFireAt?: string | null;
    },
  ) {
    const strict = options?.strict ?? false;
    if (listenerIds.length === 0) return;
    if (threadManagementOption._tag === "None") {
      if (strict) {
        return yield* eventBusError(
          "Thread management is unavailable to register an event listener wait.",
        );
      }
      return;
    }
    const records = strict
      ? yield* threadManagementOption.value
          .getThreadRecords(threadId, [])
          .pipe(mapEventError("Could not load thread to register event listener wait."))
      : yield* threadManagementOption.value
          .getThreadRecords(threadId, [])
          .pipe(Effect.orElseSucceed(() => null));
    if (records === null || records.thread.deletedAt !== null) {
      if (strict) {
        return yield* eventBusError("Target thread not found or deleted.");
      }
      return;
    }
    const entries =
      awaitMode === "none"
        ? undefined
        : (options?.entries ??
          (yield* resolveAwaitedListenerEntries(listenerIds, options?.nextFireAt)));
    const prevWorking = new Map(
      (records.thread.awaitedEventListeners ?? []).map((e) => [e.listenerId, e] as const),
    );
    const prevWorkingIds = new Set(records.thread.awaitedEventListenerIds ?? []);
    const prevSnoozed = new Map(
      (records.thread.snoozedEventListeners ?? []).map((e) => [e.listenerId, e] as const),
    );
    const changed = listenerIds.some((id) => {
      if (awaitMode === "none") {
        return prevWorking.has(id) || prevWorkingIds.has(id) || prevSnoozed.has(id);
      }
      const nextEntry = entries?.find((e) => e.listenerId === id);
      if (awaitMode === "working") {
        const cur = prevWorking.get(id);
        return (
          prevSnoozed.has(id) ||
          !cur ||
          !prevWorkingIds.has(id) ||
          cur.label !== nextEntry?.label ||
          cur.nextFireAt !== nextEntry?.nextFireAt
        );
      }
      const cur = prevSnoozed.get(id);
      return (
        prevWorking.has(id) ||
        prevWorkingIds.has(id) ||
        !cur ||
        cur.label !== nextEntry?.label ||
        cur.nextFireAt !== nextEntry?.nextFireAt
      );
    });
    if (!changed) return;
    const uuid = yield* random.uuidV4();
    const dispatchEffect = threadManagementOption.value.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`event-listener-wait:${uuid}`),
      threadId,
      eventListenerWait: {
        listenerIds,
        awaitMode,
        awaited: awaitMode === "working",
        ...(entries !== undefined ? { entries } : {}),
      },
    });
    if (strict) {
      yield* dispatchEffect.pipe(
        mapEventError("Could not persist thread wait state for event listener."),
      );
    } else {
      yield* dispatchEffect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not update thread event listener wait", {
            threadId,
            listenerIds,
            awaitMode,
            error: String(error),
          }),
        ),
      );
    }
  });

  const updateThreadListenerAwait = (
    threadId: ThreadId,
    listenerIds: ReadonlyArray<EventListenerId>,
    awaited: boolean,
    strict = false,
  ) => updateThreadListenerWait(threadId, listenerIds, awaited ? "working" : "none", { strict });

  /**
   * Shared active-source eligibility predicate used by both thread wait projection
   * reconciliation and AND-gate blocker checks so they never disagree on disabled/quarantined
   * local sources or remote-sourced listeners.
   */
  const activeListenerSourceSql = (alias: string) => sql`
    (
      ${sql.literal(alias)}.source_id IS NULL
      OR ${sql.literal(alias)}.source_environment_id IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM event_sources s
        WHERE s.source_id = ${sql.literal(alias)}.source_id
          AND s.enabled = 1
          AND s.quarantined = 0
      )
    )
  `;

  /**
   * Idempotent single-source-of-truth reconciliation: derives a thread's awaited and snoozed
   * listener lists from its current active SQLite rows and syncs the Orchestrator projection.
   */
  const reconcileThreadWaitProjection = Effect.fn("EventBusService.reconcileThreadWaitProjection")(
    function* (threadId: ThreadId) {
      if (threadManagementOption._tag === "None") return;
      const records = yield* threadManagementOption.value
        .getThreadRecords(threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.thread.deletedAt !== null) return;

      const activeRows = yield* sql<{
        readonly listener_id: string;
        readonly await_mode: string;
      }>`
        SELECT l.listener_id, l.await_mode
        FROM event_listeners l
        WHERE l.owner_kind = 'thread'
          AND l.owner_id = ${threadId}
          AND l.enabled = 1
          AND l.quarantined = 0
          AND l.paused_by_archive = 0
          AND l.await_mode IN ('working', 'snoozed')
          AND ${activeListenerSourceSql("l")}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));

      const desiredWorkingIds: Array<EventListenerId> = [];
      const desiredSnoozedIds: Array<EventListenerId> = [];
      const desiredAll = new Set<string>();
      for (const row of activeRows) {
        const id = EventListenerId.make(row.listener_id);
        desiredAll.add(id);
        if (row.await_mode === "working") desiredWorkingIds.push(id);
        else if (row.await_mode === "snoozed") desiredSnoozedIds.push(id);
      }

      const projectedIds = new Set<EventListenerId>();
      for (const entry of records.thread.awaitedEventListeners ?? []) {
        projectedIds.add(entry.listenerId);
      }
      for (const id of records.thread.awaitedEventListenerIds ?? []) {
        projectedIds.add(id);
      }
      for (const entry of records.thread.snoozedEventListeners ?? []) {
        projectedIds.add(entry.listenerId);
      }

      const staleIds = [...projectedIds].filter((id) => !desiredAll.has(id));
      if (staleIds.length > 0) {
        yield* updateThreadListenerWait(threadId, staleIds, "none").pipe(Effect.ignore);
      }
      if (desiredWorkingIds.length > 0) {
        yield* updateThreadListenerWait(threadId, desiredWorkingIds, "working").pipe(Effect.ignore);
      }
      if (desiredSnoozedIds.length > 0) {
        yield* updateThreadListenerWait(threadId, desiredSnoozedIds, "snoozed").pipe(Effect.ignore);
      }
    },
  );

  const releaseThreadWaitsForListeners = Effect.fn(
    "EventBusService.releaseThreadWaitsForListeners",
  )(function* (
    rows: ReadonlyArray<{
      readonly owner_kind: string;
      readonly owner_id: string;
      readonly listener_id: string;
    }>,
  ) {
    const byThread = new Map<string, Array<EventListenerId>>();
    for (const row of rows) {
      if (row.owner_kind !== "thread") continue;
      const list = byThread.get(row.owner_id) ?? [];
      list.push(EventListenerId.make(row.listener_id));
      byThread.set(row.owner_id, list);
    }
    for (const [threadId, listenerIds] of byThread) {
      yield* updateThreadListenerAwait(ThreadId.make(threadId), listenerIds, false, false).pipe(
        Effect.ignore,
      );
    }
  });

  const cleanupPairedEventListeners = Effect.fn("EventBusService.cleanupPairedEventListeners")(
    function* (eventId: StreamEventId, mode: "delete" | "disable" | "pause" = "delete") {
      const paired = yield* sql<{
        readonly listener_id: string;
        readonly owner_kind: string;
        readonly owner_id: string;
        readonly blocking: number;
        readonly action_kind: string;
        readonly action_thread_id: string | null;
      }>`
        SELECT listener_id, owner_kind, owner_id, blocking, action_kind,
               json_extract(action_config_json, '$.threadId') AS action_thread_id
        FROM event_listeners
        WHERE paired_event_id = ${eventId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
      if (paired.length === 0) {
        return {
          reconcileThreadIds: [] as ReadonlyArray<ThreadId>,
          unblockedThreadIds: [] as ReadonlyArray<ThreadId>,
        };
      }
      yield* releaseThreadWaitsForListeners(paired);
      const ids = paired.map((p) => p.listener_id);
      const reconcileIds = new Set<ThreadId>();
      const unblockedIds = new Set<ThreadId>();
      for (const row of paired) {
        if (row.owner_kind === "thread") {
          reconcileIds.add(ThreadId.make(row.owner_id));
        }
        if (row.blocking === 1) {
          if (row.owner_kind === "thread") {
            unblockedIds.add(ThreadId.make(row.owner_id));
          }
          if (
            row.action_kind === "thread_wake" &&
            typeof row.action_thread_id === "string" &&
            row.action_thread_id.length > 0
          ) {
            unblockedIds.add(ThreadId.make(row.action_thread_id));
          }
        }
      }
      if (mode !== "delete") {
        const now = yield* nowIso;
        yield* sql`
          UPDATE event_listeners
          SET enabled = 0, revision = revision + 1, updated_at = ${now},
              user_paused = CASE WHEN ${mode} = 'pause' THEN user_paused ELSE 0 END,
              blocking = CASE WHEN ${mode} = 'pause' THEN blocking ELSE 0 END,
              await_mode = CASE WHEN ${mode} = 'pause' THEN await_mode ELSE 'none' END
          WHERE ${sql.in("listener_id", ids)}
        `.pipe(Effect.ignore);
      } else {
        yield* sql`DELETE FROM event_listeners WHERE ${sql.in("listener_id", ids)}`.pipe(
          Effect.ignore,
        );
      }
      return {
        reconcileThreadIds: [...reconcileIds],
        unblockedThreadIds: [...unblockedIds],
      };
    },
  );

  const cleanupDrainedEvents = Effect.fn("EventBusService.cleanupDrainedEvents")(function* (
    eventIds: ReadonlyArray<StreamEventId>,
  ) {
    const uniqueEventIds = [...new Set(eventIds)];
    const reconcileThreadIds = new Set<ThreadId>();
    const unblockedThreadIds = new Set<ThreadId>();
    for (const eventId of uniqueEventIds) {
      const drained = yield* sql`
        UPDATE event_stream SET raw_webhook_request_json = NULL
        WHERE event_id = ${eventId} AND status <> 'pending'
          AND NOT EXISTS (SELECT 1 FROM event_deliveries WHERE event_id = ${eventId} AND status = 'buffered')
        RETURNING event_id
      `.pipe(Effect.orElseSucceed(() => []));
      if (!drained.length) continue;
      const settlement = yield* cleanupPairedEventListeners(eventId, "disable");
      for (const tid of settlement.reconcileThreadIds) reconcileThreadIds.add(tid);
      for (const tid of settlement.unblockedThreadIds) unblockedThreadIds.add(tid);
    }
    return {
      reconcileThreadIds: [...reconcileThreadIds],
      unblockedThreadIds: [...unblockedThreadIds],
    };
  });

  const enablePairedEventListeners = Effect.fn("EventBusService.enablePairedEventListeners")(
    function* (eventId: StreamEventId) {
      const candidates = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners
        WHERE paired_event_id = ${eventId}
          AND enabled = 0
          AND quarantined = 0
          AND user_paused = 0
      `.pipe(mapEventError("Could not load paired event listeners."));
      if (candidates.length === 0) return;
      const now = yield* nowIso;
      const toEnable: Array<EventListenerId> = [];
      for (const row of candidates) {
        const decoded = yield* decodeListenerRow(row);
        yield* validateActiveListener(decoded, "plan");
        yield* validateLocalSourceBinding(decoded);
        toEnable.push(decoded.id);
      }
      yield* sql
        .withTransaction(
          sql`
            UPDATE event_listeners
            SET enabled = 1, paused_by_archive = 0, revision = revision + 1, updated_at = ${now}
            WHERE ${sql.in("listener_id", toEnable)}
          `,
        )
        .pipe(mapEventError("Could not re-enable paired event listeners."));
    },
  );

  /**
   * Structural scope isolation enforced at registration and dispatch: threads may only listen to
   * `thread:<self>` or `global`; rooms may listen to `channel:<self>` or `global`; bots may listen
   * to `bot:<self>`, `channel:*` they belong to, `global`, or owned threads.
   */
  const assertListenerScopeAllowed = Effect.fn("EventBusService.assertListenerScopeAllowed")(
    function* (
      owner: EventListenerOwner,
      scope: EventScope,
      action: EventListenerAction,
      options?: { readonly allowRemoteThreadScope?: boolean },
    ) {
      if (owner.kind === "global") {
        if (scope.kind !== "global") {
          return yield* eventBusError("Global listeners may only subscribe to global events.");
        }
        if (action.kind !== "spawn_thread") {
          return yield* eventBusError(
            "Global listeners may only spawn standalone threads; use a bot, channel, or thread listener for other actions.",
          );
        }
        return;
      }
      if (owner.kind === "thread") {
        if (scope.kind === "thread") {
          if (
            options?.allowRemoteThreadScope !== true &&
            (scope.threadId !== owner.threadId || scope.environmentId !== undefined)
          ) {
            return yield* eventBusError(
              "Thread listeners cannot subscribe to another thread's local events.",
            );
          }
        } else if (scope.kind !== "global") {
          return yield* eventBusError(
            "Thread listeners may only subscribe to their own thread-local scope or global events.",
          );
        }
        switch (action.kind) {
          case "thread_wake":
          case "thread_interrupt":
          case "thread_unsnooze":
            if (action.threadId !== owner.threadId) {
              return yield* eventBusError("A thread listener may only target its own thread.");
            }
            break;
          case "spawn_thread":
            break;
          case "bot_inbox":
          case "bot_spawn_thread":
          case "bot_dream":
          case "room_message":
            return yield* eventBusError(
              "Thread listeners cannot execute bot or room actions directly.",
            );
          default: {
            const _exhaustive: never = action;
            return _exhaustive;
          }
        }
        return;
      }

      if (owner.kind === "room") {
        const roomRows = yield* sql<{ readonly archived: number }>`
          SELECT archived FROM bot_rooms WHERE room_id = ${owner.roomId}
        `.pipe(mapEventError("Could not check channel listener room."));
        if (!roomRows[0] || roomRows[0].archived === 1) {
          return yield* eventBusError("Channel not found or archived.");
        }
        if (
          scope.kind !== "global" &&
          !(scope.kind === "channel" && scope.roomId === owner.roomId)
        ) {
          return yield* eventBusError(
            "Channel listeners may only subscribe to global events or this channel's scope.",
          );
        }
        if (action.kind !== "room_message" || action.roomId !== owner.roomId) {
          return yield* eventBusError(
            "Channel listeners must publish messages to their own channel.",
          );
        }
        return;
      }

      // owner.kind === "bot"
      const assertBotRoomMembership = Effect.fn("EventBusService.assertBotRoomMembership")(
        function* (roomId: BotRoomId, message: string) {
          const roomRows = yield* sql<{
            readonly lead_bot_id: string | null;
            readonly archived: number;
            readonly is_member: number;
          }>`
            SELECT
              r.lead_bot_id,
              r.archived,
              EXISTS (
                SELECT 1 FROM bot_room_members m
                WHERE m.room_id = r.room_id AND m.bot_id = ${owner.botId}
              ) AS is_member
            FROM bot_rooms r
            WHERE r.room_id = ${roomId}
          `.pipe(mapEventError("Could not check channel membership."));
          const room = roomRows[0];
          if (!room || room.archived === 1) {
            return yield* eventBusError("Channel target room not found or archived.");
          }
          if (room.lead_bot_id !== owner.botId && room.is_member !== 1) {
            return yield* eventBusError(message);
          }
        },
      );

      if (scope.kind === "bot" && scope.botId !== owner.botId) {
        return yield* eventBusError(
          "A bot listener cannot subscribe to another bot's private scope.",
        );
      }
      if (scope.kind === "channel") {
        yield* assertBotRoomMembership(
          scope.roomId,
          "A bot listener may only subscribe to channels the bot belongs to.",
        );
      }
      if (scope.kind === "thread") {
        const scopeEnvKey = scope.environmentId ?? "";
        const rows = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bot_thread_assignments WHERE environment_key = ${scopeEnvKey} AND thread_id = ${scope.threadId}
        `.pipe(mapEventError("Could not check thread ownership."));
        if (rows[0]?.bot_id !== owner.botId) {
          return yield* eventBusError(
            "A bot listener may only subscribe to thread-local events for threads it owns.",
          );
        }
      }
      switch (action.kind) {
        case "room_message":
          return yield* eventBusError(
            "Bot listeners wake the bot invisibly; use a channel listener to publish event messages directly to a channel.",
          );
        case "bot_inbox":
          if (action.botId !== owner.botId) {
            return yield* eventBusError("A bot listener must target its owning bot.");
          }
          if (action.roomId != null) {
            yield* assertBotRoomMembership(
              action.roomId,
              "A bot listener action may only route into channels the bot belongs to.",
            );
          }
          return;
        case "bot_spawn_thread":
          if (action.botId !== owner.botId) {
            return yield* eventBusError("A bot listener must target its owning bot.");
          }
          if (action.originRoomId != null) {
            yield* assertBotRoomMembership(
              action.originRoomId,
              "A bot listener may only spawn threads from channels the bot belongs to.",
            );
          }
          return;
        case "bot_dream":
          if (action.botId !== owner.botId) {
            return yield* eventBusError("A bot listener must target its owning bot.");
          }
          return;
        case "thread_wake":
        case "thread_interrupt":
        case "thread_unsnooze": {
          const targetEnvKey = scope.kind === "thread" ? (scope.environmentId ?? "") : "";
          const targetRows = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_thread_assignments WHERE environment_key = ${targetEnvKey} AND thread_id = ${action.threadId}
          `.pipe(mapEventError("Could not check target thread ownership."));
          if (targetRows[0]?.bot_id !== owner.botId) {
            return yield* eventBusError(
              "A bot listener may only target threads owned by that bot.",
            );
          }
          if (scope.kind === "thread" && action.threadId !== scope.threadId) {
            return yield* eventBusError(
              "A thread-scoped listener cannot target a different thread.",
            );
          }
          return;
        }
        case "spawn_thread":
          return;
        default: {
          const _exhaustive: never = action;
          return _exhaustive;
        }
      }
    },
  );

  const assertDecodedListenerScopeAllowed = (decoded: EventListener) =>
    assertListenerScopeAllowed(decoded.owner, decoded.scope, decoded.action, {
      allowRemoteThreadScope:
        decoded.sourceEnvironmentId != null && decoded.systemKind === "thread_watch",
    });

  const validateLocalSourceBinding = Effect.fn("EventBusService.validateLocalSourceBinding")(
    function* (decoded: EventListener, options?: { readonly requireEnabled?: boolean }) {
      // Remote peer subscriptions reference a source on the remote environment, never local event_sources.
      if (decoded.sourceEnvironmentId != null || decoded.sourceId === null) return;
      const sourceRows = yield* sql<{
        readonly enabled: number;
        readonly scope_kind: string;
        readonly scope_id: string | null;
        readonly quarantined: number;
      }>`
        SELECT enabled, scope_kind, scope_id, quarantined
        FROM event_sources
        WHERE source_id = ${decoded.sourceId}
      `.pipe(mapEventError("Could not verify bound event source scope."));
      const sourceRow = sourceRows[0];
      if (!sourceRow || sourceRow.quarantined === 1) {
        return yield* eventBusError("Bound event source no longer exists.");
      }
      if (options?.requireEnabled === true && sourceRow.enabled !== 1) {
        return yield* eventBusError("Bound event source is disabled.");
      }
      const scopeCols = encodeScopeColumns(decoded.scope);
      if (
        sourceRow.scope_kind !== scopeCols.scopeKind ||
        sourceRow.scope_id !== scopeCols.scopeId
      ) {
        return yield* eventBusError("Listener scope must match the bound event source scope.");
      }
    },
  );

  const validateActionAndCeilings = Effect.fn("EventBusService.validateActionAndCeilings")(
    function* (
      action: EventListenerAction,
      ceiling: RuntimeMode,
      enabled: boolean,
      interactionCeiling: ProviderInteractionMode,
      options: { readonly systemKind: EventListenerSystemKind | null },
    ) {
      const policySummary =
        managedPolicyOption._tag === "Some" ? managedPolicyOption.value.summary : undefined;
      switch (action.kind) {
        case "bot_inbox":
        case "bot_spawn_thread":
        case "bot_dream": {
          const botRows = yield* sql<{
            readonly bot_id: string;
            readonly name: string;
            readonly runtime_mode: string;
            readonly archived: number;
          }>`
            SELECT bot_id, name, runtime_mode, archived FROM bots WHERE bot_id = ${action.botId}
          `.pipe(mapEventError("Could not validate listener target bot."));
          const targetBot = botRows[0];
          if (!targetBot || targetBot.archived === 1) {
            return yield* eventBusError("Listener target bot not found or archived.");
          }
          const botMode = persistedRuntimeMode(targetBot.runtime_mode);
          if (enabled && (action.kind === "bot_inbox" || action.kind === "bot_dream")) {
            if (isRuntimeModeAbove(botMode, ceiling)) {
              return yield* eventBusError(
                `Bot "${targetBot.name}" runs in ${botMode} mode, above this listener's ${ceiling} ceiling.`,
              );
            }
            if (interactionCeiling === "plan") {
              return yield* eventBusError(
                `Bot "${targetBot.name}" runs in default interaction mode, above this listener's plan ceiling.`,
              );
            }
            const denied = managedRuntimeModeDenial(policySummary, botMode);
            if (denied !== undefined) return yield* eventBusError(denied);
          }
          if (enabled && action.kind === "bot_spawn_thread") {
            if (isRuntimeModeAbove(action.runtimeMode, botMode)) {
              return yield* eventBusError(
                `Spawn runtime mode ${action.runtimeMode} exceeds bot "${targetBot.name}" runtime mode ${botMode}.`,
              );
            }
            if (isRuntimeModeAbove(action.runtimeMode, ceiling)) {
              return yield* eventBusError(
                `Spawn runtime mode ${action.runtimeMode} exceeds listener ceiling ${ceiling}.`,
              );
            }
            if (interactionCeiling === "plan") {
              return yield* eventBusError(
                "Bot worker spawn exceeds listener interaction-mode ceiling (plan).",
              );
            }
            const denied = managedRuntimeModeDenial(policySummary, action.runtimeMode);
            if (denied !== undefined) return yield* eventBusError(denied);
          }
          return;
        }
        case "thread_wake": {
          if (enabled && threadManagementOption._tag === "Some") {
            const records = yield* threadManagementOption.value
              .getThreadRecords(action.threadId, [])
              .pipe(mapEventError("Could not verify target thread mode ceiling."));
            if (records === null || records.thread.deletedAt !== null) {
              return yield* eventBusError("Target thread not found or deleted.");
            }
            const threadMode = records.thread.runtimeMode;
            // System-attached watch and quota-resume listeners follow the thread's live mode
            // so raising a thread's runtime/interaction mode mid-wait never silently drops the wake.
            if (!isSystemLiveModeListenerKind(options?.systemKind)) {
              if (isRuntimeModeAbove(threadMode, ceiling)) {
                return yield* eventBusError(
                  `Thread ${action.threadId} runs in ${threadMode} mode, above this listener's ${ceiling} ceiling.`,
                );
              }
              if (interactionCeiling === "plan" && records.thread.interactionMode !== "plan") {
                return yield* eventBusError(
                  `Thread ${action.threadId} runs in ${records.thread.interactionMode} interaction mode, above this listener's plan ceiling.`,
                );
              }
            }
            const denied = managedRuntimeModeDenial(policySummary, threadMode);
            if (denied !== undefined) return yield* eventBusError(denied);
          }
          return;
        }
        case "room_message": {
          const roomRows = yield* sql<{ readonly archived: number }>`
            SELECT archived FROM bot_rooms WHERE room_id = ${action.roomId}
          `.pipe(mapEventError("Could not validate listener target channel."));
          if (!roomRows[0] || roomRows[0].archived === 1) {
            return yield* eventBusError("Listener target channel not found or archived.");
          }
          return;
        }
        case "spawn_thread": {
          const spawnMode: RuntimeMode = action.runtimeMode ?? "auto";
          const spawnInteractionMode: ProviderInteractionMode = action.interactionMode ?? "default";
          if (enabled) {
            if (isRuntimeModeAbove(spawnMode, ceiling)) {
              return yield* eventBusError(
                `Spawn runtime mode ${spawnMode} exceeds listener ceiling ${ceiling}.`,
              );
            }
            if (interactionCeiling === "plan" && spawnInteractionMode !== "plan") {
              return yield* eventBusError(
                "Spawn interaction mode exceeds listener interaction-mode ceiling (plan).",
              );
            }
            const denied = managedRuntimeModeDenial(policySummary, spawnMode);
            if (denied !== undefined) return yield* eventBusError(denied);
          }
          return;
        }
        case "thread_interrupt":
          return;
        case "thread_unsnooze":
          if (options.systemKind !== "time_snooze") {
            return yield* eventBusError(
              "The thread_unsnooze action is reserved for system time_snooze listeners.",
            );
          }
          return;
        default: {
          const _exhaustive: never = action;
          return _exhaustive;
        }
      }
    },
  );

  const validateActiveListener = (listener: EventListener, fallback: ProviderInteractionMode) =>
    assertDecodedListenerScopeAllowed(listener).pipe(
      Effect.andThen(
        validateActionAndCeilings(
          listener.action,
          listener.runtimeModeCeiling,
          true,
          listener.interactionModeCeiling ?? fallback,
          { systemKind: listener.systemKind ?? null },
        ),
      ),
    );

  const assertOwnerCanReadEventRow = Effect.fn("EventBusService.assertOwnerCanReadEventRow")(
    function* (owner: EventListenerOwner, row: StreamEventRow, authority?: EventCallerAuthority) {
      if (owner.kind === "global") return;
      if (row.scope_kind === "global") {
        if (authority?.kind === "agent" && authority.forbidGlobalScope === true) {
          return yield* eventBusError(
            "This caller is fenced to a linked environment and cannot copy or access global events.",
          );
        }
        return;
      }
      if (owner.kind === "thread") {
        if (row.scope_kind === "thread" && row.scope_id === owner.threadId) return;
        return yield* eventBusError("You cannot copy or access an event outside your scope.");
      }
      if (owner.kind === "room") {
        if (row.scope_kind === "channel" && row.scope_id === owner.roomId) return;
        return yield* eventBusError("You cannot copy or access an event outside this channel.");
      }
      // owner.kind === "bot"
      if (row.scope_kind === "bot" && row.scope_id === owner.botId) return;
      if (row.scope_kind === "channel" && row.scope_id !== null) {
        const memberRows = yield* sql<{ readonly ok: number }>`
          SELECT 1 AS ok FROM bot_rooms r
          WHERE r.room_id = ${row.scope_id}
            AND r.archived = 0
            AND (
              r.lead_bot_id = ${owner.botId}
              OR EXISTS (
                SELECT 1 FROM bot_room_members m
                WHERE m.room_id = r.room_id AND m.bot_id = ${owner.botId}
              )
            )
        `.pipe(mapEventError("Could not check channel visibility."));
        if (memberRows.length > 0) return;
      }
      if (row.scope_kind === "thread" && row.scope_id !== null) {
        const decoded = decodeScopeColumns(row.scope_kind, row.scope_id);
        if (decoded.kind === "thread") {
          const envKey = decoded.environmentId ?? "";
          const ownedRows = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_thread_assignments
            WHERE environment_key = ${envKey} AND thread_id = ${decoded.threadId}
          `.pipe(mapEventError("Could not check thread visibility."));
          if (ownedRows[0]?.bot_id === owner.botId) return;
        }
      }
      return yield* eventBusError("You cannot copy or access an event outside your scope.");
    },
  );

  const assertEventCallerAuthority = Effect.fn("EventBusService.assertEventCallerAuthority")(
    function* (
      authority: EventCallerAuthority,
      operation:
        | "emit"
        | "schedule"
        | "source_upsert"
        | "source_delete"
        | "source_trigger"
        | "listener_upsert",
      scope: EventScope | EventSourceScope,
      existingSource?: { readonly createdByAgent: boolean },
    ) {
      if (authority.kind === "system" || authority.kind === "user" || authority.kind === "source")
        return;
      if (scope.kind === "global") {
        if (authority.forbidGlobalScope === true) {
          return yield* eventBusError(
            "This caller is fenced to a linked environment and cannot access global-scope events or sources.",
          );
        }
        if (authority.interactionMode === "plan") {
          return yield* eventBusError(
            "Plan mode callers cannot subscribe to, emit, schedule, modify, delete, or trigger global-scope events or sources.",
          );
        }
        if (operation === "listener_upsert") {
          return;
        }
        if (authority.runtimeMode !== "full-access") {
          return yield* eventBusError(
            "Global-scope event bus actions from an agent require full-access runtime mode.",
          );
        }
        if (
          (operation === "source_upsert" ||
            operation === "source_delete" ||
            operation === "source_trigger") &&
          existingSource !== undefined &&
          !existingSource.createdByAgent
        ) {
          return yield* eventBusError(
            "Agents cannot modify, delete, or trigger user-managed global event sources.",
          );
        }
        return;
      }

      const { owner } = authority;
      if (owner.kind === "global") {
        return yield* eventBusError("Global callers can only target global scope.");
      }
      if (owner.kind === "thread") {
        const hasRemoteEnv = "environmentId" in scope && scope.environmentId !== undefined;
        if (scope.kind !== "thread" || scope.threadId !== owner.threadId || hasRemoteEnv) {
          return yield* eventBusError(
            "Thread callers can only target their own thread scope or global scope.",
          );
        }
        return;
      }
      if (owner.kind === "room") {
        if (scope.kind !== "channel" || scope.roomId !== owner.roomId) {
          return yield* eventBusError(
            "Channel callers can only target their own channel scope or global scope.",
          );
        }
        return;
      }

      // owner.kind === "bot"
      if (scope.kind === "bot") {
        if (scope.botId !== owner.botId) {
          return yield* eventBusError("A bot caller cannot target another bot's private scope.");
        }
        return;
      }
      if (scope.kind === "channel") {
        const roomRows = yield* sql<{
          readonly lead_bot_id: string | null;
          readonly archived: number;
          readonly is_member: number;
        }>`
          SELECT
            r.lead_bot_id,
            r.archived,
            EXISTS (
              SELECT 1 FROM bot_room_members m
              WHERE m.room_id = r.room_id AND m.bot_id = ${owner.botId}
            ) AS is_member
          FROM bot_rooms r
          WHERE r.room_id = ${scope.roomId}
        `.pipe(mapEventError("Could not check channel membership."));
        const room = roomRows[0];
        if (!room || room.archived === 1) {
          return yield* eventBusError("Channel target room not found or archived.");
        }
        if (room.lead_bot_id !== owner.botId && room.is_member !== 1) {
          return yield* eventBusError("A bot caller can only target channels it belongs to.");
        }
        return;
      }
      if (scope.kind === "thread") {
        const envKey = "environmentId" in scope ? (scope.environmentId ?? "") : "";
        const ownedRows = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bot_thread_assignments
          WHERE environment_key = ${envKey} AND thread_id = ${scope.threadId}
        `.pipe(mapEventError("Could not check thread ownership."));
        if (ownedRows[0]?.bot_id !== owner.botId) {
          return yield* eventBusError("A bot caller can only target threads it owns.");
        }
      }
    },
  );

  const decodeAutomationRow = (row: AutomationRow) => ({
    id: AutomationId.make(row.automation_id),
    name: row.name,
    enabled: row.enabled === 1,
    owner: decodeOwnerColumns(row.owner_kind, row.owner_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const loadAccessibleAutomation = Effect.fn("EventBusService.loadAccessibleAutomation")(function* (
    automationId: AutomationId,
    authority: EventCallerAuthority,
  ) {
    const rows = yield* sql<AutomationRow>`
        SELECT * FROM event_automations WHERE automation_id = ${automationId}
      `.pipe(mapEventError("Could not load automation."));
    const row = rows[0];
    if (!row) return yield* eventBusError("Automation not found.");
    if (
      authority.kind === "agent" &&
      (row.owner_kind !== authority.owner.kind || row.owner_id !== ownerIdOf(authority.owner))
    ) {
      return yield* eventBusError("Caller does not own that automation.");
    }
    return row;
  });

  const loadBufferedCountMap = Effect.fn("EventBusService.loadBufferedCountMap")(function* () {
    const rows = yield* sql<{ readonly listener_id: string; readonly count: number }>`
      SELECT listener_id, COUNT(*) AS count
      FROM event_deliveries
      WHERE status = 'buffered'
      GROUP BY listener_id
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly listener_id: string; readonly count: number }>,
      ),
    );
    const remoteRows = yield* sql<{ readonly listener_id: string; readonly count: number }>`
      SELECT listener_id, COUNT(*) AS count
      FROM event_remote_buffered_deliveries
      GROUP BY listener_id
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly listener_id: string; readonly count: number }>,
      ),
    );
    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.count > 0) map.set(row.listener_id, row.count);
    }
    for (const row of remoteRows) {
      if (row.count > 0) {
        map.set(row.listener_id, (map.get(row.listener_id) ?? 0) + row.count);
      }
    }
    return map;
  });

  return {
    activeListenerSourceSql,
    decodeSourceRow,
    decodeEventRow,
    decodeListenerRow,
    resolveAwaitedListenerEntries,
    updateThreadListenerWait,
    updateThreadListenerAwait,
    reconcileThreadWaitProjection,
    releaseThreadWaitsForListeners,
    cleanupPairedEventListeners,
    cleanupDrainedEvents,
    enablePairedEventListeners,
    assertListenerScopeAllowed,
    assertDecodedListenerScopeAllowed,
    validateActiveListener,
    validateLocalSourceBinding,
    validateActionAndCeilings,
    assertOwnerCanReadEventRow,
    assertEventCallerAuthority,
    decodeAutomationRow,
    loadAccessibleAutomation,
    loadBufferedCountMap,
  };
}

export type EventBusGuards = ReturnType<typeof makeEventBusGuards>;
