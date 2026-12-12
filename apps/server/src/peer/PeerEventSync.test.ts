import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  RunId,
  StreamEventId,
  ThreadId,
  type EventGroup,
  type EventPeerPullInput,
  type EventPeerPullResult,
  type StreamEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "../bots/BotDatabase.ts";
import {
  registerThreadWatchOnEventBus,
  threadWatchSourceId,
} from "../orchestration-v2/threadWatch.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as PeerEventSync from "./PeerEventSync.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { makeEventBusTestLayer, userEventBus } from "../bots/EventBusTestkit.ts";

const makePeerSyncLayer = (options: {
  readonly peers: Array<{ readonly environmentId: EnvironmentId; readonly label: string }>;
  readonly onPull: (
    environmentId: EnvironmentId,
    input: EventPeerPullInput,
  ) => Effect.Effect<EventPeerPullResult, string>;
  readonly onReadThread?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<unknown, string>;
  readonly onWaitThread?: (
    environmentId: EnvironmentId,
    args: { readonly threadId: ThreadId; readonly runId?: string },
  ) => Effect.Effect<unknown, string>;
}) => {
  const peerLinksLayer = Layer.mock(PeerLinks.PeerLinks)({
    enabled: Effect.succeed(true),
    names: Effect.sync(() => [...options.peers]),
    get: (environmentId) =>
      Effect.sync(() => {
        const found = options.peers.find((peer) => peer.environmentId === environmentId);
        return found
          ? Option.some({
              environmentId: found.environmentId,
              label: found.label,
            } as never)
          : Option.none();
      }),
    events: Stream.empty,
  });
  const peerMcpLayer = Layer.mock(PeerMcpClient.PeerMcpClient)({
    call: (req) => {
      if (req.tool === "event_pull") {
        return options.onPull(req.environmentId, req.arguments as EventPeerPullInput) as never;
      }
      if (req.tool === "t3_thread_read" && options.onReadThread !== undefined) {
        const args = req.arguments as { readonly threadId: ThreadId };
        return options.onReadThread(req.environmentId, args.threadId) as never;
      }
      if (req.tool === "t3_thread_wait" && options.onWaitThread !== undefined) {
        const args = req.arguments as { readonly threadId: ThreadId; readonly runId?: string };
        return options.onWaitThread(req.environmentId, args) as never;
      }
      return Effect.die(`Unexpected peer tool call: ${req.tool}`) as never;
    },
  });
  const schedulerLayer = Layer.mock(Scheduler.Scheduler)({
    register: () => Effect.void,
  });
  const busLayer = makeEventBusTestLayer();
  return PeerEventSync.layer.pipe(
    Layer.provideMerge(busLayer),
    Layer.provide(peerLinksLayer),
    Layer.provide(peerMcpLayer),
    Layer.provide(schedulerLayer),
  );
};

const page = (
  input: Pick<EventPeerPullResult, "logId" | "latestSeq" | "events"> & Partial<EventPeerPullResult>,
) =>
  Effect.succeed<EventPeerPullResult>({
    oldestAvailableSeq: 1,
    logReset: false,
    retentionGap: false,
    hasMore: false,
    ...input,
  });

const recordDeliveries = Effect.gen(function* () {
  const bus = yield* userEventBus;
  const deliveries: Array<{ listenerId: string; group: EventGroup; eventIds: string[] }> = [];
  yield* bus.registerActionExecutor(({ listener, group }) =>
    Effect.sync(() => {
      deliveries.push({ listenerId: listener.id, group, eventIds: group.events.map((e) => e.id) });
      return "handled" as const;
    }),
  );
  return deliveries;
});

const remoteEvent = (
  seq: number,
  id: string,
  eventType: string,
  {
    createdAt = DateTime.formatIso(
      DateTime.addDuration(DateTime.makeUnsafe("2026-01-01T00:00:00Z"), Duration.minutes(seq)),
    ),
    ...overrides
  }: Partial<
    Pick<
      StreamEvent,
      | "scope"
      | "createdAt"
      | "createdByEnvironmentId"
      | "createdBySystem"
      | "createdByThreadId"
      | "payload"
    >
  > = {},
) =>
  ({
    id: StreamEventId.make(id),
    seq,
    eventType,
    sourceId: null,
    scope: { kind: "global" },
    urgency: 3,
    createdByEnvironmentId: null,
    title: eventType,
    payload: {},
    deliverAt: createdAt,
    status: "delivered",
    createdAt,
    deliveredAt: createdAt,
    ...overrides,
  }) satisfies StreamEvent;

const singleEventPage = (
  input: EventPeerPullInput,
  logId: string,
  event: ReturnType<typeof remoteEvent>,
) => page({ logId, latestSeq: event.seq, events: event.seq > input.afterSeq ? [event] : [] });

