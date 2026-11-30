import {
  BotId,
  BotNotificationUrgency,
  BotRoomId,
  CommandId,
  EventBusError,
  type EventBusSnapshot,
  type EventBusSubscribeInput,
  type EventCancelInput,
  type EventCancelResult,
  type EventAttachBotDreamingPresetInput,
  type EventAttachBotHeartbeatPresetInput,
  type EventAttachPresetResult,
  type EventEmitInput,
  type EventEmitResult,
  EventFilterPredicate,
  type EventListener,
  EventListenerAction,
  type EventListenerDeleteInput,
  type EventListenerDeleteResult,
  EventListenerId,
  type EventListenerMutationResult,
  type EventListenerOwner,
  type EventListenerSetEnabledInput,
  type EventListenerUpsertInput,
  type EventScope,
  type EventSource,
  EventSourceConfig,
  type EventSourceDeleteInput,
  type EventSourceDeleteResult,
  EventSourceId,
  type EventSourceMutationResult,
  type EventSourceRotateWebhookTokenInput,
  type EventSourceScope,
  type EventSourceSetEnabledInput,
  type EventSourceUpsertInput,
  RuntimeMode,
  ScheduledTaskId,
  type StreamEvent,
  StreamEventId,
  StreamEventStatus,
  ThreadId,
  isRuntimeModeAbove,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ExternalMcpPushNotification } from "../mcp/ExternalMcpServers.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { ScheduledTaskWebhookOrigin } from "../scheduledTasks/ScheduledTaskService.ts";
import {
  constantTimeEquals,
  verifyWebhookSignature,
} from "../scheduledTasks/webhookVerification.ts";
import { BotDatabase } from "./BotDatabase.ts";
import { matchesEventFilters, matchesEventPattern } from "./BotPrompts.ts";

export interface EventBusActionExecution {
  readonly event: StreamEvent;
  readonly listener: EventListener;
}

export type EventBusActionOutcome = "handled" | "silent" | "ignored" | "retry";

/**
 * Executes a matched listener action.
 * `"handled"` & `"silent"` consume `once` (only `"handled"` counts as active delivery); `"ignored"` skips; `"retry"` backs off.
 */
export type EventBusActionExecutor = (
  execution: EventBusActionExecution,
) => Effect.Effect<EventBusActionOutcome, never>;

const MAX_EVENT_DELIVERY_ATTEMPTS = 5;

export interface EventBusWebhookRequest {
  readonly sourceId: EventSourceId;
  readonly token: string;
  readonly method: string;
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly relayDeliveryId?: string;
  readonly relayReceivedAt?: string;
}

export type EventBusWebhookOutcome =
  | { readonly ok: true; readonly eventId: StreamEventId }
  | { readonly ok: false; readonly status: number; readonly error: string };

interface EventSourceRow {
  readonly source_id: string;
  readonly kind: string;
  readonly name: string;
  readonly icon: string | null;
  readonly enabled: number;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly config_json: string;
  readonly target_bot_ids_json: string | null;
  readonly webhook_token_hash: string | null;
  readonly webhook_secret: string | null;
  readonly next_fire_at: string | null;
  readonly last_fired_at: string | null;
  readonly fire_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface StreamEventRow {
  readonly event_id: string;
  readonly source_id: string | null;
  readonly event_type: string;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly urgency: string | null;
  readonly target_bot_ids_json: string | null;
  readonly title: string;
  readonly payload_json: string;
  readonly deliver_at: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_retry_at: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

interface EventListenerRow {
  readonly listener_id: string;
  readonly name: string;
  readonly enabled: number;
  readonly once: number;
  readonly owner_kind: string;
  readonly owner_id: string;
  readonly scope_kind: string;
  readonly scope_id: string | null;
  readonly source_id: string | null;
  readonly event_type_pattern: string;
  readonly filter_json: string;
  readonly action_kind: string;
  readonly action_config_json: string;
  readonly runtime_mode_ceiling: string;
  readonly last_triggered_at: string | null;
  readonly trigger_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeSourceConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(EventSourceConfig));
const encodeSourceConfig = Schema.encodeUnknownEffect(Schema.fromJsonString(EventSourceConfig));
const decodeFilters = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(EventFilterPredicate)),
);
const encodeFilters = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(EventFilterPredicate)),
);
const decodeAction = Schema.decodeUnknownEffect(Schema.fromJsonString(EventListenerAction));
const encodeAction = Schema.encodeUnknownEffect(Schema.fromJsonString(EventListenerAction));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeStreamStatus = Schema.decodeUnknownOption(StreamEventStatus);
const decodeUrgency = Schema.decodeUnknownOption(BotNotificationUrgency);
const decodeTargetBotIdsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(BotId)),
);
const encodeTargetBotIds = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Array(BotId)));

function parseTargetBotIdsJson(raw: string | null | undefined): ReadonlyArray<BotId> | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  const decoded = decodeTargetBotIdsOption(raw);
  // Fail closed on corrupt/unparseable allow-lists instead of silently widening to unrestricted.
  if (decoded._tag === "None") return [];
  return decoded.value;
}

function ownerIdOf(owner: EventListenerOwner): string {
  switch (owner.kind) {
    case "bot":
      return owner.botId;
    case "room":
      return owner.roomId;
    case "thread":
      return owner.threadId;
  }
}

const eventBusError = (message: string, cause?: unknown): EventBusError =>
  new EventBusError({ message, ...(cause === undefined ? {} : { cause }) });

const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJsonOption = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const encodePayloadJsonSafe = (payload: Record<string, unknown>): string => {
  const encoded = encodeUnknownJsonOption(payload);
  return encoded._tag === "Some" ? encoded.value : "{}";
};

