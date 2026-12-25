import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  BotRoomId,
  EnvironmentId,
  EventSourceId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BotDatabase from "../../../bots/BotDatabase.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as EventBusService from "../../../bots/EventBusService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { BotToolkit } from "./tools.ts";
import * as BotHandlers from "./handlers.ts";

const callAs = <Name extends keyof typeof BotToolkit.tools>(
  threadId: ThreadId,
  toolkit: Effect.Success<typeof BotToolkit>,
  name: Name,
  params: Parameters<typeof toolkit.handle<Name>>[1],
) =>
  toolkit.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((chunk) => chunk.at(-1)!),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env:test"),
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
      requestNamespace: "test",
      client: undefined,
      thread: {
        threadId,
        providerSessionId: `session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    }),
  );

function handlersLayer(
  mockThreadManagement: Layer.Layer<ThreadManagementService.ThreadManagementService>,
  mockBots: Layer.Layer<BotService.BotService>,
) {
  const eventBusLayer = EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(mockThreadManagement),
  );
  const baseLayer = Layer.mergeAll(
    eventBusLayer,
    mockBots,
    mockThreadManagement,
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/tmp/projects",
    }),
  );

  return McpToolAccess.HandlersLayer.layer(BotHandlers.layer).pipe(Layer.provideMerge(baseLayer));
}
it.effect(
  "enforces channel membership on source mutations/triggers, keeps autoListen listener id stable, and rejects past event_schedule",
  () => {
    const botMember = BotId.make("bot:member");
    const botOutsider = BotId.make("bot:outsider");
    const roomId = BotRoomId.make("room:ops");
    const memberThread = ThreadId.make("thread:member-session");
    const outsiderThread = ThreadId.make("thread:outsider-session");
    const ordinaryThread = ThreadId.make("thread:ordinary-1");
    const restrictedThread = ThreadId.make("thread:restricted-auto");

    const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(
          McpToolAccessTestkit.liveThreadShell(threadId, {
            runtimeMode: threadId === restrictedThread ? "auto" : "full-access",
          }),
        ),
      getThreadRecords: (threadId) =>
        Effect.succeed({
          thread: {
            id: threadId,
            deletedAt: null,
            runtimeMode: threadId === restrictedThread ? "auto" : "full-access",
            awaitedEventListenerIds: [],
          },
        } as never),
    });
    const mockBots = Layer.mock(BotService.BotService)({
      getSessionByProviderThreadId: (threadId) =>
        Effect.succeed(
          threadId === memberThread
            ? ({ bot: { id: botMember, runtimeMode: "full-access" }, roomId } as never)
            : threadId === outsiderThread
              ? ({ bot: { id: botOutsider, runtimeMode: "full-access" }, roomId: null } as never)
              : null,
        ),
      getRoom: (id) =>
        Effect.succeed(
          id === roomId
            ? ({
                id: roomId,
                archived: false,
                leadBotId: botMember,
                memberBotIds: [botMember],
              } as never)
            : null,
        ),
    });

    return Effect.gen(function* () {
      const toolkit = yield* BotToolkit;
      const bus = yield* EventBusService.EventBusService;
      const sql = yield* BotDatabase.BotDatabase;
      yield* sql`
        INSERT INTO bots (
          bot_id, handle, name, model_selection_json, created_at, updated_at
        ) VALUES
          (${botMember}, 'member', 'Member', '{"instanceId":"codex","model":"gpt-5.4"}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          (${botOutsider}, 'outsider', 'Outsider', '{"instanceId":"codex","model":"gpt-5.4"}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO bot_rooms (room_id, slug, name, lead_bot_id, archived, created_at, updated_at)
        VALUES (${roomId}, 'ops', 'Ops', ${botMember}, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;

      // 1. Member bot creates a channel-scoped event source.
      const created = yield* callAs(memberThread, toolkit, "event_source_upsert", {
        name: "Ops Heartbeat",
        scopeKind: "channel",
        roomId,
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.ops" },
      });
      expect(created.isFailure, JSON.stringify(created.result)).toBe(false);
      const channelSourceId = EventSourceId.make(
        (created.result as { source: { id: EventSourceId } }).source.id,
      );

      // 2. Non-member bot cannot update, trigger, or delete that channel source.
      const outsiderUpsert = yield* callAs(outsiderThread, toolkit, "event_source_upsert", {
        id: channelSourceId,
        name: "Hijacked",
        scopeKind: "global",
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.ops" },
      });
      expect(outsiderUpsert.isFailure).toBe(true);

      const outsiderTrigger = yield* callAs(outsiderThread, toolkit, "event_source_trigger", {
        sourceId: channelSourceId,
      });
      expect(outsiderTrigger.isFailure).toBe(true);

      const outsiderDelete = yield* callAs(outsiderThread, toolkit, "event_source_delete", {
        sourceId: channelSourceId,
      });
      expect(outsiderDelete.isFailure).toBe(true);

      // 3. Re-upserting a thread-scoped source with autoListen: true updates the SAME listener ID (no duplicates).
      const firstAuto = yield* callAs(ordinaryThread, toolkit, "event_source_upsert", {
        name: "Training Check-in",
        scopeKind: "self",
        autoListen: true,
        promptTemplate: "Check loss",
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.train" },
      });
      expect(firstAuto.isFailure, JSON.stringify(firstAuto.result)).toBe(false);
      const firstPayload = firstAuto.result as {
        source: { id: EventSourceId };
        listener?: { id: string };
      };
      const secondAuto = yield* callAs(ordinaryThread, toolkit, "event_source_upsert", {
        id: firstPayload.source.id,
        name: "Training Check-in (v2)",
        scopeKind: "self",
        autoListen: true,
        promptTemplate: "Check loss v2",
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "timer.train" },
      });
      expect(secondAuto.isFailure, JSON.stringify(secondAuto.result)).toBe(false);
      const secondPayload = secondAuto.result as {
        source: { id: EventSourceId };
        listener?: { id: string };
      };
      expect(secondPayload.listener?.id).toBe(firstPayload.listener?.id);
      const disabledWait = yield* callAs(ordinaryThread, toolkit, "event_source_upsert", {
        id: firstPayload.source.id,
        name: "Invalid update",
        scopeKind: "self",
        autoListen: true,
        enabled: false,
        awaitMode: "working",
        config: { kind: "timer_interval", everyMs: 600_000 },
      });
      expect(disabledWait.isFailure).toBe(true);
      const threadListeners = yield* bus.listListenersForOwner({
        kind: "thread",
        threadId: ordinaryThread,
      });
      expect(threadListeners).toHaveLength(1);

      // 4. event_schedule rejects past timestamps.
      const pastIso = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, Duration.minutes(1)),
      );
      const futureIso = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.minutes(15)),
      );
      const pastSchedule = yield* callAs(ordinaryThread, toolkit, "event_schedule", {
        eventType: "timer.past",
        scopeKind: "self",
        title: "Too late",
        deliverAt: pastIso,
      });
      expect(pastSchedule.isFailure).toBe(true);

      // 5. Persistent bots can emit into self and active channel scopes (blocked from non-member channels).
      const botSelfEmit = yield* callAs(memberThread, toolkit, "event_emit", {
        eventType: "bot.signal",
        scopeKind: "self",
        title: "Bot self signal",
      });
      expect(botSelfEmit.isFailure, JSON.stringify(botSelfEmit.result)).toBe(false);
      const botChannelEmit = yield* callAs(memberThread, toolkit, "event_emit", {
        eventType: "ops.signal",
        scopeKind: "channel",
        roomId,
        title: "Channel signal",
      });
      expect(botChannelEmit.isFailure, JSON.stringify(botChannelEmit.result)).toBe(false);
      const outsiderChannelEmit = yield* callAs(outsiderThread, toolkit, "event_emit", {
        eventType: "ops.signal",
        scopeKind: "channel",
        roomId,
        title: "Unauthorized channel signal",
      });
      expect(outsiderChannelEmit.isFailure).toBe(true);

      // 6. Lower-mode ('auto') agents cannot emit/schedule global events or mutate/trigger global sources.
      const globalSrc = (yield* bus.upsertSource(
        {
          name: "User global webhook",
          scope: { kind: "global" },
          config: {
            kind: "webhook",
            signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
          },
          webhookSigningSecret: "top-secret",
        },
        { authority: { kind: "user" } },
      )).source;

      const lowGlobalEmit = yield* callAs(restrictedThread, toolkit, "event_emit", {
        eventType: "global.spoof",
        scopeKind: "global",
        title: "Should be blocked",
      });
      expect(lowGlobalEmit.isFailure).toBe(true);

      const lowGlobalSchedule = yield* callAs(restrictedThread, toolkit, "event_schedule", {
        eventType: "global.spoof",
        scopeKind: "global",
        title: "Should be blocked",
        deliverAt: futureIso,
      });
      expect(lowGlobalSchedule.isFailure).toBe(true);

      const lowGlobalUpsert = yield* callAs(restrictedThread, toolkit, "event_source_upsert", {
        id: globalSrc.id,
        name: "Strip signature",
        scopeKind: "global",
        config: { kind: "webhook", signature: null },
      });
      expect(lowGlobalUpsert.isFailure).toBe(true);

      const lowGlobalTrigger = yield* callAs(restrictedThread, toolkit, "event_source_trigger", {
        sourceId: globalSrc.id,
      });
      expect(lowGlobalTrigger.isFailure).toBe(true);

      const lowGlobalDelete = yield* callAs(restrictedThread, toolkit, "event_source_delete", {
        sourceId: globalSrc.id,
      });
      expect(lowGlobalDelete.isFailure).toBe(true);

      // 7. Non-member bots can listen to a channel without fencing (routing wakes to DM inbox),
      //    and event_source_list returns channel sources without scope fencing.
      const outsiderListenChannel = yield* callAs(outsiderThread, toolkit, "event_listen", {
        name: "Observe ops channel",
        scopeKind: "channel",
        roomId,
        eventTypePattern: "ops.*",
      });
      expect(outsiderListenChannel.isFailure, JSON.stringify(outsiderListenChannel.result)).toBe(
        false,
      );
      const outsiderListener = (
        outsiderListenChannel.result as {
          listener: { action: { kind: string; roomId?: string | null } };
        }
      ).listener;
      expect(outsiderListener.action).toMatchObject({ kind: "bot_inbox", roomId: null });

      const listedChannelSources = yield* callAs(ordinaryThread, toolkit, "event_source_list", {
        scopeKind: "channel",
      });
      expect(listedChannelSources.isFailure, JSON.stringify(listedChannelSources.result)).toBe(
        false,
      );
      expect(
        (
          listedChannelSources.result as { sources: ReadonlyArray<{ scope: { kind: string } }> }
        ).sources.some((s) => s.scope.kind === "channel"),
      ).toBe(true);
    }).pipe(Effect.provide(handlersLayer(mockThreadManagement, mockBots)));
  },
);

