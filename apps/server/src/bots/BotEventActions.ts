import {
  type BotEventOrigin,
  BotId,
  BotRoomId,
  CommandId,
  EnvironmentId,
  isRuntimeModeAbove,
  MessageId,
  type ModelSelection,
  OrchestrationV2Notification,
  ProjectId,
  resolveBotWakeBehavior,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { buildWorkerThreadBotContext } from "./BotPrompts.ts";
import {
  decodeRuntimeMode,
  formatEventGroupBody,
  isPermanentRemoteSpawnFailure,
  renderEventGroupPrompt,
  safeJsonPreview,
  type BotRuntime,
} from "./BotModel.ts";
import { isSystemLiveModeListenerKind } from "./EventBusModel.ts";
import type { makeBotReflection } from "./BotReflection.ts";
import type { BotOperations } from "./BotTurnDispatch.ts";

const decodeWatchNotification = Schema.decodeUnknownOption(OrchestrationV2Notification);

export function makeBotEventActions(
  rt: BotRuntime,
  operations: BotOperations,
  reflection: ReturnType<typeof makeBotReflection>,
) {
  const {
    sql,
    eventBus,
    threadManagement,
    threadLaunchOption,
    managedFolders,
    projectService,
    peerThreadCacheOption,
    peerMcpOption,
    serverSettingsOption,
    serviceScope,
    getLocalEnvironmentId,
    inFlightRemoteExpiries,
    inFlightLocalExpiries,
    activeReflections,
    nowDateTime,
    nowIso,
    makeId,
    notifyListChanged,
    getBotRow,
    getAssignmentRow,
    get,
    getRoom,
  } = rt;
  const { assignThread, emitOwnedThreadLifecycleEvent, insertMessage, pushEventInternal } =
    operations;
  const { reflectNow } = reflection;

  const interruptRemoteWorkerForLifetime = Effect.fn("BotService.interruptRemoteWorkerForLifetime")(
    function* (input: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly botId: BotId;
      readonly reason: string;
    }) {
      if (peerMcpOption._tag !== "Some") {
        return { _tag: "Failure" as const };
      }
      const botRow = yield* getBotRow(input.botId).pipe(Effect.orElseSucceed(() => null));
      const decodedMode = botRow ? decodeRuntimeMode(botRow.runtime_mode) : null;
      const runtimeMode: RuntimeMode =
        decodedMode !== null && decodedMode._tag === "Some"
          ? decodedMode.value
          : "approval-required";
      const result = yield* peerMcpOption.value
        .call({
          environmentId: input.environmentId,
          tool: "t3_thread_interrupt",
          arguments: {
            threadId: input.threadId,
            stop: true,
            reason: input.reason,
          },
          limits: {
            runtimeMode,
            interactionMode: "default",
          },
          success: Schema.Unknown,
        })
        .pipe(Effect.result);
      return result._tag === "Success"
        ? ({ _tag: "Success" as const } as const)
        : ({ _tag: "Failure" as const } as const);
    },
  );

  const registerEventBusActionExecutor = (): Effect.Effect<void> =>
    eventBus.registerActionExecutor(
      ({ event, group, listener, rawWebhookRequest, rawWebhookRequests, deliveryKey }) =>
        Effect.gen(function* () {
          const actionKey = deliveryKey ?? event.id;
          const action = listener.action;
          if (action.kind === "bot_inbox") {
            const targetBot = yield* get(action.botId).pipe(Effect.orElseSucceed(() => null));
            if (targetBot === null || targetBot.archived) return "ignored" as const;
            if (
              isRuntimeModeAbove(targetBot.runtimeMode, listener.runtimeModeCeiling) ||
              listener.interactionModeCeiling === "plan"
            ) {
              return "ignored" as const;
            }
            // Derive thread/room/project context ONLY from a server-verified owned worker thread
            // assignment — never from untrusted fields in event.payload (e.g. external webhooks).
            let verifiedThreadId: ThreadId | null = null;
            let verifiedEnvironmentId: EnvironmentId | null = null;
            let verifiedProjectId: ProjectId | null = null;
            let verifiedOriginRoomId: BotRoomId | null = null;
            if (
              event.createdByThreadId != null &&
              event.scope.kind === "bot" &&
              event.scope.botId === action.botId
            ) {
              const assignment = yield* getAssignmentRow(
                event.createdByThreadId,
                event.createdByEnvironmentId ?? null,
              ).pipe(Effect.orElseSucceed(() => null));
              if (assignment !== null && assignment.bot_id === action.botId) {
                verifiedThreadId = event.createdByThreadId;
                verifiedEnvironmentId =
                  event.createdByEnvironmentId ??
                  (assignment.environment_id
                    ? EnvironmentId.make(assignment.environment_id)
                    : null);
                if (verifiedEnvironmentId === null) {
                  const shell = yield* threadManagement
                    .getThreadShell(verifiedThreadId)
                    .pipe(Effect.orElseSucceed(() => null));
                  verifiedProjectId = shell?.projectId ?? null;
                }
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
              group.events.length > 1 || group.gap !== undefined
                ? formatEventGroupBody(group)
                : typeof event.payload.body === "string"
                  ? event.payload.body
                  : safeJsonPreview(event.payload, 4_000);
            let resolvedRoomId =
              action.roomId !== undefined
                ? action.roomId
                : verifiedOriginRoomId !== null
                  ? verifiedOriginRoomId
                  : null;
            if (
              resolvedRoomId === null &&
              action.roomId === undefined &&
              event.scope.kind === "channel"
            ) {
              const scopeRoom = yield* getRoom(event.scope.roomId).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (
                scopeRoom !== null &&
                !scopeRoom.archived &&
                (scopeRoom.leadBotId === action.botId ||
                  scopeRoom.memberBotIds.includes(action.botId))
              ) {
                resolvedRoomId = event.scope.roomId;
              }
            }
            // Map the highest event urgency in the group (1..5) through the bot listener's cutoffs.
            const effectiveUrgency = group.events.reduce(
              (max, item) => (item.urgency > max ? item.urgency : max),
              event.urgency,
            );
            const resolvedUrgency = resolveBotWakeBehavior(effectiveUrgency, action);
            const trustedDedupeKey =
              deliveryKey !== undefined
                ? `evt:${deliveryKey}:${listener.id}`
                : verifiedThreadId !== null &&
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
              environmentId: verifiedEnvironmentId,
              projectId: verifiedProjectId,
              title: event.title.trim() || event.eventType,
              body: action.promptPrefix ? `${action.promptPrefix}\n\n${body}` : body,
              eventStreamId: event.id,
              dedupeKey: trustedDedupeKey,
              retryWakeOnDuplicate: true,
              isHeartbeat: event.eventType === "timer.heartbeat" && resolvedRoomId === null,
              ...(action.modelOverride === undefined
                ? {}
                : { modelOverride: action.modelOverride }),
            }).pipe(Effect.result);
            if (pushed._tag === "Failure") return "retry" as const;
            if (pushed.success.wakeAttemptedFailed) return "retry" as const;
            return "handled" as const;
          }

          if (action.kind === "room_message") {
            const room = yield* getRoom(action.roomId).pipe(Effect.orElseSucceed(() => null));
            if (room === null || room.archived) return "ignored" as const;
            const body =
              group.events.length > 1 || group.gap !== undefined
                ? formatEventGroupBody(group)
                : typeof event.payload.body === "string"
                  ? event.payload.body
                  : safeJsonPreview(event.payload, 1_500);
            const eventHeading =
              group.events.length > 1 || group.gap !== undefined
                ? group.events.length > 1
                  ? `${group.totalCount} events (${group.windowStart} .. ${group.windowEnd})`
                  : event.title.trim() || event.eventType
                : event.title.trim() || event.eventType;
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
            const bot = yield* get(action.botId).pipe(Effect.orElseSucceed(() => null));
            if (bot === null || bot.archived) return "ignored" as const;
            const originRoom = action.originRoomId
              ? yield* getRoom(action.originRoomId).pipe(Effect.orElseSucceed(() => null))
              : null;
            const localEnvId = yield* getLocalEnvironmentId;
            const targetRemoteEnvironmentId =
              action.environmentId !== undefined &&
              action.environmentId !== null &&
              action.environmentId !== localEnvId
                ? action.environmentId
                : null;
            const lifetimeMinutes =
              action.lifetimeMinutes !== undefined
                ? action.lifetimeMinutes
                : bot.defaultThreadLifetimeMinutes;
            const promptText = renderEventGroupPrompt(
              action.promptTemplate,
              group,
              "trigger_event",
              rawWebhookRequest,
              rawWebhookRequests,
            );

            // Reuse any already-created thread for (actionKey, listener.id) so retries never spawn duplicate workers.
            const claimRows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM event_spawn_claims
          WHERE event_id = ${actionKey} AND listener_id = ${listener.id}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));
            let spawnedThreadId = claimRows[0] ? ThreadId.make(claimRows[0].thread_id) : null;

            if (targetRemoteEnvironmentId !== null) {
              if (peerMcpOption._tag !== "Some") return "retry" as const;
              const threadTitle = action.title?.trim() || event.title.trim() || event.eventType;
              const plannedExpiresAt =
                lifetimeMinutes !== null
                  ? DateTime.formatIso(
                      DateTime.addDuration(yield* nowDateTime, Duration.minutes(lifetimeMinutes)),
                    )
                  : null;
              if (spawnedThreadId === null) {
                const workerHeader = buildWorkerThreadBotContext({
                  botId: bot.id,
                  botName: bot.name,
                  botHandle: bot.handle,
                  originRoom: originRoom
                    ? { id: originRoom.id, slug: originRoom.slug, name: originRoom.name }
                    : null,
                  lifetimeMinutes,
                  expiresAt: plannedExpiresAt,
                  isRemote: true,
                });
                const RemoteLaunchResult = Schema.Struct({ threadId: ThreadId });
                const launched = yield* peerMcpOption.value
                  .call({
                    environmentId: targetRemoteEnvironmentId,
                    tool: "t3_thread_launch",
                    arguments: {
                      ...(action.projectId ? { projectId: action.projectId } : { scratch: true }),
                      title: threadTitle,
                      ...(action.modelSelection != null
                        ? { modelSelection: action.modelSelection }
                        : {}),
                      message: `${workerHeader}\n\n${promptText}`,
                      clientRequestId: `evt-spawn:${actionKey}:${listener.id}`,
                      runtimeMode: action.runtimeMode,
                    },
                    limits: {
                      runtimeMode: action.runtimeMode,
                      interactionMode: "default",
                    },
                    success: RemoteLaunchResult,
                  })
                  .pipe(Effect.result);
                if (launched._tag === "Failure") {
                  return isPermanentRemoteSpawnFailure(launched.failure)
                    ? ("ignored" as const)
                    : ("retry" as const);
                }
                spawnedThreadId = launched.success.threadId;
                const claimedAt = yield* nowIso;
                yield* sql`
              INSERT OR IGNORE INTO event_spawn_claims (event_id, listener_id, thread_id, created_at)
              VALUES (${actionKey}, ${listener.id}, ${spawnedThreadId}, ${claimedAt})
            `.pipe(Effect.ignore);
              }
              const existingAssignment = yield* getAssignmentRow(
                spawnedThreadId,
                targetRemoteEnvironmentId,
              ).pipe(Effect.orElseSucceed(() => null));
              if (existingAssignment === null) {
                const assigned = yield* assignThread({
                  threadId: spawnedThreadId,
                  botId: bot.id,
                  environmentId: targetRemoteEnvironmentId,
                  originRoomId: action.originRoomId ?? null,
                  lifetimeMinutes,
                  expiresAt: plannedExpiresAt,
                }).pipe(Effect.result);
                if (assigned._tag === "Failure") return "retry" as const;
              }
              return "handled" as const;
            }

            if (threadLaunchOption._tag === "None") return "retry" as const;
            const projectId =
              action.projectId ??
              originRoom?.projectId ??
              (yield* managedFolders.ensureScratchProject.pipe(
                Effect.map((s) => s.projectId),
                Effect.orElseSucceed(() => null),
              ));
            if (projectId === null) return "retry" as const;

            if (spawnedThreadId === null) {
              const threadTitle = action.title?.trim() || event.title.trim() || event.eventType;
              const launched = yield* threadLaunchOption.value
                .launch({
                  commandId: CommandId.make(`evt-spawn:${actionKey}:${listener.id}`),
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
            VALUES (${actionKey}, ${listener.id}, ${spawnedThreadId}, ${claimedAt})
          `.pipe(Effect.ignore);
            }

            const existingAssignment = yield* getAssignmentRow(spawnedThreadId, null).pipe(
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
                commandId: CommandId.make(`evt-spawn-send:${actionKey}:${listener.id}`),
                threadId: spawnedThreadId,
                messageId: MessageId.make(`evt-spawn-msg:${actionKey}:${listener.id}`),
                text: promptText,
                attachments: [],
                mode: "auto",
                createdBy: "system",
                creationSource: "server",
                triggerEventId: event.id,
              })
              .pipe(Effect.result);
            return sent._tag === "Success" ? ("handled" as const) : ("retry" as const);
          }

          if (action.kind === "spawn_thread") {
            const localEnvId = yield* getLocalEnvironmentId;
            const targetRemoteEnvironmentId =
              action.environmentId !== undefined &&
              action.environmentId !== null &&
              action.environmentId !== localEnvId
                ? action.environmentId
                : null;
            const runtimeMode: RuntimeMode = action.runtimeMode ?? "auto";
            const interactionMode =
              listener.interactionModeCeiling === "plan"
                ? ("plan" as const)
                : (action.interactionMode ?? "default");
            const promptText = renderEventGroupPrompt(
              action.promptTemplate,
              group,
              "trigger_event",
              rawWebhookRequest,
              rawWebhookRequests,
            );
            const threadTitle = action.title?.trim() || event.title.trim() || event.eventType;

            const claimRows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM event_spawn_claims
          WHERE event_id = ${actionKey} AND listener_id = ${listener.id}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));
            let spawnedThreadId = claimRows[0] ? ThreadId.make(claimRows[0].thread_id) : null;

            if (targetRemoteEnvironmentId !== null) {
              if (peerMcpOption._tag !== "Some") return "retry" as const;
              if (spawnedThreadId === null) {
                const RemoteLaunchResult = Schema.Struct({ threadId: ThreadId });
                const launched = yield* peerMcpOption.value
                  .call({
                    environmentId: targetRemoteEnvironmentId,
                    tool: "t3_thread_launch",
                    arguments: {
                      ...(action.projectId ? { projectId: action.projectId } : { scratch: true }),
                      title: threadTitle,
                      ...(action.modelSelection != null
                        ? { modelSelection: action.modelSelection }
                        : {}),
                      ...(action.projectId && action.workspaceStrategy !== undefined
                        ? { workspaceStrategy: action.workspaceStrategy }
                        : {}),
                      message: promptText,
                      clientRequestId: `evt-spawn:${actionKey}:${listener.id}`,
                      runtimeMode,
                      interactionMode,
                    },
                    limits: { runtimeMode, interactionMode },
                    success: RemoteLaunchResult,
                  })
                  .pipe(Effect.result);
                if (launched._tag === "Failure") {
                  return isPermanentRemoteSpawnFailure(launched.failure)
                    ? ("ignored" as const)
                    : ("retry" as const);
                }
                spawnedThreadId = launched.success.threadId;
                const claimedAt = yield* nowIso;
                yield* sql`
              INSERT OR IGNORE INTO event_spawn_claims (event_id, listener_id, thread_id, created_at)
              VALUES (${actionKey}, ${listener.id}, ${spawnedThreadId}, ${claimedAt})
            `.pipe(Effect.ignore);
              }
              return "handled" as const;
            }

            if (threadLaunchOption._tag === "None") return "retry" as const;
            const projectId =
              action.projectId ??
              (yield* managedFolders.ensureScratchProject.pipe(
                Effect.map((s) => s.projectId),
                Effect.orElseSucceed(() => null),
              ));
            if (projectId === null) return "retry" as const;

            if (spawnedThreadId === null) {
              let modelSelection: ModelSelection | null = action.modelSelection ?? null;
              if (modelSelection === null) {
                const projectOpt = yield* projectService
                  .getById(projectId)
                  .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
                if (projectOpt._tag === "Some") {
                  modelSelection = projectOpt.value.defaultModelSelection ?? null;
                  if (modelSelection === null && serverSettingsOption._tag === "Some") {
                    const settings = yield* serverSettingsOption.value.getSettings.pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (settings !== null) {
                      modelSelection = resolveProjectSettings(settings, projectId, projectOpt.value)
                        .settings.defaultModelSelection;
                    }
                  }
                }
              }
              if (modelSelection === null) {
                yield* Effect.logWarning(
                  "Standalone spawn_thread listener skipped because no modelSelection or project default model is configured",
                  { listenerId: listener.id, eventId: event.id, projectId },
                );
                return "ignored" as const;
              }
              const launched = yield* threadLaunchOption.value
                .launch({
                  commandId: CommandId.make(`evt-spawn:${actionKey}:${listener.id}`),
                  projectId,
                  title: threadTitle,
                  modelSelection,
                  runtimeMode,
                  interactionMode,
                  workspaceStrategy: action.workspaceStrategy ?? { type: "root" },
                  createdBy: "system",
                  creationSource: "server",
                  initialMessage: {
                    messageId: MessageId.make(`evt-spawn-msg:${actionKey}:${listener.id}`),
                    text: promptText,
                    attachments: [],
                    triggerEventId: event.id,
                  },
                })
                .pipe(Effect.result);
              if (launched._tag === "Failure") return "retry" as const;
              spawnedThreadId = launched.success.threadId;
              const claimedAt = yield* nowIso;
              yield* sql`
            INSERT OR IGNORE INTO event_spawn_claims (event_id, listener_id, thread_id, created_at)
            VALUES (${actionKey}, ${listener.id}, ${spawnedThreadId}, ${claimedAt})
          `.pipe(Effect.ignore);
            }
            return "handled" as const;
          }

          if (action.kind === "thread_wake") {
            const shell = yield* threadManagement
              .getThreadShell(action.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell === null || shell.deletedAt != null || shell.archivedAt != null) {
              return "ignored" as const;
            }
            // Skip recurring timer wakes while a previous occurrence from this listener is still
            // queued ONLY when every event in the batch is a noncritical timer tick (and no gap notice).
            const isRedundantTimerTick = (item: typeof event): boolean =>
              item.sourceId !== null &&
              (item.payload.sourceKind === "timer_interval" ||
                item.payload.sourceKind === "timer_fixed_time" ||
                item.eventType.startsWith("timer.")) &&
              item.urgency < 5;
            if (
              !listener.once &&
              !group.gap &&
              group.events.length > 0 &&
              group.events.every(isRedundantTimerTick)
            ) {
              const threadRunRecords = yield* threadManagement
                .getThreadRecords(action.threadId, ["runs"])
                .pipe(Effect.orElseSucceed(() => null));
              const queuedRuns = (threadRunRecords?.runs ?? []).filter(
                (run) => run.status === "queued",
              );
              if (queuedRuns.length > 0) {
                const listenerSuffix = `:${listener.id}`;
                const alreadyQueuedForListener = queuedRuns.some(
                  (run) =>
                    typeof run.userMessageId === "string" &&
                    run.userMessageId.startsWith("evt-wake-msg:") &&
                    run.userMessageId.endsWith(listenerSuffix),
                );
                if (alreadyQueuedForListener) {
                  return "ignored" as const;
                }
              }
            }
            const text = renderEventGroupPrompt(
              action.promptTemplate,
              group,
              "event",
              rawWebhookRequest,
              rawWebhookRequests,
            );
            // Critical events (urgency 5) anywhere in the group steer an active run; lower urgencies queue.
            const effectiveUrgency = group.events.reduce(
              (max, item) => (item.urgency > max ? item.urgency : max),
              event.urgency,
            );
            const primaryMode =
              effectiveUrgency >= 5 ? (shell.activeRunId !== null ? "steer" : "auto") : "queue";
            const freshContextOpt = action.freshContext === true ? { freshContext: true } : {};
            // System-attached watch and quota-resume listeners follow the thread's live mode
            // (still subject to ManagedPolicy), so raising the thread's mode mid-wait never drops the wake.
            const isSystemFollowLiveMode = isSystemLiveModeListenerKind(listener.systemKind);
            const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
            const modeLimit = {
              runtimeMode: listener.runtimeModeCeiling,
              interactionMode: listener.interactionModeCeiling ?? "default",
              refused,
            };
            const notification =
              listener.systemKind === "pull_request_watch"
                ? decodeWatchNotification({
                    source: {
                      kind: "monitor",
                      pullRequest: { ...event.payload, headSha: event.payload.headSha ?? null },
                    },
                    outcome: event.payload.outcome ?? "updated",
                    summary: event.payload.summary ?? event.title,
                  })
                : Option.none();
            const dispatchWake = (commandId: CommandId, mode: "auto" | "queue" | "steer") => {
              const call = threadManagement.sendToThread({
                projectId: shell.projectId,
                commandId,
                threadId: action.threadId,
                messageId: MessageId.make(`evt-wake-msg:${actionKey}:${listener.id}`),
                text,
                attachments: [],
                mode,
                ...freshContextOpt,
                createdBy: "system",
                creationSource: "server",
                triggerEventId: event.id,
                ...(Option.isSome(notification) ? { notification: notification.value } : {}),
              });
              return isSystemFollowLiveMode
                ? call.pipe(Effect.result)
                : call.pipe(Effect.provideService(DispatchModeLimit, modeLimit), Effect.result);
            };
            const sent = yield* dispatchWake(
              CommandId.make(`evt-wake:${actionKey}:${listener.id}`),
              primaryMode,
            );
            if (sent._tag === "Success") return "handled" as const;
            if (!isSystemFollowLiveMode && (yield* Ref.get(refused)) !== undefined) {
              return "ignored" as const;
            }
            if (primaryMode === "steer") {
              const fallback = yield* dispatchWake(
                CommandId.make(`evt-wake-fallback:${actionKey}:${listener.id}`),
                "auto",
              );
              if (fallback._tag === "Success") return "handled" as const;
              return !isSystemFollowLiveMode && (yield* Ref.get(refused)) !== undefined
                ? ("ignored" as const)
                : ("retry" as const);
            }
            return "retry" as const;
          }

          if (action.kind === "thread_unsnooze") {
            const shell = yield* threadManagement
              .getThreadShell(action.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell === null || shell.deletedAt !== null) return "ignored" as const;
            const expectedSnoozedAt =
              typeof event.payload.snoozedAt === "string" ? event.payload.snoozedAt : undefined;
            const unsnoozed = yield* threadManagement
              .dispatch({
                type: "thread.unsnooze",
                commandId: CommandId.make(`evt-unsnooze:${actionKey}:${listener.id}`),
                threadId: action.threadId,
                reason: "timer",
                expectedEventId: event.id,
                ...(expectedSnoozedAt !== undefined ? { expectedSnoozedAt } : {}),
              })
              .pipe(Effect.result);
            return unsnoozed._tag === "Success" ? ("handled" as const) : ("retry" as const);
          }

          // action.kind === "thread_interrupt" (including thread.lifetime_expired!).
          if (event.eventType === "thread.lifetime_expired") {
            const eventEnvId =
              event.createdByEnvironmentId ??
              (typeof event.payload.environmentId === "string"
                ? EnvironmentId.make(event.payload.environmentId)
                : null);
            const assignment = yield* getAssignmentRow(action.threadId, eventEnvId).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (
              assignment === null ||
              assignment.settled_at !== null ||
              assignment.expired_at !== null ||
              assignment.lifetime_event_id !== event.id
            ) {
              // Return "ignored" so stale or spoofed expiry events do NOT disable the real once-listener!
              return "ignored" as const;
            }
            const localEnvId = yield* getLocalEnvironmentId;
            const remoteEnvId =
              assignment.environment_id !== null && assignment.environment_id !== localEnvId
                ? EnvironmentId.make(assignment.environment_id)
                : null;

            if (remoteEnvId !== null) {
              if (peerMcpOption._tag !== "Some") return "retry" as const;
              const expiryKey = `${assignment.environment_key}\0${action.threadId}`;
              if (inFlightRemoteExpiries.has(expiryKey)) return "retry" as const;
              inFlightRemoteExpiries.add(expiryKey);
              const interrupted = yield* Effect.ensuring(
                interruptRemoteWorkerForLifetime({
                  environmentId: remoteEnvId,
                  threadId: action.threadId,
                  botId: BotId.make(assignment.bot_id),
                  reason: action.reason ?? `Interrupted by event ${event.eventType}`,
                }),
                Effect.sync(() => {
                  inFlightRemoteExpiries.delete(expiryKey);
                }),
              );
              if (interrupted._tag === "Failure") {
                return "retry" as const;
              }
              // Persist expiry ONLY after the peer acknowledges the stop AND only if the same
              // lifetime deadline is still active (a concurrent extension replaces lifetime_event_id).
              const now = yield* nowIso;
              const markedExpired = yield* sql<{ readonly thread_id: string }>`
            UPDATE bot_thread_assignments
            SET expired_at = ${now}
            WHERE environment_key = ${assignment.environment_key}
              AND thread_id = ${action.threadId}
              AND lifetime_event_id = ${event.id}
              AND settled_at IS NULL
              AND expired_at IS NULL
            RETURNING thread_id
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));
              if (markedExpired.length === 0) {
                return "ignored" as const;
              }
              const cached =
                peerThreadCacheOption._tag === "Some"
                  ? yield* peerThreadCacheOption.value
                      .getCached(remoteEnvId, action.threadId)
                      .pipe(Effect.orElseSucceed(() => null))
                  : null;
              const remoteTitle = cached?.title ?? action.threadId;
              yield* notifyListChanged;
              yield* emitOwnedThreadLifecycleEvent({
                threadId: action.threadId,
                environmentId: remoteEnvId,
                botId: BotId.make(assignment.bot_id),
                threadTitle: remoteTitle,
                eventType: "thread.lifetime_expired",
                urgency: 4,
                title: `Lifetime expired (${assignment.lifetime_minutes ?? "?"}m): "${remoteTitle}"`,
                body: `This remote worker thread on ${remoteEnvId} hit its real-world time limit (${assignment.lifetime_minutes ?? "?"}m) while still unsettled and was stopped. Inspect with t3_thread_read (environmentId: "${remoteEnvId}") and decide whether to extend or settle it.`,
              });
              return "handled" as const;
            }

            const shell = yield* threadManagement
              .getThreadShell(action.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell === null || shell.deletedAt !== null || shell.settledAt !== null) {
              return "ignored" as const;
            }
            if (inFlightLocalExpiries.has(action.threadId)) return "retry" as const;
            inFlightLocalExpiries.add(action.threadId);
            // Commit the interrupt BEFORE persisting expired_at so a crash mid-expiry leaves
            // expired_at NULL and lets redelivery stop the worker, while inFlightLocalExpiries
            // suppresses duplicate generic stop notices from the async run.updated observer.
            const interruptOutcome = yield* Effect.ensuring(
              Effect.gen(function* () {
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
                const now = yield* nowIso;
                const markedExpired = yield* sql<{ readonly thread_id: string }>`
              UPDATE bot_thread_assignments
              SET expired_at = ${now}
              WHERE environment_key = ${assignment.environment_key}
                AND thread_id = ${action.threadId}
                AND lifetime_event_id = ${event.id}
                AND settled_at IS NULL
                AND expired_at IS NULL
              RETURNING thread_id
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>));
                return markedExpired.length > 0 ? ("handled" as const) : ("ignored" as const);
              }),
              Effect.sync(() => {
                inFlightLocalExpiries.delete(action.threadId);
              }),
            );
            if (interruptOutcome === "retry") return "retry" as const;
            if (interruptOutcome === "ignored") return "ignored" as const;
            yield* notifyListChanged;
            yield* emitOwnedThreadLifecycleEvent({
              threadId: action.threadId,
              botId: BotId.make(assignment.bot_id),
              threadTitle: shell.title,
              eventType: "thread.lifetime_expired",
              urgency: 4,
              title: `Lifetime expired (${assignment.lifetime_minutes ?? "?"}m): "${shell.title}"`,
              body: `This thread hit its real-world time limit (${assignment.lifetime_minutes ?? "?"}m) while still unsettled and was stopped. Inspect with t3_thread_read and decide whether to extend (bot_extend_thread_lifetime), spawn a stronger model to continue, or settle it.`,
            });
            return "handled" as const;
          }

          const shell = yield* threadManagement
            .getThreadShell(action.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell === null || shell.deletedAt !== null || shell.settledAt !== null) {
            return "ignored" as const;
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

  return {
    interruptRemoteWorkerForLifetime,
    registerEventBusActionExecutor,
  };
}
