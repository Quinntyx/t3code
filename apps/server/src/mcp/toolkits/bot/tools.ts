import {
  Automation,
  AutomationId,
  BOT_MESSAGE_MAX_CHARS,
  BotId,
  BotMemory,
  BotMemoryPatch,
  BotMessageActionRef,
  BotMessageId,
  BotRoomId,
  BotThreadLifetime,
  BotThreadLifetimeMinutes,
  EnvironmentId,
  EVENT_LISTENER_NAME_MAX_CHARS,
  EVENT_LISTENER_PROMPT_TEMPLATE_MAX_CHARS,
  EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS,
  EVENT_SOURCE_NAME_MAX_CHARS,
  EventFilterPredicate,
  EventListener,
  EventListenerAction,
  EventListenerAwaitMode,
  EventListenerId,
  EventListenerPauseBehavior,
  EventPeerPullInput,
  EventPeerPullResult,
  EventScope,
  EventSource,
  EventSourceConfig,
  EventSourceId,
  EventUrgency,
  IsoDateTime,
  MAX_LISTENER_DEBOUNCE_MS,
  MAX_LISTENER_MAX_WAIT_MS,
  ModelSelection,
  NonNegativeInt,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  PositiveInt,
  ProjectId,
  ProviderInteractionMode,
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
    "Read or update this bot's persistent Markdown memory document (organize freely with Markdown headings such as ## Notes, ## Recent Journal, and ## Thread Index).",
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
    "Spawn an isolated Kiln worker thread owned by this bot, locally or on a linked environment (`environmentId`). The worker receives only your prompt plus an owning-bot/origin/lifetime context block (never your full memory). In a project-bound Room, projectId defaults to that Room's project. Defaults `releaseContext: true` to schedule deferred brainstorm context release after the grace window.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
    environmentId: Schema.optional(EnvironmentId),
    projectId: Schema.optional(ProjectId),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    lifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
    releaseContext: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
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
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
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
        environmentId: Schema.NullOr(EnvironmentId),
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
    "Send a status update or blocker from this worker thread back to its owning bot's inbox (origin Room or DM). Pass integer `urgency` 1..5 (1=ambient, 2=low, 3=normal, 4=high, 5=critical); the bot's listener cutoffs decide whether to record silently, wake when idle, or interrupt.",
  parameters: Schema.Struct({
    urgency: EventUrgency,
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

const AutomationCreateTool = Tool.make("automation_create", {
  description:
    "Create an Automation container before creating event sources or listeners. Every `event_source_upsert` and `event_listen` call requires the returned automation id as `automationId`.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    enabled: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    automation: Automation,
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
  .annotate(Tool.Title, "Create automation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const AutomationListTool = Tool.make("automation_list", {
  description:
    "List automations owned by this thread or bot. Use an automation id as `automationId` when creating event sources or listeners.",
  success: Schema.Struct({
    automations: Schema.Array(Automation),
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
  .annotate(Tool.Title, "List automations")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventEmitTool = Tool.make("event_emit", {
  description:
    "Emit an immediate immutable event into the Event Stream (`urgency` 1..5, default 3). Ordinary threads emit to their own thread scope ('self') or 'global' (requires full-access runtime mode). Persistent bots emit to their own bot scope ('self'), a channel they belong to ('channel' with `roomId`), or 'global' (requires full-access runtime mode). To schedule a future one-shot event or reminder, use `event_schedule` instead.",
  parameters: Schema.Struct({
    eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    scopeKind: Schema.optional(Schema.Literals(["self", "channel", "global"])),
    roomId: Schema.optional(BotRoomId),
    urgency: Schema.optional(EventUrgency),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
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
  .annotate(Tool.Title, "Emit immediate event")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventScheduleTool = Tool.make("event_schedule", {
  description:
    "Schedule a future one-shot event on the Global Event Stream (fires once and naturally ages into the past). Pass `deliverAt` (ISO timestamp) or `delaySeconds`. Pass `copyFromEventId` to clone an existing event (including any paired one-shot action) with a new time and optional overrides. Optionally pass `oneShotAction` (such as waking this thread or spawning a standalone thread) so the event triggers an action directly.",
  parameters: Schema.Struct({
    copyFromEventId: Schema.optional(StreamEventId),
    scopeKind: Schema.optional(Schema.Literals(["self", "global", "channel"])),
    roomId: Schema.optional(BotRoomId),
    eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    urgency: Schema.optional(EventUrgency),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
    payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    deliverAt: Schema.optional(IsoDateTime),
    delaySeconds: Schema.optional(PositiveInt),
    oneShotAction: Schema.optional(EventListenerAction),
    await: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    event: StreamEvent,
    listener: Schema.optional(EventListener),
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
  .annotate(Tool.Title, "Schedule one-shot event")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventEditTool = Tool.make("event_edit", {
  description:
    "Edit, reschedule, pull forward (`pullForward: true` to deliver immediately), or cancel (`cancel: true`) a pending scheduled event owned by the caller.",
  parameters: Schema.Struct({
    eventId: StreamEventId,
    deliverAt: Schema.optional(IsoDateTime),
    delaySeconds: Schema.optional(PositiveInt),
    pullForward: Schema.optional(Schema.Boolean),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
    urgency: Schema.optional(EventUrgency),
    payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    cancel: Schema.optional(Schema.Boolean),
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
  .annotate(Tool.Title, "Edit or pull forward pending event")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventListenTool = Tool.make("event_listen", {
  description:
    "Register a filter-based event listener inside an automation (`automationId` required; create one with `automation_create`). For bot sessions, `whenIdleMinUrgency` (default 3, null disables) and `interruptMinUrgency` (default 5, null disables) control bot wake behavior. Threads may listen to `self` or `global` scopes (`once: true` by default), and may pass `spawnThread` to launch a standalone thread when matching events fire.",
  parameters: Schema.Struct({
    automationId: AutomationId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_LISTENER_NAME_MAX_CHARS)),
    scopeKind: Schema.Literals(["self", "global", "channel"]),
    roomId: Schema.optional(BotRoomId),
    sourceEnvironmentId: Schema.optional(EnvironmentId),
    sourceId: Schema.optional(EventSourceId),
    eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    minUrgency: Schema.optional(EventUrgency),
    filters: Schema.optional(Schema.Array(EventFilterPredicate)),
    once: Schema.optional(Schema.Boolean),
    await: Schema.optional(Schema.Boolean),
    awaitMode: Schema.optional(EventListenerAwaitMode),
    blocking: Schema.optional(Schema.Boolean),
    pauseBehavior: Schema.optional(EventListenerPauseBehavior),
    debounceMs: Schema.optional(
      Schema.NullOr(NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_DEBOUNCE_MS))),
    ),
    maxWaitMs: Schema.optional(
      Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_MAX_WAIT_MS))),
    ),
    whenIdleMinUrgency: Schema.optional(Schema.NullOr(EventUrgency)),
    interruptMinUrgency: Schema.optional(Schema.NullOr(EventUrgency)),
    promptTemplate: Schema.optional(
      Schema.String.check(Schema.isMaxLength(EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS)),
    ),
    spawnThread: Schema.optional(
      Schema.Struct({
        environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
        projectId: Schema.optional(Schema.NullOr(ProjectId)),
        title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
        promptTemplate: TrimmedNonEmptyString.check(
          Schema.isMaxLength(EVENT_LISTENER_PROMPT_TEMPLATE_MAX_CHARS),
        ),
        modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
        runtimeMode: Schema.optional(RuntimeMode),
        interactionMode: Schema.optional(ProviderInteractionMode),
        workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
      }),
    ),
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
    "List upcoming pending events (including this thread's visible `thread.lifetime_expired` deadline and one-shot timers), active listeners, and recurring event sources for the caller.",
  success: Schema.Struct({
    scope: EventScope,
    upcomingEvents: Schema.Array(StreamEvent),
    listeners: Schema.Array(EventListener),
    sources: Schema.Array(EventSource),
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
  .annotate(Tool.Title, "List upcoming events, listeners, and sources")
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

const EventSourceUpsertTool = Tool.make("event_source_upsert", {
  description:
    "Create or update a recurring Event Source (`timer_interval`, `timer_fixed_time`, `webhook`, or `mcp_push`) inside an automation (`automationId` required; create one with `automation_create`) with `defaultUrgency` 1..5. Use `scopeKind: 'self'` in a thread for recurring thread check-ins (survives settlement, paused on archive, cleaned up on delete) or in a bot session for bot-private sources. Pass `autoListen: true` on a thread `self` source to also attach a recurring wake listener on this thread.",
  parameters: Schema.Struct({
    id: Schema.optional(EventSourceId),
    automationId: AutomationId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
    scopeKind: Schema.Literals(["self", "global", "channel"]),
    roomId: Schema.optional(BotRoomId),
    enabled: Schema.optional(Schema.Boolean),
    defaultUrgency: Schema.optional(EventUrgency),
    config: EventSourceConfig,
    webhookSigningSecret: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    autoListen: Schema.optional(Schema.Boolean),
    promptTemplate: Schema.optional(
      Schema.String.check(Schema.isMaxLength(EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS)),
    ),
    await: Schema.optional(Schema.Boolean),
    awaitMode: Schema.optional(EventListenerAwaitMode),
    blocking: Schema.optional(Schema.Boolean),
    pauseBehavior: Schema.optional(EventListenerPauseBehavior),
    debounceMs: Schema.optional(
      Schema.NullOr(NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_DEBOUNCE_MS))),
    ),
    maxWaitMs: Schema.optional(
      Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_MAX_WAIT_MS))),
    ),
  }),
  success: Schema.Struct({
    source: EventSource,
    webhookUrl: Schema.optional(Schema.String),
    webhookSigningSecret: Schema.optional(Schema.String),
    listener: Schema.optional(EventListener),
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
  .annotate(Tool.Title, "Create or update recurring event source")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventSourceListTool = Tool.make("event_source_list", {
  description: "List recurring Event Sources visible to this thread or bot.",
  parameters: Schema.Struct({
    scopeKind: Schema.optional(Schema.Literals(["all", "self", "global", "channel"])),
  }),
  success: Schema.Struct({
    sources: Schema.Array(EventSource),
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
  .annotate(Tool.Title, "List event sources")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventSourceDeleteTool = Tool.make("event_source_delete", {
  description: "Delete a recurring Event Source owned by this thread or bot.",
  parameters: Schema.Struct({
    sourceId: EventSourceId,
  }),
  success: Schema.Struct({
    sourceId: EventSourceId,
    deleted: Schema.Literal(true),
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
  .annotate(Tool.Title, "Delete event source")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventSourceTriggerTool = Tool.make("event_source_trigger", {
  description: "Manually trigger an enabled Event Source immediately to emit an event now.",
  parameters: Schema.Struct({
    sourceId: EventSourceId,
  }),
  success: Schema.Struct({
    source: EventSource,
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
  .annotate(Tool.Title, "Trigger event source now")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventPullTool = Tool.make("event_pull", {
  description:
    "Read-only peer cursor-pull of local delivered events since `afterSeq` (no transitive relaying; webhook/secret payloads redacted).",
  parameters: EventPeerPullInput,
  success: EventPeerPullResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    EventBusService.EventBusService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Pull peer events by cursor")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const BotToolkit = Toolkit.make(
  SendBotMessageTool,
  BotMemoryTool,
  BotSpawnThreadTool,
  BotExtendThreadLifetimeTool,
  BotDeclineRequestTool,
  BotListThreadsTool,
  BotResetContextTool,
  NotifyBotTool,
  AutomationCreateTool,
  AutomationListTool,
  EventEmitTool,
  EventScheduleTool,
  EventEditTool,
  EventListenTool,
  EventListUpcomingTool,
  EventCancelListenerTool,
  EventSourceUpsertTool,
  EventSourceListTool,
  EventSourceDeleteTool,
  EventSourceTriggerTool,
  EventPullTool,
);