it.effect(
  "enforces plan interaction mode, fenced link origin, and user-managed global source ownership",
  () => {
    const botAdmin = BotId.make("bot:admin");
    const botThread = ThreadId.make("thread:bot-admin");
    const fullThread = ThreadId.make("thread:full-local");
    const planThread = ThreadId.make("thread:plan-local");
    const linkedThread = ThreadId.make("thread:fenced-link");

    const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(threadId, {
            runtimeMode: threadId === linkedThread ? "auto" : "full-access",
            interactionMode: threadId === planThread ? "plan" : "default",
          }),
          ...(threadId === linkedThread
            ? {
                linkOrigin: {
                  sessionId: "peer-session-1",
                  label: "Remote Laptop",
                  access: "auto" as const,
                },
              }
            : {}),
        }),
      getThreadRecords: (threadId) =>
        Effect.succeed({
          thread: {
            id: threadId,
            deletedAt: null,
            runtimeMode: threadId === linkedThread ? "auto" : "full-access",
            interactionMode: threadId === planThread ? "plan" : "default",
            awaitedEventListenerIds: [],
          },
        } as never),
      dispatch: () => Effect.succeed({ sequence: 1 } as never),
    });
    const mockBots = Layer.mock(BotService.BotService)({
      getSessionByProviderThreadId: (threadId) =>
        Effect.succeed(
          threadId === botThread
            ? ({ bot: { id: botAdmin, runtimeMode: "full-access" }, roomId: null } as never)
            : null,
        ),
      getRoom: () => Effect.succeed(null),
    });
    return Effect.gen(function* () {
      const toolkit = yield* BotToolkit;
      const bus = yield* EventBusService.EventBusService;
      const futureIso = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.minutes(15)),
      );

      // 1. Plan-mode thread cannot escalate interactionMode to 'default' on deferred spawn_thread,
      //    and omitting interactionMode inherits 'plan' with interactionModeCeiling: 'plan'.
      const planEscalationSchedule = yield* callAs(planThread, toolkit, "event_schedule", {
        eventType: "timer.plan-bad",
        scopeKind: "self",
        title: "Escalate",
        deliverAt: futureIso,
        oneShotAction: {
          kind: "spawn_thread",
          promptTemplate: "Mutate files",
          interactionMode: "default",
        },
      });
      expect(planEscalationSchedule.isFailure).toBe(true);

      const planInheritedSchedule = yield* callAs(planThread, toolkit, "event_schedule", {
        eventType: "timer.plan-ok",
        scopeKind: "self",
        title: "Plan only",
        deliverAt: futureIso,
        oneShotAction: { kind: "spawn_thread", promptTemplate: "Draft a plan" },
      });
      expect(planInheritedSchedule.isFailure, JSON.stringify(planInheritedSchedule.result)).toBe(
        false,
      );
      const scheduledListener = (
        planInheritedSchedule.result as {
          listener?: { interactionModeCeiling?: string; action: { interactionMode?: string } };
        }
      ).listener;
      expect(scheduledListener?.interactionModeCeiling).toBe("plan");
      expect(scheduledListener?.action.interactionMode).toBe("plan");

      const planEscalationListen = yield* callAs(planThread, toolkit, "event_listen", {
        name: "Escalate listen",
        scopeKind: "self",
        eventTypePattern: "timer.*",
        spawnThread: { promptTemplate: "Mutate", interactionMode: "default" },
      });
      expect(planEscalationListen.isFailure).toBe(true);

      // 2. Fenced linked-environment thread cannot schedule or listen with deferred spawn_thread.
      const linkedScheduleSpawn = yield* callAs(linkedThread, toolkit, "event_schedule", {
        eventType: "timer.linked-spawn",
        scopeKind: "self",
        title: "Escape link",
        deliverAt: futureIso,
        oneShotAction: { kind: "spawn_thread", promptTemplate: "Escape" },
      });
      expect(linkedScheduleSpawn.isFailure).toBe(true);

      const linkedListenSpawn = yield* callAs(linkedThread, toolkit, "event_listen", {
        name: "Linked spawn",
        scopeKind: "self",
        eventTypePattern: "timer.*",
        spawnThread: { promptTemplate: "Escape" },
      });
      expect(linkedListenSpawn.isFailure).toBe(true);

      // Fenced linked thread cannot inherit global scope by cloning an existing global event without scopeKind.
      const existingGlobalEvt = (yield* bus.emit(
        {
          eventType: "global.existing",
          scope: { kind: "global" },
          title: "Existing global",
          deliverAt: futureIso,
        },
        { authority: { kind: "user" } },
      )).event;
      const linkedCloneGlobal = yield* callAs(linkedThread, toolkit, "event_schedule", {
        copyFromEventId: existingGlobalEvt.id,
        deliverAt: futureIso,
      });
      expect(linkedCloneGlobal.isFailure).toBe(true);

      // 3. Full-access bots and threads cannot overwrite or delete user-managed global sources,
      //    but can manage agent-created global sources symmetrically.
      const userGlobal = (yield* bus.upsertSource(
        {
          name: "User Webhook",
          scope: { kind: "global" },
          config: { kind: "webhook", eventType: "webhook.user" },
        },
        { authority: { kind: "user" } },
      )).source;

      const sql = yield* BotDatabase.BotDatabase;
      yield* sql`INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
        VALUES (${botAdmin}, 'admin', 'Admin', '{}', ${futureIso}, ${futureIso})`;
      const silent = yield* callAs(botThread, toolkit, "event_listen", {
        name: "Inbox only",
        scopeKind: "global",
        eventTypePattern: "custom.inbox",
        whenIdleMinUrgency: null,
        interruptMinUrgency: null,
      });
      expect(silent.isFailure, JSON.stringify(silent.result)).toBe(false);
      const [subscription] = yield* bus.listListenersForOwner({ kind: "bot", botId: botAdmin });
      expect(subscription?.action).toMatchObject({
        whenIdleMinUrgency: null,
        interruptMinUrgency: null,
      });

      const botOverwriteUser = yield* callAs(botThread, toolkit, "event_source_upsert", {
        id: userGlobal.id,
        name: "Hijacked by bot",
        scopeKind: "global",
        config: { kind: "webhook", eventType: "webhook.user" },
      });
      expect(botOverwriteUser.isFailure).toBe(true);

      const botDeleteUser = yield* callAs(botThread, toolkit, "event_source_delete", {
        sourceId: userGlobal.id,
      });
      expect(botDeleteUser.isFailure).toBe(true);

      const threadOverwriteUser = yield* callAs(fullThread, toolkit, "event_source_upsert", {
        id: userGlobal.id,
        name: "Hijacked by thread",
        scopeKind: "global",
        config: { kind: "webhook", eventType: "webhook.user" },
      });
      expect(threadOverwriteUser.isFailure).toBe(true);

      const agentGlobal = yield* callAs(fullThread, toolkit, "event_source_upsert", {
        name: "Agent Global Timer",
        scopeKind: "global",
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.agent" },
      });
      expect(agentGlobal.isFailure, JSON.stringify(agentGlobal.result)).toBe(false);
      const agentGlobalId = EventSourceId.make(
        (agentGlobal.result as { source: { id: EventSourceId } }).source.id,
      );
      const agentDeleteOwn = yield* callAs(fullThread, toolkit, "event_source_delete", {
        sourceId: agentGlobalId,
      });
      expect(agentDeleteOwn.isFailure, JSON.stringify(agentDeleteOwn.result)).toBe(false);

      // 4. event_pull rejects thread callers at runtime (hiddenFromThreads enforced on tools/call).
      const threadPullAttempt = yield* callAs(fullThread, toolkit, "event_pull", {
        scope: { kind: "thread", threadId: planThread },
        afterSeq: 0,
      });
      expect(threadPullAttempt.isFailure).toBe(true);

      // 5. Scope is a visibility filter, not an access fence: linked callers can subscribe to
      //    global events and list global sources, and any thread can listen to another thread's
      //    lifecycle events (with immediate alreadySettled detection when already idle/terminal).
      const linkedListenGlobal = yield* callAs(linkedThread, toolkit, "event_listen", {
        name: "Global observer",
        scopeKind: "global",
        eventTypePattern: "thread.*",
        await: false,
      });
      expect(linkedListenGlobal.isFailure, JSON.stringify(linkedListenGlobal.result)).toBe(false);

      const linkedSourceList = yield* callAs(linkedThread, toolkit, "event_source_list", {
        scopeKind: "all",
      });
      expect(linkedSourceList.isFailure, JSON.stringify(linkedSourceList.result)).toBe(false);
      const listedSources = (
        linkedSourceList.result as { sources: ReadonlyArray<{ scope: { kind: string } }> }
      ).sources;
      expect(listedSources.some((src) => src.scope.kind === "global")).toBe(true);

      // Awaiting a thread whose runs are already idle/terminal short-circuits with alreadySettled
      // instead of arming a stale Working listener.
      const settledListen = yield* callAs(fullThread, toolkit, "event_listen", {
        name: "Wait for already idle thread",
        scopeKind: "thread",
        threadId: planThread,
        eventTypePattern: "thread.*",
        await: true,
      });
      expect(settledListen.isFailure, JSON.stringify(settledListen.result)).toBe(false);
      expect(settledListen.result).toMatchObject({
        listener: { enabled: false },
        alreadySettled: { threadId: planThread, status: "idle" },
      });
      const listenersAfterSettled = yield* bus.listListenersForOwner({
        kind: "thread",
        threadId: fullThread,
      });
      expect(listenersAfterSettled.some((l) => l.name === "Wait for already idle thread")).toBe(
        false,
      );

      // 6. Agents cannot spoof reserved system lifecycle event types or create thread_watch sources.
      const spoofCompleted = yield* callAs(fullThread, toolkit, "event_emit", {
        eventType: "thread.completed",
        scopeKind: "self",
        title: "Spoofed completion",
        payload: { threadId: fullThread, runId: "run:fake" },
      });
      expect(spoofCompleted.isFailure).toBe(true);

      const spoofQuota = yield* callAs(fullThread, toolkit, "event_emit", {
        eventType: "quota.refilled",
        scopeKind: "global",
        title: "Spoofed quota",
      });
      expect(spoofQuota.isFailure).toBe(true);

      const threadWatchSpy = yield* callAs(fullThread, toolkit, "event_source_upsert", {
        name: "Spy on another thread",
        scopeKind: "self",
        config: { kind: "thread_watch", targetThreadId: planThread },
      });
      expect(threadWatchSpy.isFailure).toBe(true);

      // 7. event_listen on a disabled local source fails and rolls back (never stuck in Working).
      const disabledSrc = (yield* bus.upsertSource(
        {
          name: "Paused thread source",
          enabled: false,
          scope: { kind: "thread", threadId: fullThread },
          config: { kind: "timer_interval", everyMs: 300_000, eventType: "custom.paused" },
        },
        { authority: { kind: "user" } },
      )).source;
      const listenDisabled = yield* callAs(fullThread, toolkit, "event_listen", {
        name: "Wait on disabled",
        scopeKind: "self",
        sourceId: disabledSrc.id,
        eventTypePattern: "custom.paused",
        await: true,
      });
      expect(listenDisabled.isFailure).toBe(true);
      const remainingListeners = yield* bus.listListenersForOwner({
        kind: "thread",
        threadId: fullThread,
      });
      expect(remainingListeners.some((l) => l.name === "Wait on disabled")).toBe(false);

      // 8. event_cancel_listener rejects system-managed PR watch and thread watch listeners.
      const cancelPr = yield* callAs(fullThread, toolkit, "event_cancel_listener", {
        listenerId: `evtlis:pr:${fullThread}:github.com/org/repo#1` as never,
      });
      expect(cancelPr.isFailure).toBe(true);
      const cancelThreadWatch = yield* callAs(fullThread, toolkit, "event_cancel_listener", {
        listenerId: `evtlis:thread_watch:${fullThread}:local:${planThread}` as never,
      });
      expect(cancelThreadWatch.isFailure).toBe(true);

      // 9. Linked peer event_pull reads events across scopes without fencing (both explicit thread
      //    scope and global scope, which returns events across all scopes).
      const deletedTargetId = ThreadId.make("thread:deleted-target");
      const linkedSessionId = "link:pull-session";
      yield* bus.emit(
        {
          eventType: "thread.deleted",
          scope: { kind: "thread", threadId: deletedTargetId },
          title: "Thread deleted",
          payload: { threadId: deletedTargetId },
        },
        { authority: { kind: "system" } },
      );
      const callAsLinkedPeer = (
        scope: { kind: "global" } | { kind: "thread"; threadId: ThreadId },
      ) =>
        toolkit.handle("event_pull", { scope, afterSeq: 0 }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunk) => chunk.at(-1)!),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:test"),
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
            requestNamespace: "test",
            thread: undefined,
            client: {
              sessionId: linkedSessionId,
              label: "Remote Peer",
              access: {
                runtimeMode: "full-access",
                interactionMode: "default",
                scopes: ["read", "operate"],
              } as never,
              linked: true,
            },
          }),
        );
      const threadPulled = yield* callAsLinkedPeer({ kind: "thread", threadId: deletedTargetId });
      expect(threadPulled.isFailure, JSON.stringify(threadPulled.result)).toBe(false);
      expect(
        (threadPulled.result as { events: ReadonlyArray<{ eventType: string }> }).events.some(
          (e) => e.eventType === "thread.deleted",
        ),
      ).toBe(true);

      const globalPulled = yield* callAsLinkedPeer({ kind: "global" });
      expect(globalPulled.isFailure, JSON.stringify(globalPulled.result)).toBe(false);
      expect(
        (globalPulled.result as { events: ReadonlyArray<{ eventType: string }> }).events.some(
          (e) => e.eventType === "thread.deleted",
        ),
      ).toBe(true);
    }).pipe(Effect.provide(handlersLayer(mockThreadManagement, mockBots)));
  },
);