const parseWebhookJsonBody = (bodyText: string): Record<string, unknown> => {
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

const mapUnknownEventError =
  (fallback: string) =>
  (cause: unknown): EventBusError =>
    isEventBusError(cause) ? cause : eventBusError(fallback, cause);

function encodeScopeColumns(scope: EventScope | EventSourceScope): {
  readonly scopeKind: string;
  readonly scopeId: string | null;
} {
  switch (scope.kind) {
    case "global":
      return { scopeKind: "global", scopeId: null };
    case "thread":
      return { scopeKind: "thread", scopeId: scope.threadId };
    case "bot":
      return { scopeKind: "bot", scopeId: scope.botId };
    case "channel":
      return { scopeKind: "channel", scopeId: scope.roomId };
  }
}

function decodeScopeColumns(scopeKind: string, scopeId: string | null): EventScope {
  if (scopeKind === "thread" && scopeId !== null) {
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

function decodeSourceScopeColumns(scopeKind: string, scopeId: string | null): EventSourceScope {
  if (scopeKind === "bot" && scopeId !== null) {
    return { kind: "bot", botId: BotId.make(scopeId) };
  }
  if (scopeKind === "channel" && scopeId !== null) {
    return { kind: "channel", roomId: BotRoomId.make(scopeId) };
  }
  return { kind: "global" };
}

function decodeOwnerColumns(ownerKind: string, ownerId: string): EventListenerOwner {
  if (ownerKind === "thread") return { kind: "thread", threadId: ThreadId.make(ownerId) };
  if (ownerKind === "room") return { kind: "room", roomId: BotRoomId.make(ownerId) };
  return { kind: "bot", botId: BotId.make(ownerId) };
}

function parsePayloadJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function computeNextFireAt(config: EventSourceConfig, from: DateTime.DateTime): string | null {
  if (config.kind === "timer_interval") {
    const next = nextScheduledRunAt({ type: "interval", everyMs: config.everyMs }, from);
    return next ? DateTime.formatIso(next) : null;
  }
  if (config.kind === "timer_fixed_time") {
    const next = nextScheduledRunAt(
      {
        type: "fixed_time",
        timeOfDay: config.timeOfDay,
        ...(config.weekdays ? { weekdays: config.weekdays } : {}),
      },
      from,
    );
    return next ? DateTime.formatIso(next) : null;
  }
  return null;
}

export class EventBusService extends Context.Service<
  EventBusService,
  {
    readonly snapshot: (
      input?: EventBusSubscribeInput,
    ) => Effect.Effect<EventBusSnapshot, EventBusError>;
    readonly subscribe: (
      input?: EventBusSubscribeInput,
    ) => Stream.Stream<EventBusSnapshot, EventBusError>;
    readonly onChange: Stream.Stream<void>;
    readonly upsertSource: (
      input: EventSourceUpsertInput,
    ) => Effect.Effect<EventSourceMutationResult, EventBusError>;
    readonly setSourceEnabled: (
      input: EventSourceSetEnabledInput,
    ) => Effect.Effect<EventSourceMutationResult, EventBusError>;
    readonly deleteSource: (
      input: EventSourceDeleteInput,
    ) => Effect.Effect<EventSourceDeleteResult, EventBusError>;
    readonly rotateWebhookToken: (
      input: EventSourceRotateWebhookTokenInput,
    ) => Effect.Effect<EventSourceMutationResult, EventBusError>;
    readonly upsertListener: (
      input: EventListenerUpsertInput,
    ) => Effect.Effect<EventListenerMutationResult, EventBusError>;
    readonly setListenerEnabled: (
      input: EventListenerSetEnabledInput,
    ) => Effect.Effect<EventListenerMutationResult, EventBusError>;
    readonly deleteListener: (
      input: EventListenerDeleteInput,
    ) => Effect.Effect<EventListenerDeleteResult, EventBusError>;
    readonly emit: (
      input: EventEmitInput & { readonly createdByBotId?: BotId | null },
    ) => Effect.Effect<EventEmitResult, EventBusError>;
    readonly cancelEvent: (
      input: EventCancelInput,
    ) => Effect.Effect<EventCancelResult, EventBusError>;
    readonly cancelCallerOwnedEvent: (input: {
      readonly eventId: StreamEventId;
      readonly owner: EventListenerOwner;
    }) => Effect.Effect<EventCancelResult, EventBusError>;
    readonly listUpcomingForScope: (
      scope: EventScope,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<StreamEvent>, EventBusError>;
    readonly listListenersForOwner: (
      owner: EventListenerOwner,
    ) => Effect.Effect<ReadonlyArray<EventListener>, EventBusError>;
    readonly attachHeartbeatPreset: (
      input: EventAttachBotHeartbeatPresetInput,
    ) => Effect.Effect<EventAttachPresetResult, EventBusError>;
    readonly attachDreamingPreset: (
      input: EventAttachBotDreamingPresetInput,
    ) => Effect.Effect<EventAttachPresetResult, EventBusError>;
    readonly handleWebhook: (
      request: EventBusWebhookRequest,
    ) => Effect.Effect<EventBusWebhookOutcome>;
    readonly handleMcpPushNotification: (
      notification: ExternalMcpPushNotification,
    ) => Effect.Effect<void>;
    readonly registerActionExecutor: (executor: EventBusActionExecutor) => Effect.Effect<void>;
    readonly runDueWork: () => Effect.Effect<void, EventBusError>;
    readonly hasWebhookSource: (sourceId: EventSourceId) => Effect.Effect<boolean>;
    readonly cleanupScope: (scope: EventSourceScope) => Effect.Effect<void, EventBusError>;
    readonly ensureThreadSource: (input: {
      readonly threadId: ThreadId;
      readonly botId: BotId;
      readonly title: string;
    }) => Effect.Effect<EventSource, EventBusError>;
    readonly deleteThreadSource: (threadId: ThreadId) => Effect.Effect<void, EventBusError>;
    readonly getSource: (
      sourceId: EventSourceId,
    ) => Effect.Effect<EventSource | null, EventBusError>;
    readonly countEventDeliveries: (eventId: StreamEventId) => Effect.Effect<number, EventBusError>;
    readonly reconcileThreadOwnerListeners: (
      threadId: ThreadId,
    ) => Effect.Effect<void, EventBusError>;
    readonly reconcileChannelSources: (
      roomId: BotRoomId,
      memberBotIds: ReadonlyArray<BotId>,
    ) => Effect.Effect<void, EventBusError>;
    readonly awaitListeners: (input: {
      readonly threadId: ThreadId;
      readonly listenerIds: ReadonlyArray<string>;
      readonly awaited: boolean;
    }) => Effect.Effect<
      { readonly matched: ReadonlyArray<string>; readonly unmatched: ReadonlyArray<string> },
      EventBusError
    >;
  }
>()("t3/bots/EventBusService") {}

export const layer = Layer.effect(
  EventBusService,
  Effect.gen(function* () {
    const sql = yield* BotDatabase;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const managedPolicyOption = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const webhookOriginOption = yield* Effect.serviceOption(ScheduledTaskWebhookOrigin);
    const threadManagementOption = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const mutationPermit = yield* Semaphore.make(1);
    const inFlightEvents = new Set<string>();
    const inFlightOnceListeners = new Set<string>();
    const webhookClaimPermit = yield* Semaphore.make(1);
    const changes = yield* PubSub.sliding<void>(1);
    const executorRef = yield* Ref.make<EventBusActionExecutor | null>(null);
    const executorReady = yield* Deferred.make<void>();

    const sha256HexEffect = (value: string) =>
      digest
        .digest(Digest.sha256, new TextEncoder().encode(value))
        .pipe(Effect.map(Hex.encode), Effect.orDie);

    const nowDateTime = DateTime.now;
    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

    const makeId = (prefix: string) =>
      random.uuidV4().pipe(Effect.map((uuid) => `${prefix}:${uuid}`));

    const buildWebhookUrl = Effect.fn("EventBusService.buildWebhookUrl")(function* (
      sourceId: EventSourceId,
      plaintextToken: string,
    ) {
      const origin =
        webhookOriginOption._tag === "Some"
          ? yield* webhookOriginOption.value.pipe(Effect.orElseSucceed(() => null))
          : null;
      const base = origin?.relayHookBaseUrl ?? null;
      return base !== null
        ? `${base}/${encodeURIComponent(sourceId)}/${encodeURIComponent(plaintextToken)}`
        : `/api/hooks/${encodeURIComponent(sourceId)}/${encodeURIComponent(plaintextToken)}`;
    });

    const decodeSourceRow = Effect.fn("EventBusService.decodeSourceRow")(function* (
      row: EventSourceRow,
    ) {
      const config = yield* decodeSourceConfig(row.config_json).pipe(
        Effect.mapError(mapUnknownEventError("Could not decode event source config.")),
      );
      const targetBotIds = parseTargetBotIdsJson(row.target_bot_ids_json);
      return {
        id: EventSourceId.make(row.source_id),
        name: row.name,
        ...(row.icon ? { icon: row.icon } : {}),
        enabled: row.enabled === 1,
        scope: decodeSourceScopeColumns(row.scope_kind, row.scope_id),
        config,
        ...(targetBotIds === null ? {} : { targetBotIds }),
        nextFireAt: row.next_fire_at,
        lastFiredAt: row.last_fired_at,
        fireCount: row.fire_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      } satisfies EventSource;
    });

    const decodeEventRow = (row: StreamEventRow): StreamEvent => {
      const decodedStatus = decodeStreamStatus(row.status);
      const decodedUrgency =
        row.urgency && row.urgency.length > 0 ? decodeUrgency(row.urgency) : null;
      return {
        id: StreamEventId.make(row.event_id),
        sourceId: row.source_id ? EventSourceId.make(row.source_id) : null,
        eventType: row.event_type,
        scope: decodeScopeColumns(row.scope_kind, row.scope_id),
        ...(decodedUrgency !== null && decodedUrgency._tag === "Some"
          ? { urgency: decodedUrgency.value }
          : {}),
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
    ) {
      const filters = yield* decodeFilters(row.filter_json).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<EventFilterPredicate>),
      );
      const action = yield* decodeAction(row.action_config_json).pipe(
        Effect.mapError(mapUnknownEventError("Could not decode event listener action.")),
      );
      const ceilingOpt = decodeRuntimeMode(row.runtime_mode_ceiling);
      return {
        id: EventListenerId.make(row.listener_id),
        name: row.name,
        enabled: row.enabled === 1,
        once: row.once === 1,
        owner: decodeOwnerColumns(row.owner_kind, row.owner_id),
        scope: decodeScopeColumns(row.scope_kind, row.scope_id),
        sourceId: row.source_id ? EventSourceId.make(row.source_id) : null,
        eventTypePattern: row.event_type_pattern,
        filters,
        action,
        runtimeModeCeiling: ceilingOpt._tag === "Some" ? ceilingOpt.value : "full-access",
        lastTriggeredAt: row.last_triggered_at,
        triggerCount: row.trigger_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      } satisfies EventListener;
    });

    const updateThreadListenerAwait = Effect.fn("EventBusService.updateThreadListenerAwait")(
      function* (
        threadId: ThreadId,
        listenerIds: ReadonlyArray<EventListenerId>,
        awaited: boolean,
        strict = false,
      ) {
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
              .pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not load thread to register event listener wait."),
                ),
              )
          : yield* threadManagementOption.value
              .getThreadRecords(threadId, [])
              .pipe(Effect.orElseSucceed(() => null));
        if (records === null || records.thread.deletedAt !== null) {
          if (strict) {
            return yield* eventBusError("Target thread not found or deleted.");
          }
          return;
        }
        const taskIds = listenerIds.map((id) => ScheduledTaskId.make(id));
        const current = new Set(records.thread.awaitedScheduledTaskIds ?? []);
        if (!taskIds.some((id) => current.has(id) !== awaited)) return;
        const uuid = yield* random.uuidV4();
        const dispatchEffect = threadManagementOption.value.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`event-listener-wait:${uuid}`),
          threadId,
          scheduledTaskWait: { taskIds, awaited },
        });
        if (strict) {
          yield* dispatchEffect.pipe(
            Effect.mapError(
              mapUnknownEventError("Could not persist thread wait state for event listener."),
            ),
          );
        } else {
          yield* dispatchEffect.pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not release thread event listener wait", {
                threadId,
                listenerIds,
                error: String(error),
              }),
            ),
          );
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

    const assertSourceAudienceAllowed = Effect.fn("EventBusService.assertSourceAudienceAllowed")(
      function* (targetBotIds: ReadonlyArray<BotId> | null, owner: EventListenerOwner) {
        if (targetBotIds === null) return;
        if (targetBotIds.length === 0) {
          return yield* eventBusError(
            "This event source has no active target bots. Edit its audience before subscribing or enabling.",
          );
        }
        const allowed = new Set<string>(targetBotIds);
        if (owner.kind === "bot") {
          if (!allowed.has(owner.botId)) {
            return yield* eventBusError("This event source does not publish to that bot.");
          }
          return;
        }
        if (owner.kind === "room") {
          return yield* eventBusError(
            "This event source only publishes to specific bots and cannot post directly to a channel.",
          );
        }
        const assigned = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bot_thread_assignments WHERE thread_id = ${owner.threadId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not check thread audience.")));
        if (!assigned[0] || !allowed.has(assigned[0].bot_id)) {
          return yield* eventBusError("This event source does not publish to that thread.");
        }
      },
    );

    /**
     * Structural scope isolation enforced at registration and dispatch: threads may only listen to
     * `thread:<self>` or `global`; rooms may listen to `channel:<self>` or `global`; bots may listen
     * to `bot:<self>`, `channel:*` they belong to, `global`, or owned threads.
     */
    const assertListenerScopeAllowed = Effect.fn("EventBusService.assertListenerScopeAllowed")(
      function* (owner: EventListenerOwner, scope: EventScope, action: EventListenerAction) {
        if (owner.kind === "thread") {
          if (scope.kind === "thread") {
            if (scope.threadId !== owner.threadId) {
              return yield* eventBusError(
                "Thread listeners cannot subscribe to another thread's local events.",
              );
            }
          } else if (scope.kind !== "global") {
            return yield* eventBusError(
              "Thread listeners may only subscribe to their own thread-local scope or global events.",
            );
          }
          if (
            (action.kind === "thread_wake" || action.kind === "thread_interrupt") &&
            action.threadId !== owner.threadId
          ) {
            return yield* eventBusError("A thread listener may only target its own thread.");
          }
          if (
            action.kind === "bot_inbox" ||
            action.kind === "bot_spawn_thread" ||
            action.kind === "bot_dream" ||
            action.kind === "room_message"
          ) {
            return yield* eventBusError(
              "Thread listeners cannot execute bot or room actions directly.",
            );
          }
          return;
        }

        if (owner.kind === "room") {
          const roomRows = yield* sql<{ readonly archived: number }>`
            SELECT archived FROM bot_rooms WHERE room_id = ${owner.roomId}
          `.pipe(Effect.mapError(mapUnknownEventError("Could not check channel listener room.")));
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
        if (action.kind === "room_message") {
          return yield* eventBusError(
            "Bot listeners wake the bot invisibly; use a channel listener to publish event messages directly to a channel.",
          );
        }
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
            `.pipe(Effect.mapError(mapUnknownEventError("Could not check channel membership.")));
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
          const rows = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_thread_assignments WHERE thread_id = ${scope.threadId}
          `.pipe(Effect.mapError(mapUnknownEventError("Could not check thread ownership.")));
          if (rows[0]?.bot_id !== owner.botId) {
            return yield* eventBusError(
              "A bot listener may only subscribe to thread-local events for threads it owns.",
            );
          }
        }
        if (
          (action.kind === "bot_inbox" ||
            action.kind === "bot_spawn_thread" ||
            action.kind === "bot_dream") &&
          action.botId !== owner.botId
        ) {
          return yield* eventBusError("A bot listener must target its owning bot.");
        }
        if (action.kind === "bot_inbox" && action.roomId != null) {
          yield* assertBotRoomMembership(
            action.roomId,
            "A bot listener action may only route into channels the bot belongs to.",
          );
        }
        if (action.kind === "bot_spawn_thread" && action.originRoomId != null) {
          yield* assertBotRoomMembership(
            action.originRoomId,
            "A bot listener may only spawn threads from channels the bot belongs to.",
          );
        }
        if (action.kind === "thread_wake" || action.kind === "thread_interrupt") {
          const targetRows = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_thread_assignments WHERE thread_id = ${action.threadId}
          `.pipe(Effect.mapError(mapUnknownEventError("Could not check target thread ownership.")));
          if (targetRows[0]?.bot_id !== owner.botId) {
            return yield* eventBusError(
              "A bot listener may only wake or interrupt threads owned by that bot.",
            );
          }
          if (scope.kind === "thread" && action.threadId !== scope.threadId) {
            return yield* eventBusError(
              "A thread-scoped listener cannot target a different thread.",
            );
          }
        }
      },
    );

    const validateActionAndCeilings = Effect.fn("EventBusService.validateActionAndCeilings")(
      function* (action: EventListenerAction, ceiling: RuntimeMode, enabled: boolean) {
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
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not validate listener target bot.")),
            );
            const targetBot = botRows[0];
            if (!targetBot || targetBot.archived === 1) {
              return yield* eventBusError("Listener target bot not found or archived.");
            }
            const decodedBotMode = decodeRuntimeMode(targetBot.runtime_mode);
            const botMode: RuntimeMode =
              decodedBotMode._tag === "Some" ? decodedBotMode.value : "full-access";
            if (enabled && (action.kind === "bot_inbox" || action.kind === "bot_dream")) {
              if (isRuntimeModeAbove(botMode, ceiling)) {
                return yield* eventBusError(
                  `Bot "${targetBot.name}" runs in ${botMode} mode, above this listener's ${ceiling} ceiling.`,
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
              const denied = managedRuntimeModeDenial(policySummary, action.runtimeMode);
              if (denied !== undefined) return yield* eventBusError(denied);
            }
            return;
          }
          case "thread_wake": {
            if (enabled && threadManagementOption._tag === "Some") {
              const records = yield* threadManagementOption.value
                .getThreadRecords(action.threadId, [])
                .pipe(Effect.orElseSucceed(() => null));
              if (records !== null) {
                const threadMode = records.thread.runtimeMode;
                if (isRuntimeModeAbove(threadMode, ceiling)) {
                  return yield* eventBusError(
                    `Thread ${action.threadId} runs in ${threadMode} mode, above this listener's ${ceiling} ceiling.`,
                  );
                }
                const denied = managedRuntimeModeDenial(policySummary, threadMode);
                if (denied !== undefined) return yield* eventBusError(denied);
              }
            }
            return;
          }
          case "room_message": {
            const roomRows = yield* sql<{ readonly archived: number }>`
              SELECT archived FROM bot_rooms WHERE room_id = ${action.roomId}
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not validate listener target channel.")),
            );
            if (!roomRows[0] || roomRows[0].archived === 1) {
              return yield* eventBusError("Listener target channel not found or archived.");
            }
            return;
          }
          case "thread_interrupt":
            return;
          default: {
            const _exhaustive: never = action;
            return _exhaustive;
          }
        }
      },
    );

    const dispatchSingleEventInner = Effect.fn("EventBusService.dispatchSingleEvent")(function* (
      event: StreamEvent,
    ) {
      const executor = yield* Ref.get(executorRef);
      if (executor === null) {
        // Keep events pending until the action executor is registered on startup.
        return;
      }

      const statusRows = yield* sql<{
        readonly status: string;
        readonly attempts: number;
        readonly source_id: string | null;
        readonly target_bot_ids_json: string | null;
      }>`
        SELECT status, attempts, source_id, target_bot_ids_json FROM event_stream WHERE event_id = ${event.id}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not read event stream status.")));
      const currentRow = statusRows[0];
      if (!currentRow || currentRow.status !== "pending") {
        return;
      }

      const scopeCols = encodeScopeColumns(event.scope);
      // Match listeners strictly in the SAME scope (global <-> global, bot:X <-> bot:X,
      // channel:R <-> channel:R, thread:T <-> thread:T).
      const candidateRows =
        scopeCols.scopeId === null
          ? yield* sql<EventListenerRow>`
              SELECT * FROM event_listeners
              WHERE enabled = 1 AND scope_kind = ${scopeCols.scopeKind} AND scope_id IS NULL
            `.pipe(Effect.mapError(mapUnknownEventError("Could not query event listeners.")))
          : yield* sql<EventListenerRow>`
              SELECT * FROM event_listeners
              WHERE enabled = 1 AND scope_kind = ${scopeCols.scopeKind} AND scope_id = ${scopeCols.scopeId}
            `.pipe(Effect.mapError(mapUnknownEventError("Could not query event listeners.")));

      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      let shouldRetryLater = false;

      // Enforce both the event's snapshotted audience and the source's live audience fail-closed:
      // a missing or disabled source cancels delivery, and retargeting a source after enqueue
      // cannot expose an older payload to newly added bots.
      const effectiveSourceId = currentRow.source_id
        ? EventSourceId.make(currentRow.source_id)
        : event.sourceId;
      const snapshottedTargetBotIds = parseTargetBotIdsJson(currentRow.target_bot_ids_json);
      const loadLiveSourceState = Effect.fn("EventBusService.loadLiveSourceState")(function* () {
        if (effectiveSourceId === null) {
          return {
            cancelled: false as const,
            liveSourceTargetBotIds: null as ReadonlyArray<BotId> | null,
          };
        }
        const sourceRows = yield* sql<{
          readonly enabled: number;
          readonly target_bot_ids_json: string | null;
        }>`
          SELECT enabled, target_bot_ids_json FROM event_sources WHERE source_id = ${effectiveSourceId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not verify event source audience.")));
        const sourceRow = sourceRows[0];
        if (!sourceRow || sourceRow.enabled !== 1) {
          yield* sql`
            UPDATE event_stream
            SET status = 'cancelled', next_retry_at = NULL
            WHERE event_id = ${event.id} AND status = 'pending'
          `.pipe(Effect.ignore);
          yield* notifyChanged;
          return {
            cancelled: true as const,
            liveSourceTargetBotIds: null as ReadonlyArray<BotId> | null,
          };
        }
        return {
          cancelled: false as const,
          liveSourceTargetBotIds: parseTargetBotIdsJson(sourceRow.target_bot_ids_json),
        };
      });

      const initialSourceState = yield* loadLiveSourceState();
      if (initialSourceState.cancelled) {
        return;
      }

      for (const row of candidateRows) {
        const listener = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
        if (listener === null) continue;
        if (listener.sourceId !== null && listener.sourceId !== event.sourceId) continue;
        if (!matchesEventPattern(listener.eventTypePattern, event.eventType)) continue;
        if (!matchesEventFilters(event.payload, listener.filters)) continue;

        const alreadyDelivered = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM event_deliveries
          WHERE event_id = ${event.id} AND listener_id = ${listener.id}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly event_id: string }>));
        if (alreadyDelivered.length > 0) continue;

        const reservedOnce = listener.once;
        if (reservedOnce) {
          if (inFlightOnceListeners.has(listener.id)) {
            shouldRetryLater = true;
            continue;
          }
          inFlightOnceListeners.add(listener.id);
        }
        let sourceCancelledMidDispatch = false;
        const retryNeeded = yield* Effect.ensuring(
          Effect.gen(function* () {
            // Re-read full live listener config and live source audience right before executing
            // so concurrent rebinds, edits, pauses, or audience narrowing take effect immediately.
            const liveListenerRows = yield* sql<EventListenerRow>`
              SELECT * FROM event_listeners WHERE listener_id = ${listener.id}
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
            const liveListenerRow = liveListenerRows[0];
            if (!liveListenerRow || liveListenerRow.enabled !== 1) {
              return false;
            }
            const liveListener = yield* decodeListenerRow(liveListenerRow).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (liveListener === null || !liveListener.enabled) {
              return false;
            }
            if (liveListener.sourceId !== null && liveListener.sourceId !== event.sourceId) {
              return false;
            }
            if (!matchesEventPattern(liveListener.eventTypePattern, event.eventType)) {
              return false;
            }
            if (!matchesEventFilters(event.payload, liveListener.filters)) {
              return false;
            }
            // If an explicit worker-thread listener is enabled for this bot & source, let it
            // override the seeded catch-all `evtlis:threads:<botId>` listener to avoid duplicate wakes.
            if (
              liveListener.owner.kind === "bot" &&
              liveListener.sourceId === null &&
              event.sourceId !== null &&
              liveListener.id === `evtlis:threads:${liveListener.owner.botId}`
            ) {
              const explicitBindings = yield* sql<{ readonly listener_id: string }>`
                SELECT listener_id FROM event_listeners
                WHERE owner_kind = 'bot'
                  AND owner_id = ${liveListener.owner.botId}
                  AND source_id = ${event.sourceId}
                  AND enabled = 1
                  AND listener_id <> ${liveListener.id}
                LIMIT 1
              `.pipe(
                Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly listener_id: string }>),
              );
              if (explicitBindings.length > 0) {
                return false;
              }
            }
            const liveSource = yield* loadLiveSourceState();
            if (liveSource.cancelled) {
              sourceCancelledMidDispatch = true;
              return false;
            }
            const dispatchAllowed = yield* assertListenerScopeAllowed(
              liveListener.owner,
              event.scope,
              liveListener.action,
            ).pipe(
              Effect.andThen(
                assertSourceAudienceAllowed(snapshottedTargetBotIds, liveListener.owner),
              ),
              Effect.andThen(
                assertSourceAudienceAllowed(liveSource.liveSourceTargetBotIds, liveListener.owner),
              ),
              Effect.andThen(
                validateActionAndCeilings(
                  liveListener.action,
                  liveListener.runtimeModeCeiling,
                  true,
                ),
              ),
              Effect.result,
            );
            if (dispatchAllowed._tag === "Failure") {
              yield* Effect.logWarning("Skipping event listener blocked at dispatch time", {
                listenerId: liveListener.id,
                eventId: event.id,
                reason: dispatchAllowed.failure.message,
              });
              return false;
            }

            const outcome = yield* executor({ event, listener: liveListener });
            if (outcome === "retry") {
              return true;
            }
            yield* sql`
              INSERT OR IGNORE INTO event_deliveries (event_id, listener_id, outcome, delivered_at)
              VALUES (${event.id}, ${liveListener.id}, ${outcome}, ${now})
            `.pipe(Effect.ignore);

            if (outcome === "handled" || outcome === "silent") {
              yield* sql`
                UPDATE event_listeners
                SET last_triggered_at = ${outcome === "handled" ? now : liveListener.lastTriggeredAt},
                    trigger_count = trigger_count + ${outcome === "handled" ? 1 : 0},
                    enabled = ${liveListener.once ? 0 : 1},
                    updated_at = ${now}
                WHERE listener_id = ${liveListener.id}
              `.pipe(Effect.ignore);
              if (
                liveListener.owner.kind === "thread" &&
                (liveListener.once || outcome === "silent")
              ) {
                yield* updateThreadListenerAwait(
                  liveListener.owner.threadId,
                  [liveListener.id],
                  false,
                );
              }
            }
            return false;
          }),
          Effect.sync(() => {
            if (reservedOnce) inFlightOnceListeners.delete(listener.id);
          }),
        );
        if (sourceCancelledMidDispatch) {
          return;
        }
        if (retryNeeded) {
          shouldRetryLater = true;
        }
      }

      if (!shouldRetryLater) {
        yield* sql`
          UPDATE event_stream
          SET status = 'delivered',
              delivered_at = ${now},
              next_retry_at = NULL
          WHERE event_id = ${event.id} AND status = 'pending'
        `.pipe(Effect.ignore);
      } else {
        const nextAttempts = currentRow.attempts + 1;
        if (nextAttempts >= MAX_EVENT_DELIVERY_ATTEMPTS) {
          yield* Effect.logWarning("Event delivery exceeded max retries; marking failed", {
            eventId: event.id,
            eventType: event.eventType,
            attempts: nextAttempts,
          });
          yield* sql`
            UPDATE event_stream
            SET status = 'failed',
                attempts = ${nextAttempts},
                next_retry_at = NULL
            WHERE event_id = ${event.id} AND status = 'pending'
          `.pipe(Effect.ignore);
        } else {
          const backoffSeconds = 30 * 2 ** (nextAttempts - 1);
          const nextRetryAt = DateTime.formatIso(
            DateTime.addDuration(nowDt, Duration.seconds(backoffSeconds)),
          );
          yield* sql`
            UPDATE event_stream
            SET attempts = ${nextAttempts},
                next_retry_at = ${nextRetryAt}
            WHERE event_id = ${event.id} AND status = 'pending'
          `.pipe(Effect.ignore);
        }
      }
      yield* notifyChanged;
    });

    const dispatchSingleEvent = (event: StreamEvent) =>
      Effect.suspend(() => {
        if (inFlightEvents.has(event.id)) return Effect.void;
        inFlightEvents.add(event.id);
        return dispatchSingleEventInner(event).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlightEvents.delete(event.id);
            }),
          ),
        );
      });

    const snapshot: EventBusService["Service"]["snapshot"] = Effect.fn("EventBusService.snapshot")(
      function* (input) {
        const sourceRows =
          input?.botId !== undefined
            ? yield* sql<EventSourceRow>`
                SELECT * FROM event_sources
                WHERE scope_kind = 'global'
                   OR (scope_kind = 'bot' AND scope_id = ${input.botId})
                   OR (
                     scope_kind = 'channel'
                     AND scope_id IN (
                       SELECT room_id FROM bot_rooms WHERE archived = 0 AND lead_bot_id = ${input.botId}
                       UNION
                       SELECT m.room_id FROM bot_room_members m
                       INNER JOIN bot_rooms r ON r.room_id = m.room_id
                       WHERE m.bot_id = ${input.botId} AND r.archived = 0
                     )
                   )
                ORDER BY created_at ASC
              `.pipe(Effect.mapError(mapUnknownEventError("Could not list bot event sources.")))
            : input?.threadId !== undefined
              ? yield* sql<EventSourceRow>`
                  SELECT * FROM event_sources
                  WHERE scope_kind = 'global'
                  ORDER BY created_at ASC
                `.pipe(
                  Effect.mapError(mapUnknownEventError("Could not list thread event sources.")),
                )
              : yield* sql<EventSourceRow>`
                  SELECT * FROM event_sources ORDER BY created_at ASC
                `.pipe(Effect.mapError(mapUnknownEventError("Could not list event sources.")));
        const audienceBotId: BotId | null =
          input?.botId !== undefined
            ? input.botId
            : input?.threadId !== undefined
              ? yield* sql<{ readonly bot_id: string }>`
                  SELECT bot_id FROM bot_thread_assignments WHERE thread_id = ${input.threadId}
                `.pipe(
                  Effect.map((rows) => (rows[0] ? BotId.make(rows[0].bot_id) : null)),
                  Effect.orElseSucceed(() => null),
                )
              : null;
        const enforceAudienceFilter = input?.botId !== undefined || input?.threadId !== undefined;
        const audienceAllows = (targetBotIds: ReadonlyArray<BotId> | null | undefined): boolean => {
          if (targetBotIds === null || targetBotIds === undefined) return true;
          if (targetBotIds.length === 0) return false;
          return audienceBotId !== null && targetBotIds.includes(audienceBotId);
        };
        const decodedSources = yield* Effect.forEach(sourceRows, decodeSourceRow);
        const sources = enforceAudienceFilter
          ? decodedSources.filter((source) => audienceAllows(source.targetBotIds))
          : decodedSources;

        const listenerRows =
          input?.botId !== undefined
            ? yield* sql<EventListenerRow>`
                SELECT * FROM event_listeners
                WHERE owner_kind = 'bot' AND owner_id = ${input.botId}
                ORDER BY created_at ASC
              `.pipe(Effect.mapError(mapUnknownEventError("Could not list bot listeners.")))
            : input?.threadId !== undefined
              ? yield* sql<EventListenerRow>`
                  SELECT * FROM event_listeners
                  WHERE owner_kind = 'thread' AND owner_id = ${input.threadId}
                  ORDER BY created_at ASC
                `.pipe(Effect.mapError(mapUnknownEventError("Could not list thread listeners.")))
              : yield* sql<EventListenerRow>`
                  SELECT * FROM event_listeners ORDER BY created_at ASC
                `.pipe(Effect.mapError(mapUnknownEventError("Could not list event listeners.")));
        const listeners = yield* Effect.forEach(listenerRows, decodeListenerRow);

        let visibleUpcomingRows: Array<StreamEventRow> = [];
        if (!enforceAudienceFilter) {
          visibleUpcomingRows = [
            ...(yield* sql<StreamEventRow>`
              SELECT * FROM event_stream
              WHERE status = 'pending'
              ORDER BY deliver_at ASC
              LIMIT 100
            `.pipe(Effect.mapError(mapUnknownEventError("Could not list upcoming events.")))),
          ];
        } else {
          const liveAudienceBySource = new Map<
            string,
            { readonly enabled: boolean; readonly targetBotIds: ReadonlyArray<BotId> | null }
          >();
          for (const row of sourceRows) {
            liveAudienceBySource.set(row.source_id, {
              enabled: row.enabled === 1,
              targetBotIds: parseTargetBotIdsJson(row.target_bot_ids_json),
            });
          }
          const pageSize = 100;
          const targetCount = 60;
          let offset = 0;
          while (visibleUpcomingRows.length < targetCount) {
            const page =
              input?.threadId !== undefined
                ? yield* sql<StreamEventRow>`
                    SELECT * FROM event_stream
                    WHERE status = 'pending'
                      AND ((scope_kind = 'thread' AND scope_id = ${input.threadId}) OR scope_kind = 'global')
                    ORDER BY deliver_at ASC, event_id ASC
                    LIMIT ${pageSize} OFFSET ${offset}
                  `.pipe(Effect.mapError(mapUnknownEventError("Could not list upcoming events.")))
                : yield* sql<StreamEventRow>`
                    SELECT * FROM event_stream
                    WHERE status = 'pending'
                      AND (
                        (scope_kind = 'bot' AND scope_id = ${input!.botId!})
                        OR scope_kind = 'global'
                        OR (
                          scope_kind = 'channel'
                          AND scope_id IN (
                            SELECT room_id FROM bot_rooms WHERE archived = 0 AND lead_bot_id = ${input!.botId!}
                            UNION
                            SELECT m.room_id FROM bot_room_members m
                            INNER JOIN bot_rooms r ON r.room_id = m.room_id
                            WHERE m.bot_id = ${input!.botId!} AND r.archived = 0
                          )
                        )
                      )
                    ORDER BY deliver_at ASC, event_id ASC
                    LIMIT ${pageSize} OFFSET ${offset}
                  `.pipe(Effect.mapError(mapUnknownEventError("Could not list upcoming events.")));
            for (const row of page) {
              if (row.source_id !== null) {
                const live = liveAudienceBySource.get(row.source_id);
                if (!live || !live.enabled) continue;
                if (!audienceAllows(live.targetBotIds)) continue;
              }
              const snapshotted = parseTargetBotIdsJson(row.target_bot_ids_json);
              if (!audienceAllows(snapshotted)) continue;
              visibleUpcomingRows.push(row);
              if (visibleUpcomingRows.length >= targetCount) break;
            }
            if (page.length < pageSize) break;
            offset += pageSize;
          }
        }

        return {
          sources,
          listeners,
          upcomingEvents: visibleUpcomingRows.map(decodeEventRow),
        } satisfies EventBusSnapshot;
      },
    );

    const onChange: EventBusService["Service"]["onChange"] = Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
    );

    const subscribe: EventBusService["Service"]["subscribe"] = (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const sub = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(snapshot(input)),
            Stream.fromSubscription(sub).pipe(Stream.mapEffect(() => snapshot(input))),
          );
        }),
      );

    const upsertSourceInternal = Effect.fn("EventBusService.upsertSourceInternal")(function* (
      input: EventSourceUpsertInput,
    ) {
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      const sourceId = input.id ?? EventSourceId.make(yield* makeId("evtsrc"));
      if (input.config.kind === "webhook" && !sourceId.startsWith("evtsrc:")) {
        return yield* eventBusError("Webhook event source IDs must start with 'evtsrc:'.");
      }
      const existingRows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event source.")));
      const existing = existingRows[0] ?? null;

      const enabled = input.enabled ?? (existing ? existing.enabled === 1 : true);
      if (input.config.kind === "webhook" && managedPolicyOption._tag === "Some") {
        const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
        if (deniedOrg !== undefined && enabled) {
          return yield* eventBusError(`Webhook event sources are blocked by ${deniedOrg} policy.`);
        }
      }
      const scopeCols = encodeScopeColumns(input.scope);

      // Verify bot/channel scope targets exist and are unarchived, and block scope changes when listeners bind this source.
      if (input.scope.kind === "bot") {
        const botRows = yield* sql<{ readonly archived: number }>`
          SELECT archived FROM bots WHERE bot_id = ${input.scope.botId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not validate event source bot scope.")));
        if (!botRows[0] || botRows[0].archived === 1) {
          return yield* eventBusError("Event source target bot not found or archived.");
        }
      } else if (input.scope.kind === "channel") {
        const roomRows = yield* sql<{ readonly archived: number }>`
          SELECT archived FROM bot_rooms WHERE room_id = ${input.scope.roomId}
        `.pipe(
          Effect.mapError(mapUnknownEventError("Could not validate event source channel scope.")),
        );
        if (!roomRows[0] || roomRows[0].archived === 1) {
          return yield* eventBusError("Event source target channel not found or archived.");
        }
      }
      if (
        existing !== null &&
        (existing.scope_kind !== scopeCols.scopeKind || existing.scope_id !== scopeCols.scopeId)
      ) {
        const boundListeners = yield* sql<{ readonly listener_id: string }>`
          SELECT listener_id FROM event_listeners WHERE source_id = ${sourceId} LIMIT 1
        `.pipe(Effect.mapError(mapUnknownEventError("Could not check listeners bound to source.")));
        if (boundListeners.length > 0) {
          return yield* eventBusError(
            "Cannot change event source scope while listeners are bound to it.",
          );
        }
      }
      const configJson = yield* encodeSourceConfig(input.config).pipe(
        Effect.mapError(mapUnknownEventError("Could not encode event source config.")),
      );
      const normalizedTargetBotIds =
        input.targetBotIds === undefined
          ? parseTargetBotIdsJson(existing?.target_bot_ids_json)
          : input.targetBotIds && input.targetBotIds.length > 0
            ? [...new Set(input.targetBotIds)]
            : null;
      if (enabled && normalizedTargetBotIds !== null && normalizedTargetBotIds.length === 0) {
        return yield* eventBusError(
          "This event source has no active target bots. Choose recipients or publish to all bots before enabling.",
        );
      }
      if (normalizedTargetBotIds !== null && normalizedTargetBotIds.length > 0) {
        const validBots = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bots WHERE archived = 0 AND ${sql.in("bot_id", normalizedTargetBotIds)}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not validate target bots for source.")));
        const validSet = new Set(validBots.map((b) => b.bot_id));
        if (normalizedTargetBotIds.some((id) => !validSet.has(id))) {
          return yield* eventBusError("One or more target bots were not found or are archived.");
        }
        if (input.scope.kind === "bot" && !normalizedTargetBotIds.includes(input.scope.botId)) {
          return yield* eventBusError(
            "Target bots must include the scoped bot for a bot-scoped event source.",
          );
        }
        if (input.scope.kind === "channel") {
          const roomMembers = yield* sql<{ readonly bot_id: string }>`
            SELECT lead_bot_id AS bot_id FROM bot_rooms
            WHERE room_id = ${input.scope.roomId} AND archived = 0 AND lead_bot_id IS NOT NULL
            UNION
            SELECT bot_id FROM bot_room_members WHERE room_id = ${input.scope.roomId}
          `.pipe(
            Effect.mapError(
              mapUnknownEventError("Could not validate target bots against channel membership."),
            ),
          );
          const roomMemberSet = new Set(roomMembers.map((m) => m.bot_id));
          if (!normalizedTargetBotIds.every((id) => roomMemberSet.has(id))) {
            return yield* eventBusError("All target bots must belong to the selected channel.");
          }
        }
      }
      const targetBotIdsJson =
        normalizedTargetBotIds !== null
          ? yield* encodeTargetBotIds(normalizedTargetBotIds).pipe(
              Effect.mapError(mapUnknownEventError("Could not encode target bot IDs.")),
            )
          : null;
      const nextFireAt = enabled ? computeNextFireAt(input.config, nowDt) : null;

      let webhookTokenHash =
        input.config.kind === "webhook" ? (existing?.webhook_token_hash ?? null) : null;
      let webhookSecret =
        input.config.kind === "webhook" ? (existing?.webhook_secret ?? null) : null;
      let mintedWebhookUrl: string | undefined = undefined;
      let returnedSigningSecret: string | undefined = undefined;

      if (input.config.kind === "webhook") {
        if (webhookTokenHash === null) {
          const token = yield* random.uuidV4();
          webhookTokenHash = yield* sha256HexEffect(token);
          mintedWebhookUrl = yield* buildWebhookUrl(sourceId, token);
        }
        if (input.webhookSigningSecret !== undefined) {
          webhookSecret = input.webhookSigningSecret;
          returnedSigningSecret = input.webhookSigningSecret;
        } else if (input.config.signature != null && webhookSecret === null) {
          const secret = yield* random.uuidV4();
          webhookSecret = secret;
          returnedSigningSecret = secret;
        }
      }

      const sourceName = input.name.trim();
      const icon = input.icon !== undefined ? input.icon : (existing?.icon ?? null);
      if (existing === null) {
        yield* sql`
          INSERT INTO event_sources (
            source_id, kind, name, icon, enabled, scope_kind, scope_id, config_json,
            target_bot_ids_json, webhook_token_hash, webhook_secret, next_fire_at,
            last_fired_at, fire_count, created_at, updated_at
          ) VALUES (
            ${sourceId}, ${input.config.kind}, ${sourceName}, ${icon}, ${enabled ? 1 : 0},
            ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${configJson},
            ${targetBotIdsJson}, ${webhookTokenHash}, ${webhookSecret}, ${nextFireAt},
            NULL, 0, ${now}, ${now}
          )
        `.pipe(Effect.mapError(mapUnknownEventError("Could not create event source.")));
      } else {
        yield* sql`
          UPDATE event_sources
          SET kind = ${input.config.kind},
              name = ${sourceName},
              icon = ${icon},
              enabled = ${enabled ? 1 : 0},
              scope_kind = ${scopeCols.scopeKind},
              scope_id = ${scopeCols.scopeId},
              config_json = ${configJson},
              target_bot_ids_json = ${targetBotIdsJson},
              webhook_token_hash = ${webhookTokenHash},
              webhook_secret = ${webhookSecret},
              next_fire_at = ${nextFireAt},
              updated_at = ${now}
          WHERE source_id = ${sourceId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not update event source.")));

        // When a source's audience is narrowed, disable any bound listeners that are no longer
        // eligible and release any stranded thread waits immediately.
        if (normalizedTargetBotIds !== null) {
          const boundRows = yield* sql<EventListenerRow>`
            SELECT * FROM event_listeners
            WHERE source_id = ${sourceId} AND enabled = 1
          `.pipe(Effect.mapError(mapUnknownEventError("Could not inspect bound event listeners.")));
          const disallowedThreadListeners: Array<{
            readonly owner_kind: string;
            readonly owner_id: string;
            readonly listener_id: string;
          }> = [];
          const disallowedIds: Array<string> = [];
          for (const boundRow of boundRows) {
            const decoded = yield* decodeListenerRow(boundRow).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (!decoded) continue;
            const check = yield* assertSourceAudienceAllowed(
              normalizedTargetBotIds,
              decoded.owner,
            ).pipe(Effect.result);
            if (check._tag === "Failure") {
              disallowedIds.push(boundRow.listener_id);
              if (boundRow.owner_kind === "thread") {
                disallowedThreadListeners.push({
                  owner_kind: boundRow.owner_kind,
                  owner_id: boundRow.owner_id,
                  listener_id: boundRow.listener_id,
                });
              }
            }
          }
          if (disallowedIds.length > 0) {
            yield* sql`
              UPDATE event_listeners
              SET enabled = 0, updated_at = ${now}
              WHERE ${sql.in("listener_id", disallowedIds)}
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not disable incompatible listeners.")),
            );
          }
          if (disallowedThreadListeners.length > 0) {
            yield* releaseThreadWaitsForListeners(disallowedThreadListeners);
          }
        }
      }

      yield* notifyChanged;
      const savedRows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not reload event source.")));
      const saved = savedRows[0];
      if (!saved) return yield* eventBusError("Saved event source missing.");
      const source = yield* decodeSourceRow(saved);
      return {
        source,
        ...(mintedWebhookUrl === undefined ? {} : { webhookUrl: mintedWebhookUrl }),
        ...(returnedSigningSecret === undefined
          ? {}
          : { webhookSigningSecret: returnedSigningSecret }),
      };
    });

    const upsertSource: EventBusService["Service"]["upsertSource"] = Effect.fn(
      "EventBusService.upsertSource",
    )(function* (input) {
      if (input.config.kind === "thread") {
        return yield* eventBusError(
          "Worker thread event sources are managed automatically by thread assignments.",
        );
      }
      if (input.id !== undefined) {
        const existingKind = yield* sql<{ readonly kind: string }>`
          SELECT kind FROM event_sources WHERE source_id = ${input.id}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not inspect existing event source.")));
        if (existingKind[0]?.kind === "thread") {
          return yield* eventBusError("Worker thread event sources cannot be modified directly.");
        }
      }
      return yield* upsertSourceInternal(input);
    }, mutationPermit.withPermits(1));

    const setSourceEnabled: EventBusService["Service"]["setSourceEnabled"] = Effect.fn(
      "EventBusService.setSourceEnabled",
    )(function* (input) {
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event source.")));
      const existing = rows[0];
      if (!existing) return yield* eventBusError("Event source not found.");
      const config = yield* decodeSourceConfig(existing.config_json).pipe(
        Effect.mapError(mapUnknownEventError("Could not decode event source config.")),
      );
      if (input.enabled) {
        const currentTargets = parseTargetBotIdsJson(existing.target_bot_ids_json);
        if (currentTargets !== null && currentTargets.length === 0) {
          return yield* eventBusError(
            "This event source has no active target bots. Edit its audience before enabling.",
          );
        }
      }
      if (input.enabled && config.kind === "webhook" && managedPolicyOption._tag === "Some") {
        const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
        if (deniedOrg !== undefined) {
          return yield* eventBusError(`Webhook event sources are blocked by ${deniedOrg} policy.`);
        }
      }
      const nextFireAt = input.enabled ? computeNextFireAt(config, nowDt) : null;
      yield* sql`
        UPDATE event_sources
        SET enabled = ${input.enabled ? 1 : 0},
            next_fire_at = ${nextFireAt},
            updated_at = ${now}
        WHERE source_id = ${input.sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not toggle event source.")));
      yield* notifyChanged;
      const updated = yield* decodeSourceRow({
        ...existing,
        enabled: input.enabled ? 1 : 0,
        next_fire_at: nextFireAt,
        updated_at: now,
      });
      return { source: updated };
    }, mutationPermit.withPermits(1));

    const deleteSource: EventBusService["Service"]["deleteSource"] = Effect.fn(
      "EventBusService.deleteSource",
    )(function* (input) {
      const boundThreadListeners = yield* sql<{
        readonly owner_kind: string;
        readonly owner_id: string;
        readonly listener_id: string;
      }>`
        SELECT owner_kind, owner_id, listener_id FROM event_listeners
        WHERE source_id = ${input.sourceId} AND owner_kind = 'thread'
      `.pipe(
        Effect.mapError(
          mapUnknownEventError("Could not inspect listeners before deleting source."),
        ),
      );
      yield* releaseThreadWaitsForListeners(boundThreadListeners);
      yield* sql`
        UPDATE event_stream
        SET status = 'cancelled', next_retry_at = NULL
        WHERE status = 'pending' AND source_id = ${input.sourceId}
      `.pipe(
        Effect.mapError(
          mapUnknownEventError("Could not cancel pending events for deleted source."),
        ),
      );
      yield* sql`DELETE FROM event_sources WHERE source_id = ${input.sourceId}`.pipe(
        Effect.mapError(mapUnknownEventError("Could not delete event source.")),
      );
      yield* notifyChanged;
      return { sourceId: input.sourceId };
    }, mutationPermit.withPermits(1));

    const rotateWebhookToken: EventBusService["Service"]["rotateWebhookToken"] = Effect.fn(
      "EventBusService.rotateWebhookToken",
    )(function* (input) {
      const now = yield* nowIso;
      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event source.")));
      const existing = rows[0];
      if (!existing || existing.kind !== "webhook") {
        return yield* eventBusError("Webhook event source not found.");
      }
      const token = yield* random.uuidV4();
      const tokenHash = yield* sha256HexEffect(token);
      yield* sql`
        UPDATE event_sources
        SET webhook_token_hash = ${tokenHash}, updated_at = ${now}
        WHERE source_id = ${input.sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not rotate webhook token.")));
      yield* notifyChanged;
      const webhookUrl = yield* buildWebhookUrl(input.sourceId, token);
      const source = yield* decodeSourceRow({ ...existing, updated_at: now });
      return { source, webhookUrl };
    }, mutationPermit.withPermits(1));

    const upsertListener: EventBusService["Service"]["upsertListener"] = Effect.fn(
      "EventBusService.upsertListener",
    )(function* (input) {
      const now = yield* nowIso;
      const listenerId = input.id ?? EventListenerId.make(yield* makeId("evtlis"));
      const existingRows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${listenerId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event listener.")));
      const existing = existingRows[0] ?? null;
      const ownerId = ownerIdOf(input.owner);
      if (
        existing !== null &&
        (existing.owner_kind !== input.owner.kind || existing.owner_id !== ownerId)
      ) {
        return yield* eventBusError("Cannot change the owner of an existing event listener.");
      }

      const enabled = input.enabled ?? (existing ? existing.enabled === 1 : true);
      const once = input.once ?? (existing ? existing.once === 1 : false);
      const existingCeilingOpt = existing ? decodeRuntimeMode(existing.runtime_mode_ceiling) : null;
      const ceiling: RuntimeMode =
        input.runtimeModeCeiling ??
        (existingCeilingOpt !== null && existingCeilingOpt._tag === "Some"
          ? existingCeilingOpt.value
          : "full-access");

      // Strictly enforce structural scope isolation & runtime mode ceilings.
      yield* assertListenerScopeAllowed(input.owner, input.scope, input.action);
      yield* validateActionAndCeilings(input.action, ceiling, enabled);

      const scopeCols = encodeScopeColumns(input.scope);
      if (input.sourceId !== null && input.sourceId !== undefined) {
        const sourceRows = yield* sql<{
          readonly scope_kind: string;
          readonly scope_id: string | null;
          readonly target_bot_ids_json: string | null;
        }>`
          SELECT scope_kind, scope_id, target_bot_ids_json FROM event_sources WHERE source_id = ${input.sourceId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not validate event listener source.")));
        const sourceRow = sourceRows[0];
        if (!sourceRow) {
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
        yield* assertSourceAudienceAllowed(
          parseTargetBotIdsJson(sourceRow.target_bot_ids_json),
          input.owner,
        );
      }
      const filterJson = yield* encodeFilters(input.filters ?? []).pipe(
        Effect.mapError(mapUnknownEventError("Could not encode listener filters.")),
      );
      const actionJson = yield* encodeAction(input.action).pipe(
        Effect.mapError(mapUnknownEventError("Could not encode listener action.")),
      );

      if (existing === null) {
        yield* sql`
          INSERT INTO event_listeners (
            listener_id, name, enabled, once, owner_kind, owner_id,
            scope_kind, scope_id, source_id, event_type_pattern, filter_json,
            action_kind, action_config_json, runtime_mode_ceiling,
            last_triggered_at, trigger_count, created_at, updated_at
          ) VALUES (
            ${listenerId}, ${input.name}, ${enabled ? 1 : 0}, ${once ? 1 : 0},
            ${input.owner.kind}, ${ownerId},
            ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${input.sourceId ?? null},
            ${input.eventTypePattern}, ${filterJson},
            ${input.action.kind}, ${actionJson}, ${ceiling},
            NULL, 0, ${now}, ${now}
          )
        `.pipe(Effect.mapError(mapUnknownEventError("Could not create event listener.")));
      } else {
        yield* sql`
          UPDATE event_listeners
          SET name = ${input.name},
              enabled = ${enabled ? 1 : 0},
              once = ${once ? 1 : 0},
              scope_kind = ${scopeCols.scopeKind},
              scope_id = ${scopeCols.scopeId},
              source_id = ${input.sourceId ?? null},
              event_type_pattern = ${input.eventTypePattern},
              filter_json = ${filterJson},
              action_kind = ${input.action.kind},
              action_config_json = ${actionJson},
              runtime_mode_ceiling = ${ceiling},
              updated_at = ${now}
          WHERE listener_id = ${listenerId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not update event listener.")));
        if (!enabled && input.owner.kind === "thread") {
          yield* updateThreadListenerAwait(input.owner.threadId, [listenerId], false, false).pipe(
            Effect.ignore,
          );
        }
      }

      yield* notifyChanged;
      const savedRows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${listenerId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not reload event listener.")));
      const saved = savedRows[0];
      if (!saved) return yield* eventBusError("Saved event listener missing.");
      return { listener: yield* decodeListenerRow(saved) };
    }, mutationPermit.withPermits(1));

    const setListenerEnabled: EventBusService["Service"]["setListenerEnabled"] = Effect.fn(
      "EventBusService.setListenerEnabled",
    )(function* (input) {
      const now = yield* nowIso;
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${input.listenerId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event listener.")));
      const existing = rows[0];
      if (!existing) return yield* eventBusError("Event listener not found.");
      const decoded = yield* decodeListenerRow(existing);
      if (input.enabled) {
        yield* assertListenerScopeAllowed(decoded.owner, decoded.scope, decoded.action);
        yield* validateActionAndCeilings(decoded.action, decoded.runtimeModeCeiling, true);
        if (decoded.sourceId !== null) {
          const sourceRows = yield* sql<{
            readonly scope_kind: string;
            readonly scope_id: string | null;
            readonly target_bot_ids_json: string | null;
          }>`
            SELECT scope_kind, scope_id, target_bot_ids_json
            FROM event_sources
            WHERE source_id = ${decoded.sourceId}
          `.pipe(
            Effect.mapError(mapUnknownEventError("Could not verify bound event source audience.")),
          );
          const sourceRow = sourceRows[0];
          if (!sourceRow) {
            return yield* eventBusError("Bound event source no longer exists.");
          }
          const scopeCols = encodeScopeColumns(decoded.scope);
          if (
            sourceRow.scope_kind !== scopeCols.scopeKind ||
            sourceRow.scope_id !== scopeCols.scopeId
          ) {
            return yield* eventBusError("Listener scope must match the bound event source scope.");
          }
          yield* assertSourceAudienceAllowed(
            parseTargetBotIdsJson(sourceRow.target_bot_ids_json),
            decoded.owner,
          );
        }
      }
      yield* sql`
        UPDATE event_listeners
        SET enabled = ${input.enabled ? 1 : 0}, updated_at = ${now}
        WHERE listener_id = ${input.listenerId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not toggle event listener.")));
      if (!input.enabled && decoded.owner.kind === "thread") {
        yield* updateThreadListenerAwait(decoded.owner.threadId, [decoded.id], false);
      }
      yield* notifyChanged;
      return { listener: { ...decoded, enabled: input.enabled, updatedAt: now } };
    }, mutationPermit.withPermits(1));

    const deleteListener: EventBusService["Service"]["deleteListener"] = Effect.fn(
      "EventBusService.deleteListener",
    )(function* (input) {
      const existingRows = yield* sql<{
        readonly owner_kind: string;
        readonly owner_id: string;
      }>`
        SELECT owner_kind, owner_id FROM event_listeners WHERE listener_id = ${input.listenerId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event listener before delete.")));
      yield* sql`DELETE FROM event_listeners WHERE listener_id = ${input.listenerId}`.pipe(
        Effect.mapError(mapUnknownEventError("Could not delete event listener.")),
      );
      if (existingRows[0]?.owner_kind === "thread") {
        yield* updateThreadListenerAwait(
          ThreadId.make(existingRows[0].owner_id),
          [input.listenerId],
          false,
        );
      }
      yield* notifyChanged;
      return { listenerId: input.listenerId };
    }, mutationPermit.withPermits(1));

    const awaitListeners: EventBusService["Service"]["awaitListeners"] = Effect.fn(
      "EventBusService.awaitListeners",
    )(function* (input) {
      if (input.listenerIds.length === 0) {
        return { matched: [], unmatched: [] };
      }
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners
        WHERE owner_kind = 'thread'
          AND owner_id = ${input.threadId}
          AND ${sql.in("listener_id", input.listenerIds)}
          AND (${input.awaited ? 1 : 0} = 0 OR enabled = 1)
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load thread event listeners.")));
      const initialMatched: Array<EventListenerId> = [];
      for (const row of rows) {
        if (!input.awaited) {
          initialMatched.push(EventListenerId.make(row.listener_id));
          continue;
        }
        const decoded = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
        if (!decoded) continue;
        const scopeCheck = yield* assertListenerScopeAllowed(
          decoded.owner,
          decoded.scope,
          decoded.action,
        ).pipe(Effect.result);
        if (scopeCheck._tag === "Failure") continue;
        if (decoded.sourceId !== null) {
          const sourceRows = yield* sql<{
            readonly enabled: number;
            readonly scope_kind: string;
            readonly scope_id: string | null;
            readonly target_bot_ids_json: string | null;
          }>`
            SELECT enabled, scope_kind, scope_id, target_bot_ids_json
            FROM event_sources
            WHERE source_id = ${decoded.sourceId}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
          const sourceRow = sourceRows[0];
          if (!sourceRow || sourceRow.enabled !== 1) continue;
          const scopeCols = encodeScopeColumns(decoded.scope);
          if (
            sourceRow.scope_kind !== scopeCols.scopeKind ||
            sourceRow.scope_id !== scopeCols.scopeId
          ) {
            continue;
          }
          const audienceCheck = yield* assertSourceAudienceAllowed(
            parseTargetBotIdsJson(sourceRow.target_bot_ids_json),
            decoded.owner,
          ).pipe(Effect.result);
          if (audienceCheck._tag === "Failure") continue;
        }
        initialMatched.push(decoded.id);
      }
      let matched: ReadonlyArray<EventListenerId> = initialMatched;
      if (initialMatched.length > 0) {
        yield* updateThreadListenerAwait(
          input.threadId,
          initialMatched,
          input.awaited,
          input.awaited,
        );
        // Reconcile against concurrent one-shot dispatch: if a listener fired and disabled itself
        // between our initial SELECT and wait registration, release its wait immediately so the
        // thread is never stranded waiting on a disabled listener.
        if (input.awaited) {
          const stillEnabledRows = yield* sql<{ readonly listener_id: string }>`
            SELECT listener_id FROM event_listeners
            WHERE owner_kind = 'thread'
              AND owner_id = ${input.threadId}
              AND ${sql.in("listener_id", initialMatched)}
              AND enabled = 1
          `.pipe(
            Effect.mapError(
              mapUnknownEventError("Could not reconcile thread event listener wait state."),
            ),
          );
          const stillEnabledSet = new Set(stillEnabledRows.map((r) => r.listener_id));
          const firedDuringRegister = initialMatched.filter((id) => !stillEnabledSet.has(id));
          if (firedDuringRegister.length > 0) {
            yield* updateThreadListenerAwait(
              input.threadId,
              firedDuringRegister,
              false,
              false,
            ).pipe(Effect.ignore);
          }
          matched = initialMatched.filter((id) => stillEnabledSet.has(id));
        }
      }
      const matchedSet = new Set<string>(matched);
      return {
        matched,
        unmatched: input.listenerIds.filter((id) => !matchedSet.has(id)),
      };
    }, mutationPermit.withPermits(1));

    const ensureThreadSource: EventBusService["Service"]["ensureThreadSource"] = Effect.fn(
      "EventBusService.ensureThreadSource",
    )(function* (input) {
      // Re-verify authoritative thread assignment under the mutation permit so a stale in-flight
      // worker update can never revert a reassignment or resurrect a deleted source.
      const assignmentRows = yield* sql<{ readonly bot_id: string }>`
        SELECT bot_id FROM bot_thread_assignments WHERE thread_id = ${input.threadId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not verify worker thread assignment.")));
      if (!assignmentRows[0] || assignmentRows[0].bot_id !== input.botId) {
        return yield* eventBusError("Worker thread assignment no longer matches the target bot.");
      }

      const sourceId = EventSourceId.make(`evtsrc:thread:${input.threadId}`);
      const trimmedTitle = input.title.trim().slice(0, 72) || "Worker thread";
      const existingRows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load worker thread event source.")));
      const existing = existingRows[0] ?? null;

      if (existing !== null) {
        if (existing.scope_kind === "bot" && existing.scope_id === input.botId) {
          // Preserve user pause/resume state on the existing worker source; only sync title.
          if (existing.name !== trimmedTitle) {
            const now = yield* nowIso;
            yield* sql`
              UPDATE event_sources SET name = ${trimmedTitle}, updated_at = ${now}
              WHERE source_id = ${sourceId}
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not rename worker thread event source.")),
            );
            yield* notifyChanged;
            return yield* decodeSourceRow({ ...existing, name: trimmedTitle, updated_at: now });
          }
          return yield* decodeSourceRow(existing);
        }

        // Thread was reassigned to a different bot: clean up old bot's source-bound listeners and
        // pending events before moving the source scope to the new owner bot.
        const boundThreadListeners = yield* sql<{
          readonly owner_kind: string;
          readonly owner_id: string;
          readonly listener_id: string;
        }>`
          SELECT owner_kind, owner_id, listener_id FROM event_listeners
          WHERE source_id = ${sourceId} AND owner_kind = 'thread'
        `.pipe(
          Effect.mapError(
            mapUnknownEventError("Could not inspect listeners before reassigning thread source."),
          ),
        );
        yield* releaseThreadWaitsForListeners(boundThreadListeners);
        yield* sql`
          DELETE FROM event_listeners WHERE source_id = ${sourceId}
        `.pipe(
          Effect.mapError(
            mapUnknownEventError("Could not clear listeners before reassigning thread source."),
          ),
        );
        yield* sql`
          UPDATE event_stream
          SET status = 'cancelled', next_retry_at = NULL
          WHERE status = 'pending' AND source_id = ${sourceId}
        `.pipe(
          Effect.mapError(
            mapUnknownEventError("Could not cancel pending events for reassigned thread source."),
          ),
        );
      }

      const result = yield* upsertSourceInternal({
        id: sourceId,
        name: trimmedTitle,
        enabled: true,
        scope: { kind: "bot", botId: input.botId },
        targetBotIds: [input.botId],
        config: {
          kind: "thread",
          threadId: input.threadId,
          eventType: "thread.update",
        },
      });
      return result.source;
    }, mutationPermit.withPermits(1));

    const deleteThreadSource: EventBusService["Service"]["deleteThreadSource"] = Effect.fn(
      "EventBusService.deleteThreadSource",
    )(function* (threadId) {
      const sourceId = EventSourceId.make(`evtsrc:thread:${threadId}`);
      const boundThreadListeners = yield* sql<{
        readonly owner_kind: string;
        readonly owner_id: string;
        readonly listener_id: string;
      }>`
        SELECT owner_kind, owner_id, listener_id FROM event_listeners
        WHERE source_id = ${sourceId} AND owner_kind = 'thread'
      `.pipe(
        Effect.mapError(
          mapUnknownEventError("Could not inspect listeners before deleting thread source."),
        ),
      );
      yield* releaseThreadWaitsForListeners(boundThreadListeners);
      yield* sql`
        UPDATE event_stream
        SET status = 'cancelled', next_retry_at = NULL
        WHERE status = 'pending' AND source_id = ${sourceId}
      `.pipe(
        Effect.mapError(
          mapUnknownEventError("Could not cancel pending events for deleted thread source."),
        ),
      );
      yield* sql`DELETE FROM event_sources WHERE source_id = ${sourceId}`.pipe(
        Effect.mapError(mapUnknownEventError("Could not delete thread event source.")),
      );
      yield* notifyChanged;
    }, mutationPermit.withPermits(1));

    const getSource: EventBusService["Service"]["getSource"] = Effect.fn(
      "EventBusService.getSource",
    )(function* (sourceId) {
      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.mapError(mapUnknownEventError("Could not load event source.")));
      const row = rows[0];
      return row ? yield* decodeSourceRow(row) : null;
    });

    const countEventDeliveries: EventBusService["Service"]["countEventDeliveries"] = Effect.fn(
      "EventBusService.countEventDeliveries",
    )(function* (eventId) {
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM event_deliveries
        WHERE event_id = ${eventId} AND outcome = 'handled'
      `.pipe(Effect.mapError(mapUnknownEventError("Could not count event deliveries.")));
      return rows[0]?.count ?? 0;
    });

    const reconcileThreadOwnerListeners: EventBusService["Service"]["reconcileThreadOwnerListeners"] =
      Effect.fn("EventBusService.reconcileThreadOwnerListeners")(function* (threadId) {
        const now = yield* nowIso;
        const threadListeners = yield* sql<EventListenerRow>`
          SELECT * FROM event_listeners
          WHERE owner_kind = 'thread'
            AND owner_id = ${threadId}
            AND enabled = 1
            AND source_id IS NOT NULL
        `.pipe(
          Effect.mapError(mapUnknownEventError("Could not inspect thread-owned event listeners.")),
        );
        const disallowedIds: Array<string> = [];
        const disallowedThreadRows: Array<{
          readonly owner_kind: string;
          readonly owner_id: string;
          readonly listener_id: string;
        }> = [];
        for (const row of threadListeners) {
          if (!row.source_id) continue;
          const decoded = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
          if (!decoded) continue;
          const sourceRows = yield* sql<{ readonly target_bot_ids_json: string | null }>`
            SELECT target_bot_ids_json FROM event_sources WHERE source_id = ${row.source_id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
          const sourceRow = sourceRows[0];
          const allowed = sourceRow
            ? yield* assertSourceAudienceAllowed(
                parseTargetBotIdsJson(sourceRow.target_bot_ids_json),
                decoded.owner,
              ).pipe(Effect.result)
            : { _tag: "Failure" as const };
          if (allowed._tag === "Failure") {
            disallowedIds.push(row.listener_id);
            disallowedThreadRows.push({
              owner_kind: row.owner_kind,
              owner_id: row.owner_id,
              listener_id: row.listener_id,
            });
          }
        }
        if (disallowedIds.length > 0) {
          yield* sql`
            UPDATE event_listeners
            SET enabled = 0, updated_at = ${now}
            WHERE ${sql.in("listener_id", disallowedIds)}
          `.pipe(
            Effect.mapError(
              mapUnknownEventError("Could not disable incompatible thread listeners."),
            ),
          );
          yield* releaseThreadWaitsForListeners(disallowedThreadRows);
          yield* notifyChanged;
        }
      }, mutationPermit.withPermits(1));

    const reconcileChannelSources: EventBusService["Service"]["reconcileChannelSources"] =
      Effect.fn("EventBusService.reconcileChannelSources")(function* (roomId, memberBotIds) {
        const memberSet = new Set<string>(memberBotIds);
        const now = yield* nowIso;
        const channelSources = yield* sql<{
          readonly source_id: string;
          readonly target_bot_ids_json: string | null;
        }>`
          SELECT source_id, target_bot_ids_json
          FROM event_sources
          WHERE scope_kind = 'channel'
            AND scope_id = ${roomId}
            AND target_bot_ids_json IS NOT NULL
        `.pipe(Effect.mapError(mapUnknownEventError("Could not inspect channel event sources.")));
        let changed = false;
        for (const row of channelSources) {
          const parsed = parseTargetBotIdsJson(row.target_bot_ids_json);
          if (!parsed || parsed.length === 0) continue;
          const remaining = parsed.filter((id) => memberSet.has(id));
          if (remaining.length === parsed.length) continue;
          changed = true;
          const nextTargetsJson =
            remaining.length > 0
              ? yield* encodeTargetBotIds(remaining).pipe(
                  Effect.mapError(mapUnknownEventError("Could not encode channel target bot IDs.")),
                )
              : "[]";
          if (remaining.length > 0) {
            yield* sql`
              UPDATE event_sources
              SET target_bot_ids_json = ${nextTargetsJson}, updated_at = ${now}
              WHERE source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not prune channel source audience.")),
            );
          } else {
            yield* sql`
              UPDATE event_sources
              SET enabled = 0, next_fire_at = NULL, target_bot_ids_json = '[]', updated_at = ${now}
              WHERE source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not disable orphaned channel event source."),
              ),
            );
            yield* sql`
              UPDATE event_stream
              SET status = 'cancelled', next_retry_at = NULL
              WHERE status = 'pending' AND source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not cancel pending events for channel source."),
              ),
            );
          }
          const boundRows = yield* sql<EventListenerRow>`
            SELECT * FROM event_listeners
            WHERE source_id = ${row.source_id} AND enabled = 1
          `.pipe(
            Effect.mapError(mapUnknownEventError("Could not inspect bound channel listeners.")),
          );
          const disallowedIds: Array<string> = [];
          const disallowedThreadRows: Array<{
            readonly owner_kind: string;
            readonly owner_id: string;
            readonly listener_id: string;
          }> = [];
          for (const bound of boundRows) {
            const decoded = yield* decodeListenerRow(bound).pipe(Effect.orElseSucceed(() => null));
            if (!decoded) continue;
            const check = yield* assertSourceAudienceAllowed(remaining, decoded.owner).pipe(
              Effect.result,
            );
            if (check._tag === "Failure") {
              disallowedIds.push(bound.listener_id);
              if (bound.owner_kind === "thread") {
                disallowedThreadRows.push({
                  owner_kind: bound.owner_kind,
                  owner_id: bound.owner_id,
                  listener_id: bound.listener_id,
                });
              }
            }
          }
          if (disallowedIds.length > 0) {
            yield* sql`
              UPDATE event_listeners
              SET enabled = 0, updated_at = ${now}
              WHERE ${sql.in("listener_id", disallowedIds)}
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not disable incompatible channel listeners."),
              ),
            );
          }
          if (disallowedThreadRows.length > 0) {
            yield* releaseThreadWaitsForListeners(disallowedThreadRows);
          }
        }
        // Also disable any bot listeners scoped directly to this channel for removed members.
        const memberList = [...memberSet];
        const staleChannelBotListeners =
          memberList.length === 0
            ? yield* sql<{ readonly listener_id: string }>`
                SELECT listener_id FROM event_listeners
                WHERE owner_kind = 'bot'
                  AND scope_kind = 'channel'
                  AND scope_id = ${roomId}
                  AND enabled = 1
              `.pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not inspect channel-scoped bot listeners."),
                ),
              )
            : yield* sql<{ readonly listener_id: string }>`
                SELECT listener_id FROM event_listeners
                WHERE owner_kind = 'bot'
                  AND scope_kind = 'channel'
                  AND scope_id = ${roomId}
                  AND enabled = 1
                  AND NOT ${sql.in("owner_id", memberList)}
              `.pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not inspect channel-scoped bot listeners."),
                ),
              );
        if (staleChannelBotListeners.length > 0) {
          changed = true;
          const staleIds = staleChannelBotListeners.map((item) => item.listener_id);
          yield* sql`
            UPDATE event_listeners
            SET enabled = 0, updated_at = ${now}
            WHERE ${sql.in("listener_id", staleIds)}
          `.pipe(
            Effect.mapError(
              mapUnknownEventError("Could not disable removed channel member listeners."),
            ),
          );
        }
        if (changed) {
          yield* notifyChanged;
        }
      }, mutationPermit.withPermits(1));

    const emit: EventBusService["Service"]["emit"] = Effect.fn("EventBusService.emit")(
      function* (input) {
        const nowDt = yield* nowDateTime;
        const now = DateTime.formatIso(nowDt);
        const eventId = StreamEventId.make(yield* makeId("evt"));
        let deliverAt = now;
        let deliverMs = DateTime.toEpochMillis(nowDt);
        if (input.deliverAt !== undefined) {
          const parsed = DateTime.make(input.deliverAt);
          if (parsed._tag === "None") {
            return yield* eventBusError(`Invalid deliverAt timestamp: ${input.deliverAt}`);
          }
          deliverAt = DateTime.formatIso(parsed.value);
          deliverMs = DateTime.toEpochMillis(parsed.value);
        }
        const scopeCols = encodeScopeColumns(input.scope);
        let targetBotIdsJson: string | null = null;
        let sourceKind: string | null = null;
        if (input.sourceId !== undefined && input.sourceId !== null) {
          const sourceRows = yield* sql<{
            readonly kind: string;
            readonly enabled: number;
            readonly target_bot_ids_json: string | null;
          }>`
            SELECT kind, enabled, target_bot_ids_json FROM event_sources WHERE source_id = ${input.sourceId}
          `.pipe(Effect.mapError(mapUnknownEventError("Could not load source for event emit.")));
          const sourceRow = sourceRows[0];
          if (!sourceRow) {
            return yield* eventBusError("Event source not found.");
          }
          targetBotIdsJson = sourceRow.target_bot_ids_json;
          sourceKind = sourceRow.kind;
        }
        const urgencyColumn = input.urgency ?? "";
        const eventTitle = input.title ?? "";
        const payload = input.payload ?? {};
        const payloadJson = encodePayloadJsonSafe(payload);

        yield* sql`
        INSERT INTO event_stream (
          event_id, source_id, created_by_bot_id, event_type, scope_kind, scope_id,
          urgency, target_bot_ids_json, title, payload_json, deliver_at, status, created_at, delivered_at
        ) VALUES (
          ${eventId}, ${input.sourceId ?? null}, ${input.createdByBotId ?? null}, ${input.eventType},
          ${scopeCols.scopeKind}, ${scopeCols.scopeId},
          ${urgencyColumn}, ${targetBotIdsJson}, ${eventTitle}, ${payloadJson}, ${deliverAt}, 'pending', ${now}, NULL
        )
      `.pipe(Effect.mapError(mapUnknownEventError("Could not emit event onto stream.")));

        if (sourceKind === "thread" && input.sourceId !== undefined && input.sourceId !== null) {
          yield* sql`
            UPDATE event_sources
            SET fire_count = fire_count + 1, last_fired_at = ${now}, updated_at = ${now}
            WHERE source_id = ${input.sourceId}
          `.pipe(Effect.ignore);
        }

        const event: StreamEvent = {
          id: eventId,
          sourceId: input.sourceId ?? null,
          eventType: input.eventType,
          scope: input.scope,
          ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
          title: eventTitle,
          payload,
          deliverAt,
          status: "pending",
          createdAt: now,
          deliveredAt: null,
        };

        const nowMs = DateTime.toEpochMillis(nowDt);
        if (deliverMs <= nowMs) {
          yield* dispatchSingleEvent(event);
          const reloaded = yield* sql<StreamEventRow>`
          SELECT * FROM event_stream WHERE event_id = ${eventId}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
          return { event: reloaded[0] ? decodeEventRow(reloaded[0]) : event };
        }

        yield* notifyChanged;
        return { event };
      },
    );

    const cancelEvent: EventBusService["Service"]["cancelEvent"] = Effect.fn(
      "EventBusService.cancelEvent",
    )(function* (input) {
      const rows = yield* sql<{ readonly event_id: string }>`
        UPDATE event_stream
        SET status = 'cancelled'
        WHERE event_id = ${input.eventId} AND status = 'pending'
        RETURNING event_id
      `.pipe(Effect.mapError(mapUnknownEventError("Could not cancel pending event.")));
      yield* notifyChanged;
      return { eventId: input.eventId, cancelled: rows.length > 0 };
    });

    const cancelCallerOwnedEvent: EventBusService["Service"]["cancelCallerOwnedEvent"] = Effect.fn(
      "EventBusService.cancelCallerOwnedEvent",
    )(function* (input) {
      const rows =
        input.owner.kind === "bot"
          ? yield* sql<{ readonly event_id: string }>`
              UPDATE event_stream
              SET status = 'cancelled'
              WHERE event_id = ${input.eventId}
                AND status = 'pending'
                AND source_id IS NULL
                AND event_type != 'thread.lifetime_expired'
                AND (
                  (scope_kind = 'bot' AND scope_id = ${input.owner.botId})
                  OR (scope_kind = 'channel' AND created_by_bot_id = ${input.owner.botId})
                )
              RETURNING event_id
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not cancel caller-owned bot event.")),
            )
          : input.owner.kind === "room"
            ? yield* sql<{ readonly event_id: string }>`
                UPDATE event_stream
                SET status = 'cancelled'
                WHERE event_id = ${input.eventId}
                  AND status = 'pending'
                  AND source_id IS NULL
                  AND event_type != 'thread.lifetime_expired'
                  AND scope_kind = 'channel'
                  AND scope_id = ${input.owner.roomId}
                RETURNING event_id
              `.pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not cancel caller-owned channel event."),
                ),
              )
            : yield* sql<{ readonly event_id: string }>`
                UPDATE event_stream
                SET status = 'cancelled'
                WHERE event_id = ${input.eventId}
                  AND status = 'pending'
                  AND source_id IS NULL
                  AND event_type != 'thread.lifetime_expired'
                  AND scope_kind = 'thread'
                  AND scope_id = ${input.owner.threadId}
                RETURNING event_id
              `.pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not cancel caller-owned thread event."),
                ),
              );
      if (rows.length > 0) {
        yield* notifyChanged;
      }
      return { eventId: input.eventId, cancelled: rows.length > 0 };
    });

    const listUpcomingForScope: EventBusService["Service"]["listUpcomingForScope"] = Effect.fn(
      "EventBusService.listUpcomingForScope",
    )(
      function* (scope, limit = 50) {
        const bounded = Math.max(1, Math.min(200, limit));
        const scopeCols = encodeScopeColumns(scope);
        const rows =
          scopeCols.scopeId === null
            ? yield* sql<StreamEventRow>`
                SELECT * FROM event_stream
                WHERE status = 'pending' AND scope_kind = ${scopeCols.scopeKind} AND scope_id IS NULL
                ORDER BY deliver_at ASC
                LIMIT ${bounded}
              `
            : yield* sql<StreamEventRow>`
                SELECT * FROM event_stream
                WHERE status = 'pending' AND scope_kind = ${scopeCols.scopeKind} AND scope_id = ${scopeCols.scopeId}
                ORDER BY deliver_at ASC
                LIMIT ${bounded}
              `;
        return rows.map(decodeEventRow);
      },
      Effect.mapError(mapUnknownEventError("Could not list upcoming events.")),
    );

    const listListenersForOwner: EventBusService["Service"]["listListenersForOwner"] = Effect.fn(
      "EventBusService.listListenersForOwner",
    )(function* (owner) {
      const ownerId = ownerIdOf(owner);
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners
        WHERE owner_kind = ${owner.kind} AND owner_id = ${ownerId}
        ORDER BY created_at ASC
      `.pipe(Effect.mapError(mapUnknownEventError("Could not list owner listeners.")));
      return yield* Effect.forEach(rows, decodeListenerRow);
    });

    const attachHeartbeatPreset: EventBusService["Service"]["attachHeartbeatPreset"] = Effect.fn(
      "EventBusService.attachHeartbeatPreset",
    )(function* (input) {
      // Heartbeats are shared global event sources by cadence; bots subscribe via listeners
      // so multiple bots can listen to the exact same heartbeat instead of 1:1 per-bot timers.
      const sourceId = EventSourceId.make(`evtsrc:heartbeat:${input.everyMinutes}m`);
      const listenerId = EventListenerId.make(`evtlis:heartbeat:${input.botId}`);
      const existingRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      const existingName = existingRows[0]?.name.trim();
      const existed = existingRows.length > 0;
      const { source } = yield* upsertSource({
        id: sourceId,
        name: existingName || `Heartbeat (${input.everyMinutes}m)`,
        enabled: true,
        scope: { kind: "global" },
        config: {
          kind: "timer_interval",
          everyMs: input.everyMinutes * 60_000,
          eventType: "timer.heartbeat",
        },
      });
      const { listener } = yield* upsertListener({
        id: listenerId,
        name: `Heartbeat check-in (${input.everyMinutes}m)`,
        enabled: true,
        once: false,
        owner: { kind: "bot", botId: input.botId },
        scope: { kind: "global" },
        sourceId,
        eventTypePattern: "timer.heartbeat",
        filters: [],
        action: {
          kind: "bot_inbox",
          botId: input.botId,
          urgency: "when_idle",
          ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
        },
        runtimeModeCeiling: "full-access",
      }).pipe(
        Effect.onError(() =>
          existed ? Effect.void : deleteSource({ sourceId }).pipe(Effect.ignore),
        ),
      );
      return { source, listener };
    });

    const attachDreamingPreset: EventBusService["Service"]["attachDreamingPreset"] = Effect.fn(
      "EventBusService.attachDreamingPreset",
    )(function* (input) {
      const sourceId = EventSourceId.make(`evtsrc:dream:${input.botId}`);
      const listenerId = EventListenerId.make(`evtlis:dream:${input.botId}`);
      const existingRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM event_sources WHERE source_id = ${sourceId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      const existingName = existingRows[0]?.name.trim();
      const existed = existingRows.length > 0;
      const { source } = yield* upsertSource({
        id: sourceId,
        name: existingName || `Daily Dreaming (${input.timeOfDay})`,
        enabled: true,
        scope: { kind: "bot", botId: input.botId },
        config: {
          kind: "timer_fixed_time",
          timeOfDay: input.timeOfDay,
          eventType: "timer.dream",
        },
      });
      const { listener } = yield* upsertListener({
        id: listenerId,
        name: `Daily memory dreaming (${input.timeOfDay})`,
        enabled: true,
        once: false,
        owner: { kind: "bot", botId: input.botId },
        scope: { kind: "bot", botId: input.botId },
        sourceId,
        eventTypePattern: "timer.dream",
        filters: [],
        action: {
          kind: "bot_dream",
          botId: input.botId,
        },
        runtimeModeCeiling: "full-access",
      }).pipe(
        Effect.onError(() =>
          existed ? Effect.void : deleteSource({ sourceId }).pipe(Effect.ignore),
        ),
      );
      return { source, listener };
    });

    const hasWebhookSource: EventBusService["Service"]["hasWebhookSource"] = (sourceId) =>
      sql<{ readonly source_id: string }>`
        SELECT source_id FROM event_sources WHERE source_id = ${sourceId} AND kind = 'webhook'
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      );

    const handleWebhook: EventBusService["Service"]["handleWebhook"] = Effect.fn(
      "EventBusService.handleWebhook",
    )(function* (request) {
      if (managedPolicyOption._tag === "Some") {
        const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
        if (deniedOrg !== undefined) {
          return {
            ok: false as const,
            status: 403,
            error: `Webhook event sources are disabled by ${deniedOrg} policy.`,
          };
        }
      }

      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${request.sourceId} AND kind = 'webhook'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventSourceRow>));
      const row = rows[0];
      if (!row || row.enabled !== 1 || row.webhook_token_hash === null) {
        return { ok: false as const, status: 404, error: "Webhook event source not found." };
      }

      const tokenHash = yield* sha256HexEffect(request.token);
      const tokenMatches = yield* constantTimeEquals(tokenHash, row.webhook_token_hash).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.orElseSucceed(() => false),
      );
      if (!tokenMatches) {
        return { ok: false as const, status: 401, error: "Invalid webhook token." };
      }

      const config = yield* decodeSourceConfig(row.config_json).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (config === null || config.kind !== "webhook") {
        return { ok: false as const, status: 500, error: "Invalid webhook source config." };
      }

      if (config.signature != null) {
        if (row.webhook_secret === null) {
          return { ok: false as const, status: 401, error: "Webhook signing secret missing." };
        }
        const normalizedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(request.headers)) {
          if (typeof v === "string") {
            normalizedHeaders[k.toLowerCase()] = v;
          }
        }
        const sigValid = yield* verifyWebhookSignature({
          signature: {
            header: config.signature.header,
            prefix: config.signature.prefix ?? "",
            encoding: config.signature.encoding,
          },
          secret: row.webhook_secret,
          headers: normalizedHeaders,
          body: request.rawBody,
        }).pipe(
          Effect.provideService(Mac.Mac, mac),
          Effect.orElseSucceed(() => false),
        );
        if (!sigValid) {
          return { ok: false as const, status: 401, error: "Invalid webhook signature." };
        }
      }

      const nowDt = yield* nowDateTime;
      if (config.maxDeliveryAgeMinutes != null && request.relayReceivedAt !== undefined) {
        const receivedDt = DateTime.make(request.relayReceivedAt);
        if (receivedDt._tag === "Some") {
          const ageMs = DateTime.toEpochMillis(nowDt) - DateTime.toEpochMillis(receivedDt.value);
          if (ageMs > config.maxDeliveryAgeMinutes * 60_000) {
            return { ok: false as const, status: 410, error: "Webhook delivery expired." };
          }
        }
      }

      const bodyText = new TextDecoder().decode(request.rawBody);
      const parsedBody = parseWebhookJsonBody(bodyText);
      const now = DateTime.formatIso(nowDt);
      const eventType = config.eventType ?? "webhook.received";
      const scope = decodeSourceScopeColumns(row.scope_kind, row.scope_id);
      const scopeCols = encodeScopeColumns(scope);
      const title = typeof parsedBody.title === "string" ? parsedBody.title.trim() : "";
      const payload = {
        ...parsedBody,
        method: request.method,
        body: parsedBody,
      };
      const payloadJson = encodePayloadJsonSafe(payload);
      const candidateEventId = StreamEventId.make(yield* makeId("evt"));

      // Atomically claim the relayDeliveryId (if present), increment source stats, and persist the pending event
      // before dispatching so concurrent webhook retries can never execute twice.
      const claimed = yield* webhookClaimPermit
        .withPermits(1)(
          sql.withTransaction(
            Effect.gen(function* () {
              if (request.relayDeliveryId !== undefined) {
                yield* sql`
                  INSERT OR IGNORE INTO webhook_deliveries (source_id, relay_delivery_id, event_id, received_at)
                  VALUES (${request.sourceId}, ${request.relayDeliveryId}, ${candidateEventId}, ${now})
                `;
                const existingClaim = yield* sql<{ readonly event_id: string }>`
                  SELECT event_id FROM webhook_deliveries
                  WHERE source_id = ${request.sourceId} AND relay_delivery_id = ${request.relayDeliveryId}
                `;
                const claimedId = existingClaim[0]?.event_id;
                if (claimedId !== undefined && claimedId !== candidateEventId) {
                  return { duplicate: true as const, eventId: StreamEventId.make(claimedId) };
                }
              }

              yield* sql`
                UPDATE event_sources
                SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
                WHERE source_id = ${request.sourceId}
              `;

              yield* sql`
                INSERT INTO event_stream (
                  event_id, source_id, event_type, scope_kind, scope_id,
                  urgency, target_bot_ids_json, title, payload_json, deliver_at, status, created_at, delivered_at
                ) VALUES (
                  ${candidateEventId}, ${request.sourceId}, ${eventType},
                  ${scopeCols.scopeKind}, ${scopeCols.scopeId},
                  ${""}, ${row.target_bot_ids_json}, ${title}, ${payloadJson}, ${now}, 'pending', ${now}, NULL
                )
              `;

              const event: StreamEvent = {
                id: candidateEventId,
                sourceId: request.sourceId,
                eventType,
                scope,
                title,
                payload,
                deliverAt: now,
                status: "pending",
                createdAt: now,
                deliveredAt: null,
              };
              return { duplicate: false as const, event };
            }),
          ),
        )
        .pipe(Effect.result);

      if (claimed._tag === "Failure") {
        return { ok: false as const, status: 500, error: "Could not persist webhook event." };
      }
      if (claimed.success.duplicate) {
        return { ok: true as const, eventId: claimed.success.eventId };
      }

      yield* dispatchSingleEvent(claimed.success.event).pipe(Effect.ignore);
      return { ok: true as const, eventId: claimed.success.event.id };
    });

    const handleMcpPushNotification: EventBusService["Service"]["handleMcpPushNotification"] =
      Effect.fn("EventBusService.handleMcpPushNotification")(function* (notification) {
        const rows = yield* sql<EventSourceRow>`
          SELECT * FROM event_sources WHERE enabled = 1 AND kind = 'mcp_push'
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventSourceRow>));
        const now = yield* nowIso;

        for (const row of rows) {
          const config = yield* decodeSourceConfig(row.config_json).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (config === null || config.kind !== "mcp_push") continue;
          if (config.serverId != null && config.serverId !== notification.serverId) continue;
          if (!matchesEventPattern(config.methodPattern, notification.method)) continue;

          yield* sql`
            UPDATE event_sources
            SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
            WHERE source_id = ${row.source_id}
          `.pipe(Effect.ignore);

          yield* emit({
            sourceId: EventSourceId.make(row.source_id),
            eventType: config.eventType ?? `mcp.push.${notification.method}`,
            scope: decodeSourceScopeColumns(row.scope_kind, row.scope_id),
            title: `MCP push (${notification.serverId}): ${notification.method}`,
            payload: {
              serverId: notification.serverId,
              method: notification.method,
              params: notification.params ?? null,
            },
          }).pipe(Effect.ignore);
        }
      });

    const cleanupScope: EventBusService["Service"]["cleanupScope"] = Effect.fn(
      "EventBusService.cleanupScope",
    )(function* (scope) {
      if (scope.kind === "bot") {
        const affectedThreadListeners = yield* sql<{
          readonly owner_kind: string;
          readonly owner_id: string;
          readonly listener_id: string;
        }>`
          SELECT owner_kind, owner_id, listener_id FROM event_listeners
          WHERE owner_kind = 'thread'
            AND (
              (scope_kind = 'bot' AND scope_id = ${scope.botId})
              OR source_id IN (SELECT source_id FROM event_sources WHERE scope_kind = 'bot' AND scope_id = ${scope.botId})
              OR (
                scope_kind = 'thread'
                AND listener_id LIKE 'evtlis:lifetime:%'
                AND scope_id IN (SELECT thread_id FROM bot_thread_assignments WHERE bot_id = ${scope.botId})
              )
            )
        `.pipe(
          Effect.mapError(
            mapUnknownEventError("Could not inspect thread listeners during bot cleanup."),
          ),
        );
        yield* releaseThreadWaitsForListeners(affectedThreadListeners);
        yield* sql`
          DELETE FROM event_listeners
          WHERE (owner_kind = 'bot' AND owner_id = ${scope.botId})
             OR (scope_kind = 'bot' AND scope_id = ${scope.botId})
             OR (
               scope_kind = 'thread'
               AND listener_id LIKE 'evtlis:lifetime:%'
               AND scope_id IN (SELECT thread_id FROM bot_thread_assignments WHERE bot_id = ${scope.botId})
             )
        `.pipe(Effect.mapError(mapUnknownEventError("Could not clean up bot event listeners.")));
        yield* sql`
          UPDATE event_stream
          SET status = 'cancelled', next_retry_at = NULL
          WHERE status = 'pending'
            AND (
              (scope_kind = 'bot' AND scope_id = ${scope.botId})
              OR source_id IN (SELECT source_id FROM event_sources WHERE scope_kind = 'bot' AND scope_id = ${scope.botId})
              OR (
                scope_kind = 'thread'
                AND event_type = 'thread.lifetime_expired'
                AND scope_id IN (SELECT thread_id FROM bot_thread_assignments WHERE bot_id = ${scope.botId})
              )
            )
        `.pipe(Effect.mapError(mapUnknownEventError("Could not cancel bot pending events.")));
        yield* sql`
          DELETE FROM event_sources
          WHERE scope_kind = 'bot' AND scope_id = ${scope.botId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not clean up bot event sources.")));

        // Prune the deleted bot from target_bot_ids_json on any remaining global/channel sources.
        // If this bot was the sole target, fail closed by disabling the source & cancelling its pending events.
        const targetedSources = yield* sql<{
          readonly source_id: string;
          readonly target_bot_ids_json: string | null;
        }>`
          SELECT source_id, target_bot_ids_json FROM event_sources
          WHERE target_bot_ids_json IS NOT NULL
        `.pipe(Effect.mapError(mapUnknownEventError("Could not inspect targeted event sources.")));
        const now = yield* nowIso;
        for (const row of targetedSources) {
          const parsed = parseTargetBotIdsJson(row.target_bot_ids_json);
          if (!parsed || !parsed.includes(scope.botId)) continue;
          const remaining = parsed.filter((id) => id !== scope.botId);
          if (remaining.length > 0) {
            const encoded = yield* encodeTargetBotIds(remaining).pipe(
              Effect.mapError(mapUnknownEventError("Could not update pruned target bot IDs.")),
            );
            yield* sql`
              UPDATE event_sources
              SET target_bot_ids_json = ${encoded}, updated_at = ${now}
              WHERE source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(mapUnknownEventError("Could not prune deleted bot from source.")),
            );
            // Disable and release waits for any thread listeners bound to this source whose
            // thread was owned by the deleted bot.
            const strandedThreadListeners = yield* sql<{
              readonly owner_kind: string;
              readonly owner_id: string;
              readonly listener_id: string;
            }>`
              SELECT owner_kind, owner_id, listener_id FROM event_listeners
              WHERE source_id = ${row.source_id}
                AND enabled = 1
                AND owner_kind = 'thread'
                AND owner_id IN (SELECT thread_id FROM bot_thread_assignments WHERE bot_id = ${scope.botId})
            `.pipe(
              Effect.mapError(
                mapUnknownEventError(
                  "Could not inspect stranded thread listeners on bot deletion.",
                ),
              ),
            );
            if (strandedThreadListeners.length > 0) {
              const ids = strandedThreadListeners.map((item) => item.listener_id);
              yield* sql`
                UPDATE event_listeners
                SET enabled = 0, updated_at = ${now}
                WHERE ${sql.in("listener_id", ids)}
              `.pipe(
                Effect.mapError(
                  mapUnknownEventError("Could not disable stranded thread listeners."),
                ),
              );
              yield* releaseThreadWaitsForListeners(strandedThreadListeners);
            }
          } else {
            const orphanedBoundThreadListeners = yield* sql<{
              readonly owner_kind: string;
              readonly owner_id: string;
              readonly listener_id: string;
            }>`
              SELECT owner_kind, owner_id, listener_id FROM event_listeners
              WHERE source_id = ${row.source_id} AND enabled = 1 AND owner_kind = 'thread'
            `.pipe(
              Effect.mapError(
                mapUnknownEventError(
                  "Could not inspect bound thread listeners for orphaned source.",
                ),
              ),
            );
            yield* sql`
              UPDATE event_sources
              SET enabled = 0, next_fire_at = NULL, target_bot_ids_json = '[]', updated_at = ${now}
              WHERE source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not disable orphaned single-bot event source."),
              ),
            );
            yield* sql`
              UPDATE event_listeners
              SET enabled = 0, updated_at = ${now}
              WHERE source_id = ${row.source_id} AND enabled = 1
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not disable listeners bound to orphaned source."),
              ),
            );
            if (orphanedBoundThreadListeners.length > 0) {
              yield* releaseThreadWaitsForListeners(orphanedBoundThreadListeners);
            }
            yield* sql`
              UPDATE event_stream
              SET status = 'cancelled', next_retry_at = NULL
              WHERE status = 'pending' AND source_id = ${row.source_id}
            `.pipe(
              Effect.mapError(
                mapUnknownEventError("Could not cancel pending events for disabled source."),
              ),
            );
          }
        }
        yield* notifyChanged;
        return;
      }
      if (scope.kind === "channel") {
        const affectedThreadListeners = yield* sql<{
          readonly owner_kind: string;
          readonly owner_id: string;
          readonly listener_id: string;
        }>`
          SELECT owner_kind, owner_id, listener_id FROM event_listeners
          WHERE owner_kind = 'thread'
            AND (
              (scope_kind = 'channel' AND scope_id = ${scope.roomId})
              OR source_id IN (SELECT source_id FROM event_sources WHERE scope_kind = 'channel' AND scope_id = ${scope.roomId})
            )
        `.pipe(
          Effect.mapError(
            mapUnknownEventError("Could not inspect thread listeners during channel cleanup."),
          ),
        );
        yield* releaseThreadWaitsForListeners(affectedThreadListeners);
        yield* sql`
          DELETE FROM event_listeners
          WHERE (scope_kind = 'channel' AND scope_id = ${scope.roomId})
             OR (owner_kind = 'room' AND owner_id = ${scope.roomId})
             OR (action_kind = 'room_message' AND json_extract(action_config_json, '$.roomId') = ${scope.roomId})
        `.pipe(Effect.mapError(mapUnknownEventError("Could not clean up channel listeners.")));
        yield* sql`
          UPDATE event_stream
          SET status = 'cancelled', next_retry_at = NULL
          WHERE status = 'pending'
            AND (
              (scope_kind = 'channel' AND scope_id = ${scope.roomId})
              OR source_id IN (SELECT source_id FROM event_sources WHERE scope_kind = 'channel' AND scope_id = ${scope.roomId})
            )
        `.pipe(Effect.mapError(mapUnknownEventError("Could not cancel channel pending events.")));
        yield* sql`
          DELETE FROM event_sources
          WHERE scope_kind = 'channel' AND scope_id = ${scope.roomId}
        `.pipe(Effect.mapError(mapUnknownEventError("Could not clean up channel sources.")));
        yield* notifyChanged;
      }
    }, mutationPermit.withPermits(1));

    /**
     * Strict top-down background tick:
     * 1. Due recurring Event Sources emit one immutable event each and advance `next_fire_at`.
     * 2. Due pending events in `event_stream` (including one-shot future timers) dispatch to matching listeners.
     * Events NEVER create new recurring events.
     */
    const runDueWork: EventBusService["Service"]["runDueWork"] = Effect.fn(
      "EventBusService.runDueWork",
    )(function* () {
      const executor = yield* Ref.get(executorRef);
      if (executor === null) {
        return;
      }
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);

      // Step 1: Fire due recurring timer sources atomically (advance next_fire_at + insert event_stream in one transaction).
      const dueSources = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources
        WHERE enabled = 1
          AND next_fire_at IS NOT NULL
          AND next_fire_at <= ${now}
        ORDER BY next_fire_at ASC
      `.pipe(Effect.mapError(mapUnknownEventError("Could not scan due event sources.")));

      const step1EventIds = new Set<string>();
      for (const row of dueSources) {
        const config = yield* decodeSourceConfig(row.config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (config === null) continue;
        const nextFireAt = computeNextFireAt(config, nowDt);
        const defaultEventType =
          config.kind === "timer_interval"
            ? "timer.interval"
            : config.kind === "timer_fixed_time"
              ? "timer.fixed_time"
              : "timer.tick";
        const eventType = config.eventType ?? defaultEventType;
        const scope = decodeSourceScopeColumns(row.scope_kind, row.scope_id);
        const scopeCols = encodeScopeColumns(scope);
        const payload = { sourceId: row.source_id, sourceKind: config.kind, firedAt: now };
        const payloadJson = encodePayloadJsonSafe(payload);
        const eventId = StreamEventId.make(yield* makeId("evt"));

        const createdEvent = yield* mutationPermit
          .withPermits(1)(
            sql.withTransaction(
              Effect.gen(function* () {
                const claimed = yield* sql<{
                  readonly source_id: string;
                  readonly target_bot_ids_json: string | null;
                }>`
                  UPDATE event_sources
                  SET next_fire_at = ${nextFireAt},
                      last_fired_at = ${now},
                      fire_count = fire_count + 1,
                      updated_at = ${now}
                  WHERE source_id = ${row.source_id}
                    AND enabled = 1
                    AND next_fire_at IS NOT NULL
                    AND next_fire_at <= ${now}
                  RETURNING source_id, target_bot_ids_json
                `;
                const claimedRow = claimed[0];
                if (!claimedRow) return null;
                yield* sql`
                  INSERT INTO event_stream (
                    event_id, source_id, event_type, scope_kind, scope_id,
                    urgency, target_bot_ids_json, title, payload_json, deliver_at, status, created_at, delivered_at
                  ) VALUES (
                    ${eventId}, ${row.source_id}, ${eventType},
                    ${scopeCols.scopeKind}, ${scopeCols.scopeId},
                    ${""}, ${claimedRow.target_bot_ids_json}, ${""}, ${payloadJson}, ${now}, 'pending', ${now}, NULL
                  )
                `;
                return {
                  id: eventId,
                  sourceId: EventSourceId.make(row.source_id),
                  eventType,
                  scope,
                  title: "",
                  payload,
                  deliverAt: now,
                  status: "pending",
                  createdAt: now,
                  deliveredAt: null,
                } satisfies StreamEvent;
              }),
            ),
          )
          .pipe(Effect.orElseSucceed(() => null));

        if (createdEvent !== null) {
          step1EventIds.add(createdEvent.id);
          yield* dispatchSingleEvent(createdEvent).pipe(Effect.ignore);
        }
      }

      // Step 2: Deliver due pending events in the stream (including one-shot future timers and due retries).
      const dueEvents = yield* sql<StreamEventRow>`
        SELECT * FROM event_stream
        WHERE status = 'pending'
          AND deliver_at <= ${now}
          AND (next_retry_at IS NULL OR next_retry_at <= ${now})
        ORDER BY COALESCE(next_retry_at, deliver_at) ASC
        LIMIT 100
      `.pipe(Effect.mapError(mapUnknownEventError("Could not scan due stream events.")));

      for (const row of dueEvents) {
        if (step1EventIds.has(row.event_id)) continue;
        yield* dispatchSingleEvent(decodeEventRow(row)).pipe(Effect.ignore);
      }
    });

    // Wait until the action executor is wired, then run the 15-second sweep (uses Effect TestClock in tests).
    yield* Deferred.await(executorReady).pipe(
      Effect.andThen(
        runDueWork().pipe(
          Effect.catch((error) =>
            Effect.logWarning("EventBus background sweep failed", { message: error.message }),
          ),
          Effect.repeat(Schedule.spaced(Duration.seconds(15))),
        ),
      ),
      Effect.forkScoped,
    );

    return EventBusService.of({
      snapshot,
      subscribe,
      onChange,
      upsertSource,
      setSourceEnabled,
      deleteSource,
      rotateWebhookToken,
      upsertListener,
      setListenerEnabled,
      deleteListener,
      emit,
      cancelEvent,
      cancelCallerOwnedEvent,
      listUpcomingForScope,
      listListenersForOwner,
      attachHeartbeatPreset,
      attachDreamingPreset,
      handleWebhook,
      handleMcpPushNotification,
      registerActionExecutor: Effect.fn("EventBusService.registerActionExecutor")(function* (
        executor: EventBusActionExecutor,
      ) {
        yield* Ref.set(executorRef, executor);
        yield* Deferred.succeed(executorReady, undefined).pipe(Effect.asVoid);
      }),
      runDueWork,
      hasWebhookSource,
      cleanupScope,
      ensureThreadSource,
      deleteThreadSource,
      getSource,
      countEventDeliveries,
      reconcileThreadOwnerListeners,
      reconcileChannelSources,
      awaitListeners,
    });
  }),
);
