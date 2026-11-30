import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  BOT_MAX_MENTION_HOPS,
  BotId,
  EventListenerId,
  EventSourceId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as BotDatabase from "./BotDatabase.ts";
import * as BotService from "./BotService.ts";
import * as EventBusService from "./EventBusService.ts";

const makeModelSelection = () => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.1-sol",
});

interface MockDispatchRecord {
  readonly kind: "create" | "send" | "dispatch";
  readonly threadId: ThreadId;
  readonly text?: string;
  readonly mode?: string;
}

const makeTestLayer = () => {
  const scratchProjectId = ProjectId.make("proj:scratch");
  const dispatchedRef = Ref.makeUnsafe<ReadonlyArray<MockDispatchRecord>>([]);
  const awaitedByThread = new Map<string, Set<string>>();
  const threadsRef = Ref.makeUnsafe<
    Map<
      ThreadId,
      {
        readonly id: ThreadId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly activeRunId: RunId | null;
        readonly deletedAt: null;
        readonly settledAt: DateTime.Utc | null;
        readonly updatedAt: DateTime.Utc;
        readonly createdAt: DateTime.Utc;
        readonly status: "idle" | "running";
      }
    >
  >(new Map());
  const mockNow = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");

  const mockThreadManagement = Layer.mock(ThreadManagementService)({
    dispatch: (command) =>
      Effect.gen(function* () {
        if (command.type === "thread.create") {
          const rec: MockDispatchRecord = { kind: "create", threadId: command.threadId };
          yield* Ref.update(dispatchedRef, (list) => [...list, rec]);
          yield* Ref.update(threadsRef, (map) => {
            const next = new Map(map);
            next.set(command.threadId, {
              id: command.threadId,
              projectId: command.projectId,
              title: command.title,
              activeRunId: null,
              deletedAt: null,
              settledAt: null,
              updatedAt: mockNow,
              createdAt: mockNow,
              status: "idle",
            });
            return next;
          });
        } else if (command.type === "message.dispatch") {
          const rec: MockDispatchRecord = {
            kind: "dispatch",
            threadId: command.threadId,
            text: command.text,
          };
          yield* Ref.update(dispatchedRef, (list) => [...list, rec]);
        } else if (
          command.type === "thread.metadata.update" &&
          command.scheduledTaskWait !== undefined
        ) {
          const set = awaitedByThread.get(command.threadId) ?? new Set<string>();
          for (const taskId of command.scheduledTaskWait.taskIds) {
            if (command.scheduledTaskWait.awaited) set.add(taskId);
            else set.delete(taskId);
          }
          awaitedByThread.set(command.threadId, set);
        }
        return {
          storedEvents: [],
          sequence: 1,
          receipt: {
            commandId: command.commandId,
            status: "accepted" as const,
            result: {},
            committedAt: "2026-11-29T00:00:00.000Z",
          },
        } as never;
      }),
    sendToThread: (input) =>
      Effect.gen(function* () {
        const rec: MockDispatchRecord = {
          kind: "send",
          threadId: input.threadId,
          text: input.text,
          mode: input.mode,
        };
        yield* Ref.update(dispatchedRef, (list) => [...list, rec]);
        return {
          delivery: "started" as const,
          run: { id: RunId.make(`run:${input.commandId}`) },
          storedEvents: [],
          sequence: 1,
        } as never;
      }),
    assertProviderInstanceEnabled: () => Effect.void,
    getThreadShell: (threadId) =>
      Ref.get(threadsRef).pipe(Effect.map((map) => (map.get(threadId) ?? null) as never)),
    getShellSnapshot: (input) =>
      Ref.get(threadsRef).pipe(
        Effect.map((map) => {
          const wanted = input?.threadIds ? new Set(input.threadIds) : null;
          const threads = Array.from(map.values()).filter(
            (t) => wanted === null || wanted.has(t.id),
          );
          return { threads } as never;
        }),
      ),
    getThreadRecords: (threadId) =>
      Ref.get(threadsRef).pipe(
        Effect.map((map) => {
          const base = map.get(threadId) ?? {
            id: threadId,
            projectId: scratchProjectId,
            title: "Worker Thread",
            activeRunId: null,
            deletedAt: null,
            settledAt: null,
            updatedAt: mockNow,
            createdAt: mockNow,
            status: "idle",
          };
          return {
            thread: {
              ...base,
              runtimeMode: "full-access",
              awaitedScheduledTaskIds: [...(awaitedByThread.get(threadId) ?? [])],
            },
            runs: [],
            messages: [],
            turnItems: [],
            pendingRequests: [],
            subagents: [],
          } as never;
        }),
      ),
  });

  const mockManagedFolders = Layer.mock(ManagedProjectFolders)({
    namedProjectsRoot: "/tmp/projects",
    ensureScratchProject: Effect.succeed({
      projectId: scratchProjectId,
      cwd: "/tmp/scratch",
      created: false,
    }),
  });

  const mockProjects = Layer.mock(ProjectService)({
    snapshot: Effect.succeed({
      projects: [
        {
          id: scratchProjectId,
          title: "T3 Code",
          workspaceRoot: "/tmp/t3code",
        },
      ],
    } as never),
    getById: (projectId) =>
      Effect.succeed({
        id: projectId,
        title: "T3 Code",
        workspaceRoot: "/tmp/t3code",
      } as never),
  });

  const launchedTitlesRef = Ref.makeUnsafe<ReadonlyArray<string>>([]);
  let launchSeq = 0;
  const mockThreadLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      Effect.gen(function* () {
        if (!input.title || input.title.trim().length === 0) {
          return yield* Effect.fail("Expected a non-blank string" as never);
        }
        launchSeq += 1;
        const threadId = ThreadId.make(`thread:spawned-${launchSeq}`);
        yield* Ref.update(launchedTitlesRef, (list) => [...list, input.title]);
        yield* Ref.update(threadsRef, (map) => {
          const next = new Map(map);
          next.set(threadId, {
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            activeRunId: null,
            deletedAt: null,
            settledAt: null,
            updatedAt: mockNow,
            createdAt: mockNow,
            status: "idle",
          });
          return next;
        });
        return { threadId } as never;
      }),
  });

  const dbLayer = BotDatabase.layerMemory;
  const eventBusLayer = EventBusService.layer.pipe(
    Layer.provideMerge(dbLayer),
    Layer.provide(mockThreadManagement),
    Layer.provide(NodeCrypto.layer),
  );
  const botLayer = BotService.layer.pipe(
    Layer.provideMerge(eventBusLayer),
    Layer.provideMerge(dbLayer),
    Layer.provide(mockThreadManagement),
    Layer.provide(mockThreadLaunch),
    Layer.provide(mockManagedFolders),
    Layer.provide(mockProjects),
    Layer.provide(NodeCrypto.layer),
  );

  return {
    botLayer,
    dispatchedRef,
    launchedTitlesRef,
    threadsRef,
    scratchProjectId,
    awaitedByThread,
  };
};

