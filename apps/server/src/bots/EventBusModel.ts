import {
  BotId,
  BotRoomId,
  EVENT_LISTENER_NAME_MAX_CHARS,
  EVENT_SOURCE_NAME_MAX_CHARS,
  EVENT_TITLE_MAX_CHARS,
  EnvironmentId,
  EventBusError,
  type EventBusSnapshot,
  EventFilterPredicate,
  type EventGroup,
  EventGroupGap,
  type EventListener,
  EventListenerAction,
  EventListenerAwaitMode,
  EventListenerId,
  type EventListenerOwner,
  EventListenerPauseBehavior,
  EventListenerSystemKind,
  type EventScope,
  type EventSource,
  type EventSourceConfig,
  EventSourceConfig as EventSourceConfigSchema,
  EventSourceForecastItem,
  type EventSourceId,
  type EventSourceScope,
  type EventUrgency,
  ProviderInteractionMode,
  RuntimeMode,
  StreamEvent,
  type StreamEventId,
  StreamEventStatus,
  ThreadId,
  normalizeLegacyUrgencyToTier,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as Mac from "effect/crypto/Mac";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Semaphore from "effect/Semaphore";

import type * as PeerLinks from "../peer/PeerLinks.ts";
import { matchesEventFilters, matchesEventPattern } from "./BotPrompts.ts";

import { nextScheduledRunAt } from "../events/Schedule.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type { WebhookRequest } from "../webhooks/webhookTemplate.ts";
import type { BotDatabase } from "./BotDatabase.ts";

export const WEBHOOK_MAX_QUEUED_PER_SOURCE = 20;
export const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
export const WEBHOOK_RATE_WINDOW_MS = 60_000;

export const clampEventTitle = (value: string): string =>
  value.trim().slice(0, EVENT_TITLE_MAX_CHARS);
export const clampSourceName = (value: string, fallback: string): string => {
  const trimmed = value.trim().slice(0, EVENT_SOURCE_NAME_MAX_CHARS).trim();
  return trimmed.length > 0 ? trimmed : fallback.slice(0, EVENT_SOURCE_NAME_MAX_CHARS);
};
export const clampListenerName = (value: string, fallback: string): string => {
  const trimmed = value.trim().slice(0, EVENT_LISTENER_NAME_MAX_CHARS).trim();
  return trimmed.length > 0 ? trimmed : fallback.slice(0, EVENT_LISTENER_NAME_MAX_CHARS);
};
export const redactWebhookPath = (
  rawPath: string | undefined,
  sourceId: EventSourceId,
  token?: string,
): string => {
  const fallback = `/api/hooks/${encodeURIComponent(sourceId)}`;
  if (!rawPath) return fallback;
  let sanitized = rawPath;
  if (token) {
    const encodedToken = encodeURIComponent(token);
    if (sanitized.endsWith(`/${token}`)) {
      sanitized = sanitized.slice(0, -(token.length + 1));
    } else if (sanitized.endsWith(`/${encodedToken}`)) {
      sanitized = sanitized.slice(0, -(encodedToken.length + 1));
    }
  }
  sanitized = sanitized.replace(/(\/(?:api\/)?(?:hooks|webhooks)\/[^/?#]+)\/[^/?#]+/i, "$1");
  return sanitized || fallback;
};

export type EventCallerAuthority =
  | { readonly kind: "system" }
  | { readonly kind: "user" }
  | { readonly kind: "source"; readonly sourceKind: "mcp_push" | "webhook" }
  | {
      readonly kind: "agent";
      readonly owner: EventListenerOwner;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly forbidGlobalScope?: boolean;
      readonly forbidThreadSpawning?: boolean;
    };

export interface EventSourceAccessGuard {
  readonly authorizeExisting?: (
    existing: EventSource & { readonly createdByAgent: boolean },
  ) => Effect.Effect<void, EventBusError>;
  readonly authority: EventCallerAuthority;
  readonly createdByAgent?: boolean;
}

export type EventBufferReason = "paused" | "blocked" | "debounce";

export type EventRemoteDeliveryStatus = "delivered" | "blocked" | "retry" | "dropped";

export interface EventRemoteDeliveryResult {
  readonly status: EventRemoteDeliveryStatus;
  /** Live listener revision after settlement/buffering, for optimistic cursor advance. */
  readonly postRevision?: number;
}

export type RemoteSubscribedListener = EventListener & {
  readonly revision: number;
};

export interface PeerPullRestriction {
  /** Minimum remote sequence (exclusive) enforced by a bounded watch grant. */
  readonly minSeq?: number;
  /** Remote log ID the grant's minSeq applies to; ignored when the log has since reset. */
  readonly logId?: string | null;
  /** Restrict pulled events strictly to authoritative server thread lifecycle events. */
  readonly systemLifecycleOnly?: boolean;
}

export interface PeerThreadPullGrant {
  readonly minSeq: number;
  readonly logId: string | null;
}

export type EventBusPeerFrontierCapturer = (
  listener: EventListener,
) => Effect.Effect<{ readonly logId: string; readonly latestSeq: number } | null>;

export function peerSubscriptionCursorKey(input: {
  readonly listenerId: EventListener["id"];
}): string {
  return `listener:${input.listenerId}`;
}

export const REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
  "thread.queued_cancelled",
  "thread.needs_input",
  "thread.deleted",
]);

export function buildEventFilterContext(event: StreamEvent): Record<string, unknown> {
  // Spread payload first so untrusted payload fields can NEVER forge or override
  // authoritative server-side event identity or provenance (eventId/createdBy*/isWebhook).
  return {
    ...event.payload,
    eventId: event.id,
    createdBySystem: event.createdBySystem === true,
    isWebhook: event.isWebhook === true,
    createdByThreadId: event.createdByThreadId ?? null,
    createdByBotId: event.createdByBotId ?? null,
    createdByEnvironmentId: event.createdByEnvironmentId ?? "",
  };
}

export function eventMatchesListener(
  listener: EventListener,
  event: StreamEvent,
  options?: { readonly ignoreScope?: boolean },
): boolean {
  if (!options?.ignoreScope) {
    const lScope = encodeScopeColumns(listener.scope);
    const eScope = encodeScopeColumns(event.scope);
    if (lScope.scopeKind !== eScope.scopeKind || lScope.scopeId !== eScope.scopeId) {
      return false;
    }
  }
  if (listener.sourceId !== null && listener.sourceId !== event.sourceId) {
    return false;
  }
  if (event.urgency < (listener.minUrgency ?? 1)) {
    return false;
  }
  if (!matchesEventPattern(listener.eventTypePattern, event.eventType)) {
    return false;
  }
  // Built-in remote thread_watch listeners only trust authoritative T3 server lifecycle events
  // (createdBySystem === true, never omitted/false, never agent-emitted or user RPC events).
  const isRemoteThreadWatch =
    listener.systemKind === "thread_watch" && listener.sourceEnvironmentId != null;
  if (isRemoteThreadWatch) {
    if (
      event.createdBySystem !== true ||
      event.createdByThreadId != null ||
      event.createdByBotId != null ||
      (event.eventType === "thread.queued_cancelled" &&
        !listener.filters.some((f) => f.fieldPath === "runId" && typeof f.equals === "string")) ||
      !REMOTE_THREAD_WATCH_LIFECYCLE_EVENTS.has(event.eventType)
    ) {
      return false;
    }
  }
  const filterTarget = buildEventFilterContext(event);
  if (matchesEventFilters(filterTarget, listener.filters)) {
    return true;
  }
  // If a remote thread_watch is bound to a specific runId, still match authoritative
  // thread.deleted tombstones or thread-level stop interrupts (which carry no runId)
  // for that watched thread without comparing cross-machine wall clocks.
  if (
    isRemoteThreadWatch &&
    (event.eventType === "thread.deleted" ||
      (event.eventType === "thread.interrupted" && event.payload.runId == null))
  ) {
    const nonRunFilters = listener.filters.filter((f) => f.fieldPath !== "runId");
    return matchesEventFilters(filterTarget, nonRunFilters);
  }
  return false;
}

export interface EventListenerUpsertOptions {
  readonly authority: EventCallerAuthority;
  readonly interactionModeCeiling?: ProviderInteractionMode;
  readonly isCatchAllThreadListener?: boolean;
  readonly allowOwnerTransfer?: boolean;
  readonly systemKind?: EventListenerSystemKind | null;
  /** Optional paired stream event id whose lifecycle is tied to this listener (e.g. fallback quota timer). */
  readonly pairedEventId?: StreamEventId | null;
  /** Optional explicit predicted wake timestamp to mirror into the thread's snooze/working wait entry. */
  readonly nextFireAt?: string | null;
}

export interface EventEmitOrigin {
  readonly authority: EventCallerAuthority;
  /** Deterministic ID for idempotent system lifecycle replay across restarts. */
  readonly eventId?: StreamEventId;
  /** Deterministic IDs aligned with `emitBatch` inputs for idempotent batch replay. */
  readonly eventIds?: ReadonlyArray<StreamEventId>;
  /** Subject thread/bot provenance attached ONLY when `authority.kind === "system"`. */
  readonly systemCreatedByThreadId?: ThreadId | null;
  readonly systemCreatedByBotId?: BotId | null;
  readonly createdByEnvironmentId?: EnvironmentId | null;
  readonly requireFutureDeliverAt?: boolean;
}

export function isSystemLiveModeListenerKind(
  systemKind: EventListenerSystemKind | null | undefined,
): boolean {
  return (
    systemKind === "quota_resume" ||
    systemKind === "pull_request_watch" ||
    systemKind === "thread_watch"
  );
}

export interface EventBusActionExecution {
  /** Primary (latest) event in the delivery batch. */
  readonly event: StreamEvent;
  /** Full EventGroup envelope delivered to this listener (1-item group for immediate deliveries). */
  readonly group: EventGroup;
  readonly listener: EventListener;
  /** Original unredacted webhook request kept server-side for faithful template rendering until terminal state. */
  readonly rawWebhookRequest?: WebhookRequest | undefined;
  /** Per-event unredacted webhook requests for grouped buffered deliveries. */
  readonly rawWebhookRequests?: ReadonlyMap<StreamEventId, WebhookRequest> | undefined;
  /**
   * Optional idempotency key overriding `event.id` for downstream actions (such as remote peer
   * deliveries keyed by `(sourceEnvironmentId, remoteLogId, seq)` across peer log resets).
   */
  readonly deliveryKey?: string | undefined;
}

export type EventBusActionOutcome = "handled" | "silent" | "ignored" | "retry";

/**
 * Executes a matched listener action.
 * `"handled"` & `"silent"` consume `once` (only `"handled"` counts as active delivery); `"ignored"` skips; `"retry"` backs off.
 */
export type EventBusActionExecutor = (
  execution: EventBusActionExecution,
) => Effect.Effect<EventBusActionOutcome, never>;

export const MAX_EVENT_DELIVERY_ATTEMPTS = 5;

export interface EventBusWebhookRequest {
  readonly sourceId: EventSourceId;
  readonly token: string;
  readonly method: string;
  readonly path?: string;
  readonly query?: string;
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly relayDeliveryId?: string;
  readonly relayReceivedAt?: string;
}

export const redactEventBusSnapshotForReadOnly = (snapshot: EventBusSnapshot): EventBusSnapshot => {
  const webhookSourceIds = new Set(
    snapshot.sources
      .filter((source) => source.config.kind === "webhook")
      .map((source) => source.id),
  );
  const redactEvent = (event: StreamEvent): StreamEvent =>
    event.isWebhook === true ||
    event.eventType.startsWith("webhook.") ||
    (event.sourceId !== null && webhookSourceIds.has(event.sourceId))
      ? { ...event, title: event.eventType, payload: {} }
      : event;
  return {
    ...snapshot,
    sources: snapshot.sources.map(({ webhookUrl: _webhookUrl, ...source }) => source),
    upcomingEvents: snapshot.upcomingEvents.map(redactEvent),
    ...(snapshot.recentEvents !== undefined
      ? { recentEvents: snapshot.recentEvents.map(redactEvent) }
      : {}),
  };
};

export type EventBusWebhookOutcome =
  | {
      readonly ok: true;
      readonly eventId: StreamEventId | null;
      readonly outcome?: "accepted" | "filtered" | "duplicate" | "coalesced";
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly outcome?: string;
    };

export interface EventSourceRow {
  readonly source_id: string;
  readonly automation_id?: string | null;
  readonly automation_suspended?: number | null;
  readonly kind: string;
  readonly name: string;
  readonly icon: string | null;
  readonly enabled: number;
  readonly paused_by_archive?: number | null;
  readonly quarantined?: number | null;
  readonly default_urgency: number;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly config_json: string;
  readonly webhook_token_hash: string | null;
  readonly webhook_secret: string | null;
  readonly next_fire_at: string | null;
  readonly forecast_json?: string | null;
  readonly last_fired_at: string | null;
  readonly fire_count: number;
  readonly created_by_agent?: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface StreamEventRow {
  readonly event_id: string;
  readonly seq?: number | null;
  readonly is_webhook?: number | null;
  readonly created_by_system?: number | null;
  readonly paused_by_archive?: number | null;
  readonly quarantined?: number | null;
  readonly source_id: string | null;
  readonly published_source_id?: string | null;
  readonly created_by_bot_id: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_by_environment_id: string | null;
  readonly event_type: string;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly urgency: string | null;
  readonly title: string;
  readonly payload_json: string;
  readonly deliver_at: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_retry_at: string | null;
  readonly raw_webhook_request_json?: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

export interface EventListenerRow {
  readonly listener_id: string;
  readonly automation_id?: string | null;
  readonly automation_suspended?: number | null;
  readonly name: string;
  readonly enabled: number;
  readonly user_paused?: number | null;
  readonly revision?: number | null;
  readonly flush_attempts?: number | null;
  readonly paused_by_archive?: number | null;
  readonly paused_by_unlink?: number | null;
  readonly quarantined?: number | null;
  readonly once: number;
  readonly await_mode?: string | null;
  readonly blocking?: number | null;
  readonly pause_behavior?: string | null;
  readonly debounce_ms?: number | null;
  readonly max_wait_ms?: number | null;
  readonly debounce_started_at?: string | null;
  readonly debounce_flush_at?: string | null;
  readonly flush_retry_at?: string | null;
  readonly system_kind?: string | null;
  readonly paired_event_id?: string | null;
  readonly next_fire_at?: string | null;
  readonly is_catch_all_thread_listener?: number | null;
  readonly owner_kind: string;
  readonly owner_id: string;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly source_environment_id?: string | null;
  readonly source_id: string | null;
  readonly remote_source_id?: string | null;
  readonly event_type_pattern: string;
  readonly min_urgency: number;
  readonly filter_json: string;
  readonly action_kind: string;
  readonly action_config_json: string;
  readonly runtime_mode_ceiling: string;
  readonly interaction_mode_ceiling?: string | null;
  readonly last_triggered_at: string | null;
  readonly trigger_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export const decodeSourceConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EventSourceConfigSchema),
);
export const encodeSourceConfig = Schema.encodeUnknownEffect(
  Schema.fromJsonString(EventSourceConfigSchema),
);
export const decodeSourceForecastOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(EventSourceForecastItem)),
);
export const encodeSourceForecastOption = Schema.encodeUnknownOption(
  Schema.fromJsonString(Schema.Array(EventSourceForecastItem)),
);
const decodeAwaitMode = Schema.decodeUnknownOption(EventListenerAwaitMode);
const decodePauseBehavior = Schema.decodeUnknownOption(EventListenerPauseBehavior);
const decodeSystemKind = Schema.decodeUnknownOption(EventListenerSystemKind);
export const decodeFilters = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(EventFilterPredicate)),
);
export const encodeFilters = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(EventFilterPredicate)),
);
export const decodeAction = Schema.decodeUnknownEffect(Schema.fromJsonString(EventListenerAction));
export const decodeStreamEventOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(StreamEvent),
);
export const encodeStreamEventOption = Schema.encodeUnknownOption(
  Schema.fromJsonString(StreamEvent),
);
export const decodeEventGroupGapOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(EventGroupGap),
);
export const encodeEventGroupGapOption = Schema.encodeUnknownOption(
  Schema.fromJsonString(EventGroupGap),
);
export const encodeAction = Schema.encodeUnknownEffect(Schema.fromJsonString(EventListenerAction));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeProviderInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);
const RawWebhookRequestJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    path: Schema.String,
    query: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    bodyText: Schema.String,
  }),
);
export const decodeRawWebhookRequestOption = Schema.decodeUnknownOption(
  RawWebhookRequestJsonSchema,
);
export const encodeRawWebhookRequestOption = Schema.encodeUnknownOption(
  RawWebhookRequestJsonSchema,
);
export const persistedRuntimeMode = (value: unknown) =>
  Option.getOrNull(decodeRuntimeMode(value)) ?? "approval-required";

