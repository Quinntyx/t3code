import * as Schema from "effect/Schema";

import {
  AutomationId,
  BotId,
  BotRoomId,
  EnvironmentId,
  EventListenerId,
  EventSourceId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  StreamEventId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  type BotNotificationUrgency,
  BotNotificationUrgency as BotNotificationUrgencySchema,
  BotThreadLifetimeMinutes,
} from "./bot.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const MIN_SCHEDULE_INTERVAL_MS = 60_000;
const MAX_SCHEDULE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;
export const MAX_LISTENER_DEBOUNCE_MS = 60 * 60 * 1_000;
export const MAX_LISTENER_MAX_WAIT_MS = 24 * 60 * 60 * 1_000;
/** Matches how long the relay holds a request for an offline environment. */
const MAX_WEBHOOK_DELIVERY_AGE_MINUTES = 24 * 60;

export function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

export const EventWeekday = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(6),
);
export type EventWeekday = typeof EventWeekday.Type;

/**
 * Pure schedule specification shared by Event Bus recurring sources and Workflows.
 */
export type ScheduleSpec =
  | { readonly type: "interval"; readonly everyMs: number }
  | {
      readonly type: "fixed_time";
      readonly timeOfDay: string;
      readonly weekdays?: ReadonlyArray<number> | undefined;
    }
  | { readonly type: "once"; readonly runAt: string }
  | { readonly type: "webhook" };

export const WebhookSignature = Schema.Struct({
  header: TrimmedNonEmptyString.annotate({
    description: "Header with the signature, such as x-hub-signature-256.",
  }),
  encoding: Schema.Literals(["hex", "base64"]),
  prefix: Schema.String.annotate({
    description: "Text before the digest, such as 'sha256='. Empty for none.",
  }),
}).annotate({ description: "HMAC-SHA256 check on the raw body." });
export type WebhookSignature = typeof WebhookSignature.Type;

/**
 * Event-level importance tier (1 = ambient, 2 = low, 3 = normal, 4 = high, 5 = critical).
 * Events declare how important they are; bot listeners map this tier to wake behavior.
 */
export const EventUrgency = Schema.Union([
  Schema.Literal(1),
  Schema.Literal(2),
  Schema.Literal(3),
  Schema.Literal(4),
  Schema.Literal(5),
]);
export type EventUrgency = typeof EventUrgency.Type;

export const DEFAULT_EVENT_URGENCY: EventUrgency = 3;
export const DEFAULT_WHEN_IDLE_MIN_URGENCY: EventUrgency = 3;
export const DEFAULT_INTERRUPT_MIN_URGENCY: EventUrgency = 5;

export function normalizeLegacyUrgencyToTier(
  raw: string | number | null | undefined,
): EventUrgency {
  if (raw === 1 || raw === "1") return 1;
  if (raw === 2 || raw === "2" || raw === "silent") return 2;
  if (raw === 3 || raw === "3" || raw === "when_idle") return 3;
  if (raw === 4 || raw === "4") return 4;
  if (raw === 5 || raw === "5" || raw === "interrupt") return 5;
  return DEFAULT_EVENT_URGENCY;
}

export function resolveBotInboxThresholds(action: {
  readonly whenIdleMinUrgency?: EventUrgency | null | undefined;
  readonly interruptMinUrgency?: EventUrgency | null | undefined;
  readonly urgency?: BotNotificationUrgency | undefined;
}): {
  readonly whenIdleMinUrgency: EventUrgency | null;
  readonly interruptMinUrgency: EventUrgency | null;
} {
  if (action.whenIdleMinUrgency !== undefined || action.interruptMinUrgency !== undefined) {
    return {
      whenIdleMinUrgency:
        action.whenIdleMinUrgency === undefined
          ? DEFAULT_WHEN_IDLE_MIN_URGENCY
          : action.whenIdleMinUrgency,
      interruptMinUrgency:
        action.interruptMinUrgency === undefined
          ? DEFAULT_INTERRUPT_MIN_URGENCY
          : action.interruptMinUrgency,
    };
  }
  if (action.urgency === "silent") {
    return { whenIdleMinUrgency: null, interruptMinUrgency: null };
  }
  if (action.urgency === "interrupt") {
    return { whenIdleMinUrgency: 1, interruptMinUrgency: 1 };
  }
  return {
    whenIdleMinUrgency: DEFAULT_WHEN_IDLE_MIN_URGENCY,
    interruptMinUrgency: DEFAULT_INTERRUPT_MIN_URGENCY,
  };
}

/** Maps an event's 1..5 urgency tier to a bot listener's wake behavior using its cutoff thresholds. */
export function resolveBotWakeBehavior(
  eventUrgency: EventUrgency,
  action: {
    readonly whenIdleMinUrgency?: EventUrgency | null | undefined;
    readonly interruptMinUrgency?: EventUrgency | null | undefined;
    readonly urgency?: BotNotificationUrgency | undefined;
  },
): BotNotificationUrgency {
  const { whenIdleMinUrgency, interruptMinUrgency } = resolveBotInboxThresholds(action);
  if (interruptMinUrgency !== null && eventUrgency >= interruptMinUrgency) {
    return "interrupt";
  }
  if (whenIdleMinUrgency !== null && eventUrgency >= whenIdleMinUrgency) {
    return "when_idle";
  }
  return "silent";
}