it.effect(
  "auto-syncs peer_link sources, catches up missed events into one EventGroup on peer.reached, and pauses subscriptions on peer.unlinked",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-b");
      const peers = [{ environmentId: peerEnv, label: "Mac Studio" }];
      const remoteEvents: Array<StreamEvent> = [
        remoteEvent(1, "evt:r1", "build.finished", {
          createdAt: "2026-01-01T10:00:00.000Z",
          createdByEnvironmentId: peerEnv,
          payload: { build: 1 },
        }),
        remoteEvent(2, "evt:r2", "build.finished", {
          createdAt: "2026-01-01T11:30:00.000Z",
          createdByEnvironmentId: peerEnv,
          payload: { build: 2 },
        }),
      ];

      const syncLayer = makePeerSyncLayer({
        peers,
        onPull: (_env, input) =>
          page({
            logId: "log-peer-b-v1",
            latestSeq: 2,
            events: remoteEvents.filter((event) => (event.seq ?? 0) > input.afterSeq),
          }),
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const threadA = ThreadId.make("thread:sub-a");

        // Startup sync created the global peer_link source.
        const peerLinkSource = yield* bus.getSource(PeerEventSync.peerLinkSourceId(peerEnv));
        expect(peerLinkSource).not.toBeNull();
        expect(peerLinkSource?.config).toEqual({ kind: "peer_link", environmentId: peerEnv });
        expect(peerLinkSource?.enabled).toBe(true);

        const deliveredGroups = yield* recordDeliveries;

        const sub = yield* bus.listenForWake(threadA, "Watch Peer B builds", "build.*", {
          sourceEnvironmentId: peerEnv,
          once: false,
        });

        // Pull on peer.reached delivers both missed events in ONE consolidated EventGroup using producer timestamps.
        yield* sync.pullPeerSubscriptions(peerEnv, "resumed");

        expect(deliveredGroups).toHaveLength(1);
        expect(deliveredGroups[0]?.group.reason).toBe("resumed");
        expect(deliveredGroups[0]?.group.totalCount).toBe(2);
        expect(deliveredGroups[0]?.group.windowStart).toBe("2026-01-01T10:00:00.000Z");
        expect(deliveredGroups[0]?.group.windowEnd).toBe("2026-01-01T11:30:00.000Z");
        expect(deliveredGroups[0]?.group.gap).toBeUndefined();

        const cursor = yield* bus.getPeerCursor(
          peerEnv,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: sub.listener.id }),
        );
        expect(cursor?.remoteLogId).toBe("log-peer-b-v1");
        expect(cursor?.lastSeenSeq).toBe(2);

        // Pulling again with no new events is a no-op.
        yield* sync.pullPeerSubscriptions(peerEnv, "immediate");
        expect(deliveredGroups).toHaveLength(1);

        // Pausing subscriptions on peer unlink disables the remote listener cleanly.
        const pausedCount = yield* bus.pausePeerSubscriptions(peerEnv);
        expect(pausedCount).toBe(1);
        const remoteAfterUnlink = yield* bus.listRemoteSubscribedListeners(peerEnv);
        expect(remoteAfterUnlink).toHaveLength(0);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "surfaces log_reset and retention_gap explicitly via EventGroup.gap and records lastGapReason on the cursor",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-gap");
      let mode: "initial" | "retention_gap" | "log_reset" = "initial";

      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Linux Box" }],
        onPull: (_env, input) => {
          if (mode === "initial") {
            return page({
              logId: "log-v1",
              latestSeq: 5,
              events: [remoteEvent(5, "evt:g5", "ci.done")],
            });
          }
          if (mode === "retention_gap") {
            return page({
              logId: "log-v1",
              oldestAvailableSeq: 20,
              latestSeq: 21,
              retentionGap: input.afterSeq + 1 < 20,
              events: [
                remoteEvent(21, "evt:g21", "ci.done", { createdAt: "2026-01-01T02:00:00.000Z" }),
              ],
            });
          }
          return page({
            logId: "log-v2-rebuilt",
            latestSeq: 1,
            logReset: input.expectedLogId !== "log-v2-rebuilt",
            events: [
              remoteEvent(1, "evt:new1", "ci.done", { createdAt: "2026-01-02T00:00:00.000Z" }),
            ],
          });
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const threadA = ThreadId.make("thread:gap-watch");

        const delivered = yield* recordDeliveries;

        const sub = yield* bus.listenForWake(threadA, "Watch CI", "ci.*", {
          sourceEnvironmentId: peerEnv,
          once: false,
        });
        const cursorKey = PeerEventSync.peerSubscriptionCursorKey({ listenerId: sub.listener.id });

        yield* sync.pullPeerSubscriptions(peerEnv, "immediate");
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.group.gap).toBeUndefined();

        mode = "retention_gap";
        yield* sync.pullPeerSubscriptions(peerEnv, "resumed");
        expect(delivered).toHaveLength(2);
        expect(delivered[1]?.group.gap?.kind).toBe("retention_gap");
        expect(delivered[1]?.group.gap?.missedBeforeSeq).toBe(20);
        const afterRetention = yield* bus.getPeerCursor(peerEnv, cursorKey);
        expect(afterRetention?.lastSeenSeq).toBe(21);
        expect(afterRetention?.lastGapReason).toBe("retention_gap");

        mode = "log_reset";
        yield* sync.pullPeerSubscriptions(peerEnv, "resumed");
        expect(delivered).toHaveLength(3);
        expect(delivered[2]?.group.gap?.kind).toBe("log_reset");
        expect(delivered[2]?.group.gap?.previousLogId).toBe("log-v1");
        expect(delivered[2]?.group.gap?.currentLogId).toBe("log-v2-rebuilt");
        const afterReset = yield* bus.getPeerCursor(peerEnv, cursorKey);
        expect(afterReset?.remoteLogId).toBe("log-v2-rebuilt");
        expect(afterReset?.lastSeenSeq).toBe(1);
        expect(afterReset?.lastGapReason).toBe("log_reset");
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "buffers blocked remote thread_wake locally and advances cursor so blocked threads do not re-pull or duplicate on unblock",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-block");
      const remoteEvt = remoteEvent(1, "evt:b1", "deploy.ready", {
        createdAt: "2026-01-01T12:00:00.000Z",
      });

      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Build Server" }],
        onPull: (_env, input) =>
          page({
            logId: "log-block-v1",
            latestSeq: 1,
            events: input.afterSeq < 1 ? [remoteEvt] : [],
          }),
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const threadUnblocked = ThreadId.make("thread:unblocked");
        const threadBlocked = ThreadId.make("thread:blocked");

        const deliveredByThread = new Map<string, number>();
        yield* bus.registerActionExecutor(({ listener }) =>
          Effect.sync(() => {
            if (listener.owner.kind === "thread") {
              deliveredByThread.set(
                listener.owner.threadId,
                (deliveredByThread.get(listener.owner.threadId) ?? 0) + 1,
              );
            }
            return "handled" as const;
          }),
        );

        const subA = yield* bus.listenForWake(threadUnblocked, "Sub A", "deploy.*", {
          sourceEnvironmentId: peerEnv,
          once: false,
        });
        const subB = yield* bus.listenForWake(threadBlocked, "Sub B", "deploy.*", {
          sourceEnvironmentId: peerEnv,
          once: false,
        });
        // Add an active blocking listener (e.g. quota_refill) on threadBlocked.
        const blocker = yield* bus.listenForWake(threadBlocked, "Quota blocker", "quota.refilled", {
          once: true,
          awaitMode: "snoozed",
          blocking: true,
        });

        yield* sync.pullPeerSubscriptions(peerEnv, "immediate");
        expect(deliveredByThread.get(threadUnblocked)).toBe(1);
        expect(deliveredByThread.get(threadBlocked)).toBeUndefined();

        const cursorA = yield* bus.getPeerCursor(
          peerEnv,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: subA.listener.id }),
        );
        const cursorB = yield* bus.getPeerCursor(
          peerEnv,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: subB.listener.id }),
        );
        expect(cursorA?.lastSeenSeq).toBe(1);
        // Blocked remote thread_wake is durably buffered locally and advances cursor so it
        // does not re-pull every 5 seconds while snoozed.
        expect(cursorB?.lastSeenSeq).toBe(1);

        // Deleting the blocker immediately flushes the locally buffered remote event without
        // needing another peer pull, and a subsequent pull does NOT duplicate it.
        yield* bus.onThreadUnsnoozed(threadBlocked);
        yield* bus.deleteListener({ listenerId: blocker.listener.id });
        expect(deliveredByThread.get(threadUnblocked)).toBe(1);
        expect(deliveredByThread.get(threadBlocked)).toBe(1);
        yield* sync.pullPeerSubscriptions(peerEnv, "resumed");
        expect(deliveredByThread.get(threadUnblocked)).toBe(1);
        expect(deliveredByThread.get(threadBlocked)).toBe(1);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "pullEventsForPeer blocks transitive relaying, excludes pending future events until delivered, and redacts webhook/secret payloads",
  () =>
    Effect.gen(function* () {
      const localEnv = EnvironmentId.make("env:local-a");
      const otherPeerEnv = EnvironmentId.make("env:other-c");
      const bus = yield* userEventBus;
      yield* bus.registerActionExecutor(() => Effect.succeed("handled" as const));

      // 1. Local immediate event with sensitive keys -> included, sensitive keys redacted.
      yield* bus.emit(
        {
          eventType: "custom.note",
          scope: { kind: "global" },
          title: "Local event",
          payload: { ok: true, apiToken: "secret-123", nested: { authorization: "Bearer xyz" } },
        },
        { authority: { kind: "system" }, createdByEnvironmentId: localEnv },
      );

      // 2. Relayed/foreign event originating from another environment -> excluded (no transitive relaying!).
      yield* bus.emit(
        {
          eventType: "custom.foreign",
          scope: { kind: "global" },
          title: "Foreign event",
          payload: { from: "peer-c" },
        },
        { authority: { kind: "system" }, createdByEnvironmentId: otherPeerEnv },
      );

      // 3. Future scheduled event -> excluded while status='pending', included with fresh frontier seq once delivered!
      const futureAt = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.minutes(10)),
      );
      const scheduled = yield* bus.emit(
        {
          eventType: "custom.delayed",
          scope: { kind: "global" },
          title: "Delayed event",
          deliverAt: futureAt,
          payload: { delayed: true },
        },
        { authority: { kind: "system" }, createdByEnvironmentId: localEnv },
      );
      expect(scheduled.event.status).toBe("pending");

      // Emit a second immediate event AFTER scheduling the delayed one so seq advances past scheduled's insert seq.
      yield* bus.emit(
        {
          eventType: "custom.after",
          scope: { kind: "global" },
          title: "After scheduled",
          payload: {},
        },
        { authority: { kind: "system" }, createdByEnvironmentId: localEnv },
      );

      const firstPull = yield* bus.pullEventsForPeer(
        { scope: { kind: "global" }, afterSeq: 0, limit: 50 },
        localEnv,
      );
      expect(firstPull.events.map((e) => e.eventType)).toEqual(["custom.note", "custom.after"]);
      expect(firstPull.events[0]?.payload).toEqual({
        ok: true,
        apiToken: "[redacted]",
        nested: { authorization: "[redacted]" },
      });

      // Advance TestClock past deliverAt and run due work so the delayed event transitions pending -> delivered with frontier seq!
      yield* TestClock.adjust(Duration.minutes(11));
      yield* bus.runDueWork();

      const secondPull = yield* bus.pullEventsForPeer(
        {
          scope: { kind: "global" },
          afterSeq: firstPull.latestSeq,
          expectedLogId: firstPull.logId,
          limit: 50,
        },
        localEnv,
      );
      expect(secondPull.events.map((e) => e.eventType)).toEqual(["custom.delayed"]);
      expect((secondPull.events[0]?.seq ?? 0) > firstPull.latestSeq).toBe(true);

      // Verify webhook rows also redact payload body for peers.
      const whEmitted = yield* bus.emit(
        {
          eventType: "webhook.peer_test",
          scope: { kind: "global" },
          title: "Webhook secret title",
          payload: { rawSecret: "nope" },
        },
        { authority: { kind: "system" }, createdByEnvironmentId: localEnv },
      );
      const webhookPull = yield* bus.pullEventsForPeer(
        { scope: { kind: "global" }, afterSeq: secondPull.latestSeq, limit: 50 },
        localEnv,
      );
      expect(webhookPull.events.map((e) => e.id)).toEqual([whEmitted.event.id]);
      expect(webhookPull.events[0]?.payload).toEqual({
        redacted: true,
        reason: "webhook_payload_redacted_for_peer",
      });
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "remote thread_watch subscribes via cursor-pull, delivers thread.completed, and disables its paired source",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:remote-worker");
      const watcherThreadId = ThreadId.make("thread:watcher-local");
      const remoteThreadId = ThreadId.make("thread:target-remote");
      const remoteRunId = RunId.make("run:remote-1");

      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Remote Worker" }],
        onPull: (_env, input) => {
          expect(input.scope).toEqual({ kind: "thread", threadId: remoteThreadId });
          return singleEventPage(
            input,
            "log-remote-1",
            remoteEvent(1, "evt:remote-done", "thread.completed", {
              scope: { kind: "thread", threadId: remoteThreadId },
              createdAt: "2026-01-01T15:00:00.000Z",
              createdByEnvironmentId: peerEnv,
              createdBySystem: true,
              payload: {
                threadId: remoteThreadId,
                runId: remoteRunId,
                status: "completed",
              },
            }),
          );
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;

        const wakes = yield* recordDeliveries;

        yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId,
          targetThreadId: remoteThreadId,
          targetEnvironmentId: peerEnv,
          targetRunId: remoteRunId,
          targetTitle: "Remote build",
          runtimeMode: "full-access",
        });

        const srcId = threadWatchSourceId(watcherThreadId, remoteThreadId, peerEnv);
        expect((yield* bus.getSource(srcId))?.enabled).toBe(true);

        yield* sync.pullPeerSubscriptions(peerEnv, "resumed");
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.group.events[0]?.eventType).toBe("thread.completed");

        // Once delivered, the once:true listener disarms AND the paired thread_watch source disables cleanly.
        expect((yield* bus.getSource(srcId))?.enabled).toBe(false);
        expect(yield* bus.listRemoteSubscribedListeners(peerEnv)).toHaveLength(0);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "peer cursor safety: retry does not advance cursor, log_reset pagination does not skip unread pages, and remote thread_watch ignores prior runs and spoofed agent events",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-safety");
      const watcherThreadId = ThreadId.make("thread:watcher-safety");
      const remoteThreadId = ThreadId.make("thread:remote-safety");
      const priorRunId = RunId.make("run:remote-old");
      const targetRunId = RunId.make("run:remote-current");

      let pullCalls = 0;
      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Safety Peer" }],
        onPull: (_env, input) => {
          pullCalls += 1;
          if (input.scope?.kind === "thread") {
            return page({
              logId: "log-watch-1",
              latestSeq: pullCalls >= 2 ? 3 : 2,
              events: [
                // 1. Historical completion from a PRIOR run -> must be ignored!
                remoteEvent(1, "evt:old-run", "thread.completed", {
                  scope: { kind: "thread", threadId: remoteThreadId },
                  createdAt: "2026-01-01T14:00:00.000Z",
                  createdByEnvironmentId: peerEnv,
                  payload: { threadId: remoteThreadId, runId: priorRunId, status: "completed" },
                }),
                // 2. Agent-spoofed completion carrying targetRunId -> must be ignored because createdByThreadId is set!
                {
                  ...remoteEvent(2, "evt:spoofed-run", "thread.completed", {
                    scope: { kind: "thread", threadId: remoteThreadId },
                    createdAt: "2026-01-01T14:05:00.000Z",
                    createdByEnvironmentId: peerEnv,
                    payload: { threadId: remoteThreadId, runId: targetRunId, status: "completed" },
                  }),
                  createdByThreadId: remoteThreadId,
                },
                // 3. Trusted server-emitted completion for targetRunId (only on 2nd pull).
                ...(pullCalls >= 2
                  ? [
                      remoteEvent(3, "evt:real-run", "thread.completed", {
                        scope: { kind: "thread", threadId: remoteThreadId },
                        createdAt: "2026-01-01T14:10:00.000Z",
                        createdByEnvironmentId: peerEnv,
                        createdBySystem: true,
                        payload: {
                          threadId: remoteThreadId,
                          runId: targetRunId,
                          status: "completed",
                        },
                      }),
                    ]
                  : []),
              ].filter((e) => (e.seq ?? 0) > input.afterSeq),
            });
          }

          // Global scope: simulate log_reset with hasMore=true and latestSeq=999 while page only returns seq 10.
          if (input.expectedLogId === "old-log") {
            return page({
              logId: "reset-log",
              latestSeq: 999,
              logReset: true,
              events: [
                remoteEvent(10, "evt:reset-page-1", "deploy.done", {
                  createdAt: "2026-01-01T15:00:00.000Z",
                  createdByEnvironmentId: peerEnv,
                }),
              ],
              hasMore: true,
            });
          }
          // Subsequent pages fail mid-pull so cursor MUST stay at seq 10, NOT 999!
          return Effect.fail("transient peer disconnect");
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;

        let failDeliveryOnce = true;
        const delivered: Array<{
          readonly eventIds: ReadonlyArray<string>;
          readonly prompt?: string;
        }> = [];
        yield* bus.registerActionExecutor(({ group, listener }) =>
          Effect.sync(() => {
            if (listener.eventTypePattern === "deploy.*" && failDeliveryOnce) {
              failDeliveryOnce = false;
              return "retry" as const;
            }
            delivered.push({
              eventIds: group.events.map((e) => e.id),
              ...(listener.action.kind === "thread_wake" && listener.action.promptTemplate
                ? { prompt: listener.action.promptTemplate }
                : {}),
            });
            return "handled" as const;
          }),
        );

        // A. Remote thread_watch ignores prior run & spoofed event on pull #1, then wakes on real run on pull #2!
        yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId,
          targetThreadId: remoteThreadId,
          targetEnvironmentId: peerEnv,
          targetRunId,
          targetTitle: "Safe remote task",
          runtimeMode: "full-access",
        });
        yield* sync.pullPeerSubscriptions(peerEnv);
        expect(delivered).toHaveLength(0);

        yield* sync.pullPeerSubscriptions(peerEnv);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.eventIds).toEqual(["evt:real-run"]);
        expect(delivered[0]?.prompt).not.toContain("{{event_type}}");

        // B. log_reset with retry & mid-pagination failure does NOT advance cursor on retry,
        //    and on success advances strictly to last pulled seq (10), NEVER skipping to latestSeq (999)!
        const globalLis = (yield* bus.listenForSpawn(
          "Global deploy watcher",
          "deploy.*",
          "Deploy",
          { sourceEnvironmentId: peerEnv },
        )).listener;
        const cursorKey = PeerEventSync.peerSubscriptionCursorKey({ listenerId: globalLis.id });
        yield* bus.upsertPeerCursor({
          sourceEnvironmentId: peerEnv,
          sourceId: cursorKey,
          remoteLogId: "old-log",
          lastSeenSeq: 50,
        });

        // First pull returns "retry" -> cursor MUST remain at old-log / 50!
        yield* sync.pullPeerSubscriptions(peerEnv);
        const afterRetry = yield* bus.getPeerCursor(peerEnv, cursorKey);
        expect(afterRetry?.remoteLogId).toBe("old-log");
        expect(afterRetry?.lastSeenSeq).toBe(50);

        // Second pull succeeds on page 1 (seq 10) then page 2 fails -> cursor MUST advance to seq 10, NOT 999!
        yield* sync.pullPeerSubscriptions(peerEnv);
        const afterPartialReset = yield* bus.getPeerCursor(peerEnv, cursorKey);
        expect(afterPartialReset?.remoteLogId).toBe("reset-log");
        expect(afterPartialReset?.lastSeenSeq).toBe(10);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "remote listeners honor pauseBehavior drop vs buffer, discardBuffered, debounceMs, and clock-skew-free thread.deleted",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-controls");
      const watcherThreadId = ThreadId.make("thread:watcher-skew");
      const remoteThreadId = ThreadId.make("thread:remote-deleted-skew");

      const remoteEvents: Array<StreamEvent> = [
        remoteEvent(1, "evt:ctrl-1", "ctrl.ping", {
          createdAt: "2026-01-01T16:00:00.000Z",
          createdByEnvironmentId: peerEnv,
        }),
      ];
      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Controls Peer" }],
        onPull: (_env, input) => {
          if (input.scope?.kind === "thread") {
            return page({
              logId: "log-skew-1",
              latestSeq: 1,
              events: [
                // Deliberately older timestamp than local clock (simulating negative remote clock skew!).
                remoteEvent(1, "evt:deleted-skew", "thread.deleted", {
                  scope: { kind: "thread", threadId: remoteThreadId },
                  createdAt: "1999-01-01T00:00:00.000Z",
                  createdByEnvironmentId: peerEnv,
                  createdBySystem: true,
                  payload: { threadId: remoteThreadId },
                }),
              ].filter((e) => (e.seq ?? 0) > input.afterSeq),
            });
          }
          const matching = remoteEvents.filter((e) => (e.seq ?? 0) > input.afterSeq);
          return page({
            logId: "log-ctrl-1",
            latestSeq: remoteEvents.length,
            events: matching,
          });
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const delivered = yield* recordDeliveries;

        // 1. Paused remote listener with pauseBehavior="drop" drops seq 1 and advances cursor.
        const dropLis = (yield* bus.listenForSpawn("Remote drop", "ctrl.*", "Drop", {
          sourceEnvironmentId: peerEnv,
          enabled: false,
          pauseBehavior: "drop",
        })).listener;

        // 2. Paused remote listener with pauseBehavior="buffer" buffers seq 1 and shows bufferedCount=1.
        const bufLis = (yield* bus.listenForSpawn("Remote buffer", "ctrl.*", "Buffer", {
          sourceEnvironmentId: peerEnv,
          enabled: false,
          pauseBehavior: "buffer",
        })).listener;

        // 3. Enabled remote listener with debounceMs buffers seq 1 until debounce window elapses.
        const debLis = (yield* bus.listenForSpawn("Remote debounce", "ctrl.*", "Debounce", {
          sourceEnvironmentId: peerEnv,
          enabled: true,
          debounceMs: 5_000,
        })).listener;

        // 4. Remote thread_watch receives thread.deleted even under negative remote clock skew!
        yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId,
          targetThreadId: remoteThreadId,
          targetEnvironmentId: peerEnv,
          targetRunId: RunId.make("run:skew-target"),
          targetTitle: "Skew target",
          runtimeMode: "full-access",
        });

        yield* sync.pullPeerSubscriptions(peerEnv);

        // thread.deleted woke despite remote clock being years behind!
        expect(delivered.some((d) => d.eventIds.includes("evt:deleted-skew"))).toBe(true);
        // drop/buffer/debounce none delivered immediately!
        expect(delivered.filter((d) => d.eventIds.includes("evt:ctrl-1"))).toHaveLength(0);

        const snap = yield* bus.snapshot();
        expect(snap.listeners.find((l) => l.id === dropLis.id)?.bufferedCount ?? 0).toBe(0);
        expect(snap.listeners.find((l) => l.id === bufLis.id)?.bufferedCount).toBe(1);
        expect(snap.listeners.find((l) => l.id === debLis.id)?.bufferedCount).toBe(1);

        // Resume dropLis -> still 0 deliveries (cursor already moved past seq 1!).
        yield* bus.setListenerEnabled({ listenerId: dropLis.id, enabled: true });
        yield* sync.pullPeerSubscriptions(peerEnv);
        expect(delivered.some((d) => d.listenerId === dropLis.id)).toBe(false);

        // Resume bufLis WITH discardBuffered: true -> discards seq 1 and never delivers it!
        yield* bus.setListenerEnabled({
          listenerId: bufLis.id,
          enabled: true,
          discardBuffered: true,
        });
        expect(delivered.some((d) => d.listenerId === bufLis.id)).toBe(false);
        expect(
          (yield* bus.snapshot()).listeners.find((l) => l.id === bufLis.id)?.bufferedCount ?? 0,
        ).toBe(0);

        // Advance past debounceMs -> debLis flushes remote event cleanly!
        yield* TestClock.adjust(Duration.seconds(6));
        yield* bus.runDueWork();
        expect(
          delivered.some((d) => d.listenerId === debLis.id && d.eventIds.includes("evt:ctrl-1")),
        ).toBe(true);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "sweep covers sole paused peer, gap-only pull never consumes one-shot watch, and in-flight binding edit aborts stale delivery",
  () =>
    Effect.gen(function* () {
      const pausedDropPeer = EnvironmentId.make("env:r3-sole-drop");
      const pausedBufPeer = EnvironmentId.make("env:r3-sole-buf");
      const gapPeer = EnvironmentId.make("env:r3-gap-watch");
      const editPeer = EnvironmentId.make("env:r3-edit-race");
      const remoteThreadId = ThreadId.make("thread:r3-remote-target");
      const watcherThreadId = ThreadId.make("thread:r3-watcher");
      const targetRunId = RunId.make("run:r3-still-running");

      let gapPhase: "gap_only" | "completed" = "gap_only";
      let editMutateHook: (() => Effect.Effect<void>) | null = null;

      const syncLayer = makePeerSyncLayer({
        peers: [
          { environmentId: pausedDropPeer, label: "Drop Only" },
          { environmentId: pausedBufPeer, label: "Buffer Only" },
          { environmentId: gapPeer, label: "Gap Watch" },
          { environmentId: editPeer, label: "Edit Race" },
        ],
        onPull: (env, input) => {
          if (env === pausedDropPeer) {
            return singleEventPage(
              input,
              "log-drop-1",
              remoteEvent(1, "evt:sole-drop-1", "sole.drop"),
            );
          }
          if (env === pausedBufPeer) {
            return singleEventPage(
              input,
              "log-buf-1",
              remoteEvent(1, "evt:sole-buf-1", "sole.buf", {
                createdAt: "2026-01-01T00:02:00.000Z",
              }),
            );
          }
          if (env === gapPeer) {
            if (gapPhase === "gap_only") {
              return page({
                logId: "log-gap-v2",
                latestSeq: 2,
                logReset: true,
                events: [
                  remoteEvent(2, "evt:unrelated", "thread.completed", {
                    scope: { kind: "thread", threadId: remoteThreadId },
                    createdAt: "2026-01-01T00:03:00.000Z",
                    payload: { threadId: remoteThreadId, runId: "run:other" },
                  }),
                ],
              });
            }
            return singleEventPage(
              input,
              "log-gap-v2",
              remoteEvent(3, "evt:real-finish", "thread.completed", {
                scope: { kind: "thread", threadId: remoteThreadId },
                createdAt: "2026-01-01T00:04:00.000Z",
                createdBySystem: true,
                payload: { threadId: remoteThreadId, runId: targetRunId },
              }),
            );
          }
          return Effect.gen(function* () {
            if (editMutateHook !== null) {
              const fn = editMutateHook;
              editMutateHook = null;
              yield* fn();
            }
            return yield* singleEventPage(
              input,
              "log-edit-1",
              remoteEvent(1, "evt:old-binding", "old.topic", {
                createdAt: "2026-01-01T00:05:00.000Z",
              }),
            );
          });
        },
        onReadThread: (_env, threadId) =>
          Effect.succeed({
            thread: {
              threadId,
              status: "running",
              archived: false,
              pendingRequestCount: 0,
            },
            recentRuns: [],
            items: [],
            nextPosition: null,
            hasMore: false,
          }),
        onWaitThread: (_env, args) =>
          Effect.succeed({
            threadId: args.threadId,
            runId: args.runId ?? null,
            status: "running",
            timedOut: true,
          }),
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const delivered = yield* recordDeliveries;

        // 1. Sole paused listeners on two distinct peers (no enabled sibling on either peer!).
        const soleDrop = (yield* bus.listenForSpawn("Sole paused drop", "sole.*", "Drop", {
          sourceEnvironmentId: pausedDropPeer,
          enabled: false,
          pauseBehavior: "drop",
        })).listener;
        const soleBuf = (yield* bus.listenForSpawn("Sole paused buffer", "sole.*", "Buf", {
          sourceEnvironmentId: pausedBufPeer,
          enabled: false,
          pauseBehavior: "buffer",
        })).listener;

        // 2. Remote one-shot thread_watch facing a log_reset with no matching outcome yet.
        const watchReg = yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId,
          targetThreadId: remoteThreadId,
          targetEnvironmentId: gapPeer,
          targetRunId,
          targetTitle: "Remote Build",
          runtimeMode: "full-access",
        });

        // 3. Listener whose pattern changes mid-pull from "old.*" to "new.*".
        const editLis = (yield* bus.listenForSpawn("Edited mid-pull", "old.*", "Old action", {
          sourceEnvironmentId: editPeer,
          enabled: true,
        })).listener;
        editMutateHook = () =>
          bus
            .listenForSpawn("Edited mid-pull", "new.*", "New action", {
              id: editLis.id,
              sourceEnvironmentId: editPeer,
              enabled: true,
            })
            .pipe(Effect.asVoid, Effect.ignore);

        // Run the scheduled sweep path!
        yield* sync.sweep;

        // Mid-pull binding edit aborted old-binding delivery AND left cursor unadvanced on that sweep!
        expect(delivered.some((d) => d.listenerId === editLis.id)).toBe(false);
        const editCursorAfterRace = yield* bus.getPeerCursor(
          editPeer,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: editLis.id }),
        );
        expect(editCursorAfterRace).toBeNull();

        // Sole paused drop advanced cursor past seq 1; resuming never replays it.
        const dropCursor = yield* bus.getPeerCursor(
          pausedDropPeer,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: soleDrop.id }),
        );
        expect(dropCursor?.lastSeenSeq).toBe(1);
        yield* bus.setListenerEnabled({ listenerId: soleDrop.id, enabled: true });
        yield* sync.sweep;
        expect(delivered.some((d) => d.listenerId === soleDrop.id)).toBe(false);

        // Sole paused buffer shows bufferedCount === 1 right after sweep!
        const bufSnap = (yield* bus.snapshot()).listeners.find((l) => l.id === soleBuf.id);
        expect(bufSnap?.bufferedCount).toBe(1);

        // Gap-only pull did NOT consume the one-shot watch; cursor recorded the gap and watch stays armed.
        expect(delivered.some((d) => d.listenerId === watchReg.listenerId)).toBe(false);
        const watchAfterGap = (yield* bus.snapshot({ threadId: watcherThreadId })).listeners.find(
          (l) => l.id === watchReg.listenerId,
        );
        expect(watchAfterGap?.enabled).toBe(true);
        const gapCursor = yield* bus.getPeerCursor(
          gapPeer,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: watchReg.listenerId }),
        );
        expect(gapCursor?.lastGapReason).toBe("log_reset");
        expect(gapCursor?.lastSeenSeq).toBe(2);

        // Real completion arrives on seq 3 -> watch wakes and consumes cleanly!
        gapPhase = "completed";
        yield* sync.sweep;
        expect(
          delivered.some(
            (d) => d.listenerId === watchReg.listenerId && d.eventIds.includes("evt:real-finish"),
          ),
        ).toBe(true);
        // Under the new "new.*" binding, old.topic was still never delivered!
        expect(delivered.some((d) => d.listenerId === editLis.id)).toBe(false);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "remote thread_watch rejects non-system thread.* events & accepts runId-less thread.interrupted, mid-pull log_reset never mixes two logIds, and repeating blocking remote listener advances cursor without replay",
  () =>
    Effect.gen(function* () {
      const watchPeer = EnvironmentId.make("env:r4-watch");
      const resetPeer = EnvironmentId.make("env:r4-reset");
      const blockPeer = EnvironmentId.make("env:r4-block");
      const watcherThreadId = ThreadId.make("thread:r4-watcher");
      const remoteThreadId = ThreadId.make("thread:r4-remote");
      const targetRunId = RunId.make("run:r4-target");
      const blockThreadId = ThreadId.make("thread:r4-blocker");

      let watchPhase: "spoof" | "stopped" = "spoof";
      let resetPullCount = 0;

      const syncLayer = makePeerSyncLayer({
        peers: [
          { environmentId: watchPeer, label: "Watch Peer" },
          { environmentId: resetPeer, label: "Reset Peer" },
          { environmentId: blockPeer, label: "Block Peer" },
        ],
        onPull: (env, input) => {
          if (env === watchPeer) {
            if (watchPhase === "spoof") {
              // User-authored non-reserved `thread.note` (omits createdBySystem!) with matching threadId/runId.
              return singleEventPage(
                input,
                "log-w",
                remoteEvent(1, "evt:r4-spoof-note", "thread.note", {
                  scope: { kind: "thread", threadId: remoteThreadId },
                  payload: { threadId: remoteThreadId, runId: targetRunId },
                }),
              );
            }
            // Genuine system `thread.interrupted` from `thread.stopped` without `runId`.
            return singleEventPage(
              input,
              "log-w",
              remoteEvent(2, "evt:r4-stopped", "thread.interrupted", {
                scope: { kind: "thread", threadId: remoteThreadId },
                createdBySystem: true,
                payload: { threadId: remoteThreadId },
              }),
            );
          }

          if (env === resetPeer) {
            resetPullCount += 1;
            // Page 1 returns log-A seq 500 with retentionGap + hasMore=true.
            if (resetPullCount === 1) {
              return page({
                logId: "log-A",
                oldestAvailableSeq: 500,
                latestSeq: 501,
                retentionGap: true,
                events: [
                  remoteEvent(500, "evt:logA-500", "sync.tick", {
                    createdAt: "2026-01-01T00:01:00.000Z",
                  }),
                ],
                hasMore: true,
              });
            }
            // Page 2 resets to log-B seq 100 (with unread tail up to 200) — must NOT mix with log-A!
            if (resetPullCount === 2) {
              return page({
                logId: "log-B",
                latestSeq: 200,
                logReset: true,
                events: [
                  remoteEvent(100, "evt:logB-100", "sync.tick", {
                    createdAt: "2026-01-01T00:02:00.000Z",
                  }),
                ],
                hasMore: true,
              });
            }
            // Next sweep starts cleanly from log-B afterSeq=0 -> pulls seq 100 & 200 without skipping!
            return page({
              logId: "log-B",
              latestSeq: 200,
              logReset: input.expectedLogId !== "log-B",
              events: [
                remoteEvent(100, "evt:logB-100", "sync.tick", {
                  createdAt: "2026-01-01T00:02:00.000Z",
                }),
                remoteEvent(200, "evt:logB-200", "sync.tick", {
                  createdAt: "2026-01-01T00:03:00.000Z",
                }),
              ].filter(
                (e) => (e.seq ?? 0) > (input.expectedLogId === "log-B" ? input.afterSeq : 0),
              ),
            });
          }

          // Block peer: single event on seq 1 for repeating blocking listener.
          return singleEventPage(input, "log-blk", remoteEvent(1, "evt:blk-1", "gate.open"));
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const delivered = yield* recordDeliveries;

        const watchReg = yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId,
          targetThreadId: remoteThreadId,
          targetEnvironmentId: watchPeer,
          targetRunId,
          targetTitle: "Watch R4",
          runtimeMode: "full-access",
        });

        const resetLis = (yield* bus.listenForSpawn("Reset listener", "sync.*", "Sync", {
          sourceEnvironmentId: resetPeer,
          enabled: true,
        })).listener;

        const repeatBlockLis = (yield* bus.listenForWake(
          blockThreadId,
          "Repeating blocker",
          "gate.*",
          { sourceEnvironmentId: blockPeer, once: false, blocking: true, enabled: true },
        )).listener;

        // Sweep 1:
        yield* sync.sweep;

        // 1. Spoofed non-system thread.note did NOT trigger or consume the remote thread_watch!
        expect(delivered.some((d) => d.listenerId === watchReg.listenerId)).toBe(false);
        // 2. Mid-pull reset stopped cleanly at log-A seq 500 without mixing log-B or skipping log-B!
        const resetCursor1 = yield* bus.getPeerCursor(
          resetPeer,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: resetLis.id }),
        );
        expect(resetCursor1?.remoteLogId).toBe("log-A");
        expect(resetCursor1?.lastSeenSeq).toBe(500);
        // 3. Repeating blocking listener delivered once AND advanced cursor despite revision bump!
        expect(delivered.filter((d) => d.listenerId === repeatBlockLis.id)).toHaveLength(1);
        const blkCursor = yield* bus.getPeerCursor(
          blockPeer,
          PeerEventSync.peerSubscriptionCursorKey({ listenerId: repeatBlockLis.id }),
        );
        expect(blkCursor?.lastSeenSeq).toBe(1);

        // Sweep 2:
        watchPhase = "stopped";
        yield* sync.sweep;

        // 1. Genuine system runId-less thread.interrupted woke the remote thread_watch!
        expect(
          delivered.some(
            (d) => d.listenerId === watchReg.listenerId && d.eventIds.includes("evt:r4-stopped"),
          ),
        ).toBe(true);
        // 2. Log-B events (seq 100 and 200) were BOTH pulled cleanly without skipping!
        const resetEventIds = delivered
          .filter((d) => d.listenerId === resetLis.id)
          .flatMap((d) => d.eventIds);
        expect(resetEventIds).toEqual(["evt:logA-500", "evt:logB-100", "evt:logB-200"]);
        // 3. Repeating blocking listener did NOT replay evt:blk-1 on Sweep 2!
        expect(delivered.filter((d) => d.listenerId === repeatBlockLis.id)).toHaveLength(1);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "remote pauseBehavior=drop and discardBuffered=true advance to remote sequence frontier regardless of clock skew, and gap reconciliation wakes stranded remote thread_watch",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-drop-cutoff");
      const gapWatchPeer = EnvironmentId.make("env:peer-gap-reconcile");
      yield* TestClock.adjust(Duration.seconds(10));
      const resumedDropNow = yield* DateTime.now;
      // Skew paused backlog event 1 hour into the FUTURE and post-resume event 5 minutes in the PAST
      // to prove remote drop advances strictly by (logId, seq) frontier, never comparing wall clocks.
      const skewedPausedTs = DateTime.formatIso(
        DateTime.addDuration(resumedDropNow, Duration.hours(1)),
      );
      const afterResumeTs = DateTime.formatIso(
        DateTime.subtractDuration(resumedDropNow, Duration.minutes(5)),
      );
      let dropPhase: "backlog" | "post_resume" = "backlog";
      let readThreadAttempts = 0;
      const watchedRemoteThread = ThreadId.make("thread:remote-gap-finished");
      const watchedRemoteRun = RunId.make("run:remote-gap-1");

      const syncLayer = makePeerSyncLayer({
        peers: [
          { environmentId: peerEnv, label: "Drop Peer" },
          { environmentId: gapWatchPeer, label: "Gap Watch Peer" },
        ],
        onPull: (env, input) => {
          if (env === gapWatchPeer) {
            return page({
              logId: "log-gap-reconcile",
              oldestAvailableSeq: 50,
              latestSeq: 50,
              retentionGap: input.afterSeq < 50,
              events: [],
            });
          }
          return singleEventPage(
            input,
            "log-drop",
            dropPhase === "backlog"
              ? remoteEvent(1, "evt:during-pause", "drop.old", { createdAt: skewedPausedTs })
              : remoteEvent(2, "evt:after-resume", "drop.new", { createdAt: afterResumeTs }),
          );
        },
        onReadThread: (_env, threadId) => {
          readThreadAttempts += 1;
          if (readThreadAttempts === 1) {
            return Effect.fail("transient peer connection timeout");
          }
          return Effect.succeed({
            thread: {
              threadId,
              status: "completed",
              archived: false,
              pendingRequestCount: 0,
            },
            recentRuns: [{ runId: watchedRemoteRun, status: "completed" }],
            items: [],
            nextPosition: null,
            hasMore: false,
          });
        },
      });

      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const dropDelivered: Array<string> = [];
        const watchWakes: Array<string> = [];
        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.sync(() => {
            if (listener.systemKind === "thread_watch") {
              for (const e of group.events) watchWakes.push(e.eventType);
            } else {
              for (const e of group.events) dropDelivered.push(e.id);
            }
            return "handled" as const;
          }),
        );
        const createdDrop = (yield* bus.listenForSpawn("Drop remote backlog", "drop.*", "Drop", {
          sourceEnvironmentId: peerEnv,
          pauseBehavior: "drop",
          enabled: false,
        })).listener;
        const watcherThread = ThreadId.make("thread:local-watcher-gap");
        const watchReg = yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId: watcherThread,
          targetThreadId: watchedRemoteThread,
          targetEnvironmentId: gapWatchPeer,
          targetRunId: watchedRemoteRun,
          initialCursor: { remoteLogId: "log-gap-reconcile", lastSeenSeq: 5 },
        });
        yield* bus.setListenerEnabled({
          listenerId: createdDrop.id,
          enabled: true,
          discardBuffered: true,
        });
        // Publish a new event immediately after Resume succeeds (before the next sweep runs):
        // because setListenerEnabled captured the peer's exact (logId, seq=1) frontier before
        // enabling, the backlog event (seq 1) is discarded and the post-resume event (seq 2) is
        // delivered on the very first sweep even with a skewed clock!
        dropPhase = "post_resume";
        // First sweep hits a transient t3_thread_read error during gap reconciliation: cursor
        // MUST stay at seq 5 instead of advancing past the gap, and watch stays armed.
        yield* sync.sweep;
        expect(dropDelivered).toEqual(["evt:after-resume"]);
        expect(watchWakes).toEqual([]);
        expect((yield* bus.getListener(watchReg.listenerId))?.enabled).toBe(true);
        const retainedCursor = yield* bus.getPeerCursor(
          gapWatchPeer,
          `listener:${watchReg.listenerId}`,
        );
        expect(retainedCursor?.lastSeenSeq).toBe(5);
        // Second sweep retries gap reconciliation, succeeds, and wakes the remote watch!
        yield* sync.sweep;
        expect(watchWakes).toEqual(["thread.completed"]);
        expect((yield* bus.getListener(watchReg.listenerId))?.enabled).toBe(false);

        // Verify real EventBusPeer.pullEventsForPeer reports retentionGap for fenced
        // systemLifecycleOnly views when a system lifecycle event was pruned (without leaking
        // non-lifecycle pruning), and does not apply stale grantMinSeq across a log reset.
        const sql = yield* BotDatabase.BotDatabase;
        const fencedThread = ThreadId.make("thread:fenced-lifecycle-prune");
        const frontier = yield* bus.getStreamFrontier();
        yield* bus.grantPeerThreadPullAccess("sess:fenced", fencedThread, 5, frontier.logId);
        // Non-lifecycle pruning alone must NOT trigger retentionGap for systemLifecycleOnly.
        yield* sql`
          INSERT INTO event_stream_scope_prunes (
            scope_kind, scope_key, pruned_through_seq, pruned_system_lifecycle_seq
          ) VALUES ('thread', ${fencedThread}, 20, 0)
          ON CONFLICT(scope_kind, scope_key) DO UPDATE SET
            pruned_through_seq = 20,
            pruned_system_lifecycle_seq = 0
        `;
        const noLifecyclePrune = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "thread", threadId: fencedThread },
            afterSeq: 5,
            expectedLogId: frontier.logId,
            limit: 10,
          },
          peerEnv,
          { minSeq: 5, logId: frontier.logId, systemLifecycleOnly: true },
        );
        expect(noLifecyclePrune.retentionGap).toBe(false);
        // System lifecycle pruning past grantMinSeq MUST report retentionGap.
        yield* sql`
          UPDATE event_stream_scope_prunes
          SET pruned_system_lifecycle_seq = 12
          WHERE scope_kind = 'thread' AND scope_key = ${fencedThread}
        `;
        const lifecyclePruned = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "thread", threadId: fencedThread },
            afterSeq: 5,
            expectedLogId: frontier.logId,
            limit: 10,
          },
          peerEnv,
          { minSeq: 5, logId: frontier.logId, systemLifecycleOnly: true },
        );
        expect(lifecyclePruned.retentionGap).toBe(true);
        // After a log reset, a stale grantMinSeq from the old logId must NOT hide seq=1 in the new log.
        const afterReset = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "thread", threadId: fencedThread },
            afterSeq: 0,
            expectedLogId: "log-old-different",
            limit: 10,
          },
          peerEnv,
          { minSeq: 500, logId: "log-old-different", systemLifecycleOnly: true },
        );
        expect(afterReset.logReset).toBe(true);
        expect(afterReset.latestSeq).toBeLessThan(500);

        // 1. Anchored cursor at seq 0 on the same log MUST detect retentionGap when seq 1
        // (e.g. thread.deleted) is pruned, while pruning thread.settled must NOT leak into
        // pruned_system_lifecycle_seq.
        const zeroCursorThread = ThreadId.make("thread:anchored-zero-gap");
        yield* bus.emit(
          {
            eventType: "thread.settled",
            scope: { kind: "thread", threadId: zeroCursorThread },
            title: "Settled",
          },
          { authority: { kind: "system" } },
        );
        yield* TestClock.adjust(Duration.days(8));
        yield* bus.runDueWork();
        const afterSettledPrune = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "thread", threadId: zeroCursorThread },
            afterSeq: 0,
            expectedLogId: frontier.logId,
            limit: 10,
          },
          peerEnv,
          { minSeq: 0, logId: frontier.logId, systemLifecycleOnly: true },
        );
        expect(afterSettledPrune.retentionGap).toBe(false);

        yield* bus.emit(
          {
            eventType: "thread.deleted",
            scope: { kind: "thread", threadId: zeroCursorThread },
            title: "Deleted",
          },
          { authority: { kind: "system" } },
        );
        yield* TestClock.adjust(Duration.days(8));
        yield* bus.runDueWork();
        const afterDeletedPrune = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "thread", threadId: zeroCursorThread },
            afterSeq: 0,
            expectedLogId: frontier.logId,
            limit: 10,
          },
          peerEnv,
          { minSeq: 0, logId: frontier.logId, systemLifecycleOnly: true },
        );
        expect(afterDeletedPrune.retentionGap).toBe(true);

        // 2. Source-filtered peer pull MUST detect retentionGap when that source's events are pruned.
        const prunedSrc = (yield* bus.globalSource("Pruned source", {
          kind: "timer_interval",
          everyMs: 600_000,
          eventType: "srcprune.tick",
        })).source;
        yield* bus.emit(
          {
            sourceId: prunedSrc.id,
            eventType: "srcprune.tick",
            scope: { kind: "global" },
            title: "Old source tick",
          },
          { authority: { kind: "system" } },
        );
        yield* TestClock.adjust(Duration.days(8));
        yield* bus.runDueWork();
        const sourcePrunePull = yield* bus.pullEventsForPeer(
          {
            scope: { kind: "global" },
            sourceId: prunedSrc.id,
            afterSeq: 0,
            expectedLogId: frontier.logId,
            limit: 10,
          },
          peerEnv,
        );
        expect(sourcePrunePull.retentionGap).toBe(true);

        // 3. Resuming a drop/discard remote listener when the peer is unreachable MUST fail
        // explicitly instead of enabling and later discarding post-resume events; unauthorized
        // callers must fail BEFORE triggering any outbound frontier capture.
        let frontierCaptureCalls = 0;
        yield* bus.registerPeerFrontierCapturer(() => {
          frontierCaptureCalls += 1;
          return Effect.succeed(null);
        });
        const offlineLis = (yield* bus.upsertListener({
          name: "Offline drop",
          owner: { kind: "thread", threadId: ThreadId.make("thread:owner-a") },
          scope: { kind: "global" },
          sourceEnvironmentId: peerEnv,
          eventTypePattern: "offline.*",
          pauseBehavior: "drop",
          enabled: false,
          action: { kind: "thread_wake", threadId: ThreadId.make("thread:owner-a") },
        })).listener;
        const unauthorizedResume = yield* bus
          .setListenerEnabled(
            { listenerId: offlineLis.id, enabled: true, discardBuffered: true },
            {
              authority: {
                kind: "agent",
                owner: { kind: "thread", threadId: ThreadId.make("thread:attacker") },
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            },
          )
          .pipe(Effect.result);
        expect(unauthorizedResume._tag).toBe("Failure");
        expect(frontierCaptureCalls).toBe(0);

        const offlineResume = yield* bus
          .setListenerEnabled({ listenerId: offlineLis.id, enabled: true, discardBuffered: true })
          .pipe(Effect.result);
        expect(offlineResume._tag).toBe("Failure");
        expect(frontierCaptureCalls).toBe(1);
        expect((yield* bus.getListener(offlineLis.id))?.enabled).toBe(false);
      }).pipe(Effect.provide(syncLayer));
    }),
);