it.effect(
  "creates bots, categories, and multi-bot rooms with @handle routing and hop-cap 3 reset on human message",
  () => {
    const { botLayer, dispatchedRef } = makeTestLayer();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;

      const initial = yield* bots.list();
      expect(initial.categories.map((c) => c.name)).toEqual(["DMs", "Channels"]);

      const ops = (yield* bots.upsert({
        name: "Ops Bot",
        handle: "ops",
        modelSelection: makeModelSelection(),
      })).bot;
      const reviewer = (yield* bots.upsert({
        name: "Review Bot",
        handle: "reviewer",
        modelSelection: makeModelSelection(),
      })).bot;

      const room = (yield* bots.upsertRoom({
        name: "Release Room",
        slug: "release-room",
        memberBotIds: [ops.id, reviewer.id],
      })).room;

      yield* bots.sendMessage({
        roomId: room.id,
        text: "Hey @ops please check the build status",
      });
      const afterHuman = yield* Ref.get(dispatchedRef);
      expect(afterHuman.filter((d) => d.kind === "send")).toHaveLength(1);
      const listWhileThinking = yield* bots.list();
      expect(listWhileThinking.activeThinking).toContainEqual({
        botId: ops.id,
        roomId: room.id,
      });

      for (let hop = 0; hop < BOT_MAX_MENTION_HOPS + 2; hop++) {
        const sender = hop % 2 === 0 ? ops : reviewer;
        const targetHandle = hop % 2 === 0 ? "reviewer" : "ops";
        yield* bots.recordBotMessage({
          botId: sender.id,
          roomId: room.id,
          text: `Hop ${hop + 1} handing off to @${targetHandle}`,
        });
      }
      const afterHops = yield* Ref.get(dispatchedRef);
      expect(afterHops.filter((d) => d.kind === "send")).toHaveLength(1 + BOT_MAX_MENTION_HOPS);

      yield* bots.sendMessage({
        roomId: room.id,
        text: "@ops new task, feel free to ping @reviewer",
      });
      yield* bots.recordBotMessage({
        botId: ops.id,
        roomId: room.id,
        text: "Passing to @reviewer after human reset",
      });
      const afterReset = yield* Ref.get(dispatchedRef);
      expect(afterReset.filter((d) => d.kind === "send")).toHaveLength(
        1 + BOT_MAX_MENTION_HOPS + 3,
      );

      // Silent background heartbeat on a fresh bot must NOT show up in activeThinking.
      const silentBot = (yield* bots.upsert({
        name: "Quiet Heartbeat Bot",
        handle: "quietbot",
        modelSelection: makeModelSelection(),
      })).bot;
      const bus = yield* EventBusService.EventBusService;
      yield* bus.upsertListener({
        name: "Quiet heartbeat",
        owner: { kind: "bot", botId: silentBot.id },
        scope: { kind: "global" },
        eventTypePattern: "timer.heartbeat",
        action: { kind: "bot_inbox", botId: silentBot.id, urgency: "when_idle" },
      });
      yield* bus.emit({
        eventType: "timer.heartbeat",
        scope: { kind: "global" },
        urgency: "when_idle",
        title: "Heartbeat tick",
      });
      const listAfterHeartbeat = yield* bots.list();
      expect(listAfterHeartbeat.bots.find((b) => b.id === silentBot.id)?.presence).toBe("working");
      expect(listAfterHeartbeat.activeThinking?.some((entry) => entry.botId === silentBot.id)).toBe(
        false,
      );
    }).pipe(Effect.provide(botLayer));
  },
);