export const EVENT_SOURCE_NAME_MAX_CHARS = 80;
export const EVENT_LISTENER_NAME_MAX_CHARS = 100;
const AUTOMATION_NAME_MAX_CHARS = 100;
export const EVENT_LISTENER_PROMPT_TEMPLATE_MAX_CHARS = 8_000;
export const EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS = 4_000;
export const EVENT_TYPE_MAX_CHARS = 120;
export const EVENT_TITLE_MAX_CHARS = 240;

/**
 * Hard structural scope on every Event Source, Stream Event, and Listener.
 * Enforces that thread-local events (delegates, background work, lifetimes, local timers)
 * are structurally unreachable by any other thread.
 */
export const EventScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: ThreadId,
    environmentId: Schema.optional(EnvironmentId),
  }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("channel"), roomId: BotRoomId }),
]);
export type EventScope = typeof EventScope.Type;

export const EventSourceScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("channel"), roomId: BotRoomId }),
]);
export type EventSourceScope = typeof EventSourceScope.Type;

export const EventTimerIntervalConfig = Schema.Struct({
  kind: Schema.Literal("timer_interval"),
  everyMs: PositiveInt.check(
    Schema.isGreaterThanOrEqualTo(MIN_SCHEDULE_INTERVAL_MS),
    Schema.isLessThanOrEqualTo(MAX_SCHEDULE_INTERVAL_MS),
  ),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventTimerIntervalConfig = typeof EventTimerIntervalConfig.Type;

const MAX_WEBHOOK_FILTERS = 16;

export function isWebhookDedupeTemplate(template: string): boolean {
  const placeholders = /\{\{\s*(?:(?:body|headers|query)(?:\.[^{}.\s]+)*|request)\s*\}\}/g;
  const matches = [...template.matchAll(placeholders)];
  const remainder = template.replace(placeholders, "");
  return matches.length > 0 && !remainder.includes("{{") && !remainder.includes("}}");
}

const WebhookDedupeTemplate = Schema.String.check(Schema.makeFilter(isWebhookDedupeTemplate));

export const WebhookDedupe = Schema.Struct({
  replayKey: Schema.optional(WebhookDedupeTemplate),
  coalesceKey: Schema.optional(WebhookDedupeTemplate),
  coalesceWindowSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
  ),
});
export type WebhookDedupe = typeof WebhookDedupe.Type;

const WebhookFilterPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(body|headers|query)(\.|$)/),
);

const WebhookFilterListValue = Schema.String.check(Schema.isPattern(/^[^,\s](?:[^,]*[^,\s])?$/));

export const WebhookFilter = Schema.Union([
  Schema.Struct({
    path: WebhookFilterPath,
    op: Schema.Literals(["equals", "notEquals", "startsWith"]),
    value: Schema.String,
  }),
  Schema.Struct({
    path: WebhookFilterPath,
    op: Schema.Literal("in"),
    value: Schema.Array(WebhookFilterListValue).check(Schema.isMinLength(1)),
  }),
  Schema.Struct({ path: WebhookFilterPath, op: Schema.Literal("exists") }),
]);
export type WebhookFilter = typeof WebhookFilter.Type;

const IanaTimeZone = TrimmedNonEmptyString.check(Schema.makeFilter(isValidIanaTimeZone));