export function listenerLifecycle(row: Pick<EventListenerRow, "await_mode" | "system_kind">) {
  return {
    awaitMode: Option.getOrNull(decodeAwaitMode(row.await_mode)) ?? "none",
    systemKind: Option.getOrNull(decodeSystemKind(row.system_kind)),
  } as const;
}

export function listenerSettings(row: EventListenerRow) {
  return {
    ...listenerLifecycle(row),
    ...(row.enabled === 0 &&
    row.user_paused !== 1 &&
    row.paused_by_archive !== 1 &&
    row.paused_by_unlink !== 1 &&
    (row.paired_event_id || row.system_kind === "thread_watch")
      ? { managedInactive: true as const }
      : {}),
    pauseBehavior: Option.getOrNull(decodePauseBehavior(row.pause_behavior)) ?? "buffer",
    runtimeModeCeiling: persistedRuntimeMode(row.runtime_mode_ceiling),
    interactionModeCeiling:
      Option.getOrNull(decodeProviderInteractionMode(row.interaction_mode_ceiling ?? "default")) ??
      "plan",
  } as const;
}

export const decodeStreamStatus = Schema.decodeUnknownOption(StreamEventStatus);

export function decodeUrgencyTier(value: unknown, fallback: EventUrgency): EventUrgency {
  if (value === 1 || value === 2 || value === 3 || value === 4 || value === 5) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return fallback;
    if (
      trimmed === "1" ||
      trimmed === "2" ||
      trimmed === "3" ||
      trimmed === "4" ||
      trimmed === "5"
    ) {
      return Number(trimmed) as EventUrgency;
    }
    return normalizeLegacyUrgencyToTier(trimmed);
  }
  return fallback;
}

