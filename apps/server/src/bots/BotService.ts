import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  type Bot,
  BotCategoryId,
  BotHandle,
  BotId,
  type BotPresenceStatus,
  type BotRoom,
  BotRoomId,
  BotRoomSlug,
  type BotThreadLifetime,
  CommandId,
  DEFAULT_INTERRUPT_MIN_URGENCY,
  DEFAULT_WHEN_IDLE_MIN_URGENCY,
  EnvironmentId,
  EventListenerId,
  managedRuntimeModeDenial,
  type ModelSelection,
  ProjectId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EmailRequests from "../email/EmailRequests.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerThreadCache from "../peer/PeerThreadCache.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { BotDatabase } from "./BotDatabase.ts";
import { makeBotAssignments } from "./BotAssignments.ts";
import { makeBotEventActions } from "./BotEventActions.ts";
import { makeBotMessaging } from "./BotMessaging.ts";
import {
  botError,
  decodeAccentColor,
  decodeAssignment,
  decodeCategoryRow,
  decodeModelSelectionArrayJson,
  decodeModelSelectionJson,
  decodeRuntimeMode,
  encodeModelSelectionArrayJson,
  encodeModelSelectionJson,
  mapBotError,
  type ActiveBotRunMeta,
  type BotAssignmentRow,
  type BotMetrics,
  type BotRow,
  type BotRuntime,
  type BotServiceApi,
  type BotSessionIdentity,
  type CategoryRow,
  type RoomRow,
  type RoomSessionRow,
} from "./BotModel.ts";
import { capMemoryMarkdown, slugifyBotHandle, slugifyRoomSlug } from "./BotPrompts.ts";
import { makeBotReflection } from "./BotReflection.ts";
import { makeBotRemoteWorkers } from "./BotRemoteWorkers.ts";
import { makeBotThreadEvents } from "./BotThreadEvents.ts";
import { makeBotTurnDispatch } from "./BotTurnDispatch.ts";
import { EventBusService } from "./EventBusService.ts";

export type { BotSessionIdentity };

