import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  BOT_MAX_MENTION_HOPS,
  BotEventId,
  BotId,
  type BotInboxEvent,
  type BotPushEventInput,
  BotRoomId,
  CommandId,
  MessageId,
  type ModelSelection,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { buildBotTurnPrompt, parseBotMentions, type BotRoomRecentMessage } from "./BotPrompts.ts";
import {
  botError,
  decodeInboxRow,
  encodeModelSelectionJson,
  mapBotError,
  type ActiveBotRunMeta,
  type BotInboxRow,
  type BotRuntime,
  type BotServiceApi,
} from "./BotModel.ts";
import type { makeBotAssignments } from "./BotAssignments.ts";
import type { makeBotMessaging } from "./BotMessaging.ts";

export function makeBotTurnDispatch(
  rt: BotRuntime,
  assignments: ReturnType<typeof makeBotAssignments>,
  messaging: ReturnType<typeof makeBotMessaging>,
) {
  const {
    sql,
    threadManagement,
    projectService,
    dispatchTurnPermit,
    activeRuns,
    pendingSessionDispatches,
    nowDateTime,
    nowIso,
    makeId,
    notifyListChanged,
    getBotRow,
    getRoomRow,
    getAssignmentRow,
    get,
    getRoom,
  } = rt;
  const { listOwnedThreads } = assignments;
  const {
    listMessages,
    insertMessage,
    ensureBotSessionThread,
    loadPendingInbox,
    loadChannelsForBot,
    isBotSessionBusy,
    selectCandidatesForBot,
    resolveReferencedThreadsBlock,
  } = messaging;

  const dispatchBotTurnLocked = Effect.fn("BotService.dispatchBotTurnLocked")(function* (input: {
    readonly botId: BotId;
    readonly roomId: BotRoomId | null;
    readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
    readonly userText?: string;
    readonly promptPrefix?: string;
    readonly referencedPeerThreadsBlock: string;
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

    const effectivePromptPrefix =
      [input.promptPrefix?.trim(), input.referencedPeerThreadsBlock]
        .filter((part): part is string => Boolean(part))
        .join("\n\n") || undefined;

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
      ...(effectivePromptPrefix === undefined ? {} : { promptPrefix: effectivePromptPrefix }),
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
              dm_context_reset_requested = 0,
              dm_prev_release_at = NULL,
              dm_last_released_at = ${now}
          WHERE bot_id = ${bot.id}
        `.pipe(Effect.ignore);
      } else {
        yield* sql`
          UPDATE bot_room_members
          SET context_reset_requested = 0
          WHERE bot_id = ${bot.id} AND room_id = ${input.roomId}
        `.pipe(Effect.ignore);
        yield* sql`
          UPDATE bot_room_sessions
          SET context_release_after = NULL,
              context_reset_requested = 0,
              prev_release_at = NULL,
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

  const dispatchBotTurn = Effect.fn("BotService.dispatchBotTurn")(function* (input: {
    readonly botId: BotId;
    readonly roomId: BotRoomId | null;
    readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
    readonly userText?: string;
    readonly resolvePeerThreadRefs?: boolean;
    readonly promptPrefix?: string;
    readonly modelOverride?: ModelSelection | null;
    readonly mode: "auto" | "steer" | "queue";
    readonly onlyIfIdle?: boolean;
  }) {
    const referencedPeerThreadsBlock =
      input.resolvePeerThreadRefs === true
        ? yield* resolveReferencedThreadsBlock(input.userText)
        : "";
    return yield* dispatchBotTurnLocked({
      ...input,
      referencedPeerThreadsBlock,
    });
  });

  const sendMessage: BotServiceApi["sendMessage"] = Effect.fn("BotService.sendMessage")(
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
        `.pipe(mapBotError("Could not resolve room mentions."));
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
            resolvePeerThreadRefs: true,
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
      `.pipe(mapBotError("Could not update bot DM activity.", input.botId));
      yield* notifyListChanged;

      yield* dispatchBotTurn({
        botId: input.botId,
        roomId: null,
        trigger: "user_message",
        userText: input.text,
        resolvePeerThreadRefs: true,
        mode: "auto",
      });

      return { message, wokeBotIds: [input.botId] };
    },
  );

  const recordBotMessage: BotServiceApi["recordBotMessage"] = Effect.fn(
    "BotService.recordBotMessage",
  )(function* (input) {
    if (input.actionRef != null) {
      const ref = input.actionRef;
      const assignment = yield* getAssignmentRow(ref.threadId, null);
      if (assignment === null || assignment.bot_id !== input.botId) {
        const remoteAssigned = yield* sql<{ readonly environment_key: string }>`
          SELECT environment_key FROM bot_thread_assignments
          WHERE bot_id = ${input.botId} AND thread_id = ${ref.threadId} AND environment_key != ''
          LIMIT 1
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly environment_key: string }>),
        );
        if (remoteAssigned.length > 0) {
          return yield* botError(
            "Remote worker pending requests cannot be bubbled as native cards; send a normal message directing the user to the remote thread.",
            { botId: input.botId },
          );
        }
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
                    req.id === ref.itemId && req.status === "pending" && req.kind === "user_input",
                )
              : records.runtimeRequests.some(
                  (req) =>
                    req.id === ref.itemId && req.status === "pending" && req.kind !== "user_input",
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
        `.pipe(mapBotError("Could not verify room membership.", input.botId));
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

  const recordThreadDispatch: BotServiceApi["recordThreadDispatch"] = Effect.fn(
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
          UPDATE bots
          SET dm_context_release_after = ${releaseAfter}
          WHERE bot_id = ${input.botId} AND dm_context_reset_requested = 0
        `.pipe(Effect.ignore);
      } else {
        yield* sql`
          UPDATE bot_room_sessions
          SET context_release_after = ${releaseAfter}
          WHERE bot_id = ${input.botId} AND room_id = ${roomId} AND context_reset_requested = 0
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
      environmentId: input.environmentId ?? null,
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

  const listInbox: BotServiceApi["listInbox"] = Effect.fn("BotService.listInbox")(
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
      const rows = yield* query.pipe(mapBotError("Could not load bot inbox.", input.botId));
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
          event_id, bot_id, room_id, source, urgency, thread_id, environment_id, project_id,
          title, body, event_stream_id, model_override_json, dedupe_key, is_heartbeat,
          created_at, delivered_at, digested_at
        ) VALUES (
          ${eventId}, ${input.botId}, ${roomId}, ${source}, ${urgency},
          ${input.threadId ?? null}, ${input.environmentId ?? null}, ${input.projectId ?? null},
          ${input.title}, ${input.body}, ${input.eventStreamId ?? null},
          ${modelOverrideJson}, ${dedupeKey}, ${isHeartbeat ? 1 : 0},
          ${createdAt}, NULL, NULL
        )
      `.pipe(mapBotError("Could not store bot inbox event.", input.botId));

      event = {
        id: eventId,
        botId: input.botId,
        roomId,
        source,
        urgency,
        threadId: input.threadId ?? null,
        environmentId: input.environmentId ?? null,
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

  const pushEvent: BotServiceApi["pushEvent"] = Effect.fn("BotService.pushEvent")(
    function* (input) {
      const { event, wokeBot } = yield* pushEventInternal(input);
      return { event, wokeBot };
    },
  );

  return {
    dispatchBotTurnLocked,
    dispatchBotTurn,
    sendMessage,
    recordBotMessage,
    recordThreadDispatch,
    listInbox,
    pushEventInternal,
    pushEvent,
  };
}

export type BotOperations = ReturnType<typeof makeBotAssignments> &
  ReturnType<typeof makeBotMessaging> &
  ReturnType<typeof makeBotTurnDispatch>;