export const EventTimerFixedTimeConfig = Schema.Struct({
  kind: Schema.Literal("timer_fixed_time"),
  timeOfDay: TrimmedNonEmptyString.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  weekdays: Schema.optional(Schema.Array(EventWeekday)),
  timeZone: Schema.optional(IanaTimeZone),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventTimerFixedTimeConfig = typeof EventTimerFixedTimeConfig.Type;

export const EventWebhookSourceConfig = Schema.Struct({
  kind: Schema.Literal("webhook"),
  signature: Schema.optional(Schema.NullOr(WebhookSignature)),
  maxDeliveryAgeMinutes: Schema.optional(
    Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_WEBHOOK_DELIVERY_AGE_MINUTES))),
  ),
  dedupe: Schema.optional(WebhookDedupe),
  filters: Schema.optional(
    Schema.Array(WebhookFilter).check(Schema.isMaxLength(MAX_WEBHOOK_FILTERS)),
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

export const EventQuotaRefillSourceConfig = Schema.Struct({
  kind: Schema.Literal("quota_refill"),
  providerInstanceId: ProviderInstanceId,
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventQuotaRefillSourceConfig = typeof EventQuotaRefillSourceConfig.Type;

export const EventPeerLinkSourceConfig = Schema.Struct({
  kind: Schema.Literal("peer_link"),
  environmentId: EnvironmentId,
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventPeerLinkSourceConfig = typeof EventPeerLinkSourceConfig.Type;

export const EventPullRequestSourceConfig = Schema.Struct({
  kind: Schema.Literal("pull_request"),
  host: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  repository: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  number: PositiveInt,
  url: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
  until: Schema.optional(Schema.Literals(["checks", "merged"])),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventPullRequestSourceConfig = typeof EventPullRequestSourceConfig.Type;

export const EventThreadWatchSourceConfig = Schema.Struct({
  kind: Schema.Literal("thread_watch"),
  targetThreadId: ThreadId,
  targetEnvironmentId: Schema.optional(EnvironmentId),
  targetRunId: Schema.optional(RunId),
  targetTitle: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(240)))),
  waitStartedAt: Schema.optional(IsoDateTime),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
});
export type EventThreadWatchSourceConfig = typeof EventThreadWatchSourceConfig.Type;

export const EventSourceConfig = Schema.Union([
  EventTimerIntervalConfig,
  EventTimerFixedTimeConfig,
  EventWebhookSourceConfig,
  EventMcpPushSourceConfig,
  EventQuotaRefillSourceConfig,
  EventPeerLinkSourceConfig,
  EventPullRequestSourceConfig,
  EventThreadWatchSourceConfig,
]);
export type EventSourceConfig = typeof EventSourceConfig.Type;

const PULL_REQUEST_WATCH_SOURCE_PREFIX = "evtsrc:pr:" as const;
const PULL_REQUEST_WATCH_LISTENER_PREFIX = "evtlis:pr:" as const;
const THREAD_WATCH_SOURCE_PREFIX = "evtsrc:thread_watch:" as const;
const THREAD_WATCH_LISTENER_PREFIX = "evtlis:thread_watch:" as const;
const QUOTA_REFILL_SOURCE_PREFIX = "evtsrc:quota_refill:" as const;
const QUOTA_RESUME_LISTENER_PREFIX = "evtlis:quota_resume:" as const;
const TIME_SNOOZE_LISTENER_PREFIX = "evtlis:snooze:" as const;
const PEER_LINK_SOURCE_PREFIX = "evtsrc:peer_link:" as const;
export const LIFETIME_LISTENER_PREFIX = "evtlis:lifetime:" as const;

export function lifetimeListenerId(
  threadId: ThreadId | string,
  environmentKey?: string | null,
): EventListenerId {
  return EventListenerId.make(
    environmentKey && environmentKey.length > 0
      ? `${LIFETIME_LISTENER_PREFIX}${environmentKey}:${threadId}`
      : `${LIFETIME_LISTENER_PREFIX}${threadId}`,
  );
}

export function pullRequestWatchSourceId(threadId: ThreadId, key: string): EventSourceId {
  return EventSourceId.make(`${PULL_REQUEST_WATCH_SOURCE_PREFIX}${threadId}:${key}`);
}

export function pullRequestWatchListenerId(threadId: ThreadId, key: string): EventListenerId {
  return EventListenerId.make(`${PULL_REQUEST_WATCH_LISTENER_PREFIX}${threadId}:${key}`);
}

export function threadWatchSourceId(
  watcherThreadId: ThreadId,
  targetThreadId: ThreadId,
  targetEnvironmentId?: EnvironmentId,
): EventSourceId {
  return EventSourceId.make(
    `${THREAD_WATCH_SOURCE_PREFIX}${watcherThreadId}:${targetEnvironmentId ?? "local"}:${targetThreadId}`,
  );
}

export function threadWatchListenerId(
  watcherThreadId: ThreadId,
  targetThreadId: ThreadId,
  targetEnvironmentId?: EnvironmentId,
): EventListenerId {
  return EventListenerId.make(
    `${THREAD_WATCH_LISTENER_PREFIX}${watcherThreadId}:${targetEnvironmentId ?? "local"}:${targetThreadId}`,
  );
}

export function quotaRefillSourceId(providerInstanceId: ProviderInstanceId): EventSourceId {
  return EventSourceId.make(`${QUOTA_REFILL_SOURCE_PREFIX}${providerInstanceId}`);
}

export function quotaResumeListenerId(threadId: ThreadId): EventListenerId {
  return EventListenerId.make(`${QUOTA_RESUME_LISTENER_PREFIX}${threadId}`);
}

export function timeSnoozeListenerId(threadId: ThreadId): EventListenerId {
  return EventListenerId.make(`${TIME_SNOOZE_LISTENER_PREFIX}${threadId}`);
}

export function isTimeSnoozeListenerId(listenerId: string): boolean {
  return listenerId.startsWith(TIME_SNOOZE_LISTENER_PREFIX);
}

export function timeSnoozeEventId(
  threadId: ThreadId,
  wakeAt: string,
  generation: string,
): StreamEventId {
  return StreamEventId.make(`evt:snooze:${threadId}:${generation}:${wakeAt}`);
}

export function peerLinkSourceId(environmentId: EnvironmentId): EventSourceId {
  return EventSourceId.make(`${PEER_LINK_SOURCE_PREFIX}${environmentId}`);
}

function isPullRequestWatchSourceId(sourceId: string): boolean {
  return sourceId.startsWith(PULL_REQUEST_WATCH_SOURCE_PREFIX);
}

function isThreadWatchSourceId(sourceId: string): boolean {
  return sourceId.startsWith(THREAD_WATCH_SOURCE_PREFIX);
}

function isQuotaRefillSourceId(sourceId: string): boolean {
  return sourceId.startsWith(QUOTA_REFILL_SOURCE_PREFIX);
}

function isPeerLinkSourceId(sourceId: string): boolean {
  return sourceId.startsWith(PEER_LINK_SOURCE_PREFIX);
}

export function isSystemManagedEventSourceId(sourceId: string): boolean {
  return (
    isPullRequestWatchSourceId(sourceId) ||
    isThreadWatchSourceId(sourceId) ||
    isQuotaRefillSourceId(sourceId) ||
    isPeerLinkSourceId(sourceId)
  );
}

export function isProtectedSystemListenerId(listenerId: string): boolean {
  return (
    listenerId.startsWith(LIFETIME_LISTENER_PREFIX) ||
    listenerId.startsWith(PULL_REQUEST_WATCH_LISTENER_PREFIX) ||
    listenerId.startsWith(THREAD_WATCH_LISTENER_PREFIX) ||
    listenerId.startsWith(QUOTA_RESUME_LISTENER_PREFIX) ||
    listenerId.startsWith(TIME_SNOOZE_LISTENER_PREFIX)
  );
}

export function isSystemManagedEventSourceKind(
  kind: EventSourceConfig["kind"],
): kind is "quota_refill" | "peer_link" | "thread_watch" {
  return kind === "quota_refill" || kind === "peer_link" || kind === "thread_watch";
}

export interface EventSourceCapabilities {
  readonly isSystemManaged: boolean;
  readonly canEdit: boolean;
  readonly canTrigger: boolean;
  readonly canToggle: boolean;
  readonly canDelete: boolean;
}

/**
 * Exhaustive capability policy for Event Source kinds shared across Web, Mobile, and server guards.
 * Watch and system-managed sources cannot be opened in the timer/MCP editor or triggered synthetically.
 */
export function eventSourceCapabilities(source: {
  readonly id: string;
  readonly config: Pick<EventSourceConfig, "kind">;
}): EventSourceCapabilities {
  switch (source.config.kind) {
    case "timer_interval":
    case "timer_fixed_time":
    case "webhook":
    case "mcp_push":
      return {
        isSystemManaged: false,
        canEdit: true,
        canTrigger: true,
        canToggle: true,
        canDelete: true,
      };
    case "quota_refill":
    case "peer_link":
    case "thread_watch":
      return {
        isSystemManaged: true,
        canEdit: false,
        canTrigger: false,
        canToggle: false,
        canDelete: false,
      };
    case "pull_request": {
      const isThreadPrWatch = isPullRequestWatchSourceId(source.id);
      return {
        isSystemManaged: isThreadPrWatch,
        canEdit: false,
        canTrigger: false,
        canToggle: !isThreadPrWatch,
        canDelete: !isThreadPrWatch,
      };
    }
    default: {
      const _exhaustive: never = source.config.kind;
      return _exhaustive;
    }
  }
}

export interface EventListenerCapabilities {
  readonly isLifetime: boolean;
  readonly isTimeSnooze: boolean;
  readonly canDiscard: boolean;
  readonly canEditControls: boolean;
  readonly canToggle: boolean;
  readonly canDelete: boolean;
}

/**
 * Shared client/server capability matrix for event listener controls.
 * Lifetime listeners are fully immutable from non-system clients; time-snooze listeners
 * may be deleted (unsnoozing the thread) but cannot be edited or paused via listener controls.
 */
export function eventListenerCapabilities(listener: {
  readonly id: string;
  readonly systemKind?: EventListenerSystemKind | null | undefined;
  readonly action?: Pick<EventListenerAction, "kind"> | undefined;
  readonly managedInactive?: boolean | undefined;
  readonly filters?:
    | ReadonlyArray<{ readonly fieldPath: string; readonly equals?: unknown }>
    | undefined;
}): EventListenerCapabilities {
  const isLifetime = listener.id.startsWith(LIFETIME_LISTENER_PREFIX);
  const isTimeSnooze =
    listener.systemKind === "time_snooze" ||
    listener.action?.kind === "thread_unsnooze" ||
    isTimeSnoozeListenerId(listener.id);
  return {
    isLifetime,
    isTimeSnooze,
    canDiscard: !(
      listener.systemKind === "thread_watch" &&
      listener.filters?.some((f) => f.fieldPath === "runId" && typeof f.equals === "string")
    ),
    canEditControls: !isLifetime && !isTimeSnooze && !listener.managedInactive,
    canToggle: !isLifetime && !isTimeSnooze && !listener.managedInactive,
    canDelete: !isLifetime,
  };
}

export interface StreamEventCapabilities {
  readonly isLifetime: boolean;
  readonly isSystemManaged: boolean;
  readonly canEdit: boolean;
  readonly canPullForward: boolean;
  readonly canCancel: boolean;
}

/**
 * Shared client/server capability matrix for scheduled/pending events in the queue.
 * System-managed and reserved-lifecycle events (such as thread lifetime, snooze expiry,
 * quota refill, PR watch, and peer events) must be changed through their owning domain
 * operation rather than edited, pulled forward, or cancelled directly.
 */
export function streamEventCapabilities(event: {
  readonly eventType: string;
  readonly createdBySystem?: boolean | undefined;
}): StreamEventCapabilities {
  const isLifetime = event.eventType === "thread.lifetime_expired";
  const isSystemManaged =
    event.createdBySystem === true || isReservedSystemEventType(event.eventType);
  return {
    isLifetime,
    isSystemManaged,
    canEdit: !isSystemManaged,
    canPullForward: !isSystemManaged,
    canCancel: !isSystemManaged,
  };
}

const RESERVED_SYSTEM_EVENT_TYPES = new Set([
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
  "thread.queued_cancelled",
  "thread.stopped",
  "thread.needs_input",
  "thread.settled",
  "thread.deleted",
  "thread.lifetime_expired",
  "thread.snooze_expired",
]);

/**
 * Event types reserved for authoritative server producers so agents cannot spoof
 * durable lifecycle, PR watch, quota refill, or peer reachability transitions.
 */
export function isReservedSystemEventType(eventType: string): boolean {
  const normalized = eventType.trim();
  return (
    RESERVED_SYSTEM_EVENT_TYPES.has(normalized) ||
    normalized.startsWith("pr.") ||
    normalized.startsWith("quota.") ||
    normalized.startsWith("peer.")
  );
}

export const EventSourceForecastItem = Schema.Struct({
  eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  expectedAt: IsoDateTime,
  confidence: Schema.Literals(["exact", "estimated"]),
  summary: Schema.String.check(Schema.isMaxLength(240)),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type EventSourceForecastItem = typeof EventSourceForecastItem.Type;

export const EventSourceIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z0-9-]+$/),
);
export type EventSourceIconName = typeof EventSourceIconName.Type;

export const EventSource = Schema.Struct({
  id: EventSourceId,
  automationId: Schema.optional(Schema.NullOr(AutomationId)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
  icon: Schema.optional(Schema.NullOr(EventSourceIconName)),
  enabled: Schema.Boolean,
  scope: EventSourceScope,
  config: EventSourceConfig,
  defaultUrgency: EventUrgency,
  webhookUrl: Schema.optional(Schema.NullOr(Schema.String)),
  nextFireAt: Schema.NullOr(IsoDateTime),
  forecast: Schema.optional(Schema.Array(EventSourceForecastItem)),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  fireCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type EventSource = typeof EventSource.Type;

export const StreamEventStatus = Schema.Literals([
  "pending",
  "paused",
  "delivered",
  "cancelled",
  "failed",
]);
export type StreamEventStatus = typeof StreamEventStatus.Type;

export const StreamEvent = Schema.Struct({
  id: StreamEventId,
  seq: Schema.optional(NonNegativeInt),
  isWebhook: Schema.optional(Schema.Boolean),
  sourceId: Schema.NullOr(EventSourceId),
  eventType: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  scope: EventScope,
  urgency: EventUrgency,
  createdByThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  createdByBotId: Schema.optional(Schema.NullOr(BotId)),
  createdByEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  createdBySystem: Schema.optional(Schema.Boolean),
  title: Schema.String.check(Schema.isMaxLength(EVENT_TITLE_MAX_CHARS)),
  payload: Schema.Record(Schema.String, Schema.Unknown),
  deliverAt: IsoDateTime,
  status: StreamEventStatus,
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
});
export type StreamEvent = typeof StreamEvent.Type;

export const EventGroupReason = Schema.Literals(["immediate", "debounce", "resumed"]);
export type EventGroupReason = typeof EventGroupReason.Type;

export const EventGroupGap = Schema.Struct({
  kind: Schema.Literals(["retention_gap", "log_reset"]),
  sourceEnvironmentId: EnvironmentId,
  previousLogId: Schema.optional(Schema.NullOr(Schema.String)),
  currentLogId: Schema.String,
  missedBeforeSeq: NonNegativeInt,
});
export type EventGroupGap = typeof EventGroupGap.Type;

export const EventGroup = Schema.Struct({
  events: Schema.Array(StreamEvent),
  windowStart: IsoDateTime,
  windowEnd: IsoDateTime,
  totalCount: NonNegativeInt,
  reason: EventGroupReason,
  gap: Schema.optional(EventGroupGap),
});
export type EventGroup = typeof EventGroup.Type;

export const EventPeerPullInput = Schema.Struct({
  sourceId: Schema.optional(EventSourceId),
  scope: Schema.optional(EventScope),
  afterSeq: NonNegativeInt,
  expectedLogId: Schema.optional(Schema.String),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type EventPeerPullInput = typeof EventPeerPullInput.Type;

export const EventPeerPullResult = Schema.Struct({
  logId: Schema.String,
  oldestAvailableSeq: NonNegativeInt,
  latestSeq: NonNegativeInt,
  logReset: Schema.Boolean,
  retentionGap: Schema.Boolean,
  events: Schema.Array(StreamEvent),
  hasMore: Schema.Boolean,
});
export type EventPeerPullResult = typeof EventPeerPullResult.Type;

export const EventPeerCursor = Schema.Struct({
  sourceEnvironmentId: EnvironmentId,
  sourceId: Schema.String,
  remoteLogId: Schema.NullOr(Schema.String),
  lastSeenSeq: NonNegativeInt,
  lastPulledAt: Schema.NullOr(IsoDateTime),
  lastGapAt: Schema.NullOr(IsoDateTime),
  lastGapReason: Schema.NullOr(Schema.String),
});
export type EventPeerCursor = typeof EventPeerCursor.Type;

export const EventListenerAwaitMode = Schema.Literals(["none", "working", "snoozed"]);
export type EventListenerAwaitMode = typeof EventListenerAwaitMode.Type;

export const EventListenerPauseBehavior = Schema.Literals(["buffer", "drop"]);
export type EventListenerPauseBehavior = typeof EventListenerPauseBehavior.Type;

export const EventListenerSystemKind = Schema.Literals([
  "quota_resume",
  "pull_request_watch",
  "thread_watch",
  "time_snooze",
]);
export type EventListenerSystemKind = typeof EventListenerSystemKind.Type;

export const EventFilterPredicate = Schema.Struct({
  fieldPath: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  equals: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  contains: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
});
export type EventFilterPredicate = typeof EventFilterPredicate.Type;

export const EventListenerOwner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("room"), roomId: BotRoomId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type EventListenerOwner = typeof EventListenerOwner.Type;

export const Automation = Schema.Struct({
  id: AutomationId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(AUTOMATION_NAME_MAX_CHARS)),
  enabled: Schema.Boolean,
  owner: EventListenerOwner,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Automation = typeof Automation.Type;

export const AutomationCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(AUTOMATION_NAME_MAX_CHARS)),
  enabled: Schema.optional(Schema.Boolean),
});
export type AutomationCreateInput = typeof AutomationCreateInput.Type;

export const AutomationMutationResult = Schema.Struct({
  automation: Automation,
});
export type AutomationMutationResult = typeof AutomationMutationResult.Type;

export const AutomationSetEnabledInput = Schema.Struct({
  automationId: AutomationId,
  enabled: Schema.Boolean,
});
export type AutomationSetEnabledInput = typeof AutomationSetEnabledInput.Type;

export const EventListenerAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bot_inbox"),
    botId: BotId,
    /** Minimum event urgency (1..5) that wakes this bot when idle; null disables when-idle waking. */
    whenIdleMinUrgency: Schema.optional(Schema.NullOr(EventUrgency)),
    /** Minimum event urgency (1..5) that interrupts this bot mid-turn; null disables interrupting. */
    interruptMinUrgency: Schema.optional(Schema.NullOr(EventUrgency)),
    /** Legacy persisted wake behavior kept optional only for decoding pre-tier DB rows. */
    urgency: Schema.optional(BotNotificationUrgencySchema),
    roomId: Schema.optional(Schema.NullOr(BotRoomId)),
    modelOverride: Schema.optional(Schema.NullOr(ModelSelection)),
    promptPrefix: Schema.optional(
      Schema.String.check(Schema.isMaxLength(EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS)),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("room_message"),
    roomId: BotRoomId,
    messageTemplate: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
  Schema.Struct({
    kind: Schema.Literal("bot_spawn_thread"),
    botId: BotId,
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    originRoomId: Schema.optional(Schema.NullOr(BotRoomId)),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    promptTemplate: TrimmedNonEmptyString.check(
      Schema.isMaxLength(EVENT_LISTENER_PROMPT_TEMPLATE_MAX_CHARS),
    ),
    modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
    runtimeMode: RuntimeMode,
    lifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
  }),
  Schema.Struct({
    kind: Schema.Literal("spawn_thread"),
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
  Schema.Struct({
    kind: Schema.Literal("bot_dream"),
    botId: BotId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_wake"),
    threadId: ThreadId,
    promptTemplate: Schema.optional(
      Schema.String.check(Schema.isMaxLength(EVENT_LISTENER_WAKE_PROMPT_MAX_CHARS)),
    ),
    freshContext: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_interrupt"),
    threadId: ThreadId,
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_unsnooze"),
    threadId: ThreadId,
  }),
]);
export type EventListenerAction = typeof EventListenerAction.Type;

export const EventListener = Schema.Struct({
  id: EventListenerId,
  automationId: Schema.optional(Schema.NullOr(AutomationId)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_LISTENER_NAME_MAX_CHARS)),
  enabled: Schema.Boolean,
  once: Schema.Boolean,
  awaitMode: Schema.optional(EventListenerAwaitMode),
  blocking: Schema.optional(Schema.Boolean),
  pauseBehavior: Schema.optional(EventListenerPauseBehavior),
  debounceMs: Schema.optional(
    Schema.NullOr(NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_DEBOUNCE_MS))),
  ),
  maxWaitMs: Schema.optional(
    Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_MAX_WAIT_MS))),
  ),
  bufferedCount: Schema.optional(NonNegativeInt),
  managedInactive: Schema.optional(Schema.Boolean),
  systemKind: Schema.optional(Schema.NullOr(EventListenerSystemKind)),
  pairedEventId: Schema.optional(Schema.NullOr(StreamEventId)),
  isCatchAllThreadListener: Schema.optional(Schema.Boolean),
  owner: EventListenerOwner,
  scope: EventScope,
  sourceEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  sourceId: Schema.NullOr(EventSourceId),
  eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  /** Only trigger on events whose urgency (1..5) is at least this threshold. Default 1. */
  minUrgency: Schema.optional(EventUrgency),
  filters: Schema.Array(EventFilterPredicate),
  action: EventListenerAction,
  runtimeModeCeiling: RuntimeMode,
  interactionModeCeiling: Schema.optional(ProviderInteractionMode),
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
  automations: Schema.optional(Schema.Array(Automation)),
  sources: Schema.Array(EventSource),
  listeners: Schema.Array(EventListener),
  upcomingEvents: Schema.Array(StreamEvent),
  recentEvents: Schema.optional(Schema.Array(StreamEvent)),
  serverTimeZone: Schema.optional(TrimmedNonEmptyString),
  logId: Schema.optional(TrimmedNonEmptyString),
});
export type EventBusSnapshot = typeof EventBusSnapshot.Type;

export function canonicalizeEventListenerAction(action: EventListenerAction): EventListenerAction {
  if (action.kind !== "bot_inbox") return action;
  const thresholds = resolveBotInboxThresholds(action);
  return {
    kind: "bot_inbox",
    botId: action.botId,
    whenIdleMinUrgency: thresholds.whenIdleMinUrgency,
    interruptMinUrgency: thresholds.interruptMinUrgency,
    ...(action.roomId !== undefined ? { roomId: action.roomId } : {}),
    ...(action.modelOverride !== undefined ? { modelOverride: action.modelOverride } : {}),
    ...(action.promptPrefix !== undefined ? { promptPrefix: action.promptPrefix } : {}),
  };
}

export function allowedOneShotActionKindsForScope(
  scopeKind: EventScope["kind"],
): ReadonlyArray<EventListenerAction["kind"]> {
  switch (scopeKind) {
    case "global":
      return [
        "bot_inbox",
        "bot_spawn_thread",
        "bot_dream",
        "room_message",
        "spawn_thread",
        "thread_wake",
        "thread_interrupt",
      ];
    case "bot":
      return ["bot_inbox", "bot_spawn_thread", "bot_dream"];
    case "channel":
      return ["room_message", "bot_inbox", "bot_spawn_thread", "bot_dream"];
    case "thread":
      return ["thread_wake", "thread_interrupt", "bot_inbox", "bot_spawn_thread", "bot_dream"];
  }
}

export function isOneShotActionAllowedForScope(
  scope: EventScope,
  action: EventListenerAction,
): boolean {
  if (!allowedOneShotActionKindsForScope(scope.kind).includes(action.kind)) {
    return false;
  }
  if (scope.kind === "bot") {
    return (
      (action.kind === "bot_inbox" ||
        action.kind === "bot_spawn_thread" ||
        action.kind === "bot_dream") &&
      action.botId === scope.botId
    );
  }
  if (scope.kind === "channel" && action.kind === "room_message") {
    return action.roomId === scope.roomId;
  }
  if (
    scope.kind === "thread" &&
    (action.kind === "thread_wake" || action.kind === "thread_interrupt")
  ) {
    return action.threadId === scope.threadId && scope.environmentId === undefined;
  }
  return true;
}

export function isEventSourceCompatibleWithListenerScope(
  sourceScope: EventSourceScope,
  listenerScope: EventScope,
): boolean {
  if (sourceScope.kind === "global" && listenerScope.kind === "global") return true;
  if (sourceScope.kind === "bot" && listenerScope.kind === "bot") {
    return sourceScope.botId === listenerScope.botId;
  }
  if (sourceScope.kind === "channel" && listenerScope.kind === "channel") {
    return sourceScope.roomId === listenerScope.roomId;
  }
  if (sourceScope.kind === "thread" && listenerScope.kind === "thread") {
    return (
      sourceScope.threadId === listenerScope.threadId && listenerScope.environmentId === undefined
    );
  }
  return false;
}

export const EventSourceUpsertInput = Schema.Struct({
  id: Schema.optional(EventSourceId),
  automationId: Schema.optional(Schema.NullOr(AutomationId)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
  icon: Schema.optional(Schema.NullOr(EventSourceIconName)),
  enabled: Schema.optional(Schema.Boolean),
  scope: EventSourceScope,
  config: EventSourceConfig,
  defaultUrgency: Schema.optional(EventUrgency),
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

export const EventSourceTriggerNowInput = Schema.Struct({
  sourceId: EventSourceId,
});
export type EventSourceTriggerNowInput = typeof EventSourceTriggerNowInput.Type;

export const EventSourceTriggerNowResult = Schema.Struct({
  source: EventSource,
  event: StreamEvent,
});
export type EventSourceTriggerNowResult = typeof EventSourceTriggerNowResult.Type;

export const EventListenerUpsertInput = Schema.Struct({
  id: Schema.optional(EventListenerId),
  automationId: Schema.optional(Schema.NullOr(AutomationId)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_LISTENER_NAME_MAX_CHARS)),
  enabled: Schema.optional(Schema.Boolean),
  once: Schema.optional(Schema.Boolean),
  awaitMode: Schema.optional(EventListenerAwaitMode),
  blocking: Schema.optional(Schema.Boolean),
  pauseBehavior: Schema.optional(EventListenerPauseBehavior),
  debounceMs: Schema.optional(
    Schema.NullOr(NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_DEBOUNCE_MS))),
  ),
  maxWaitMs: Schema.optional(
    Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_LISTENER_MAX_WAIT_MS))),
  ),
  owner: EventListenerOwner,
  scope: EventScope,
  sourceEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  sourceId: Schema.optional(Schema.NullOr(EventSourceId)),
  eventTypePattern: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS)),
  minUrgency: Schema.optional(EventUrgency),
  filters: Schema.optional(Schema.Array(EventFilterPredicate)),
  action: EventListenerAction,
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  interactionModeCeiling: Schema.optional(ProviderInteractionMode),
});
export type EventListenerUpsertInput = typeof EventListenerUpsertInput.Type;