// Only the listener created with a schedule owns its timer, even if another becomes its sole subscriber.
export const scheduleListenerId = (sourceId: string) =>
  EventListenerId.make(`evtlis:schedule:${sourceId}`);

export function ownerIdOf(owner: EventListenerOwner): string {
  switch (owner.kind) {
    case "global":
      return "global";
    case "bot":
      return owner.botId;
    case "room":
      return owner.roomId;
    case "thread":
      return owner.threadId;
  }
}

export function deriveOwnerForOneShotAction(action: EventListenerAction): EventListenerOwner {
  switch (action.kind) {
    case "bot_inbox":
    case "bot_spawn_thread":
    case "bot_dream":
      return { kind: "bot", botId: action.botId };
    case "room_message":
      return { kind: "room", roomId: action.roomId };
    case "thread_wake":
    case "thread_unsnooze":
    case "thread_interrupt":
      return { kind: "thread", threadId: action.threadId };
    case "spawn_thread":
      return { kind: "global" };
  }
}

export const eventBusError = (message: string, cause?: unknown): EventBusError =>
  new EventBusError({ message, ...(cause === undefined ? {} : { cause }) });

const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJsonOption = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const encodePayloadJsonSafe = (payload: Record<string, unknown>): string => {
  const encoded = encodeUnknownJsonOption(payload);
  return encoded._tag === "Some" ? encoded.value : "{}";
};