it.effect(
  "enforces deferred brainstorm context release, explicit reset, worker context lookup, and actionRef ownership security",
  () => {
    const {
      botLayer,
      dispatchedRef,
      launchedTitlesRef,
      threadsRef,
      scratchProjectId,
      awaitedByThread,
    } = makeTestLayer();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const bus = yield* EventBusService.EventBusService;

      const ops = (yield* bots.upsert({
        name: "Ops Bot",
        handle: "ops",
        contextReleaseGraceMinutes: 15,
        defaultThreadLifetimeMinutes: 45,
        modelSelection: makeModelSelection(),
      })).bot;

      const room = (yield* bots.upsertRoom({
        name: "Backend",
        slug: "backend",
        projectId: scratchProjectId,
        memberBotIds: [ops.id],
      })).room;

      const ownedThread = ThreadId.make("thread:owned");
      const foreignThread = ThreadId.make("thread:foreign");
      yield* Ref.update(threadsRef, (map) => {
        const next = new Map(map);
        for (const id of [ownedThread, foreignThread]) {
          next.set(id, {
            id,
            projectId: scratchProjectId,
            title: id === ownedThread ? "Owned Worker" : "Foreign Thread",
            activeRunId: null,
            deletedAt: null,
            settledAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
            createdAt: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
            status: "idle",
          });
        }
        return next;
      });

      yield* bots.assignThread({
        threadId: ownedThread,
        botId: ops.id,
        originRoomId: room.id,
        lifetimeMinutes: 45,
      });

      const workerCtx = yield* bots.buildWorkerContextForThread(ownedThread);
      expect(workerCtx).toContain("<bot_worker_context>");
      expect(workerCtx).toContain("Ops Bot (@ops");
      expect(workerCtx).toContain("#backend");
      expect(workerCtx).toContain("45m");

      const upcoming = yield* bus.listUpcomingForScope({
        kind: "thread",
        threadId: ownedThread,
      });
      expect(upcoming.some((e) => e.eventType === "thread.lifetime_expired")).toBe(true);

      // Spawning with releaseContext schedules a future grace window (15m ahead).
      yield* bots.recordThreadDispatch({
        botId: ops.id,
        roomId: null,
        threadId: ownedThread,
        title: "Owned Worker",
        releaseContext: true,
      });
      const afterSpawn = yield* bots.get(ops.id);
      expect(afterSpawn?.dmContextReleaseAfter).not.toBeNull();

      // Explicit resetContext marks release immediately (<= now, earlier than the 15m grace window).
      yield* bots.resetContext({ botId: ops.id, roomId: null });
      const afterReset = yield* bots.get(ops.id);
      expect(afterReset?.dmContextReleaseAfter).not.toBeNull();
      expect(Date.parse(afterReset!.dmContextReleaseAfter!)).toBeLessThan(
        Date.parse(afterSpawn!.dmContextReleaseAfter!),
      );

      // Security boundary: actionRef targeting a foreign thread MUST fail!
      const badActionRef = yield* bots
        .recordBotMessage({
          botId: ops.id,
          roomId: null,
          text: "Trying to bubble foreign secret card",
          actionRef: {
            threadId: foreignThread,
            kind: "secret_request",
            itemId: "item:1",
          },
        })
        .pipe(Effect.flip);
      expect(badActionRef._tag).toBe("BotError");
      expect(badActionRef.message).toContain("owned by this bot");

      // Security boundary: declining a request on a foreign thread MUST fail!
      const badDecline = yield* bots
        .declineOwnedThreadRequest({
          botId: ops.id,
          threadId: foreignThread,
          kind: "secret_request",
          itemId: "item:1",
        })
        .pipe(Effect.flip);
      expect(badDecline._tag).toBe("BotError");
      expect(badDecline.message).toContain("does not own");

      // listOwnedThreads finds the owned thread by query.
      const found = yield* bots.listOwnedThreads(ops.id, {
        status: "active",
        query: "Owned",
      });
      expect(found.map((t) => t.threadId)).toEqual([ownedThread]);

      // Webhook-only bot_inbox listener must NOT mark hasActiveHeartbeat = true; timer source DOES!
      const hookSrc = (yield* bus.upsertSource({
        name: "Webhook Only",
        scope: { kind: "bot", botId: ops.id },
        config: { kind: "webhook", eventType: "webhook.ping" },
      })).source;
      yield* bus.upsertListener({
        name: "hook-listener",
        owner: { kind: "bot", botId: ops.id },
        scope: { kind: "bot", botId: ops.id },
        sourceId: hookSrc.id,
        eventTypePattern: "webhook.ping",
        action: { kind: "bot_inbox", botId: ops.id, urgency: "silent" },
      });
      expect((yield* bots.get(ops.id))?.hasActiveHeartbeat).toBe(false);

      yield* bus.attachHeartbeatPreset({ botId: ops.id, everyMinutes: 15 });
      expect((yield* bots.get(ops.id))?.hasActiveHeartbeat).toBe(true);

      // Non-member bot MUST be blocked from posting or listening in a channel it does not belong to!
      const outsider = (yield* bots.upsert({
        name: "Outsider Bot",
        handle: "outsider",
        modelSelection: makeModelSelection(),
      })).bot;
      const outsiderPostErr = yield* bots
        .recordBotMessage({
          botId: outsider.id,
          roomId: room.id,
          text: "Unauthorized channel post",
        })
        .pipe(Effect.flip);
      expect(outsiderPostErr.message).toContain("not a member");
      const outsiderListenErr = yield* bus
        .upsertListener({
          name: "outsider-listen",
          owner: { kind: "bot", botId: outsider.id },
          scope: { kind: "channel", roomId: room.id },
          eventTypePattern: "*",
          action: { kind: "bot_inbox", botId: outsider.id, urgency: "silent" },
        })
        .pipe(Effect.flip);
      expect(outsiderListenErr.message).toContain("belongs to");

      // Non-member bot CANNOT route a self/global listener action into a foreign room OR reset its context OR view its upcoming channel events!
      const outsiderActionRoomErr = yield* bus
        .upsertListener({
          name: "outsider-self-to-foreign-room",
          owner: { kind: "bot", botId: outsider.id },
          scope: { kind: "bot", botId: outsider.id },
          eventTypePattern: "*",
          action: { kind: "bot_inbox", botId: outsider.id, roomId: room.id, urgency: "silent" },
        })
        .pipe(Effect.flip);
      expect(outsiderActionRoomErr.message).toContain("belongs to");

      const outsiderResetErr = yield* bots
        .resetContext({ botId: outsider.id, roomId: room.id })
        .pipe(Effect.flip);
      expect(outsiderResetErr.message).toContain("not a member");

      const futureRoomEvent = (yield* bus.emit({
        eventType: "channel.reminder",
        scope: { kind: "channel", roomId: room.id },
        title: "Secret room reminder",
        deliverAt: DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, Duration.hours(2))),
      })).event;
      const outsiderBusSnap = yield* bus.snapshot({ botId: outsider.id });
      expect(outsiderBusSnap.upcomingEvents.some((e) => e.id === futureRoomEvent.id)).toBe(false);
      const opsBusSnap = yield* bus.snapshot({ botId: ops.id });
      expect(opsBusSnap.upcomingEvents.some((e) => e.id === futureRoomEvent.id)).toBe(true);

      // Hidden monologue rows MUST NOT crowd visible messages out of listMessages!
      yield* bots.recordBotMessage({
        botId: ops.id,
        roomId: room.id,
        text: "Visible room update",
      });
      const sql = yield* BotDatabase.BotDatabase;
      const monoTs = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.seconds(1)),
      );
      for (let i = 0; i < 6; i += 1) {
        yield* sql`
          INSERT INTO bot_messages (message_id, bot_id, room_id, role, visibility, kind, text, created_at)
          VALUES (${`botmsg:mono:${i}`}, ${ops.id}, ${room.id}, 'bot', 'monologue', 'heartbeat_noop', 'silent', ${monoTs})
        `;
      }
      const limitedMsgs = yield* bots.listMessages({ roomId: room.id, limit: 2 });
      expect(
        limitedMsgs.messages.some(
          (m) => m.visibility === "visible" && m.text === "Visible room update",
        ),
      ).toBe(true);

      // Spoofed thread.lifetime_expired event MUST NOT mark expired OR burn the real once:true deadline listener!
      yield* bus.emit({
        eventType: "thread.lifetime_expired",
        scope: { kind: "thread", threadId: ownedThread },
        title: "Spoofed expiry",
      });
      const listAfterSpoof = yield* bots.list();
      expect(listAfterSpoof.threadLifetimes[ownedThread]?.expiredAt).toBeNull();

      // When the real 45m deadline arrives, the real once-listener STILL fires and marks expiredAt!
      yield* TestClock.adjust(Duration.minutes(46));
      yield* bus.runDueWork();
      const listAfterRealExpiry = yield* bots.list();
      expect(listAfterRealExpiry.threadLifetimes[ownedThread]?.expiredAt).not.toBeNull();

      // Deleting a room cascades its room inbox rows instead of moving them to DM inbox!
      const tempRoom = (yield* bots.upsertRoom({
        name: "Temp Channel",
        slug: "temp-channel",
        leadBotId: ops.id,
        memberBotIds: [ops.id, outsider.id],
      })).room;
      yield* bots.pushEvent({
        botId: ops.id,
        roomId: tempRoom.id,
        source: "manual",
        urgency: "silent",
        title: "Temp room alert",
        body: "Should disappear on room delete",
      });
      yield* bots.pushEvent({
        botId: outsider.id,
        roomId: tempRoom.id,
        source: "manual",
        urgency: "silent",
        title: "Outsider room alert",
        body: "Should disappear when removed from room",
      });
      // Removing outsider from tempRoom immediately revokes its room inbox items!
      yield* bots.upsertRoom({
        id: tempRoom.id,
        name: "Temp Channel",
        slug: "temp-channel",
        leadBotId: ops.id,
        memberBotIds: [ops.id],
      });
      const outsiderInboxAfterRemoval = yield* bots.listInbox({ botId: outsider.id });
      expect(outsiderInboxAfterRemoval.events.some((e) => e.title === "Outsider room alert")).toBe(
        false,
      );
      // Deleting tempRoom deletes its room inbox rows (never turns them into roomId=null DM rows)!
      yield* bots.deleteRoom({ roomId: tempRoom.id });
      const opsInboxAfterRoomDelete = yield* bots.listInbox({ botId: ops.id });
      expect(opsInboxAfterRoomDelete.events.some((e) => e.title === "Temp room alert")).toBe(false);

      // Owned worker thread automatically registers as a bot-scoped Event Source, and notifyBotFromThread emits a normal StreamEvent with urgency!
      const opsSources = (yield* bus.snapshot({ botId: ops.id })).sources;
      expect(
        opsSources.some((s) => s.config.kind === "thread" && s.config.threadId === ownedThread),
      ).toBe(true);
      const notifyRes = yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "silent",
        title: "Worker checkpoint",
        message: "Passed lint and unit checks.",
      });
      expect(notifyRes.delivered).toBe(true);
      const opsInboxAfterNotify = yield* bots.listInbox({ botId: ops.id });
      expect(
        opsInboxAfterNotify.events.some(
          (e) =>
            e.title === "Worker checkpoint" &&
            e.urgency === "silent" &&
            e.source === "thread_update" &&
            e.threadId === ownedThread,
        ),
      ).toBe(true);

      // Pausing the bot's worker listener sticks across notifyBotFromThread and reports delivered=false!
      const threadListenerId = EventListenerId.make(`evtlis:threads:${ops.id}`);
      yield* bus.setListenerEnabled({ listenerId: threadListenerId, enabled: false });
      const pausedNotifyRes = yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "interrupt",
        title: "Should stay paused",
        message: "Listener was paused by user.",
      });
      expect(pausedNotifyRes.delivered).toBe(false);
      const listenerStillPaused = (yield* bus.snapshot({ botId: ops.id })).listeners.find(
        (l) => l.id === threadListenerId,
      );
      expect(listenerStillPaused?.enabled).toBe(false);
      yield* bus.setListenerEnabled({ listenerId: threadListenerId, enabled: true });

      // Pausing the worker thread's Event Source also sticks and suppresses notifyBotFromThread!
      const threadSourceId = EventSourceId.make(`evtsrc:thread:${ownedThread}`);
      yield* bus.setSourceEnabled({ sourceId: threadSourceId, enabled: false });
      const pausedSourceRes = yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "when_idle",
        title: "Source paused",
        message: "Should not deliver.",
      });
      expect(pausedSourceRes.delivered).toBe(false);
      expect((yield* bus.getSource(threadSourceId))?.enabled).toBe(false);
      yield* bus.setSourceEnabled({ sourceId: threadSourceId, enabled: true });

      // Reassigning a worker thread from ops to outsider cleanly moves its thread source even with bound listeners!
      const boundToOpsThread = (yield* bus.upsertListener({
        name: "Ops thread watcher",
        owner: { kind: "bot", botId: ops.id },
        scope: { kind: "bot", botId: ops.id },
        sourceId: threadSourceId,
        eventTypePattern: "thread.*",
        action: { kind: "bot_inbox", botId: ops.id, urgency: "silent" },
      })).listener;
      expect(boundToOpsThread.sourceId).toBe(threadSourceId);
      yield* bots.assignThread({ threadId: ownedThread, botId: outsider.id });
      const reassignedNotify = yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "silent",
        title: "Delivered to new owner",
        message: "After reassignment.",
      });
      expect(reassignedNotify).toEqual({ delivered: true, botId: outsider.id });
      yield* bots.assignThread({ threadId: ownedThread, botId: ops.id });

      // Event-level urgency applies consistently to non-thread.* events, and untrusted payloads cannot spoof roomId/threadId!
      const deployHook = (yield* bus.upsertSource({
        name: "Deploy Events",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "deploy.done" },
      })).source;
      yield* bus.upsertListener({
        name: "Ops deploy listener",
        owner: { kind: "bot", botId: ops.id },
        scope: { kind: "global" },
        sourceId: deployHook.id,
        eventTypePattern: "deploy.*",
        action: { kind: "bot_inbox", botId: ops.id, urgency: "when_idle" },
      });
      yield* bus.emit({
        sourceId: deployHook.id,
        eventType: "deploy.done",
        scope: { kind: "global" },
        urgency: "silent",
        title: "Silent deploy with spoofed fields",
        payload: {
          body: "Deploy complete",
          roomId: room.id,
          threadId: ownedThread,
          projectId: scratchProjectId,
        },
      });
      const opsInboxAfterDeploy = yield* bots.listInbox({ botId: ops.id });
      const deployEvent = opsInboxAfterDeploy.events.find(
        (e) => e.title === "Silent deploy with spoofed fields",
      );
      expect(deployEvent).toBeDefined();
      expect(deployEvent?.urgency).toBe("silent");
      expect(deployEvent?.roomId).toBeNull();
      expect(deployEvent?.threadId).toBeNull();
      expect(deployEvent?.projectId).toBeNull();

      // thread_wake honors explicit event urgency: silent does not wake, when_idle queues on busy, interrupt steers on busy.
      const wakeThread = ThreadId.make("thread:wake-urgency");
      const wakeNow = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
      yield* Ref.update(threadsRef, (map) => {
        const next = new Map(map);
        next.set(wakeThread, {
          id: wakeThread,
          projectId: scratchProjectId,
          title: "Busy Worker",
          activeRunId: RunId.make("run:busy-worker"),
          deletedAt: null,
          settledAt: null,
          updatedAt: wakeNow,
          createdAt: wakeNow,
          status: "running",
        });
        return next;
      });
      yield* bus.upsertListener({
        name: "Wake worker on signal",
        owner: { kind: "thread", threadId: wakeThread },
        scope: { kind: "global" },
        eventTypePattern: "signal.*",
        once: false,
        action: { kind: "thread_wake", threadId: wakeThread },
      });
      const sendsBeforeSignal = (yield* Ref.get(dispatchedRef)).filter(
        (d) => d.kind === "send" && d.threadId === wakeThread,
      ).length;
      yield* bus.emit({
        eventType: "signal.quiet",
        scope: { kind: "global" },
        urgency: "silent",
        title: "Quiet signal",
      });
      expect(
        (yield* Ref.get(dispatchedRef)).filter(
          (d) => d.kind === "send" && d.threadId === wakeThread,
        ).length,
      ).toBe(sendsBeforeSignal);
      yield* bus.emit({
        eventType: "signal.idle",
        scope: { kind: "global" },
        urgency: "when_idle",
        title: "Queue signal",
      });
      yield* bus.emit({
        eventType: "signal.urgent",
        scope: { kind: "global" },
        urgency: "interrupt",
        title: "Urgent signal",
      });
      const wakeSends = (yield* Ref.get(dispatchedRef)).filter(
        (d) => d.kind === "send" && d.threadId === wakeThread,
      );
      expect(wakeSends.slice(sendsBeforeSignal).map((d) => d.mode)).toEqual(["queue", "steer"]);

      // thread_wake listener-level default urgency applies when event omits urgency (silent stays quiet, interrupt steers).
      yield* bus.upsertListener({
        name: "Silent default thread listener",
        owner: { kind: "thread", threadId: wakeThread },
        scope: { kind: "global" },
        eventTypePattern: "default_silent.*",
        once: false,
        action: { kind: "thread_wake", threadId: wakeThread, urgency: "silent" },
      });
      yield* bus.upsertListener({
        name: "Interrupt default thread listener",
        owner: { kind: "thread", threadId: wakeThread },
        scope: { kind: "global" },
        eventTypePattern: "default_interrupt.*",
        once: false,
        action: { kind: "thread_wake", threadId: wakeThread, urgency: "interrupt" },
      });
      const sendsBeforeDefaults = (yield* Ref.get(dispatchedRef)).filter(
        (d) => d.kind === "send" && d.threadId === wakeThread,
      ).length;
      yield* bus.emit({
        eventType: "default_silent.ping",
        scope: { kind: "global" },
        title: "No urgency -> uses listener silent default",
      });
      yield* bus.emit({
        eventType: "default_interrupt.ping",
        scope: { kind: "global" },
        title: "No urgency -> uses listener interrupt default",
      });
      const defaultSends = (yield* Ref.get(dispatchedRef))
        .filter((d) => d.kind === "send" && d.threadId === wakeThread)
        .slice(sendsBeforeDefaults);
      expect(defaultSends.map((d) => d.mode)).toEqual(["steer"]);

      // Silent one-shot thread_wake consumes `once` and releases awaitedScheduledTaskIds without starting a turn,
      // and when_idle on an idle thread uses `mode: "queue"` (never `"auto"`).
      const idleWakeThread = ThreadId.make("thread:idle-wake");
      yield* Ref.update(threadsRef, (map) => {
        const next = new Map(map);
        next.set(idleWakeThread, {
          id: idleWakeThread,
          projectId: scratchProjectId,
          title: "Idle Worker",
          activeRunId: null,
          deletedAt: null,
          settledAt: null,
          updatedAt: wakeNow,
          createdAt: wakeNow,
          status: "idle",
        });
        return next;
      });
      const silentOnceLis = (yield* bus.upsertListener({
        name: "Silent once wake",
        owner: { kind: "thread", threadId: idleWakeThread },
        scope: { kind: "global" },
        eventTypePattern: "silent_once.*",
        once: true,
        action: { kind: "thread_wake", threadId: idleWakeThread, urgency: "silent" },
      })).listener;
      yield* bus.awaitListeners({
        threadId: idleWakeThread,
        listenerIds: [silentOnceLis.id],
        awaited: true,
      });
      expect(awaitedByThread.get(idleWakeThread)?.has(silentOnceLis.id)).toBe(true);
      const idleSendsBefore = (yield* Ref.get(dispatchedRef)).filter(
        (d) => d.kind === "send" && d.threadId === idleWakeThread,
      ).length;
      const silentOnceEmitted = (yield* bus.emit({
        eventType: "silent_once.done",
        scope: { kind: "global" },
        title: "Silent completion",
      })).event;
      expect(yield* bus.countEventDeliveries(silentOnceEmitted.id)).toBe(0);
      expect(
        (yield* Ref.get(dispatchedRef)).filter(
          (d) => d.kind === "send" && d.threadId === idleWakeThread,
        ).length,
      ).toBe(idleSendsBefore);
      expect(awaitedByThread.get(idleWakeThread)?.has(silentOnceLis.id)).toBe(false);
      expect(
        (yield* bus.snapshot({ threadId: idleWakeThread })).listeners.find(
          (l) => l.id === silentOnceLis.id,
        )?.enabled,
      ).toBe(false);

      yield* bus.upsertListener({
        name: "Idle queue wake",
        owner: { kind: "thread", threadId: idleWakeThread },
        scope: { kind: "global" },
        eventTypePattern: "idle_queue.*",
        once: true,
        action: { kind: "thread_wake", threadId: idleWakeThread, urgency: "when_idle" },
      });
      yield* bus.emit({
        eventType: "idle_queue.ping",
        scope: { kind: "global" },
        title: "Idle when_idle ping",
      });
      const idleSendsAfter = (yield* Ref.get(dispatchedRef))
        .filter((d) => d.kind === "send" && d.threadId === idleWakeThread)
        .slice(idleSendsBefore);
      expect(idleSendsAfter.map((d) => d.mode)).toEqual(["queue"]);

      // Recurring (once: false) thread_wake listener releases its wait on a silent event.
      const recurringSilentLis = (yield* bus.upsertListener({
        name: "Recurring silent wake",
        owner: { kind: "thread", threadId: idleWakeThread },
        scope: { kind: "global" },
        eventTypePattern: "recurring_silent.*",
        once: false,
        action: { kind: "thread_wake", threadId: idleWakeThread, urgency: "silent" },
      })).listener;
      yield* bus.awaitListeners({
        threadId: idleWakeThread,
        listenerIds: [recurringSilentLis.id],
        awaited: true,
      });
      expect(awaitedByThread.get(idleWakeThread)?.has(recurringSilentLis.id)).toBe(true);
      yield* bus.emit({
        eventType: "recurring_silent.tick",
        scope: { kind: "global" },
        title: "Silent recurring event",
      });
      expect(awaitedByThread.get(idleWakeThread)?.has(recurringSilentLis.id)).toBe(false);

      // Adding an explicit worker-thread listener overrides the seeded catch-all thread.* listener
      // so the bot receives one inbox delivery instead of two.
      const explicitWorkerLis = (yield* bus.upsertListener({
        name: "Explicit worker listener",
        owner: { kind: "bot", botId: ops.id },
        scope: { kind: "bot", botId: ops.id },
        sourceId: threadSourceId,
        eventTypePattern: "thread.*",
        action: { kind: "bot_inbox", botId: ops.id, urgency: "silent" },
      })).listener;
      const inboxCountBeforeExplicit = (yield* bots.listInbox({ botId: ops.id })).events.length;
      yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "silent",
        title: "Single delivery override check",
        message: "Should deliver exactly once.",
      });
      const inboxAfterExplicit = (yield* bots.listInbox({ botId: ops.id })).events;
      expect(inboxAfterExplicit.length).toBe(inboxCountBeforeExplicit + 1);
      yield* bus.deleteListener({ listenerId: explicitWorkerLis.id });

      // Bot inbox when_idle wakes use mode: "queue" (never "auto") so concurrent wakes cannot steer.
      const opsFresh = yield* bots.get(ops.id);
      if (opsFresh?.dmThreadId) {
        const dmSendsBefore = (yield* Ref.get(dispatchedRef)).filter(
          (d) => d.kind === "send" && d.threadId === opsFresh.dmThreadId,
        ).length;
        yield* bots.pushEvent({
          botId: ops.id,
          source: "timer",
          urgency: "when_idle",
          title: "Queue-mode idle check",
          body: "Must never send auto.",
        });
        const dmSendsAfter = (yield* Ref.get(dispatchedRef))
          .filter((d) => d.kind === "send" && d.threadId === opsFresh.dmThreadId)
          .slice(dmSendsBefore);
        expect(dmSendsAfter.every((d) => d.mode === "queue")).toBe(true);
      }

      // Worker thread notifications increment thread source fireCount/lastFiredAt,
      // and reassigning a worker thread disables & releases thread waits bound to the previous bot's sources.
      const beforeWorkerFire = (yield* bus.getSource(threadSourceId))?.fireCount ?? 0;
      yield* bots.notifyBotFromThread({
        threadId: ownedThread,
        urgency: "silent",
        title: "Counted worker update",
        message: "Should increment fireCount.",
      });
      const afterWorkerFire = yield* bus.getSource(threadSourceId);
      expect(afterWorkerFire?.fireCount).toBe(beforeWorkerFire + 1);
      expect(afterWorkerFire?.lastFiredAt).not.toBeNull();

      const opsOnlyGlobalSrc = (yield* bus.upsertSource({
        name: "Ops Restricted Feed",
        scope: { kind: "global" },
        targetBotIds: [ops.id],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "ops_only.tick" },
      })).source;
      const ownedWaitForOpsSrc = (yield* bus.upsertListener({
        name: "Owned thread waits on ops-only source",
        owner: { kind: "thread", threadId: ownedThread },
        scope: { kind: "global" },
        sourceId: opsOnlyGlobalSrc.id,
        eventTypePattern: "ops_only.tick",
        once: true,
        action: { kind: "thread_wake", threadId: ownedThread },
      })).listener;
      yield* bus.awaitListeners({
        threadId: ownedThread,
        listenerIds: [ownedWaitForOpsSrc.id],
        awaited: true,
      });
      expect(awaitedByThread.get(ownedThread)?.has(ownedWaitForOpsSrc.id)).toBe(true);
      yield* bots.assignThread({ threadId: ownedThread, botId: outsider.id });
      expect(awaitedByThread.get(ownedThread)?.has(ownedWaitForOpsSrc.id)).toBe(false);
      expect(
        (yield* bus.snapshot({ threadId: ownedThread })).listeners.find(
          (l) => l.id === ownedWaitForOpsSrc.id,
        )?.enabled,
      ).toBe(false);
      yield* bots.assignThread({ threadId: ownedThread, botId: ops.id });

      // Removing a bot from a room reconciles channel-scoped source audiences and disables its channel listeners.
      yield* bots.upsertRoom({
        id: room.id,
        name: room.name,
        memberBotIds: [ops.id, outsider.id],
      });
      const chanTargetedSrc = (yield* bus.upsertSource({
        name: "Channel Restricted Hook",
        scope: { kind: "channel", roomId: room.id },
        targetBotIds: [ops.id, outsider.id],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "chan.restricted" },
      })).source;
      const outsiderChanLis = (yield* bus.upsertListener({
        name: "Outsider channel listener",
        owner: { kind: "bot", botId: outsider.id },
        scope: { kind: "channel", roomId: room.id },
        sourceId: chanTargetedSrc.id,
        eventTypePattern: "chan.restricted",
        action: { kind: "bot_inbox", botId: outsider.id, urgency: "silent" },
      })).listener;
      yield* bots.upsertRoom({
        id: room.id,
        name: room.name,
        memberBotIds: [ops.id],
      });
      expect((yield* bus.getSource(chanTargetedSrc.id))?.targetBotIds).toEqual([ops.id]);
      expect(
        (yield* bus.snapshot({ botId: outsider.id })).listeners.find(
          (l) => l.id === outsiderChanLis.id,
        )?.enabled,
      ).toBe(false);

      // Pre-upgrade bot with thread_listener_seeded=0 gets seeded on first worker notify without needing assignThread.
      const legacyBotId = BotId.make("bot:legacy-upgrade");
      const legacyThreadId = ThreadId.make("thread:legacy-worker");
      const legacyNow = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, thread_listener_seeded, created_at, updated_at)
        VALUES (${legacyBotId}, 'legacy', 'Legacy Bot', '{"instanceId":"codex","model":"gpt-6.1-sol"}', 0, ${legacyNow}, ${legacyNow})
      `;
      yield* sql`
        INSERT INTO bot_thread_assignments (thread_id, bot_id, assigned_at)
        VALUES (${legacyThreadId}, ${legacyBotId}, ${legacyNow})
      `;
      const legacyNotify = yield* bots.notifyBotFromThread({
        threadId: legacyThreadId,
        urgency: "silent",
        title: "Legacy update",
        message: "Still arrives after upgrade.",
      });
      expect(legacyNotify).toEqual({ delivered: true, botId: legacyBotId });

      // listMessages hydrates specific older message IDs beyond limit for Agent Trace history.
      const m1 = yield* bots.recordBotMessage({
        botId: ops.id,
        roomId: null,
        text: "Older message 1",
      });
      yield* bots.recordBotMessage({ botId: ops.id, roomId: null, text: "Newest message 2" });
      const hydrated = yield* bots.listMessages({
        botId: ops.id,
        limit: 1,
        includeMessageIds: [m1.id],
      });
      expect(hydrated.messages.some((m) => m.id === m1.id && m.text === "Older message 1")).toBe(
        true,
      );

      // Room listener publishes directly as a visible channel message when an event fires!
      const deploySource = (yield* bus.upsertSource({
        name: "Deploy Feed",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "deploy.alert" },
      })).source;
      yield* bus.upsertListener({
        name: "Post deploys to room",
        owner: { kind: "room", roomId: room.id },
        scope: { kind: "global" },
        sourceId: deploySource.id,
        eventTypePattern: "deploy.alert",
        action: { kind: "room_message", roomId: room.id },
      });
      yield* bus.emit({
        sourceId: deploySource.id,
        eventType: "deploy.alert",
        scope: { kind: "global" },
        title: "Staging green",
        payload: { body: "v1.2.3 deployed cleanly" },
      });
      const roomMsgsAfterHook = yield* bots.listMessages({ roomId: room.id, limit: 20 });
      expect(
        roomMsgsAfterHook.messages.some(
          (m) =>
            m.visibility === "visible" &&
            m.kind === "event_notice" &&
            m.text.includes("Staging green") &&
            m.text.includes("v1.2.3 deployed cleanly"),
        ),
      ).toBe(true);

      // Dreaming reflection is strictly silent (updates lastReflectionAt, emits zero chat messages)
      // and recordThreadDispatch stays hidden from visible Chat Mode!
      const dmMsgsBeforeDream = (yield* bots.listMessages({ botId: ops.id, limit: 50 })).messages
        .length;
      const dreamResult = yield* bots.reflectNow({ botId: ops.id });
      expect(dreamResult.bot.lastReflectionAt).not.toBeNull();
      const dmMsgsAfterDream = (yield* bots.listMessages({ botId: ops.id, limit: 50 })).messages;
      expect(dmMsgsAfterDream.length).toBe(dmMsgsBeforeDream);
      expect(dmMsgsAfterDream.some((m) => m.kind === "dream_summary")).toBe(false);

      const dispatchMsg = yield* bots.recordThreadDispatch({
        botId: ops.id,
        roomId: room.id,
        threadId: ownedThread,
        title: "Hidden dispatch check",
        releaseContext: false,
      });
      expect(dispatchMsg.visibility).toBe("monologue");

      // Custom hex accent color, cropped avatar image, and configurable EventSource icon persist cleanly.
      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const styledBot = (yield* bots.upsert({
        id: ops.id,
        name: ops.name,
        accentColor: "#7c3aed",
        avatarImage: tinyPng,
        modelSelection: makeModelSelection(),
      })).bot;
      expect(styledBot.accentColor).toBe("#7c3aed");
      expect(styledBot.avatarImage).toBe(tinyPng);

      const iconSource = (yield* bus.upsertSource({
        name: "Custom Icon Feed",
        icon: "rocket",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "release.ping" },
      })).source;
      expect(iconSource.icon).toBe("rocket");

      // Omitting name on update preserves the existing name; passing "" explicitly clears it.
      const updatedWithoutName = (yield* bus.upsertSource({
        id: iconSource.id,
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "release.ping" },
      })).source;
      expect(updatedWithoutName.name).toBe("Custom Icon Feed");

      const clearedName = (yield* bus.upsertSource({
        id: iconSource.id,
        name: "",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "release.ping" },
      })).source;
      expect(clearedName.name).toBe("");

      const unnamedSource = (yield* bus.upsertSource({
        name: "",
        icon: "heart-pulse",
        scope: { kind: "bot", botId: ops.id },
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.heartbeat" },
      })).source;
      expect(unnamedSource.name).toBe("");
      expect(unnamedSource.icon).toBe("heart-pulse");

      // Reapplying heartbeat preset preserves a custom source name instead of wiping it.
      const hbSourceId = EventSourceId.make(`evtsrc:heartbeat:${ops.id}`);
      yield* bus.upsertSource({
        id: hbSourceId,
        name: "Ops Custom Pulse",
        scope: { kind: "bot", botId: ops.id },
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.heartbeat" },
      });
      const updatedPreset = yield* bus.attachHeartbeatPreset({ botId: ops.id, everyMinutes: 30 });
      expect(updatedPreset.source.name).toBe("Ops Custom Pulse");

      // Recurring timer emitting empty title still spawns a worker thread via eventType fallback.
      const spawnTimer = (yield* bus.upsertSource({
        name: "",
        scope: { kind: "bot", botId: ops.id },
        config: { kind: "timer_interval", everyMs: 60_000, eventType: "deploy.sweep" },
      })).source;
      yield* bus.upsertListener({
        name: "Spawn worker without explicit title",
        owner: { kind: "bot", botId: ops.id },
        scope: { kind: "bot", botId: ops.id },
        sourceId: spawnTimer.id,
        eventTypePattern: "deploy.sweep",
        action: {
          kind: "bot_spawn_thread",
          botId: ops.id,
          projectId: scratchProjectId,
          promptTemplate: "Run sweep checks.",
          runtimeMode: "full-access",
        },
      });
      yield* TestClock.adjust(Duration.minutes(2));
      yield* bus.runDueWork();
      const launchedTitles = yield* Ref.get(launchedTitlesRef);
      expect(launchedTitles).toContain("deploy.sweep");

      // Deleting the bot cleans up its scoped sources, listeners, and pending events via EventBusService.
      yield* bots.delete({ botId: ops.id });
      const busSnapAfterDelete = yield* bus.snapshot({ botId: ops.id });
      expect(busSnapAfterDelete.listeners).toHaveLength(0);
      expect(
        busSnapAfterDelete.sources.some((s) => s.scope.kind === "bot" && s.scope.botId === ops.id),
      ).toBe(false);
    }).pipe(Effect.provide(botLayer));
  },
);