it.effect(
  "reconciles exact targetRunId via t3_thread_wait on retention gap instead of misattributing a newer run's status",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:peer-exact-run-gap");
      const watcherThread = ThreadId.make("thread:watcher-exact-run");
      const remoteThread = ThreadId.make("thread:remote-exact-run");
      const runA = RunId.make("run:old-watched-a");
      const runB = RunId.make("run:newer-failed-b");
      const waitCalls: Array<{ readonly threadId: ThreadId; readonly runId?: string }> = [];
      const syncLayer = makePeerSyncLayer({
        peers: [{ environmentId: peerEnv, label: "Peer" }],
        onPull: () =>
          page({
            logId: "log:exact-run",
            oldestAvailableSeq: 20,
            latestSeq: 25,
            events: [],
            retentionGap: true,
          }),
        onReadThread: (_envId, tid) =>
          Effect.succeed({
            thread: {
              threadId: tid,
              projectId: "proj:1",
              title: "Remote",
              status: "failed",
              latestRunId: runB,
              activeRunId: null,
              pendingRequestCount: 0,
              archived: false,
              settled: false,
              settledAt: null,
              snoozed: false,
              snoozedUntil: null,
              pinned: false,
              blockedOnThreadWait: false,
              pendingBackgroundTasks: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            // recentRuns does NOT contain runA — only newer runB (failed)!
            recentRuns: [
              {
                runId: runB,
                ordinal: 2,
                status: "failed",
                requestedAt: "2026-01-01T00:02:00.000Z",
                startedAt: "2026-01-01T00:02:00.000Z",
                completedAt: "2026-01-01T00:02:05.000Z",
              },
            ],
            items: [],
            nextPosition: null,
            hasMore: false,
            earlierPosition: null,
          }),
        onWaitThread: (_envId, args) => {
          waitCalls.push(args);
          return Effect.succeed({
            threadId: args.threadId,
            runId: runA,
            status: "completed",
            timedOut: false,
          });
        },
      });
      yield* Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sync = yield* PeerEventSync.PeerEventSync;
        const deliveredTypes: Array<string> = [];
        yield* bus.registerActionExecutor(({ event }) =>
          Effect.sync(() => {
            deliveredTypes.push(event.eventType);
            return "handled" as const;
          }),
        );
        yield* registerThreadWatchOnEventBus(bus, {
          watcherThreadId: watcherThread,
          targetThreadId: remoteThread,
          targetEnvironmentId: peerEnv,
          targetRunId: runA,
          runtimeMode: "full-access",
          initialCursor: { remoteLogId: "log:exact-run", lastSeenSeq: 1 },
        });
        yield* sync.sweep;
        expect(waitCalls).toEqual([{ threadId: remoteThread, runId: runA, timeoutMs: 1 }]);
        // MUST emit runA's actual outcome (thread.completed), NOT runB's thread.failed!
        expect(deliveredTypes).toEqual(["thread.completed"]);
      }).pipe(Effect.provide(syncLayer));
    }),
);