export const parseWebhookJsonBody = (bodyText: string): Record<string, unknown> => {
  if (bodyText.trim().length === 0) return {};
  const decoded = decodeUnknownJsonOption(bodyText);
  if (decoded._tag === "None") {
    return { rawBody: bodyText.slice(0, 8_000) };
  }
  const json = decoded.value;
  return json !== null && typeof json === "object" && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : { value: json };
};

const isEventBusError = Schema.is(EventBusError);

export const mapEventError = (fallback: string) =>
  Effect.mapError((cause: unknown): EventBusError =>
    isEventBusError(cause) ? cause : eventBusError(fallback, cause),
  );

export function encodeScopeColumns(scope: EventScope | EventSourceScope): {
  readonly scopeKind: string;
  readonly scopeId: string | null;
} {
  switch (scope.kind) {
    case "global":
      return { scopeKind: "global", scopeId: null };
    case "thread":
      return {
        scopeKind: "thread",
        scopeId:
          "environmentId" in scope && scope.environmentId
            ? `${scope.environmentId}\0${scope.threadId}`
            : scope.threadId,
      };
    case "bot":
      return { scopeKind: "bot", scopeId: scope.botId };
    case "channel":
      return { scopeKind: "channel", scopeId: scope.roomId };
  }
}

export function decodeScopeColumns(scopeKind: string, scopeId: string | null): EventScope {
  if (scopeKind === "thread" && scopeId !== null) {
    const sep = scopeId.indexOf("\0");
    if (sep > 0) {
      return {
        kind: "thread",
        environmentId: EnvironmentId.make(scopeId.slice(0, sep)),
        threadId: ThreadId.make(scopeId.slice(sep + 1)),
      };
    }
    return { kind: "thread", threadId: ThreadId.make(scopeId) };
  }
  if (scopeKind === "bot" && scopeId !== null) {
    return { kind: "bot", botId: BotId.make(scopeId) };
  }
  if (scopeKind === "channel" && scopeId !== null) {
    return { kind: "channel", roomId: BotRoomId.make(scopeId) };
  }
  return { kind: "global" };
}

