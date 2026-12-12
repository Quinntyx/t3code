import {
  type BotRoomId,
  type EventListenerAwaitMode,
  CommandId,
  DEFAULT_INTERRUPT_MIN_URGENCY,
  DEFAULT_WHEN_IDLE_MIN_URGENCY,
  EventListenerId,
  type EventListenerAction,
  type EventScope,
  MessageId,
  OrchestratorMcpFailure,
  type RuntimeMode,
  isProtectedSystemListenerId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as BotService from "../../../bots/BotService.ts";
import { buildWorkerThreadBotContext } from "../../../bots/BotPrompts.ts";
import * as EventBusService from "../../../bots/EventBusService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import {
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
} from "../../delegatedTaskModes.ts";
import { assertNotLinked, fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, loadCaller } from "../../threadAccess.ts";
import { OrchestratorToolkit } from "../orchestrator/tools.ts";
import { ProjectToolkit } from "../project/tools.ts";
import { BotToolkit } from "./tools.ts";

const mcpError = (code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code, message });

const effectiveCallerRuntimeMode = (
  botSession: { readonly bot: { readonly runtimeMode: RuntimeMode } } | null,
  caller: Caller,
): RuntimeMode => {
  if (botSession === null) {
    return caller.limits.runtimeMode;
  }
  return runtimeModeRank(botSession.bot.runtimeMode) <= runtimeModeRank(caller.limits.runtimeMode)
    ? botSession.bot.runtimeMode
    : caller.limits.runtimeMode;
};

const eventContext = Effect.fn("BotToolkit.eventContext")(function* (operation: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const {
    thread: { threadId },
  } = yield* McpInvocationContext.requireThreadScope(scope, operation);
  const bots = yield* BotService.BotService;
  const eventBus = yield* EventBusService.EventBusService;
  const botSession = yield* bots
    .getSessionByProviderThreadId(threadId)
    .pipe(Effect.orElseSucceed(() => null));
  return { scope, threadId, bots, eventBus, botSession };
});

const eventCaller = Effect.fn("BotToolkit.eventCaller")(function* (operation: string) {
  const context = yield* eventContext(operation);
  const { threadId, bots, eventBus, botSession } = context;
  const caller = yield* loadCaller();
  const callerRuntimeMode = effectiveCallerRuntimeMode(botSession, caller);
  const callerInteractionMode = caller.limits.interactionMode;
  const owner = botSession
    ? ({ kind: "bot", botId: botSession.bot.id } as const)
    : ({ kind: "thread", threadId } as const);
  const fenced = fencingLinkOrigin(caller) !== undefined;
  const authority: EventBusService.EventCallerAuthority = {
    kind: "agent",
    owner,
    runtimeMode: callerRuntimeMode,
    interactionMode: callerInteractionMode,
    forbidGlobalScope: fenced,
    forbidThreadSpawning: fenced,
  };

  const resolveScope = Effect.fn("BotToolkit.resolveScope")(function* (input: {
    readonly scopeKind?: "global" | "self" | "channel" | undefined;
    readonly roomId?: BotRoomId | undefined;
  }) {
    const channel = input.scopeKind === "channel";
    if (!botSession) {
      if (channel)
        return yield* mcpError(
          "invalid_request",
          "Threads may only use their own thread scope ('self') or 'global'.",
        );
    } else {
      const roomId = input.roomId ?? botSession.roomId;
      if (channel && roomId === null)
        return yield* mcpError("invalid_request", "roomId is required for channel-scoped events.");
      if (
        roomId !== null &&
        (operation === "event_listen" || (channel && operation !== "event_emit"))
      ) {
        const room = yield* bots
          .getRoom(roomId)
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        if (room === null || room.archived) {
          return yield* mcpError("invalid_request", "Target channel not found.");
        }
        if (
          room.leadBotId !== botSession.bot.id &&
          !room.memberBotIds.includes(botSession.bot.id)
        ) {
          return yield* mcpError(
            "invalid_request",
            "This bot is not a member of the target channel.",
          );
        }
      }
      if (channel && roomId !== null) return { kind: "channel", roomId } as const;
    }
    return input.scopeKind === "global" ? ({ kind: "global" } as const) : owner;
  });
  const awaitListener = Effect.fn("BotToolkit.awaitListener")(function* (
    listenerId: EventListenerId,
    awaitMode: EventListenerAwaitMode,
  ) {
    if (awaitMode === "none") return;
    const result = yield* eventBus
      .awaitListeners({ threadId, listenerIds: [listenerId], awaitMode })
      .pipe(Effect.result);
    if (result._tag === "Success" && !result.success.unmatched.includes(listenerId)) return;
    yield* eventBus.deleteListener({ listenerId }, { authority }).pipe(Effect.ignore);
    return yield* result._tag === "Failure"
      ? mcpError("orchestration_error", result.failure.message)
      : mcpError(
          "invalid_request",
          "Cannot await an event listener whose target event source is disabled or invalid.",
        );
  });
  return {
    ...context,
    caller,
    callerRuntimeMode,
    callerInteractionMode,
    owner,
    authority,
    resolveScope,
    awaitListener,
  };
});

