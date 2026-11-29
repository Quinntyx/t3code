import {
  BOT_MESSAGE_MAX_CHARS,
  BotId,
  BotMemory,
  BotMemoryPatch,
  BotMessageActionRef,
  BotMessageId,
  BotNotificationUrgency,
  BotRoomId,
  BotThreadLifetime,
  BotThreadLifetimeMinutes,
  EventFilterPredicate,
  EventListener,
  EventListenerId,
  EventScope,
  EventSourceId,
  IsoDateTime,
  ModelSelection,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  ProjectId,
  RuntimeMode,
  StreamEvent,
  StreamEventId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotService from "../../../bots/BotService.ts";
import * as EventBusService from "../../../bots/EventBusService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SendBotMessageTool = Tool.make("send_bot_message", {
  description:
    "Send a user-visible message in this bot's DM or a Room. Plain prose output is private monologue and hidden by default. Pass `roomId` to speak in a Room, `null` to DM the user, or omit to reply in the active Room or DM. Attach `actionRef` to render a thread's native secret, email, approval, or question card inline without exposing secrets.",
  parameters: Schema.Struct({
    message: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MESSAGE_MAX_CHARS)),
    roomId: Schema.optional(Schema.NullOr(BotRoomId)),
    threadId: Schema.optional(ThreadId),
    actionRef: Schema.optional(BotMessageActionRef),
  }),
  success: Schema.Struct({
    messageId: BotMessageId,
    botId: BotId,
    roomId: Schema.NullOr(BotRoomId),
    sent: Schema.Literal(true),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send bot message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const BotMemoryTool = Tool.make("bot_memory", {
  description:
    "Read or patch this bot's 4-layer persistent memory: coreMemory, openItches (dated codebase annoyances/out-of-scope desires), recentJournal, and threadIndex (newest-first summary index of active & settled threads).",
  parameters: Schema.Struct({
    action: Schema.Literals(["read", "patch"]),
    patch: Schema.optional(BotMemoryPatch),
  }),
  success: Schema.Struct({
    botId: BotId,
    memory: BotMemory,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Read or update bot memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const BotSpawnThreadTool = Tool.make("bot_spawn_thread", {
  description:
    "Spawn an isolated Kiln worker thread owned by this bot. The worker receives only your prompt plus an owning-bot/origin/lifetime context block (never your full memory). In a project-bound Room, projectId defaults to that Room's project. Defaults `releaseContext: true` to schedule deferred brainstorm context release after the grace window.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
    projectId: Schema.optional(ProjectId),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    lifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
    releaseContext: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.String,
    releasedContext: Schema.Boolean,
    lifetime: Schema.NullOr(BotThreadLifetime),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Spawn isolated worker thread for bot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const BotExtendThreadLifetimeTool = Tool.make("bot_extend_thread_lifetime", {
  description:
    "Extend the real-world lifetime budget of an owned worker thread (cancels its previous deadline event and schedules a new visible thread.lifetime_expired event).",
  parameters: Schema.Struct({
    threadId: ThreadId,
    additionalMinutes: BotThreadLifetimeMinutes,
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    lifetime: BotThreadLifetime,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Extend bot thread lifetime")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const BotDeclineRequestTool = Tool.make("bot_decline_request", {
  description:
    "Decline an unnecessary secret_request, discard an email_request draft, or decline a permission approval on a thread owned by this bot. Bots can NEVER approve permissions, read secret values, or send emails.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    kind: Schema.Literals(["secret_request", "email_request", "approval"]),
    itemId: TrimmedNonEmptyString,
    reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(400))),
  }),
  success: Schema.Struct({
    declined: Schema.Literal(true),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Decline blocking request on owned thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const BotListThreadsTool = Tool.make("bot_list_threads", {
  description:
    "Search and list threads owned by this bot, including past SETTLED and archived threads with stored summaries. Follow up with `t3_thread_read` for full history.",
  parameters: Schema.Struct({
    status: Schema.optional(Schema.Literals(["all", "active", "settled"])),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    limit: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
    ),
  }),
  success: Schema.Struct({
    botId: BotId,
    threads: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: Schema.String,
        projectName: Schema.NullOr(Schema.String),
        originRoomName: Schema.NullOr(Schema.String),
        status: Schema.String,
        settled: Schema.Boolean,
        settledAt: Schema.NullOr(Schema.String),
        lifetimeMinutes: Schema.NullOr(Schema.Int),
        expiresAt: Schema.NullOr(Schema.String),
        expiredAt: Schema.NullOr(Schema.String),
        episodeSummary: Schema.NullOr(Schema.String),
        updatedAt: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List active and past settled threads for bot")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const BotResetContextTool = Tool.make("bot_reset_context", {
  description:
    "Explicitly schedule a fresh provider context for this bot's current DM or Room session on the next turn.",
  parameters: Schema.Struct({
    roomId: Schema.optional(Schema.NullOr(BotRoomId)),
  }),
  success: Schema.Struct({
    botId: BotId,
    roomId: Schema.NullOr(BotRoomId),
    resetScheduled: Schema.Literal(true),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Reset bot session context")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInBotSessions);

const NotifyBotTool = Tool.make("notify_bot", {
  description:
    "Send a status update or blocker from this worker thread back to its owning bot's inbox (origin Room or DM). Use `silent` for routine notes, `when_idle` for review/decisions, and `interrupt` only for urgent blockers.",
  parameters: Schema.Struct({
    urgency: BotNotificationUrgency,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    message: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  }),
  success: Schema.Struct({
    delivered: Schema.Boolean,
    botId: Schema.NullOr(BotId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Notify owning bot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventEmitTool = Tool.make("event_emit", {
  description:
    "Emit an immutable event into the scoped Event Stream. Pass a future ISO `deliverAt` timestamp to schedule a one-shot timer event (fires once, never self-spawns). Threads emit only into their own thread-local scope; bots emit into their own bot scope or member channels.",
  parameters: Schema.Struct({
    eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    scopeKind: Schema.optional(Schema.Literals(["self", "channel"])),
    roomId: Schema.optional(BotRoomId),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    deliverAt: Schema.optional(IsoDateTime),
  }),
  success: Schema.Struct({
    event: StreamEvent,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    EventBusService.EventBusService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Emit event or one-shot timer")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventListenTool = Tool.make("event_listen", {
  description:
    "Register a filter-based listener for this thread or bot. Threads can only listen to their own thread-local scope or global events (structurally isolated from other threads). Defaults `once: true` for threads.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    scopeKind: Schema.Literals(["self", "global", "channel"]),
    roomId: Schema.optional(BotRoomId),
    sourceId: Schema.optional(EventSourceId),
    eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    filters: Schema.optional(Schema.Array(EventFilterPredicate)),
    once: Schema.optional(Schema.Boolean),
    urgency: Schema.optional(BotNotificationUrgency),
    promptTemplate: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  success: Schema.Struct({
    listener: EventListener,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    EventBusService.EventBusService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Listen for scoped events")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventListUpcomingTool = Tool.make("event_list_upcoming", {
  description:
    "List upcoming pending events (including this thread's visible `thread.lifetime_expired` deadline event and one-shot timers) and active event listeners owned by the caller.",
  success: Schema.Struct({
    scope: EventScope,
    upcomingEvents: Schema.Array(StreamEvent),
    listeners: Schema.Array(EventListener),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    EventBusService.EventBusService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List upcoming events and listeners")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventCancelListenerTool = Tool.make("event_cancel_listener", {
  description: "Delete an event listener or cancel a pending one-shot event owned by the caller.",
  parameters: Schema.Struct({
    listenerId: Schema.optional(EventListenerId),
    eventId: Schema.optional(StreamEventId),
  }),
  success: Schema.Struct({
    cancelled: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    EventBusService.EventBusService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Cancel listener or pending event")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BotToolkit = Toolkit.make(
  SendBotMessageTool,
  BotMemoryTool,
  BotSpawnThreadTool,
  BotExtendThreadLifetimeTool,
  BotDeclineRequestTool,
  BotListThreadsTool,
  BotResetContextTool,
  NotifyBotTool,
  EventEmitTool,
  EventListenTool,
  EventListUpcomingTool,
  EventCancelListenerTool,
);
