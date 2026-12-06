import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  BOT_MAX_MENTION_HOPS,
  type Bot,
  BotAccentColor,
  type BotAssignThreadInput,
  type BotAssignThreadResult,
  type BotBubbledActionKind,
  type BotCategory,
  type BotCategoryDeleteInput,
  type BotCategoryDeleteResult,
  BotCategoryId,
  type BotCategoryMutationResult,
  type BotCategoryUpsertInput,
  type BotChatMessage,
  type BotDeleteInput,
  type BotDeleteResult,
  BotError,
  BotEventId,
  BotEventOrigin,
  type BotExtendThreadLifetimeInput,
  type BotExtendThreadLifetimeResult,
  BotHandle,
  BotId,
  type BotInboxEvent,
  type BotListInboxInput,
  type BotListInboxResult,
  type BotListResult,
  type BotMarkReadInput,
  type BotMarkReadResult,
  type BotMemory,
  BotMessageActionRef,
  BotMessageId,
  BotMessageKind,
  BotMessageRole,
  BotMessageVisibility,
  type BotMessagesResult,
  type BotMessagesSubscribeInput,
  type BotMutationResult,
  BotNotificationUrgency,
  type BotPresenceStatus,
  type BotPushEventInput,
  type BotPushEventResult,
  type BotReflectNowInput,
  type BotReflectNowResult,
  type BotResetContextInput,
  type BotResetContextResult,
  type BotRoom,
  type BotRoomDeleteInput,
  type BotRoomDeleteResult,
  BotRoomId,
  type BotRoomMutationResult,
  BotRoomSlug,
  type BotRoomUpsertInput,
  type BotSendMessageInput,
  type BotSendMessageResult,
  type BotThreadLifetime,
  type BotUpdateMemoryInput,
  type BotUpsertInput,
  CommandId,
  EventListenerId,
  managedRuntimeModeDenial,
  MessageId,
  ModelSelection,
  type OrchestrationV2DomainEvent,
  ProjectId,
  RunId,
  RuntimeMode,
  RuntimeRequestId,
  StreamEventId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EmailRequests from "../email/EmailRequests.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import {
  BotDatabase,
  DEFAULT_CHANNELS_CATEGORY_ID,
  DEFAULT_DM_CATEGORY_ID,
} from "./BotDatabase.ts";
import {
  BOT_PROMPT_MAX_PENDING_EVENTS,
  buildBotTurnPrompt,
  buildFallbackEpisodeCard,
  buildStage1ExtractionPrompt,
  buildStage2ReflectionPrompt,
  buildWorkerThreadBotContext,
  capMemorySection,
  formatElapsedDuration,
  mergeEpisodesIntoMemoryDeterministically,
  parseBotMentions,
  slugifyBotHandle,
  slugifyRoomSlug,
  type BotChannelDigest,
  type BotOwnedThreadDigest,
  type BotRoomRecentMessage,
  type Stage1EpisodeCard,
  type Stage1FrictionSignal,
  type Stage1ThreadMessage,
} from "./BotPrompts.ts";
import { EventBusService } from "./EventBusService.ts";

interface BotRow {
  readonly bot_id: string;
  readonly handle: string;
  readonly name: string;
  readonly description: string;
  readonly avatar_emoji: string | null;
  readonly avatar_image: string | null;
  readonly accent_color: string;
  readonly category_id: string | null;
  readonly model_selection_json: string;
  readonly fallback_model_selections_json: string;
  readonly folding_model_selection_json: string | null;
  readonly persona_prompt: string;
  readonly runtime_mode: string;
  readonly default_thread_lifetime_minutes: number | null;
  readonly context_release_grace_minutes: number;
  readonly dm_thread_id: string | null;
  readonly dm_context_release_after: string | null;
  readonly dm_last_released_at: string | null;
  readonly memory_core: string;
  readonly memory_itches: string;
  readonly memory_journal: string;
  readonly memory_thread_index: string;
  readonly memory_updated_at: string | null;
  readonly last_user_message_at: string | null;
  readonly last_activity_at: string | null;
  readonly last_read_at: string | null;
  readonly last_reflection_at: string | null;
  readonly archived: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface CategoryRow {
  readonly category_id: string;
  readonly name: string;
  readonly position: number;
  readonly collapsed: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomRow {
  readonly room_id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly category_id: string | null;
  readonly project_id: string | null;
  readonly lead_bot_id: string | null;
  readonly mention_hop_count: number;
  readonly last_message_at: string | null;
  readonly last_read_at: string | null;
  readonly archived: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomSessionRow {
  readonly bot_id: string;
  readonly room_id: string;
  readonly provider_thread_id: string;
  readonly context_release_after: string | null;
  readonly last_released_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BotMessageRow {
  readonly message_id: string;
  readonly bot_id: string | null;
  readonly room_id: string | null;
  readonly role: string;
  readonly visibility: string;
  readonly kind: string;
  readonly text: string;
  readonly run_id: string | null;
  readonly thread_id: string | null;
  readonly action_ref_json: string | null;
  readonly created_at: string;
}

interface BotInboxRow {
  readonly event_id: string;
  readonly bot_id: string;
  readonly room_id: string | null;
  readonly source: string;
  readonly urgency: string;
  readonly thread_id: string | null;
  readonly project_id: string | null;
  readonly title: string;
  readonly body: string;
  readonly event_stream_id: string | null;
  readonly model_override_json: string | null;
  readonly dedupe_key: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly digested_at: string | null;
}

interface BotAssignmentRow {
  readonly thread_id: string;
  readonly bot_id: string;
  readonly origin_room_id: string | null;
  readonly assigned_at: string;
  readonly lifetime_minutes: number | null;
  readonly expires_at: string | null;
  readonly expired_at: string | null;
  readonly lifetime_event_id: string | null;
  readonly settled_at: string | null;
  readonly last_folded_run_ordinal: number;
  readonly last_folded_at: string | null;
  readonly episode_summary: string;
}

interface ActiveBotRunMeta {
  readonly botId: BotId;
  readonly botThreadId: ThreadId;
  readonly roomId: BotRoomId | null;
  readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
  readonly deliveredEventIds: ReadonlyArray<BotEventId>;
  readonly sentBotMessageCount: number;
  readonly durableSideEffectCount: number;
}

export interface BotSessionIdentity {
  readonly bot: Bot;
  readonly roomId: BotRoomId | null;
  readonly room: BotRoom | null;
}

const decodeModelSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const encodeModelSelectionJson = Schema.encodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const decodeModelSelectionArrayJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ModelSelection)),
);
const encodeModelSelectionArrayJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ModelSelection)),
);
const decodeActionRefJson = Schema.decodeUnknownOption(Schema.fromJsonString(BotMessageActionRef));
const encodeActionRefJson = Schema.encodeUnknownEffect(Schema.fromJsonString(BotMessageActionRef));
const decodeAccentColor = Schema.decodeUnknownOption(BotAccentColor);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeEventOrigin = Schema.decodeUnknownOption(BotEventOrigin);
const decodeUrgency = Schema.decodeUnknownOption(BotNotificationUrgency);
const decodeMessageRole = Schema.decodeUnknownOption(BotMessageRole);
const decodeMessageVisibility = Schema.decodeUnknownOption(BotMessageVisibility);
const decodeMessageKind = Schema.decodeUnknownOption(BotMessageKind);

const Stage1JsonSchema = Schema.Struct({
  userAndDynamic: Schema.String,
  frictionAndAnnoyances: Schema.String,
  unfinishedBusiness: Schema.String,
  episodeSummary: Schema.String,
});

const Stage2JsonSchema = Schema.Struct({
  coreMemory: Schema.String,
  openItches: Schema.String,
  recentJournal: Schema.String,
  threadIndex: Schema.String,
});

const MAX_THREADS_PER_REFLECTION = 12;

const botError = (
  message: string,
  options?: { readonly botId?: BotId; readonly cause?: unknown },
) =>
  new BotError({
    message,
    ...(options?.botId === undefined ? {} : { botId: options.botId }),
    ...(options?.cause === undefined ? {} : { cause: options.cause }),
  });

const isBotError = Schema.is(BotError);

const mapUnknownBotError =
  (fallback: string, botId?: BotId) =>
  (cause: unknown): BotError =>
    isBotError(cause)
      ? cause
      : botError(fallback, { ...(botId === undefined ? {} : { botId }), cause });

const encodeUnknownJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const safeJsonPreview = (value: unknown, maxChars: number): string => {
  const encoded = encodeUnknownJson(value);
  return (encoded._tag === "Some" ? encoded.value : "{}").slice(0, maxChars);
};

function toIsoDateString(iso: string): string {
  return iso.slice(0, 10);
}

function formatThreadTimingSummary(assignment: BotAssignmentRow): string | undefined {
  if (assignment.lifetime_minutes === null) return undefined;
  const assignedMs = Date.parse(assignment.assigned_at);
  if (!Number.isFinite(assignedMs)) return undefined;
  if (assignment.settled_at !== null) {
    const settledMs = Date.parse(assignment.settled_at);
    if (Number.isFinite(settledMs)) {
      const elapsed = formatElapsedDuration(Math.max(0, settledMs - assignedMs));
      const budgetMs = assignment.lifetime_minutes * 60_000;
      const remaining = budgetMs - Math.max(0, settledMs - assignedMs);
      return remaining > 0
        ? `settled in ${elapsed} (${formatElapsedDuration(remaining)} left of ${assignment.lifetime_minutes}m budget)`
        : `settled in ${elapsed} (budget ${assignment.lifetime_minutes}m)`;
    }
  }
  if (assignment.expired_at !== null) {
    return `hit ${assignment.lifetime_minutes}m lifetime limit while unsettled`;
  }
  return `${assignment.lifetime_minutes}m budget`;
}

