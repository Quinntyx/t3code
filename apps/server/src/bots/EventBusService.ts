import {
  type Automation,
  type AutomationCreateInput,
  type AutomationMutationResult,
  type AutomationSetEnabledInput,
  type BotId,
  type BotRoomId,
  type EnvironmentId,
  type EventAttachBotDreamingPresetInput,
  type EventAttachBotHeartbeatPresetInput,
  type EventAttachPresetResult,
  type EventBusError,
  type EventBusSnapshot,
  type EventBusSubscribeInput,
  type EventCancelInput,
  type EventCancelResult,
  type EventCreateBotScheduleInput,
  type EventEditInput,
  type EventEditResult,
  type EventEmitInput,
  type EventEmitResult,
  type EventGroupGap,
  type EventGroupReason,
  type EventListener,
  type EventListenerAwaitMode,
  type EventListenerDeleteInput,
  type EventListenerDeleteResult,
  type EventListenerId,
  type EventListenerMutationResult,
  type EventListenerOwner,
  type EventListenerSetEnabledInput,
  type EventListenerUpsertInput,
  type EventPeerCursor,
  type EventPeerPullInput,
  type EventPeerPullResult,
  type EventScope,
  type EventSource,
  type EventSourceConfig,
  type EventSourceDeleteInput,
  timeSnoozeEventId,
  timeSnoozeListenerId,
  type EventSourceDeleteResult,
  type EventSourceForecastItem,
  type EventSourceId,
  type EventSourceMutationResult,
  type EventSourceRotateWebhookTokenInput,
  type EventSourceScope,
  type EventSourceSetEnabledInput,
  type EventSourceTriggerNowInput,
  type EventSourceTriggerNowResult,
  type EventSourceUpsertInput,
  type EventUrgency,
  type StreamEvent,
  type StreamEventId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Mac from "effect/crypto/Mac";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { ExternalMcpPushNotification } from "../mcp/ExternalMcpServers.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { WebhookOriginService } from "../webhooks/WebhookOrigin.ts";
import { BotDatabase } from "./BotDatabase.ts";
import { makeEventBusAutomations } from "./EventBusAutomations.ts";
import { makeEventBusDispatch } from "./EventBusDispatch.ts";
import { makeEventBusGuards } from "./EventBusGuards.ts";
import { makeEventBusListeners } from "./EventBusListeners.ts";
import {
  type AutomationRow,
  type EventBusActionExecution,
  type EventBusActionExecutor,
  type EventBusActionOutcome,
  type EventBusPeerFrontierCapturer,
  type EventBusRuntime,
  type EventBusWebhookOutcome,
  type EventBusWebhookRequest,
  type EventCallerAuthority,
  type EventEmitOrigin,
  type EventListenerRow,
  type EventListenerUpsertOptions,
  type EventRemoteDeliveryResult,
  type EventRemoteDeliveryStatus,
  type EventSourceAccessGuard,
  type EventSourceRow,
  type PeerPullRestriction,
  type PeerThreadPullGrant,
  type RemoteSubscribedListener,
  type StreamEventRow,
  eventBusError,
  getServerLocalTimeZone,
  mapEventError,
  redactEventBusSnapshotForReadOnly,
} from "./EventBusModel.ts";
import { makeEventBusPeer } from "./EventBusPeer.ts";
import { makeEventBusSources } from "./EventBusSources.ts";
import { makeEventBusStream } from "./EventBusStream.ts";
import { makeEventBusWebhooks } from "./EventBusWebhooks.ts";

export {
  type EventBusActionExecution,
  type EventBusActionExecutor,
  type EventBusActionOutcome,
  type EventBusWebhookOutcome,
  type EventBusWebhookRequest,
  type EventCallerAuthority,
  type EventEmitOrigin,
  type EventListenerUpsertOptions,
  type EventRemoteDeliveryResult,
  type EventRemoteDeliveryStatus,
  type EventSourceAccessGuard,
  redactEventBusSnapshotForReadOnly,
};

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
    readonly createAutomation: (
      input: AutomationCreateInput,
      options: {
        readonly authority: EventCallerAuthority;
        readonly owner?: EventListenerOwner;
        readonly createdByAgent?: boolean;
      },
    ) => Effect.Effect<AutomationMutationResult, EventBusError>;
    readonly setAutomationEnabled: (
      input: AutomationSetEnabledInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<AutomationMutationResult, EventBusError>;
    readonly listAutomationsForOwner: (
      owner: EventListenerOwner,
    ) => Effect.Effect<ReadonlyArray<Automation>, EventBusError>;
    readonly upsertSource: (
      input: EventSourceUpsertInput,
      guard: EventSourceAccessGuard,
      autoListen?: Pick<
        EventListenerUpsertInput,
        | "action"
        | "awaitMode"
        | "blocking"
        | "pauseBehavior"
        | "debounceMs"
        | "maxWaitMs"
        | "runtimeModeCeiling"
        | "interactionModeCeiling"
      >,
    ) => Effect.Effect<
      EventSourceMutationResult & { readonly listener?: EventListener },
      EventBusError
    >;
    readonly syncSystemSource: (input: {
      readonly id: EventSourceId;
      readonly name: string;
      readonly icon?: string | null;
      readonly enabled: boolean;
      readonly scope: EventSourceScope;
      readonly config: EventSourceConfig;
      readonly defaultUrgency?: EventUrgency;
      readonly nextFireAt: string | null;
      readonly forecast?: ReadonlyArray<EventSourceForecastItem>;
      readonly onlyIf?: (existing: EventSource | null) => boolean;
    }) => Effect.Effect<EventSource, EventBusError>;
    readonly setSourceEnabled: (
      input: EventSourceSetEnabledInput,
      guard: EventSourceAccessGuard,
    ) => Effect.Effect<EventSourceMutationResult, EventBusError>;
    readonly deleteSource: (
      input: EventSourceDeleteInput,
      guard: EventSourceAccessGuard,
    ) => Effect.Effect<EventSourceDeleteResult, EventBusError>;
    readonly rotateWebhookToken: (
      input: EventSourceRotateWebhookTokenInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventSourceMutationResult, EventBusError>;
    readonly triggerSourceNow: (
      input: EventSourceTriggerNowInput,
      guard: EventSourceAccessGuard,
    ) => Effect.Effect<EventSourceTriggerNowResult, EventBusError>;
    readonly upsertListener: (
      input: EventListenerUpsertInput,
      options: EventListenerUpsertOptions,
    ) => Effect.Effect<EventListenerMutationResult, EventBusError>;
    readonly setListenerEnabled: (
      input: EventListenerSetEnabledInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventListenerMutationResult, EventBusError>;
    readonly deleteListener: (
      input: EventListenerDeleteInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventListenerDeleteResult, EventBusError>;
    readonly emit: (
      input: EventEmitInput,
      origin: EventEmitOrigin,
    ) => Effect.Effect<EventEmitResult, EventBusError>;
    readonly emitBatch: (
      inputs: ReadonlyArray<EventEmitInput>,
      origin: EventEmitOrigin,
    ) => Effect.Effect<ReadonlyArray<EventEmitResult>, EventBusError>;
    readonly editEvent: (
      input: EventEditInput,
      callerOwner: EventListenerOwner | undefined,
      authority: EventCallerAuthority,
    ) => Effect.Effect<EventEditResult, EventBusError>;
    readonly cancelEvent: (
      input: EventCancelInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventCancelResult, EventBusError>;
    readonly cancelCallerOwnedEvent: (input: {
      readonly eventId: StreamEventId;
      readonly owner: EventListenerOwner;
      readonly authority: EventCallerAuthority;
    }) => Effect.Effect<EventCancelResult, EventBusError>;
    readonly getStreamFrontier: () => Effect.Effect<
      { readonly logId: string; readonly latestSeq: number },
      EventBusError
    >;
    readonly getScopedStreamFrontier: (
      scope: EventScope,
      options?: { readonly systemLifecycleOnly?: boolean },
    ) => Effect.Effect<{ readonly logId: string; readonly latestSeq: number }, EventBusError>;
    readonly listUpcomingForScope: (
      scope: EventScope,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<StreamEvent>, EventBusError>;
    readonly listUpcomingCreatedByThread: (
      threadId: ThreadId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<StreamEvent>, EventBusError>;
    readonly listSourcesForScope: (
      scope: EventSourceScope,
    ) => Effect.Effect<ReadonlyArray<EventSource>, EventBusError>;
    readonly listListenersForOwner: (
      owner: EventListenerOwner,
    ) => Effect.Effect<ReadonlyArray<EventListener>, EventBusError>;
    readonly listActiveListenersBySource: (
      sourceId: EventSourceId,
    ) => Effect.Effect<ReadonlyArray<EventListener>, EventBusError>;
    readonly attachHeartbeatPreset: (
      input: EventAttachBotHeartbeatPresetInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventAttachPresetResult, EventBusError>;
    readonly attachDreamingPreset: (
      input: EventAttachBotDreamingPresetInput,
      options: { readonly authority: EventCallerAuthority },
    ) => Effect.Effect<EventAttachPresetResult, EventBusError>;
    readonly createBotSchedule: (
      input: EventCreateBotScheduleInput,
      options: { readonly authority: EventCallerAuthority },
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
    readonly hasActiveThreadSchedule: (
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<boolean, EventBusError>;
    readonly cleanupScope: (scope: EventSourceScope) => Effect.Effect<void, EventBusError>;
    readonly onThreadLifecycle: (
      threadId: ThreadId,
      lifecycle: "deleted" | "archived" | "unarchived",
    ) => Effect.Effect<void, EventBusError>;
    readonly onThreadUnsnoozed: (threadId: ThreadId) => Effect.Effect<void, EventBusError>;
    readonly onThreadStopped: (threadId: ThreadId) => Effect.Effect<void, EventBusError>;
    readonly onThreadSettled: (threadId: ThreadId) => Effect.Effect<void, EventBusError>;
    readonly onThreadManualMessage: (threadId: ThreadId) => Effect.Effect<void, EventBusError>;
    readonly getSource: (
      sourceId: EventSourceId,
    ) => Effect.Effect<EventSource | null, EventBusError>;
    readonly getSourceRuntimeState: (
      sourceId: EventSourceId,
    ) => Effect.Effect<string | null, EventBusError>;
    readonly setSourceRuntimeState: (
      sourceId: EventSourceId,
      runtimeStateJson: string | null,
    ) => Effect.Effect<void, EventBusError>;
    readonly getListener: (
      listenerId: EventListenerId,
    ) => Effect.Effect<EventListener | null, EventBusError>;
    readonly hasListener: (listenerId: EventListenerId) => Effect.Effect<boolean, EventBusError>;
    readonly hasPendingEventsForSource: (
      sourceId: EventSourceId,
    ) => Effect.Effect<boolean, EventBusError>;
    readonly getOrchestrationCursor: () => Effect.Effect<number | null, EventBusError>;
    readonly setOrchestrationCursor: (
      lastPublishedSeq: number,
    ) => Effect.Effect<void, EventBusError>;
    readonly listSourcesByKind: (
      kind: EventSourceConfig["kind"],
      options?: { readonly enabledOnly?: boolean },
    ) => Effect.Effect<ReadonlyArray<EventSource>, EventBusError>;
    readonly pullEventsForPeer: (
      input: EventPeerPullInput,
      localEnvironmentId: EnvironmentId | null,
      restriction?: PeerPullRestriction,
    ) => Effect.Effect<EventPeerPullResult, EventBusError>;
    readonly getPeerCursor: (
      sourceEnvironmentId: EnvironmentId,
      sourceId: string,
    ) => Effect.Effect<EventPeerCursor | null, EventBusError>;
    readonly upsertPeerCursor: (input: {
      readonly sourceEnvironmentId: EnvironmentId;
      readonly sourceId: string;
      readonly remoteLogId: string | null;
      readonly lastSeenSeq: number;
      readonly lastGapReason?: string | null;
      readonly expectedListenerId?: EventListenerId;
      readonly expectedListenerRevision?: number;
      readonly expectedPreviousLogId?: string | null;
      readonly expectedPreviousSeq?: number;
    }) => Effect.Effect<EventPeerCursor | null, EventBusError>;
    readonly listRemoteSubscribedListeners: (
      sourceEnvironmentId?: EnvironmentId,
      options?: { readonly includePaused?: boolean },
    ) => Effect.Effect<ReadonlyArray<RemoteSubscribedListener>, EventBusError>;
    readonly snoozeThreadUntil: (
      threadId: ThreadId,
      snoozedUntil: string,
      snoozedAt?: string | undefined,
      eventId?: StreamEventId | undefined,
    ) => Effect.Effect<void, EventBusError>;
    readonly cancelThreadSnooze: (
      threadId: ThreadId,
      reason: "user" | "timer" | "manual_message" | "pin" | "settle" | "archive" | "lifecycle",
    ) => Effect.Effect<void, EventBusError>;
    readonly pausePeerSubscriptions: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<number, EventBusError>;
    readonly resumePeerSubscriptions: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<number, EventBusError>;
    readonly registerPeerFrontierCapturer: (
      capturer: EventBusPeerFrontierCapturer,
    ) => Effect.Effect<void>;
    readonly grantPeerThreadPullAccess: (
      grantKey: string,
      threadId: ThreadId,
      minSeq?: number,
      logId?: string,
    ) => Effect.Effect<void, EventBusError>;
    readonly getPeerThreadPullGrant: (
      grantKey: string,
      threadId: ThreadId,
    ) => Effect.Effect<PeerThreadPullGrant | null, EventBusError>;
    readonly hasPeerThreadPullGrant: (
      grantKey: string,
      threadId: ThreadId,
    ) => Effect.Effect<boolean, EventBusError>;
    readonly revokePeerThreadPullGrants: (grantKey: string) => Effect.Effect<void, EventBusError>;
    readonly deliverRemoteEventGroup: (input: {
      readonly listenerId: EventListenerId;
      readonly sourceEnvironmentId?: EnvironmentId;
      readonly remoteLogId?: string | null;
      readonly expectedRevision?: number;
      readonly events: ReadonlyArray<StreamEvent>;
      readonly gap?: EventGroupGap | undefined;
      readonly reason: EventGroupReason;
    }) => Effect.Effect<EventRemoteDeliveryResult, EventBusError>;
    readonly countEventDeliveries: (eventId: StreamEventId) => Effect.Effect<number, EventBusError>;
    readonly reconcileChannelSources: (
      roomId: BotRoomId,
      memberBotIds: ReadonlyArray<BotId>,
    ) => Effect.Effect<void, EventBusError>;
    readonly awaitListeners: (input: {
      readonly threadId: ThreadId;
      readonly listenerIds: ReadonlyArray<string>;
      readonly awaited?: boolean;
      readonly awaitMode?: EventListenerAwaitMode;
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
    const webhookOriginOption = yield* Effect.serviceOption(WebhookOriginService);
    const threadManagementOption = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const serverEnvironmentOption = yield* Effect.serviceOption(ServerEnvironmentIdentity);
    const localEnvironmentId =
      serverEnvironmentOption._tag === "Some"
        ? yield* serverEnvironmentOption.value.getEnvironmentId
        : null;
    const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);
    const mutationPermit = yield* Semaphore.make(1);
    const listenerMutationPermit = yield* Semaphore.make(1);
    const eventDispatchPermit = yield* Semaphore.make(1);
    const sweepPermit = yield* Semaphore.make(1);
    const inFlightEvents = new Set<string>();
    const inFlightThreadFlushes = new Set<string>();
    const webhookClaimPermit = yield* Semaphore.make(1);
    const webhookRateWindows = new Map<string, Array<number>>();
    const changes = yield* PubSub.sliding<void>(1);
    const executorRef = yield* Ref.make<EventBusActionExecutor | null>(null);
    const peerFrontierCapturerRef = yield* Ref.make<EventBusPeerFrontierCapturer | null>(null);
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

    const allocateNextEventSeq = Effect.gen(function* () {
      const rows = yield* sql<{ readonly next_seq: number }>`
        UPDATE event_stream_meta
        SET next_seq = next_seq + 1
        WHERE singleton = 1
        RETURNING next_seq - 1 AS next_seq
      `.pipe(mapEventError("Could not allocate event stream sequence."));
      const seq = rows[0]?.next_seq;
      if (seq === undefined || !Number.isInteger(seq) || seq <= 0) {
        return yield* eventBusError("Event stream metadata singleton row is missing or invalid.");
      }
      return seq;
    });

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

    const rt: EventBusRuntime = {
      sql,
      random,
      digest,
      mac,
      managedPolicyOption,
      threadManagementOption,
      peerLinksOption,
      localEnvironmentId,
      mutationPermit,
      listenerMutationPermit,
      eventDispatchPermit,
      sweepPermit,
      webhookClaimPermit,
      inFlightEvents,
      inFlightThreadFlushes,
      webhookRateWindows,
      changes,
      executorRef,
      peerFrontierCapturerRef,
      sha256HexEffect,
      nowDateTime,
      nowIso,
      notifyChanged,
      makeId,
      allocateNextEventSeq,
      buildWebhookUrl,
    };

    const guards = makeEventBusGuards(rt);
    const { decodeSourceRow, decodeEventRow, decodeListenerRow, loadBufferedCountMap } = guards;
    const {
      dispatchSingleEvent,
      dispatchEventBatch,
      flushBufferedForListener,
      flushBufferedForThread,
      deliverRemoteEventGroup,
      runDueWork,
    } = makeEventBusDispatch(rt, guards);
    const settleAffectedThreads = Effect.fn("EventBusService.settleAffectedThreads")(
      function* (input: {
        readonly reconcileThreadIds?: ReadonlyArray<ThreadId>;
        readonly unblockedThreadIds?: ReadonlyArray<ThreadId>;
      }) {
        for (const threadId of new Set(input.reconcileThreadIds ?? [])) {
          yield* guards.reconcileThreadWaitProjection(threadId).pipe(Effect.ignore);
        }
        for (const threadId of new Set(input.unblockedThreadIds ?? [])) {
          yield* flushBufferedForThread(threadId, "resumed").pipe(Effect.ignore);
        }
      },
    );
    const { writeListener, ...listeners } = makeEventBusListeners(rt, guards, {
      settleAffectedThreads,
      flushBufferedForListener,
      flushBufferedForThread,
    });
    const stream = makeEventBusStream(rt, guards, {
      dispatchSingleEvent,
      dispatchEventBatch,
      settleAffectedThreads,
    });
    const sources = makeEventBusSources(rt, guards, {
      dispatchSingleEvent,
      writeListener,
      flushBufferedForThread,
      settleAffectedThreads,
    });
    const automations = makeEventBusAutomations(rt, guards);
    const webhooks = makeEventBusWebhooks(rt, { dispatchSingleEvent, emit: stream.emit });
    const peer = makeEventBusPeer(rt, guards, { flushBufferedForThread });

    const getListener: EventBusService["Service"]["getListener"] = Effect.fn(
      "EventBusService.getListener",
    )(function* (listenerId) {
      const rows = yield* sql<EventListenerRow>`
        SELECT * FROM event_listeners WHERE listener_id = ${listenerId} AND quarantined = 0 LIMIT 1
      `.pipe(mapEventError("Could not load event listener."));
      const row = rows[0];
      if (!row) return null;
      const bufferedMap = yield* loadBufferedCountMap();
      return yield* decodeListenerRow(row, bufferedMap.get(listenerId) ?? 0);
    });

    const hasListener: EventBusService["Service"]["hasListener"] = Effect.fn(
      "EventBusService.hasListener",
    )(function* (listenerId) {
      const rows = yield* sql<{ readonly listener_id: string }>`
        SELECT listener_id FROM event_listeners WHERE listener_id = ${listenerId} AND quarantined = 0 LIMIT 1
      `.pipe(mapEventError("Could not check event listener existence."));
      return rows.length > 0;
    });

    const hasPendingEventsForSource: EventBusService["Service"]["hasPendingEventsForSource"] =
      Effect.fn("EventBusService.hasPendingEventsForSource")(function* (sourceId) {
        const rows = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM event_stream
          WHERE COALESCE(published_source_id, source_id) = ${sourceId}
            AND status = 'pending'
            AND quarantined = 0
          LIMIT 1
        `.pipe(mapEventError("Could not check pending source events."));
        return rows.length > 0;
      });

    const getOrchestrationCursor: EventBusService["Service"]["getOrchestrationCursor"] = Effect.fn(
      "EventBusService.getOrchestrationCursor",
    )(function* () {
      const rows = yield* sql<{ readonly last_published_seq: number }>`
        SELECT last_published_seq FROM event_orchestration_cursor WHERE singleton = 1
      `.pipe(mapEventError("Could not read orchestration event cursor."));
      return rows[0]?.last_published_seq ?? null;
    });

    const setOrchestrationCursor: EventBusService["Service"]["setOrchestrationCursor"] = Effect.fn(
      "EventBusService.setOrchestrationCursor",
    )(function* (lastPublishedSeq) {
      const now = yield* nowIso;
      yield* sql`
        INSERT INTO event_orchestration_cursor (singleton, last_published_seq, updated_at)
        VALUES (1, ${lastPublishedSeq}, ${now})
        ON CONFLICT(singleton) DO UPDATE SET
          last_published_seq = MAX(event_orchestration_cursor.last_published_seq, excluded.last_published_seq),
          updated_at = excluded.updated_at
      `.pipe(mapEventError("Could not update orchestration event cursor."));
    });

    const metaRows = yield* sql<{ readonly log_id: string }>`
      SELECT log_id FROM event_stream_meta WHERE singleton = 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly log_id: string }>));
    const logId = metaRows[0]?.log_id || undefined;

    const snapshot: EventBusService["Service"]["snapshot"] = Effect.fn("EventBusService.snapshot")(
      function* (input) {
        const sourceRows =
          input?.botId !== undefined
            ? yield* sql<EventSourceRow>`
                SELECT * FROM event_sources
                WHERE quarantined = 0
                  AND (
                    scope_kind = 'global'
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
                  )
                ORDER BY created_at ASC
              `.pipe(mapEventError("Could not list bot event sources."))
            : input?.threadId !== undefined
              ? yield* sql<EventSourceRow>`
                  SELECT * FROM event_sources
                  WHERE quarantined = 0
                    AND (
                      scope_kind = 'global'
                      OR (scope_kind = 'thread' AND scope_id = ${input.threadId})
                    )
                  ORDER BY created_at ASC
                `.pipe(mapEventError("Could not list thread event sources."))
              : yield* sql<EventSourceRow>`
                  SELECT * FROM event_sources
                  WHERE quarantined = 0
                  ORDER BY created_at ASC
                `.pipe(mapEventError("Could not list event sources."));
        const sources = yield* Effect.forEach(sourceRows, decodeSourceRow);

        const listenerRows =
          input?.botId !== undefined
            ? yield* sql<EventListenerRow>`
                SELECT * FROM event_listeners
                WHERE quarantined = 0 AND owner_kind = 'bot' AND owner_id = ${input.botId}
                ORDER BY created_at ASC
              `.pipe(mapEventError("Could not list bot listeners."))
            : input?.threadId !== undefined
              ? yield* sql<EventListenerRow>`
                  SELECT * FROM event_listeners
                  WHERE quarantined = 0 AND owner_kind = 'thread' AND owner_id = ${input.threadId}
                  ORDER BY created_at ASC
                `.pipe(mapEventError("Could not list thread listeners."))
              : yield* sql<EventListenerRow>`
                  SELECT * FROM event_listeners
                  WHERE quarantined = 0
                  ORDER BY created_at ASC
                `.pipe(mapEventError("Could not list event listeners."));
        const bufferedMap = yield* loadBufferedCountMap();
        const listeners = yield* Effect.forEach(listenerRows, (row) =>
          decodeListenerRow(row, bufferedMap.get(row.listener_id) ?? 0),
        );

        const isScopedView = input?.botId !== undefined || input?.threadId !== undefined;
        let visibleUpcomingRows: Array<StreamEventRow> = [];
        if (!isScopedView) {
          visibleUpcomingRows = [
            ...(yield* sql<StreamEventRow>`
              SELECT * FROM event_stream
              WHERE status IN ('pending', 'paused')
                AND quarantined = 0
              ORDER BY deliver_at ASC
              LIMIT 100
            `.pipe(mapEventError("Could not list upcoming events."))),
          ];
        } else {
          const enabledSourceIds = new Set(
            sourceRows.filter((row) => row.enabled === 1).map((row) => row.source_id),
          );
          const pageSize = 100;
          const targetCount = 60;
          let offset = 0;
          while (visibleUpcomingRows.length < targetCount) {
            const page =
              input?.threadId !== undefined
                ? yield* sql<StreamEventRow>`
                    SELECT * FROM event_stream
                    WHERE status IN ('pending', 'paused')
                      AND quarantined = 0
                      AND ((scope_kind = 'thread' AND scope_id = ${input.threadId}) OR scope_kind = 'global')
                    ORDER BY deliver_at ASC, event_id ASC
                    LIMIT ${pageSize} OFFSET ${offset}
                  `.pipe(mapEventError("Could not list upcoming events."))
                : yield* sql<StreamEventRow>`
                    SELECT * FROM event_stream
                    WHERE status IN ('pending', 'paused')
                      AND quarantined = 0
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
                  `.pipe(mapEventError("Could not list upcoming events."));
            for (const row of page) {
              if (row.source_id !== null && !enabledSourceIds.has(row.source_id)) continue;
              visibleUpcomingRows.push(row);
              if (visibleUpcomingRows.length >= targetCount) break;
            }
            if (page.length < pageSize) break;
            offset += pageSize;
          }
        }

        const recentRows = !isScopedView
          ? yield* sql<StreamEventRow>`
              SELECT * FROM event_stream
              WHERE status IN ('delivered', 'failed')
                AND quarantined = 0
              ORDER BY COALESCE(delivered_at, deliver_at) DESC, seq DESC
              LIMIT 50
            `.pipe(mapEventError("Could not list recent events."))
          : [];

        return {
          automations: yield* (() => {
            if (input?.botId !== undefined) {
              return sql<AutomationRow>`
                SELECT * FROM event_automations
                WHERE owner_kind = 'bot' AND owner_id = ${input.botId}
                ORDER BY created_at ASC
              `.pipe(
                mapEventError("Could not list bot automations."),
                Effect.map((rows) => rows.map(guards.decodeAutomationRow)),
              );
            }
            if (input?.threadId !== undefined) {
              return sql<AutomationRow>`
                SELECT * FROM event_automations
                WHERE owner_kind = 'thread' AND owner_id = ${input.threadId}
                ORDER BY created_at ASC
              `.pipe(
                mapEventError("Could not list thread automations."),
                Effect.map((rows) => rows.map(guards.decodeAutomationRow)),
              );
            }
            return sql<AutomationRow>`
              SELECT * FROM event_automations ORDER BY created_at ASC
            `.pipe(
              mapEventError("Could not list automations."),
              Effect.map((rows) => rows.map(guards.decodeAutomationRow)),
            );
          })(),
          sources,
          listeners,
          upcomingEvents: visibleUpcomingRows.map(decodeEventRow),
          ...(!isScopedView ? { recentEvents: recentRows.map(decodeEventRow) } : {}),
          serverTimeZone: getServerLocalTimeZone(),
          ...(logId !== undefined ? { logId } : {}),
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

    if (schedulerOption._tag === "Some") {
      yield* schedulerOption.value.register("event-bus", runDueWork());
    } else {
      // Isolated test fallback when Scheduler is not provided in the test layer.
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
    }

    const snoozeThreadUntil: EventBusService["Service"]["snoozeThreadUntil"] = Effect.fn(
      "EventBusService.snoozeThreadUntil",
    )(function* (threadId, snoozedUntil, snoozedAt, explicitEventId) {
      const listenerId = timeSnoozeListenerId(threadId);
      const eventId =
        explicitEventId ?? timeSnoozeEventId(threadId, snoozedUntil, yield* makeId("snz"));
      // Cancel any previous pending time-snooze event for this thread before arming the new wake.
      const priorRows = yield* sql<{ readonly paired_event_id: string | null }>`
        SELECT paired_event_id FROM event_listeners WHERE listener_id = ${listenerId}
      `.pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<{ readonly paired_event_id: string | null }>,
        ),
      );
      const priorEventId = priorRows[0]?.paired_event_id ?? null;
      if (priorEventId !== null && priorEventId !== eventId) {
        yield* sql`
          UPDATE event_stream
          SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
          WHERE event_id = ${priorEventId}
            AND seq = 0
            AND quarantined = 0
            AND status IN ('pending', 'paused')
        `.pipe(Effect.ignore);
      }
      // Register the listener FIRST so a near-due snooze timer can never fire before its listener exists.
      yield* listeners.upsertListener(
        {
          id: listenerId,
          name: "Snooze",
          enabled: true,
          once: true,
          awaitMode: "snoozed",
          blocking: false,
          owner: { kind: "thread", threadId },
          scope: { kind: "thread", threadId },
          eventTypePattern: "thread.snooze_expired",
          filters: [{ fieldPath: "eventId", equals: eventId }],
          action: { kind: "thread_unsnooze", threadId },
        },
        {
          authority: { kind: "system" },
          systemKind: "time_snooze",
          pairedEventId: eventId,
          nextFireAt: snoozedUntil,
        },
      );
      const emitted = yield* stream
        .emit(
          {
            eventType: "thread.snooze_expired",
            scope: { kind: "thread", threadId },
            urgency: 2,
            title: "Snooze timer expired",
            deliverAt: snoozedUntil,
            payload: {
              threadId,
              snoozedUntil,
              ...(snoozedAt !== undefined ? { snoozedAt } : {}),
            },
          },
          { authority: { kind: "system" }, eventId },
        )
        .pipe(Effect.result);
      if (emitted._tag === "Failure") {
        yield* listeners
          .deleteListener({ listenerId }, { authority: { kind: "system" } })
          .pipe(Effect.ignore);
        return yield* emitted.failure;
      }
      // A restored snooze can be armed after its thread was archived.
      if (threadManagementOption._tag === "Some") {
        const shell = yield* threadManagementOption.value
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell?.archivedAt != null) yield* sources.onThreadLifecycle(threadId, "archived");
      }
    });

    const cancelThreadSnooze: EventBusService["Service"]["cancelThreadSnooze"] = Effect.fn(
      "EventBusService.cancelThreadSnooze",
    )(function* (threadId, reason) {
      if (reason === "timer") {
        yield* listeners
          .deleteListener(
            { listenerId: timeSnoozeListenerId(threadId) },
            { authority: { kind: "system" } },
          )
          .pipe(Effect.ignore);
        return;
      }
      if (reason === "archive") {
        // Thread archiving pauses listeners cleanly via the thread lifecycle handler.
        return;
      }
      if (reason === "manual_message" || reason === "pin") {
        yield* listeners.onThreadManualMessage(threadId);
        return;
      }
      if (reason === "settle") {
        yield* listeners.onThreadSettled(threadId);
        return;
      }
      yield* listeners.onThreadUnsnoozed(threadId);
    });

    return EventBusService.of({
      ...listeners,
      ...stream,
      ...sources,
      ...automations,
      ...webhooks,
      ...peer,
      snapshot,
      subscribe,
      onChange,
      registerActionExecutor: Effect.fn("EventBusService.registerActionExecutor")(function* (
        executor: EventBusActionExecutor,
      ) {
        yield* Ref.set(executorRef, executor);
        yield* Deferred.succeed(executorReady, undefined).pipe(Effect.asVoid);
      }),
      registerPeerFrontierCapturer: Effect.fn("EventBusService.registerPeerFrontierCapturer")(
        function* (capturer: EventBusPeerFrontierCapturer) {
          yield* Ref.set(peerFrontierCapturerRef, capturer);
        },
      ),
      runDueWork,
      getListener,
      hasListener,
      hasPendingEventsForSource,
      getOrchestrationCursor,
      setOrchestrationCursor,
      snoozeThreadUntil,
      cancelThreadSnooze,
      deliverRemoteEventGroup,
    });
  }),
);
