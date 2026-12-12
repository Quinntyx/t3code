import {
  BotId,
  BotRoomId,
  EnvironmentId,
  RunId,
  type RuntimeMode,
  StreamEventId,
  ThreadId,
  lifetimeListenerId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { formatEpisodeThreadToken, upsertMarkdownSection } from "./BotPrompts.ts";
import {
  decodeModelSelectionJson,
  decodeRuntimeMode,
  formatThreadTimingSummary,
  toIsoDateString,
  type BotAssignmentRow,
  type BotRuntime,
  type BotServiceApi,
} from "./BotModel.ts";
import type { makeBotEventActions } from "./BotEventActions.ts";
import type { BotOperations } from "./BotTurnDispatch.ts";

const RemoteThreadSyncResult = Schema.Struct({
  thread: Schema.Struct({
    threadId: ThreadId,
    title: Schema.String,
    status: Schema.String,
    settled: Schema.Boolean,
    settledAt: Schema.optional(Schema.NullOr(Schema.String)),
    pendingRequestCount: Schema.optional(Schema.Number),
  }),
  recentRuns: Schema.optional(
    Schema.Array(
      Schema.Struct({
        runId: RunId,
        status: Schema.String,
      }),
    ),
  ),
  items: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        status: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

export function makeBotRemoteWorkers(
  rt: BotRuntime,
  operations: BotOperations,
  eventActions: ReturnType<typeof makeBotEventActions>,
) {
  const {
    sql,
    eventBus,
    peerThreadCacheOption,
    peerLinksOption,
    peerMcpOption,
    serviceScope,
    getLocalEnvironmentId,
    mutationPermit,
    remoteSyncPermit,
    inFlightRemoteExpiries,
    nowDateTime,
    nowIso,
    notifyListChanged,
    getBotRow,
    seedBotOwnedThreadListenerOnce,
  } = rt;
  const {
    scheduleThreadLifetimeEvent,
    emitOwnedThreadLifecycleEvent,
    isBotSessionBusy,
    dispatchBotTurn,
  } = operations;
  const { interruptRemoteWorkerForLifetime } = eventActions;

  const runStartupRecovery: () => Effect.Effect<void> = Effect.fn("BotService.runStartupRecovery")(
    function* () {
      // Backfill default owned-worker thread listeners for pre-existing bots in upgraded databases.
      const unseededBots = yield* sql<{ readonly bot_id: string }>`
      SELECT bot_id FROM bots WHERE archived = 0 AND thread_listener_seeded = 0
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly bot_id: string }>));
      for (const row of unseededBots) {
        yield* seedBotOwnedThreadListenerOnce(BotId.make(row.bot_id));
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
            (row.urgency === "when_idle" || row.urgency === "interrupt") &&
            row.delivery_attempts < 2;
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
    },
  );

  const makeRemoteSync = Effect.gen(function* () {
    // Rolling cursor for settled remote rows so reopen detection never starves active workers.
    const settledSyncCursorRef = yield* Ref.make<string>("");

    const cleanupUnlinkedEnvironment = Effect.fn("BotService.cleanupUnlinkedEnvironment")(
      function* (environmentId: EnvironmentId) {
        const now = yield* nowIso;
        const rows = yield* sql<BotAssignmentRow>`
          SELECT * FROM bot_thread_assignments WHERE environment_key = ${environmentId}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotAssignmentRow>));
        for (const row of rows) {
          if (row.lifetime_event_id) {
            yield* eventBus
              .cancelEvent(
                { eventId: StreamEventId.make(row.lifetime_event_id) },
                { authority: { kind: "system" } },
              )
              .pipe(Effect.ignore);
          }
          yield* eventBus
            .deleteListener(
              { listenerId: lifetimeListenerId(row.thread_id, row.environment_key) },
              { authority: { kind: "system" } },
            )
            .pipe(Effect.ignore);
        }
        if (rows.length > 0) {
          yield* sql`
            UPDATE bot_thread_assignments
            SET settled_at = COALESCE(settled_at, ${now}),
                last_observed_run_status = CASE
                  WHEN settled_at IS NULL THEN 'interrupted'
                  ELSE last_observed_run_status
                END,
                lifetime_event_id = NULL
            WHERE environment_key = ${environmentId}
          `.pipe(Effect.ignore);
          yield* notifyListChanged;
        }
      },
    );

    // Observe remote worker threads over the standard peer MCP `t3_thread_read` link (matching
    // RemoteDelegation — works over one-way links with zero custom HTTP endpoints or outboxes).
    const syncRemoteWorkers: BotServiceApi["syncRemoteWorkers"] = Effect.fn(
      "BotService.syncRemoteWorkers",
    )(function* (targetEnvId?: EnvironmentId) {
      if (peerMcpOption._tag !== "Some") return;
      const localEnvId = yield* getLocalEnvironmentId;
      if (localEnvId !== null && targetEnvId !== undefined && localEnvId === targetEnvId) return;

      // Always sync ALL unsettled remote workers (never starved by historical settled rows),
      // plus a rolling slice of settled remote rows to catch reopens.
      const unsettledRows =
        targetEnvId !== undefined
          ? yield* sql<BotAssignmentRow>`
              SELECT * FROM bot_thread_assignments
              WHERE environment_key = ${targetEnvId} AND settled_at IS NULL
              ORDER BY assigned_at ASC
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotAssignmentRow>))
          : yield* sql<BotAssignmentRow>`
              SELECT * FROM bot_thread_assignments
              WHERE environment_key != '' AND settled_at IS NULL
              ORDER BY assigned_at ASC
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotAssignmentRow>));

      const settledCursor = yield* Ref.get(settledSyncCursorRef);
      const settledBatch =
        targetEnvId !== undefined
          ? yield* sql<BotAssignmentRow>`
              SELECT * FROM bot_thread_assignments
              WHERE environment_key = ${targetEnvId} AND settled_at IS NOT NULL
              ORDER BY assigned_at DESC
              LIMIT 25
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotAssignmentRow>))
          : yield* sql<BotAssignmentRow>`
              SELECT * FROM bot_thread_assignments
              WHERE environment_key != '' AND settled_at IS NOT NULL
                AND (environment_key || char(0) || thread_id) > ${settledCursor}
              ORDER BY environment_key ASC, thread_id ASC
              LIMIT 25
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotAssignmentRow>));
      if (targetEnvId === undefined) {
        const lastSettled = settledBatch.at(-1);
        yield* Ref.set(
          settledSyncCursorRef,
          lastSettled && settledBatch.length === 25
            ? `${lastSettled.environment_key}\0${lastSettled.thread_id}`
            : "",
        );
      }

      const rowsByEnv = new Map<string, Array<BotAssignmentRow>>();
      for (const row of [...unsettledRows, ...settledBatch]) {
        if (row.environment_key === "") continue;
        if (localEnvId !== null && row.environment_key === localEnvId) continue;
        const list = rowsByEnv.get(row.environment_key) ?? [];
        list.push(row);
        rowsByEnv.set(row.environment_key, list);
      }

      const nowDt = yield* nowDateTime;
      const nowMs = DateTime.toEpochMillis(nowDt);
      const nowIsoStr = DateTime.formatIso(nowDt);

      for (const [envKey, envRows] of rowsByEnv) {
        const remoteEnvId = EnvironmentId.make(envKey);
        // Skip environments that are no longer linked so removed peers never stall sweeps.
        if (peerLinksOption._tag === "Some") {
          const link = yield* peerLinksOption.value
            .get(remoteEnvId)
            .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
          if (link._tag === "None") continue;
        }

        for (const row of envRows) {
          const threadId = ThreadId.make(row.thread_id);
          const botId = BotId.make(row.bot_id);
          const botRow = yield* getBotRow(botId).pipe(Effect.orElseSucceed(() => null));
          if (botRow === null || botRow.archived === 1) continue;
          const decodedMode = decodeRuntimeMode(botRow.runtime_mode);
          const runtimeMode: RuntimeMode =
            decodedMode._tag === "Some" ? decodedMode.value : "approval-required";

          const readResult = yield* peerMcpOption.value
            .call({
              environmentId: remoteEnvId,
              tool: "t3_thread_read",
              arguments: {
                threadId,
                view: "activity",
                limit: 10,
                runLimit: 5,
              },
              limits: {
                runtimeMode,
                interactionMode: "default",
              },
              success: RemoteThreadSyncResult,
            })
            .pipe(Effect.result);

          if (readResult._tag === "Failure") {
            if (readResult.failure.code === "thread_not_found") {
              if (row.lifetime_event_id) {
                yield* eventBus
                  .cancelEvent(
                    { eventId: StreamEventId.make(row.lifetime_event_id) },
                    { authority: { kind: "system" } },
                  )
                  .pipe(Effect.ignore);
              }
              yield* eventBus
                .deleteListener(
                  { listenerId: lifetimeListenerId(row.thread_id, row.environment_key) },
                  { authority: { kind: "system" } },
                )
                .pipe(Effect.ignore);
              yield* sql`
                DELETE FROM bot_thread_assignments
                WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
              `.pipe(Effect.ignore);
              yield* notifyListChanged;
              continue;
            }
            // Short-circuit this environment on the first transport/offline failure so an offline
            // peer cannot burn probeTimeout * N holding remoteSyncPermit.
            break;
          }

          const remoteThread = readResult.success.thread;
          const remoteTitle = remoteThread.title || row.thread_id;
          const latestRun = readResult.success.recentRuns?.[0] ?? null;
          const hasPendingBlockerItem = (readResult.success.items ?? []).some(
            (item) =>
              (item.type === "secret_request" || item.type === "email_request") &&
              item.status === "waiting",
          );
          const hasPendingBlocker =
            (remoteThread.pendingRequestCount ?? 0) > 0 || hasPendingBlockerItem;

          // 1. Emit run-completion or pending-input/secret/email notifications once per observed run transition.
          if (
            hasPendingBlocker &&
            (row.last_observed_run_status !== "waiting" ||
              row.last_observed_run_id !== (latestRun?.runId ?? null))
          ) {
            yield* sql`
              UPDATE bot_thread_assignments
              SET last_observed_run_id = ${latestRun?.runId ?? null},
                  last_observed_run_status = 'waiting'
              WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
            `.pipe(Effect.ignore);
            yield* emitOwnedThreadLifecycleEvent({
              threadId,
              environmentId: remoteEnvId,
              botId,
              threadTitle: remoteTitle,
              eventType: "thread.pending_request",
              urgency: 4,
              dedupeKey: `remote-wait:${remoteEnvId}:${threadId}:${latestRun?.runId ?? "none"}`,
              title: `Thread needs input: "${remoteTitle}"`,
              body: `Pending request on remote thread "${threadId}" (environmentId="${remoteEnvId}"). Inspect with t3_pending_request(environmentId="${remoteEnvId}", threadId="${threadId}") or notify the user via send_bot_message (without actionRef) to open that remote thread.`,
            });
          } else if (
            latestRun !== null &&
            latestRun.status === "running" &&
            (latestRun.runId !== row.last_observed_run_id ||
              row.last_observed_run_status !== "running")
          ) {
            yield* sql`
              UPDATE bot_thread_assignments
              SET last_observed_run_id = ${latestRun.runId},
                  last_observed_run_status = 'running'
              WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
            `.pipe(Effect.ignore);
            yield* notifyListChanged;
          } else if (
            latestRun !== null &&
            (latestRun.status === "completed" ||
              latestRun.status === "failed" ||
              latestRun.status === "interrupted" ||
              latestRun.status === "cancelled") &&
            (latestRun.runId !== row.last_observed_run_id ||
              latestRun.status !== row.last_observed_run_status)
          ) {
            yield* sql`
              UPDATE bot_thread_assignments
              SET last_observed_run_id = ${latestRun.runId},
                  last_observed_run_status = ${latestRun.status}
              WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
            `.pipe(Effect.ignore);
            const status = latestRun.status;
            const isUnsettled = !remoteThread.settled;
            yield* emitOwnedThreadLifecycleEvent({
              threadId,
              environmentId: remoteEnvId,
              botId,
              threadTitle: remoteTitle,
              eventType:
                status === "failed"
                  ? "thread.run_failed"
                  : status === "interrupted" || status === "cancelled"
                    ? "thread.run_stopped"
                    : "thread.run_completed",
              urgency:
                status === "failed"
                  ? 4
                  : (status === "interrupted" || status === "cancelled") && isUnsettled
                    ? 3
                    : 2,
              dedupeKey: `run:${threadId}:${latestRun.runId}:${status}`,
              title:
                status === "failed"
                  ? `Thread failed: "${remoteTitle}"`
                  : status === "interrupted" || status === "cancelled"
                    ? `Thread stopped (${status}): "${remoteTitle}"`
                    : `Thread finished turn: "${remoteTitle}"`,
              body:
                status === "failed"
                  ? `The remote thread run failed on ${remoteEnvId}. Use t3_thread_read(environmentId="${remoteEnvId}", threadId="${threadId}") to inspect.`
                  : status === "interrupted" || status === "cancelled"
                    ? `The remote thread run was ${status} while still unsettled. Inspect with t3_thread_read(environmentId="${remoteEnvId}", threadId="${threadId}").`
                    : `Run completed on ${remoteEnvId}. Use t3_thread_read(environmentId="${remoteEnvId}", threadId="${threadId}") to inspect the result.`,
            });
            if (peerThreadCacheOption._tag === "Some") {
              yield* peerThreadCacheOption.value
                .warm({
                  environmentId: remoteEnvId,
                  threadId,
                  reason: "worker_callback",
                })
                .pipe(Effect.ignore, Effect.forkIn(serviceScope));
            }
          }

          // 2. Reconcile settled / reopened state (and restore lifetime deadline on reopen).
          if (!remoteThread.settled && row.settled_at !== null) {
            yield* sql`
              UPDATE bot_thread_assignments
              SET settled_at = NULL
              WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
            `.pipe(Effect.ignore);
            if (row.expires_at !== null && row.expired_at === null) {
              const expiresMs = Date.parse(row.expires_at);
              if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
                const remainingMinutes = Math.max(1, Math.ceil((expiresMs - nowMs) / 60_000));
                const restoredEventId = yield* scheduleThreadLifetimeEvent({
                  threadId,
                  environmentId: remoteEnvId,
                  botId,
                  lifetimeMinutes: row.lifetime_minutes ?? remainingMinutes,
                  expiresAt: row.expires_at,
                  previousEventId: null,
                }).pipe(Effect.orElseSucceed(() => null));
                if (restoredEventId !== null) {
                  yield* sql`
                    UPDATE bot_thread_assignments
                    SET lifetime_event_id = ${restoredEventId}
                    WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
                  `.pipe(Effect.ignore);
                }
              }
            }
            yield* notifyListChanged;
          } else if (remoteThread.settled && row.settled_at === null) {
            const settledAtIso = remoteThread.settledAt ?? nowIsoStr;
            const timing = formatThreadTimingSummary({ ...row, settled_at: settledAtIso });
            const fallbackSummary =
              row.episode_summary.trim() || (timing ? `Settled (${timing})` : "Settled");
            if (row.lifetime_event_id) {
              yield* eventBus
                .cancelEvent(
                  { eventId: StreamEventId.make(row.lifetime_event_id) },
                  { authority: { kind: "system" } },
                )
                .pipe(Effect.ignore);
            }
            yield* eventBus
              .deleteListener(
                { listenerId: lifetimeListenerId(row.thread_id, row.environment_key) },
                { authority: { kind: "system" } },
              )
              .pipe(Effect.ignore);
            yield* sql`
              UPDATE bot_thread_assignments
              SET settled_at = ${settledAtIso}, episode_summary = ${fallbackSummary}
              WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
            `.pipe(Effect.ignore);
            yield* mutationPermit.withPermits(1)(
              Effect.gen(function* () {
                const owningBot = yield* getBotRow(botId).pipe(Effect.orElseSucceed(() => null));
                const remoteIndexToken = formatEpisodeThreadToken({
                  environmentId: row.environment_key,
                  threadId: row.thread_id,
                });
                if (owningBot !== null && !owningBot.memory_markdown.includes(remoteIndexToken)) {
                  const indexLine = `- [${toIsoDateString(settledAtIso)}] ${remoteTitle}: ${fallbackSummary} ${remoteIndexToken}`;
                  const nextMarkdown = upsertMarkdownSection(
                    owningBot.memory_markdown,
                    "Thread Index",
                    [indexLine],
                    { replaceToken: new Set([remoteIndexToken]) },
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
              threadId,
              environmentId: remoteEnvId,
              botId,
              threadTitle: remoteTitle,
              eventType: "thread.settled",
              urgency: 2,
              title: `Thread settled: "${remoteTitle}"`,
              body: timing ? `Settled (${timing}).` : "Thread settled.",
            });
            if (peerThreadCacheOption._tag === "Some") {
              yield* peerThreadCacheOption.value
                .warm({
                  environmentId: remoteEnvId,
                  threadId,
                  reason: "worker_callback",
                })
                .pipe(Effect.ignore, Effect.forkIn(serviceScope));
            }
          }

          // 3. Enforce overdue remote worker lifetimes on reconnect/sweep even if the one-shot
          // deadline event exhausted retries while the peer link was down.
          if (
            !remoteThread.settled &&
            row.expires_at !== null &&
            row.expired_at === null &&
            Number.isFinite(Date.parse(row.expires_at)) &&
            Date.parse(row.expires_at) <= nowMs
          ) {
            const expiryKey = `${row.environment_key}\0${row.thread_id}`;
            if (!inFlightRemoteExpiries.has(expiryKey)) {
              inFlightRemoteExpiries.add(expiryKey);
              const interrupted = yield* Effect.ensuring(
                interruptRemoteWorkerForLifetime({
                  environmentId: remoteEnvId,
                  threadId,
                  botId,
                  reason: `Bot thread lifetime (${row.lifetime_minutes ?? 0}m) expired.`,
                }),
                Effect.sync(() => {
                  inFlightRemoteExpiries.delete(expiryKey);
                }),
              );
              if (interrupted._tag === "Success") {
                if (row.lifetime_event_id) {
                  yield* eventBus
                    .cancelEvent(
                      { eventId: StreamEventId.make(row.lifetime_event_id) },
                      { authority: { kind: "system" } },
                    )
                    .pipe(Effect.ignore);
                }
                yield* eventBus
                  .deleteListener(
                    { listenerId: lifetimeListenerId(row.thread_id, row.environment_key) },
                    { authority: { kind: "system" } },
                  )
                  .pipe(Effect.ignore);
                yield* sql`
                  UPDATE bot_thread_assignments
                  SET expired_at = ${nowIsoStr}
                  WHERE environment_key = ${row.environment_key} AND thread_id = ${row.thread_id}
                `.pipe(Effect.ignore);
                yield* emitOwnedThreadLifecycleEvent({
                  threadId,
                  environmentId: remoteEnvId,
                  botId,
                  threadTitle: remoteTitle,
                  eventType: "thread.lifetime_expired",
                  urgency: 4,
                  dedupeKey: `remote-expired:${remoteEnvId}:${threadId}:${row.expires_at}`,
                  title: `Thread lifetime expired: "${remoteTitle}"`,
                  body: `Stopped remote worker "${threadId}" on ${remoteEnvId} after its lifetime deadline passed.`,
                });
                yield* notifyListChanged;
              }
            }
          }
        }
      }
    }, remoteSyncPermit.withPermits(1));

    const startBackgroundLoops: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
      // Sync remote worker assignments on peer reconnects and periodic sweeps; clean up lifetimes on unlink.
      if (peerLinksOption._tag === "Some") {
        yield* peerLinksOption.value.events.pipe(
          Stream.runForEach((event) =>
            event.kind === "reached"
              ? syncRemoteWorkers(event.environmentId)
              : event.kind === "unlinked"
                ? cleanupUnlinkedEnvironment(event.environmentId)
                : Effect.void,
          ),
          Effect.ignore,
          Effect.forkScoped,
        );

        yield* syncRemoteWorkers().pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(Duration.seconds(30))),
          Effect.ignore,
          Effect.forkScoped,
        );
      }
    });

    return {
      cleanupUnlinkedEnvironment,
      syncRemoteWorkers,
      startBackgroundLoops,
    };
  });

  return {
    runStartupRecovery,
    makeRemoteSync,
  };
}
