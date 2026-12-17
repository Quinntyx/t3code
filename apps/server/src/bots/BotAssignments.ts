import {
  BotId,
  type BotRoom,
  BotRoomId,
  CommandId,
  EnvironmentId,
  type EventUrgency,
  ProjectId,
  RuntimeRequestId,
  StreamEventId,
  ThreadId,
  TurnItemId,
  lifetimeListenerId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { buildWorkerThreadBotContext, type BotOwnedThreadDigest } from "./BotPrompts.ts";
import {
  botError,
  decodeAssignment,
  mapBotError,
  type BotAssignmentRow,
  type BotRuntime,
  type BotServiceApi,
} from "./BotModel.ts";

export function makeBotAssignments(rt: BotRuntime) {
  const {
    sql,
    eventBus,
    threadManagement,
    projectService,
    secretRequests,
    emailRequests,
    peerThreadCacheOption,
    getLocalEnvironmentId,
    mutationPermit,
    nowDateTime,
    makeId,
    notifyListChanged,
    getBotRow,
    getAssignmentRow,
    loadRooms,
    get,
    getRoom,
    seedBotOwnedThreadListenerOnce,
  } = rt;

  /**
   * Schedules a single immutable one-shot `thread.lifetime_expired` event in EventBusService
   * plus a `once: true` `thread_interrupt` listener scoped strictly to `thread:<threadId>`.
   * Worker threads inspect this via `event_list_upcoming`.
   */
  const scheduleThreadLifetimeEvent = Effect.fn("BotService.scheduleThreadLifetimeEvent")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly environmentId?: EnvironmentId | null;
      readonly botId: BotId;
      readonly lifetimeMinutes: number;
      readonly expiresAt: string;
      readonly previousEventId: string | null;
    }) {
      const envKey = input.environmentId ?? "";
      const listenerId = lifetimeListenerId(input.threadId, envKey);
      const threadScope = input.environmentId
        ? ({
            kind: "thread",
            threadId: input.threadId,
            environmentId: input.environmentId,
          } as const)
        : ({ kind: "thread", threadId: input.threadId } as const);
      const listenerOwner = input.environmentId
        ? ({ kind: "bot", botId: input.botId } as const)
        : ({ kind: "thread", threadId: input.threadId } as const);
      // Emit the replacement deadline event first so the updated listener can filter strictly
      // to its exact eventId before cancelling the previous deadline.
      const emitted = yield* eventBus
        .emit(
          {
            eventType: "thread.lifetime_expired",
            scope: threadScope,
            urgency: 5,
            title: `Lifetime deadline (${input.lifetimeMinutes}m)`,
            payload: {
              threadId: input.threadId,
              environmentId: input.environmentId ?? null,
              environmentKey: envKey,
              botId: input.botId,
              lifetimeMinutes: input.lifetimeMinutes,
              expiresAt: input.expiresAt,
            },
            deliverAt: input.expiresAt,
          },
          {
            authority: { kind: "system" },
            systemCreatedByThreadId: input.threadId,
            systemCreatedByBotId: input.botId,
            createdByEnvironmentId: input.environmentId ?? null,
          },
        )
        .pipe(mapBotError("Could not schedule thread lifetime deadline event.", input.botId));

      yield* eventBus
        .upsertListener(
          {
            id: listenerId,
            name: `Thread lifetime deadline (${input.lifetimeMinutes}m)`,
            enabled: true,
            once: true,
            owner: listenerOwner,
            scope: threadScope,
            sourceId: null,
            eventTypePattern: "thread.lifetime_expired",
            filters: [
              { fieldPath: "environmentKey", equals: envKey },
              { fieldPath: "eventId", equals: emitted.event.id },
            ],
            action: {
              kind: "thread_interrupt",
              threadId: input.threadId,
              reason: `Bot thread lifetime (${input.lifetimeMinutes}m) expired.`,
            },
            runtimeModeCeiling: "full-access",
          },
          { allowOwnerTransfer: true, authority: { kind: "system" } },
        )
        .pipe(mapBotError("Could not register thread lifetime deadline listener.", input.botId));

      if (input.previousEventId !== null) {
        yield* eventBus
          .cancelEvent(
            { eventId: StreamEventId.make(input.previousEventId) },
            { authority: { kind: "system" } },
          )
          .pipe(Effect.ignore);
      }
      return emitted.event.id;
    },
  );

  const assignThread: BotServiceApi["assignThread"] = Effect.fn("BotService.assignThread")(
    function* (input) {
      return yield* mutationPermit.withPermits(1)(
        Effect.gen(function* () {
          const localEnvId = yield* getLocalEnvironmentId;
          const requestedEnvId =
            input.environmentId !== undefined &&
            input.environmentId !== null &&
            input.environmentId !== localEnvId
              ? input.environmentId
              : null;
          const existing = yield* getAssignmentRow(
            input.threadId,
            input.environmentId !== undefined ? requestedEnvId : undefined,
          );
          if (input.botId === null) {
            const targetEnvKey = existing?.environment_key ?? requestedEnvId ?? "";
            if (existing?.lifetime_event_id) {
              yield* eventBus
                .cancelEvent(
                  { eventId: StreamEventId.make(existing.lifetime_event_id) },
                  { authority: { kind: "system" } },
                )
                .pipe(Effect.ignore);
            }
            yield* eventBus
              .deleteListener(
                { listenerId: lifetimeListenerId(input.threadId, targetEnvKey) },
                { authority: { kind: "system" } },
              )
              .pipe(Effect.ignore);
            yield* sql`
            DELETE FROM bot_thread_assignments
            WHERE environment_key = ${targetEnvKey} AND thread_id = ${input.threadId}
          `.pipe(mapBotError("Could not unassign thread from bot."));
            yield* notifyListChanged;
            return { threadId: input.threadId, botId: null, lifetime: null } as const;
          }

          const botRow = yield* getBotRow(input.botId);
          if (botRow === null || botRow.archived === 1) {
            return yield* botError("Target bot not found.", { botId: input.botId });
          }
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);
          const lifetimeMinutes =
            input.lifetimeMinutes !== undefined
              ? input.lifetimeMinutes
              : botRow.default_thread_lifetime_minutes;
          const expiresAt =
            input.expiresAt !== undefined
              ? input.expiresAt
              : lifetimeMinutes !== null
                ? DateTime.formatIso(DateTime.addDuration(nowDt, Duration.minutes(lifetimeMinutes)))
                : null;
          const originRoomId =
            input.originRoomId !== undefined
              ? input.originRoomId
              : (existing?.origin_room_id ?? null);
          const effectiveRemoteEnvId =
            input.environmentId !== undefined
              ? requestedEnvId
              : existing?.environment_id && existing.environment_id !== localEnvId
                ? EnvironmentId.make(existing.environment_id)
                : null;
          const environmentKey = effectiveRemoteEnvId ?? "";

          yield* sql`
          INSERT INTO bot_thread_assignments (
            environment_key, thread_id, bot_id, environment_id,
            origin_room_id, assigned_at, lifetime_minutes, expires_at,
            expired_at, lifetime_event_id, settled_at, last_folded_run_ordinal, last_folded_at, episode_summary
          ) VALUES (
            ${environmentKey}, ${input.threadId}, ${input.botId}, ${effectiveRemoteEnvId},
            ${originRoomId}, ${now}, ${lifetimeMinutes}, ${expiresAt},
            NULL, ${existing?.lifetime_event_id ?? null}, NULL, 0, NULL, ''
          )
          ON CONFLICT(environment_key, thread_id) DO UPDATE SET
            bot_id = excluded.bot_id,
            environment_id = excluded.environment_id,
            origin_room_id = excluded.origin_room_id,
            lifetime_minutes = excluded.lifetime_minutes,
            expires_at = excluded.expires_at,
            expired_at = NULL
        `.pipe(mapBotError("Could not assign thread to bot.", input.botId));

          const lifetimeEventId =
            lifetimeMinutes !== null && expiresAt !== null
              ? yield* scheduleThreadLifetimeEvent({
                  threadId: input.threadId,
                  environmentId: effectiveRemoteEnvId,
                  botId: input.botId,
                  lifetimeMinutes,
                  expiresAt,
                  previousEventId: existing?.lifetime_event_id ?? null,
                })
              : null;

          if (lifetimeMinutes === null && existing?.lifetime_event_id) {
            yield* eventBus
              .cancelEvent(
                { eventId: StreamEventId.make(existing.lifetime_event_id) },
                { authority: { kind: "system" } },
              )
              .pipe(Effect.ignore);
          }

          yield* sql`
          UPDATE bot_thread_assignments
          SET lifetime_event_id = ${lifetimeEventId}
          WHERE environment_key = ${environmentKey} AND thread_id = ${input.threadId}
        `.pipe(mapBotError("Could not record thread lifetime event.", input.botId));

          yield* seedBotOwnedThreadListenerOnce(input.botId);

          yield* notifyListChanged;
          const saved = yield* getAssignmentRow(input.threadId, effectiveRemoteEnvId);
          return {
            threadId: input.threadId,
            botId: input.botId,
            lifetime: saved ? decodeAssignment(saved) : null,
          };
        }),
      );
    },
  );

  const extendThreadLifetime: BotServiceApi["extendThreadLifetime"] = Effect.fn(
    "BotService.extendThreadLifetime",
  )(function* (input) {
    const localEnvId = yield* getLocalEnvironmentId;
    const requestedEnvId =
      input.environmentId !== undefined
        ? input.environmentId !== null && input.environmentId !== localEnvId
          ? input.environmentId
          : null
        : undefined;
    const existing = yield* getAssignmentRow(input.threadId, requestedEnvId);
    if (existing === null) {
      return yield* botError("Thread is not assigned to any bot.");
    }
    const nowDt = yield* nowDateTime;
    const nowMs = DateTime.toEpochMillis(nowDt);
    const currentExpiresMs = existing.expires_at ? Date.parse(existing.expires_at) : nowMs;
    const baseMs =
      Number.isFinite(currentExpiresMs) && currentExpiresMs > nowMs ? currentExpiresMs : nowMs;
    const cappedExpiresMs = Math.min(
      baseMs + input.additionalMinutes * 60_000,
      nowMs + 1_440 * 60_000,
    );
    const nextExpiresAt = DateTime.formatIso(DateTime.makeUnsafe(cappedExpiresMs));
    const nextLifetimeMinutes = Math.min(
      1_440,
      (existing.lifetime_minutes ?? 0) + input.additionalMinutes,
    );

    const lifetimeEventId = yield* scheduleThreadLifetimeEvent({
      threadId: input.threadId,
      environmentId: existing.environment_id ? EnvironmentId.make(existing.environment_id) : null,
      botId: BotId.make(existing.bot_id),
      lifetimeMinutes: nextLifetimeMinutes,
      expiresAt: nextExpiresAt,
      previousEventId: existing.lifetime_event_id,
    });

    yield* sql`
      UPDATE bot_thread_assignments
      SET lifetime_minutes = ${nextLifetimeMinutes},
          expires_at = ${nextExpiresAt},
          expired_at = NULL,
          lifetime_event_id = ${lifetimeEventId}
      WHERE environment_key = ${existing.environment_key} AND thread_id = ${input.threadId}
    `.pipe(mapBotError("Could not extend thread lifetime."));

    yield* notifyListChanged;
    const updated = yield* getAssignmentRow(
      input.threadId,
      existing.environment_id ? EnvironmentId.make(existing.environment_id) : null,
    );
    if (updated === null) return yield* botError("Extended assignment missing.");
    return { threadId: input.threadId, lifetime: decodeAssignment(updated) };
  }, mutationPermit.withPermits(1));

  const listOwnedThreads: BotServiceApi["listOwnedThreads"] = Effect.fn(
    "BotService.listOwnedThreads",
  )(function* (botId, options) {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 60));
    const assignmentRows = yield* sql<BotAssignmentRow>`
      SELECT * FROM bot_thread_assignments
      WHERE bot_id = ${botId}
      ORDER BY assigned_at DESC
    `.pipe(mapBotError("Could not load bot threads.", botId));
    if (assignmentRows.length === 0) return [];

    const localAssignments = assignmentRows.filter((row) => row.environment_key === "");
    const byLocalThreadId = new Map(localAssignments.map((row) => [row.thread_id, row]));
    const localThreadIds = localAssignments.map((row) => ThreadId.make(row.thread_id));
    const [snapshot, projects, rooms] = yield* Effect.all([
      localThreadIds.length > 0
        ? threadManagement.getShellSnapshot({ threadIds: localThreadIds }).pipe(
            Effect.orElseSucceed(() => ({
              threads: [] as ReadonlyArray<never>,
              archivedThreads: [] as ReadonlyArray<never>,
            })),
          )
        : Effect.succeed({
            threads: [] as ReadonlyArray<never>,
            archivedThreads: [] as ReadonlyArray<never>,
          }),
      projectService.snapshot.pipe(
        Effect.map((snap) => new Map(snap.projects.map((p) => [p.id, p.title]))),
        Effect.orElseSucceed(() => new Map<ProjectId, string>()),
      ),
      loadRooms(true).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotRoom>)),
    ]);
    const roomById = new Map(rooms.map((r) => [r.id, r]));

    const allShells = [...snapshot.threads, ...(snapshot.archivedThreads ?? [])];
    const statusFilter = options?.status ?? "all";
    const query = options?.query?.trim().toLowerCase() ?? "";

    const mapped: Array<BotOwnedThreadDigest> = [];
    for (const shell of allShells) {
      const assignment = byLocalThreadId.get(shell.id);
      const settled = shell.settledAt !== null;
      if (statusFilter === "active" && settled) continue;
      if (statusFilter === "settled" && !settled) continue;

      const projectName = projects.get(shell.projectId) ?? null;
      const originRoom = assignment?.origin_room_id
        ? roomById.get(BotRoomId.make(assignment.origin_room_id))
        : undefined;
      const episodeSummary = assignment?.episode_summary?.trim() || null;

      if (query) {
        const haystack =
          `${shell.title} ${projectName ?? ""} ${originRoom?.slug ?? ""} ${episodeSummary ?? ""} ${shell.id}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }

      mapped.push({
        threadId: shell.id,
        environmentId: null,
        title: shell.title,
        projectName,
        originRoomName: originRoom?.slug ?? null,
        status: shell.status,
        settled,
        settledAt: shell.settledAt
          ? DateTime.formatIso(shell.settledAt)
          : (assignment?.settled_at ?? null),
        lifetimeMinutes: assignment?.lifetime_minutes ?? null,
        expiresAt: assignment?.expires_at ?? null,
        expiredAt: assignment?.expired_at ?? null,
        episodeSummary,
        updatedAt: DateTime.formatIso(shell.updatedAt),
      });
    }

    // Include remote worker threads hosted on linked environments using PeerThreadCache metadata.
    for (const assignment of assignmentRows) {
      if (assignment.environment_key === "" || assignment.environment_id === null) continue;
      const settled = assignment.settled_at !== null;
      if (statusFilter === "active" && settled) continue;
      if (statusFilter === "settled" && !settled) continue;

      const remoteEnvId = EnvironmentId.make(assignment.environment_id);
      const cached =
        peerThreadCacheOption._tag === "Some"
          ? yield* peerThreadCacheOption.value
              .getCached(remoteEnvId, ThreadId.make(assignment.thread_id))
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const originRoom = assignment.origin_room_id
        ? roomById.get(BotRoomId.make(assignment.origin_room_id))
        : undefined;
      const episodeSummary = assignment.episode_summary.trim() || null;
      const title = cached?.title ?? assignment.thread_id;
      const projectName = cached?.projectName ?? null;
      const updatedAt = cached?.updatedAt ?? assignment.assigned_at;

      if (query) {
        const haystack =
          `${title} ${projectName ?? ""} ${originRoom?.slug ?? ""} ${episodeSummary ?? ""} ${assignment.thread_id} ${assignment.environment_id}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }

      const remoteStatus = settled
        ? "completed"
        : assignment.last_observed_run_status === "running"
          ? "running"
          : assignment.last_observed_run_status === "waiting"
            ? "waiting"
            : assignment.last_observed_run_status === "failed"
              ? "failed"
              : "idle";
      mapped.push({
        threadId: ThreadId.make(assignment.thread_id),
        environmentId: remoteEnvId,
        title,
        projectName,
        originRoomName: originRoom?.slug ?? null,
        status: remoteStatus,
        settled,
        settledAt: assignment.settled_at,
        lifetimeMinutes: assignment.lifetime_minutes,
        expiresAt: assignment.expires_at,
        expiredAt: assignment.expired_at,
        episodeSummary,
        updatedAt,
      });
    }

    mapped.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return mapped.slice(0, limit);
  });

  const declineOwnedThreadRequest: BotServiceApi["declineOwnedThreadRequest"] = Effect.fn(
    "BotService.declineOwnedThreadRequest",
  )(function* (input) {
    const assignment = yield* getAssignmentRow(input.threadId, null);
    if (assignment === null || assignment.bot_id !== input.botId) {
      const remoteAssigned = yield* sql<{ readonly environment_key: string }>`
        SELECT environment_key FROM bot_thread_assignments
        WHERE bot_id = ${input.botId} AND thread_id = ${input.threadId} AND environment_key != ''
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly environment_key: string }>));
      if (remoteAssigned.length > 0) {
        return yield* botError(
          "Remote worker pending requests must be declined or reviewed directly on their host environment.",
          { botId: input.botId },
        );
      }
      return yield* botError("This bot does not own the target thread.", { botId: input.botId });
    }
    if (input.kind === "secret_request") {
      if (secretRequests._tag === "None") {
        return yield* botError("Secret requests service is unavailable.", { botId: input.botId });
      }
      yield* secretRequests.value
        .answer({
          threadId: input.threadId,
          turnItemId: TurnItemId.make(input.itemId),
          answer: { type: "decline" },
        })
        .pipe(mapBotError("Could not decline secret request on owned thread.", input.botId));
      return { declined: true as const };
    }
    if (input.kind === "email_request") {
      if (emailRequests._tag === "None") {
        return yield* botError("Email requests service is unavailable.", { botId: input.botId });
      }
      yield* emailRequests.value
        .answer({
          threadId: input.threadId,
          turnItemId: TurnItemId.make(input.itemId),
          // Bot notifications carry no revision, so they can decline only the original draft.
          baseRevision: 1,
          answer: { type: "discard" },
        })
        .pipe(mapBotError("Could not discard email draft on owned thread.", input.botId));
      return { declined: true as const };
    }
    yield* threadManagement
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(yield* makeId("bot-decline")),
        threadId: input.threadId,
        requestId: RuntimeRequestId.make(input.itemId),
        decision: "decline",
        ...(input.reason ? { feedback: input.reason } : {}),
      })
      .pipe(mapBotError("Could not decline approval request on owned thread.", input.botId));
    return { declined: true as const };
  });

  const notifyBotFromThread: BotServiceApi["notifyBotFromThread"] = Effect.fn(
    "BotService.notifyBotFromThread",
  )(function* (input) {
    const assignment = yield* getAssignmentRow(input.threadId, null);
    if (assignment === null) return { delivered: false, botId: null };
    const botId = BotId.make(assignment.bot_id);
    const shell = yield* threadManagement
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    yield* seedBotOwnedThreadListenerOnce(botId);
    const emitted = yield* eventBus
      .emit(
        {
          sourceId: null,
          eventType: "thread.update",
          scope: { kind: "bot", botId },
          urgency: input.urgency,
          title: input.title ?? (shell ? `Update from "${shell.title}"` : "Thread status update"),
          payload: {
            body: input.message,
          },
        },
        {
          authority: { kind: "system" },
          systemCreatedByThreadId: input.threadId,
          createdByEnvironmentId: assignment.environment_id
            ? EnvironmentId.make(assignment.environment_id)
            : null,
        },
      )
      .pipe(mapBotError("Could not emit worker thread update.", botId));
    const deliveryCount = yield* eventBus
      .countEventDeliveries(emitted.event.id)
      .pipe(Effect.orElseSucceed(() => 0));
    return { delivered: deliveryCount > 0, botId };
  });

  const buildWorkerContextForThread: BotServiceApi["buildWorkerContextForThread"] = Effect.fn(
    "BotService.buildWorkerContextForThread",
  )(function* (threadId) {
    const assignment = yield* getAssignmentRow(threadId, null);
    if (assignment === null) return null;
    const bot = yield* get(BotId.make(assignment.bot_id));
    if (bot === null) return null;
    const originRoom = assignment.origin_room_id
      ? yield* getRoom(BotRoomId.make(assignment.origin_room_id))
      : null;
    return buildWorkerThreadBotContext({
      botId: bot.id,
      botName: bot.name,
      botHandle: bot.handle,
      originRoom: originRoom
        ? { id: originRoom.id, slug: originRoom.slug, name: originRoom.name }
        : null,
      lifetimeMinutes: assignment.lifetime_minutes,
      expiresAt: assignment.expires_at,
    });
  });

  const emitOwnedThreadLifecycleEvent = Effect.fn("BotService.emitOwnedThreadLifecycleEvent")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly environmentId?: EnvironmentId | null;
      readonly botId: BotId;
      readonly threadTitle: string;
      readonly eventType: string;
      readonly urgency: EventUrgency;
      readonly title: string;
      readonly body: string;
      readonly dedupeKey?: string;
    }) {
      const assignment = yield* getAssignmentRow(input.threadId, input.environmentId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (assignment === null || assignment.bot_id !== input.botId) return;
      yield* seedBotOwnedThreadListenerOnce(input.botId);
      yield* eventBus
        .emit(
          {
            sourceId: null,
            eventType: input.eventType,
            scope: { kind: "bot", botId: input.botId },
            urgency: input.urgency,
            title: input.title,
            payload: {
              body: input.body,
              ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
            },
          },
          {
            authority: { kind: "system" },
            systemCreatedByThreadId: input.threadId,
            createdByEnvironmentId: assignment.environment_id
              ? EnvironmentId.make(assignment.environment_id)
              : null,
          },
        )
        .pipe(Effect.ignore);
    },
  );

  return {
    scheduleThreadLifetimeEvent,
    assignThread,
    extendThreadLifetime,
    listOwnedThreads,
    declineOwnedThreadRequest,
    notifyBotFromThread,
    buildWorkerContextForThread,
    emitOwnedThreadLifecycleEvent,
  };
}