export function decodeSourceScopeColumns(
  scopeKind: string,
  scopeId: string | null,
): EventSourceScope {
  if (scopeKind === "bot" && scopeId !== null) {
    return { kind: "bot", botId: BotId.make(scopeId) };
  }
  if (scopeKind === "channel" && scopeId !== null) {
    return { kind: "channel", roomId: BotRoomId.make(scopeId) };
  }
  if (scopeKind === "thread" && scopeId !== null) {
    const sep = scopeId.indexOf("\0");
    return {
      kind: "thread",
      threadId: ThreadId.make(sep > 0 ? scopeId.slice(sep + 1) : scopeId),
    };
  }
  return { kind: "global" };
}

export function decodeOwnerColumns(ownerKind: string, ownerId: string): EventListenerOwner {
  if (ownerKind === "global") return { kind: "global" };
  if (ownerKind === "thread") return { kind: "thread", threadId: ThreadId.make(ownerId) };
  if (ownerKind === "room") return { kind: "room", roomId: BotRoomId.make(ownerId) };
  return { kind: "bot", botId: BotId.make(ownerId) };
}

export interface AutomationRow {
  readonly automation_id: string;
  readonly name: string;
  readonly enabled: number;
  readonly owner_kind: string;
  readonly owner_id: string;
  readonly created_by_agent?: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export function parsePayloadJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function computeNextFireAt(
  config: EventSourceConfig,
  from: DateTime.DateTime,
): string | null {
  if (config.kind === "timer_interval") {
    const next = nextScheduledRunAt({ type: "interval", everyMs: config.everyMs }, from);
    return next ? DateTime.formatIso(next) : null;
  }
  if (config.kind === "timer_fixed_time") {
    const zonedFrom = (() => {
      if (config.timeZone) {
        const named = DateTime.setZoneNamed(from, config.timeZone);
        if (named._tag === "Some") return named.value;
      }
      return DateTime.setZone(from, DateTime.zoneMakeLocal());
    })();
    const next = nextScheduledRunAt(
      {
        type: "fixed_time",
        timeOfDay: config.timeOfDay,
        ...(config.weekdays ? { weekdays: config.weekdays } : {}),
      },
      zonedFrom,
    );
    return next ? DateTime.formatIso(next) : null;
  }
  return null;
}

export function getServerLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim().length > 0 ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

export interface EventBusRuntime {
  readonly sql: BotDatabase["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly digest: Digest.Digest["Service"];
  readonly mac: Mac.Mac["Service"];
  readonly managedPolicyOption: Option.Option<ManagedPolicy.ManagedPolicy["Service"]>;
  readonly threadManagementOption: Option.Option<
    ThreadManagementService.ThreadManagementService["Service"]
  >;
  readonly peerLinksOption: Option.Option<PeerLinks.PeerLinks["Service"]>;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly mutationPermit: Semaphore.Semaphore;
  readonly listenerMutationPermit: Semaphore.Semaphore;
  readonly eventDispatchPermit: Semaphore.Semaphore;
  readonly sweepPermit: Semaphore.Semaphore;
  readonly webhookClaimPermit: Semaphore.Semaphore;
  readonly inFlightEvents: Set<string>;
  readonly inFlightThreadFlushes: Set<string>;
  readonly webhookRateWindows: Map<string, Array<number>>;
  readonly changes: PubSub.PubSub<void>;
  readonly executorRef: Ref.Ref<EventBusActionExecutor | null>;
  readonly peerFrontierCapturerRef: Ref.Ref<EventBusPeerFrontierCapturer | null>;
  readonly sha256HexEffect: (value: string) => Effect.Effect<string>;
  readonly nowDateTime: Effect.Effect<DateTime.Utc>;
  readonly nowIso: Effect.Effect<string>;
  readonly notifyChanged: Effect.Effect<void>;
  readonly makeId: (prefix: string) => Effect.Effect<string>;
  readonly allocateNextEventSeq: Effect.Effect<number, EventBusError>;
  readonly buildWebhookUrl: (
    sourceId: EventSourceId,
    plaintextToken: string,
  ) => Effect.Effect<string>;
}

export type PendingEvent = Pick<
  StreamEvent,
  "id" | "sourceId" | "eventType" | "scope" | "urgency" | "title" | "payload" | "isWebhook"
>;

// Call inside the transaction that updates the source, listener or webhook receipt.
export const insertStreamEvent = Effect.fn("EventBusService.insertStreamEvent")(function* (
  { sql, allocateNextEventSeq }: EventBusRuntime,
  event: PendingEvent,
  now: string,
  {
    origin,
    deliverAt = now,
    coalesceKey = null,
    rawRequest = null,
  }: {
    origin?: EventEmitOrigin;
    deliverAt?: string;
    coalesceKey?: string | null;
    rawRequest?: string | null;
  } = {},
) {
  const authority = origin?.authority;
  const owner = authority?.kind === "agent" ? authority.owner : undefined;
  const system = authority?.kind === "system";
  const botId = system ? origin?.systemCreatedByBotId : owner?.kind === "bot" ? owner.botId : null;
  const threadId = system
    ? origin?.systemCreatedByThreadId
    : owner?.kind === "thread"
      ? owner.threadId
      : null;
  const environmentId = origin?.createdByEnvironmentId;
  const { scopeKind, scopeId } = encodeScopeColumns(event.scope);
  // Delayed and coalescing events must not advance peer cursors before publication.
  const seq = deliverAt <= now ? yield* allocateNextEventSeq : 0;
  yield* sql`
   INSERT INTO event_stream (
     event_id, seq, is_webhook, created_by_system, paused_by_archive, source_id, published_source_id,
     created_by_bot_id, created_by_thread_id, created_by_environment_id,
     event_type, scope_kind, scope_id, urgency, title, payload_json, deliver_at, status,
     coalesce_key, raw_webhook_request_json, created_at, delivered_at
   ) VALUES (
     ${event.id}, ${seq}, ${event.isWebhook ? 1 : 0}, ${system ? 1 : 0}, 0, ${event.sourceId}, ${event.sourceId},
     ${botId ?? null}, ${threadId ?? null}, ${environmentId ?? null},
     ${event.eventType}, ${scopeKind}, ${scopeId}, ${String(event.urgency)}, ${event.title},
     ${encodePayloadJsonSafe(event.payload)}, ${deliverAt}, 'pending', ${coalesceKey}, ${rawRequest}, ${now}, NULL
   )
 `;
  return {
    ...event,
    seq,
    ...(botId ? { createdByBotId: botId } : {}),
    ...(threadId ? { createdByThreadId: threadId } : {}),
    ...(environmentId ? { createdByEnvironmentId: environmentId } : {}),
    ...(system ? { createdBySystem: true } : {}),
    deliverAt,
    status: "pending",
    createdAt: now,
    deliveredAt: null,
  } satisfies StreamEvent;
});