export class BotService extends Context.Service<BotService, BotServiceApi>()(
  "t3/bots/BotService",
) {}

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
    const peerThreadCacheOption = yield* Effect.serviceOption(PeerThreadCache.PeerThreadCache);
    const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const peerMcpOption = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
    const serverEnvironmentOption = yield* Effect.serviceOption(
      ServerEnvironment.ServerEnvironment,
    );
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const serviceScope = yield* Effect.scope;

    const getLocalEnvironmentId =
      serverEnvironmentOption._tag === "Some"
        ? serverEnvironmentOption.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed<EnvironmentId | null>(null);

    const mutationPermit = yield* Semaphore.make(1);
    const dispatchTurnPermit = yield* Semaphore.make(1);
    const remoteSyncPermit = yield* Semaphore.make(1);
    const inFlightRemoteExpiries = new Set<string>();
    const inFlightLocalExpiries = new Set<string>();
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
      `.pipe(mapBotError("Could not read bot.", botId));
      return rows[0] ?? null;
    });

    const getRoomRow = Effect.fn("BotService.getRoomRow")(function* (roomId: BotRoomId) {
      const rows = yield* sql<RoomRow>`
        SELECT * FROM bot_rooms WHERE room_id = ${roomId}
      `.pipe(mapBotError("Could not read bot room."));
      return rows[0] ?? null;
    });

    const getAssignmentRow = Effect.fn("BotService.getAssignmentRow")(function* (
      threadId: ThreadId,
      environmentId?: EnvironmentId | null,
    ) {
      const rows =
        environmentId !== undefined
          ? yield* sql<BotAssignmentRow>`
                SELECT * FROM bot_thread_assignments
                WHERE environment_key = ${environmentId ?? ""} AND thread_id = ${threadId}
              `
          : yield* sql<BotAssignmentRow>`
                SELECT * FROM bot_thread_assignments
                WHERE thread_id = ${threadId}
                ORDER BY CASE WHEN environment_key = '' THEN 0 ELSE 1 END ASC, assigned_at DESC
                LIMIT 1
              `;
      return rows[0] ?? null;
    }, mapBotError("Could not read thread assignment."));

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
            AND m.kind != 'wakeup_silent'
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
          WHERE l.enabled = 1
            AND l.quarantined = 0
            AND (s.source_id IS NULL OR s.quarantined = 0)
            AND l.owner_kind = 'bot'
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
      metrics: BotMetrics,
    ) {
      const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json).pipe(
        mapBotError("Could not decode bot model selection.", BotId.make(row.bot_id)),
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
        position: row.position ?? 0,
        modelSelection,
        fallbackModelSelections,
        foldingModelSelection,
        personaPrompt: row.persona_prompt,
        runtimeMode: runtimeMode._tag === "Some" ? runtimeMode.value : "approval-required",
        defaultThreadLifetimeMinutes: row.default_thread_lifetime_minutes,
        contextReleaseGraceMinutes: row.context_release_grace_minutes,
        dmThreadId: row.dm_thread_id ? ThreadId.make(row.dm_thread_id) : null,
        dmContextReleaseAfter: row.dm_context_release_after,
        dmContextResetScheduled: row.dm_context_reset_requested === 1,
        memory: {
          markdown: row.memory_markdown,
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
          ? sql<RoomRow>`SELECT * FROM bot_rooms ORDER BY position ASC, created_at ASC`
          : sql<RoomRow>`SELECT * FROM bot_rooms WHERE archived = 0 ORDER BY position ASC, created_at ASC`,
        sql<{
          readonly room_id: string;
          readonly bot_id: string;
          readonly context_reset_requested: number;
        }>`
          SELECT room_id, bot_id, context_reset_requested FROM bot_room_members ORDER BY joined_at ASC
        `,
        sql<{ readonly room_id: string; readonly count: number }>`
          SELECT m.room_id, COUNT(*) AS count
          FROM bot_messages m
          JOIN bot_rooms r ON r.room_id = m.room_id
          WHERE m.room_id IS NOT NULL
            AND m.visibility = 'visible'
            AND m.role != 'user'
            AND m.kind != 'wakeup_silent'
            AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
          GROUP BY m.room_id
        `,
        sql<{
          readonly room_id: string;
          readonly bot_id: string;
          readonly provider_thread_id: string;
          readonly context_reset_requested: number;
        }>`
          SELECT room_id, bot_id, provider_thread_id, context_reset_requested FROM bot_room_sessions
        `,
      ]).pipe(mapBotError("Could not load bot rooms."));

      const membersByRoom = new Map<string, Array<BotId>>();
      const resetScheduledSetsByRoom = new Map<string, Set<BotId>>();
      for (const m of memberRows) {
        const botId = BotId.make(m.bot_id);
        const list = membersByRoom.get(m.room_id) ?? [];
        list.push(botId);
        membersByRoom.set(m.room_id, list);
        if (m.context_reset_requested === 1) {
          const set = resetScheduledSetsByRoom.get(m.room_id) ?? new Set<BotId>();
          set.add(botId);
          resetScheduledSetsByRoom.set(m.room_id, set);
        }
      }
      const sessionsByRoom = new Map<string, Record<string, ThreadId>>();
      for (const s of sessionRows) {
        const record = sessionsByRoom.get(s.room_id) ?? {};
        record[s.bot_id] = ThreadId.make(s.provider_thread_id);
        sessionsByRoom.set(s.room_id, record);
        if (s.context_reset_requested === 1) {
          const set = resetScheduledSetsByRoom.get(s.room_id) ?? new Set<BotId>();
          set.add(BotId.make(s.bot_id));
          resetScheduledSetsByRoom.set(s.room_id, set);
        }
      }
      const resetScheduledByRoom = new Map<string, Array<BotId>>(
        Array.from(resetScheduledSetsByRoom.entries(), ([roomId, set]) => [
          roomId,
          Array.from(set),
        ]),
      );
      const unreadByRoom = new Map(unreadRows.map((u) => [u.room_id, Number(u.count)]));

      return roomRows.map((row): BotRoom => ({
        id: BotRoomId.make(row.room_id),
        slug: BotRoomSlug.make(row.slug),
        name: row.name,
        description: row.description,
        categoryId: row.category_id ? BotCategoryId.make(row.category_id) : null,
        position: row.position ?? 0,
        projectId: row.project_id ? ProjectId.make(row.project_id) : null,
        leadBotId: row.lead_bot_id ? BotId.make(row.lead_bot_id) : null,
        memberBotIds: membersByRoom.get(row.room_id) ?? [],
        roomSessionThreadIds: sessionsByRoom.get(row.room_id) ?? {},
        resetScheduledBotIds: resetScheduledByRoom.get(row.room_id) ?? [],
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
          ? sql<BotRow>`SELECT * FROM bots ORDER BY position ASC, created_at ASC`
          : sql<BotRow>`SELECT * FROM bots WHERE archived = 0 ORDER BY position ASC, created_at ASC`,
        sql<CategoryRow>`SELECT * FROM bot_categories ORDER BY position ASC, created_at ASC`,
        sql<BotAssignmentRow>`SELECT * FROM bot_thread_assignments`,
        loadBotMetrics(),
        loadRooms(includeArchived),
      ]).pipe(mapBotError("Could not list bots."));

      const bots = yield* Effect.forEach(botRows, (row) => decodeBotRow(row, metrics));
      const threadAssignments = assignmentRows.map(decodeAssignment);
      const threadBotMap: Record<string, BotId> = {};
      const threadLifetimes: Record<string, BotThreadLifetime> = {};
      // Populate remote rows first so local rows (environment_key === "") win on equal thread IDs in legacy maps.
      for (const assignment of assignmentRows) {
        if (assignment.environment_key !== "") {
          threadBotMap[assignment.thread_id] = BotId.make(assignment.bot_id);
          threadLifetimes[assignment.thread_id] = decodeAssignment(assignment);
        }
      }
      for (const assignment of assignmentRows) {
        if (assignment.environment_key === "") {
          threadBotMap[assignment.thread_id] = BotId.make(assignment.bot_id);
          threadLifetimes[assignment.thread_id] = decodeAssignment(assignment);
        }
      }

      return {
        bots,
        categories: categoryRows.map(decodeCategoryRow),
        rooms,
        threadBotMap,
        threadLifetimes,
        threadAssignments,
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
        `.pipe(mapBotError("Could not look up bot DM session."));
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
        `.pipe(mapBotError("Could not look up bot room session."));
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
    )(function* (threadId, environmentId) {
      const assignment = yield* getAssignmentRow(threadId, environmentId);
      if (assignment === null) return null;
      return yield* get(BotId.make(assignment.bot_id));
    });

    const getAssignmentForThread: BotService["Service"]["getAssignmentForThread"] = Effect.fn(
      "BotService.getAssignmentForThread",
    )(function* (threadId, environmentId) {
      const row = yield* getAssignmentRow(threadId, environmentId);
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
          .upsertListener(
            {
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
                whenIdleMinUrgency: DEFAULT_WHEN_IDLE_MIN_URGENCY,
                interruptMinUrgency: DEFAULT_INTERRUPT_MIN_URGENCY,
              },
              runtimeModeCeiling: "full-access",
            },
            { isCatchAllThreadListener: true, authority: { kind: "system" } },
          )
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
        `.pipe(mapBotError("Could not validate bot handle uniqueness."));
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
        `.pipe(mapBotError("Could not validate room slug uniqueness."));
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
        mapBotError("Could not encode bot model selection.", botId),
      );
      const fallbackSelections =
        input.fallbackModelSelections ??
        (existing
          ? yield* decodeModelSelectionArrayJson(existing.fallback_model_selections_json).pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<ModelSelection>),
            )
          : []);
      const fallbackJson = yield* encodeModelSelectionArrayJson(fallbackSelections).pipe(
        mapBotError("Could not encode fallback models.", botId),
      );
      const foldingJson =
        input.foldingModelSelection !== undefined
          ? input.foldingModelSelection === null
            ? null
            : yield* encodeModelSelectionJson(input.foldingModelSelection).pipe(
                mapBotError("Could not encode folding model.", botId),
              )
          : (existing?.folding_model_selection_json ?? null);

      const description = input.description ?? existing?.description ?? "";
      const avatarEmoji =
        input.avatarEmoji !== undefined ? input.avatarEmoji : (existing?.avatar_emoji ?? null);
      const avatarImage =
        input.avatarImage !== undefined ? input.avatarImage : (existing?.avatar_image ?? null);
      const accentColor = input.accentColor ?? existing?.accent_color ?? "sky";
      const categoryId =
        input.categoryId !== undefined ? input.categoryId : (existing?.category_id ?? null);
      const maxBotPosRows =
        existing === null && input.position === undefined
          ? yield* sql<{
              readonly max_pos: number | null;
            }>`SELECT MAX(position) AS max_pos FROM bots`.pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly max_pos: number | null }>),
            )
          : [];
      const position =
        input.position ?? existing?.position ?? (maxBotPosRows[0]?.max_pos ?? -1) + 1;
      const personaPrompt = input.personaPrompt ?? existing?.persona_prompt ?? "";
      const existingModeOpt = existing ? decodeRuntimeMode(existing.runtime_mode) : null;
      const existingRuntimeMode: RuntimeMode =
        existing !== null
          ? existingModeOpt && existingModeOpt._tag === "Some"
            ? existingModeOpt.value
            : "approval-required"
          : "full-access";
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
            bot_id, handle, name, description, avatar_emoji, avatar_image, accent_color, category_id, position,
            model_selection_json, fallback_model_selections_json, folding_model_selection_json,
            persona_prompt, runtime_mode, default_thread_lifetime_minutes,
            context_release_grace_minutes, archived, created_at, updated_at
          ) VALUES (
            ${botId}, ${handle}, ${input.name}, ${description}, ${avatarEmoji}, ${avatarImage}, ${accentColor},
            ${categoryId}, ${position}, ${modelSelectionJson}, ${fallbackJson}, ${foldingJson},
            ${personaPrompt}, ${runtimeMode}, ${defaultThreadLifetimeMinutes},
            ${contextReleaseGraceMinutes}, ${archived}, ${now}, ${now}
          )
        `.pipe(mapBotError("Could not create bot.", botId));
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
              position = ${position},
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
        `.pipe(mapBotError("Could not update bot.", botId));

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
        .pipe(mapBotError("Could not clean up bot events.", input.botId));
      yield* sql`DELETE FROM bots WHERE bot_id = ${input.botId}`.pipe(
        mapBotError("Could not delete bot.", input.botId),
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
      `.pipe(mapBotError("Could not read category."));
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
        `.pipe(mapBotError("Could not create category."));
      } else {
        const position = input.position ?? existing.position;
        const collapsed =
          input.collapsed !== undefined ? (input.collapsed ? 1 : 0) : existing.collapsed;
        yield* sql`
          UPDATE bot_categories
          SET name = ${input.name}, position = ${position}, collapsed = ${collapsed}, updated_at = ${now}
          WHERE category_id = ${categoryId}
        `.pipe(mapBotError("Could not update category."));
      }

      yield* notifyListChanged;
      const savedRows = yield* sql<CategoryRow>`
        SELECT * FROM bot_categories WHERE category_id = ${categoryId}
      `.pipe(mapBotError("Could not reload category."));
      const saved = savedRows[0];
      if (!saved) return yield* botError("Saved category missing.");
      return { category: decodeCategoryRow(saved) };
    }, mutationPermit.withPermits(1));

    const deleteCategory: BotService["Service"]["deleteCategory"] = Effect.fn(
      "BotService.deleteCategory",
    )(function* (input) {
      yield* sql`DELETE FROM bot_categories WHERE category_id = ${input.categoryId}`.pipe(
        mapBotError("Could not delete category."),
      );
      yield* notifyListChanged;
      return { categoryId: input.categoryId };
    }, mutationPermit.withPermits(1));

    const reorderSidebar: BotService["Service"]["reorderSidebar"] = Effect.fn(
      "BotService.reorderSidebar",
    )(function* (input) {
      const now = yield* nowIso;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            for (const entry of input.categoryOrders ?? []) {
              yield* sql`
                UPDATE bot_categories
                SET position = ${entry.position}, updated_at = ${now}
                WHERE category_id = ${entry.id}
              `;
            }
            for (const entry of input.botOrders ?? []) {
              yield* sql`
                UPDATE bots
                SET category_id = ${entry.categoryId}, position = ${entry.position}, updated_at = ${now}
                WHERE bot_id = ${entry.id}
              `;
            }
            for (const entry of input.roomOrders ?? []) {
              yield* sql`
                UPDATE bot_rooms
                SET category_id = ${entry.categoryId}, position = ${entry.position}, updated_at = ${now}
                WHERE room_id = ${entry.id}
              `;
            }
          }),
        )
        .pipe(mapBotError("Could not reorder bots sidebar."));
      yield* notifyListChanged;
      return { ok: true as const };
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
          input.categoryId !== undefined ? input.categoryId : (existing?.category_id ?? null);
        const maxRoomPosRows =
          existing === null && input.position === undefined
            ? yield* sql<{
                readonly max_pos: number | null;
              }>`SELECT MAX(position) AS max_pos FROM bot_rooms`.pipe(
                Effect.orElseSucceed(
                  () => [] as ReadonlyArray<{ readonly max_pos: number | null }>,
                ),
              )
            : [];
        const position =
          input.position ?? existing?.position ?? (maxRoomPosRows[0]?.max_pos ?? -1) + 1;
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
                    room_id, slug, name, description, category_id, position, project_id, lead_bot_id,
                    mention_hop_count, archived, created_at, updated_at
                  ) VALUES (
                    ${roomId}, ${slug}, ${input.name}, ${description}, ${categoryId}, ${position}, ${projectId},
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
                      position = ${position},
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
          .pipe(mapBotError("Could not save bot room."));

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
          .pipe(mapBotError("Could not clean up room events."));
        yield* sql`DELETE FROM bot_rooms WHERE room_id = ${input.roomId}`.pipe(
          mapBotError("Could not delete bot room."),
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
      const nextMarkdown =
        input.patch.markdown !== undefined
          ? capMemoryMarkdown(input.patch.markdown)
          : existing.memory_markdown;

      yield* sql`
        UPDATE bots
        SET memory_markdown = ${nextMarkdown},
            memory_core = '',
            memory_itches = '',
            memory_journal = '',
            memory_thread_index = '',
            memory_updated_at = ${now},
            updated_at = ${now}
        WHERE bot_id = ${input.botId}
      `.pipe(mapBotError("Could not update bot memory.", input.botId));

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

    const rt: BotRuntime = {
      sql,
      eventBus,
      threadManagement,
      threadLaunchOption,
      managedFolders,
      projectService,
      textGenerators,
      secretRequests,
      emailRequests,
      peerThreadCacheOption,
      peerLinksOption,
      peerMcpOption,
      serverSettingsOption,
      serviceScope,
      getLocalEnvironmentId,
      mutationPermit,
      dispatchTurnPermit,
      remoteSyncPermit,
      inFlightRemoteExpiries,
      inFlightLocalExpiries,
      messageChanges,
      activeRuns,
      pendingSessionDispatches,
      activeReflections,
      nowDateTime,
      nowIso,
      makeId,
      notifyListChanged,
      notifyMessagesChanged,
      getBotRow,
      getRoomRow,
      getAssignmentRow,
      loadRooms,
      get,
      getRoom,
      seedBotOwnedThreadListenerOnce,
    };

    const assignments = makeBotAssignments(rt);
    const messaging = makeBotMessaging(rt);
    const turnDispatch = makeBotTurnDispatch(rt, assignments, messaging);
    const reflection = makeBotReflection(rt);
    const operations = { ...assignments, ...messaging, ...turnDispatch };
    const threadEvents = makeBotThreadEvents(rt, operations);
    const eventActions = makeBotEventActions(rt, operations, reflection);
    const remoteWorkers = makeBotRemoteWorkers(rt, operations, eventActions);

    yield* eventActions.registerEventBusActionExecutor();

    if (eventSink._tag === "Some") {
      // Resume from the durable orchestration event cursor so canonical thread.* lifecycle
      // publications survive restarts without losing terminal run events for remote watches.
      const savedCursor = yield* eventBus
        .getOrchestrationCursor()
        .pipe(Effect.orElseSucceed(() => null));
      if (savedCursor === null) {
        const latestSeq = yield* eventSink.value
          .latestSequence()
          .pipe(Effect.orElseSucceed(() => 0));
        yield* eventBus.setOrchestrationCursor(latestSeq).pipe(Effect.ignore);
      }
      // Fail out of the stream on handler or cursor errors and re-open from the persisted
      // cursor on a bounded retry schedule so a transient failure never advances past sequence N.
      yield* Effect.suspend(() =>
        Effect.gen(function* () {
          const cursor = yield* eventBus
            .getOrchestrationCursor()
            .pipe(Effect.map((value) => value ?? 0));
          yield* eventSink.value
            .stream({ afterSequence: cursor, bounded: false })
            .pipe(
              Stream.runForEach((envelope) =>
                threadEvents
                  .handleOwnedThreadEvent(envelope.event, envelope.sequence)
                  .pipe(Effect.andThen(eventBus.setOrchestrationCursor(envelope.sequence))),
              ),
            );
        }),
      ).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(
            "Bot thread lifecycle listener failed; retrying from persisted cursor",
            {
              message: String(error),
            },
          ),
        ),
        Effect.retry(Schedule.spaced(Duration.seconds(2))),
        Effect.ignore,
        Effect.forkScoped,
      );
    }

    // Backfill default owned-worker thread listeners and recover stranded wakes across restarts.
    yield* remoteWorkers.runStartupRecovery();

    // Re-publish bot snapshots whenever event sources or listeners change so presence and heartbeat badges stay live.
    yield* eventBus.onChange.pipe(
      Stream.runForEach(() => notifyListChanged),
      Effect.ignore,
      Effect.forkScoped,
    );

    const { syncRemoteWorkers, startBackgroundLoops } = yield* remoteWorkers.makeRemoteSync;
    yield* startBackgroundLoops;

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
      assignThread: assignments.assignThread,
      extendThreadLifetime: assignments.extendThreadLifetime,
      listOwnedThreads: assignments.listOwnedThreads,
      listMessages: messaging.listMessages,
      subscribeMessages: messaging.subscribeMessages,
      sendMessage: turnDispatch.sendMessage,
      markRead: messaging.markRead,
      resetContext: messaging.resetContext,
      cancelContextReset: messaging.cancelContextReset,
      reorderSidebar,
      syncRemoteWorkers,
      recordBotMessage: turnDispatch.recordBotMessage,
      recordThreadDispatch: turnDispatch.recordThreadDispatch,
      declineOwnedThreadRequest: assignments.declineOwnedThreadRequest,
      listInbox: turnDispatch.listInbox,
      pushEvent: turnDispatch.pushEvent,
      notifyBotFromThread: assignments.notifyBotFromThread,
      reflectNow: reflection.reflectNow,
      buildWorkerContextForThread: assignments.buildWorkerContextForThread,
    });
  }),
);