it.effect(
  "event_listen alreadySettled honors eventTypePattern, minUrgency, and continuationPending",
  () => {
    const watcherThread = ThreadId.make("thread:watcher-settled");
    const completedTarget = ThreadId.make("thread:completed-target");
    const pendingContTarget = ThreadId.make("thread:pending-cont-target");

    const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(
          McpToolAccessTestkit.liveThreadShell(threadId, { runtimeMode: "full-access" }),
        ),
      getThreadRecords: (threadId) =>
        Effect.succeed({
          thread: {
            id: threadId,
            deletedAt: null,
            archivedAt: null,
            runtimeMode: "full-access",
            awaitedEventListenerIds: [],
            activeRunId: null,
            latestRunId: threadId === pendingContTarget ? "run:pc-1" : "run:c-1",
            status: threadId === pendingContTarget ? "failed" : "completed",
            title: "Target",
          },
          runs: [
            {
              id: threadId === pendingContTarget ? "run:pc-1" : "run:c-1",
              ordinal: 1,
              status: threadId === pendingContTarget ? "failed" : "completed",
            },
          ],
          liveInputs: [],
        } as never),
      waitForThread: (input) =>
        Effect.succeed({
          threadId: input.threadId,
          run: {
            id: input.threadId === pendingContTarget ? "run:pc-1" : "run:c-1",
            status: input.threadId === pendingContTarget ? "failed" : "completed",
          },
          timedOut: input.threadId === pendingContTarget,
          continuationPending: input.threadId === pendingContTarget,
        } as never),
      dispatch: () => Effect.succeed({} as never),
    });
    const mockBots = Layer.mock(BotService.BotService)({
      getSessionByProviderThreadId: () => Effect.succeed(null),
    });

    return Effect.gen(function* () {
      const toolkit = yield* BotToolkit;

      // Listening for thread.failed on a completed thread MUST arm a listener, not short-circuit.
      const waitForFailure = yield* callAs(watcherThread, toolkit, "event_listen", {
        name: "Wait only for failure",
        scopeKind: "thread",
        threadId: completedTarget,
        eventTypePattern: "thread.failed",
        await: true,
      });
      expect(waitForFailure.isFailure, JSON.stringify(waitForFailure.result)).toBe(false);
      expect(
        (waitForFailure.result as { alreadySettled?: unknown }).alreadySettled,
      ).toBeUndefined();

      // Listening for thread.completed with minUrgency 5 MUST NOT short-circuit (canonical urgency is 3).
      const highUrgencyWait = yield* callAs(watcherThread, toolkit, "event_listen", {
        name: "High urgency only",
        scopeKind: "thread",
        threadId: completedTarget,
        eventTypePattern: "thread.completed",
        minUrgency: 5,
        await: true,
      });
      expect(highUrgencyWait.isFailure, JSON.stringify(highUrgencyWait.result)).toBe(false);
      expect(
        (highUrgencyWait.result as { alreadySettled?: unknown }).alreadySettled,
      ).toBeUndefined();

      // Listening for thread.completed with default urgency DOES short-circuit on a completed thread.
      const waitCompleted = yield* callAs(watcherThread, toolkit, "event_listen", {
        name: "Wait completed",
        scopeKind: "thread",
        threadId: completedTarget,
        eventTypePattern: "thread.completed",
        await: true,
      });
      expect(waitCompleted.isFailure, JSON.stringify(waitCompleted.result)).toBe(false);
      expect(
        (waitCompleted.result as { alreadySettled?: { status: string } }).alreadySettled?.status,
      ).toBe("completed");

      // Listening for thread.* on a thread with continuationPending MUST NOT short-circuit.
      const waitPendingCont = yield* callAs(watcherThread, toolkit, "event_listen", {
        name: "Wait through pending continuation",
        scopeKind: "thread",
        threadId: pendingContTarget,
        eventTypePattern: "thread.*",
        await: true,
      });
      expect(waitPendingCont.isFailure, JSON.stringify(waitPendingCont.result)).toBe(false);
      expect(
        (waitPendingCont.result as { alreadySettled?: unknown }).alreadySettled,
      ).toBeUndefined();
    }).pipe(Effect.provide(handlersLayer(mockThreadManagement, mockBots)));
  },
);