export const EventListenerMutationResult = Schema.Struct({
  listener: EventListener,
});
export type EventListenerMutationResult = typeof EventListenerMutationResult.Type;

export const EventListenerSetEnabledInput = Schema.Struct({
  listenerId: EventListenerId,
  enabled: Schema.Boolean,
  /** When resuming a paused listener with buffered events, drop the backlog instead of flushing it. */
  discardBuffered: Schema.optional(Schema.Boolean),
  /** Set false to pause only the listener and leave its schedule running. */
  syncExclusiveBotTimerSource: Schema.optional(Schema.Boolean),
});
export type EventListenerSetEnabledInput = typeof EventListenerSetEnabledInput.Type;

export const EventListenerDeleteInput = Schema.Struct({
  listenerId: EventListenerId,
  /** Set false to keep the timer when deleting its schedule listener. */
  syncExclusiveBotTimerSource: Schema.optional(Schema.Boolean),
});
export type EventListenerDeleteInput = typeof EventListenerDeleteInput.Type;

export const EventListenerDeleteResult = Schema.Struct({
  listenerId: EventListenerId,
});
export type EventListenerDeleteResult = typeof EventListenerDeleteResult.Type;

/**
 * Public RPC input for emitting or scheduling a one-shot event on the Global Event Stream.
 * Server-verified origin metadata (thread/bot/environment) is never accepted over public RPC.
 */
