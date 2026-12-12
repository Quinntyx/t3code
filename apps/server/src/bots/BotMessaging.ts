import {
  type Bot,
  type BotChatMessage,
  BotId,
  type BotMessageActionRef,
  BotMessageId,
  type BotRoom,
  BotRoomId,
  CommandId,
  EnvironmentId,
  type ModelSelection,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { BOT_PROMPT_MAX_PENDING_EVENTS, type BotChannelDigest } from "./BotPrompts.ts";
import {
  CONTEXT_RESET_NOTICE_TEXT,
  botError,
  decodeInboxRow,
  decodeMessageRow,
  encodeActionRefJson,
  mapBotError,
  type BotInboxRow,
  type BotMessageRow,
  type BotRuntime,
  type BotServiceApi,
  type RoomSessionRow,
} from "./BotModel.ts";

export function makeBotMessaging(rt: BotRuntime) {
  const {
    sql,
    threadManagement,
    managedFolders,
    projectService,
    peerThreadCacheOption,
    serviceScope,
    getLocalEnvironmentId,
    mutationPermit,
    messageChanges,
    nowIso,
    makeId,
    notifyListChanged,
    notifyMessagesChanged,
    getBotRow,
    getRoomRow,
    loadRooms,
    getRoom,
  } = rt;

  const listMessages: BotServiceApi["listMessages"] = Effect.fn("BotService.listMessages")(
    function* (input) {
      const limit = input.limit ?? 200;
      let rows: ReadonlyArray<BotMessageRow> =
        input.roomId !== undefined
          ? yield* sql<BotMessageRow>`
            SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at
            FROM (
              SELECT * FROM (
                SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at, rowid AS _rowid
                FROM bot_messages
                WHERE room_id = ${input.roomId} AND visibility = 'visible'
                ORDER BY created_at DESC, rowid DESC
                LIMIT ${limit}
              )
              UNION ALL
              SELECT * FROM (
                SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at, rowid AS _rowid
                FROM bot_messages
                WHERE room_id = ${input.roomId} AND visibility != 'visible'
                ORDER BY created_at DESC, rowid DESC
                LIMIT ${limit}
              )
            )
            ORDER BY created_at ASC, _rowid ASC
          `.pipe(mapBotError("Could not load room messages."))
          : input.botId !== undefined
            ? yield* sql<BotMessageRow>`
              SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at
              FROM (
                SELECT * FROM (
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at, rowid AS _rowid
                  FROM bot_messages
                  WHERE bot_id = ${input.botId} AND room_id IS NULL AND visibility = 'visible'
                  ORDER BY created_at DESC, rowid DESC
                  LIMIT ${limit}
                )
                UNION ALL
                SELECT * FROM (
                  SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at, rowid AS _rowid
                  FROM bot_messages
                  WHERE bot_id = ${input.botId} AND room_id IS NULL AND visibility != 'visible'
                  ORDER BY created_at DESC, rowid DESC
                  LIMIT ${limit}
                )
              )
              ORDER BY created_at ASC, _rowid ASC
            `.pipe(mapBotError("Could not load bot messages.", input.botId))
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
                SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at
                FROM bot_messages
                WHERE room_id = ${input.roomId} AND ${sql.in("message_id", missingIds)}
                ORDER BY created_at ASC, rowid ASC
              `.pipe(mapBotError("Could not hydrate channel trace messages."))
              : yield* sql<BotMessageRow>`
                SELECT message_id, bot_id, room_id, role, visibility, kind, text, run_id, thread_id, environment_id, action_ref_json, created_at
                FROM bot_messages
                WHERE bot_id = ${input.botId!} AND ${sql.in("message_id", missingIds)}
                ORDER BY created_at ASC, rowid ASC
              `.pipe(mapBotError("Could not hydrate bot trace messages.", input.botId));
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
    },
  );

  const subscribeMessages: BotServiceApi["subscribeMessages"] = (input) =>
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
    readonly environmentId?: EnvironmentId | null;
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
        run_id, thread_id, environment_id, action_ref_json, created_at
      ) VALUES (
        ${messageId}, ${input.botId}, ${input.roomId}, ${input.role}, ${input.visibility},
        ${input.kind}, ${input.text}, ${input.runId ?? null}, ${input.threadId ?? null},
        ${input.environmentId ?? null}, ${actionRefJson}, ${createdAt}
      )
    `.pipe(mapBotError("Could not persist bot message."));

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
      environmentId: input.environmentId ?? null,
      actionRef: input.actionRef ?? null,
      createdAt,
    } satisfies BotChatMessage;
  });

  const markRead: BotServiceApi["markRead"] = Effect.fn("BotService.markRead")(function* (input) {
    const now = yield* nowIso;
    if (input.roomId !== undefined) {
      yield* sql`
          UPDATE bot_rooms SET last_read_at = ${now} WHERE room_id = ${input.roomId}
        `.pipe(mapBotError("Could not mark room read."));
    } else if (input.botId !== undefined) {
      yield* sql`
          UPDATE bots SET last_read_at = ${now} WHERE bot_id = ${input.botId}
        `.pipe(mapBotError("Could not mark bot DM read.", input.botId));
    }
    yield* notifyListChanged;
    return { ok: true as const };
  });

  const resetContext: BotServiceApi["resetContext"] = Effect.fn("BotService.resetContext")(
    function* (input) {
      const now = yield* nowIso;
      const roomId = input.roomId ?? null;
      if (roomId === null) {
        const botRow = yield* getBotRow(input.botId);
        if (botRow === null) {
          return yield* botError("Bot not found.", { botId: input.botId });
        }
        // Idempotent: repeat reset while already scheduled leaves timestamps and messages untouched.
        if (botRow.dm_context_reset_requested === 1) {
          return { botId: input.botId, roomId, resetScheduled: true as const };
        }
        yield* sql`
        UPDATE bots
        SET dm_prev_release_at = dm_context_release_after,
            dm_context_release_after = ${now},
            dm_context_reset_requested = 1,
            updated_at = ${now}
        WHERE bot_id = ${input.botId}
      `.pipe(mapBotError("Could not schedule bot DM context reset.", input.botId));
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
        const [memberRows, sessionRows] = yield* Effect.all([
          sql<{ readonly context_reset_requested: number }>`
          SELECT context_reset_requested FROM bot_room_members
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(
            Effect.orElseSucceed(
              () => [] as ReadonlyArray<{ readonly context_reset_requested: number }>,
            ),
          ),
          sql<{ readonly context_reset_requested: number }>`
          SELECT context_reset_requested FROM bot_room_sessions
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(
            Effect.orElseSucceed(
              () => [] as ReadonlyArray<{ readonly context_reset_requested: number }>,
            ),
          ),
        ]);
        if (
          (memberRows[0]?.context_reset_requested ?? 0) === 1 ||
          (sessionRows[0]?.context_reset_requested ?? 0) === 1
        ) {
          return { botId: input.botId, roomId, resetScheduled: true as const };
        }
        yield* sql`
        UPDATE bot_room_members
        SET context_reset_requested = 1
        WHERE room_id = ${roomId} AND bot_id = ${input.botId}
      `.pipe(mapBotError("Could not schedule bot room context reset.", input.botId));
        yield* sql`
        UPDATE bot_room_sessions
        SET prev_release_at = context_release_after,
            context_release_after = ${now},
            context_reset_requested = 1,
            updated_at = ${now}
        WHERE bot_id = ${input.botId} AND room_id = ${roomId}
      `.pipe(mapBotError("Could not schedule bot room context reset.", input.botId));
      }
      yield* insertMessage({
        botId: input.botId,
        roomId,
        role: "system",
        visibility: "visible",
        kind: "event_notice",
        text: CONTEXT_RESET_NOTICE_TEXT,
      }).pipe(Effect.ignore);
      yield* notifyListChanged;
      return { botId: input.botId, roomId, resetScheduled: true as const };
    },
    mutationPermit.withPermits(1),
  );

  const cancelContextReset: BotServiceApi["cancelContextReset"] = Effect.fn(
    "BotService.cancelContextReset",
  )(function* (input) {
    const now = yield* nowIso;
    const roomId = input.roomId ?? null;
    let cancelled = false;
    if (roomId === null) {
      const botRow = yield* getBotRow(input.botId);
      if (botRow === null) {
        return yield* botError("Bot not found.", { botId: input.botId });
      }
      if (botRow.dm_context_reset_requested === 1) {
        cancelled = true;
        yield* sql`
          UPDATE bots
          SET dm_context_reset_requested = 0,
              dm_context_release_after = dm_prev_release_at,
              dm_prev_release_at = NULL,
              updated_at = ${now}
          WHERE bot_id = ${input.botId}
        `.pipe(mapBotError("Could not cancel bot DM context reset.", input.botId));
      }
    } else {
      const room = yield* getRoom(roomId);
      if (room === null || room.archived) {
        return yield* botError("Channel not found.", { botId: input.botId });
      }
      const [memberRows, sessionRows] = yield* Effect.all([
        sql<{ readonly context_reset_requested: number }>`
          SELECT context_reset_requested FROM bot_room_members
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly context_reset_requested: number }>,
          ),
        ),
        sql<{ readonly context_reset_requested: number }>`
          SELECT context_reset_requested FROM bot_room_sessions
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly context_reset_requested: number }>,
          ),
        ),
      ]);
      if (
        (memberRows[0]?.context_reset_requested ?? 0) === 1 ||
        (sessionRows[0]?.context_reset_requested ?? 0) === 1
      ) {
        cancelled = true;
        yield* sql`
          UPDATE bot_room_members
          SET context_reset_requested = 0
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(mapBotError("Could not cancel bot room context reset.", input.botId));
        yield* sql`
          UPDATE bot_room_sessions
          SET context_reset_requested = 0,
              context_release_after = prev_release_at,
              prev_release_at = NULL,
              updated_at = ${now}
          WHERE bot_id = ${input.botId} AND room_id = ${roomId}
        `.pipe(mapBotError("Could not cancel bot room context reset.", input.botId));
      }
    }
    if (cancelled) {
      // Remove the trailing reset-scheduled notice if no newer messages were posted after it.
      const latestMsgRows =
        roomId === null
          ? yield* sql<{
              readonly message_id: string;
              readonly kind: string;
              readonly text: string;
            }>`
              SELECT message_id, kind, text FROM bot_messages
              WHERE bot_id = ${input.botId} AND room_id IS NULL
              ORDER BY created_at DESC, rowid DESC
              LIMIT 1
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>))
          : yield* sql<{
              readonly message_id: string;
              readonly kind: string;
              readonly text: string;
            }>`
              SELECT message_id, kind, text FROM bot_messages
              WHERE room_id = ${roomId} AND bot_id = ${input.botId}
              ORDER BY created_at DESC, rowid DESC
              LIMIT 1
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
      const latest = latestMsgRows[0];
      if (latest && latest.kind === "event_notice" && latest.text === CONTEXT_RESET_NOTICE_TEXT) {
        yield* sql`DELETE FROM bot_messages WHERE message_id = ${latest.message_id}`.pipe(
          Effect.ignore,
        );
        yield* notifyMessagesChanged({ botId: roomId === null ? input.botId : null, roomId });
      }
      yield* notifyListChanged;
    }
    return { botId: input.botId, roomId, cancelled };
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
        mapBotError("Could not prepare workspace for bot DM session.", bot.id),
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
        .pipe(mapBotError("Could not create bot DM session thread.", bot.id));
      const dmCreatedAt = yield* nowIso;
      yield* sql`
        UPDATE bots
        SET dm_thread_id = ${threadId},
            dm_context_release_after = NULL,
            dm_context_reset_requested = 0,
            dm_prev_release_at = NULL,
            dm_last_released_at = CASE
              WHEN dm_context_reset_requested = 1 THEN ${dmCreatedAt}
              ELSE dm_last_released_at
            END,
            updated_at = ${dmCreatedAt}
        WHERE bot_id = ${bot.id}
      `.pipe(mapBotError("Could not store bot DM session thread.", bot.id));
      yield* notifyListChanged;
      return { threadId, projectId: scratch.projectId, contextReleaseAfter: null };
    }

    // Per-room session so brainstorming in #room never leaks into DM or another room!
    const sessionRows = yield* sql<RoomSessionRow>`
      SELECT * FROM bot_room_sessions WHERE bot_id = ${bot.id} AND room_id = ${roomId}
    `.pipe(mapBotError("Could not read bot room session.", bot.id));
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
            mapBotError("Could not prepare workspace for room session.", bot.id),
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
      .pipe(mapBotError("Could not create bot room session thread.", bot.id));

    yield* sql`
      INSERT INTO bot_room_sessions (
        bot_id, room_id, provider_thread_id, context_release_after,
        context_reset_requested, prev_release_at, last_released_at, created_at, updated_at
      )
      VALUES (${bot.id}, ${roomId}, ${threadId}, NULL, 0, NULL, NULL, ${now}, ${now})
      ON CONFLICT(bot_id, room_id) DO UPDATE SET
        provider_thread_id = excluded.provider_thread_id,
        context_release_after = NULL,
        context_reset_requested = 0,
        prev_release_at = NULL,
        updated_at = excluded.updated_at
    `.pipe(mapBotError("Could not store bot room session.", bot.id));
    yield* sql`
      UPDATE bot_room_members
      SET context_reset_requested = 0
      WHERE bot_id = ${bot.id} AND room_id = ${roomId}
    `.pipe(Effect.ignore);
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
          event_id, bot_id, room_id, source, urgency, thread_id, environment_id, project_id,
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
      `.pipe(mapBotError("Could not read bot inbox.", botId));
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
          `.pipe(mapBotError("Could not read bot DM inbox.", botId))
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
          `.pipe(mapBotError("Could not read bot room inbox.", botId));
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

  // Resolve same-machine and cross-environment thread references (`[Title](/<envId>/<threadId>)`)
  // OUTSIDE dispatchTurnPermit in parallel with a bounded 3s timeout so offline peers never stall bots.
  const resolveReferencedThreadsBlock = Effect.fn("BotService.resolveReferencedThreadsBlock")(
    function* (userText: string | undefined) {
      if (!userText) return "";
      const localEnvId = yield* getLocalEnvironmentId;
      const refMatches = userText.matchAll(
        /\[[^\]]*\]\(\/([A-Za-z0-9._:-]+)\/([A-Za-z0-9._:-]+)\)/g,
      );
      const seenRefs = new Set<string>();
      const targets: Array<{ readonly envId: EnvironmentId; readonly threadId: ThreadId }> = [];
      for (const match of refMatches) {
        if (targets.length >= 4) break;
        const rawEnvId = match[1];
        const rawThreadId = match[2];
        if (!rawEnvId || !rawThreadId) continue;
        const refEnvId = EnvironmentId.make(rawEnvId);
        const refThreadId = ThreadId.make(rawThreadId);
        const refKey = `${refEnvId}\0${refThreadId}`;
        if (seenRefs.has(refKey)) continue;
        seenRefs.add(refKey);
        targets.push({ envId: refEnvId, threadId: refThreadId });
      }
      if (targets.length === 0) return "";

      const escapeXmlAttr = (value: string) =>
        value
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
      // Prevent untrusted transcript bodies from closing <peer_thread> / <referenced_peer_threads>.
      const escapeXmlBody = (value: string) => value.replaceAll("</", "&lt;/");

      const resolveOne = Effect.fn("BotService.resolveOneReferencedThread")(function* (target: {
        readonly envId: EnvironmentId;
        readonly threadId: ThreadId;
      }) {
        const isSameMachine = localEnvId !== null && target.envId === localEnvId;
        if (isSameMachine) {
          const localRecords = yield* threadManagement
            .getThreadRecords(target.threadId, ["messages"])
            .pipe(Effect.orElseSucceed(() => null));
          if (localRecords === null || localRecords.thread.deletedAt !== null) return null;
          const localSummary = localRecords.messages
            .filter(
              (msg) =>
                (msg.role === "user" || msg.role === "assistant") && msg.text.trim().length > 0,
            )
            .slice(-20)
            .map((msg) => `**${msg.role === "user" ? "User" : "Assistant"}:** ${msg.text.trim()}`)
            .join("\n\n")
            .slice(0, 6_000);
          const localProject = yield* projectService
            .getById(localRecords.thread.projectId)
            .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
          const localProjectName = localProject._tag === "Some" ? localProject.value.title : null;
          const projectAttr = localProjectName
            ? ` project="${escapeXmlAttr(localProjectName)}"`
            : "";
          return `<peer_thread environmentId="${escapeXmlAttr(target.envId)}" threadId="${escapeXmlAttr(target.threadId)}" title="${escapeXmlAttr(localRecords.thread.title ?? target.threadId)}"${projectAttr}>\n${escapeXmlBody(localSummary || "(No messages yet.)")}\n</peer_thread>`;
        }
        if (peerThreadCacheOption._tag !== "Some") return null;
        const cache = peerThreadCacheOption.value;
        const timedRead = yield* cache
          .read({ environmentId: target.envId, threadId: target.threadId })
          .pipe(
            Effect.orElseSucceed(() => null),
            Effect.timeoutOption(Duration.seconds(3)),
          );
        let snap = timedRead._tag === "Some" ? (timedRead.value?.snapshot ?? null) : null;
        if (snap === null && timedRead._tag === "None") {
          snap = yield* cache
            .getCached(target.envId, target.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          yield* cache
            .warm({ environmentId: target.envId, threadId: target.threadId, reason: "mention" })
            .pipe(Effect.ignore, Effect.forkIn(serviceScope));
        }
        if (snap === null) return null;
        const projectAttr = snap.projectName ? ` project="${escapeXmlAttr(snap.projectName)}"` : "";
        const staleAttr = snap.stale ? ` stale="true"` : "";
        return `<peer_thread environmentId="${escapeXmlAttr(snap.environmentId)}" threadId="${escapeXmlAttr(snap.threadId)}" title="${escapeXmlAttr(snap.title ?? snap.threadId)}"${projectAttr}${staleAttr}>\n${escapeXmlBody(snap.summaryMarkdown.slice(0, 6_000))}\n</peer_thread>`;
      });

      const resolved = yield* Effect.forEach(targets, resolveOne, { concurrency: 4 }).pipe(
        Effect.timeoutOption(Duration.seconds(3)),
      );
      const threadBlocks =
        resolved._tag === "Some"
          ? resolved.value.filter((block): block is string => block !== null)
          : [];
      return threadBlocks.length > 0
        ? `<referenced_peer_threads>\n${threadBlocks.join("\n")}\n</referenced_peer_threads>`
        : "";
    },
  );

  return {
    listMessages,
    subscribeMessages,
    insertMessage,
    markRead,
    resetContext,
    cancelContextReset,
    ensureBotSessionThread,
    loadPendingInbox,
    loadChannelsForBot,
    isBotSessionBusy,
    selectCandidatesForBot,
    resolveReferencedThreadsBlock,
  };
}
