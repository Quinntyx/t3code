import {
  BotError,
  BotId,
  BotRoomId,
  CommandId,
  type OrchestrationV2DomainEvent,
  RunId,
  StreamEventId,
  ThreadId,
  lifetimeListenerId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { formatElapsedDuration, upsertMarkdownSection } from "./BotPrompts.ts";
import {
  decodeModelSelectionJson,
  formatThreadTimingSummary,
  toIsoDateString,
  type BotRuntime,
} from "./BotModel.ts";
import type { BotOperations } from "./BotTurnDispatch.ts";

export function makeBotThreadEvents(rt: BotRuntime, operations: BotOperations) {
  const {
    sql,
    eventBus,
    threadManagement,
    mutationPermit,
    inFlightLocalExpiries,
    activeRuns,
    pendingSessionDispatches,
    nowDateTime,
    nowIso,
    makeId,
    notifyListChanged,
    getBotRow,
    getAssignmentRow,
  } = rt;
  const {
    scheduleThreadLifetimeEvent,
    emitOwnedThreadLifecycleEvent,
    insertMessage,
    isBotSessionBusy,
    dispatchBotTurn,
  } = operations;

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
      yield* insertMessage({
        botId: meta.botId,
        roomId: meta.roomId,
        role: "bot",
        visibility: "visible",
        kind: "wakeup_silent",
        text: "Checked in · nothing needed attention",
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
      if (status === "completed" && meta.sentBotMessageCount === 0) {
        const eventCount = meta.deliveredEventIds.length;
        const summaryText =
          meta.trigger === "heartbeat"
            ? meta.durableSideEffectCount > 0
              ? "Heartbeat check-in · updated memory silently"
              : "Checked in · nothing needed attention"
            : eventCount > 0
              ? `Processed ${eventCount === 1 ? "1 event" : `${eventCount} events`} silently`
              : meta.durableSideEffectCount > 0
                ? "Woke up · handled silently"
                : "Woke up · no reply sent";
        yield* insertMessage({
          botId: meta.botId,
          roomId: meta.roomId,
          role: "bot",
          visibility: "visible",
          kind: "wakeup_silent",
          text: summaryText,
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

  const emitCanonicalThreadLifecycle = Effect.fn("BotService.emitCanonicalThreadLifecycle")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly eventType:
        | "thread.completed"
        | "thread.failed"
        | "thread.queued_cancelled"
        | "thread.interrupted"
        | "thread.needs_input"
        | "thread.output_submitted"
        | "thread.deleted";
      readonly urgency: 3 | 4;
      readonly title: string;
      readonly payload: Record<string, unknown>;
      readonly runId?: RunId | undefined;
      readonly orchestrationSequence?: number | undefined;
    }) {
      // Collapse thread.stopped, run_interrupt_request, and run.updated(cancelled/interrupted)
      // for the same stopped run onto one deterministic canonical thread.interrupted event.
      const deterministicEventId =
        input.eventType === "thread.interrupted" && input.runId !== undefined
          ? StreamEventId.make(`evt:thread-interrupted:${input.threadId}:${input.runId}`)
          : input.orchestrationSequence !== undefined
            ? StreamEventId.make(`evt:orch:${input.orchestrationSequence}:${input.eventType}`)
            : undefined;
      yield* eventBus
        .emit(
          {
            eventType: input.eventType,
            scope: { kind: "thread", threadId: input.threadId },
            urgency: input.urgency,
            title: input.title,
            payload: input.payload,
          },
          {
            authority: { kind: "system" },
            ...(deterministicEventId !== undefined ? { eventId: deterministicEventId } : {}),
          },
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new BotError({
                message: `Could not publish canonical ${input.eventType} event: ${error.message}`,
                cause: error,
              }),
          ),
        );
    },
  );

  const handleOwnedThreadEvent: (
    event: OrchestrationV2DomainEvent,
    orchestrationSequence?: number,
  ) => Effect.Effect<void, BotError> = Effect.fn("BotService.handleOwnedThreadEvent")(function* (
    event: OrchestrationV2DomainEvent,
    orchestrationSequence?: number,
  ) {
    // 0. Thread deleted: emit canonical thread.deleted into the thread's durable event log
    // (so remote peer cursor-pull thread_watch subscribers observe deletion), then clean up
    // stale local worker assignment and lifetime deadline.
    if (event.type === "thread.deleted") {
      yield* emitCanonicalThreadLifecycle({
        threadId: event.threadId,
        eventType: "thread.deleted",
        urgency: 3,
        title: `Thread deleted: ${event.threadId}`,
        payload: {
          threadId: event.threadId,
          ...(event.runId !== undefined ? { runId: event.runId } : {}),
        },
        orchestrationSequence,
      });
      const assignment = yield* getAssignmentRow(event.threadId, null).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (assignment === null) return;
      if (assignment.lifetime_event_id) {
        yield* eventBus
          .cancelEvent(
            { eventId: StreamEventId.make(assignment.lifetime_event_id) },
            { authority: { kind: "system" } },
          )
          .pipe(Effect.ignore);
      }
      yield* eventBus
        .deleteListener(
          { listenerId: lifetimeListenerId(event.threadId) },
          { authority: { kind: "system" } },
        )
        .pipe(Effect.ignore);
      yield* sql`
        DELETE FROM bot_thread_assignments
        WHERE environment_key = '' AND thread_id = ${event.threadId}
      `.pipe(Effect.ignore);
      yield* notifyListChanged;
      return;
    }

    // 0b. Thread archived / unarchived: pause thread-scoped sources, listeners, and pending events
    // on archive and restore archive-paused state cleanly on unarchive.
    if (event.type === "thread.archived" && event.payload.archivedAt !== null) {
      yield* eventBus.onThreadLifecycle(event.threadId, "archived").pipe(Effect.ignore);
      return;
    }
    if (event.type === "thread.unarchived") {
      yield* eventBus.onThreadLifecycle(event.threadId, "unarchived").pipe(Effect.ignore);
      return;
    }

    // 0c. Manual user turn or stop: synchronize Event Bus listener wait/blocker state.
    // Snooze teardown on unsnooze/pin/settle/archive is owned exclusively by Orchestrator's
    // transactional `thread.snooze.cancel` outbox effect so timer vs user reasons stay exact.
    if (
      event.type === "message.updated" &&
      event.payload.role === "user" &&
      event.payload.creationSource !== "server"
    ) {
      yield* eventBus.onThreadManualMessage(event.threadId).pipe(Effect.ignore);
      return;
    }
    if (event.type === "thread.stopped") {
      yield* eventBus.onThreadStopped(event.threadId).pipe(Effect.ignore);
      yield* emitCanonicalThreadLifecycle({
        threadId: event.threadId,
        eventType: "thread.interrupted",
        urgency: 3,
        title: `Thread stopped: ${event.threadId}`,
        payload: {
          threadId: event.threadId,
          ...(event.runId !== undefined ? { runId: event.runId } : {}),
          status: "cancelled",
        },
        runId: event.runId,
        orchestrationSequence,
      });
      return;
    }
    if (event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request") {
      // A Stop on a stalled or failed thread ends it with no further run event; disarm watches
      // and quota_resume listeners and emit canonical thread.interrupted for remote watchers.
      yield* eventBus.onThreadStopped(event.threadId).pipe(Effect.ignore);
      yield* emitCanonicalThreadLifecycle({
        threadId: event.threadId,
        eventType: "thread.interrupted",
        urgency: 3,
        title: `Thread interrupted: ${event.threadId}`,
        payload: {
          threadId: event.threadId,
          ...(event.runId !== undefined ? { runId: event.runId } : {}),
          status: "interrupted",
        },
        runId: event.runId,
        orchestrationSequence,
      });
      return;
    }

    // 1. Thread settled OR reopened (settledAt === null).
    // Recurring thread-scoped schedules survive settlement (auto-settle runs between scheduled wakes);
    // only thread.deleted and thread.archived clean up thread-scoped event sources and listeners.
    if (event.type === "thread.settled") {
      if (event.payload.settledAt !== null) {
        const settledAtIso =
          typeof event.payload.settledAt === "string"
            ? event.payload.settledAt
            : DateTime.formatIso(event.payload.settledAt);
        yield* eventBus.onThreadSettled(event.threadId).pipe(Effect.ignore);
        yield* eventBus
          .emit(
            {
              eventType: "thread.settled",
              scope: { kind: "thread", threadId: event.threadId },
              urgency: 2,
              title: `Thread settled: "${event.payload.title}"`,
              payload: { threadId: event.threadId, settledAt: settledAtIso },
            },
            {
              authority: { kind: "system" },
              ...(orchestrationSequence !== undefined
                ? {
                    eventId: StreamEventId.make(`evt:orch:${orchestrationSequence}:thread.settled`),
                  }
                : {}),
            },
          )
          .pipe(Effect.ignore);
      }
      const assignment = yield* getAssignmentRow(event.threadId, null).pipe(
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
          const expiresMs = assignment.expires_at ? Date.parse(assignment.expires_at) : Number.NaN;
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
            WHERE environment_key = '' AND thread_id = ${event.threadId}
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
              urgency: 4,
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
            .cancelEvent(
              { eventId: StreamEventId.make(assignment.lifetime_event_id) },
              { authority: { kind: "system" } },
            )
            .pipe(Effect.ignore);
        }
        yield* sql`
          UPDATE bot_thread_assignments
          SET settled_at = ${settledAtIso}, episode_summary = ${fallbackSummary}
          WHERE environment_key = '' AND thread_id = ${event.threadId}
        `.pipe(Effect.ignore);

        yield* mutationPermit.withPermits(1)(
          Effect.gen(function* () {
            const owningBot = yield* getBotRow(botId).pipe(Effect.orElseSucceed(() => null));
            if (
              owningBot !== null &&
              !owningBot.memory_markdown.includes(`[thread:${event.threadId}]`)
            ) {
              const indexLine = `- [${toIsoDateString(settledAtIso)}] ${event.payload.title}: ${fallbackSummary} [thread:${event.threadId}]`;
              const nextMarkdown = upsertMarkdownSection(
                owningBot.memory_markdown,
                "Thread Index",
                [indexLine],
                { replaceToken: new Set([`[thread:${event.threadId}]`]) },
              );
              yield* sql`
                UPDATE bots
                SET memory_markdown = ${nextMarkdown},
                    memory_updated_at = ${settledAtIso},
                    updated_at = ${settledAtIso}
                WHERE bot_id = ${botId}
              `.pipe(Effect.ignore);
            }
          }),
        );
        yield* notifyListChanged;

        yield* emitOwnedThreadLifecycleEvent({
          threadId: event.threadId,
          botId,
          threadTitle: event.payload.title,
          eventType: "thread.settled",
          urgency: 2,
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
        status !== "cancelled" &&
        status !== "rolled_back"
      ) {
        return;
      }
      // A queued cancellation ends only that run, not the thread's active work.
      const queuedCancellation = status === "cancelled" && event.payload.startedAt === null;
      const canonicalEventType = queuedCancellation
        ? "thread.queued_cancelled"
        : status === "failed"
          ? ("thread.failed" as const)
          : status === "completed"
            ? ("thread.completed" as const)
            : ("thread.interrupted" as const);
      yield* emitCanonicalThreadLifecycle({
        threadId: event.threadId,
        eventType: canonicalEventType,
        urgency: status === "failed" ? 4 : 3,
        title: `Thread ${status}: ${event.threadId}`,
        payload: {
          threadId: event.threadId,
          runId: event.payload.id,
          status,
        },
        runId: event.payload.id,
        orchestrationSequence,
      });
      if (queuedCancellation) return;
      const activeMeta = (yield* Ref.get(activeRuns)).get(event.payload.id);
      const pendingMeta =
        activeMeta === undefined
          ? (yield* Ref.get(pendingSessionDispatches)).get(event.threadId)
          : undefined;
      if (activeMeta !== undefined || pendingMeta !== undefined) {
        yield* handleTerminalBotRun(event.payload.id, event.threadId, status);
        return;
      }
      const assignment = yield* getAssignmentRow(event.threadId, null).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (assignment === null) return;
      if (
        (assignment.expired_at !== null || inFlightLocalExpiries.has(event.threadId)) &&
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
          status === "failed"
            ? 4
            : ((status === "interrupted" || status === "cancelled") && shell?.settledAt === null) ||
                hasRemainingTime
              ? 3
              : 2,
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

    // 2b. Structured run output submitted: emit canonical thread.output_submitted so listeners
    // waiting for a run's output observe it immediately.
    if (event.type === "run.output-submitted") {
      yield* emitCanonicalThreadLifecycle({
        threadId: event.threadId,
        eventType: "thread.output_submitted",
        urgency: 3,
        title: `Thread output submitted: ${event.threadId}`,
        payload: {
          threadId: event.threadId,
          runId: event.payload.runId,
          output: event.payload.output.value,
        },
        runId: event.payload.runId,
        orchestrationSequence,
      });
      return;
    }

    // 3. Blocking runtime requests (questions or approvals) on threads.
    if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
      if (
        event.payload.kind !== "auth_refresh" &&
        event.payload.responseCapability.type === "live"
      ) {
        yield* emitCanonicalThreadLifecycle({
          threadId: event.threadId,
          eventType: "thread.needs_input",
          urgency: 4,
          title: `Thread needs input: ${event.threadId}`,
          payload: {
            threadId: event.threadId,
            ...(event.runId !== undefined ? { runId: event.runId } : {}),
            requestId: event.payload.id,
            kind: event.payload.kind,
          },
          orchestrationSequence,
        });
      }
      const assignment = yield* getAssignmentRow(event.threadId, null).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (assignment === null) return;
      const shell = yield* threadManagement
        .getThreadShell(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const isQuestion = event.payload.kind === "user_input";
      const threadTitle = shell?.title ?? event.threadId;
      const title = isQuestion
        ? `Thread asked a question: "${threadTitle}"`
        : `Thread needs approval: "${threadTitle}"`;
      const body = isQuestion
        ? `Pending question (${event.payload.id}). Read with t3_pending_request and either answer on the user's behalf or bubble up via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"question",itemId:"${event.payload.id}"}.`
        : `Pending ${event.payload.kind} approval (${event.payload.id}). You cannot approve permissions, but you can decline via bot_decline_request or bubble up via send_bot_message with actionRef={threadId:"${event.threadId}",kind:"approval",itemId:"${event.payload.id}"}.`;
      yield* emitOwnedThreadLifecycleEvent({
        threadId: event.threadId,
        botId: BotId.make(assignment.bot_id),
        threadTitle,
        eventType: "thread.pending_request",
        urgency: 4,
        dedupeKey: `req:${event.threadId}:${event.payload.id}`,
        title,
        body,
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
      const assignment = yield* getAssignmentRow(event.threadId, null).pipe(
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
        urgency: 4,
        dedupeKey: `item:${event.threadId}:${item.id}`,
        title,
        body,
      });
    }
  });

  return {
    handleTerminalBotRun,
    handleOwnedThreadEvent,
  };
}