export const EventEmitInput = Schema.Struct({
  sourceId: Schema.optional(Schema.NullOr(EventSourceId)),
  /** Clone eventType, scope, urgency, title, and payload from an existing event before applying overrides. */
  copyFromEventId: Schema.optional(StreamEventId),
  eventType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_TYPE_MAX_CHARS))),
  scope: Schema.optional(EventScope),
  urgency: Schema.optional(EventUrgency),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(EVENT_TITLE_MAX_CHARS))),
  payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** Omit for immediate delivery, or pass a future ISO timestamp for a one-shot scheduled event. */
  deliverAt: Schema.optional(IsoDateTime),
  /**
   * Optional single-use listener action attached exclusively to this scheduled event.
   * When cloning via `copyFromEventId`: `undefined` inherits the source event's one-shot action,
   * `null` explicitly clears it, and an action object replaces it.
   */
  oneShotAction: Schema.optional(Schema.NullOr(EventListenerAction)),
});
export type EventEmitInput = typeof EventEmitInput.Type;

export const EventEmitResult = Schema.Struct({
  event: StreamEvent,
  listener: Schema.optional(EventListener),
});
export type EventEmitResult = typeof EventEmitResult.Type;

export const EventEditInput = Schema.Struct({
  eventId: StreamEventId,
  deliverAt: Schema.optional(IsoDateTime),
  /** Pull a pending or paused scheduled event forward to fire immediately. */
  pullForward: Schema.optional(Schema.Boolean),
  /** Pause a pending scheduled event or resume a paused one. */
  paused: Schema.optional(Schema.Boolean),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(EVENT_TITLE_MAX_CHARS))),
  urgency: Schema.optional(EventUrgency),
  payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  cancel: Schema.optional(Schema.Boolean),
});
export type EventEditInput = typeof EventEditInput.Type;

export const EventEditResult = Schema.Struct({
  event: StreamEvent,
});
export type EventEditResult = typeof EventEditResult.Type;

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

export const EventCreateBotScheduleInput = Schema.Struct({
  botId: BotId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(EVENT_SOURCE_NAME_MAX_CHARS)),
  schedule: Schema.Union([EventTimerIntervalConfig, EventTimerFixedTimeConfig]),
  actionKind: Schema.Literals(["bot_inbox", "bot_dream"]),
  defaultUrgency: Schema.optional(EventUrgency),
  modelOverride: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type EventCreateBotScheduleInput = typeof EventCreateBotScheduleInput.Type;

export const EventAttachPresetResult = Schema.Struct({
  source: EventSource,
  listener: EventListener,
});
export type EventAttachPresetResult = typeof EventAttachPresetResult.Type;

export class EventBusError extends Schema.TaggedError<EventBusError>()("EventBusError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
