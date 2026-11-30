import * as Schema from "effect/Schema";

import {
  BotId,
  BotRoomId,
  EventListenerId,
  EventSourceId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  StreamEventId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotNotificationUrgency, BotThreadLifetimeMinutes } from "./bot.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ScheduledTaskWebhookSignature } from "./scheduledTask.ts";

export const EventWeekday = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(6),
);
export type EventWeekday = typeof EventWeekday.Type;

const EVENT_SOURCE_NAME_MAX_CHARS = 80;
export const EVENT_LISTENER_NAME_MAX_CHARS = 100;
const EVENT_TYPE_MAX_CHARS = 120;
const EVENT_TITLE_MAX_CHARS = 240;

/**
 * Hard structural scope on every Event Source, Stream Event, and Listener.
 * Enforces that thread-local events (delegates, background work, lifetimes, local timers)
 * are structurally unreachable by any other thread.
 */
export const EventScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("channel"), roomId: BotRoomId }),
]);
export type EventScope = typeof EventScope.Type;

export const EventSourceScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("channel"), roomId: BotRoomId }),
]);
export type EventSourceScope = typeof EventSourceScope.Type;

export const EventTimerIntervalConfig = Schema.Struct({
  kind: Schema.Literal("timer_interval"),
  everyMs: PositiveInt.check(
    Schema.isGreaterThanOrEqualTo(60_000),
    Schema.isLessThanOrEqualTo(7 * 24 * 60 * 60_000),
  ),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventTimerIntervalConfig = typeof EventTimerIntervalConfig.Type;

export const EventTimerFixedTimeConfig = Schema.Struct({
  kind: Schema.Literal("timer_fixed_time"),
  timeOfDay: TrimmedNonEmptyString.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  weekdays: Schema.optional(Schema.Array(EventWeekday)),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventTimerFixedTimeConfig = typeof EventTimerFixedTimeConfig.Type;

export const EventWebhookSourceConfig = Schema.Struct({
  kind: Schema.Literal("webhook"),
  signature: Schema.optional(Schema.NullOr(ScheduledTaskWebhookSignature)),
  maxDeliveryAgeMinutes: Schema.optional(
    Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(1_440))),
  ),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventWebhookSourceConfig = typeof EventWebhookSourceConfig.Type;

export const EventMcpPushSourceConfig = Schema.Struct({
  kind: Schema.Literal("mcp_push"),
  serverId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  methodPattern: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventMcpPushSourceConfig = typeof EventMcpPushSourceConfig.Type;

export const EventThreadSourceConfig = Schema.Struct({
  kind: Schema.Literal("thread"),
  threadId: ThreadId,
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventThreadSourceConfig = typeof EventThreadSourceConfig.Type;

export const EventSourceConfig = Schema.Union([
  EventTimerIntervalConfig,
  EventTimerFixedTimeConfig,
  EventWebhookSourceConfig,
  EventMcpPushSourceConfig,
  EventThreadSourceConfig,
]);
export type EventSourceConfig = typeof EventSourceConfig.Type;

export const EventSourceIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z0-9-]+$/),
);
export type EventSourceIconName = typeof EventSourceIconName.Type;

export const EventSource = Schema.Struct({
  id: EventSourceId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
  icon: Schema.optional(Schema.NullOr(EventSourceIconName)),
  enabled: Schema.Boolean,
  scope: EventSourceScope,
  config: EventSourceConfig,
  /** When non-empty, only these bots (and their assigned worker threads) may subscribe to or receive events from this source. An empty array marks a paused restricted source whose sole target bot was deleted. */
  targetBotIds: Schema.optional(Schema.NullOr(Schema.Array(BotId))),
  webhookUrl: Schema.optional(Schema.NullOr(Schema.String)),
  nextFireAt: Schema.NullOr(IsoDateTime),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  fireCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type EventSource = typeof EventSource.Type;

export const StreamEventStatus = Schema.Literals(["pending", "delivered", "cancelled", "failed"]);
export type StreamEventStatus = typeof StreamEventStatus.Type;

export const StreamEvent = Schema.Struct({
  id: StreamEventId,
  sourceId: Schema.NullOr(EventSourceId),
  eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  scope: EventScope,
  urgency: Schema.optional(BotNotificationUrgency),
  title: Schema.String.check(Schema.isMaxLength(EVENT_TITLE_MAX_CHARS)),
  payload: Schema.Record(Schema.String, Schema.Unknown),
  deliverAt: IsoDateTime,
  status: StreamEventStatus,
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
});
export type StreamEvent = typeof StreamEvent.Type;

export const EventFilterPredicate = Schema.Struct({
  fieldPath: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  equals: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  contains: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
});
export type EventFilterPredicate = typeof EventFilterPredicate.Type;

export const EventListenerOwner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("room"), roomId: BotRoomId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type EventListenerOwner = typeof EventListenerOwner.Type;

export const EventListenerAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bot_inbox"),
    botId: BotId,
    urgency: BotNotificationUrgency,
    roomId: Schema.optional(Schema.NullOr(BotRoomId)),
    modelOverride: Schema.optional(Schema.NullOr(ModelSelection)),
    promptPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  Schema.Struct({
    kind: Schema.Literal("room_message"),
    roomId: BotRoomId,
    messageTemplate: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  Schema.Struct({
    kind: Schema.Literal("bot_spawn_thread"),
    botId: BotId,
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    originRoomId: Schema.optional(Schema.NullOr(BotRoomId)),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    promptTemplate: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
    modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
    runtimeMode: RuntimeMode,
    lifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
  }),
  Schema.Struct({
    kind: Schema.Literal("bot_dream"),
    botId: BotId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_wake"),
    threadId: ThreadId,
    urgency: Schema.optional(BotNotificationUrgency),
    promptTemplate: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_interrupt"),
    threadId: ThreadId,
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  }),
]);
export type EventListenerAction = typeof EventListenerAction.Type;

export const EventListener = Schema.Struct({
  id: EventListenerId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_LISTENER_NAME_MAX_CHARS)),
  enabled: Schema.Boolean,
  once: Schema.Boolean,
  owner: EventListenerOwner,
  scope: EventScope,
  sourceId: Schema.NullOr(EventSourceId),
  eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  filters: Schema.Array(EventFilterPredicate),
  action: EventListenerAction,
  runtimeModeCeiling: RuntimeMode,
  lastTriggeredAt: Schema.NullOr(IsoDateTime),
  triggerCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type EventListener = typeof EventListener.Type;

export const EventBusSubscribeInput = Schema.Struct({
  botId: Schema.optional(BotId),
  threadId: Schema.optional(ThreadId),
});
export type EventBusSubscribeInput = typeof EventBusSubscribeInput.Type;

export const EventBusSnapshot = Schema.Struct({
  sources: Schema.Array(EventSource),
  listeners: Schema.Array(EventListener),
  upcomingEvents: Schema.Array(StreamEvent),
});
export type EventBusSnapshot = typeof EventBusSnapshot.Type;

export const EventSourceUpsertInput = Schema.Struct({
  id: Schema.optional(EventSourceId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
  icon: Schema.optional(Schema.NullOr(EventSourceIconName)),
  enabled: Schema.optional(Schema.Boolean),
  scope: EventSourceScope,
  config: EventSourceConfig,
  /** Optional allow-list of bots this source publishes to. Omit or pass null/empty for all bots & rooms. */
  targetBotIds: Schema.optional(Schema.NullOr(Schema.Array(BotId))),
  /** Optional HMAC signing secret for webhook sources; auto-generated when signature verification is enabled and omitted. */
  webhookSigningSecret: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type EventSourceUpsertInput = typeof EventSourceUpsertInput.Type;

export const EventSourceMutationResult = Schema.Struct({
  source: EventSource,
  /** Plaintext webhook URL returned once on creation or token rotation. */
  webhookUrl: Schema.optional(Schema.String),
  /** Plaintext webhook signing secret returned once when set or generated for signed webhooks. */
  webhookSigningSecret: Schema.optional(Schema.String),
});
export type EventSourceMutationResult = typeof EventSourceMutationResult.Type;

export const EventSourceSetEnabledInput = Schema.Struct({
  sourceId: EventSourceId,
  enabled: Schema.Boolean,
});
export type EventSourceSetEnabledInput = typeof EventSourceSetEnabledInput.Type;

export const EventSourceDeleteInput = Schema.Struct({
  sourceId: EventSourceId,
});
export type EventSourceDeleteInput = typeof EventSourceDeleteInput.Type;

export const EventSourceDeleteResult = Schema.Struct({
  sourceId: EventSourceId,
});
export type EventSourceDeleteResult = typeof EventSourceDeleteResult.Type;

export const EventSourceRotateWebhookTokenInput = Schema.Struct({
  sourceId: EventSourceId,
});
export type EventSourceRotateWebhookTokenInput = typeof EventSourceRotateWebhookTokenInput.Type;

export const EventListenerUpsertInput = Schema.Struct({
  id: Schema.optional(EventListenerId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_LISTENER_NAME_MAX_CHARS)),
  enabled: Schema.optional(Schema.Boolean),
  once: Schema.optional(Schema.Boolean),
  owner: EventListenerOwner,
  scope: EventScope,
  sourceId: Schema.optional(Schema.NullOr(EventSourceId)),
  eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  filters: Schema.optional(Schema.Array(EventFilterPredicate)),
  action: EventListenerAction,
  runtimeModeCeiling: Schema.optional(RuntimeMode),
});
export type EventListenerUpsertInput = typeof EventListenerUpsertInput.Type;

export const EventListenerMutationResult = Schema.Struct({
  listener: EventListener,
});
export type EventListenerMutationResult = typeof EventListenerMutationResult.Type;

export const EventListenerSetEnabledInput = Schema.Struct({
  listenerId: EventListenerId,
  enabled: Schema.Boolean,
});
export type EventListenerSetEnabledInput = typeof EventListenerSetEnabledInput.Type;

export const EventListenerDeleteInput = Schema.Struct({
  listenerId: EventListenerId,
});
export type EventListenerDeleteInput = typeof EventListenerDeleteInput.Type;

export const EventListenerDeleteResult = Schema.Struct({
  listenerId: EventListenerId,
});
export type EventListenerDeleteResult = typeof EventListenerDeleteResult.Type;

export const EventEmitInput = Schema.Struct({
  sourceId: Schema.optional(Schema.NullOr(EventSourceId)),
  eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  scope: EventScope,
  urgency: Schema.optional(BotNotificationUrgency),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(EVENT_TITLE_MAX_CHARS))),
  payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** Omit for immediate delivery, or pass a future ISO timestamp for a one-shot timer event. */
  deliverAt: Schema.optional(IsoDateTime),
});
export type EventEmitInput = typeof EventEmitInput.Type;

export const EventEmitResult = Schema.Struct({
  event: StreamEvent,
});
export type EventEmitResult = typeof EventEmitResult.Type;

export const EventCancelInput = Schema.Struct({
  eventId: StreamEventId,
});
export type EventCancelInput = typeof EventCancelInput.Type;

export const EventCancelResult = Schema.Struct({
  eventId: StreamEventId,
  cancelled: Schema.Boolean,
});
export type EventCancelResult = typeof EventCancelResult.Type;

export const EventAttachBotHeartbeatPresetInput = Schema.Struct({
  botId: BotId,
  everyMinutes: PositiveInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(1_440),
  ),
  modelOverride: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type EventAttachBotHeartbeatPresetInput = typeof EventAttachBotHeartbeatPresetInput.Type;

export const EventAttachBotDreamingPresetInput = Schema.Struct({
  botId: BotId,
  timeOfDay: TrimmedNonEmptyString.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
});
export type EventAttachBotDreamingPresetInput = typeof EventAttachBotDreamingPresetInput.Type;

export const EventAttachPresetResult = Schema.Struct({
  source: EventSource,
  listener: EventListener,
});
export type EventAttachPresetResult = typeof EventAttachPresetResult.Type;

export class EventBusError extends Schema.TaggedError<EventBusError>()("EventBusError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
