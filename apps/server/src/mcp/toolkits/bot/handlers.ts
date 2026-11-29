import { CommandId, type EventScope, MessageId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as BotService from "../../../bots/BotService.ts";
import * as EventBusService from "../../../bots/EventBusService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotToolkit } from "./tools.ts";

const mcpError = (code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code, message });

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

        // Default to the active project-bound Room's project when omitted.
        const projectId =
          input.projectId ??
          session.room?.projectId ??
          (yield* managedFolders.ensureScratchProject.pipe(
            Effect.map((scratch) => scratch.projectId),
            Effect.mapError((error) => mcpError("orchestration_error", error.message)),
          ));
        const uuid = yield* random.uuidV4();
        const lifetimeMinutes =
          input.lifetimeMinutes !== undefined
            ? input.lifetimeMinutes
            : session.bot.defaultThreadLifetimeMinutes;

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

        const releaseContext = input.releaseContext !== false;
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
        .getBotForThread(input.threadId)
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
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "event_emit");
      const bots = yield* BotService.BotService;
      const eventBus = yield* EventBusService.EventBusService;
      const botSession = yield* bots
        .getSessionByProviderThreadId(threadScope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));

      if (input.eventType === "thread.lifetime_expired") {
        return yield* mcpError(
          "invalid_request",
          "thread.lifetime_expired is reserved for system lifetime deadlines.",
        );
      }

      const kind = input.scopeKind ?? "self";
      let eventScope: EventScope;
      if (kind === "channel") {
        if (botSession === null) {
          return yield* mcpError(
            "invalid_request",
            "Only persistent bot sessions may emit channel-scoped events.",
          );
        }
        const roomId = input.roomId ?? botSession.roomId ?? null;
        if (roomId === null) {
          return yield* mcpError(
            "invalid_request",
            "roomId is required for channel-scoped events.",
          );
        }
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
        eventScope = { kind: "channel", roomId };
      } else if (botSession !== null) {
        eventScope = { kind: "bot", botId: botSession.bot.id };
      } else {
        eventScope = { kind: "thread", threadId: threadScope.thread.threadId };
      }

      return yield* eventBus
        .emit({
          eventType: input.eventType,
          scope: eventScope,
          title: input.title,
          ...(input.payload === undefined ? {} : { payload: input.payload }),
          ...(input.deliverAt === undefined ? {} : { deliverAt: input.deliverAt }),
        })
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
    }),
  ),

  event_listen: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "event_listen");
      const bots = yield* BotService.BotService;
      const eventBus = yield* EventBusService.EventBusService;
      const botSession = yield* bots
        .getSessionByProviderThreadId(threadScope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));

      if (botSession !== null) {
        const assertBotMemberOfRoom = Effect.fn("botMcp.assertBotMemberOfRoom")(function* (
          roomId: typeof botSession.roomId,
        ) {
          if (roomId === null) return;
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
        });

        let listenerScope: EventScope;
        let actionRoomId: typeof botSession.roomId = input.roomId ?? botSession.roomId;
        if (input.scopeKind === "global") {
          listenerScope = { kind: "global" };
        } else if (input.scopeKind === "channel") {
          const roomId = input.roomId ?? botSession.roomId ?? null;
          if (roomId === null) {
            return yield* mcpError(
              "invalid_request",
              "roomId is required for channel-scoped listeners.",
            );
          }
          yield* assertBotMemberOfRoom(roomId);
          listenerScope = { kind: "channel", roomId };
          actionRoomId = roomId;
        } else {
          listenerScope = { kind: "bot", botId: botSession.bot.id };
        }
        yield* assertBotMemberOfRoom(actionRoomId);
        const result = yield* eventBus
          .upsertListener({
            name: input.name,
            enabled: true,
            once: input.once ?? false,
            owner: { kind: "bot", botId: botSession.bot.id },
            scope: listenerScope,
            sourceId: input.sourceId ?? null,
            eventTypePattern: input.eventTypePattern,
            filters: input.filters ?? [],
            action: {
              kind: "bot_inbox",
              botId: botSession.bot.id,
              urgency: input.urgency ?? "when_idle",
              roomId: actionRoomId,
              ...(input.promptTemplate === undefined ? {} : { promptPrefix: input.promptTemplate }),
            },
            runtimeModeCeiling: botSession.bot.runtimeMode,
          })
          .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
        return result;
      }

      // Regular / worker thread listener: structurally ONLY thread:<self> or global!
      const listenerScope: EventScope =
        input.scopeKind === "global"
          ? { kind: "global" }
          : input.scopeKind === "self"
            ? { kind: "thread", threadId: threadScope.thread.threadId }
            : yield* mcpError(
                "invalid_request",
                "Threads may only listen to their own thread-local scope ('self') or 'global' events.",
              );
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const callerThread = yield* threadManagement
        .getThreadRecords(threadScope.thread.threadId, [])
        .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      return yield* eventBus
        .upsertListener({
          name: input.name,
          enabled: true,
          once: input.once ?? true,
          owner: { kind: "thread", threadId: threadScope.thread.threadId },
          scope: listenerScope,
          sourceId: input.sourceId ?? null,
          eventTypePattern: input.eventTypePattern,
          filters: input.filters ?? [],
          action: {
            kind: "thread_wake",
            threadId: threadScope.thread.threadId,
            ...(input.promptTemplate === undefined ? {} : { promptTemplate: input.promptTemplate }),
          },
          runtimeModeCeiling: callerThread.thread.runtimeMode,
        })
        .pipe(Effect.mapError((error) => mcpError("invalid_request", error.message)));
    }),
  ),

  event_list_upcoming: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "event_list_upcoming",
      );
      const bots = yield* BotService.BotService;
      const eventBus = yield* EventBusService.EventBusService;
      const botSession = yield* bots
        .getSessionByProviderThreadId(threadScope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));

      if (botSession !== null) {
        const botScope: EventScope = { kind: "bot", botId: botSession.bot.id };
        const snap = yield* eventBus
          .snapshot({ botId: botSession.bot.id })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        return {
          scope: botScope,
          upcomingEvents: snap.upcomingEvents,
          listeners: snap.listeners,
        };
      }

      const threadLocalScope: EventScope = {
        kind: "thread",
        threadId: threadScope.thread.threadId,
      };
      const [upcomingEvents, listeners] = yield* Effect.all([
        eventBus.listUpcomingForScope(threadLocalScope, 50),
        eventBus.listListenersForOwner({ kind: "thread", threadId: threadScope.thread.threadId }),
      ]).pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
      return { scope: threadLocalScope, upcomingEvents, listeners };
    }),
  ),

  event_cancel_listener: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "event_cancel_listener",
      );
      const bots = yield* BotService.BotService;
      const eventBus = yield* EventBusService.EventBusService;
      const botSession = yield* bots
        .getSessionByProviderThreadId(threadScope.thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));

      let cancelled = false;
      if (input.listenerId !== undefined) {
        if (input.listenerId.startsWith("evtlis:lifetime:")) {
          return yield* mcpError(
            "invalid_request",
            "Thread lifetime deadline listeners cannot be cancelled directly; use bot_extend_thread_lifetime.",
          );
        }
        const owner =
          botSession !== null
            ? ({ kind: "bot", botId: botSession.bot.id } as const)
            : ({ kind: "thread", threadId: threadScope.thread.threadId } as const);
        const ownedListeners = yield* eventBus
          .listListenersForOwner(owner)
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        if (!ownedListeners.some((l) => l.id === input.listenerId)) {
          return yield* mcpError("invalid_request", "Caller does not own that event listener.");
        }
        yield* eventBus
          .deleteListener({ listenerId: input.listenerId })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        cancelled = true;
      }
      if (input.eventId !== undefined) {
        const upcoming =
          botSession !== null
            ? yield* eventBus.snapshot({ botId: botSession.bot.id }).pipe(
                Effect.map((snap) =>
                  snap.upcomingEvents.filter(
                    (e) => e.scope.kind === "bot" || e.scope.kind === "channel",
                  ),
                ),
                Effect.mapError((error) => mcpError("orchestration_error", error.message)),
              )
            : yield* eventBus
                .listUpcomingForScope(
                  { kind: "thread", threadId: threadScope.thread.threadId },
                  100,
                )
                .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        const targetEvent = upcoming.find((e) => e.id === input.eventId);
        if (!targetEvent) {
          return yield* mcpError(
            "invalid_request",
            "Caller does not own that pending event (or it is not pending).",
          );
        }
        if (targetEvent.eventType === "thread.lifetime_expired") {
          return yield* mcpError(
            "invalid_request",
            "Thread lifetime deadline events cannot be cancelled directly; use bot_extend_thread_lifetime.",
          );
        }
        const res = yield* eventBus
          .cancelEvent({ eventId: input.eventId })
          .pipe(Effect.mapError((error) => mcpError("orchestration_error", error.message)));
        cancelled = cancelled || res.cancelled;
      }
      return { cancelled };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof BotToolkit.tools>;

export const layer = McpToolAccess.toLayer(BotToolkit, handlers);