export class BotService extends Context.Service<
  BotService,
  {
    readonly list: (options?: {
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<BotListResult, BotError>;
    readonly subscribeList: (options?: {
      readonly includeArchived?: boolean | undefined;
    }) => Stream.Stream<BotListResult, BotError>;
    readonly get: (botId: BotId) => Effect.Effect<Bot | null, BotError>;
    readonly getRoom: (roomId: BotRoomId) => Effect.Effect<BotRoom | null, BotError>;
    readonly getSessionByProviderThreadId: (
      threadId: ThreadId,
    ) => Effect.Effect<BotSessionIdentity | null, BotError>;
    readonly getBotForThread: (threadId: ThreadId) => Effect.Effect<Bot | null, BotError>;
    readonly getAssignmentForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<BotThreadLifetime | null, BotError>;
    readonly upsert: (input: BotUpsertInput) => Effect.Effect<BotMutationResult, BotError>;
    readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
    readonly upsertCategory: (
      input: BotCategoryUpsertInput,
    ) => Effect.Effect<BotCategoryMutationResult, BotError>;
    readonly deleteCategory: (
      input: BotCategoryDeleteInput,
    ) => Effect.Effect<BotCategoryDeleteResult, BotError>;
    readonly upsertRoom: (
      input: BotRoomUpsertInput,
    ) => Effect.Effect<BotRoomMutationResult, BotError>;
    readonly deleteRoom: (
      input: BotRoomDeleteInput,
    ) => Effect.Effect<BotRoomDeleteResult, BotError>;
    readonly updateMemory: (
      input: BotUpdateMemoryInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
    readonly assignThread: (
      input: BotAssignThreadInput,
    ) => Effect.Effect<BotAssignThreadResult, BotError>;
    readonly extendThreadLifetime: (
      input: BotExtendThreadLifetimeInput,
    ) => Effect.Effect<BotExtendThreadLifetimeResult, BotError>;
    readonly listOwnedThreads: (
      botId: BotId,
      options?: {
        readonly status?: "all" | "active" | "settled";
        readonly query?: string;
        readonly limit?: number;
      },
    ) => Effect.Effect<ReadonlyArray<BotOwnedThreadDigest>, BotError>;
    readonly listMessages: (
      input: BotMessagesSubscribeInput,
    ) => Effect.Effect<BotMessagesResult, BotError>;
    readonly subscribeMessages: (
      input: BotMessagesSubscribeInput,
    ) => Stream.Stream<BotMessagesResult, BotError>;
    readonly sendMessage: (
      input: BotSendMessageInput,
    ) => Effect.Effect<BotSendMessageResult, BotError>;
    readonly markRead: (input: BotMarkReadInput) => Effect.Effect<BotMarkReadResult, BotError>;
    readonly resetContext: (
      input: BotResetContextInput,
    ) => Effect.Effect<BotResetContextResult, BotError>;
    readonly recordBotMessage: (input: {
      readonly botId: BotId;
      readonly roomId?: BotRoomId | null;
      readonly botThreadId?: ThreadId | null;
      readonly text: string;
      readonly runId?: RunId | null;
      readonly threadId?: ThreadId | null;
      readonly actionRef?: BotMessageActionRef | null;
    }) => Effect.Effect<BotChatMessage, BotError>;
    readonly recordThreadDispatch: (input: {
      readonly botId: BotId;
      readonly roomId?: BotRoomId | null;
      readonly botThreadId?: ThreadId | null;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly releaseContext: boolean;
      readonly lifetimeMinutes?: number | null;
      readonly runId?: RunId | null;
    }) => Effect.Effect<BotChatMessage, BotError>;
    readonly declineOwnedThreadRequest: (input: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly kind: Exclude<BotBubbledActionKind, "question">;
      readonly itemId: string;
      readonly reason?: string;
    }) => Effect.Effect<{ readonly declined: true }, BotError>;
    readonly listInbox: (input: BotListInboxInput) => Effect.Effect<BotListInboxResult, BotError>;
    readonly pushEvent: (input: BotPushEventInput) => Effect.Effect<BotPushEventResult, BotError>;
    readonly notifyBotFromThread: (input: {
      readonly threadId: ThreadId;
      readonly urgency: BotNotificationUrgency;
      readonly title?: string;
      readonly message: string;
    }) => Effect.Effect<{ readonly delivered: boolean; readonly botId: BotId | null }, BotError>;
    readonly reflectNow: (
      input: BotReflectNowInput,
    ) => Effect.Effect<BotReflectNowResult, BotError>;
    readonly buildWorkerContextForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<string | null, BotError>;
  }
>()("t3/bots/BotService") {}

export const layer = Layer.effect(
  BotService,
  Effect.gen(function* () {
    const sql = yield* BotDatabase;
    const eventBus = yield* EventBusService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const threadLaunchOption = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
    const managedPolicyOption = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const projectService = yield* ProjectService.ProjectService;
    const random = yield* SecureRandom.SecureRandom;
    const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
    const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
    const secretRequests = yield* Effect.serviceOption(SecretRequests.SecretRequests);
    const emailRequests = yield* Effect.serviceOption(EmailRequests.EmailRequests);
    const serviceScope = yield* Effect.scope;

    const mutationPermit = yield* Semaphore.make(1);
    const dispatchTurnPermit = yield* Semaphore.make(1);
    const listChanges = yield* PubSub.sliding<void>(1);
    const messageChanges = yield* PubSub.sliding<{
      readonly botId: BotId | null;
      readonly roomId: BotRoomId | null;
    }>(32);
    const activeRuns = yield* Ref.make<ReadonlyMap<RunId, ActiveBotRunMeta>>(new Map());
    const pendingSessionDispatches = yield* Ref.make<ReadonlyMap<ThreadId, ActiveBotRunMeta>>(
      new Map(),
    );
    const activeReflections = yield* Ref.make<ReadonlySet<string>>(new Set());

    const nowDateTime = DateTime.now;
    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const makeId = (prefix: string) =>
      random.uuidV4().pipe(Effect.map((uuid) => `${prefix}:${uuid}`));

    const notifyListChanged = PubSub.publish(listChanges, undefined).pipe(Effect.asVoid);
    const notifyMessagesChanged = (target: {
      readonly botId: BotId | null;
      readonly roomId: BotRoomId | null;
    }) => PubSub.publish(messageChanges, target).pipe(Effect.asVoid);

    const getBotRow = Effect.fn("BotService.getBotRow")(function* (botId: BotId) {
      const rows = yield* sql<BotRow>`
        SELECT * FROM bots WHERE bot_id = ${botId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot.", botId)));
      return rows[0] ?? null;
    });

    const getRoomRow = Effect.fn("BotService.getRoomRow")(function* (roomId: BotRoomId) {
      const rows = yield* sql<RoomRow>`
        SELECT * FROM bot_rooms WHERE room_id = ${roomId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot room.")));
      return rows[0] ?? null;
    });

    const getAssignmentRow = Effect.fn("BotService.getAssignmentRow")(function* (
      threadId: ThreadId,
    ) {
      const rows = yield* sql<BotAssignmentRow>`
        SELECT * FROM bot_thread_assignments WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not read thread assignment.")));
      return rows[0] ?? null;
    });

    const decodeAssignment = (row: BotAssignmentRow): BotThreadLifetime => ({
      threadId: ThreadId.make(row.thread_id),
      botId: BotId.make(row.bot_id),
      originRoomId: row.origin_room_id ? BotRoomId.make(row.origin_room_id) : null,
      lifetimeMinutes: row.lifetime_minutes,
      assignedAt: row.assigned_at,
      expiresAt: row.expires_at,
      expiredAt: row.expired_at,
      settledAt: row.settled_at,
      lifetimeEventId: row.lifetime_event_id ? StreamEventId.make(row.lifetime_event_id) : null,
      episodeSummary: row.episode_summary.trim() || null,
    });

    const decodeMessageRow = (row: BotMessageRow): BotChatMessage => {
      const role = decodeMessageRole(row.role);
      const visibility = decodeMessageVisibility(row.visibility);
      const kind = decodeMessageKind(row.kind);
      const actionRef =
        row.action_ref_json !== null ? decodeActionRefJson(row.action_ref_json) : null;
      return {
        id: BotMessageId.make(row.message_id),
        botId: row.bot_id ? BotId.make(row.bot_id) : null,
        roomId: row.room_id ? BotRoomId.make(row.room_id) : null,
        role: role._tag === "Some" ? role.value : "bot",
        visibility: visibility._tag === "Some" ? visibility.value : "visible",
        kind: kind._tag === "Some" ? kind.value : "bot_message",
        text: row.text,
        runId: row.run_id ? RunId.make(row.run_id) : null,
        threadId: row.thread_id ? ThreadId.make(row.thread_id) : null,
        actionRef: actionRef && actionRef._tag === "Some" ? actionRef.value : null,
        createdAt: row.created_at,
      };
    };

    const decodeInboxRow = (row: BotInboxRow): BotInboxEvent => {
      const origin = decodeEventOrigin(row.source);
      const urgency = decodeUrgency(row.urgency);
      return {
        id: BotEventId.make(row.event_id),
        botId: BotId.make(row.bot_id),
        roomId: row.room_id ? BotRoomId.make(row.room_id) : null,
        source: origin._tag === "Some" ? origin.value : "manual",
        urgency: urgency._tag === "Some" ? urgency.value : "silent",
        threadId: row.thread_id ? ThreadId.make(row.thread_id) : null,
        projectId: row.project_id ? ProjectId.make(row.project_id) : null,
        title: row.title,
        body: row.body,
        eventStreamId: row.event_stream_id ? StreamEventId.make(row.event_stream_id) : null,
        createdAt: row.created_at,
        deliveredAt: row.delivered_at,
        digestedAt: row.digested_at,
      };
    };

    const decodeCategoryRow = (row: CategoryRow): BotCategory => ({
      id: BotCategoryId.make(row.category_id),
      name: row.name,
      position: row.position,
      collapsed: row.collapsed === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });

    const loadBotMetrics = Effect.fn("BotService.loadBotMetrics")(function* () {
      const [
        silentRows,
        threadRows,
        unreadDmRows,
        listenerRows,
        attentionRows,
        activeRunMap,
        pendingRunMap,
      ] = yield* Effect.all([
        sql<{ readonly bot_id: string; readonly count: number }>`
          SELECT bot_id, COUNT(*) AS count
          FROM bot_inbox_events
          WHERE digested_at IS NULL
          GROUP BY bot_id
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly bot_id: string; readonly count: number }>,
          ),
        ),
        sql<{ readonly bot_id: string; readonly count: number }>`
          SELECT bot_id, COUNT(*) AS count
          FROM bot_thread_assignments
          WHERE settled_at IS NULL
          GROUP BY bot_id
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly bot_id: string; readonly count: number }>,
          ),
        ),
        sql<{ readonly bot_id: string; readonly count: number }>`
          SELECT m.bot_id, COUNT(*) AS count
          FROM bot_messages m
          JOIN bots b ON b.bot_id = m.bot_id
          WHERE m.room_id IS NULL
            AND m.visibility = 'visible'
            AND m.role != 'user'
            AND (b.last_read_at IS NULL OR m.created_at > b.last_read_at)
          GROUP BY m.bot_id
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly bot_id: string; readonly count: number }>,
          ),
        ),
        sql<{
          readonly owner_id: string;
          readonly action_kind: string;
          readonly source_kind: string | null;
          readonly source_enabled: number | null;
        }>`
          SELECT l.owner_id, l.action_kind, s.kind AS source_kind, s.enabled AS source_enabled
          FROM event_listeners l
          LEFT JOIN event_sources s ON s.source_id = l.source_id
          WHERE l.enabled = 1 AND l.owner_kind = 'bot'
        `.pipe(
          Effect.orElseSucceed(
            () =>
              [] as ReadonlyArray<{
                readonly owner_id: string;
                readonly action_kind: string;
                readonly source_kind: string | null;
                readonly source_enabled: number | null;
              }>,
          ),
        ),
        sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bot_thread_assignments
          WHERE settled_at IS NULL AND expired_at IS NOT NULL
          UNION
          SELECT bot_id FROM bot_inbox_events
          WHERE digested_at IS NULL AND urgency = 'interrupt'
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly bot_id: string }>)),
        Ref.get(activeRuns),
        Ref.get(pendingSessionDispatches),
      ]);

      const pendingSilent = new Map(silentRows.map((r) => [r.bot_id, Number(r.count)]));
      const activeThreads = new Map(threadRows.map((r) => [r.bot_id, Number(r.count)]));
      const unreadDms = new Map(unreadDmRows.map((r) => [r.bot_id, Number(r.count)]));
      const attentionBots = new Set(attentionRows.map((r) => r.bot_id));
      const activeHeartbeatBots = new Set<string>();
      const activeDreamBots = new Set<string>();
      for (const l of listenerRows) {
        if (l.source_enabled === 0) continue;
        if (l.action_kind === "bot_dream") activeDreamBots.add(l.owner_id);
        if (
          l.action_kind === "bot_inbox" &&
          l.source_enabled === 1 &&
          (l.source_kind === "timer_interval" || l.source_kind === "timer_fixed_time")
        ) {
          activeHeartbeatBots.add(l.owner_id);
        }
      }
      const workingBots = new Set<string>();
      const activeThinkingMap = new Map<
        string,
        { readonly botId: BotId; readonly roomId: BotRoomId | null }
      >();
      const recordRunMeta = (meta: ActiveBotRunMeta) => {
        workingBots.add(meta.botId);
        if (meta.trigger !== "heartbeat") {
          const key = `${meta.botId}\0${meta.roomId ?? ""}`;
          if (!activeThinkingMap.has(key)) {
            activeThinkingMap.set(key, { botId: meta.botId, roomId: meta.roomId });
          }
        }
      };
      for (const meta of pendingRunMap.values()) {
        recordRunMeta(meta);
      }
      for (const meta of activeRunMap.values()) {
        recordRunMeta(meta);
      }

      return {
        pendingSilent,
        activeThreads,
        unreadDms,
        attentionBots,
        activeHeartbeatBots,
        activeDreamBots,
        workingBots,
        activeThinking: Array.from(activeThinkingMap.values()),
      };
    });

    const decodeBotRow = Effect.fn("BotService.decodeBotRow")(function* (
      row: BotRow,
      metrics: Effect.Success<ReturnType<typeof loadBotMetrics>>,
    ) {
      const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json).pipe(
        Effect.mapError(
          mapUnknownBotError("Could not decode bot model selection.", BotId.make(row.bot_id)),
        ),
      );
      const fallbackModelSelections = yield* decodeModelSelectionArrayJson(
        row.fallback_model_selections_json,
      ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ModelSelection>));
      const foldingModelSelection =
        row.folding_model_selection_json !== null
          ? yield* decodeModelSelectionJson(row.folding_model_selection_json).pipe(
              Effect.orElseSucceed(() => null),
            )
          : null;
      const accent = decodeAccentColor(row.accent_color);
      const runtimeMode = decodeRuntimeMode(row.runtime_mode);
      const hasActiveHeartbeat = metrics.activeHeartbeatBots.has(row.bot_id);
      const hasActiveDreaming = metrics.activeDreamBots.has(row.bot_id);
      const isWorking = metrics.workingBots.has(row.bot_id);
      const needsAttention = metrics.attentionBots.has(row.bot_id);
      const presence: BotPresenceStatus = isWorking
        ? "working"
        : needsAttention
          ? "needs_attention"
          : hasActiveHeartbeat
            ? "idle"
            : "reactive";

      return {
        id: BotId.make(row.bot_id),
        handle: BotHandle.make(row.handle),
        name: row.name,
        description: row.description,
        avatarEmoji: row.avatar_emoji,
        avatarImage: row.avatar_image ?? null,
        accentColor: accent._tag === "Some" ? accent.value : "sky",
        categoryId: row.category_id ? BotCategoryId.make(row.category_id) : null,
        modelSelection,
        fallbackModelSelections,
        foldingModelSelection,
        personaPrompt: row.persona_prompt,
        runtimeMode: runtimeMode._tag === "Some" ? runtimeMode.value : "full-access",
        defaultThreadLifetimeMinutes: row.default_thread_lifetime_minutes,
        contextReleaseGraceMinutes: row.context_release_grace_minutes,
        dmThreadId: row.dm_thread_id ? ThreadId.make(row.dm_thread_id) : null,
        dmContextReleaseAfter: row.dm_context_release_after,
        memory: {
          coreMemory: row.memory_core,
          openItches: row.memory_itches,
          recentJournal: row.memory_journal,
          threadIndex: row.memory_thread_index,
          updatedAt: row.memory_updated_at,
        },
        presence,
        hasActiveHeartbeat,
        hasActiveDreaming,
        lastUserMessageAt: row.last_user_message_at,
        lastActivityAt: row.last_activity_at,
        lastReadAt: row.last_read_at,
        lastReflectionAt: row.last_reflection_at,
        unreadCount: metrics.unreadDms.get(row.bot_id) ?? 0,
        pendingSilentCount: metrics.pendingSilent.get(row.bot_id) ?? 0,
        activeThreadCount: metrics.activeThreads.get(row.bot_id) ?? 0,
        archived: row.archived === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      } satisfies Bot;
    });

    const loadRooms = Effect.fn("BotService.loadRooms")(function* (includeArchived: boolean) {
      const [roomRows, memberRows, unreadRows, sessionRows] = yield* Effect.all([
        includeArchived
          ? sql<RoomRow>`SELECT * FROM bot_rooms ORDER BY created_at ASC`
          : sql<RoomRow>`SELECT * FROM bot_rooms WHERE archived = 0 ORDER BY created_at ASC`,
        sql<{ readonly room_id: string; readonly bot_id: string }>`
          SELECT room_id, bot_id FROM bot_room_members ORDER BY joined_at ASC
        `,
        sql<{ readonly room_id: string; readonly count: number }>`
          SELECT m.room_id, COUNT(*) AS count
          FROM bot_messages m
          JOIN bot_rooms r ON r.room_id = m.room_id
          WHERE m.room_id IS NOT NULL
            AND m.visibility = 'visible'
            AND m.role != 'user'
            AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
          GROUP BY m.room_id
        `,
        sql<{
          readonly room_id: string;
          readonly bot_id: string;
          readonly provider_thread_id: string;
        }>`
          SELECT room_id, bot_id, provider_thread_id FROM bot_room_sessions
        `,
      ]).pipe(Effect.mapError(mapUnknownBotError("Could not load bot rooms.")));

      const membersByRoom = new Map<string, Array<BotId>>();
      for (const m of memberRows) {
        const list = membersByRoom.get(m.room_id) ?? [];
        list.push(BotId.make(m.bot_id));
        membersByRoom.set(m.room_id, list);
      }
      const sessionsByRoom = new Map<string, Record<string, ThreadId>>();
      for (const s of sessionRows) {
        const record = sessionsByRoom.get(s.room_id) ?? {};
        record[s.bot_id] = ThreadId.make(s.provider_thread_id);
        sessionsByRoom.set(s.room_id, record);
      }
      const unreadByRoom = new Map(unreadRows.map((u) => [u.room_id, Number(u.count)]));

      return roomRows.map((row): BotRoom => ({
        id: BotRoomId.make(row.room_id),
        slug: BotRoomSlug.make(row.slug),
        name: row.name,
        description: row.description,
        categoryId: row.category_id ? BotCategoryId.make(row.category_id) : null,
        projectId: row.project_id ? ProjectId.make(row.project_id) : null,
        leadBotId: row.lead_bot_id ? BotId.make(row.lead_bot_id) : null,
        memberBotIds: membersByRoom.get(row.room_id) ?? [],
        roomSessionThreadIds: sessionsByRoom.get(row.room_id) ?? {},
        unreadCount: unreadByRoom.get(row.room_id) ?? 0,
        lastMessageAt: row.last_message_at,
        lastReadAt: row.last_read_at,
        archived: row.archived === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    });

    const list: BotService["Service"]["list"] = Effect.fn("BotService.list")(function* (options) {
      const includeArchived = options?.includeArchived === true;
      const [botRows, categoryRows, assignmentRows, metrics, rooms] = yield* Effect.all([
        includeArchived
          ? sql<BotRow>`SELECT * FROM bots ORDER BY created_at ASC`
          : sql<BotRow>`SELECT * FROM bots WHERE archived = 0 ORDER BY created_at ASC`,
        sql<CategoryRow>`SELECT * FROM bot_categories ORDER BY position ASC, created_at ASC`,
        sql<BotAssignmentRow>`SELECT * FROM bot_thread_assignments`,
        loadBotMetrics(),
        loadRooms(includeArchived),
      ]).pipe(Effect.mapError(mapUnknownBotError("Could not list bots.")));

      const bots = yield* Effect.forEach(botRows, (row) => decodeBotRow(row, metrics));
      const threadBotMap: Record<string, BotId> = {};
      const threadLifetimes: Record<string, BotThreadLifetime> = {};
      for (const assignment of assignmentRows) {
        threadBotMap[assignment.thread_id] = BotId.make(assignment.bot_id);
        threadLifetimes[assignment.thread_id] = decodeAssignment(assignment);
      }

      return {
        bots,
        categories: categoryRows.map(decodeCategoryRow),
        rooms,
        threadBotMap,
        threadLifetimes,
        activeThinking: metrics.activeThinking,
      };
    });

    const subscribeList: BotService["Service"]["subscribeList"] = (options) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(listChanges);
          return Stream.concat(
            Stream.fromEffect(list(options)),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list(options))),
          );
        }),
      );

    const get: BotService["Service"]["get"] = Effect.fn("BotService.get")(function* (botId) {
      const row = yield* getBotRow(botId);
      if (row === null) return null;
      const metrics = yield* loadBotMetrics();
      return yield* decodeBotRow(row, metrics);
    });

    const getRoom: BotService["Service"]["getRoom"] = Effect.fn("BotService.getRoom")(
      function* (roomId) {
        const rooms = yield* loadRooms(true);
        return rooms.find((r) => r.id === roomId) ?? null;
      },
    );

    const getSessionByProviderThreadId: BotService["Service"]["getSessionByProviderThreadId"] =
      Effect.fn("BotService.getSessionByProviderThreadId")(function* (threadId) {
        const dmRows = yield* sql<BotRow>`
          SELECT * FROM bots WHERE dm_thread_id = ${threadId} LIMIT 1
        `.pipe(Effect.mapError(mapUnknownBotError("Could not look up bot DM session.")));
        if (dmRows[0] !== undefined) {
          const metrics = yield* loadBotMetrics();
          return {
            bot: yield* decodeBotRow(dmRows[0], metrics),
            roomId: null,
            room: null,
          };
        }
        const roomSessionRows = yield* sql<RoomSessionRow>`
          SELECT * FROM bot_room_sessions WHERE provider_thread_id = ${threadId} LIMIT 1
        `.pipe(Effect.mapError(mapUnknownBotError("Could not look up bot room session.")));
        const session = roomSessionRows[0];
        if (!session) return null;
        const bot = yield* get(BotId.make(session.bot_id));
        if (bot === null) return null;
        const roomId = BotRoomId.make(session.room_id);
        const room = yield* getRoom(roomId);
        return { bot, roomId, room };
      });

    const getBotForThread: BotService["Service"]["getBotForThread"] = Effect.fn(
      "BotService.getBotForThread",
    )(function* (threadId) {
      const assignment = yield* getAssignmentRow(threadId);
      if (assignment === null) return null;
      return yield* get(BotId.make(assignment.bot_id));
    });

    const getAssignmentForThread: BotService["Service"]["getAssignmentForThread"] = Effect.fn(
      "BotService.getAssignmentForThread",
    )(function* (threadId) {
      const row = yield* getAssignmentRow(threadId);
      return row ? decodeAssignment(row) : null;
    });

    const seedBotOwnedThreadListenerOnce = Effect.fn("BotService.seedBotOwnedThreadListenerOnce")(
      function* (botId: BotId) {
        const rows = yield* sql<{ readonly thread_listener_seeded: number }>`
          SELECT thread_listener_seeded FROM bots WHERE bot_id = ${botId}
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly thread_listener_seeded: number }>,
          ),
        );
        if (!rows[0] || rows[0].thread_listener_seeded === 1) return;
        const created = yield* eventBus
          .upsertListener({
            id: EventListenerId.make(`evtlis:threads:${botId}`),
            name: "Owned worker thread updates",
            enabled: true,
            once: false,
            owner: { kind: "bot", botId },
            scope: { kind: "bot", botId },
            sourceId: null,
            eventTypePattern: "thread.*",
            filters: [],
            action: {
              kind: "bot_inbox",
              botId,
              urgency: "when_idle",
            },
            runtimeModeCeiling: "full-access",
          })
          .pipe(Effect.result);
        if (created._tag === "Success") {
          yield* sql`
            UPDATE bots SET thread_listener_seeded = 1 WHERE bot_id = ${botId}
          `.pipe(Effect.ignore);
        }
      },
    );

    const allocateUniqueHandle = Effect.fn("BotService.allocateUniqueHandle")(function* (
      desiredRaw: string,
      excludeBotId: BotId,
    ) {
      const base = slugifyBotHandle(desiredRaw);
      let candidate = base;
      for (let suffix = 2; suffix < 100; suffix += 1) {
        const collision = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bots WHERE handle = ${candidate} AND archived = 0 AND bot_id != ${excludeBotId}
        `.pipe(Effect.mapError(mapUnknownBotError("Could not validate bot handle uniqueness.")));
        if (collision.length === 0) return candidate;
        candidate = `${base.slice(0, 28)}-${suffix}`;
      }
      return `${base.slice(0, 24)}-${(yield* random.uuidV4()).slice(0, 6)}`;
    });

    const allocateUniqueRoomSlug = Effect.fn("BotService.allocateUniqueRoomSlug")(function* (
      desiredRaw: string,
      excludeRoomId: BotRoomId,
    ) {
      const base = slugifyRoomSlug(desiredRaw);
      let candidate = base;
      for (let suffix = 2; suffix < 100; suffix += 1) {
        const collision = yield* sql<{ readonly room_id: string }>`
          SELECT room_id FROM bot_rooms WHERE slug = ${candidate} AND archived = 0 AND room_id != ${excludeRoomId}
        `.pipe(Effect.mapError(mapUnknownBotError("Could not validate room slug uniqueness.")));
        if (collision.length === 0) return candidate;
        candidate = `${base.slice(0, 44)}-${suffix}`;
      }
      return `${base.slice(0, 40)}-${(yield* random.uuidV4()).slice(0, 6)}`;
    });

    const upsert: BotService["Service"]["upsert"] = Effect.fn("BotService.upsert")(function* (
      input,
    ) {
      const now = yield* nowIso;
      const existing = input.id !== undefined ? yield* getBotRow(input.id) : null;
      const botId = input.id ?? BotId.make(yield* makeId("bot"));

      const handle =
        input.handle !== undefined
          ? yield* allocateUniqueHandle(input.handle, botId)
          : existing
            ? existing.handle
            : yield* allocateUniqueHandle(input.name, botId);

      const modelSelectionJson = yield* encodeModelSelectionJson(input.modelSelection).pipe(
        Effect.mapError(mapUnknownBotError("Could not encode bot model selection.", botId)),
      );
      const fallbackSelections =
        input.fallbackModelSelections ??
        (existing
          ? yield* decodeModelSelectionArrayJson(existing.fallback_model_selections_json).pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<ModelSelection>),
            )
          : []);
      const fallbackJson = yield* encodeModelSelectionArrayJson(fallbackSelections).pipe(
        Effect.mapError(mapUnknownBotError("Could not encode fallback models.", botId)),
      );
      const foldingJson =
        input.foldingModelSelection !== undefined
          ? input.foldingModelSelection === null
            ? null
            : yield* encodeModelSelectionJson(input.foldingModelSelection).pipe(
                Effect.mapError(mapUnknownBotError("Could not encode folding model.", botId)),
              )
          : (existing?.folding_model_selection_json ?? null);

      const description = input.description ?? existing?.description ?? "";
      const avatarEmoji =
        input.avatarEmoji !== undefined ? input.avatarEmoji : (existing?.avatar_emoji ?? null);
      const avatarImage =
        input.avatarImage !== undefined ? input.avatarImage : (existing?.avatar_image ?? null);
      const accentColor = input.accentColor ?? existing?.accent_color ?? "sky";
      const categoryId =
        input.categoryId !== undefined
          ? input.categoryId
          : (existing?.category_id ?? DEFAULT_DM_CATEGORY_ID);
      const personaPrompt = input.personaPrompt ?? existing?.persona_prompt ?? "";
      const existingModeOpt = existing ? decodeRuntimeMode(existing.runtime_mode) : null;
      const existingRuntimeMode: RuntimeMode =
        existingModeOpt && existingModeOpt._tag === "Some" ? existingModeOpt.value : "full-access";
      const runtimeMode: RuntimeMode = input.runtimeMode ?? existingRuntimeMode;
      if (managedPolicyOption._tag === "Some") {
        const denied = managedRuntimeModeDenial(managedPolicyOption.value.summary, runtimeMode);
        if (denied !== undefined) {
          return yield* botError(denied, { botId });
        }
      }
      const defaultThreadLifetimeMinutes =
        input.defaultThreadLifetimeMinutes !== undefined
          ? input.defaultThreadLifetimeMinutes
          : (existing?.default_thread_lifetime_minutes ?? null);
      const contextReleaseGraceMinutes =
        input.contextReleaseGraceMinutes !== undefined
          ? input.contextReleaseGraceMinutes
          : (existing?.context_release_grace_minutes ?? BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES);
      const archived =
        input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ?? 0);

      if (existing === null) {
        yield* sql`
          INSERT INTO bots (
            bot_id, handle, name, description, avatar_emoji, avatar_image, accent_color, category_id,
            model_selection_json, fallback_model_selections_json, folding_model_selection_json,
            persona_prompt, runtime_mode, default_thread_lifetime_minutes,
            context_release_grace_minutes, archived, created_at, updated_at
          ) VALUES (
            ${botId}, ${handle}, ${input.name}, ${description}, ${avatarEmoji}, ${avatarImage}, ${accentColor},
            ${categoryId}, ${modelSelectionJson}, ${fallbackJson}, ${foldingJson},
            ${personaPrompt}, ${runtimeMode}, ${defaultThreadLifetimeMinutes},
            ${contextReleaseGraceMinutes}, ${archived}, ${now}, ${now}
          )
        `.pipe(Effect.mapError(mapUnknownBotError("Could not create bot.", botId)));
        yield* seedBotOwnedThreadListenerOnce(botId);
      } else {
        yield* sql`
          UPDATE bots
          SET handle = ${handle},
              name = ${input.name},
              description = ${description},
              avatar_emoji = ${avatarEmoji},
              avatar_image = ${avatarImage},
              accent_color = ${accentColor},
              category_id = ${categoryId},
              model_selection_json = ${modelSelectionJson},
              fallback_model_selections_json = ${fallbackJson},
              folding_model_selection_json = ${foldingJson},
              persona_prompt = ${personaPrompt},
              runtime_mode = ${runtimeMode},
              default_thread_lifetime_minutes = ${defaultThreadLifetimeMinutes},
              context_release_grace_minutes = ${contextReleaseGraceMinutes},
              archived = ${archived},
              updated_at = ${now}
          WHERE bot_id = ${botId}
        `.pipe(Effect.mapError(mapUnknownBotError("Could not update bot.", botId)));

        // Propagate runtimeMode changes immediately to ALL live DM + room session threads!
        if (existing.runtime_mode !== runtimeMode) {
          const sessionThreadIds: Array<ThreadId> = [];
          if (existing.dm_thread_id !== null) {
            sessionThreadIds.push(ThreadId.make(existing.dm_thread_id));
          }
          const roomSessions = yield* sql<{ readonly provider_thread_id: string }>`
            SELECT provider_thread_id FROM bot_room_sessions WHERE bot_id = ${botId}
          `.pipe(
            Effect.orElseSucceed(
              () => [] as ReadonlyArray<{ readonly provider_thread_id: string }>,
            ),
          );
          for (const rs of roomSessions) {
            sessionThreadIds.push(ThreadId.make(rs.provider_thread_id));
          }
          for (const sid of sessionThreadIds) {
            yield* threadManagement
              .dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make(yield* makeId("bot-runtime-mode")),
                threadId: sid,
                runtimeMode,
              })
              .pipe(Effect.ignore);
          }
        }
      }

      yield* notifyListChanged;
      const bot = yield* get(botId);
      if (bot === null) return yield* botError("Saved bot could not be reloaded.", { botId });
      return { bot };
    }, mutationPermit.withPermits(1));

    const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(function* (
      input,
    ) {
      const existing = yield* getBotRow(input.botId);
      const roomSessionRows = yield* sql<{ readonly provider_thread_id: string }>`
        SELECT provider_thread_id FROM bot_room_sessions WHERE bot_id = ${input.botId}
      `.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly provider_thread_id: string }>),
      );
      const sessionThreadIds: Array<ThreadId> = [];
      if (existing?.dm_thread_id) {
        sessionThreadIds.push(ThreadId.make(existing.dm_thread_id));
      }
      for (const row of roomSessionRows) {
        sessionThreadIds.push(ThreadId.make(row.provider_thread_id));
      }

      // Stop any running controller turns and delete hidden bot session threads so deleted bots never keep running.
      for (const sessionThreadId of sessionThreadIds) {
        const shell = yield* threadManagement
          .getThreadShell(sessionThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell !== null && shell.deletedAt === null) {
          if (shell.activeRunId !== null) {
            yield* threadManagement
              .dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(yield* makeId("bot-delete-interrupt")),
                threadId: sessionThreadId,
                runId: shell.activeRunId,
                reason: "Bot deleted",
              })
              .pipe(Effect.ignore);
          }
          yield* threadManagement
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(yield* makeId("bot-delete-session")),
              threadId: sessionThreadId,
            })
            .pipe(Effect.ignore);
        }
      }

      yield* Ref.update(activeRuns, (map) => {
        const next = new Map(map);
        for (const [runId, meta] of next) {
          if (meta.botId === input.botId) next.delete(runId);
        }
        return next;
      });
      yield* Ref.update(pendingSessionDispatches, (map) => {
        const next = new Map(map);
        for (const [threadId, meta] of next) {
          if (meta.botId === input.botId) next.delete(threadId);
        }
        return next;
      });

      yield* eventBus
        .cleanupScope({ kind: "bot", botId: input.botId })
        .pipe(Effect.mapError(mapUnknownBotError("Could not clean up bot events.", input.botId)));
      yield* sql`DELETE FROM bots WHERE bot_id = ${input.botId}`.pipe(
        Effect.mapError(mapUnknownBotError("Could not delete bot.", input.botId)),
      );
      yield* notifyListChanged;
      yield* notifyMessagesChanged({ botId: input.botId, roomId: null });
      return { botId: input.botId };
    }, mutationPermit.withPermits(1));

    const upsertCategory: BotService["Service"]["upsertCategory"] = Effect.fn(
      "BotService.upsertCategory",
    )(function* (input) {
      const now = yield* nowIso;
      const categoryId = input.id ?? BotCategoryId.make(yield* makeId("cat"));
      const existingRows = yield* sql<CategoryRow>`
        SELECT * FROM bot_categories WHERE category_id = ${categoryId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not read category.")));
      const existing = existingRows[0] ?? null;

      if (existing === null) {
        const maxPosRows = yield* sql<{ readonly max_pos: number | null }>`
          SELECT MAX(position) AS max_pos FROM bot_categories
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly max_pos: number | null }>),
        );
        const position = input.position ?? (maxPosRows[0]?.max_pos ?? -1) + 1;
        const collapsed = input.collapsed ? 1 : 0;
        yield* sql`
          INSERT INTO bot_categories (category_id, name, position, collapsed, created_at, updated_at)
          VALUES (${categoryId}, ${input.name}, ${position}, ${collapsed}, ${now}, ${now})
        `.pipe(Effect.mapError(mapUnknownBotError("Could not create category.")));
      } else {
        const position = input.position ?? existing.position;
        const collapsed =
          input.collapsed !== undefined ? (input.collapsed ? 1 : 0) : existing.collapsed;
        yield* sql`
          UPDATE bot_categories
          SET name = ${input.name}, position = ${position}, collapsed = ${collapsed}, updated_at = ${now}
          WHERE category_id = ${categoryId}
        `.pipe(Effect.mapError(mapUnknownBotError("Could not update category.")));
      }

      yield* notifyListChanged;
      const savedRows = yield* sql<CategoryRow>`
        SELECT * FROM bot_categories WHERE category_id = ${categoryId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not reload category.")));
      const saved = savedRows[0];
      if (!saved) return yield* botError("Saved category missing.");
      return { category: decodeCategoryRow(saved) };
    }, mutationPermit.withPermits(1));

    const deleteCategory: BotService["Service"]["deleteCategory"] = Effect.fn(
      "BotService.deleteCategory",
    )(function* (input) {
      if (
        input.categoryId === DEFAULT_DM_CATEGORY_ID ||
        input.categoryId === DEFAULT_CHANNELS_CATEGORY_ID
      ) {
        return yield* botError("Default categories cannot be deleted.");
      }
      yield* sql`DELETE FROM bot_categories WHERE category_id = ${input.categoryId}`.pipe(
        Effect.mapError(mapUnknownBotError("Could not delete category.")),
      );
      yield* notifyListChanged;
      return { categoryId: input.categoryId };
    }, mutationPermit.withPermits(1));

    const upsertRoom: BotService["Service"]["upsertRoom"] = Effect.fn("BotService.upsertRoom")(
      function* (input) {
        const now = yield* nowIso;
        const roomId = input.id ?? BotRoomId.make(yield* makeId("room"));
        const existing = yield* getRoomRow(roomId);
        const slug =
          input.slug !== undefined
            ? yield* allocateUniqueRoomSlug(input.slug, roomId)
            : existing
              ? existing.slug
              : yield* allocateUniqueRoomSlug(input.name, roomId);
        const description = input.description ?? existing?.description ?? "";
        const categoryId =
          input.categoryId !== undefined
            ? input.categoryId
            : (existing?.category_id ?? DEFAULT_CHANNELS_CATEGORY_ID);
        const projectId =
          input.projectId !== undefined ? input.projectId : (existing?.project_id ?? null);
        const leadBotId =
          input.leadBotId !== undefined ? input.leadBotId : (existing?.lead_bot_id ?? null);
        const archived =
          input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ?? 0);

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (existing === null) {
                yield* sql`
                  INSERT INTO bot_rooms (
                    room_id, slug, name, description, category_id, project_id, lead_bot_id,
                    mention_hop_count, archived, created_at, updated_at
                  ) VALUES (
                    ${roomId}, ${slug}, ${input.name}, ${description}, ${categoryId}, ${projectId},
                    ${leadBotId}, 0, ${archived}, ${now}, ${now}
                  )
                `;
              } else {
                yield* sql`
                  UPDATE bot_rooms
                  SET slug = ${slug},
                      name = ${input.name},
                      description = ${description},
                      category_id = ${categoryId},
                      project_id = ${projectId},
                      lead_bot_id = ${leadBotId},
                      archived = ${archived},
                      updated_at = ${now}
                  WHERE room_id = ${roomId}
                `;
              }
              if (input.memberBotIds !== undefined) {
                yield* sql`DELETE FROM bot_room_members WHERE room_id = ${roomId}`;
                const uniqueMembers = Array.from(new Set(input.memberBotIds));
                for (const botId of uniqueMembers) {
                  yield* sql`
                    INSERT OR IGNORE INTO bot_room_members (room_id, bot_id, joined_at)
                    VALUES (${roomId}, ${botId}, ${now})
                  `;
                }
              }
            }),
          )
          .pipe(Effect.mapError(mapUnknownBotError("Could not save bot room.")));

        // Revoke room sessions and pending room inbox items for any bot that is no longer a member or lead.
        if (
          existing !== null &&
          (input.memberBotIds !== undefined || input.leadBotId !== undefined)
        ) {
          const currentMembers = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_room_members WHERE room_id = ${roomId}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly bot_id: string }>));
          const allowedBots = new Set<string>(currentMembers.map((m) => m.bot_id));
          if (leadBotId !== null) allowedBots.add(leadBotId);

          const staleSessions = yield* sql<{
            readonly bot_id: string;
            readonly provider_thread_id: string;
          }>`
            SELECT bot_id, provider_thread_id FROM bot_room_sessions WHERE room_id = ${roomId}
          `.pipe(
            Effect.orElseSucceed(
              () =>
                [] as ReadonlyArray<{
                  readonly bot_id: string;
                  readonly provider_thread_id: string;
                }>,
            ),
          );
          const removedThreadIds = new Set<string>();
          for (const stale of staleSessions) {
            if (allowedBots.has(stale.bot_id)) continue;
            const sessionThreadId = ThreadId.make(stale.provider_thread_id);
            removedThreadIds.add(sessionThreadId);
            const shell = yield* threadManagement
              .getThreadShell(sessionThreadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell !== null && shell.deletedAt === null) {
              if (shell.activeRunId !== null) {
                yield* threadManagement
                  .dispatch({
                    type: "run.interrupt",
                    commandId: CommandId.make(yield* makeId("room-revoke-interrupt")),
                    threadId: sessionThreadId,
                    runId: shell.activeRunId,
                    reason: "Bot removed from room",
                  })
                  .pipe(Effect.ignore);
              }
              yield* threadManagement
                .dispatch({
                  type: "thread.delete",
                  commandId: CommandId.make(yield* makeId("room-revoke-session")),
                  threadId: sessionThreadId,
                })
                .pipe(Effect.ignore);
            }
            yield* sql`
              DELETE FROM bot_room_sessions WHERE room_id = ${roomId} AND bot_id = ${stale.bot_id}
            `.pipe(Effect.ignore);
          }

          if (removedThreadIds.size > 0) {
            yield* Ref.update(activeRuns, (map) => {
              const next = new Map(map);
              for (const [runId, meta] of next) {
                if (removedThreadIds.has(meta.botThreadId)) next.delete(runId);
              }
              return next;
            });
            yield* Ref.update(pendingSessionDispatches, (map) => {
              const next = new Map(map);
              for (const [threadId] of next) {
                if (removedThreadIds.has(threadId)) next.delete(threadId);
              }
              return next;
            });
          }

          // Delete room-scoped inbox items belonging to bots no longer in this room.
          const allowedList = [...allowedBots];
          if (allowedList.length === 0) {
            yield* sql`
              DELETE FROM bot_inbox_events WHERE room_id = ${roomId}
            `.pipe(Effect.ignore);
          } else {
            yield* sql`
              DELETE FROM bot_inbox_events
              WHERE room_id = ${roomId} AND NOT ${sql.in("bot_id", allowedList)}
            `.pipe(Effect.ignore);
          }
          yield* eventBus
            .reconcileChannelSources(
              roomId,
              allowedList.map((id) => BotId.make(id)),
            )
            .pipe(Effect.ignore);
        }

        yield* notifyListChanged;
        const room = yield* getRoom(roomId);
        if (room === null) return yield* botError("Saved room could not be reloaded.");
        return { room };
      },
      mutationPermit.withPermits(1),
    );

    const deleteRoom: BotService["Service"]["deleteRoom"] = Effect.fn("BotService.deleteRoom")(
      function* (input) {
        const roomSessionRows = yield* sql<{ readonly provider_thread_id: string }>`
          SELECT provider_thread_id FROM bot_room_sessions WHERE room_id = ${input.roomId}
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly provider_thread_id: string }>),
        );
        const sessionThreadIds = roomSessionRows.map((row) =>
          ThreadId.make(row.provider_thread_id),
        );
        const sessionThreadIdSet = new Set<string>(sessionThreadIds);

        for (const sessionThreadId of sessionThreadIds) {
          const shell = yield* threadManagement
            .getThreadShell(sessionThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell !== null && shell.deletedAt === null) {
            if (shell.activeRunId !== null) {
              yield* threadManagement
                .dispatch({
                  type: "run.interrupt",
                  commandId: CommandId.make(yield* makeId("room-delete-interrupt")),
                  threadId: sessionThreadId,
                  runId: shell.activeRunId,
                  reason: "Bot room deleted",
                })
                .pipe(Effect.ignore);
            }
            yield* threadManagement
              .dispatch({
                type: "thread.delete",
                commandId: CommandId.make(yield* makeId("room-delete-session")),
                threadId: sessionThreadId,
              })
              .pipe(Effect.ignore);
          }
        }

        yield* Ref.update(activeRuns, (map) => {
          const next = new Map(map);
          for (const [runId, meta] of next) {
            if (meta.roomId === input.roomId || sessionThreadIdSet.has(meta.botThreadId)) {
              next.delete(runId);
            }
          }
          return next;
        });
        yield* Ref.update(pendingSessionDispatches, (map) => {
          const next = new Map(map);
          for (const [threadId, meta] of next) {
            if (meta.roomId === input.roomId || sessionThreadIdSet.has(threadId)) {
              next.delete(threadId);
            }
          }
          return next;
        });

        yield* eventBus
          .cleanupScope({ kind: "channel", roomId: input.roomId })
          .pipe(Effect.mapError(mapUnknownBotError("Could not clean up room events.")));
        yield* sql`DELETE FROM bot_rooms WHERE room_id = ${input.roomId}`.pipe(
          Effect.mapError(mapUnknownBotError("Could not delete bot room.")),
        );
        yield* notifyListChanged;
        yield* notifyMessagesChanged({ botId: null, roomId: input.roomId });
        return { roomId: input.roomId };
      },
      mutationPermit.withPermits(1),
    );

    const updateMemory: BotService["Service"]["updateMemory"] = Effect.fn(
      "BotService.updateMemory",
    )(function* (input) {
      const existing = yield* getBotRow(input.botId);
      if (existing === null) return yield* botError("Bot not found.", { botId: input.botId });
      const now = yield* nowIso;
      const nextCore =
        input.patch.coreMemory !== undefined
          ? capMemorySection(input.patch.coreMemory)
          : existing.memory_core;
      const nextItches =
        input.patch.openItches !== undefined
          ? capMemorySection(input.patch.openItches)
          : existing.memory_itches;
      const nextJournal =
        input.patch.recentJournal !== undefined
          ? capMemorySection(input.patch.recentJournal)
          : existing.memory_journal;
      const nextThreadIndex =
        input.patch.threadIndex !== undefined
          ? capMemorySection(input.patch.threadIndex)
          : existing.memory_thread_index;

      yield* sql`
        UPDATE bots
        SET memory_core = ${nextCore},
            memory_itches = ${nextItches},
            memory_journal = ${nextJournal},
            memory_thread_index = ${nextThreadIndex},
            memory_updated_at = ${now},
            updated_at = ${now}
        WHERE bot_id = ${input.botId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not update bot memory.", input.botId)));

      yield* Ref.update(activeRuns, (map) => {
        const next = new Map(map);
        for (const [runId, meta] of next) {
          if (meta.botId === input.botId) {
            next.set(runId, { ...meta, durableSideEffectCount: meta.durableSideEffectCount + 1 });
          }
        }
        return next;
      });
      yield* Ref.update(pendingSessionDispatches, (map) => {
        const next = new Map(map);
        for (const [threadId, meta] of next) {
          if (meta.botId === input.botId) {
            next.set(threadId, {
              ...meta,
              durableSideEffectCount: meta.durableSideEffectCount + 1,
            });
          }
        }
        return next;
      });

      yield* notifyListChanged;
      const bot = yield* get(input.botId);
      if (bot === null)
        return yield* botError("Bot missing after memory update.", { botId: input.botId });
      return { bot };
    }, mutationPermit.withPermits(1));

    /**
     * Schedules a single immutable one-shot `thread.lifetime_expired` event in EventBusService
     * plus a `once: true` `thread_interrupt` listener scoped strictly to `thread:<threadId>`.
     * Worker threads inspect this via `event_list_upcoming`.
     */
    const scheduleThreadLifetimeEvent = Effect.fn("BotService.scheduleThreadLifetimeEvent")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly botId: BotId;
        readonly lifetimeMinutes: number;
        readonly expiresAt: string;
        readonly previousEventId: string | null;
      }) {
        const listenerId = EventListenerId.make(`evtlis:lifetime:${input.threadId}`);
        // Create replacement listener and timer event durably BEFORE cancelling the previous deadline.
        yield* eventBus
          .upsertListener({
            id: listenerId,
            name: `Thread lifetime deadline (${input.lifetimeMinutes}m)`,
            enabled: true,
            once: true,
            owner: { kind: "thread", threadId: input.threadId },
            scope: { kind: "thread", threadId: input.threadId },
            sourceId: null,
            eventTypePattern: "thread.lifetime_expired",
            filters: [],
            action: {
              kind: "thread_interrupt",
              threadId: input.threadId,
              reason: `Bot thread lifetime (${input.lifetimeMinutes}m) expired.`,
            },
            runtimeModeCeiling: "full-access",
          })
          .pipe(
            Effect.mapError(
              mapUnknownBotError(
                "Could not register thread lifetime deadline listener.",
                input.botId,
              ),
            ),
          );

        const emitted = yield* eventBus
          .emit({
            eventType: "thread.lifetime_expired",
            scope: { kind: "thread", threadId: input.threadId },
            title: `Lifetime deadline (${input.lifetimeMinutes}m)`,
            payload: {
              threadId: input.threadId,
              botId: input.botId,
              lifetimeMinutes: input.lifetimeMinutes,
              expiresAt: input.expiresAt,
            },
            deliverAt: input.expiresAt,
          })
          .pipe(
            Effect.mapError(
              mapUnknownBotError("Could not schedule thread lifetime deadline event.", input.botId),
            ),
          );

        if (input.previousEventId !== null) {
          yield* eventBus
            .cancelEvent({ eventId: StreamEventId.make(input.previousEventId) })
            .pipe(Effect.ignore);
        }
        return emitted.event.id;
      },
    );

    const assignThread: BotService["Service"]["assignThread"] = Effect.fn(
      "BotService.assignThread",
    )(function* (input) {
      const existing = yield* getAssignmentRow(input.threadId);
      if (input.botId === null) {
        if (existing?.lifetime_event_id) {
          yield* eventBus
            .cancelEvent({ eventId: StreamEventId.make(existing.lifetime_event_id) })
            .pipe(Effect.ignore);
        }
        yield* eventBus
          .deleteListener({ listenerId: EventListenerId.make(`evtlis:lifetime:${input.threadId}`) })
          .pipe(Effect.ignore);
        yield* eventBus.deleteThreadSource(input.threadId).pipe(Effect.ignore);
        yield* sql`DELETE FROM bot_thread_assignments WHERE thread_id = ${input.threadId}`.pipe(
          Effect.mapError(mapUnknownBotError("Could not unassign thread from bot.")),
        );
        yield* eventBus.reconcileThreadOwnerListeners(input.threadId).pipe(Effect.ignore);
        yield* notifyListChanged;
        return { threadId: input.threadId, botId: null, lifetime: null };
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
        lifetimeMinutes !== null
          ? DateTime.formatIso(DateTime.addDuration(nowDt, Duration.minutes(lifetimeMinutes)))
          : null;
      const originRoomId =
        input.originRoomId !== undefined ? input.originRoomId : (existing?.origin_room_id ?? null);

      const lifetimeEventId =
        lifetimeMinutes !== null && expiresAt !== null
          ? yield* scheduleThreadLifetimeEvent({
              threadId: input.threadId,
              botId: input.botId,
              lifetimeMinutes,
              expiresAt,
              previousEventId: existing?.lifetime_event_id ?? null,
            })
          : null;

      if (lifetimeMinutes === null && existing?.lifetime_event_id) {
        yield* eventBus
          .cancelEvent({ eventId: StreamEventId.make(existing.lifetime_event_id) })
          .pipe(Effect.ignore);
      }

      yield* sql`
        INSERT INTO bot_thread_assignments (
          thread_id, bot_id, origin_room_id, assigned_at, lifetime_minutes, expires_at,
          expired_at, lifetime_event_id, settled_at, last_folded_run_ordinal, last_folded_at, episode_summary
        ) VALUES (
          ${input.threadId}, ${input.botId}, ${originRoomId}, ${now}, ${lifetimeMinutes}, ${expiresAt},
          NULL, ${lifetimeEventId}, NULL, 0, NULL, ''
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          bot_id = excluded.bot_id,
          origin_room_id = excluded.origin_room_id,
          lifetime_minutes = excluded.lifetime_minutes,
          expires_at = excluded.expires_at,
          expired_at = NULL,
          lifetime_event_id = excluded.lifetime_event_id
      `.pipe(Effect.mapError(mapUnknownBotError("Could not assign thread to bot.", input.botId)));

      const threadShell = yield* threadManagement
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* eventBus
        .ensureThreadSource({
          threadId: input.threadId,
          botId: input.botId,
          title: threadShell?.title ?? "Worker thread",
        })
        .pipe(
          Effect.mapError(
            mapUnknownBotError("Could not register worker thread event source.", input.botId),
          ),
        );
      yield* eventBus.reconcileThreadOwnerListeners(input.threadId).pipe(Effect.ignore);
      yield* seedBotOwnedThreadListenerOnce(input.botId);

      yield* notifyListChanged;
      const saved = yield* getAssignmentRow(input.threadId);
      return {
        threadId: input.threadId,
        botId: input.botId,
        lifetime: saved ? decodeAssignment(saved) : null,
      };
    }, mutationPermit.withPermits(1));

    const extendThreadLifetime: BotService["Service"]["extendThreadLifetime"] = Effect.fn(
      "BotService.extendThreadLifetime",
    )(function* (input) {
      const existing = yield* getAssignmentRow(input.threadId);
      if (existing === null) {
        return yield* botError("Thread is not assigned to any bot.");
      }
      const nowDt = yield* nowDateTime;
      const nowMs = DateTime.toEpochMillis(nowDt);
      const currentExpiresMs = existing.expires_at ? Date.parse(existing.expires_at) : nowMs;
      const baseMs =
        Number.isFinite(currentExpiresMs) && currentExpiresMs > nowMs ? currentExpiresMs : nowMs;
      const nextExpiresAt = DateTime.formatIso(
        DateTime.makeUnsafe(baseMs + input.additionalMinutes * 60_000),
      );
      const nextLifetimeMinutes = Math.min(
        1_440,
        (existing.lifetime_minutes ?? 0) + input.additionalMinutes,
      );

      const lifetimeEventId = yield* scheduleThreadLifetimeEvent({
        threadId: input.threadId,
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
        WHERE thread_id = ${input.threadId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not extend thread lifetime.")));

      yield* notifyListChanged;
      const updated = yield* getAssignmentRow(input.threadId);
      if (updated === null) return yield* botError("Extended assignment missing.");
      return { threadId: input.threadId, lifetime: decodeAssignment(updated) };
    }, mutationPermit.withPermits(1));

    const listOwnedThreads: BotService["Service"]["listOwnedThreads"] = Effect.fn(
      "BotService.listOwnedThreads",
    )(function* (botId, options) {
      const limit = Math.max(1, Math.min(200, options?.limit ?? 60));
      const assignmentRows = yield* sql<BotAssignmentRow>`
        SELECT * FROM bot_thread_assignments
        WHERE bot_id = ${botId}
        ORDER BY assigned_at DESC
      `.pipe(Effect.mapError(mapUnknownBotError("Could not load bot threads.", botId)));
      if (assignmentRows.length === 0) return [];

      const byThreadId = new Map(assignmentRows.map((row) => [row.thread_id, row]));
      const threadIds = assignmentRows.map((row) => ThreadId.make(row.thread_id));
      const [snapshot, projects, rooms] = yield* Effect.all([
        threadManagement.getShellSnapshot({ threadIds }).pipe(
          Effect.orElseSucceed(() => ({
            threads: [] as ReadonlyArray<never>,
            archivedThreads: [] as ReadonlyArray<never>,
          })),
        ),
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
        const assignment = byThreadId.get(shell.id);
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

      mapped.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      return mapped.slice(0, limit);
    });

    const listMessages: BotService["Service"]["listMessages"] = Effect.fn(
      "BotService.listMessages",
    )(function* (input) {
      const limit = input.limit ?? 200;
      let rows: ReadonlyArray<BotMessageRow> =
        input.roomId !== undefined
          ? yield* sql<BotMessageRow>`
              SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at
              FROM (
                SELECT * FROM (
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at, rowid AS _rowid
                  FROM bot_messages
                  WHERE room_id = ${input.roomId} AND visibility = 'visible'
                  ORDER BY created_at DESC, rowid DESC
                  LIMIT ${limit}
                )
                UNION ALL
                SELECT * FROM (
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at, rowid AS _rowid
                  FROM bot_messages
                  WHERE room_id = ${input.roomId} AND visibility != 'visible'
                  ORDER BY created_at DESC, rowid DESC
                  LIMIT ${limit}
                )
              )
              ORDER BY created_at ASC, _rowid ASC
            `.pipe(Effect.mapError(mapUnknownBotError("Could not load room messages.")))
          : input.botId !== undefined
            ? yield* sql<BotMessageRow>`
                SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at
                FROM (
                  SELECT * FROM (
                    SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at, rowid AS _rowid
                    FROM bot_messages
                    WHERE bot_id = ${input.botId} AND room_id IS NULL AND visibility = 'visible'
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ${limit}
                  )
                  UNION ALL
                  SELECT * FROM (
                    SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at, rowid AS _rowid
                    FROM bot_messages
                    WHERE bot_id = ${input.botId} AND room_id IS NULL AND visibility != 'visible'
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ${limit}
                  )
                )
                ORDER BY created_at ASC, _rowid ASC
              `.pipe(
                Effect.mapError(mapUnknownBotError("Could not load bot messages.", input.botId)),
              )
            : ([] as ReadonlyArray<BotMessageRow>);

      // Hydrate specific referenced message IDs (e.g. older Agent Trace send_bot_message bubbles)
      // strictly scoped to the requested bot or channel.
      const extraIds = input.includeMessageIds ?? [];
      if (extraIds.length > 0 && (input.botId !== undefined || input.roomId !== undefined)) {
        const existingIds = new Set(rows.map((r) => r.message_id));
        const missingIds = extraIds.filter((id) => !existingIds.has(id));
        if (missingIds.length > 0) {
          const hydrated =
            input.roomId !== undefined
              ? yield* sql<BotMessageRow>`
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at
                  FROM bot_messages
                  WHERE room_id = ${input.roomId} AND ${sql.in("message_id", missingIds)}
                  ORDER BY created_at ASC, rowid ASC
                `.pipe(
                  Effect.mapError(mapUnknownBotError("Could not hydrate channel trace messages.")),
                )
              : yield* sql<BotMessageRow>`
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, action_ref_json, created_at
                  FROM bot_messages
                  WHERE bot_id = ${input.botId!} AND ${sql.in("message_id", missingIds)}
                  ORDER BY created_at ASC, rowid ASC
                `.pipe(
                  Effect.mapError(
                    mapUnknownBotError("Could not hydrate bot trace messages.", input.botId),
                  ),
                );
          if (hydrated.length > 0) {
            rows = [...hydrated, ...rows].sort((a, b) =>
              a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
            );
          }
        }
      }

      return {
        botId: input.botId ?? null,
        roomId: input.roomId ?? null,
        messages: rows.map(decodeMessageRow),
      };
    });

    const subscribeMessages: BotService["Service"]["subscribeMessages"] = (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(messageChanges);
          const initial = Stream.fromEffect(listMessages(input));
          const updates = Stream.fromSubscription(subscription).pipe(
            Stream.filter((changed) =>
              input.roomId !== undefined
                ? changed.roomId === input.roomId
                : changed.roomId === null && changed.botId === input.botId,
            ),
            Stream.mapEffect(() => listMessages(input)),
          );
          return Stream.concat(initial, updates);
        }),
      );

    const insertMessage = Effect.fn("BotService.insertMessage")(function* (input: {
      readonly botId: BotId | null;
      readonly roomId: BotRoomId | null;
      readonly role: BotChatMessage["role"];
      readonly visibility: BotChatMessage["visibility"];
      readonly kind: BotChatMessage["kind"];
      readonly text: string;
      readonly runId?: RunId | null;
      readonly threadId?: ThreadId | null;
      readonly actionRef?: BotMessageActionRef | null;
    }) {
      const messageId = BotMessageId.make(yield* makeId("botmsg"));
      const createdAt = yield* nowIso;
      const actionRefJson =
        input.actionRef != null
          ? yield* encodeActionRefJson(input.actionRef).pipe(Effect.orElseSucceed(() => null))
          : null;
      yield* sql`
        INSERT INTO bot_messages (
          message_id, bot_id, room_id, role, visibility, kind, text,
          run_id, thread_id, action_ref_json, created_at
        ) VALUES (
          ${messageId}, ${input.botId}, ${input.roomId}, ${input.role}, ${input.visibility},
          ${input.kind}, ${input.text}, ${input.runId ?? null}, ${input.threadId ?? null},
          ${actionRefJson}, ${createdAt}
        )
      `.pipe(Effect.mapError(mapUnknownBotError("Could not persist bot message.")));

      if (input.roomId !== null && input.visibility === "visible") {
        yield* sql`
          UPDATE bot_rooms SET last_message_at = ${createdAt}, updated_at = ${createdAt}
          WHERE room_id = ${input.roomId}
        `.pipe(Effect.ignore);
      } else if (input.botId !== null && input.visibility === "visible") {
        yield* sql`
          UPDATE bots SET last_activity_at = ${createdAt}, updated_at = ${createdAt}
          WHERE bot_id = ${input.botId}
        `.pipe(Effect.ignore);
      }

      yield* notifyMessagesChanged({ botId: input.botId, roomId: input.roomId });
      yield* notifyListChanged;
      return {
        id: messageId,
        botId: input.botId,
        roomId: input.roomId,
        role: input.role,
        visibility: input.visibility,
        kind: input.kind,
        text: input.text,
        runId: input.runId ?? null,
        threadId: input.threadId ?? null,
        actionRef: input.actionRef ?? null,
        createdAt,
      } satisfies BotChatMessage;
    });

    const markRead: BotService["Service"]["markRead"] = Effect.fn("BotService.markRead")(
      function* (input) {
        const now = yield* nowIso;
        if (input.roomId !== undefined) {
          yield* sql`
            UPDATE bot_rooms SET last_read_at = ${now} WHERE room_id = ${input.roomId}
          `.pipe(Effect.mapError(mapUnknownBotError("Could not mark room read.")));
        } else if (input.botId !== undefined) {
          yield* sql`
            UPDATE bots SET last_read_at = ${now} WHERE bot_id = ${input.botId}
          `.pipe(Effect.mapError(mapUnknownBotError("Could not mark bot DM read.", input.botId)));
        }
        yield* notifyListChanged;
        return { ok: true as const };
      },
    );

    const resetContext: BotService["Service"]["resetContext"] = Effect.fn(
      "BotService.resetContext",
    )(function* (input) {
      const now = yield* nowIso;
      const roomId = input.roomId ?? null;
      if (roomId === null) {
        const botRow = yield* getBotRow(input.botId);
        if (botRow === null) {
          return yield* botError("Bot not found.", { botId: input.botId });
        }
        yield* sql`
          UPDATE bots
          SET dm_context_release_after = ${now},
              dm_last_released_at = ${now},
              updated_at = ${now}
          WHERE bot_id = ${input.botId}
        `.pipe(
          Effect.mapError(
            mapUnknownBotError("Could not schedule bot DM context reset.", input.botId),
          ),
        );
      } else {
        const room = yield* getRoom(roomId);
        if (room === null || room.archived) {
          return yield* botError("Channel not found.", { botId: input.botId });
        }
        if (room.leadBotId !== input.botId && !room.memberBotIds.includes(input.botId)) {
          return yield* botError("Bot is not a member of the target channel.", {
            botId: input.botId,
          });
        }
        yield* sql`
          UPDATE bot_room_sessions
          SET context_release_after = ${now},
              last_released_at = ${now},
              updated_at = ${now}
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(
          Effect.mapError(
            mapUnknownBotError("Could not schedule bot room context reset.", input.botId),
          ),
        );
      }
      yield* insertMessage({
        botId: input.botId,
        roomId,
        role: "system",
        visibility: "visible",
        kind: "event_notice",
        text: "Context reset scheduled. Next turn will start with a fresh session.",
      }).pipe(Effect.ignore);
      yield* notifyListChanged;
      return { botId: input.botId, roomId, resetScheduled: true as const };
    }, mutationPermit.withPermits(1));

    const ensureBotSessionThread = Effect.fn("BotService.ensureBotSessionThread")(function* (
      bot: Bot,
      roomId: BotRoomId | null,
      selection: ModelSelection,
    ) {
      if (roomId === null) {
        const latestRow = yield* getBotRow(bot.id);
        const existingThreadId = latestRow?.dm_thread_id
          ? ThreadId.make(latestRow.dm_thread_id)
          : null;
        if (existingThreadId !== null) {
          const existingShell = yield* threadManagement
            .getThreadShell(existingThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (existingShell !== null && existingShell.deletedAt === null) {
            if (existingShell.runtimeMode !== bot.runtimeMode) {
              yield* threadManagement
                .dispatch({
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.make(yield* makeId("bot-runtime-mode")),
                  threadId: existingThreadId,
                  runtimeMode: bot.runtimeMode,
                })
                .pipe(Effect.ignore);
            }
            return {
              threadId: existingThreadId,
              projectId: existingShell.projectId,
              contextReleaseAfter: latestRow?.dm_context_release_after ?? null,
            };
          }
        }
        const scratch = yield* managedFolders.ensureScratchProject.pipe(
          Effect.mapError(
            mapUnknownBotError("Could not prepare workspace for bot DM session.", bot.id),
          ),
        );
        const threadId = ThreadId.make(yield* makeId("botdm"));
        yield* threadManagement
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(yield* makeId("bot-dm-create")),
            threadId,
            projectId: scratch.projectId,
            title: `${bot.name} (Bot DM)`,
            modelSelection: selection,
            runtimeMode: bot.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            botSession: true,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(mapUnknownBotError("Could not create bot DM session thread.", bot.id)),
          );
        yield* sql`UPDATE bots SET dm_thread_id = ${threadId} WHERE bot_id = ${bot.id}`.pipe(
          Effect.mapError(mapUnknownBotError("Could not store bot DM session thread.", bot.id)),
        );
        yield* notifyListChanged;
        return { threadId, projectId: scratch.projectId, contextReleaseAfter: null };
      }

      // Per-room session so brainstorming in #room never leaks into DM or another room!
      const sessionRows = yield* sql<RoomSessionRow>`
        SELECT * FROM bot_room_sessions WHERE bot_id = ${bot.id} AND room_id = ${roomId}
      `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot room session.", bot.id)));
      const existingSession = sessionRows[0] ?? null;
      if (existingSession !== null) {
        const existingThreadId = ThreadId.make(existingSession.provider_thread_id);
        const existingShell = yield* threadManagement
          .getThreadShell(existingThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (existingShell !== null && existingShell.deletedAt === null) {
          if (existingShell.runtimeMode !== bot.runtimeMode) {
            yield* threadManagement
              .dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make(yield* makeId("bot-runtime-mode")),
                threadId: existingThreadId,
                runtimeMode: bot.runtimeMode,
              })
              .pipe(Effect.ignore);
          }
          return {
            threadId: existingThreadId,
            projectId: existingShell.projectId,
            contextReleaseAfter: existingSession.context_release_after,
          };
        }
      }

      const roomRow = yield* getRoomRow(roomId);
      const projectId =
        roomRow?.project_id !== null && roomRow?.project_id !== undefined
          ? ProjectId.make(roomRow.project_id)
          : yield* managedFolders.ensureScratchProject.pipe(
              Effect.map((s) => s.projectId),
              Effect.mapError(
                mapUnknownBotError("Could not prepare workspace for room session.", bot.id),
              ),
            );
      const threadId = ThreadId.make(yield* makeId("botroom"));
      const now = yield* nowIso;
      yield* threadManagement
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(yield* makeId("bot-room-session-create")),
          threadId,
          projectId,
          title: `${bot.name} (#${roomRow?.slug ?? roomId})`,
          modelSelection: selection,
          runtimeMode: bot.runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          botSession: true,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(mapUnknownBotError("Could not create bot room session thread.", bot.id)),
        );

      yield* sql`
        INSERT INTO bot_room_sessions (bot_id, room_id, provider_thread_id, context_release_after, last_released_at, created_at, updated_at)
        VALUES (${bot.id}, ${roomId}, ${threadId}, NULL, NULL, ${now}, ${now})
        ON CONFLICT(bot_id, room_id) DO UPDATE SET
          provider_thread_id = excluded.provider_thread_id,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(mapUnknownBotError("Could not store bot room session.", bot.id)));
      yield* notifyListChanged;
      return { threadId, projectId, contextReleaseAfter: null };
    }, mutationPermit.withPermits(1));

    const loadPendingInbox = Effect.fn("BotService.loadPendingInbox")(function* (
      botId: BotId,
      roomScope: "all" | "dm" | BotRoomId,
    ) {
      if (roomScope === "all") {
        // Partition per room BEFORE bounding so one noisy room can never exclude quieter rooms,
        // and exclude already-delivered rows so concurrent turns never consume the same event.
        const candidateRows = yield* sql<BotInboxRow>`
          WITH ranked AS (
            SELECT
              *,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(room_id, '__dm__')
                ORDER BY
                  CASE urgency
                    WHEN 'interrupt' THEN 0
                    WHEN 'when_idle' THEN 1
                    ELSE 2
                  END ASC,
                  created_at ASC
              ) AS _rn
            FROM bot_inbox_events
            WHERE bot_id = ${botId}
              AND delivered_at IS NULL
              AND digested_at IS NULL
              AND (
                room_id IS NULL
                OR room_id IN (
                  SELECT room_id FROM bot_rooms WHERE archived = 0 AND lead_bot_id = ${botId}
                  UNION
                  SELECT m.room_id FROM bot_room_members m
                  INNER JOIN bot_rooms r ON r.room_id = m.room_id
                  WHERE m.bot_id = ${botId} AND r.archived = 0
                )
              )
          )
          SELECT
            event_id, bot_id, room_id, source, urgency, thread_id, project_id,
            title, body, event_stream_id, created_at, delivered_at, digested_at
          FROM ranked
          WHERE _rn <= ${BOT_PROMPT_MAX_PENDING_EVENTS}
          ORDER BY
            _rn ASC,
            CASE urgency
              WHEN 'interrupt' THEN 0
              WHEN 'when_idle' THEN 1
              ELSE 2
            END ASC,
            created_at ASC
          LIMIT ${BOT_PROMPT_MAX_PENDING_EVENTS}
        `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot inbox.", botId)));
        return candidateRows.map(decodeInboxRow);
      }

      const rows =
        roomScope === "dm"
          ? yield* sql<BotInboxRow>`
              SELECT * FROM bot_inbox_events
              WHERE bot_id = ${botId} AND delivered_at IS NULL AND digested_at IS NULL AND room_id IS NULL
              ORDER BY
                CASE urgency
                  WHEN 'interrupt' THEN 0
                  WHEN 'when_idle' THEN 1
                  ELSE 2
                END ASC,
                created_at ASC
              LIMIT ${BOT_PROMPT_MAX_PENDING_EVENTS}
            `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot DM inbox.", botId)))
          : yield* sql<BotInboxRow>`
              SELECT * FROM bot_inbox_events
              WHERE bot_id = ${botId} AND delivered_at IS NULL AND digested_at IS NULL AND room_id = ${roomScope}
              ORDER BY
                CASE urgency
                  WHEN 'interrupt' THEN 0
                  WHEN 'when_idle' THEN 1
                  ELSE 2
                END ASC,
                created_at ASC
              LIMIT ${BOT_PROMPT_MAX_PENDING_EVENTS}
            `.pipe(Effect.mapError(mapUnknownBotError("Could not read bot room inbox.", botId)));
      return rows.map(decodeInboxRow);
    });

    const loadChannelsForBot = Effect.fn("BotService.loadChannelsForBot")(function* (botId: BotId) {
      const [rooms, projects, pendingCounts] = yield* Effect.all([
        loadRooms(false).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotRoom>)),
        projectService.snapshot.pipe(
          Effect.map((snap) => new Map(snap.projects.map((p) => [p.id, p.title]))),
          Effect.orElseSucceed(() => new Map<ProjectId, string>()),
        ),
        sql<{ readonly room_id: string; readonly cnt: number }>`
          SELECT room_id, COUNT(*) AS cnt FROM bot_inbox_events
          WHERE bot_id = ${botId} AND digested_at IS NULL AND room_id IS NOT NULL
          GROUP BY room_id
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly room_id: string; readonly cnt: number }>,
          ),
        ),
      ]);
      const pendingByRoom = new Map(pendingCounts.map((row) => [row.room_id, Number(row.cnt)]));
      return rooms
        .filter((room) => room.memberBotIds.includes(botId) || room.leadBotId === botId)
        .map((room): BotChannelDigest => ({
          roomId: room.id,
          slug: room.slug,
          name: room.name,
          projectName: room.projectId ? (projects.get(room.projectId) ?? null) : null,
          pendingInboxCount: pendingByRoom.get(room.id) ?? 0,
        }));
    });

    const isBotSessionBusy = Effect.fn("BotService.isBotSessionBusy")(function* (
      sessionThreadId: ThreadId | null,
    ) {
      if (sessionThreadId === null) return false;
      const shell = yield* threadManagement
        .getThreadShell(sessionThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return false;
      return (
        shell.activeRunId !== null ||
        shell.status === "running" ||
        shell.status === "queued" ||
        shell.status === "waiting" ||
        shell.status === "starting" ||
        shell.status === "preparing"
      );
    });

    const selectCandidatesForBot = Effect.fn("BotService.selectCandidatesForBot")(function* (
      bot: Bot,
      projectId: ProjectId,
      modelOverride?: ModelSelection | null,
    ) {
      const preferred = modelOverride ?? bot.modelSelection;
      const rawCandidates = [preferred, bot.modelSelection, ...bot.fallbackModelSelections];
      const deduped: Array<ModelSelection> = [];
      const seen = new Set<string>();
      for (const candidate of rawCandidates) {
        const key = `${candidate.instanceId}:${candidate.model}`;
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(candidate);
        }
      }
      // Put the first enabled provider instance at the front while keeping fallbacks in order.
      for (let i = 0; i < deduped.length; i += 1) {
        const candidate = deduped[i]!;
        const check = yield* threadManagement
          .assertProviderInstanceEnabled({
            projectId,
            commandId: CommandId.make(`bot-check:${bot.id}:${candidate.instanceId}`),
            instanceId: candidate.instanceId,
          })
          .pipe(Effect.result);
        if (check._tag === "Success") {
          return [candidate, ...deduped.filter((_, idx) => idx !== i)];
        }
      }
      return deduped;
    });

    const dispatchBotTurn = Effect.fn("BotService.dispatchBotTurn")(function* (input: {
      readonly botId: BotId;
      readonly roomId: BotRoomId | null;
      readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
      readonly userText?: string;
      readonly promptPrefix?: string;
      readonly modelOverride?: ModelSelection | null;
      readonly mode: "auto" | "steer" | "queue";
      readonly onlyIfIdle?: boolean;
    }) {
      const bot = yield* get(input.botId);
      if (bot === null || bot.archived) {
        return yield* botError("Bot not found or archived.", { botId: input.botId });
      }
      const nowDt = yield* nowDateTime;
      const now = DateTime.formatIso(nowDt);
      const nowMs = DateTime.toEpochMillis(nowDt);

      const activeRoom = input.roomId !== null ? yield* getRoom(input.roomId) : null;
      if (input.roomId !== null) {
        if (activeRoom === null || activeRoom.archived) {
          return yield* botError("Target channel not found or archived.", { botId: input.botId });
        }
        if (activeRoom.leadBotId !== bot.id && !activeRoom.memberBotIds.includes(bot.id)) {
          return yield* botError("Bot is no longer a member of the target channel.", {
            botId: input.botId,
          });
        }
      }

      if (input.onlyIfIdle === true) {
        const existingSessionThreadId =
          input.roomId === null
            ? bot.dmThreadId
            : yield* sql<{ readonly provider_thread_id: string }>`
                SELECT provider_thread_id FROM bot_room_sessions
                WHERE bot_id = ${bot.id} AND room_id = ${input.roomId}
              `.pipe(
                Effect.map((rs) => (rs[0] ? ThreadId.make(rs[0].provider_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              );
        if (yield* isBotSessionBusy(existingSessionThreadId)) {
          return { botThreadId: existingSessionThreadId, runId: null, skippedBusy: true as const };
        }
      }

      // Only bot-wide heartbeats inspect and consume inbox events across all channels equally.
      // DM turns consume DM inbox only; room turns consume only that room's inbox.
      const inboxScope: "all" | "dm" | BotRoomId =
        input.trigger === "heartbeat" ? "all" : input.roomId === null ? "dm" : input.roomId;
      const [pendingEvents, channels, ownedThreads] = yield* Effect.all([
        loadPendingInbox(bot.id, inboxScope),
        loadChannelsForBot(bot.id),
        listOwnedThreads(bot.id),
      ]);

      let recentRoomMessages: ReadonlyArray<BotRoomRecentMessage> | undefined = undefined;
      let activeRoomProjectName: string | null = null;
      if (activeRoom !== null) {
        const [roomMsgs, allBots, projects] = yield* Effect.all([
          listMessages({ roomId: activeRoom.id, limit: 16 }),
          sql<{ readonly bot_id: string; readonly handle: string; readonly name: string }>`
            SELECT bot_id, handle, name FROM bots
          `.pipe(
            Effect.orElseSucceed(
              () =>
                [] as ReadonlyArray<{
                  readonly bot_id: string;
                  readonly handle: string;
                  readonly name: string;
                }>,
            ),
          ),
          projectService.snapshot.pipe(
            Effect.map((snap) => new Map(snap.projects.map((p) => [p.id, p.title]))),
            Effect.orElseSucceed(() => new Map<ProjectId, string>()),
          ),
        ]);
        const botLabels = new Map(allBots.map((b) => [b.bot_id, `${b.name} (@${b.handle})`]));
        activeRoomProjectName = activeRoom.projectId
          ? (projects.get(activeRoom.projectId) ?? null)
          : null;
        recentRoomMessages = roomMsgs.messages
          .filter((m) => m.visibility === "visible" && (m.role === "user" || m.role === "bot"))
          .slice(-12)
          .map((m) => ({
            senderLabel:
              m.role === "user" ? "USER" : m.botId ? (botLabels.get(m.botId) ?? m.botId) : "Bot",
            text: m.text,
            createdAt: m.createdAt,
          }));
      }

      const prompt = buildBotTurnPrompt({
        bot,
        trigger: input.trigger,
        nowIso: now,
        lastUserMessageAt: bot.lastUserMessageAt,
        lastActivityAt: bot.lastActivityAt,
        ...(activeRoom !== null
          ? {
              activeRoom: {
                id: activeRoom.id,
                slug: activeRoom.slug,
                name: activeRoom.name,
                projectId: activeRoom.projectId,
                projectName: activeRoomProjectName,
              },
            }
          : {}),
        ...(recentRoomMessages === undefined ? {} : { recentRoomMessages }),
        channels,
        pendingEvents,
        ownedThreads,
        ...(input.userText === undefined ? {} : { userText: input.userText }),
        ...(input.promptPrefix === undefined ? {} : { promptPrefix: input.promptPrefix }),
      });

      const session = yield* ensureBotSessionThread(
        bot,
        input.roomId,
        input.modelOverride ?? bot.modelSelection,
      );

      // Deferred brainstorm context release: ONLY reset once the grace window has elapsed!
      const releaseAfterMs = session.contextReleaseAfter
        ? Date.parse(session.contextReleaseAfter)
        : Number.NaN;
      const shouldFreshContext =
        input.mode !== "steer" && Number.isFinite(releaseAfterMs) && nowMs >= releaseAfterMs;

      const deliveredEventIds = pendingEvents.map((e) => e.id);
      const pendingMeta: ActiveBotRunMeta = {
        botId: bot.id,
        botThreadId: session.threadId,
        roomId: input.roomId,
        trigger: input.trigger,
        deliveredEventIds,
        sentBotMessageCount: 0,
        durableSideEffectCount: 0,
      };
      yield* Ref.update(pendingSessionDispatches, (map) => {
        const next = new Map(map);
        next.set(session.threadId, pendingMeta);
        return next;
      });

      // Claim selected inbox rows BEFORE sending so concurrent sessions (e.g. room + DM heartbeat)
      // cannot pick up the same work; roll back the claim if dispatch fails.
      if (deliveredEventIds.length > 0) {
        yield* sql`
          UPDATE bot_inbox_events
          SET delivered_at = COALESCE(delivered_at, ${now}),
              delivery_attempts = delivery_attempts + 1
          WHERE ${sql.in("event_id", deliveredEventIds)}
        `.pipe(Effect.ignore);
      }

      const candidates = yield* selectCandidatesForBot(bot, session.projectId, input.modelOverride);
      let sendResult: ThreadManagementService.ThreadManagementSendResult | null = null;
      let lastError: unknown = null;

      for (const candidate of candidates) {
        const attempt = yield* threadManagement
          .sendToThread({
            projectId: session.projectId,
            commandId: CommandId.make(yield* makeId("bot-turn")),
            threadId: session.threadId,
            messageId: MessageId.make(yield* makeId("bot-turn-msg")),
            text: prompt,
            attachments: [],
            modelSelection: candidate,
            mode: input.mode,
            ...(shouldFreshContext ? { freshContext: true } : {}),
            createdBy:
              input.trigger === "user_message" || input.trigger === "room_mention"
                ? "user"
                : "system",
            creationSource: "server",
          })
          .pipe(Effect.result);
        if (attempt._tag === "Success") {
          sendResult = attempt.success;
          break;
        }
        lastError = attempt.failure;
      }

      if (sendResult === null) {
        if (deliveredEventIds.length > 0) {
          yield* sql`
            UPDATE bot_inbox_events
            SET delivered_at = NULL,
                delivery_attempts = MAX(0, delivery_attempts - 1)
            WHERE digested_at IS NULL AND ${sql.in("event_id", deliveredEventIds)}
          `.pipe(Effect.ignore);
        }
        yield* Ref.update(pendingSessionDispatches, (map) => {
          const next = new Map(map);
          next.delete(session.threadId);
          return next;
        });
        return yield* botError("Could not start bot turn with primary or fallback models.", {
          botId: bot.id,
          cause: lastError,
        });
      }

      if (shouldFreshContext && sendResult.delivery !== "steered") {
        if (input.roomId === null) {
          yield* sql`
            UPDATE bots
            SET dm_context_release_after = NULL,
                dm_last_released_at = ${now}
            WHERE bot_id = ${bot.id}
          `.pipe(Effect.ignore);
        } else {
          yield* sql`
            UPDATE bot_room_sessions
            SET context_release_after = NULL,
                last_released_at = ${now},
                updated_at = ${now}
            WHERE bot_id = ${bot.id} AND room_id = ${input.roomId}
          `.pipe(Effect.ignore);
        }
      }

      const promotedMeta = yield* Ref.modify(pendingSessionDispatches, (map) => {
        const found = map.get(session.threadId);
        if (found === undefined) return [null, map] as const;
        const next = new Map(map);
        next.delete(session.threadId);
        return [found, next] as const;
      });
      if (promotedMeta !== null) {
        yield* Ref.update(activeRuns, (map) => {
          const next = new Map(map);
          const existingMeta = next.get(sendResult.run.id);
          if (existingMeta !== undefined) {
            next.set(sendResult.run.id, {
              ...existingMeta,
              trigger:
                existingMeta.trigger === "user_message" ||
                promotedMeta.trigger === "user_message" ||
                existingMeta.trigger === "room_mention" ||
                promotedMeta.trigger === "room_mention"
                  ? input.roomId !== null
                    ? "room_mention"
                    : "user_message"
                  : promotedMeta.trigger,
              deliveredEventIds: Array.from(
                new Set([...existingMeta.deliveredEventIds, ...promotedMeta.deliveredEventIds]),
              ),
              sentBotMessageCount:
                existingMeta.sentBotMessageCount + promotedMeta.sentBotMessageCount,
              durableSideEffectCount:
                existingMeta.durableSideEffectCount + promotedMeta.durableSideEffectCount,
            });
          } else {
            next.set(sendResult.run.id, promotedMeta);
          }
          return next;
        });
      }
      yield* notifyListChanged;

      return {
        botThreadId: session.threadId,
        runId: sendResult.run.id,
        skippedBusy: false as const,
      };
    }, dispatchTurnPermit.withPermits(1));

    const sendMessage: BotService["Service"]["sendMessage"] = Effect.fn("BotService.sendMessage")(
      function* (input) {
        const now = yield* nowIso;

        // Case 1: Room message (parses @handle mentions, wakes ONLY mentioned bots or room leadBot).
        if (input.roomId !== undefined) {
          const room = yield* getRoom(input.roomId);
          if (room === null || room.archived) {
            return yield* botError("Room not found.");
          }
          // Human message resets bot-to-bot mention hop counter and marks room read!
          yield* sql`
            UPDATE bot_rooms
            SET mention_hop_count = 0, last_read_at = ${now}, updated_at = ${now}
            WHERE room_id = ${room.id}
          `.pipe(Effect.ignore);

          const message = yield* insertMessage({
            botId: null,
            roomId: room.id,
            role: "user",
            visibility: "visible",
            kind: "user_message",
            text: input.text,
          });

          const activeBotRows = yield* sql<{ readonly bot_id: string; readonly handle: string }>`
            SELECT bot_id, handle FROM bots WHERE archived = 0
          `.pipe(Effect.mapError(mapUnknownBotError("Could not resolve room mentions.")));
          const byHandle = new Map(
            activeBotRows.map((b) => [b.handle.toLowerCase(), BotId.make(b.bot_id)]),
          );
          const mentionedHandles = parseBotMentions(input.text, new Set(byHandle.keys()));
          const targetBotIds: Array<BotId> = [];
          for (const handle of mentionedHandles) {
            const bid = byHandle.get(handle);
            if (bid !== undefined) targetBotIds.push(bid);
          }
          if (
            targetBotIds.length === 0 &&
            room.leadBotId !== null &&
            activeBotRows.some((b) => b.bot_id === room.leadBotId)
          ) {
            targetBotIds.push(room.leadBotId);
          }

          const wokeBotIds: Array<BotId> = [];
          for (const targetBotId of targetBotIds) {
            // A human explicitly @mentioning a bot in a channel invites it into the channel.
            yield* sql`
              INSERT OR IGNORE INTO bot_room_members (room_id, bot_id, joined_at)
              VALUES (${room.id}, ${targetBotId}, ${now})
            `.pipe(Effect.ignore);
            yield* sql`
              UPDATE bots SET last_user_message_at = ${now}, updated_at = ${now} WHERE bot_id = ${targetBotId}
            `.pipe(Effect.ignore);
            const dispatched = yield* dispatchBotTurn({
              botId: targetBotId,
              roomId: room.id,
              trigger: "room_mention",
              userText: input.text,
              mode: "auto",
            }).pipe(Effect.result);
            if (dispatched._tag === "Success") {
              wokeBotIds.push(targetBotId);
            } else {
              yield* Effect.logWarning("Bot room mention dispatch failed", {
                botId: targetBotId,
                roomId: room.id,
                error: dispatched.failure.message,
                cause: String(dispatched.failure.cause ?? ""),
              });
            }
          }
          return { message, wokeBotIds };
        }

        // Case 2: 1-on-1 Bot DM.
        if (input.botId === undefined) {
          return yield* botError("Either botId or roomId is required to send a message.");
        }
        const existing = yield* getBotRow(input.botId);
        if (existing === null || existing.archived === 1) {
          return yield* botError("Bot not found.", { botId: input.botId });
        }

        const message = yield* insertMessage({
          botId: input.botId,
          roomId: null,
          role: "user",
          visibility: "visible",
          kind: "user_message",
          text: input.text,
        });
        yield* sql`
          UPDATE bots
          SET last_user_message_at = ${now}, last_read_at = ${now}, updated_at = ${now}
          WHERE bot_id = ${input.botId}
        `.pipe(
          Effect.mapError(mapUnknownBotError("Could not update bot DM activity.", input.botId)),
        );
        yield* notifyListChanged;

        yield* dispatchBotTurn({
          botId: input.botId,
          roomId: null,
          trigger: "user_message",
          userText: input.text,
          mode: "auto",
        });

        return { message, wokeBotIds: [input.botId] };
      },
    );

    const recordBotMessage: BotService["Service"]["recordBotMessage"] = Effect.fn(
      "BotService.recordBotMessage",
    )(function* (input) {
      if (input.actionRef != null) {
        const ref = input.actionRef;
        const assignment = yield* getAssignmentRow(ref.threadId);
        if (assignment === null || assignment.bot_id !== input.botId) {
          return yield* botError("actionRef must reference a thread owned by this bot.", {
            botId: input.botId,
          });
        }
        const records = yield* threadManagement
          .getThreadRecords(ref.threadId, ["turnItems", "runtimeRequests"])
          .pipe(Effect.orElseSucceed(() => null));
        if (records === null) {
          return yield* botError("Could not load target thread records to validate actionRef.", {
            botId: input.botId,
          });
        }
        const exists =
          ref.kind === "secret_request"
            ? records.turnItems.some(
                (item) =>
                  item.id === ref.itemId &&
                  item.type === "secret_request" &&
                  item.secretStatus === "pending",
              )
            : ref.kind === "email_request"
              ? records.turnItems.some(
                  (item) =>
                    item.id === ref.itemId &&
                    item.type === "email_request" &&
                    (item.emailStatus === "pending" || item.status === "waiting"),
                )
              : ref.kind === "question"
                ? records.runtimeRequests.some(
                    (req) =>
                      req.id === ref.itemId &&
                      req.status === "pending" &&
                      req.kind === "user_input",
                  )
                : records.runtimeRequests.some(
                    (req) =>
                      req.id === ref.itemId &&
                      req.status === "pending" &&
                      req.kind !== "user_input",
                  );
        if (!exists) {
          return yield* botError(
            "actionRef must reference an active pending request on the owned thread.",
            { botId: input.botId },
          );
        }
      }

      const roomId = input.roomId ?? null;
      let targetRoomLeadId: string | null = null;
      if (roomId !== null) {
        const room = yield* getRoomRow(roomId);
        if (room === null || room.archived === 1) {
          return yield* botError("Target room not found.", { botId: input.botId });
        }
        targetRoomLeadId = room.lead_bot_id;
        if (room.lead_bot_id !== input.botId) {
          const memberRows = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bot_room_members WHERE room_id = ${roomId} AND bot_id = ${input.botId}
          `.pipe(
            Effect.mapError(mapUnknownBotError("Could not verify room membership.", input.botId)),
          );
          if (memberRows.length === 0) {
            return yield* botError("This bot is not a member of the target room.", {
              botId: input.botId,
            });
          }
        }
      }

      const message = yield* insertMessage({
        botId: input.botId,
        roomId,
        role: "bot",
        visibility: "visible",
        kind: "bot_message",
        text: input.text,
        runId: input.runId ?? null,
        threadId: input.threadId ?? input.actionRef?.threadId ?? null,
        actionRef: input.actionRef ?? null,
      });

      const matchesRunMeta = (runId: RunId | null, meta: ActiveBotRunMeta) => {
        if (meta.botId !== input.botId) return false;
        if (input.runId) return runId === input.runId;
        if (input.botThreadId) return meta.botThreadId === input.botThreadId;
        return meta.roomId === roomId;
      };
      yield* Ref.update(activeRuns, (map) => {
        const next = new Map(map);
        for (const [runId, meta] of next) {
          if (matchesRunMeta(runId, meta)) {
            next.set(runId, {
              ...meta,
              sentBotMessageCount: meta.sentBotMessageCount + 1,
              durableSideEffectCount: meta.durableSideEffectCount + 1,
            });
          }
        }
        return next;
      });
      yield* Ref.update(pendingSessionDispatches, (map) => {
        const next = new Map(map);
        for (const [threadId, meta] of next) {
          if (matchesRunMeta(null, meta)) {
            next.set(threadId, {
              ...meta,
              sentBotMessageCount: meta.sentBotMessageCount + 1,
              durableSideEffectCount: meta.durableSideEffectCount + 1,
            });
          }
        }
        return next;
      });

      // Bot-to-bot @mentions inside a room (strictly scoped to room members and capped atomically at BOT_MAX_MENTION_HOPS = 3).
      if (roomId !== null) {
        const activeBots = yield* sql<{ readonly bot_id: string; readonly handle: string }>`
          SELECT b.bot_id, b.handle
          FROM bots b
          WHERE b.archived = 0
            AND b.bot_id != ${input.botId}
            AND (
              b.bot_id = ${targetRoomLeadId}
              OR EXISTS (
                SELECT 1 FROM bot_room_members m
                WHERE m.room_id = ${roomId} AND m.bot_id = b.bot_id
              )
            )
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly bot_id: string; readonly handle: string }>,
          ),
        );
        const byHandle = new Map(
          activeBots.map((b) => [b.handle.toLowerCase(), BotId.make(b.bot_id)]),
        );
        const mentionedHandles = parseBotMentions(input.text, new Set(byHandle.keys()));
        if (mentionedHandles.length > 0) {
          const claimed = yield* sql<{ readonly mention_hop_count: number }>`
            UPDATE bot_rooms
            SET mention_hop_count = mention_hop_count + 1
            WHERE room_id = ${roomId} AND mention_hop_count < ${BOT_MAX_MENTION_HOPS}
            RETURNING mention_hop_count
          `.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly mention_hop_count: number }>),
          );
          if (claimed.length > 0) {
            for (const handle of mentionedHandles) {
              const peerId = byHandle.get(handle);
              if (peerId !== undefined) {
                yield* dispatchBotTurn({
                  botId: peerId,
                  roomId,
                  trigger: "room_mention",
                  userText: input.text,
                  mode: "auto",
                }).pipe(Effect.ignore);
              }
            }
          }
        }
      }

      return message;
    });

    const recordThreadDispatch: BotService["Service"]["recordThreadDispatch"] = Effect.fn(
      "BotService.recordThreadDispatch",
    )(function* (input) {
      const roomId = input.roomId ?? null;
      const botRow = yield* getBotRow(input.botId);
      const graceMinutes =
        botRow?.context_release_grace_minutes ?? BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES;
      const nowDt = yield* nowDateTime;
      const releaseAfter = DateTime.formatIso(
        DateTime.addDuration(nowDt, Duration.minutes(graceMinutes)),
      );

      if (input.releaseContext) {
        if (roomId === null) {
          yield* sql`
            UPDATE bots SET dm_context_release_after = ${releaseAfter} WHERE bot_id = ${input.botId}
          `.pipe(Effect.ignore);
        } else {
          yield* sql`
            UPDATE bot_room_sessions
            SET context_release_after = ${releaseAfter}
            WHERE bot_id = ${input.botId} AND room_id = ${roomId}
          `.pipe(Effect.ignore);
        }
      }

      const lifetimePart =
        input.lifetimeMinutes != null ? ` · ${input.lifetimeMinutes}m lifetime` : "";
      const releasePart = input.releaseContext
        ? graceMinutes > 0
          ? ` · context releases after ${graceMinutes}m idle`
          : " · released project context"
        : "";
      const message = yield* insertMessage({
        botId: input.botId,
        roomId,
        role: "system",
        visibility: "monologue",
        kind: "thread_dispatch",
        text: `Dispatched "${input.title}"${lifetimePart}${releasePart}`,
        runId: input.runId ?? null,
        threadId: input.threadId,
      });

      const matchesDispatchRunMeta = (runId: RunId | null, meta: ActiveBotRunMeta) => {
        if (meta.botId !== input.botId) return false;
        if (input.runId) return runId === input.runId;
        if (input.botThreadId) return meta.botThreadId === input.botThreadId;
        return meta.roomId === roomId;
      };
      yield* Ref.update(activeRuns, (map) => {
        const next = new Map(map);
        for (const [runId, meta] of next) {
          if (matchesDispatchRunMeta(runId, meta)) {
            next.set(runId, { ...meta, durableSideEffectCount: meta.durableSideEffectCount + 1 });
          }
        }
        return next;
      });
      yield* Ref.update(pendingSessionDispatches, (map) => {
        const next = new Map(map);
        for (const [threadId, meta] of next) {
          if (matchesDispatchRunMeta(null, meta)) {
            next.set(threadId, {
              ...meta,
              durableSideEffectCount: meta.durableSideEffectCount + 1,
            });
          }
        }
        return next;
      });
      yield* notifyListChanged;
      return message;
    });

    const declineOwnedThreadRequest: BotService["Service"]["declineOwnedThreadRequest"] = Effect.fn(
      "BotService.declineOwnedThreadRequest",
    )(function* (input) {
      const assignment = yield* getAssignmentRow(input.threadId);
      if (assignment === null || assignment.bot_id !== input.botId) {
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
          .pipe(
            Effect.mapError(
              mapUnknownBotError("Could not decline secret request on owned thread.", input.botId),
            ),
          );
        return { declined: true as const };
      }
      if (input.kind === "email_request") {
        if (emailRequests._tag === "None") {
          return yield* botError("Email requests service is unavailable.", { botId: input.botId });
        }
        const turnItemId = TurnItemId.make(input.itemId);
        const records = yield* threadManagement
          .getThreadRecords(input.threadId, ["turnItems"], {
            turnItemTypes: ["email_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.mapError(
              mapUnknownBotError("Could not load email draft on owned thread.", input.botId),
            ),
          );
        const emailItem = records.turnItems.find(
          (candidate) => candidate.type === "email_request" && candidate.id === turnItemId,
        );
        const baseRevision =
          emailItem?.type === "email_request" ? (emailItem.draftRevision ?? 1) : 1;
        yield* emailRequests.value
          .answer({
            threadId: input.threadId,
            turnItemId,
            baseRevision,
            answer: { type: "discard" },
          })
          .pipe(
            Effect.mapError(
              mapUnknownBotError("Could not discard email draft on owned thread.", input.botId),
            ),
          );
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
        .pipe(
          Effect.mapError(
            mapUnknownBotError("Could not decline approval request on owned thread.", input.botId),
          ),
        );
      return { declined: true as const };
    });

    const listInbox: BotService["Service"]["listInbox"] = Effect.fn("BotService.listInbox")(
      function* (input) {
        const limit = input.limit ?? 50;
        const query = input.includeDigested
          ? input.roomId !== undefined && input.roomId !== null
            ? sql<BotInboxRow>`
                SELECT * FROM bot_inbox_events
                WHERE bot_id = ${input.botId} AND room_id = ${input.roomId}
                ORDER BY created_at DESC LIMIT ${limit}
              `
            : sql<BotInboxRow>`
                SELECT * FROM bot_inbox_events
                WHERE bot_id = ${input.botId}
                ORDER BY created_at DESC LIMIT ${limit}
              `
          : input.roomId !== undefined && input.roomId !== null
            ? sql<BotInboxRow>`
                SELECT * FROM bot_inbox_events
                WHERE bot_id = ${input.botId} AND room_id = ${input.roomId} AND digested_at IS NULL
                ORDER BY created_at DESC LIMIT ${limit}
              `
            : sql<BotInboxRow>`
                SELECT * FROM bot_inbox_events
                WHERE bot_id = ${input.botId} AND digested_at IS NULL
                ORDER BY created_at DESC LIMIT ${limit}
              `;
        const rows = yield* query.pipe(
          Effect.mapError(mapUnknownBotError("Could not load bot inbox.", input.botId)),
        );
        return {
          botId: input.botId,
          events: rows.map(decodeInboxRow),
        };
      },
    );

    const pushEventInternal = Effect.fn("BotService.pushEventInternal")(function* (
      input: BotPushEventInput & {
        readonly dedupeKey?: string;
        readonly retryWakeOnDuplicate?: boolean;
        readonly isHeartbeat?: boolean;
      },
    ) {
      const botRow = yield* getBotRow(input.botId);
      if (botRow === null || botRow.archived === 1) {
        return yield* botError("Bot not found.", { botId: input.botId });
      }
      const source = input.source ?? "manual";
      const urgency = input.urgency ?? "silent";
      const roomId = input.roomId ?? null;
      const dedupeKey = input.dedupeKey ?? null;
      const isHeartbeat = input.isHeartbeat === true && roomId === null;

      let event: BotInboxEvent | null = null;
      if (dedupeKey !== null) {
        const existingRows = yield* sql<BotInboxRow>`
          SELECT * FROM bot_inbox_events
          WHERE bot_id = ${input.botId} AND dedupe_key = ${dedupeKey} AND digested_at IS NULL
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotInboxRow>));
        if (existingRows[0] !== undefined) {
          event = decodeInboxRow(existingRows[0]);
          if (input.retryWakeOnDuplicate !== true || existingRows[0].delivered_at !== null) {
            return {
              event,
              wokeBot: false,
              wakeAttemptedFailed: false,
            };
          }
        }
      }

      if (event === null) {
        const eventId = BotEventId.make(yield* makeId("botevt"));
        const createdAt = yield* nowIso;
        const modelOverrideJson =
          input.modelOverride != null
            ? yield* encodeModelSelectionJson(input.modelOverride).pipe(
                Effect.orElseSucceed(() => null),
              )
            : null;

        yield* sql`
          INSERT INTO bot_inbox_events (
            event_id, bot_id, room_id, source, urgency, thread_id, project_id,
            title, body, event_stream_id, model_override_json, dedupe_key, is_heartbeat,
            created_at, delivered_at, digested_at
          ) VALUES (
            ${eventId}, ${input.botId}, ${roomId}, ${source}, ${urgency},
            ${input.threadId ?? null}, ${input.projectId ?? null},
            ${input.title}, ${input.body}, ${input.eventStreamId ?? null},
            ${modelOverrideJson}, ${dedupeKey}, ${isHeartbeat ? 1 : 0},
            ${createdAt}, NULL, NULL
          )
        `.pipe(
          Effect.mapError(mapUnknownBotError("Could not store bot inbox event.", input.botId)),
        );

        event = {
          id: eventId,
          botId: input.botId,
          roomId,
          source,
          urgency,
          threadId: input.threadId ?? null,
          projectId: input.projectId ?? null,
          title: input.title,
          body: input.body,
          eventStreamId: input.eventStreamId ?? null,
          createdAt,
          deliveredAt: null,
          digestedAt: null,
        };
        yield* notifyListChanged;
      }

      let wokeBot = false;
      let wakeAttemptedFailed = false;
      if (urgency === "interrupt" || urgency === "when_idle") {
        const targetSessionThreadId =
          roomId === null
            ? botRow.dm_thread_id
              ? ThreadId.make(botRow.dm_thread_id)
              : null
            : yield* sql<{ readonly provider_thread_id: string }>`
                SELECT provider_thread_id FROM bot_room_sessions
                WHERE bot_id = ${input.botId} AND room_id = ${roomId}
              `.pipe(
                Effect.map((rs) => (rs[0] ? ThreadId.make(rs[0].provider_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              );
        const busy = yield* isBotSessionBusy(targetSessionThreadId);
        const trigger = isHeartbeat ? "heartbeat" : "urgent_event";

        if (urgency === "interrupt") {
          const primaryMode = busy ? "steer" : "auto";
          const wake = yield* dispatchBotTurn({
            botId: input.botId,
            roomId,
            trigger,
            ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
            mode: primaryMode,
          }).pipe(Effect.result);
          if (wake._tag === "Success") {
            wokeBot = true;
          } else if (primaryMode === "steer") {
            const fallback = yield* dispatchBotTurn({
              botId: input.botId,
              roomId,
              trigger,
              ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
              mode: "auto",
            }).pipe(Effect.result);
            wokeBot = fallback._tag === "Success";
          }
          if (!wokeBot) wakeAttemptedFailed = true;
        } else {
          const wake = yield* dispatchBotTurn({
            botId: input.botId,
            roomId,
            trigger,
            ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
            mode: "queue",
            onlyIfIdle: true,
          }).pipe(Effect.result);
          if (wake._tag === "Success") {
            wokeBot = !wake.success.skippedBusy;
          } else {
            wakeAttemptedFailed = true;
          }
        }
      }

      return { event, wokeBot, wakeAttemptedFailed };
    });

    const pushEvent: BotService["Service"]["pushEvent"] = Effect.fn("BotService.pushEvent")(
      function* (input) {
        const { event, wokeBot } = yield* pushEventInternal(input);
        return { event, wokeBot };
      },
    );

    const notifyBotFromThread: BotService["Service"]["notifyBotFromThread"] = Effect.fn(
      "BotService.notifyBotFromThread",
    )(function* (input) {
      const assignment = yield* getAssignmentRow(input.threadId);
      if (assignment === null) return { delivered: false, botId: null };
      const botId = BotId.make(assignment.bot_id);
      const shell = yield* threadManagement
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const threadTitle = shell?.title ?? "Worker thread";
      const source = yield* eventBus
        .ensureThreadSource({
          threadId: input.threadId,
          botId,
          title: threadTitle,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (source === null || !source.enabled) {
        return { delivered: false, botId: source === null ? null : botId };
      }
      yield* seedBotOwnedThreadListenerOnce(botId);
      const emitted = yield* eventBus
        .emit({
          sourceId: source.id,
          eventType: "thread.update",
          scope: { kind: "bot", botId },
          urgency: input.urgency,
          title: input.title ?? (shell ? `Update from "${shell.title}"` : "Thread status update"),
          payload: {
            body: input.message,
          },
        })
        .pipe(Effect.mapError(mapUnknownBotError("Could not emit worker thread update.", botId)));
      const deliveryCount = yield* eventBus
        .countEventDeliveries(emitted.event.id)
        .pipe(Effect.orElseSucceed(() => 0));
      return { delivered: deliveryCount > 0, botId };
    });

    const buildWorkerContextForThread: BotService["Service"]["buildWorkerContextForThread"] =
      Effect.fn("BotService.buildWorkerContextForThread")(function* (threadId) {
        const assignment = yield* getAssignmentRow(threadId);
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

    const extractStage1Episode = Effect.fn("BotService.extractStage1Episode")(function* (
      bot: Bot,
      extractionInput: Parameters<typeof buildFallbackEpisodeCard>[0],
    ) {
      const foldingSelection = bot.foldingModelSelection ?? bot.modelSelection;
      if (textGenerators._tag === "Some") {
        const runner = yield* textGenerators.value.runner(foldingSelection.instanceId);
        if (runner !== undefined) {
          const generated = yield* runner({
            operation: "generateThreadTitle",
            cwd: ".",
            modelSelection: foldingSelection,
            prompt: buildStage1ExtractionPrompt(extractionInput),
            outputSchema: Stage1JsonSchema,
          }).pipe(Effect.result);
          if (generated._tag === "Success") {
            return {
              threadId: extractionInput.threadId,
              threadTitle: extractionInput.threadTitle,
              projectName: extractionInput.projectName,
              occurredDate: extractionInput.occurredDate,
              userAndDynamic: generated.success.userAndDynamic,
              frictionAndAnnoyances: generated.success.frictionAndAnnoyances,
              unfinishedBusiness: generated.success.unfinishedBusiness,
              episodeSummary: generated.success.episodeSummary,
            } satisfies Stage1EpisodeCard;
          }
        }
      }
      return buildFallbackEpisodeCard(extractionInput);
    });

    const reflectNow: BotService["Service"]["reflectNow"] = Effect.fn("BotService.reflectNow")(
      function* (input) {
        const bot = yield* get(input.botId);
        if (bot === null || bot.archived) {
          return yield* botError("Bot not found or archived.", { botId: input.botId });
        }

        const assignments = yield* sql<BotAssignmentRow>`
          SELECT * FROM bot_thread_assignments WHERE bot_id = ${bot.id} ORDER BY assigned_at ASC
        `.pipe(Effect.mapError(mapUnknownBotError("Could not load bot assignments.", bot.id)));

        const projects = yield* projectService.snapshot.pipe(
          Effect.map((snap) => new Map(snap.projects.map((p) => [p.id, p.title]))),
          Effect.orElseSucceed(() => new Map<ProjectId, string>()),
        );

        const episodes: Array<Stage1EpisodeCard> = [];
        const foldedMarks: Array<{
          readonly threadId: ThreadId;
          readonly ordinal: number;
          readonly episodeSummary: string;
        }> = [];

        for (const assignment of assignments) {
          if (episodes.length >= MAX_THREADS_PER_REFLECTION) break;
          const threadId = ThreadId.make(assignment.thread_id);
          const records = yield* threadManagement
            .getThreadRecords(threadId, ["runs", "messages", "turnItems"])
            .pipe(Effect.orElseSucceed(() => null));
          if (records === null) continue;

          const completedRuns = records.runs.filter((run) => run.status === "completed");
          const latestOrdinal = completedRuns.reduce(
            (max, run) => (run.ordinal > max ? run.ordinal : max),
            0,
          );
          if (latestOrdinal <= assignment.last_folded_run_ordinal) continue;

          const shell = yield* threadManagement
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const messages: Array<Stage1ThreadMessage> = [];
          const frictionSignals: Array<Stage1FrictionSignal> = [];
          for (const msg of records.messages) {
            if (msg.role === "user" || msg.role === "assistant") {
              messages.push({
                role: msg.role,
                text: msg.text,
                createdAt: DateTime.formatIso(msg.createdAt),
              });
            }
          }
          for (const item of records.turnItems) {
            if (item.type === "error") {
              frictionSignals.push({ kind: "error", detail: item.failure.message });
            } else if (item.type === "command_execution" && item.status === "failed") {
              frictionSignals.push({
                kind: "command_failure",
                detail: item.input || "Command failed",
              });
            }
          }

          const latestCompleted = completedRuns[completedRuns.length - 1];
          const ts =
            latestCompleted?.completedAt ??
            latestCompleted?.startedAt ??
            latestCompleted?.requestedAt;
          const occurredDate = ts
            ? toIsoDateString(DateTime.formatIso(ts))
            : toIsoDateString(yield* nowIso);
          const timingSummary = formatThreadTimingSummary(assignment);

          const card = yield* extractStage1Episode(bot, {
            botName: bot.name,
            threadId,
            threadTitle: shell?.title ?? threadId,
            projectName: shell ? (projects.get(shell.projectId) ?? null) : null,
            outcome: shell?.settledAt ? "settled" : assignment.expired_at ? "expired" : "completed",
            occurredDate,
            ...(timingSummary === undefined ? {} : { timingSummary }),
            messages,
            frictionSignals,
          });
          episodes.push(card);
          foldedMarks.push({
            threadId,
            ordinal: latestOrdinal,
            episodeSummary: card.episodeSummary.slice(0, 500),
          });
        }

        // Exclude brainstorming chat prior to each channel's explicit last_released_at watermark (no text matching).
        const botRowForCutoff = yield* getBotRow(bot.id).pipe(Effect.orElseSucceed(() => null));
        const dmLastReleasedAt = botRowForCutoff?.dm_last_released_at ?? null;
        const lastReflIso = bot.lastReflectionAt ?? "1970-01-01T00:00:00.000Z";
        const dmCutoffIso =
          dmLastReleasedAt !== null && dmLastReleasedAt > lastReflIso
            ? dmLastReleasedAt
            : lastReflIso;
        const roomReleaseRows = yield* sql<{
          readonly room_id: string;
          readonly last_released_at: string | null;
        }>`
          SELECT room_id, last_released_at FROM bot_room_sessions WHERE bot_id = ${bot.id}
        `.pipe(
          Effect.orElseSucceed(
            () =>
              [] as ReadonlyArray<{
                readonly room_id: string;
                readonly last_released_at: string | null;
              }>,
          ),
        );
        const roomCutoffById = new Map<string, string>();
        for (const r of roomReleaseRows) {
          if (r.last_released_at !== null && r.last_released_at > lastReflIso) {
            roomCutoffById.set(r.room_id, r.last_released_at);
          }
        }

        const recentChatCandidates = yield* sql<BotMessageRow>`
          SELECT * FROM bot_messages
          WHERE (
              (bot_id = ${bot.id} AND room_id IS NULL)
              OR (
                room_id IN (
                  SELECT room_id FROM bot_rooms WHERE archived = 0 AND lead_bot_id = ${bot.id}
                  UNION
                  SELECT m.room_id FROM bot_room_members m
                  INNER JOIN bot_rooms r ON r.room_id = m.room_id
                  WHERE m.bot_id = ${bot.id} AND r.archived = 0
                )
              )
            )
            AND visibility = 'visible'
            AND kind IN ('user_message', 'bot_message')
            AND created_at > ${lastReflIso}
          ORDER BY created_at DESC
          LIMIT 60
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotMessageRow>));
        const recentChatRows = recentChatCandidates
          .filter((msg) => {
            const cutoff =
              msg.room_id === null ? dmCutoffIso : (roomCutoffById.get(msg.room_id) ?? lastReflIso);
            return msg.created_at > cutoff;
          })
          .slice(0, 20);
        const botNamesForExcerpt = yield* sql<{ readonly bot_id: string; readonly name: string }>`
          SELECT bot_id, name FROM bots
        `.pipe(
          Effect.map((rows) => new Map(rows.map((r) => [r.bot_id, r.name]))),
          Effect.orElseSucceed(() => new Map<string, string>()),
        );
        const recentChatExcerpt = [...recentChatRows]
          .reverse()
          .map((row) => {
            const speaker =
              row.role === "user"
                ? "USER"
                : row.bot_id
                  ? (botNamesForExcerpt.get(row.bot_id) ?? row.bot_id)
                  : bot.name;
            return `${speaker}: ${row.text.slice(0, 400)}`;
          })
          .join("\n");

        const memoryUpdatedAtSnapshot = bot.memory.updatedAt;
        const now = yield* nowIso;
        if (episodes.length === 0 && recentChatRows.length < 2) {
          yield* sql`
            UPDATE bots SET last_reflection_at = ${now}, updated_at = ${now} WHERE bot_id = ${bot.id}
          `.pipe(Effect.ignore);
          yield* notifyListChanged;
          const refreshed = (yield* get(bot.id)) ?? bot;
          return { botId: bot.id, foldedThreadCount: 0, bot: refreshed };
        }

        let nextMemory = mergeEpisodesIntoMemoryDeterministically(bot.memory, episodes);
        if (textGenerators._tag === "Some") {
          const runner = yield* textGenerators.value.runner(bot.modelSelection.instanceId);
          if (runner !== undefined) {
            const generated = yield* runner({
              operation: "generateThreadTitle",
              cwd: ".",
              modelSelection: bot.modelSelection,
              prompt: buildStage2ReflectionPrompt({
                bot,
                episodes,
                ...(recentChatExcerpt ? { recentChatExcerpt } : {}),
                nowDate: toIsoDateString(now),
              }),
              outputSchema: Stage2JsonSchema,
            }).pipe(Effect.result);
            if (generated._tag === "Success") {
              nextMemory = {
                coreMemory: capMemorySection(generated.success.coreMemory),
                openItches: capMemorySection(generated.success.openItches),
                recentJournal: capMemorySection(generated.success.recentJournal),
                threadIndex: capMemorySection(generated.success.threadIndex),
              };
            }
          }
        }

        // Concurrency-safe memory save under mutationPermit preserving concurrent settlement index lines & edits.
        yield* mutationPermit
          .withPermits(1)(
            sql.withTransaction(
              Effect.gen(function* () {
                const latestRow = yield* getBotRow(bot.id);
                let finalMemory = nextMemory;
                if (latestRow !== null) {
                  const latestIndexLines = latestRow.memory_thread_index
                    .split("\n")
                    .map((l) => l.trim())
                    .filter(Boolean);
                  const extraIndexLines = latestIndexLines.filter((line) => {
                    const m = /\[thread:([^\]]+)\]/.exec(line);
                    return m
                      ? !nextMemory.threadIndex.includes(m[0])
                      : !nextMemory.threadIndex.includes(line);
                  });
                  const mergedThreadIndex =
                    extraIndexLines.length > 0
                      ? capMemorySection(
                          [...extraIndexLines, nextMemory.threadIndex.trim()]
                            .filter(Boolean)
                            .join("\n"),
                        )
                      : nextMemory.threadIndex;

                  if (latestRow.memory_updated_at !== memoryUpdatedAtSnapshot) {
                    const concurrentMemory: BotMemory = {
                      coreMemory: latestRow.memory_core,
                      openItches: latestRow.memory_itches,
                      recentJournal: latestRow.memory_journal,
                      threadIndex: latestRow.memory_thread_index,
                      updatedAt: latestRow.memory_updated_at,
                    };
                    finalMemory = {
                      ...mergeEpisodesIntoMemoryDeterministically(concurrentMemory, episodes),
                      threadIndex: mergedThreadIndex,
                    };
                  } else {
                    finalMemory = { ...nextMemory, threadIndex: mergedThreadIndex };
                  }
                }

                yield* sql`
                UPDATE bots
                SET memory_core = ${finalMemory.coreMemory},
                    memory_itches = ${finalMemory.openItches},
                    memory_journal = ${finalMemory.recentJournal},
                    memory_thread_index = ${finalMemory.threadIndex},
                    memory_updated_at = ${now},
                    last_reflection_at = ${now},
                    updated_at = ${now}
                WHERE bot_id = ${bot.id}
              `;
                for (const mark of foldedMarks) {
                  yield* sql`
                  UPDATE bot_thread_assignments
                  SET last_folded_run_ordinal = ${mark.ordinal},
                      last_folded_at = ${now},
                      episode_summary = ${mark.episodeSummary}
                  WHERE thread_id = ${mark.threadId} AND bot_id = ${bot.id}
                `;
                }
              }),
            ),
          )
          .pipe(Effect.mapError(mapUnknownBotError("Could not save reflected memory.", bot.id)));

        yield* notifyListChanged;
        const refreshed = (yield* get(bot.id)) ?? bot;
        return { botId: bot.id, foldedThreadCount: episodes.length, bot: refreshed };
      },
    );

    const handleTerminalBotRun = Effect.fn("BotService.handleTerminalBotRun")(function* (
      runId: RunId,
      threadId: ThreadId,
      status: string,
    ) {
      let meta = yield* Ref.modify(activeRuns, (map) => {
        const found = map.get(runId);
        if (found === undefined) return [undefined, map] as const;
        const next = new Map(map);
        next.delete(runId);
        return [found, next] as const;
      });
      if (meta === undefined) {
        meta = yield* Ref.modify(pendingSessionDispatches, (map) => {
          const found = map.get(threadId);
          if (found === undefined) return [undefined, map] as const;
          const next = new Map(map);
          next.delete(threadId);
          return [found, next] as const;
        });
      }
      if (meta === undefined) return;
      yield* notifyListChanged;

      const now = yield* nowIso;
      if (status === "completed" && meta.deliveredEventIds.length > 0) {
        yield* sql`
          UPDATE bot_inbox_events
          SET digested_at = COALESCE(digested_at, ${now})
          WHERE ${sql.in("event_id", meta.deliveredEventIds)}
        `.pipe(Effect.ignore);
        yield* notifyListChanged;
      } else if (status !== "completed" && meta.deliveredEventIds.length > 0) {
        // Release undigested events back to undelivered so a failed or interrupted turn never strands them.
        yield* sql`
          UPDATE bot_inbox_events
          SET delivered_at = NULL
          WHERE digested_at IS NULL AND ${sql.in("event_id", meta.deliveredEventIds)}
        `.pipe(Effect.ignore);
        yield* notifyListChanged;
      }

      const records = yield* threadManagement
        .getThreadRecords(threadId, ["messages"])
        .pipe(Effect.orElseSucceed(() => null));
      const assistantProse =
        records?.messages
          .filter(
            (msg) => msg.role === "assistant" && msg.runId === runId && msg.text.trim().length > 0,
          )
          .map((msg) => msg.text.trim())
          .join("\n\n") ?? "";

      if (
        status === "completed" &&
        meta.trigger === "heartbeat" &&
        meta.sentBotMessageCount === 0 &&
        meta.durableSideEffectCount === 0
      ) {
        yield* insertMessage({
          botId: meta.botId,
          roomId: meta.roomId,
          role: "bot",
          visibility: "monologue",
          kind: "heartbeat_noop",
          text: assistantProse || "Heartbeat check-in · nothing required user attention.",
          runId,
        }).pipe(Effect.ignore);
      } else {
        // Strict monologue isolation: plain prose is NEVER copied into visible bot_message!
        if (assistantProse.length > 0) {
          yield* insertMessage({
            botId: meta.botId,
            roomId: meta.roomId,
            role: "bot",
            visibility: "monologue",
            kind: "inner_monologue",
            text: assistantProse,
            runId,
          }).pipe(Effect.ignore);
        }
        if (
          status !== "completed" &&
          (meta.trigger === "user_message" || meta.trigger === "room_mention") &&
          meta.sentBotMessageCount === 0
        ) {
          yield* insertMessage({
            botId: meta.botId,
            roomId: meta.roomId,
            role: "system",
            visibility: "visible",
            kind: "event_notice",
            text:
              status === "failed"
                ? "Bot turn failed before sending a reply."
                : "Bot turn was stopped before sending a reply.",
            runId,
          }).pipe(Effect.ignore);
        }
      }

      // Drain undelivered when_idle / interrupt events across all idle rooms so one busy room
      // cannot starve another idle room, deliberate stops (interrupted/cancelled) never auto-restart,
      // and transient failed turns get one bounded retry.
      const urgentRows = yield* sql<{
        readonly event_id: string;
        readonly room_id: string | null;
        readonly is_heartbeat: number;
        readonly model_override_json: string | null;
        readonly delivery_attempts: number;
      }>`
        SELECT event_id, room_id, is_heartbeat, model_override_json, delivery_attempts FROM bot_inbox_events
        WHERE bot_id = ${meta.botId}
          AND delivered_at IS NULL
          AND digested_at IS NULL
          AND urgency IN ('when_idle', 'interrupt')
        ORDER BY created_at ASC
      `.pipe(
        Effect.orElseSucceed(
          () =>
            [] as ReadonlyArray<{
              readonly event_id: string;
              readonly room_id: string | null;
              readonly is_heartbeat: number;
              readonly model_override_json: string | null;
              readonly delivery_attempts: number;
            }>,
        ),
      );
      const releasedIdSet = new Set<string>(meta.deliveredEventIds);
      const wasDeliberatelyStopped = status === "cancelled" || status === "interrupted";
      const pendingByRoomKey = new Map<
        string,
        {
          readonly roomId: BotRoomId | null;
          readonly isHeartbeat: boolean;
          readonly modelOverrideJson: string | null;
        }
      >();
      for (const row of urgentRows) {
        if (wasDeliberatelyStopped && releasedIdSet.has(row.event_id)) {
          continue;
        }
        if (row.delivery_attempts >= 2) {
          continue;
        }
        const roomKey = row.room_id ?? "__dm__";
        const rowIsHeartbeat = row.is_heartbeat === 1 && row.room_id === null;
        const existingPending = pendingByRoomKey.get(roomKey);
        if (existingPending === undefined) {
          pendingByRoomKey.set(roomKey, {
            roomId: row.room_id ? BotRoomId.make(row.room_id) : null,
            isHeartbeat: rowIsHeartbeat,
            modelOverrideJson: row.model_override_json,
          });
        } else if (rowIsHeartbeat && !existingPending.isHeartbeat) {
          // Upgrade a queued DM wake to a bot-wide heartbeat if a heartbeat arrived in the same DM queue.
          pendingByRoomKey.set(roomKey, {
            ...existingPending,
            isHeartbeat: true,
            modelOverrideJson: row.model_override_json ?? existingPending.modelOverrideJson,
          });
        }
      }
      // Prefer the room that just became idle first, then drain any other idle rooms.
      const orderedPending = [...pendingByRoomKey.entries()].toSorted(([a], [b]) => {
        const justFreedKey = meta.roomId ?? "__dm__";
        if (a === justFreedKey && b !== justFreedKey) return -1;
        if (b === justFreedKey && a !== justFreedKey) return 1;
        return 0;
      });
      for (const [, nextRow] of orderedPending) {
        const nextRoomId = nextRow.roomId;
        const targetSessionThreadId =
          nextRoomId === null
            ? yield* getBotRow(meta.botId).pipe(
                Effect.map((row) => (row?.dm_thread_id ? ThreadId.make(row.dm_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              )
            : yield* sql<{ readonly provider_thread_id: string }>`
                SELECT provider_thread_id FROM bot_room_sessions
                WHERE bot_id = ${meta.botId} AND room_id = ${nextRoomId}
              `.pipe(
                Effect.map((rs) => (rs[0] ? ThreadId.make(rs[0].provider_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              );
        const stillBusy = yield* isBotSessionBusy(targetSessionThreadId);
        if (!stillBusy) {
          const decodedOverride =
            nextRow.modelOverrideJson !== null
              ? yield* decodeModelSelectionJson(nextRow.modelOverrideJson).pipe(
                  Effect.orElseSucceed(() => null),
                )
              : null;
          yield* dispatchBotTurn({
            botId: meta.botId,
            roomId: nextRoomId,
            trigger: nextRow.isHeartbeat ? "heartbeat" : "urgent_event",
            ...(decodedOverride !== null ? { modelOverride: decodedOverride } : {}),
            mode: "auto",
          }).pipe(Effect.ignore);
        }
      }
    });

    const emitOwnedThreadLifecycleEvent = Effect.fn("BotService.emitOwnedThreadLifecycleEvent")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly botId: BotId;
        readonly threadTitle: string;
        readonly eventType: string;
        readonly urgency: BotNotificationUrgency;
        readonly title: string;
        readonly body: string;
        readonly dedupeKey?: string;
      }) {
        const source = yield* eventBus
          .ensureThreadSource({
            threadId: input.threadId,
            botId: input.botId,
            title: input.threadTitle,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (source === null || !source.enabled) return;
        yield* seedBotOwnedThreadListenerOnce(input.botId);
        yield* eventBus
          .emit({
            sourceId: source.id,
            eventType: input.eventType,
            scope: { kind: "bot", botId: input.botId },
            urgency: input.urgency,
            title: input.title,
            payload: {
              body: input.body,
              ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
            },
          })
          .pipe(Effect.ignore);
      },
    );

    const handleOwnedThreadEvent = Effect.fn("BotService.handleOwnedThreadEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      // 0. Thread deleted: clean up stale worker assignment and lifetime deadline.
      if (event.type === "thread.deleted") {
        const assignment = yield* getAssignmentRow(event.threadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (assignment === null) return;
        if (assignment.lifetime_event_id) {
          yield* eventBus
            .cancelEvent({ eventId: StreamEventId.make(assignment.lifetime_event_id) })
            .pipe(Effect.ignore);
        }
        yield* eventBus
          .deleteListener({ listenerId: EventListenerId.make(`evtlis:lifetime:${event.threadId}`) })
          .pipe(Effect.ignore);
        yield* eventBus.deleteThreadSource(event.threadId).pipe(Effect.ignore);
        yield* sql`DELETE FROM bot_thread_assignments WHERE thread_id = ${event.threadId}`.pipe(
          Effect.ignore,
        );
        yield* eventBus.reconcileThreadOwnerListeners(event.threadId).pipe(Effect.ignore);
        yield* notifyListChanged;
        return;
      }

      // 1. Thread settled OR reopened (settledAt === null).
      if (event.type === "thread.settled") {
        const assignment = yield* getAssignmentRow(event.threadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (assignment === null) return;
        const botId = BotId.make(assignment.bot_id);

        if (event.payload.settledAt === null) {
          if (assignment.settled_at !== null) {
            // Reopen: clear settled_at and restore lifetime expiry event if unexpired,
            // OR immediately enforce expiration if the deadline already elapsed!
            const nowDt = yield* nowDateTime;
            const nowMs = DateTime.toEpochMillis(nowDt);
            const nowIsoStr = DateTime.formatIso(nowDt);
            const expiresMs = assignment.expires_at
              ? Date.parse(assignment.expires_at)
              : Number.NaN;
            let restoredEventId = assignment.lifetime_event_id;
            let expiredOnReopen = false;
            if (
              assignment.lifetime_minutes !== null &&
              assignment.expires_at !== null &&
              assignment.expired_at === null &&
              Number.isFinite(expiresMs)
            ) {
              if (expiresMs > nowMs) {
                restoredEventId = yield* scheduleThreadLifetimeEvent({
                  threadId: event.threadId,
                  botId,
                  lifetimeMinutes: assignment.lifetime_minutes,
                  expiresAt: assignment.expires_at,
                  previousEventId: null,
                });
              } else {
                expiredOnReopen = true;
                restoredEventId = null;
              }
            }
            yield* sql`
              UPDATE bot_thread_assignments
              SET settled_at = NULL,
                  lifetime_event_id = ${restoredEventId},
                  expired_at = ${expiredOnReopen ? nowIsoStr : assignment.expired_at}
              WHERE thread_id = ${event.threadId}
            `.pipe(Effect.ignore);
            yield* notifyListChanged;
            if (expiredOnReopen) {
              const shell = yield* threadManagement
                .getThreadShell(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (shell !== null && shell.activeRunId !== null) {
                yield* threadManagement
                  .dispatch({
                    type: "run.interrupt",
                    commandId: CommandId.make(yield* makeId("reopen-expired-interrupt")),
                    threadId: event.threadId,
                    runId: shell.activeRunId,
                    reason: "Thread lifetime already expired before reopen",
                  })
                  .pipe(Effect.ignore);
              }
              yield* emitOwnedThreadLifecycleEvent({
                threadId: event.threadId,
                botId,
                threadTitle: shell?.title ?? event.threadId,
                eventType: "thread.lifetime_expired",
                urgency: "when_idle",
                title: `Lifetime expired (${assignment.lifetime_minutes ?? "?"}m): "${shell?.title ?? event.threadId}"`,
                body: `This thread was reopened after its real-world time limit (${assignment.lifetime_minutes ?? "?"}m) had already elapsed. Extend its lifetime with bot_extend_thread_lifetime or settle it.`,
              });
            }
          }
          return;
        }

        if (assignment.settled_at === null) {
          const settledAtIso = DateTime.formatIso(event.payload.settledAt);
          const timing = formatThreadTimingSummary({ ...assignment, settled_at: settledAtIso });
          const fallbackSummary =
            assignment.episode_summary.trim() || (timing ? `Settled (${timing})` : "Settled");
          if (assignment.lifetime_event_id) {
            yield* eventBus
              .cancelEvent({ eventId: StreamEventId.make(assignment.lifetime_event_id) })
              .pipe(Effect.ignore);
          }
          yield* sql`
            UPDATE bot_thread_assignments
            SET settled_at = ${settledAtIso}, episode_summary = ${fallbackSummary}
            WHERE thread_id = ${event.threadId}
          `.pipe(Effect.ignore);

          yield* mutationPermit.withPermits(1)(
            Effect.gen(function* () {
              const owningBot = yield* getBotRow(botId).pipe(Effect.orElseSucceed(() => null));
              if (
                owningBot !== null &&
                !owningBot.memory_thread_index.includes(`[thread:${event.threadId}]`)
              ) {
                const indexLine = `- [${toIsoDateString(settledAtIso)}] ${event.payload.title}: ${fallbackSummary} [thread:${event.threadId}]`;
                const nextIndex = capMemorySection(
                  [indexLine, owningBot.memory_thread_index.trim()].filter(Boolean).join("\n"),
                );
                yield* sql`
                  UPDATE bots SET memory_thread_index = ${nextIndex} WHERE bot_id = ${botId}
                `.pipe(Effect.ignore);
              }
            }),
          );
          yield* notifyListChanged;

          yield* eventBus
            .emit({
              eventType: "thread.settled",
              scope: { kind: "thread", threadId: event.threadId },
              title: `Thread settled: "${event.payload.title}"`,
              payload: { threadId: event.threadId, botId, settledAt: settledAtIso },
            })
            .pipe(Effect.ignore);

          yield* emitOwnedThreadLifecycleEvent({
            threadId: event.threadId,
            botId,
            threadTitle: event.payload.title,
            eventType: "thread.settled",
            urgency: "silent",
            title: `Thread settled: "${event.payload.title}"`,
            body: timing ? `Settled (${timing}).` : "Thread settled.",
          });
        }
        return;
      }

      // 2. Run terminal status (bot session OR owned worker thread).
      if (event.type === "run.updated") {
        const status = event.payload.status;
        if (
          status !== "completed" &&
          status !== "failed" &&
          status !== "interrupted" &&
          status !== "cancelled"
        ) {
          return;
        }
        const activeMeta = (yield* Ref.get(activeRuns)).get(event.payload.id);
        const pendingMeta =
          activeMeta === undefined
            ? (yield* Ref.get(pendingSessionDispatches)).get(event.threadId)
            : undefined;
        if (activeMeta !== undefined || pendingMeta !== undefined) {
          yield* handleTerminalBotRun(event.payload.id, event.threadId, status);
          return;
        }
        const assignment = yield* getAssignmentRow(event.threadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (assignment === null) return;
        if (
          assignment.expired_at !== null &&
          (status === "interrupted" || status === "cancelled")
        ) {
          return;
        }
        const shell = yield* threadManagement
          .getThreadShell(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const nowMs = DateTime.toEpochMillis(yield* nowDateTime);
        const expiresMs = assignment.expires_at ? Date.parse(assignment.expires_at) : Number.NaN;
        const hasRemainingTime =
          shell?.settledAt === null &&
          assignment.expired_at === null &&
          Number.isFinite(expiresMs) &&
          expiresMs > nowMs;
        const remainingLabel = hasRemainingTime ? formatElapsedDuration(expiresMs - nowMs) : null;
        const threadTitle = shell?.title ?? event.threadId;

        yield* emitOwnedThreadLifecycleEvent({
          threadId: event.threadId,
          botId: BotId.make(assignment.bot_id),
          threadTitle,
          eventType:
            status === "failed"
              ? "thread.run_failed"
              : status === "interrupted" || status === "cancelled"
                ? "thread.run_stopped"
                : "thread.run_completed",
          urgency:
            status === "failed" ||
            ((status === "interrupted" || status === "cancelled") && shell?.settledAt === null) ||
            hasRemainingTime
              ? "when_idle"
              : "silent",
          title:
            status === "failed"
              ? `Thread failed: "${threadTitle}"`
              : status === "interrupted" || status === "cancelled"
                ? `Thread stopped (${status}): "${threadTitle}"`
                : hasRemainingTime
                  ? `Thread paused with ${remainingLabel} left: "${threadTitle}"`
                  : `Thread finished turn: "${threadTitle}"`,
          body:
            status === "failed"
              ? "The thread run failed. Use t3_thread_read to inspect the failure."
              : status === "interrupted" || status === "cancelled"
                ? `The thread run was ${status} while still unsettled. Inspect with t3_thread_read.`
                : hasRemainingTime
                  ? `Turn completed while unsettled (${remainingLabel} left of ${assignment.lifetime_minutes}m budget). Inspect with t3_thread_read: respond on the user's behalf, bubble up a question, or settle it if done.`
                  : "Run completed. Use t3_thread_read if you want to inspect the result.",
        });
        return;
      }

      // 3. Blocking runtime requests (questions or approvals) on owned worker threads.
      if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
        const assignment = yield* getAssignmentRow(event.threadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (assignment === null) return;
        const shell = yield* threadManagement
          .getThreadShell(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const isQuestion = event.payload.kind === "user_input";
        const threadTitle = shell?.title ?? event.threadId;
        yield* emitOwnedThreadLifecycleEvent({
          threadId: event.threadId,
          botId: BotId.make(assignment.bot_id),
          threadTitle,
          eventType: "thread.pending_request",
          urgency: "when_idle",
          dedupeKey: `req:${event.threadId}:${event.payload.id}`,
          title: isQuestion
            ? `Thread asked a question: "${threadTitle}"`
            : `Thread needs approval: "${threadTitle}"`,
          body: isQuestion
            ? `Pending question (${event.payload.id}). Read with t3_pending_request and either answer on the user's behalf or bubble up via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"question",itemId:"${event.payload.id}"}.`
            : `Pending ${event.payload.kind} approval (${event.payload.id}). You cannot approve permissions, but you can decline via bot_decline_request or bubble up via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"approval",itemId:"${event.payload.id}"}.`,
        });
        return;
      }

      // 4. Blocking secret_request or email_request turn items (metadata ONLY, NEVER secret values!).
      if (event.type === "turn-item.updated") {
        const item = event.payload;
        const isPendingSecret = item.type === "secret_request" && item.secretStatus === "pending";
        const isWaitingEmail =
          item.type === "email_request" &&
          (item.emailStatus === "pending" || item.status === "waiting");
        if (!isPendingSecret && !isWaitingEmail) return;
        const assignment = yield* getAssignmentRow(event.threadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (assignment === null) return;
        const shell = yield* threadManagement
          .getThreadShell(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const threadTitle = shell?.title ?? event.threadId;
        const title =
          item.type === "secret_request"
            ? `Thread requested secret "${item.label}": "${threadTitle}"`
            : item.type === "email_request"
              ? `Thread drafted email "${item.draft.subject}": "${threadTitle}"`
              : `Thread requested input: "${threadTitle}"`;
        const body =
          item.type === "secret_request"
            ? `Pending secret request (${item.id}, label="${item.label}", reason="${item.reason}"). Secret values are never exposed to bots. Either decline via bot_decline_request(kind="secret_request") if unnecessary, or bubble up the native secret card via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"secret_request",itemId:"${item.id}"}.`
            : item.type === "email_request"
              ? `Pending email draft (${item.id}, subject="${item.draft.subject}", to=${item.draft.to.join(", ") || "(empty)"}). Either discard via bot_decline_request(kind="email_request") if unnecessary, or bubble up the native email review card via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"email_request",itemId:"${item.id}"}.`
              : "";
        yield* emitOwnedThreadLifecycleEvent({
          threadId: event.threadId,
          botId: BotId.make(assignment.bot_id),
          threadTitle,
          eventType: "thread.pending_item",
          urgency: "when_idle",
          dedupeKey: `item:${event.threadId}:${item.id}`,
          title,
          body,
        });
      }
    });

    // Register the EventBus action executor so matched listeners drive Bot & Thread actions cleanly!
    yield* eventBus.registerActionExecutor(({ event, listener }) =>
      Effect.gen(function* () {
        const action = listener.action;
        if (action.kind === "bot_inbox") {
          // Derive thread/room/project context ONLY from a server-verified owned worker thread
          // Event Source — never from untrusted fields in event.payload (e.g. external webhooks).
          let verifiedThreadId: ThreadId | null = null;
          let verifiedProjectId: ProjectId | null = null;
          let verifiedOriginRoomId: BotRoomId | null = null;
          if (event.sourceId !== null) {
            const source = yield* eventBus
              .getSource(event.sourceId)
              .pipe(Effect.orElseSucceed(() => null));
            if (
              source !== null &&
              source.config.kind === "thread" &&
              source.scope.kind === "bot" &&
              source.scope.botId === action.botId
            ) {
              const assignment = yield* getAssignmentRow(source.config.threadId).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (assignment !== null && assignment.bot_id === action.botId) {
                verifiedThreadId = source.config.threadId;
                const shell = yield* threadManagement
                  .getThreadShell(verifiedThreadId)
                  .pipe(Effect.orElseSucceed(() => null));
                verifiedProjectId = shell?.projectId ?? null;
                if (assignment.origin_room_id !== null) {
                  const candidateRoomId = BotRoomId.make(assignment.origin_room_id);
                  const room = yield* getRoom(candidateRoomId).pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  if (
                    room !== null &&
                    !room.archived &&
                    (room.leadBotId === action.botId || room.memberBotIds.includes(action.botId))
                  ) {
                    verifiedOriginRoomId = candidateRoomId;
                  }
                }
              }
            }
          }

          const origin: BotEventOrigin =
            verifiedThreadId !== null
              ? event.eventType === "thread.update"
                ? "thread_update"
                : "thread_lifecycle"
              : event.eventType.startsWith("timer.")
                ? "timer"
                : event.eventType.startsWith("webhook.")
                  ? "webhook"
                  : event.eventType.startsWith("mcp.push")
                    ? "mcp_push"
                    : "manual";
          const body =
            typeof event.payload.body === "string"
              ? event.payload.body
              : safeJsonPreview(event.payload, 4_000);
          const resolvedRoomId =
            action.roomId !== undefined
              ? action.roomId
              : verifiedOriginRoomId !== null
                ? verifiedOriginRoomId
                : event.scope.kind === "channel"
                  ? event.scope.roomId
                  : null;
          // Explicit event-level 3-tier urgency governs for every event type; listeners provide the default.
          const resolvedUrgency = event.urgency ?? action.urgency;
          const trustedDedupeKey =
            verifiedThreadId !== null &&
            typeof event.payload.dedupeKey === "string" &&
            event.payload.dedupeKey.length > 0
              ? `${event.payload.dedupeKey}:${listener.id}`
              : `evt:${event.id}:${listener.id}`;
          const pushed = yield* pushEventInternal({
            botId: action.botId,
            roomId: resolvedRoomId,
            source: origin,
            urgency: resolvedUrgency,
            threadId: verifiedThreadId,
            projectId: verifiedProjectId,
            title: event.title.trim() || event.eventType,
            body: action.promptPrefix ? `${action.promptPrefix}\n\n${body}` : body,
            eventStreamId: event.id,
            dedupeKey: trustedDedupeKey,
            retryWakeOnDuplicate: true,
            isHeartbeat: event.eventType === "timer.heartbeat" && resolvedRoomId === null,
            ...(action.modelOverride === undefined ? {} : { modelOverride: action.modelOverride }),
          }).pipe(Effect.result);
          if (pushed._tag === "Failure") return "retry" as const;
          if (pushed.success.wakeAttemptedFailed) return "retry" as const;
          return "handled" as const;
        }

        if (action.kind === "room_message") {
          const room = yield* getRoom(action.roomId).pipe(Effect.orElseSucceed(() => null));
          if (room === null || room.archived) return "ignored" as const;
          const body =
            typeof event.payload.body === "string"
              ? event.payload.body
              : safeJsonPreview(event.payload, 1_500);
          const eventHeading = event.title.trim() || event.eventType;
          const renderedText = action.messageTemplate
            ? `${action.messageTemplate}\n\n${eventHeading}${body && body !== "{}" ? `\n${body}` : ""}`
            : `**${eventHeading}**${body && body !== "{}" ? `\n${body}` : ""}`;
          const now = yield* nowIso;
          const inserted = yield* insertMessage({
            botId: null,
            roomId: action.roomId,
            role: "system",
            visibility: "visible",
            kind: "event_notice",
            text: renderedText,
          }).pipe(Effect.result);
          if (inserted._tag === "Failure") return "retry" as const;
          yield* sql`
            UPDATE bot_rooms SET last_message_at = ${now}, updated_at = ${now}
            WHERE room_id = ${action.roomId}
          `.pipe(Effect.ignore);
          yield* notifyListChanged;
          return "handled" as const;
        }

        if (action.kind === "bot_dream") {
          // Run LLM memory dreaming asynchronously in serviceScope so EventBus dispatchPermit
          // is never blocked across model generation calls.
          const claimed = yield* Ref.modify(activeReflections, (set) => {
            if (set.has(action.botId)) return [false, set] as const;
            const next = new Set(set);
            next.add(action.botId);
            return [true, next] as const;
          });
          if (!claimed) return "handled" as const;
          yield* reflectNow({ botId: action.botId }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Bot dreaming reflection failed", {
                botId: action.botId,
                message: error.message,
              }),
            ),
            Effect.ensuring(
              Ref.update(activeReflections, (set) => {
                const next = new Set(set);
                next.delete(action.botId);
                return next;
              }),
            ),
            Effect.forkIn(serviceScope),
          );
          return "handled" as const;
        }

        if (action.kind === "bot_spawn_thread") {
          if (threadLaunchOption._tag === "None") return "retry" as const;
          const bot = yield* get(action.botId).pipe(Effect.orElseSucceed(() => null));
          if (bot === null || bot.archived) return "ignored" as const;
          const originRoom = action.originRoomId
            ? yield* getRoom(action.originRoomId).pipe(Effect.orElseSucceed(() => null))
            : null;
          const projectId =
            action.projectId ??
            originRoom?.projectId ??
            (yield* managedFolders.ensureScratchProject.pipe(
              Effect.map((s) => s.projectId),
              Effect.orElseSucceed(() => null),
            ));
          if (projectId === null) return "retry" as const;
          const lifetimeMinutes =
            action.lifetimeMinutes !== undefined
              ? action.lifetimeMinutes
              : bot.defaultThreadLifetimeMinutes;
          const payloadPreview = safeJsonPreview(event.payload, 2_000);

          // Reuse any already-created thread for (event.id, listener.id) so retries never spawn duplicate workers.
          const claimRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM event_spawn_claims
            WHERE event_id = ${event.id} AND listener_id = ${listener.id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));
          let spawnedThreadId = claimRows[0] ? ThreadId.make(claimRows[0].thread_id) : null;

          if (spawnedThreadId === null) {
            const threadTitle = action.title?.trim() || event.title.trim() || event.eventType;
            const launched = yield* threadLaunchOption.value
              .launch({
                commandId: CommandId.make(`evt-spawn:${event.id}:${listener.id}`),
                projectId,
                title: threadTitle,
                modelSelection: action.modelSelection ?? bot.modelSelection,
                runtimeMode: action.runtimeMode,
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(Effect.result);
            if (launched._tag === "Failure") return "retry" as const;
            spawnedThreadId = launched.success.threadId;
            const claimedAt = yield* nowIso;
            yield* sql`
              INSERT OR IGNORE INTO event_spawn_claims (event_id, listener_id, thread_id, created_at)
              VALUES (${event.id}, ${listener.id}, ${spawnedThreadId}, ${claimedAt})
            `.pipe(Effect.ignore);
          }

          const existingAssignment = yield* getAssignmentRow(spawnedThreadId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (existingAssignment === null) {
            const assigned = yield* assignThread({
              threadId: spawnedThreadId,
              botId: bot.id,
              originRoomId: action.originRoomId ?? null,
              lifetimeMinutes,
            }).pipe(Effect.result);
            if (assigned._tag === "Failure") return "retry" as const;
          }

          const sent = yield* threadManagement
            .sendToThread({
              projectId,
              commandId: CommandId.make(`evt-spawn-send:${event.id}:${listener.id}`),
              threadId: spawnedThreadId,
              messageId: MessageId.make(`evt-spawn-msg:${event.id}:${listener.id}`),
              text: `${action.promptTemplate}\n\n<trigger_event type="${event.eventType}" title="${event.title}">\n${payloadPreview}\n</trigger_event>`,
              attachments: [],
              mode: "auto",
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.result);
          return sent._tag === "Success" ? ("handled" as const) : ("retry" as const);
        }

        if (action.kind === "thread_wake") {
          const shell = yield* threadManagement
            .getThreadShell(action.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell === null || shell.deletedAt !== null) return "ignored" as const;
          const urgency = event.urgency ?? action.urgency ?? "when_idle";
          if (urgency === "silent") {
            return "silent" as const;
          }
          const payloadPreview = safeJsonPreview(event.payload, 2_000);
          const text = action.promptTemplate
            ? `${action.promptTemplate}\n\n<event type="${event.eventType}" title="${event.title}">\n${payloadPreview}\n</event>`
            : `<event type="${event.eventType}" title="${event.title}">\n${payloadPreview}\n</event>`;
          // For `when_idle`, always use `"queue"` so authoritative dispatch starts immediately if
          // idle or queues if a run started concurrently (never steering an active turn).
          const primaryMode =
            urgency === "interrupt" ? (shell.activeRunId !== null ? "steer" : "auto") : "queue";
          const sent = yield* threadManagement
            .sendToThread({
              projectId: shell.projectId,
              commandId: CommandId.make(`evt-wake:${event.id}:${listener.id}`),
              threadId: action.threadId,
              messageId: MessageId.make(`evt-wake-msg:${event.id}:${listener.id}`),
              text,
              attachments: [],
              mode: primaryMode,
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (sent._tag === "Success") return "handled" as const;
          if (primaryMode === "steer") {
            const fallback = yield* threadManagement
              .sendToThread({
                projectId: shell.projectId,
                commandId: CommandId.make(`evt-wake-fallback:${event.id}:${listener.id}`),
                threadId: action.threadId,
                messageId: MessageId.make(`evt-wake-msg:${event.id}:${listener.id}`),
                text,
                attachments: [],
                mode: "auto",
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(Effect.result);
            return fallback._tag === "Success" ? ("handled" as const) : ("retry" as const);
          }
          return "retry" as const;
        }

        // action.kind === "thread_interrupt" (including thread.lifetime_expired!).
        const shell = yield* threadManagement
          .getThreadShell(action.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null || shell.settledAt !== null) {
          return "ignored" as const;
        }
        if (event.eventType === "thread.lifetime_expired") {
          const assignment = yield* getAssignmentRow(action.threadId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (
            assignment === null ||
            assignment.settled_at !== null ||
            assignment.lifetime_event_id !== event.id
          ) {
            // Return "ignored" so stale or spoofed expiry events do NOT disable the real once-listener!
            return "ignored" as const;
          }
          const now = yield* nowIso;
          // Persist expired_at BEFORE interrupting so the async run.updated (interrupted) observer
          // sees expired_at !== null and does not emit a duplicate generic stop notice.
          yield* sql`
            UPDATE bot_thread_assignments SET expired_at = ${now} WHERE thread_id = ${action.threadId}
          `.pipe(Effect.ignore);
          if (shell.activeRunId !== null) {
            const interrupted = yield* threadManagement
              .dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(yield* makeId("evt-interrupt")),
                threadId: action.threadId,
                runId: shell.activeRunId,
                reason: action.reason ?? `Interrupted by event ${event.eventType}`,
              })
              .pipe(Effect.result);
            if (interrupted._tag === "Failure") {
              yield* sql`
                UPDATE bot_thread_assignments SET expired_at = NULL WHERE thread_id = ${action.threadId}
              `.pipe(Effect.ignore);
              return "retry" as const;
            }
          }
          yield* notifyListChanged;
          yield* emitOwnedThreadLifecycleEvent({
            threadId: action.threadId,
            botId: BotId.make(assignment.bot_id),
            threadTitle: shell.title,
            eventType: "thread.lifetime_expired",
            urgency: "when_idle",
            title: `Lifetime expired (${assignment.lifetime_minutes ?? "?"}m): "${shell.title}"`,
            body: `This thread hit its real-world time limit (${assignment.lifetime_minutes ?? "?"}m) while still unsettled and was stopped. Inspect with t3_thread_read and decide whether to extend (bot_extend_thread_lifetime), spawn a stronger model to continue, or settle it.`,
          });
          return "handled" as const;
        }

        if (shell.activeRunId !== null) {
          const interrupted = yield* threadManagement
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(yield* makeId("evt-interrupt")),
              threadId: action.threadId,
              runId: shell.activeRunId,
              reason: action.reason ?? `Interrupted by event ${event.eventType}`,
            })
            .pipe(Effect.result);
          if (interrupted._tag === "Failure") {
            return "retry" as const;
          }
        }
        return "handled" as const;
      }),
    );

    // Backfill default owned-worker thread listeners and active worker thread sources for
    // pre-existing bots in upgraded databases without overwriting user pauses or deletions.
    const unseededBots = yield* sql<{ readonly bot_id: string }>`
      SELECT bot_id FROM bots WHERE archived = 0 AND thread_listener_seeded = 0
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly bot_id: string }>));
    for (const row of unseededBots) {
      yield* seedBotOwnedThreadListenerOnce(BotId.make(row.bot_id));
    }
    const existingAssignments = yield* sql<{
      readonly thread_id: string;
      readonly bot_id: string;
    }>`
      SELECT a.thread_id, a.bot_id
      FROM bot_thread_assignments a
      INNER JOIN bots b ON b.bot_id = a.bot_id
      WHERE b.archived = 0 AND a.settled_at IS NULL
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly thread_id: string; readonly bot_id: string }>,
      ),
    );
    for (const row of existingAssignments) {
      const threadId = ThreadId.make(row.thread_id);
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* eventBus
        .ensureThreadSource({
          threadId,
          botId: BotId.make(row.bot_id),
          title: shell?.title ?? "Worker thread",
        })
        .pipe(Effect.ignore);
    }

    if (eventSink._tag === "Some") {
      const latestSeq = yield* eventSink.value.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      yield* eventSink.value.stream({ afterSequence: latestSeq, bounded: false }).pipe(
        Stream.runForEach((envelope) =>
          handleOwnedThreadEvent(envelope.event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Bot thread lifecycle event failed", {
                eventType: envelope.event.type,
                cause: String(cause),
              }),
            ),
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Bot thread lifecycle listener failed", {
            message: String(error),
          }),
        ),
        Effect.forkScoped,
      );
    }

    // Reconcile both abandoned delivered claims AND queued undelivered urgent wakes across server restarts.
    const strandedRows = yield* sql<{
      readonly event_id: string;
      readonly bot_id: string;
      readonly room_id: string | null;
      readonly urgency: string;
      readonly is_heartbeat: number;
      readonly model_override_json: string | null;
      readonly delivery_attempts: number;
      readonly delivered_at: string | null;
    }>`
      SELECT event_id, bot_id, room_id, urgency, is_heartbeat, model_override_json, delivery_attempts, delivered_at
      FROM bot_inbox_events
      WHERE digested_at IS NULL
        AND (delivered_at IS NOT NULL OR urgency IN ('when_idle', 'interrupt'))
      ORDER BY created_at ASC
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly event_id: string;
            readonly bot_id: string;
            readonly room_id: string | null;
            readonly urgency: string;
            readonly is_heartbeat: number;
            readonly model_override_json: string | null;
            readonly delivery_attempts: number;
            readonly delivered_at: string | null;
          }>,
      ),
    );
    if (strandedRows.length > 0) {
      const recoveryTargets = new Map<
        string,
        {
          readonly botId: BotId;
          readonly roomId: BotRoomId | null;
          isHeartbeat: boolean;
          modelOverrideJson: string | null;
          readonly deliveredEventIds: Array<string>;
          shouldWake: boolean;
        }
      >();
      for (const row of strandedRows) {
        const botId = BotId.make(row.bot_id);
        const roomId = row.room_id ? BotRoomId.make(row.room_id) : null;
        const key = `${botId}\0${roomId ?? "__dm__"}`;
        const canWake =
          (row.urgency === "when_idle" || row.urgency === "interrupt") && row.delivery_attempts < 2;
        const rowIsHeartbeat = canWake && row.is_heartbeat === 1 && roomId === null;
        const existingTarget = recoveryTargets.get(key);
        if (existingTarget === undefined) {
          recoveryTargets.set(key, {
            botId,
            roomId,
            isHeartbeat: rowIsHeartbeat,
            modelOverrideJson: canWake ? row.model_override_json : null,
            deliveredEventIds: row.delivered_at !== null ? [row.event_id] : [],
            shouldWake: canWake,
          });
        } else {
          if (row.delivered_at !== null) {
            existingTarget.deliveredEventIds.push(row.event_id);
          }
          if (canWake) {
            existingTarget.shouldWake = true;
            if (rowIsHeartbeat && !existingTarget.isHeartbeat) {
              existingTarget.isHeartbeat = true;
              existingTarget.modelOverrideJson =
                row.model_override_json ?? existingTarget.modelOverrideJson;
            } else if (
              existingTarget.modelOverrideJson === null &&
              row.model_override_json !== null
            ) {
              existingTarget.modelOverrideJson = row.model_override_json;
            }
          }
        }
      }
      for (const target of recoveryTargets.values()) {
        const sessionThreadId =
          target.roomId === null
            ? yield* getBotRow(target.botId).pipe(
                Effect.map((row) => (row?.dm_thread_id ? ThreadId.make(row.dm_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              )
            : yield* sql<{ readonly provider_thread_id: string }>`
                SELECT provider_thread_id FROM bot_room_sessions
                WHERE bot_id = ${target.botId} AND room_id = ${target.roomId}
              `.pipe(
                Effect.map((rs) => (rs[0] ? ThreadId.make(rs[0].provider_thread_id) : null)),
                Effect.orElseSucceed(() => null),
              );
        const busy = yield* isBotSessionBusy(sessionThreadId);
        if (!busy) {
          if (target.deliveredEventIds.length > 0) {
            yield* sql`
              UPDATE bot_inbox_events
              SET delivered_at = NULL
              WHERE digested_at IS NULL AND ${sql.in("event_id", target.deliveredEventIds)}
            `.pipe(Effect.ignore);
          }
          if (target.shouldWake) {
            const decodedOverride =
              target.modelOverrideJson !== null
                ? yield* decodeModelSelectionJson(target.modelOverrideJson).pipe(
                    Effect.orElseSucceed(() => null),
                  )
                : null;
            yield* dispatchBotTurn({
              botId: target.botId,
              roomId: target.roomId,
              trigger: target.isHeartbeat ? "heartbeat" : "urgent_event",
              ...(decodedOverride !== null ? { modelOverride: decodedOverride } : {}),
              mode: "auto",
            }).pipe(Effect.ignore);
          }
        }
      }
    }

    // Re-publish bot snapshots whenever event sources or listeners change so presence and heartbeat badges stay live.
    yield* eventBus.onChange.pipe(
      Stream.runForEach(() => notifyListChanged),
      Effect.ignore,
      Effect.forkScoped,
    );

    return BotService.of({
      list,
      subscribeList,
      get,
      getRoom,
      getSessionByProviderThreadId,
      getBotForThread,
      getAssignmentForThread,
      upsert,
      delete: deleteBot,
      upsertCategory,
      deleteCategory,
      upsertRoom,
      deleteRoom,
      updateMemory,
      assignThread,
      extendThreadLifetime,
      listOwnedThreads,
      listMessages,
      subscribeMessages,
      sendMessage,
      markRead,
      resetContext,
      recordBotMessage,
      recordThreadDispatch,
      declineOwnedThreadRequest,
      listInbox,
      pushEvent,
      notifyBotFromThread,
      reflectNow,
      buildWorkerContextForThread,
    });
  }),
);