const eventDeliveryTime = Effect.fn("BotToolkit.eventDeliveryTime")(function* ({
  deliverAt,
  delaySeconds,
}: {
  readonly deliverAt?: string | undefined;
  readonly delaySeconds?: number | undefined;
}) {
  if (deliverAt !== undefined || delaySeconds === undefined) return deliverAt;
  return DateTime.formatIso(
    DateTime.addDuration(yield* DateTime.now, Duration.seconds(delaySeconds)),
  );
});

const resolveCallerBotSession = Effect.fn("BotToolkit.resolveCallerBotSession")(function* (
  operation: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, operation);
  const bots = yield* BotService.BotService;
  const session = yield* bots
    .getSessionByProviderThreadId(threadScope.thread.threadId)
    .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
  if (session === null) {
    return yield* mcpError(
      "invalid_request",
      `${operation} can only be called from a persistent Bot session.`,
    );
  }
  return { scope: threadScope, session, bots };
});

const handlers = {
  send_bot_message: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, session, bots } = yield* resolveCallerBotSession("send_bot_message");
      const targetRoomId = input.roomId !== undefined ? input.roomId : session.roomId;
      const recorded = yield* bots
        .recordBotMessage({
          botId: session.bot.id,
          roomId: targetRoomId,
          botThreadId: scope.thread.threadId,
          text: input.message,
          threadId: input.threadId ?? null,
          actionRef: input.actionRef ?? null,
        })
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
      return {
        messageId: recorded.id,
        botId: session.bot.id,
        roomId: recorded.roomId,
        sent: true as const,
      };
    }),
  ),

  bot_memory: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { session, bots } = yield* resolveCallerBotSession("bot_memory");
      if (input.action === "read") {
        return { botId: session.bot.id, memory: session.bot.memory };
      }
      const updated = yield* bots
        .updateMemory({ botId: session.bot.id, patch: input.patch ?? {} })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      return { botId: session.bot.id, memory: updated.bot.memory };
    }),
  ),

  bot_spawn_thread: McpToolAccess.startsThreads(
    (input) => ({ runtimeMode: input.runtimeMode }),
    (input, modes) =>
      Effect.gen(function* () {
        const { scope, session, bots } = yield* resolveCallerBotSession("bot_spawn_thread");
        const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const random = yield* SecureRandom.SecureRandom;

        const uuid = yield* random.uuidV4();
        const lifetimeMinutes =
          input.lifetimeMinutes !== undefined
            ? input.lifetimeMinutes
            : session.bot.defaultThreadLifetimeMinutes;
        const releaseContext = input.releaseContext !== false;
        const remoteEnvironmentId = PeerForwarding.remoteTarget(scope, input.environmentId);

        if (remoteEnvironmentId !== undefined) {
          const peerForwardingOption = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
          if (peerForwardingOption._tag === "None") {
            return yield* mcpError(
              "capability_denied",
              "Linked environments are not configured on this server.",
            );
          }
          const plannedExpiresAt =
            lifetimeMinutes !== null
              ? DateTime.formatIso(
                  DateTime.addDuration(yield* DateTime.now, Duration.minutes(lifetimeMinutes)),
                )
              : null;
          const workerHeader = buildWorkerThreadBotContext({
            botId: session.bot.id,
            botName: session.bot.name,
            botHandle: session.bot.handle,
            originRoom: session.room
              ? { id: session.room.id, slug: session.room.slug, name: session.room.name }
              : null,
            lifetimeMinutes,
            expiresAt: plannedExpiresAt,
            isRemote: true,
          });
          const remotePrompt = `${workerHeader}\n\n${input.prompt}`;
          // Launch with the first prompt in one forwarded call; clientRequestId deduplicates
          // retries inside PeerForwarding.
          const remoteLaunched = yield* peerForwardingOption.value.call(
            scope,
            ProjectToolkit.tools.t3_thread_launch,
            remoteEnvironmentId,
            {
              title: input.title,
              ...(input.projectId !== undefined
                ? { projectId: input.projectId }
                : { scratch: true }),
              ...(input.modelSelection !== undefined
                ? { modelSelection: input.modelSelection }
                : {}),
              runtimeMode: modes.runtimeMode,
              interactionMode: modes.interactionMode,
              ...(input.workspaceStrategy !== undefined
                ? { workspaceStrategy: input.workspaceStrategy }
                : {}),
              message: remotePrompt,
              clientRequestId: `bot-spawn:${uuid}`,
            },
          );
          const assigned = yield* bots
            .assignThread({
              threadId: remoteLaunched.threadId,
              botId: session.bot.id,
              environmentId: remoteEnvironmentId,
              originRoomId: session.roomId,
              lifetimeMinutes,
              expiresAt: plannedExpiresAt,
            })
            .pipe(
              Effect.tapError(() =>
                peerForwardingOption.value
                  .call(scope, OrchestratorToolkit.tools.t3_thread_interrupt, remoteEnvironmentId, {
                    threadId: remoteLaunched.threadId,
                    reason: "Stopped because bot assignment failed on the home environment.",
                  })
                  .pipe(Effect.ignore),
              ),
              Effect.mapError((error) => mcpError("orchestration_error", error.message)),
            );
          yield* bots
            .recordThreadDispatch({
              botId: session.bot.id,
              roomId: session.roomId,
              botThreadId: scope.thread.threadId,
              threadId: remoteLaunched.threadId,
              environmentId: remoteEnvironmentId,
              title: input.title,
              releaseContext,
              lifetimeMinutes,
            })
            .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
          return {
            threadId: remoteLaunched.threadId,
            environmentId: remoteEnvironmentId,
            link:
              remoteLaunched.link ??
              McpInvocationContext.threadLinkFor(scope, remoteLaunched.threadId, input.title),
            releasedContext: releaseContext,
            lifetime: assigned.lifetime ?? null,
          };
        }

        // Default to the active project-bound Room's project when omitted.
        const projectId =
          input.projectId ??
          session.room?.projectId ??
          (yield* managedFolders.ensureScratchProject.pipe(
            Effect.map((scratch) => scratch.projectId),
            Effect.mapError((error) => mcpError("orchestration_error", error.message)),
          ));

        // Launch without initialMessage first so assignThread commits ownership + lifetime deadline
        // BEFORE turn 1 starts (ProviderSessionManager injects <bot_worker_context> cleanly via appContext).
        const launched = yield* threadLaunch
          .launch({
            commandId: CommandId.make(`bot-spawn:${uuid}`),
            projectId,
            title: input.title,
            modelSelection: input.modelSelection ?? session.bot.modelSelection,
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            ...(modes.linkOrigin !== undefined ? { linkOrigin: modes.linkOrigin } : {}),
            workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));

        const assigned = yield* bots
          .assignThread({
            threadId: launched.threadId,
            botId: session.bot.id,
            originRoomId: session.roomId,
            lifetimeMinutes,
          })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));

        yield* threadManagement
          .sendToThread({
            projectId,
            commandId: CommandId.make(`bot-spawn-send:${uuid}`),
            threadId: launched.threadId,
            messageId: MessageId.make(`bot-spawn-msg:${uuid}`),
            senderThreadId: scope.thread.threadId,
            text: input.prompt,
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));

        yield* bots
          .recordThreadDispatch({
            botId: session.bot.id,
            roomId: session.roomId,
            botThreadId: scope.thread.threadId,
            threadId: launched.threadId,
            title: input.title,
            releaseContext,
            lifetimeMinutes,
          })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));

        return {
          threadId: launched.threadId,
          environmentId: null,
          link: McpInvocationContext.threadLinkFor(scope, launched.threadId, input.title),
          releasedContext: releaseContext,
          lifetime: assigned.lifetime ?? null,
        };
      }),
    "stamped",
  ),

  bot_extend_thread_lifetime: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { session, bots } = yield* resolveCallerBotSession("bot_extend_thread_lifetime");
      const owner = yield* bots
        .getBotForThread(input.threadId, input.environmentId)
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      if (owner === null || owner.id !== session.bot.id) {
        return yield* mcpError("invalid_request", "This bot does not own the target thread.");
      }
      return yield* bots
        .extendThreadLifetime(input)
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
    }),
  ),

  bot_decline_request: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { session, bots } = yield* resolveCallerBotSession("bot_decline_request");
      return yield* bots
        .declineOwnedThreadRequest({
          botId: session.bot.id,
          threadId: input.threadId,
          kind: input.kind,
          itemId: input.itemId,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
    }),
  ),

  bot_list_threads: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { session, bots } = yield* resolveCallerBotSession("bot_list_threads");
      const threads = yield* bots
        .listOwnedThreads(session.bot.id, {
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      return { botId: session.bot.id, threads };
    }),
  ),

  bot_reset_context: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { session, bots } = yield* resolveCallerBotSession("bot_reset_context");
      const targetRoomId = input.roomId !== undefined ? input.roomId : session.roomId;
      return yield* bots
        .resetContext({ botId: session.bot.id, roomId: targetRoomId })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
    }),
  ),

  notify_bot: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "notify_bot");
      const bots = yield* BotService.BotService;
      return yield* bots
        .notifyBotFromThread({
          threadId: threadScope.thread.threadId,
          urgency: input.urgency,
          message: input.message,
          ...(input.title === undefined ? {} : { title: input.title }),
        })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
    }),
  ),

  event_emit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { eventBus, authority, resolveScope } = yield* eventCaller("event_emit");
      if (input.eventType === "thread.lifetime_expired") {
        return yield* mcpError(
          "invalid_request",
          "thread.lifetime_expired is reserved for system lifetime deadlines.",
        );
      }
      const eventScope = yield* resolveScope(input);
      const emitted = yield* eventBus
        .emit(
          {
            eventType: input.eventType,
            scope: eventScope,
            title: input.title,
            ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
            ...(input.payload === undefined ? {} : { payload: input.payload }),
          },
          { authority },
        )
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
      return { event: emitted.event };
    }),
  ),

  event_schedule: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const {
        eventBus,
        authority,
        resolveScope,
        caller,
        callerRuntimeMode,
        callerInteractionMode,
        botSession,
        threadId,
      } = yield* eventCaller("event_schedule");
      if (input.eventType === "thread.lifetime_expired") {
        return yield* mcpError(
          "invalid_request",
          "thread.lifetime_expired is reserved for system lifetime deadlines.",
        );
      }
      const deliverAt = yield* eventDeliveryTime(input);
      if (deliverAt === undefined) {
        return yield* mcpError(
          "invalid_request",
          "Pass `deliverAt` (ISO timestamp) or `delaySeconds` to schedule a future event.",
        );
      }
      const targetScope =
        input.scopeKind === undefined && input.copyFromEventId !== undefined
          ? undefined
          : yield* resolveScope(input);
      let normalizedOneShotAction: EventListenerAction | null | undefined = input.oneShotAction;
      if (
        normalizedOneShotAction !== undefined &&
        normalizedOneShotAction !== null &&
        (normalizedOneShotAction.kind === "spawn_thread" ||
          normalizedOneShotAction.kind === "bot_spawn_thread")
      ) {
        yield* assertNotLinked(caller, "schedule events that spawn threads");
        if (normalizedOneShotAction.kind === "spawn_thread") {
          const resolvedRuntimeMode = yield* resolveRuntimeMode(
            callerRuntimeMode,
            normalizedOneShotAction.runtimeMode,
          );
          const resolvedInteractionMode = yield* resolveInteractionMode(
            callerInteractionMode,
            normalizedOneShotAction.interactionMode,
          );
          normalizedOneShotAction = {
            ...normalizedOneShotAction,
            runtimeMode: resolvedRuntimeMode,
            interactionMode: resolvedInteractionMode,
          };
        } else {
          yield* resolveRuntimeMode(callerRuntimeMode, normalizedOneShotAction.runtimeMode);
          yield* resolveInteractionMode(callerInteractionMode, "default");
        }
      }
      const emitted = yield* eventBus
        .emit(
          {
            ...(input.copyFromEventId === undefined
              ? {}
              : { copyFromEventId: input.copyFromEventId }),
            ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
            ...(targetScope === undefined ? {} : { scope: targetScope }),
            ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.payload === undefined ? {} : { payload: input.payload }),
            deliverAt,
            ...(normalizedOneShotAction === undefined
              ? {}
              : { oneShotAction: normalizedOneShotAction }),
          },
          {
            authority,
            requireFutureDeliverAt: true,
          },
        )
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));

      if (
        botSession === null &&
        emitted.listener !== undefined &&
        emitted.listener.owner.kind === "thread" &&
        emitted.listener.action.kind === "thread_wake" &&
        input.await !== false
      ) {
        const awaited = yield* eventBus
          .awaitListeners({
            threadId,
            listenerIds: [emitted.listener.id],
            awaited: true,
          })
          .pipe(Effect.result);
        if (awaited._tag === "Failure") {
          yield* eventBus
            .cancelEvent({ eventId: emitted.event.id }, { authority: { kind: "system" } })
            .pipe(Effect.ignore);
          return yield* mcpError("orchestration_error", awaited.failure.message);
        }
      }
      return emitted;
    }),
  ),

  event_edit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { eventBus, owner, authority } = yield* eventCaller("event_edit");
      const deliverAt = yield* eventDeliveryTime(input);
      return yield* eventBus
        .editEvent(
          {
            eventId: input.eventId,
            ...(deliverAt === undefined ? {} : { deliverAt }),
            ...(input.pullForward === undefined ? {} : { pullForward: input.pullForward }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
            ...(input.payload === undefined ? {} : { payload: input.payload }),
            ...(input.cancel === undefined ? {} : { cancel: input.cancel }),
          },
          owner,
          authority,
        )
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
    }),
  ),

  event_listen: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const {
        scope,
        caller,
        callerRuntimeMode,
        callerInteractionMode,
        eventBus,
        authority,
        owner,
        threadId,
        botSession,
        resolveScope,
        awaitListener,
      } = yield* eventCaller("event_listen");
      const remoteSourceEnvironmentId =
        PeerForwarding.remoteTarget(scope, input.sourceEnvironmentId) ?? null;
      if (remoteSourceEnvironmentId !== null) {
        yield* assertNotLinked(caller, "subscribe to another peer's event stream");
        if (input.scopeKind !== "global") {
          return yield* mcpError(
            "invalid_request",
            "Cross-environment subscriptions via event_listen require scopeKind: 'global'.",
          );
        }
      }

      let resolvedSpawnAction:
        | Extract<EventListenerAction, { readonly kind: "spawn_thread" }>
        | undefined = undefined;
      if (input.spawnThread !== undefined) {
        yield* assertNotLinked(caller, "register event listeners that spawn threads");
        const resolvedRuntimeMode = yield* resolveRuntimeMode(
          callerRuntimeMode,
          input.spawnThread.runtimeMode,
        );
        const resolvedInteractionMode = yield* resolveInteractionMode(
          callerInteractionMode,
          input.spawnThread.interactionMode,
        );
        resolvedSpawnAction = {
          kind: "spawn_thread",
          ...input.spawnThread,
          runtimeMode: resolvedRuntimeMode,
          interactionMode: resolvedInteractionMode,
        };
      }

      const listenerScope = yield* resolveScope(input);
      const action: EventListenerAction =
        resolvedSpawnAction ??
        (botSession
          ? {
              kind: "bot_inbox",
              botId: botSession.bot.id,
              whenIdleMinUrgency: input.whenIdleMinUrgency ?? DEFAULT_WHEN_IDLE_MIN_URGENCY,
              interruptMinUrgency: input.interruptMinUrgency ?? DEFAULT_INTERRUPT_MIN_URGENCY,
              roomId: input.roomId ?? botSession.roomId,
              ...(input.promptTemplate === undefined ? {} : { promptPrefix: input.promptTemplate }),
            }
          : {
              kind: "thread_wake",
              threadId,
              ...(input.promptTemplate === undefined
                ? {}
                : { promptTemplate: input.promptTemplate }),
            });
      const resolvedAwaitMode =
        action.kind !== "thread_wake"
          ? "none"
          : (input.awaitMode ?? (input.await === false ? "none" : "working"));
      const created = yield* eventBus
        .upsertListener(
          {
            name: input.name,
            enabled: true,
            once: input.once ?? botSession === null,
            ...(botSession === null
              ? {
                  awaitMode: resolvedAwaitMode,
                  ...(input.blocking === undefined ? {} : { blocking: input.blocking }),
                }
              : {}),
            ...(input.pauseBehavior === undefined ? {} : { pauseBehavior: input.pauseBehavior }),
            ...(input.debounceMs === undefined ? {} : { debounceMs: input.debounceMs }),
            ...(input.maxWaitMs === undefined ? {} : { maxWaitMs: input.maxWaitMs }),
            owner,
            scope: listenerScope,
            sourceEnvironmentId: remoteSourceEnvironmentId,
            sourceId: input.sourceId ?? null,
            eventTypePattern: input.eventTypePattern,
            ...(input.minUrgency === undefined ? {} : { minUrgency: input.minUrgency }),
            filters: input.filters ?? [],
            action,
            runtimeModeCeiling: callerRuntimeMode,
            interactionModeCeiling: callerInteractionMode,
          },
          { authority },
        )
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
      yield* awaitListener(created.listener.id, resolvedAwaitMode);
      return created;
    }),
  ),

  event_list_upcoming: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId, eventBus, botSession } = yield* eventContext("event_list_upcoming");
      if (botSession !== null) {
        const botScope: EventScope = { kind: "bot", botId: botSession.bot.id };
        const snap = yield* eventBus
          .snapshot({ botId: botSession.bot.id })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        return {
          scope: botScope,
          upcomingEvents: snap.upcomingEvents,
          listeners: snap.listeners,
          sources: snap.sources,
        };
      }

      const threadLocalScope: EventScope = {
        kind: "thread",
        threadId,
      };
      const [localUpcoming, createdGlobalUpcoming, listeners, threadSources] = yield* Effect.all([
        eventBus.listUpcomingForScope(threadLocalScope, 50),
        eventBus.listUpcomingCreatedByThread(threadId, 50),
        eventBus.listListenersForOwner({ kind: "thread", threadId: threadId }),
        eventBus.listSourcesForScope({ kind: "thread", threadId: threadId }),
      ]).pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      const seenEventIds = new Set<string>();
      const upcomingEvents = [...localUpcoming, ...createdGlobalUpcoming]
        .filter((event) => {
          if (seenEventIds.has(event.id)) return false;
          seenEventIds.add(event.id);
          return true;
        })
        .toSorted((a, b) => a.deliverAt.localeCompare(b.deliverAt))
        .slice(0, 50);
      return { scope: threadLocalScope, upcomingEvents, listeners, sources: threadSources };
    }),
  ),

  event_cancel_listener: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { owner, authority, eventBus } = yield* eventCaller("event_cancel_listener");
      let cancelled = false;
      if (input.listenerId !== undefined) {
        if (isProtectedSystemListenerId(input.listenerId)) {
          return yield* mcpError(
            "invalid_request",
            "System-managed lifetime, PR watch, and thread watch listeners cannot be cancelled directly via event_cancel_listener.",
          );
        }
        const ownedListeners = yield* eventBus
          .listListenersForOwner(owner)
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        if (!ownedListeners.some((l) => l.id === input.listenerId)) {
          return yield* mcpError("invalid_request", "Caller does not own that event listener.");
        }
        yield* eventBus
          .deleteListener({ listenerId: input.listenerId }, { authority })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        cancelled = true;
      }
      if (input.eventId !== undefined) {
        const res = yield* eventBus
          .cancelCallerOwnedEvent({ eventId: input.eventId, owner, authority })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        if (!res.cancelled) {
          return yield* mcpError(
            "invalid_request",
            "Caller does not own that pending manual event (or it is source-backed, protected, or no longer pending).",
          );
        }
        cancelled = true;
      }
      return { cancelled };
    }),
  ),

  event_source_upsert: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const {
        authority,
        eventBus,
        threadId,
        caller,
        callerRuntimeMode,
        botSession,
        resolveScope,
        awaitListener,
      } = yield* eventCaller("event_source_upsert");
      const sourceScope = yield* resolveScope(input);
      const saved = yield* eventBus
        .upsertSource(
          {
            ...(input.id === undefined ? {} : { id: input.id }),
            name: input.name,
            ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
            ...(input.defaultUrgency === undefined ? {} : { defaultUrgency: input.defaultUrgency }),
            scope: sourceScope,
            config: input.config,
            ...(input.webhookSigningSecret === undefined
              ? {}
              : { webhookSigningSecret: input.webhookSigningSecret }),
          },
          {
            authority,
            createdByAgent: true,
          },
        )
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));

      let autoListener = undefined;
      if (input.autoListen === true && botSession === null && sourceScope.kind === "thread") {
        const pattern = saved.source.config.eventType ?? "*";
        const autoAwaitMode = input.awaitMode ?? (input.await === true ? "working" : "none");
        const created = yield* eventBus
          .upsertListener(
            {
              id: EventListenerId.make(`evtlis:auto:${saved.source.id}:${threadId}`),
              name: saved.source.name,
              enabled: true,
              once: false,
              awaitMode: autoAwaitMode,
              ...(input.blocking === undefined ? {} : { blocking: input.blocking }),
              ...(input.pauseBehavior === undefined ? {} : { pauseBehavior: input.pauseBehavior }),
              ...(input.debounceMs === undefined ? {} : { debounceMs: input.debounceMs }),
              ...(input.maxWaitMs === undefined ? {} : { maxWaitMs: input.maxWaitMs }),
              owner: { kind: "thread", threadId: threadId },
              scope: { kind: "thread", threadId: threadId },
              sourceId: saved.source.id,
              eventTypePattern: pattern,
              filters: [],
              action: {
                kind: "thread_wake",
                threadId,
                ...(input.promptTemplate === undefined
                  ? {}
                  : { promptTemplate: input.promptTemplate }),
              },
              runtimeModeCeiling: callerRuntimeMode,
              interactionModeCeiling: caller.limits.interactionMode,
            },
            { authority },
          )
          .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
        autoListener = created.listener;
        yield* awaitListener(created.listener.id, autoAwaitMode);
      }

      return {
        ...saved,
        ...(autoListener === undefined ? {} : { listener: autoListener }),
      };
    }),
  ),

  event_source_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, botSession, eventBus } = yield* eventContext("event_source_list");
      const caller = yield* loadCaller();
      const snap = yield* eventBus
        .snapshot(botSession ? { botId: botSession.bot.id } : { threadId })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      const isFenced = fencingLinkOrigin(caller) !== undefined;
      const filterKind = input.scopeKind ?? "all";
      const sources = snap.sources.filter((src) => {
        if (isFenced && src.scope.kind === "global") return false;
        if (filterKind === "all") return true;
        if (filterKind === "global") return src.scope.kind === "global";
        if (filterKind === "channel") return src.scope.kind === "channel";
        return botSession !== null ? src.scope.kind === "bot" : src.scope.kind === "thread";
      });
      return { sources };
    }),
  ),

  event_source_delete: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { authority, eventBus } = yield* eventCaller("event_source_delete");
      yield* eventBus
        .deleteSource({ sourceId: input.sourceId }, { authority })
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
      return { sourceId: input.sourceId, deleted: true as const };
    }),
  ),

  event_source_trigger: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { authority, eventBus } = yield* eventCaller("event_source_trigger");
      return yield* eventBus
        .triggerSourceNow({ sourceId: input.sourceId }, { authority })
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
    }),
  ),

  event_pull: McpToolAccess.readsOutsideThreads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!scope.capabilities.has("orchestration")) {
        return yield* mcpError(
          "capability_denied",
          "This MCP credential does not grant orchestration capabilities.",
        );
      }
      const eventBus = yield* EventBusService.EventBusService;
      let restriction:
        | {
            readonly minSeq?: number;
            readonly logId?: string | null;
            readonly systemLifecycleOnly?: boolean;
          }
        | undefined;
      if (scope.client?.linked === true) {
        const caller = yield* loadCaller();
        const fencing = fencingLinkOrigin(caller);
        if (fencing !== undefined) {
          // Fenced linked peers cannot read global/bot/channel scopes at all — only threads
          // started by that link or explicitly granted via a timed-out watch transition.
          if (input.scope?.kind !== "thread") {
            return yield* mcpError(
              "capability_denied",
              "Fenced linked peers cannot pull global events; specify an authorized thread scope.",
            );
          }
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const targetRecords = yield* threads
            .getThreadRecords(input.scope.threadId, [])
            .pipe(Effect.orElseSucceed(() => null));
          const targetThread = targetRecords?.thread ?? null;
          const startedByThisLink = targetThread?.linkOrigin?.sessionId === fencing.sessionId;
          if (startedByThisLink) {
            // Always pass a restriction so pullEventsForPeer computes watermarks strictly inside
            // this thread's authorized view instead of exposing environment-wide latestSeq.
            restriction =
              targetThread?.deletedAt !== null
                ? { minSeq: 0, systemLifecycleOnly: true }
                : { minSeq: 0 };
          } else {
            const grant =
              (yield* eventBus
                .getPeerThreadPullGrant(scope.client.sessionId, input.scope.threadId)
                .pipe(Effect.orElseSucceed(() => null))) ??
              (fencing.sessionId !== scope.client.sessionId
                ? yield* eventBus
                    .getPeerThreadPullGrant(fencing.sessionId, input.scope.threadId)
                    .pipe(Effect.orElseSucceed(() => null))
                : null);
            if (grant === null) {
              return yield* mcpError(
                "capability_denied",
                "Fenced linked peers may only pull thread-local events for threads started or waited on by that link.",
              );
            }
            restriction = {
              minSeq: grant.minSeq,
              logId: grant.logId,
              systemLifecycleOnly: true,
            };
          }
        }
      }
      return yield* eventBus
        .pullEventsForPeer(input, scope.environmentId, restriction)
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof BotToolkit.tools>;

export const layer = McpToolAccess.toLayer(BotToolkit, handlers);
