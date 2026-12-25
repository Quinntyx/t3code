import { describe, expect, it } from "@effect/vitest";
import {
  BotId,
  EnvironmentId,
  EventListenerId,
  EventSourceId,
  ProviderInstanceId,
  StreamEventId,
  ThreadId,
  eventSourceCapabilities,
  pullRequestWatchSourceId,
  quotaRefillSourceId,
  timeSnoozeListenerId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "./BotDatabase.ts";
import { renderEventGroupPrompt } from "./BotModel.ts";
import { redactEventBusSnapshotForReadOnly } from "./EventBusModel.ts";
import { makeEventBusTestLayer, tokenFromWebhookUrl, userEventBus } from "./EventBusTestkit.ts";

const USER_AUTH = { authority: { kind: "user" } as const };
const SYSTEM_AUTH = { authority: { kind: "system" } as const };

describe("EventBus pause buffering, debounce, and retry backoff", () => {
  it.effect("buffers vs drops while paused and supports discardBuffered on resume", () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const delivered: Array<{
        readonly listenerId: string;
        readonly reason: string;
        readonly count: number;
        readonly types: ReadonlyArray<string>;
      }> = [];
      yield* bus.registerActionExecutor(({ listener, group }) =>
        Effect.sync(() => {
          delivered.push({
            listenerId: listener.id,
            reason: group.reason,
            count: group.totalCount,
            types: group.events.map((e) => e.eventType),
          });
          return "handled" as const;
        }),
      );

      const threadPause = ThreadId.make("thread:part2-pause");
      const bufferLis = (yield* bus.listenForWake(threadPause, "pause-buffer", "pause.item", {
        enabled: false,
        pauseBehavior: "buffer",
      })).listener;
      const dropLis = (yield* bus.listenForWake(threadPause, "pause-drop", "pause.item", {
        enabled: false,
        pauseBehavior: "drop",
      })).listener;

      yield* bus.emitGlobal("pause.item", "One");
      yield* TestClock.adjust(Duration.seconds(5));
      yield* bus.emitGlobal("pause.item", "Two");
      expect(delivered).toHaveLength(0);

      const pausedSnap = yield* bus.snapshot({ threadId: threadPause });
      expect(pausedSnap.listeners.find((l) => l.id === bufferLis.id)?.bufferedCount).toBe(2);
      expect(pausedSnap.listeners.find((l) => l.id === dropLis.id)?.bufferedCount).toBe(0);

      yield* bus.setListenerEnabled({ listenerId: bufferLis.id, enabled: true });
      expect(delivered).toEqual([
        {
          listenerId: bufferLis.id,
          reason: "resumed",
          count: 2,
          types: ["pause.item", "pause.item"],
        },
      ]);

      yield* bus.setListenerEnabled({ listenerId: bufferLis.id, enabled: false });
      yield* bus.emitGlobal("pause.item", "Three");
      yield* bus.setListenerEnabled({
        listenerId: bufferLis.id,
        enabled: true,
        discardBuffered: true,
      });
      const watch = (yield* bus.listenForWake(
        threadPause,
        "Watch run",
        "thread.*",
        {
          sourceEnvironmentId: EnvironmentId.make("peer:remote"),
          once: true,
          enabled: false,
          filters: [{ fieldPath: "runId", equals: "run:watched" }],
        },
        { ...SYSTEM_AUTH, systemKind: "thread_watch" },
      )).listener;
      const drop = yield* bus
        .upsertListener({ ...watch, pauseBehavior: "drop" }, USER_AUTH)
        .pipe(Effect.result);
      expect(drop._tag).toBe("Failure");
      yield* bus.registerPeerFrontierCapturer(() => Effect.succeed({ logId: "log", latestSeq: 5 }));
      expect(
        yield* Effect.isFailure(
          bus.setListenerEnabled({ listenerId: watch.id, enabled: true, discardBuffered: true }),
        ),
      ).toBe(true);
      yield* bus.setListenerEnabled({ listenerId: watch.id, enabled: true });

      expect(delivered).toHaveLength(1);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect.each(["resume", "unblock"])(
    "reserves a one-shot during %s against live delivery",
    (mode) =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const calls: string[] = [];
        yield* bus.registerActionExecutor(({ group }) =>
          Effect.gen(function* () {
            calls.push(group.reason);
            if (group.reason === "resumed") {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return "handled" as const;
          }),
        );
        const threadId = ThreadId.make("blocked");
        const { listener } =
          mode === "resume"
            ? yield* bus.listenForSpawn("once", "pause.once", "Once", {
                enabled: false,
                once: true,
                pauseBehavior: "buffer",
              })
            : yield* bus.listenForWake(threadId, "gate", "gate.once", {
                blocking: true,
                once: true,
                awaitMode: "snoozed",
              });
        if (mode === "unblock")
          yield* bus.listenForWake(threadId, "once", "pause.once", { once: true });
        yield* bus.emitGlobal("pause.once", "Buffered");
        const resume = yield* Effect.forkChild(
          bus.setListenerEnabled({ listenerId: listener.id, enabled: mode === "resume" }),
        );
        yield* Deferred.await(entered);
        yield* bus.emitGlobal("pause.once", "Live");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(resume);
        yield* TestClock.adjust(Duration.seconds(31));
        yield* bus.runDueWork();
        expect(calls).toEqual(["resumed"]);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect("keeps a paired action armed while its event is pending retry", () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const { event } = yield* bus.emitGlobal("retry.item", "Pending", {
        deliverAt: DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.seconds(1)),
        ),
      });
      const { listener } = yield* bus.listenForWake(
        ThreadId.make("retry"),
        "paired",
        "retry.item",
        { once: true, filters: [{ fieldPath: "eventId", equals: event.id }] },
        { ...USER_AUTH, pairedEventId: event.id },
      );
      const paused = yield* bus.listenForSpawn("paused", "retry.item", "Later", {
        enabled: false,
        pauseBehavior: "buffer",
      });
      let attempts = 0;
      yield* bus.registerActionExecutor(() =>
        Effect.sync(() => (++attempts === 1 ? ("retry" as const) : ("handled" as const))),
      );
      yield* TestClock.adjust("2 seconds");
      yield* bus.runDueWork();
      expect((yield* bus.getListener(paused.listener.id))?.bufferedCount).toBe(1);
      yield* bus.setListenerEnabled({
        listenerId: paused.listener.id,
        enabled: true,
        discardBuffered: true,
      });
      expect((yield* bus.getListener(listener.id))?.enabled).toBe(true);
      yield* TestClock.adjust("31 seconds");
      yield* bus.runDueWork();
      expect(attempts).toBe(2);
      expect((yield* bus.getListener(listener.id))?.enabled).toBe(false);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "batches bursts with debounceMs/maxWaitMs and preserves mid-flight arrivals via CAS",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const delivered: Array<{
          readonly listenerId: string;
          readonly reason: string;
          readonly types: ReadonlyArray<string>;
        }> = [];
        const debounceGate = yield* Deferred.make<void>();
        const debounceEntered = yield* Deferred.make<void>();

        const threadDebounce = ThreadId.make("thread:part2-debounce");
        const debounceLis = (yield* bus.listenForWake(threadDebounce, "debounce-batch", "burst.*", {
          debounceMs: 10_000,
          maxWaitMs: 25_000,
        })).listener;
        const debounceCasLis = (yield* bus.listenForSpawn(
          "debounce-cas",
          "debcas.*",
          "Debounced CAS",
          { debounceMs: 5_000 },
        )).listener;

        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.gen(function* () {
            if (
              listener.id === debounceCasLis.id &&
              group.events.some((e) => e.eventType === "debcas.first")
            ) {
              yield* Deferred.succeed(debounceEntered, undefined);
              yield* Deferred.await(debounceGate);
            }
            delivered.push({
              listenerId: listener.id,
              reason: group.reason,
              types: group.events.map((e) => e.eventType),
            });
            return "handled" as const;
          }),
        );

        yield* bus.emitGlobal("burst.a", "A");
        yield* TestClock.adjust(Duration.seconds(6));
        yield* bus.runDueWork();
        expect(delivered).toHaveLength(0);
        yield* bus.emitGlobal("burst.b", "B");
        yield* TestClock.adjust(Duration.seconds(11));
        yield* bus.runDueWork();
        expect(delivered).toEqual([
          { listenerId: debounceLis.id, reason: "debounce", types: ["burst.a", "burst.b"] },
        ]);

        // Mid-flight arrival during debounce flush sets a fresh debounce_flush_at that survives completion.
        yield* bus.emitGlobal("debcas.first", "First");
        yield* TestClock.adjust(Duration.seconds(6));
        const flushFiber = yield* Effect.forkChild(bus.runDueWork());
        yield* Deferred.await(debounceEntered);
        yield* bus.emitGlobal("debcas.second", "Second");
        yield* Deferred.succeed(debounceGate, undefined);
        yield* Fiber.join(flushFiber);
        yield* TestClock.adjust(Duration.seconds(6));
        yield* bus.runDueWork();
        expect(delivered.some((d) => d.types.includes("debcas.second"))).toBe(true);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect("honors flush_retry_at backoff and stops retrying after max attempts", () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const botSql = yield* BotDatabase.BotDatabase;
      const delivered: Array<string> = [];
      let failId: string | null = null;
      yield* bus.registerActionExecutor(({ listener }) => {
        if (failId === listener.id) return Effect.succeed("retry" as const);
        delivered.push(listener.id);
        return Effect.succeed("handled" as const);
      });

      const threadId = ThreadId.make("thread:debounce-backoff");
      const backoffLis = (yield* bus.listenForWake(threadId, "debounce-backoff", "backoff.*", {
        scope: { kind: "thread", threadId },
        debounceMs: 1_000,
      })).listener;
      yield* bus.emit({
        eventType: "backoff.ping",
        scope: { kind: "thread", threadId },
        title: "Ping",
      });
      failId = backoffLis.id;
      yield* TestClock.adjust("2 seconds");
      yield* bus.runDueWork();
      failId = null;
      yield* bus.runDueWork();
      expect(delivered).toEqual([]);
      yield* TestClock.adjust("31 seconds");
      yield* bus.runDueWork();
      expect(delivered).toEqual([backoffLis.id]);

      // Exhausting max retries marks buffered delivery failed.
      const retryLis = (yield* bus.listenForSpawn("bounded-retry", "bounded.fail", "Retry me", {
        enabled: false,
        pauseBehavior: "buffer",
      })).listener;
      failId = retryLis.id;
      yield* bus.emitGlobal("bounded.fail", "Fail");
      yield* bus.setListenerEnabled({ listenerId: retryLis.id, enabled: true });
      for (let i = 0; i < 6; i += 1) {
        yield* TestClock.adjust(Duration.minutes(20));
        yield* bus.runDueWork();
      }
      const rows = yield* botSql<{ readonly status: string }>`
        SELECT status FROM event_deliveries WHERE listener_id = ${retryLis.id}
      `;
      expect(rows[0]?.status).toBe("failed");
    }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "drops stale buffered backlog when binding changes and never pause-buffers consumed once listeners",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const botSql = yield* BotDatabase.BotDatabase;
        const delivered: Array<string> = [];
        yield* bus.registerActionExecutor(({ listener }) => {
          delivered.push(listener.id);
          return Effect.succeed("handled" as const);
        });

        const rebindLis = (yield* bus.listenForSpawn("rebind-buffer", "alpha.*", "Alpha", {
          enabled: false,
          pauseBehavior: "buffer",
        })).listener;
        yield* bus.emitGlobal("alpha.old", "Old");
        expect((yield* bus.getListener(rebindLis.id))?.bufferedCount).toBe(1);
        yield* bus.listenForSpawn("rebind-buffer", "beta.*", "Beta", {
          id: rebindLis.id,
          enabled: false,
          pauseBehavior: "buffer",
        });
        yield* bus.setListenerEnabled({ listenerId: rebindLis.id, enabled: true });
        expect(delivered).toEqual([]);

        // Consumed once=true listener never buffers subsequent events or blocks 7-day pruning.
        const onceThread = ThreadId.make("thread:once-no-buffer");
        const onceLis = (yield* bus.listenForWake(onceThread, "once-ping", "once.ping", {
          once: true,
          pauseBehavior: "buffer",
        })).listener;
        yield* bus.emitGlobal("once.ping", "First");
        const second = (yield* bus.emitGlobal("once.ping", "Second")).event;
        const buffered = yield* botSql<{ readonly event_id: string }>`
        SELECT event_id FROM event_deliveries WHERE listener_id = ${onceLis.id} AND status = 'buffered'
      `;
        expect(buffered).toEqual([]);
        yield* TestClock.adjust(Duration.days(8));
        yield* bus.runDueWork();
        const pruned = yield* botSql<{ readonly event_id: string }>`
        SELECT event_id FROM event_stream WHERE event_id = ${second.id}
      `;
        expect(pruned).toEqual([]);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );
});

describe("EventBus ANDed blocking gates, unsnooze, and lifecycle preservation", () => {
  it.effect(
    "consolidates ANDed blockers with regular wakes while letting thread_interrupt bypass",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const delivered: Array<{
          readonly listenerId: string;
          readonly types: ReadonlyArray<string>;
        }> = [];
        yield* bus.registerActionExecutor(({ listener, group }) => {
          delivered.push({ listenerId: listener.id, types: group.events.map((e) => e.eventType) });
          return Effect.succeed("handled" as const);
        });

        const threadId = ThreadId.make("thread:and-gates");
        yield* bus.listenForWake(threadId, "blocker-1", "gate.one", {
          once: true,
          awaitMode: "snoozed",
          blocking: true,
        });
        yield* bus.listenForWake(threadId, "blocker-2", "gate.two", {
          once: true,
          awaitMode: "snoozed",
          blocking: true,
        });
        yield* bus.listenForWake(threadId, "regular-wake", "notice.ping");
        const interruptLis = (yield* bus.upsertListener({
          name: "lifetime-interrupt",
          owner: { kind: "thread", threadId },
          scope: { kind: "global" },
          eventTypePattern: "thread.lifetime_expired",
          action: { kind: "thread_interrupt", threadId },
        })).listener;

        yield* bus.emitGlobal("notice.ping", "Ping");
        expect(delivered).toHaveLength(0);

        yield* bus.emit(
          { eventType: "thread.lifetime_expired", scope: { kind: "global" }, title: "Expired" },
          SYSTEM_AUTH,
        );
        expect(delivered).toEqual([
          { listenerId: interruptLis.id, types: ["thread.lifetime_expired"] },
        ]);

        yield* bus.emitGlobal("gate.one", "Gate 1");
        expect(delivered).toHaveLength(1);

        yield* bus.emitGlobal("gate.two", "Gate 2");
        expect(delivered).toHaveLength(2);
        expect(delivered[1]?.types).toEqual(["notice.ping", "gate.one", "gate.two"]);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "isolates paused vs blocked buffers, disarms resumed AND gates, and supports blocking+debounce",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const delivered: Array<{
          readonly listenerId: string;
          readonly types: ReadonlyArray<string>;
        }> = [];
        yield* bus.registerActionExecutor(({ listener, group }) => {
          delivered.push({ listenerId: listener.id, types: group.events.map((e) => e.eventType) });
          return Effect.succeed("handled" as const);
        });

        // 1. Clearing a blocker via upsertListener({ blocking: false }) flushes blocked wakes without touching paused listeners.
        const threadIso = ThreadId.make("thread:buffer-iso");
        const blocker = (yield* bus.listenForWake(threadIso, "iso-blocker", "iso.gate", {
          once: true,
          awaitMode: "snoozed",
          blocking: true,
        })).listener;
        const pausedLis = (yield* bus.listenForWake(threadIso, "iso-paused", "iso.paused", {
          enabled: false,
          pauseBehavior: "buffer",
        })).listener;
        yield* bus.listenForWake(threadIso, "iso-regular", "iso.regular");
        yield* bus.emitGlobal("iso.paused", "Paused");
        yield* bus.emitGlobal("iso.regular", "Blocked");
        yield* bus.upsertListener({
          ...blocker,
          enabled: true,
          awaitMode: "none",
          blocking: false,
        });
        expect(delivered.at(-1)?.types).toEqual(["iso.regular"]);
        expect((yield* bus.getListener(pausedLis.id))?.bufferedCount).toBe(1);

        // 2. Resumed paused gate A disarms its own gate and waits for gate B, then flushes both together.
        const gateThread = ThreadId.make("thread:resumed-and");
        const gateA = (yield* bus.listenForWake(gateThread, "gate-a", "gate.a", {
          once: true,
          enabled: false,
          pauseBehavior: "buffer",
          awaitMode: "snoozed",
          blocking: true,
        })).listener;
        const gateB = (yield* bus.listenForWake(gateThread, "gate-b", "gate.b", {
          once: true,
          awaitMode: "snoozed",
          blocking: true,
        })).listener;
        yield* bus.emitGlobal("gate.a", "A");
        yield* bus.setListenerEnabled({ listenerId: gateA.id, enabled: true });
        expect((yield* bus.getListener(gateA.id))?.blocking).toBe(false);
        yield* bus.emitGlobal("gate.b", "B");
        expect(delivered.find((d) => d.listenerId === gateB.id)?.types).toEqual([
          "gate.a",
          "gate.b",
        ]);

        // 3. Blocking + debounced listener honors debounceMs and consolidates sibling wakes on flush.
        const bdThread = ThreadId.make("thread:blocking-debounce");
        const bdGate = (yield* bus.listenForWake(bdThread, "bd-gate", "bd.gate", {
          scope: { kind: "thread", threadId: bdThread },
          blocking: true,
          debounceMs: 2_000,
        })).listener;
        yield* bus.listenForWake(bdThread, "bd-sibling", "bd.sibling", {
          scope: { kind: "thread", threadId: bdThread },
        });
        yield* bus.emit({
          eventType: "bd.sibling",
          scope: { kind: "thread", threadId: bdThread },
          title: "S",
        });
        yield* bus.emit({
          eventType: "bd.gate",
          scope: { kind: "thread", threadId: bdThread },
          title: "G",
        });
        expect(delivered.some((d) => d.listenerId === bdGate.id)).toBe(false);
        yield* TestClock.adjust("3 seconds");
        yield* bus.runDueWork();
        expect(delivered.find((d) => d.listenerId === bdGate.id)?.types).toEqual([
          "bd.sibling",
          "bd.gate",
        ]);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "selectively clears quota_resume on unsnooze/settle/manual message while preserving user blocking gates",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const botSql = yield* BotDatabase.BotDatabase;
        const delivered: Array<ReadonlyArray<string>> = [];
        yield* bus.registerActionExecutor(({ group }) => {
          delivered.push(group.events.map((e) => e.eventType));
          return Effect.succeed("handled" as const);
        });

        const threadId = ThreadId.make("thread:selective-unsnooze");
        const userGate = (yield* bus.listenForWake(threadId, "user-gate", "user.gate", {
          awaitMode: "snoozed",
          blocking: true,
        })).listener;
        const quotaGate = (yield* bus.listenForWake(
          threadId,
          "quota-gate",
          "quota.refilled",
          { once: true, awaitMode: "none", blocking: true },
          { ...SYSTEM_AUTH, systemKind: "quota_resume" },
        )).listener;
        yield* bus.onThreadUnsnoozed(threadId);
        // Manual unsnooze disarms quota_resume completely while preserving independent user blocking gates.
        expect(yield* bus.getListener(quotaGate.id)).toBeNull();
        expect((yield* bus.getListener(userGate.id))?.blocking).toBe(true);
        expect((yield* bus.getListener(userGate.id))?.awaitMode).toBe("none");

        yield* bus.onThreadSettled(threadId);
        expect(yield* bus.getListener(quotaGate.id)).toBeNull();
        expect((yield* bus.getListener(userGate.id))?.blocking).toBe(true);

        // Paired fallback quota timer event is cancelled when its listener is deleted.
        const futureIso = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.hours(2)),
        );
        const fallbackEvt = (yield* bus.emit(
          {
            eventType: "quota.refilled",
            scope: { kind: "thread", threadId },
            title: "Quota timer",
            deliverAt: futureIso,
          },
          { ...SYSTEM_AUTH, requireFutureDeliverAt: true },
        )).event;
        const fallbackLis = (yield* bus.listenForWake(
          threadId,
          "quota-fallback",
          "quota.refilled",
          {
            scope: { kind: "thread", threadId },
            filters: [{ fieldPath: "eventId", equals: fallbackEvt.id }],
            once: true,
            awaitMode: "snoozed",
            blocking: true,
          },
          { ...SYSTEM_AUTH, systemKind: "quota_resume", pairedEventId: fallbackEvt.id },
        )).listener;
        yield* bus.deleteListener({ listenerId: fallbackLis.id }, SYSTEM_AUTH);
        const evtRows = yield* botSql<{ readonly status: string }>`
        SELECT status FROM event_stream WHERE event_id = ${fallbackEvt.id}
      `;
        expect(evtRows[0]?.status).toBe("cancelled");

        // Peer unlink/relink preserves user blocking gates without clearing blocking.
        const peerEnv = EnvironmentId.make("env:unlink-preserve");
        const peerGate = (yield* bus.listenForWake(threadId, "peer-gate", "peer.gate", {
          sourceEnvironmentId: peerEnv,
          blocking: true,
        })).listener;
        const remoteWatch = (yield* bus.listenForWake(
          threadId,
          "Remote run",
          "thread.*",
          {
            scope: { kind: "thread", threadId: ThreadId.make("thread:remote") },
            sourceEnvironmentId: peerEnv,
            once: true,
            awaitMode: "working",
          },
          { ...SYSTEM_AUTH, systemKind: "thread_watch" },
        )).listener;
        yield* bus.pausePeerSubscriptions(peerEnv);
        expect((yield* bus.getListener(peerGate.id))?.enabled).toBe(false);
        expect((yield* bus.getListener(peerGate.id))?.blocking).toBe(true);
        yield* bus.resumePeerSubscriptions(peerEnv);
        expect(yield* bus.getListener(remoteWatch.id)).toMatchObject({
          enabled: false,
          managedInactive: true,
        });
        expect((yield* bus.getListener(peerGate.id))?.enabled).toBe(true);
        expect((yield* bus.getListener(peerGate.id))?.blocking).toBe(true);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );
});

describe("EventBus sequencing, redaction, remote peer pulls, and source guards", () => {
  it.effect(
    "keeps immutable seq across retries, enforces retentionGap watermark, and redacts deep/webhook payloads for peers",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const botSql = yield* BotDatabase.BotDatabase;
        const localEnv = EnvironmentId.make("env:local-seq");
        let retryFirst = true;
        yield* bus.registerActionExecutor(({ event }) => {
          if (event.eventType === "retry.me" && retryFirst) {
            retryFirst = false;
            return Effect.succeed("retry" as const);
          }
          return Effect.succeed("handled" as const);
        });

        yield* bus.listenForSpawn("retry-listener", "retry.me", "Retry");
        const retried = yield* bus.emit(
          { eventType: "retry.me", scope: { kind: "global" }, title: "Retry" },
          { ...SYSTEM_AUTH, createdByEnvironmentId: localEnv },
        );
        const newer = yield* bus.emit(
          { eventType: "after.retry", scope: { kind: "global" }, title: "Newer" },
          { ...SYSTEM_AUTH, createdByEnvironmentId: localEnv },
        );
        expect((retried.event.seq ?? 0) > 0).toBe(true);
        expect((newer.event.seq ?? 0) > (retried.event.seq ?? 0)).toBe(true);

        // Copy of webhook preserves is_webhook and redacts payload + title on peer pull and read-only snapshot.
        const whSrc = (yield* bus.globalSource("Hook", {
          kind: "webhook",
          eventType: "webhook.secret",
        })).source;
        const whOrig = yield* bus.emit(
          {
            sourceId: whSrc.id,
            eventType: "webhook.secret",
            scope: { kind: "global" },
            title: "Secret body title",
            payload: { secret: "top-secret" },
          },
          { ...SYSTEM_AUTH, createdByEnvironmentId: localEnv },
        );
        const whCopy = yield* bus.emit(
          {
            copyFromEventId: whOrig.event.id,
            eventType: "custom.reemitted",
            scope: { kind: "global" },
          },
          { ...SYSTEM_AUTH, createdByEnvironmentId: localEnv },
        );
        expect(whCopy.event.isWebhook).toBe(true);
        const pulledWh = yield* bus.pullEventsForPeer(
          { scope: { kind: "global" }, afterSeq: newer.event.seq ?? 0, limit: 20 },
          localEnv,
        );
        const copyOut = pulledWh.events.find((e) => e.id === whCopy.event.id);
        expect(copyOut?.title).toBe("custom.reemitted");
        expect(copyOut?.payload).toEqual({
          redacted: true,
          reason: "webhook_payload_redacted_for_peer",
        });
        const redactedSnap = redactEventBusSnapshotForReadOnly(yield* bus.snapshot());
        const origSnap = [
          ...(redactedSnap.recentEvents ?? []),
          ...redactedSnap.upcomingEvents,
        ].find((e) => e.id === whOrig.event.id);
        expect(origSnap?.title).toBe("webhook.secret");
        expect(origSnap?.payload).toEqual({});

        // Deep payload fails closed on peer pull & PeerPullRestriction restricts to systemLifecycleOnly + minSeq.
        let deepPayload: Record<string, unknown> = { secret: "too-deep" };
        for (let i = 0; i < 12; i += 1) {
          deepPayload = { nested: deepPayload };
        }
        const deepThread = ThreadId.make("thread:deep-redact");
        const frontierBefore = yield* bus.getStreamFrontier();
        yield* bus.emit({
          eventType: "custom.deep",
          scope: { kind: "thread", threadId: deepThread },
          title: "U",
          payload: deepPayload,
        });
        yield* bus.emit(
          {
            eventType: "thread.completed",
            scope: { kind: "thread", threadId: deepThread },
            title: "S",
            payload: deepPayload,
          },
          SYSTEM_AUTH,
        );
        const restricted = yield* bus.pullEventsForPeer(
          { scope: { kind: "thread", threadId: deepThread }, afterSeq: 0, limit: 10 },
          null,
          { minSeq: frontierBefore.latestSeq, systemLifecycleOnly: true },
        );
        expect(restricted.events).toHaveLength(1);
        expect(JSON.stringify(restricted.events[0]?.payload)).toContain(
          "[redacted: max depth exceeded]",
        );
        expect(JSON.stringify(restricted.events[0]?.payload)).not.toContain("too-deep");

        // Retention pruning updates pruned_through_seq so retentionGap + getStreamFrontier reflect pruned history.
        yield* TestClock.adjust(Duration.days(8));
        yield* bus.runDueWork();
        const postPrune = yield* bus.pullEventsForPeer(
          { scope: { kind: "global" }, afterSeq: 1, limit: 20 },
          localEnv,
        );
        expect(postPrune.retentionGap).toBe(true);
        yield* botSql`UPDATE event_stream_meta SET pruned_through_seq = 999999 WHERE singleton = 1`;
        expect((yield* bus.getStreamFrontier()).latestSeq).toBe(999999);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "consolidates remote ANDed blockers and preserves concurrent pause via remote delivery CAS",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const peerEnv = EnvironmentId.make("env:peer-and");
        const threadId = ThreadId.make("thread:remote-and");
        const delivered: Array<ReadonlyArray<string>> = [];
        const pauseGate = yield* Deferred.make<void>();
        const pauseEntered = yield* Deferred.make<void>();

        const b1 = (yield* bus.listenForWake(threadId, "remote-b1", "remote.one", {
          sourceEnvironmentId: peerEnv,
          sourceId: EventSourceId.make("evtsrc:remote-a"),
          once: true,
          awaitMode: "working",
          blocking: true,
        })).listener;
        const b2 = (yield* bus.listenForWake(threadId, "remote-b2", "remote.two", {
          sourceEnvironmentId: peerEnv,
          sourceId: EventSourceId.make("evtsrc:remote-b"),
          once: true,
          awaitMode: "working",
          blocking: true,
        })).listener;
        const remoteRec = (yield* bus.listenForSpawn("remote-rec", "remcas.*", "Remote", {
          sourceEnvironmentId: peerEnv,
          once: false,
        })).listener;

        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.gen(function* () {
            if (listener.id === remoteRec.id) {
              yield* Deferred.succeed(pauseEntered, undefined);
              yield* Deferred.await(pauseGate);
            } else {
              delivered.push(group.events.map((e) => e.eventType));
            }
            return "handled" as const;
          }),
        );

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const makeRemote = (
          id: string,
          seq: number,
          sourceId: EventSourceId | null,
          eventType: string,
        ) => ({
          id: StreamEventId.make(id),
          seq,
          sourceId,
          eventType,
          scope: { kind: "global" as const },
          urgency: 3 as const,
          createdByEnvironmentId: peerEnv,
          title: eventType,
          payload: {},
          deliverAt: nowIso,
          status: "delivered" as const,
          createdAt: nowIso,
          deliveredAt: nowIso,
        });

        yield* bus.deliverRemoteEventGroup({
          listenerId: b1.id,
          events: [makeRemote("evt:r-1", 1, EventSourceId.make("evtsrc:remote-a"), "remote.one")],
          reason: "immediate",
        });
        yield* bus.deliverRemoteEventGroup({
          listenerId: b2.id,
          events: [makeRemote("evt:r-2", 2, EventSourceId.make("evtsrc:remote-b"), "remote.two")],
          reason: "immediate",
        });
        expect(delivered).toEqual([["remote.one", "remote.two"]]);

        const remote = {
          sourceEnvironmentId: peerEnv,
          blocking: true,
          awaitMode: "working" as const,
        };
        const overlap = makeRemote("evt:overlap", 10, null, "remote.overlap");
        delivered.length = 0;
        const overlapping = yield* Effect.forEach(["first", "second"], (name) =>
          bus.listenForWake(threadId, name, "remote.overlap", { ...remote, once: true }),
        );
        for (const { listener } of overlapping) {
          yield* bus.deliverRemoteEventGroup({
            listenerId: listener.id,
            remoteLogId: "same",
            events: [overlap],
            reason: "immediate",
          });
        }
        expect(delivered).toEqual([["remote.overlap"]]);
        const { listener: gapGate } = yield* bus.listenForWake(threadId, "gap", "remote.gap", {
          ...remote,
          once: false,
          debounceMs: 1000,
        });
        yield* bus.deliverRemoteEventGroup({
          listenerId: gapGate.id,
          remoteLogId: "same",
          events: [],
          gap: {
            kind: "retention_gap",
            sourceEnvironmentId: peerEnv,
            currentLogId: "same",
            missedBeforeSeq: 4,
          },
          reason: "immediate",
        });
        yield* TestClock.adjust("2 seconds");
        yield* bus.runDueWork();
        expect((yield* bus.getListener(gapGate.id))?.blocking).toBe(true);
        yield* bus.deleteListener({ listenerId: gapGate.id });

        const fiber = yield* Effect.forkChild(
          bus.deliverRemoteEventGroup({
            listenerId: remoteRec.id,
            events: [makeRemote("evt:r-3", 3, null, "remcas.tick")],
            reason: "immediate",
          }),
        );
        yield* Deferred.await(pauseEntered);
        yield* bus.setListenerEnabled({ listenerId: remoteRec.id, enabled: false });
        yield* Deferred.succeed(pauseGate, undefined);
        yield* Fiber.join(fiber);
        expect((yield* bus.getListener(remoteRec.id))?.enabled).toBe(false);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "enforces system source guards, reserved event types, raw webhook preservation, emitBatch consolidation, and idempotent system eventIds",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const delivered: Array<{
          readonly listenerId: string;
          readonly eventTypes: ReadonlyArray<string>;
          readonly hasRawWebhook: boolean;
          readonly rawWebhookCount: number;
          readonly renderedWebhookPrompt?: string;
        }> = [];
        yield* bus.registerActionExecutor(
          ({ listener, group, rawWebhookRequest, rawWebhookRequests }) => {
            delivered.push({
              listenerId: listener.id,
              eventTypes: group.events.map((e) => e.eventType),
              hasRawWebhook: rawWebhookRequest !== undefined,
              rawWebhookCount: rawWebhookRequests?.size ?? 0,
              ...(rawWebhookRequests && rawWebhookRequests.size > 0
                ? {
                    renderedWebhookPrompt: renderEventGroupPrompt(
                      "Handle {{body.action}}",
                      group,
                      "trigger_event",
                      rawWebhookRequest,
                      rawWebhookRequests,
                    ),
                  }
                : {}),
            });
            return Effect.succeed("handled" as const);
          },
        );

        // 1. System source capabilities & overwrite/spoof guards.
        const prThreadId = ThreadId.make("thread:pr-guard");
        const prSrcId = pullRequestWatchSourceId(prThreadId, "github.com/org/repo#99");
        expect(eventSourceCapabilities({ id: prSrcId, config: { kind: "pull_request" } })).toEqual({
          isSystemManaged: true,
          canEdit: false,
          canTrigger: false,
          canToggle: false,
          canDelete: false,
        });

        const quotaSrcId = quotaRefillSourceId(ProviderInstanceId.make("claudeAgent"));
        yield* bus.syncSystemSource({
          id: quotaSrcId,
          name: "Claude quota refill",
          enabled: true,
          scope: { kind: "global" },
          config: {
            kind: "quota_refill",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          nextFireAt: null,
        });
        expect(
          (yield* bus
            .setSourceEnabled({ sourceId: quotaSrcId, enabled: false })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect((yield* bus.deleteSource({ sourceId: quotaSrcId }).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        expect(
          (yield* bus
            .emitGlobal("custom.spoof", "No", { sourceId: quotaSrcId })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* bus
            .globalSource("Spoof timer", {
              kind: "timer_interval",
              everyMs: 300_000,
              eventType: "thread.completed",
            })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");

        // 2. Buffered webhook delivery preserves per-event rawWebhookRequests and expands templates on grouped flush.
        const wh = yield* bus.globalSource("Buffered webhook", {
          kind: "webhook",
          eventType: "webhook.buf",
        });
        const whLis = (yield* bus.listenForSpawn(
          "Paused wh",
          "webhook.*",
          "Handle {{body.action}}",
          {
            enabled: false,
            pauseBehavior: "buffer",
            sourceId: wh.source.id,
          },
        )).listener;
        yield* bus.handleWebhook({
          sourceId: wh.source.id,
          token: tokenFromWebhookUrl(wh.webhookUrl),
          method: "POST",
          headers: { "content-type": "application/json" },
          rawBody: new TextEncoder().encode(JSON.stringify({ action: "opened" })),
        });
        yield* bus.handleWebhook({
          sourceId: wh.source.id,
          token: tokenFromWebhookUrl(wh.webhookUrl),
          method: "POST",
          headers: { "content-type": "application/json" },
          rawBody: new TextEncoder().encode(JSON.stringify({ action: "closed" })),
        });
        yield* bus.setListenerEnabled({ listenerId: whLis.id, enabled: true });
        const whDelivery = delivered.find((d) => d.listenerId === whLis.id);
        expect(whDelivery?.hasRawWebhook).toBe(true);
        expect(whDelivery?.rawWebhookCount).toBe(2);
        expect(whDelivery?.renderedWebhookPrompt).toMatch(
          /Handle <webhook-data-[^>]+>opened<\/webhook-data-[^>]+>/,
        );
        expect(whDelivery?.renderedWebhookPrompt).toMatch(
          /Handle <webhook-data-[^>]+>closed<\/webhook-data-[^>]+>/,
        );
        expect(whDelivery?.renderedWebhookPrompt).not.toContain("{{body.action}}");

        // 3. emitBatch delivers exact PR listeners AND consolidates wildcard pr.* listeners.
        const prExact = (yield* bus.listenForWake(prThreadId, "pr-exact", "pr.review_received", {
          scope: { kind: "thread", threadId: prThreadId },
        })).listener;
        const prWild = (yield* bus.listenForWake(prThreadId, "pr-wild", "pr.*", {
          scope: { kind: "thread", threadId: prThreadId },
        })).listener;
        yield* bus.emitBatch(
          [
            {
              eventType: "pr.checks_failed",
              scope: { kind: "thread", threadId: prThreadId },
              title: "Fail",
            },
            {
              eventType: "pr.review_received",
              scope: { kind: "thread", threadId: prThreadId },
              title: "Review",
            },
          ],
          {
            ...SYSTEM_AUTH,
            eventIds: [
              StreamEventId.make("evt:batch-idem-1"),
              StreamEventId.make("evt:batch-idem-2"),
            ],
          },
        );
        // Replaying the same batch with the same eventIds is idempotent (no duplicate deliveries).
        const replayBatch = yield* bus.emitBatch(
          [
            {
              eventType: "pr.checks_failed",
              scope: { kind: "thread", threadId: prThreadId },
              title: "Fail",
            },
            {
              eventType: "pr.review_received",
              scope: { kind: "thread", threadId: prThreadId },
              title: "Review",
            },
          ],
          {
            ...SYSTEM_AUTH,
            eventIds: [
              StreamEventId.make("evt:batch-idem-1"),
              StreamEventId.make("evt:batch-idem-2"),
            ],
          },
        );
        expect(replayBatch).toHaveLength(2);
        expect(delivered.filter((d) => d.listenerId === prExact.id)).toHaveLength(1);
        expect(delivered.filter((d) => d.listenerId === prWild.id)).toHaveLength(1);
        expect(delivered.find((d) => d.listenerId === prWild.id)?.eventTypes).toEqual([
          "pr.checks_failed",
          "pr.review_received",
        ]);

        // 4. Deleting a thread_watch listener cleans up its paired thread_watch source; peer thread grants persist.
        const watchTarget = ThreadId.make("thread:watch-target");
        const watchSrcId = EventSourceId.make(`evtsrc:thread-watch:${prThreadId}:${watchTarget}`);
        yield* bus.syncSystemSource({
          id: watchSrcId,
          name: "Watch target",
          enabled: true,
          scope: { kind: "thread", threadId: prThreadId },
          config: { kind: "thread_watch", targetThreadId: watchTarget },
          nextFireAt: null,
        });
        const watchLis = (yield* bus.listenForWake(
          prThreadId,
          "Watch target",
          "thread.*",
          { scope: { kind: "thread", threadId: prThreadId }, sourceId: watchSrcId },
          { ...SYSTEM_AUTH, systemKind: "thread_watch" },
        )).listener;
        yield* bus.deleteListener({ listenerId: watchLis.id }, SYSTEM_AUTH);
        expect(yield* bus.getSource(watchSrcId)).toBeNull();

        // 5. Fenced peer thread grants & orchestration cursor persist cleanly.
        yield* bus.grantPeerThreadPullAccess("link-session:fenced", watchTarget);
        expect(yield* bus.hasPeerThreadPullGrant("link-session:fenced", watchTarget)).toBe(true);
        yield* bus.setOrchestrationCursor(42);
        expect(yield* bus.getOrchestrationCursor()).toBe(42);

        // 6. Lifetime listener protection rejects non-system delete.
        const lifetimeDelete = yield* bus
          .deleteListener({ listenerId: EventListenerId.make(`evtlis:lifetime:${prThreadId}`) })
          .pipe(Effect.result);
        expect(lifetimeDelete._tag).toBe("Failure");
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "unblocks AND gates on source disable or paired-event cancel, clears non-blocking once retry exhaustion, aligns snoozed stop, and preserves remote buffers across log resets",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sql = yield* BotDatabase.BotDatabase;
        const delivered: Array<{
          readonly listenerId: string;
          readonly titles: ReadonlyArray<string>;
        }> = [];
        let failListenerId: string | null = null;
        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.sync(() => {
            if (listener.id === failListenerId) return "retry" as const;
            delivered.push({ listenerId: listener.id, titles: group.events.map((e) => e.title) });
            return "handled" as const;
          }),
        );

        // 1. Disabling a source bound to one listener in an AND gate flushes buffered sibling wakes.
        const tGate = ThreadId.make("thread:src-disable-gate");
        const src = (yield* bus.globalSource("Gate timer", {
          kind: "timer_interval",
          everyMs: 600_000,
          eventType: "gate.src",
        })).source;
        yield* bus.listenForWake(tGate, "blocker-src", "gate.src", {
          sourceId: src.id,
          blocking: true,
          awaitMode: "working",
        });
        const siblingLis = (yield* bus.listenForWake(tGate, "sibling-wake", "gate.sibling"))
          .listener;
        yield* bus.emitGlobal("gate.sibling", "Sibling wake");
        expect(delivered).toEqual([]);
        yield* bus.setSourceEnabled({ sourceId: src.id, enabled: false });
        expect(delivered).toEqual([{ listenerId: siblingLis.id, titles: ["Sibling wake"] }]);

        // 2. Cancelling a paired blocking event immediately flushes buffered sibling wakes.
        delivered.length = 0;
        const tPaired = ThreadId.make("thread:paired-cancel-gate");
        const futureIso = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.hours(1)),
        );
        const scheduled = (yield* bus.emit({
          eventType: "paired.timer",
          scope: { kind: "thread", threadId: tPaired },
          title: "Paired timer",
          deliverAt: futureIso,
        })).event;
        yield* bus.listenForWake(
          tPaired,
          "paired-blocker",
          "paired.timer",
          {
            scope: { kind: "thread", threadId: tPaired },
            once: true,
            blocking: true,
            awaitMode: "snoozed",
            filters: [{ fieldPath: "eventId", equals: scheduled.id }],
          },
          { ...USER_AUTH, pairedEventId: scheduled.id },
        );
        const pairedSibling = (yield* bus.listenForWake(
          tPaired,
          "paired-sibling",
          "paired.sibling",
        )).listener;
        yield* bus.emitGlobal("paired.sibling", "After cancel");
        expect(delivered).toEqual([]);
        yield* bus.cancelEvent({ eventId: scheduled.id });
        expect(delivered).toEqual([{ listenerId: pairedSibling.id, titles: ["After cancel"] }]);

        // 3. Non-blocking once:true listener exhausting flush retries disarms enabled + awaitMode.
        const tOnce = ThreadId.make("thread:once-exhaust");
        const onceDeb = (yield* bus.listenForWake(tOnce, "once-debounced", "once.exhaust", {
          once: true,
          blocking: false,
          awaitMode: "working",
          debounceMs: 5_000,
        })).listener;
        failListenerId = onceDeb.id;
        yield* bus.emitGlobal("once.exhaust", "Fail me");
        for (let i = 0; i < 6; i += 1) {
          yield* TestClock.adjust(Duration.minutes(20));
          yield* bus.runDueWork();
        }
        failListenerId = null;
        const exhaustedOnce = yield* bus.getListener(onceDeb.id);
        expect(exhaustedOnce?.enabled).toBe(false);
        expect(exhaustedOnce?.awaitMode).toBe("none");

        // 4. User-created snoozed listener clears awaitMode on thread.stop while staying enabled.
        const tSnoozeStop = ThreadId.make("thread:snooze-stop");
        const userSnoozed = (yield* bus.listenForWake(tSnoozeStop, "user-snoozed", "snooze.ping", {
          awaitMode: "snoozed",
        })).listener;
        yield* bus.onThreadStopped(tSnoozeStop);
        const afterStop = yield* bus.getListener(userSnoozed.id);
        expect(afterStop?.enabled).toBe(true);
        expect(afterStop?.awaitMode).toBe("none");

        // 5. Remote paused buffering preserves colliding eventIds across peer log resets and
        // records event_remote_receipts atomically upon buffered acceptance.
        delivered.length = 0;
        const peerEnv = EnvironmentId.make("env:peer-reset");
        const remoteLis = (yield* bus.upsertListener(
          {
            name: "remote-reset-buf",
            enabled: false,
            pauseBehavior: "buffer",
            owner: { kind: "global" },
            scope: { kind: "global" },
            sourceEnvironmentId: peerEnv,
            eventTypePattern: "thread.*",
            action: { kind: "spawn_thread", promptTemplate: "Remote" },
          },
          SYSTEM_AUTH,
        )).listener;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const collidingId = StreamEventId.make("evt:orch:5:done");
        yield* bus.deliverRemoteEventGroup({
          listenerId: remoteLis.id,
          sourceEnvironmentId: peerEnv,
          remoteLogId: "log-epoch-A",
          reason: "immediate",
          events: [
            {
              id: collidingId,
              seq: 5,
              sourceId: null,
              eventType: "thread.completed",
              scope: { kind: "global" },
              urgency: 3,
              title: "Epoch A run",
              payload: {},
              deliverAt: nowIso,
              status: "delivered",
              createdAt: nowIso,
              deliveredAt: nowIso,
            },
          ],
        });
        yield* bus.deliverRemoteEventGroup({
          listenerId: remoteLis.id,
          sourceEnvironmentId: peerEnv,
          remoteLogId: "log-epoch-B",
          reason: "immediate",
          events: [
            {
              id: collidingId,
              seq: 5,
              sourceId: null,
              eventType: "thread.completed",
              scope: { kind: "global" },
              urgency: 3,
              title: "Epoch B run",
              payload: {},
              deliverAt: nowIso,
              status: "delivered",
              createdAt: nowIso,
              deliveredAt: nowIso,
            },
          ],
        });
        const receipts = yield* sql<{ readonly log_id: string; readonly seq: number }>`
          SELECT log_id, seq FROM event_remote_receipts
          WHERE source_environment_id = ${peerEnv} AND listener_id = ${remoteLis.id}
          ORDER BY log_id ASC
        `;
        expect(receipts).toEqual([
          { log_id: "log-epoch-A", seq: 5 },
          { log_id: "log-epoch-B", seq: 5 },
        ]);
        yield* bus.setListenerEnabled({ listenerId: remoteLis.id, enabled: true }, SYSTEM_AUTH);
        expect(delivered).toEqual([
          { listenerId: remoteLis.id, titles: ["Epoch A run", "Epoch B run"] },
        ]);

        // 6. Immediate remote delivery supplies distinct (peer, logId, seq) deliveryKeys across peer log resets.
        const seenDeliveryKeys: Array<string | undefined> = [];
        yield* bus.registerActionExecutor(({ listener, group, deliveryKey }) =>
          Effect.sync(() => {
            delivered.push({ listenerId: listener.id, titles: group.events.map((e) => e.title) });
            seenDeliveryKeys.push(deliveryKey);
            return "handled" as const;
          }),
        );
        const liveRemoteLis = (yield* bus.upsertListener(
          {
            name: "remote-live-keys",
            enabled: true,
            owner: { kind: "global" },
            scope: { kind: "global" },
            sourceEnvironmentId: peerEnv,
            eventTypePattern: "thread.*",
            action: { kind: "spawn_thread", promptTemplate: "Remote live" },
          },
          SYSTEM_AUTH,
        )).listener;
        yield* bus.deliverRemoteEventGroup({
          listenerId: liveRemoteLis.id,
          sourceEnvironmentId: peerEnv,
          remoteLogId: "log-epoch-C",
          reason: "immediate",
          events: [
            {
              id: collidingId,
              seq: 5,
              sourceId: null,
              eventType: "thread.completed",
              scope: { kind: "global" },
              urgency: 3,
              title: "Epoch C",
              payload: {},
              deliverAt: nowIso,
              status: "delivered",
              createdAt: nowIso,
              deliveredAt: nowIso,
            },
          ],
        });
        yield* bus.deliverRemoteEventGroup({
          listenerId: liveRemoteLis.id,
          sourceEnvironmentId: peerEnv,
          remoteLogId: "log-epoch-D",
          reason: "immediate",
          events: [
            {
              id: collidingId,
              seq: 5,
              sourceId: null,
              eventType: "thread.completed",
              scope: { kind: "global" },
              urgency: 3,
              title: "Epoch D",
              payload: {},
              deliverAt: nowIso,
              status: "delivered",
              createdAt: nowIso,
              deliveredAt: nowIso,
            },
          ],
        });
        expect(seenDeliveryKeys).toHaveLength(2);
        expect(seenDeliveryKeys[0]).not.toBe(seenDeliveryKeys[1]);
        expect(seenDeliveryKeys[0]).toContain("log-epoch-C");
        expect(seenDeliveryKeys[1]).toContain("log-epoch-D");

        // 7. Disabling a blocking system source immediately reconciles & flushes sibling buffered wakes,
        // while leaving user-paused listeners' buffered rows intact.
        delivered.length = 0;
        const sysThread = ThreadId.make("thread:sys-disable-unblock");
        const sysSourceId = EventSourceId.make("evtsrc:quota_refill:test-disable");
        yield* bus.syncSystemSource({
          id: sysSourceId,
          name: "Test quota",
          enabled: true,
          scope: { kind: "global" },
          config: {
            kind: "quota_refill",
            providerInstanceId: ProviderInstanceId.make("test-disable"),
          },
          nextFireAt: null,
        });
        yield* bus.setSourceRuntimeState(sysSourceId, JSON.stringify({ headSha: "abc123" }));
        expect(yield* bus.getSourceRuntimeState(sysSourceId)).toBe(
          JSON.stringify({ headSha: "abc123" }),
        );
        yield* bus.listenForWake(
          sysThread,
          "sys-blocker",
          "quota.refilled",
          { sourceId: sysSourceId, blocking: true, awaitMode: "snoozed" },
          SYSTEM_AUTH,
        );
        const siblingWake = (yield* bus.listenForWake(
          sysThread,
          "sibling-wake",
          "sys.unblock.ping",
        )).listener;
        const pausedSibling = (yield* bus.listenForWake(
          sysThread,
          "paused-sibling-wake",
          "sys.unblock.ping",
          { enabled: false, pauseBehavior: "buffer" },
        )).listener;
        yield* bus.emitGlobal("sys.unblock.ping", "Buffered while blocked");
        expect(delivered).toEqual([]);
        // Disabling the blocking source flushes siblingWake immediately without touching pausedSibling!
        yield* bus.syncSystemSource({
          id: sysSourceId,
          name: "Test quota",
          enabled: false,
          scope: { kind: "global" },
          config: {
            kind: "quota_refill",
            providerInstanceId: ProviderInstanceId.make("test-disable"),
          },
          nextFireAt: null,
        });
        expect(delivered).toEqual([
          { listenerId: siblingWake.id, titles: ["Buffered while blocked"] },
        ]);
        const pausedSnap = yield* bus.getListener(pausedSibling.id);
        expect(pausedSnap?.bufferedCount).toBe(1);

        // 8. One-shot Event Bus time snooze schedules thread.snooze_expired, fires thread_unsnooze
        // at deliverAt, and cancels cleanly on manual unsnooze.
        const snoozeThread = ThreadId.make("thread:eb-time-snooze");
        const snoozeNow = yield* DateTime.now;
        const wakeAt = DateTime.formatIso(DateTime.addDuration(snoozeNow, Duration.minutes(5)));
        const snoozeOutcomes: Array<string> = [];
        yield* bus.registerActionExecutor(({ listener, event }) =>
          Effect.sync(() => {
            snoozeOutcomes.push(`${listener.action.kind}:${event.eventType}`);
            return "handled" as const;
          }),
        );
        yield* bus.snoozeThreadUntil(snoozeThread, wakeAt);
        const snoozePending = (yield* bus.snapshot({
          threadId: snoozeThread,
        })).upcomingEvents.filter(
          (e) => e.eventType === "thread.snooze_expired" && e.status === "pending",
        );
        expect(snoozePending).toHaveLength(1);
        yield* TestClock.adjust(Duration.minutes(6));
        yield* bus.runDueWork();
        expect(snoozeOutcomes).toEqual(["thread_unsnooze:thread.snooze_expired"]);

        // Re-snooze and cancel manually before wakeAt -> pending event cancelled & listener removed.
        const wakeAt2 = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.minutes(10)),
        );
        yield* bus.snoozeThreadUntil(snoozeThread, wakeAt2);
        yield* bus.cancelThreadSnooze(snoozeThread, "user");
        const snoozePendingAfterCancel = (yield* bus.snapshot({
          threadId: snoozeThread,
        })).upcomingEvents.filter(
          (e) => e.eventType === "thread.snooze_expired" && e.status === "pending",
        );
        expect(snoozePendingAfterCancel).toEqual([]);

        // Re-snoozing to the EXACT SAME deadline after manual unsnooze creates a fresh pending event
        // (never collides with the cancelled row) and fires cleanly when due.
        snoozeOutcomes.length = 0;
        yield* bus.snoozeThreadUntil(snoozeThread, wakeAt2);
        const resnoozePending = (yield* bus.snapshot({
          threadId: snoozeThread,
        })).upcomingEvents.filter(
          (e) => e.eventType === "thread.snooze_expired" && e.status === "pending",
        );
        expect(resnoozePending).toHaveLength(1);
        yield* TestClock.adjust(Duration.minutes(11));
        yield* bus.runDueWork();
        expect(snoozeOutcomes).toEqual(["thread_unsnooze:thread.snooze_expired"]);

        // Non-system callers (agent or user) cannot schedule or upsert `thread_unsnooze` actions.
        const attackerThread = ThreadId.make("thread:attacker");
        const agentAuthority = {
          authority: {
            kind: "agent" as const,
            owner: { kind: "thread" as const, threadId: attackerThread },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          },
        };
        const badOneShot = yield* bus
          .emit(
            {
              eventType: "custom.poke",
              scope: { kind: "thread", threadId: attackerThread },
              title: "Poke",
              oneShotAction: { kind: "thread_unsnooze", threadId: snoozeThread },
            },
            agentAuthority,
          )
          .pipe(Effect.result);
        expect(badOneShot._tag).toBe("Failure");
        const badUpsert = yield* bus
          .upsertListener(
            {
              name: "Escalation",
              owner: { kind: "thread", threadId: attackerThread },
              scope: { kind: "thread", threadId: attackerThread },
              eventTypePattern: "custom.*",
              action: { kind: "thread_unsnooze", threadId: snoozeThread },
            },
            agentAuthority,
          )
          .pipe(Effect.result);
        expect(badUpsert._tag).toBe("Failure");

        // 9. Unblock flush preserves distinct sibling promptTemplate / freshContext contracts
        // instead of clobbering one listener's template with another's.
        const multiTemplateThread = ThreadId.make("thread:sibling-template-preserve");
        const recordedWakes: Array<{
          readonly listenerId: string;
          readonly template: string | undefined;
          readonly titles: ReadonlyArray<string>;
        }> = [];
        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.sync(() => {
            recordedWakes.push({
              listenerId: listener.id,
              template:
                listener.action.kind === "thread_wake" ? listener.action.promptTemplate : undefined,
              titles: group.events.map((e) => e.title),
            });
            return "handled" as const;
          }),
        );
        const gateBlocker = (yield* bus.upsertListener({
          name: "gate-blocker",
          owner: { kind: "thread", threadId: multiTemplateThread },
          scope: { kind: "global" },
          eventTypePattern: "gate.release",
          blocking: true,
          once: true,
          awaitMode: "working",
          action: { kind: "thread_wake", threadId: multiTemplateThread, promptTemplate: "GATE" },
        })).listener;
        const tplA = (yield* bus.upsertListener({
          name: "tpl-A",
          owner: { kind: "thread", threadId: multiTemplateThread },
          scope: { kind: "global" },
          eventTypePattern: "tpl.a",
          action: { kind: "thread_wake", threadId: multiTemplateThread, promptTemplate: "TPL_A" },
        })).listener;
        const tplB = (yield* bus.upsertListener({
          name: "tpl-B",
          owner: { kind: "thread", threadId: multiTemplateThread },
          scope: { kind: "global" },
          eventTypePattern: "tpl.b",
          action: { kind: "thread_wake", threadId: multiTemplateThread, promptTemplate: "TPL_B" },
        })).listener;
        yield* bus.emitGlobal("tpl.a", "EvA");
        yield* bus.emitGlobal("tpl.b", "EvB");
        expect(recordedWakes).toEqual([]);
        // Deleting the blocker flushes tplA and tplB separately with their own promptTemplates!
        yield* bus.deleteListener({ listenerId: gateBlocker.id });
        expect(recordedWakes).toEqual(
          expect.arrayContaining([
            { listenerId: tplA.id, template: "TPL_A", titles: ["EvA"] },
            { listenerId: tplB.id, template: "TPL_B", titles: ["EvB"] },
          ]),
        );

        // An exclusive schedule follows its listener from any entry point.
        const schedBotId = BotId.make("bot:atomic-sched");
        const nowStr = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO bots (
            bot_id, handle, name, model_selection_json, archived, created_at, updated_at
          ) VALUES (
            ${schedBotId}, 'atomic-bot', 'Atomic Bot', '{}', 0, ${nowStr}, ${nowStr}
          )
        `;
        const sched = yield* bus.createBotSchedule({
          botId: schedBotId,
          name: "Hourly check",
          schedule: { kind: "timer_interval", everyMs: 3_600_000 },
          actionKind: "bot_inbox",
        });
        yield* bus.setListenerEnabled({
          listenerId: sched.listener.id,
          enabled: false,
        });
        const disabledSnap = yield* bus.snapshot({ botId: schedBotId });
        expect(disabledSnap.sources.find((s) => s.id === sched.source.id)?.enabled).toBe(false);
        yield* bus.setListenerEnabled({
          listenerId: sched.listener.id,
          enabled: true,
        });
        const reEnabledSnap = yield* bus.snapshot({ botId: schedBotId });
        expect(reEnabledSnap.sources.find((s) => s.id === sched.source.id)?.enabled).toBe(true);
        yield* bus.deleteListener({
          listenerId: sched.listener.id,
        });
        const deletedSnap = yield* bus.snapshot({ botId: schedBotId });
        expect(deletedSnap.sources.find((s) => s.id === sched.source.id)).toBeUndefined();

        // 11. Non-system UI operational-knob edits on system-managed listeners succeed (yielding
        // encodeFilters/encodeAction properly), while structural field edits and time_snooze
        // edits/toggles are rejected.
        const sysWatchThread = ThreadId.make("thread:sys-knob-edit");
        const prWatchSrcId = pullRequestWatchSourceId(sysWatchThread, "github.com/org/repo#12");
        yield* bus.syncSystemSource({
          id: prWatchSrcId,
          name: "PR #12 (org/repo)",
          enabled: true,
          scope: { kind: "thread", threadId: sysWatchThread },
          config: {
            kind: "pull_request",
            host: "github.com",
            repository: "org/repo",
            number: 12,
            url: "https://github.com/org/repo/pull/12",
            until: "checks",
          },
          nextFireAt: null,
        });
        const prWatchLisId = EventListenerId.make(
          `evtlis:pr:${sysWatchThread}:github.com/org/repo#12`,
        );
        const createdPrWatch = (yield* bus.listenForWake(
          sysWatchThread,
          "PR #12",
          "pr.*",
          {
            id: prWatchLisId,
            scope: { kind: "thread", threadId: sysWatchThread },
            sourceId: prWatchSrcId,
            filters: [{ fieldPath: "watchStartedAt", equals: "2026-01-01T00:00:00.000Z" }],
          },
          { ...SYSTEM_AUTH, systemKind: "pull_request_watch" },
        )).listener;
        const editedPrWatch = yield* bus.upsertListener({
          id: createdPrWatch.id,
          name: "PR #12 custom",
          pauseBehavior: "drop",
          debounceMs: 5_000,
          blocking: true,
          owner: createdPrWatch.owner,
          scope: createdPrWatch.scope,
          sourceId: createdPrWatch.sourceId,
          eventTypePattern: createdPrWatch.eventTypePattern,
          filters: createdPrWatch.filters,
          action: createdPrWatch.action,
        });
        expect(editedPrWatch.listener.pauseBehavior).toBe("drop");
        expect(editedPrWatch.listener.debounceMs).toBe(5_000);
        expect(editedPrWatch.listener.blocking).toBe(true);
        const structuralTamper = yield* bus
          .upsertListener({
            id: createdPrWatch.id,
            name: "PR #12 tamper",
            owner: createdPrWatch.owner,
            scope: createdPrWatch.scope,
            sourceId: createdPrWatch.sourceId,
            eventTypePattern: "*",
            filters: createdPrWatch.filters,
            action: createdPrWatch.action,
          })
          .pipe(Effect.result);
        expect(structuralTamper._tag).toBe("Failure");
        // time_snooze cannot be toggled directly by non-system callers.
        const snoozeUntilIso = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.hours(2)),
        );
        yield* bus.snoozeThreadUntil(sysWatchThread, snoozeUntilIso);
        const toggleTimeSnooze = yield* bus
          .setListenerEnabled({ listenerId: timeSnoozeListenerId(sysWatchThread), enabled: false })
          .pipe(Effect.result);
        expect(toggleTimeSnooze._tag).toBe("Failure");

        // 12. isOverriddenBySpecificBotListener uses authoritative filter context (rejects
        // spoofed createdBySystem in untrusted payloads).
        const spoofBotId = BotId.make("bot:override-spoof");
        const spoofThread = ThreadId.make("thread:override-spoof");
        yield* sql`
          INSERT INTO bots (
            bot_id, handle, name, model_selection_json, archived, created_at, updated_at
          ) VALUES (
            ${spoofBotId}, 'spoof-bot', 'Spoof Bot', '{}', 0, ${nowStr}, ${nowStr}
          )
        `;
        const overrideDelivered: Array<string> = [];
        yield* bus.registerActionExecutor(({ listener }) =>
          Effect.sync(() => {
            overrideDelivered.push(listener.name);
            return "handled" as const;
          }),
        );
        yield* bus.upsertListener(
          {
            name: "catch-all",
            owner: { kind: "bot", botId: spoofBotId },
            scope: { kind: "global" },
            eventTypePattern: "ping.*",
            action: { kind: "bot_inbox", botId: spoofBotId },
          },
          { ...USER_AUTH, isCatchAllThreadListener: true },
        );
        yield* bus.upsertListener({
          name: "specific-system-only",
          owner: { kind: "bot", botId: spoofBotId },
          scope: { kind: "global" },
          eventTypePattern: "ping.*",
          filters: [
            { fieldPath: "createdByThreadId", equals: spoofThread },
            { fieldPath: "createdBySystem", equals: "true" },
          ],
          action: { kind: "bot_inbox", botId: spoofBotId },
        });
        yield* bus.emit(
          {
            eventType: "ping.spoof",
            scope: { kind: "global" },
            title: "Spoof",
            payload: { createdBySystem: true },
          },
          {
            authority: {
              kind: "agent",
              owner: { kind: "thread", threadId: spoofThread },
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          },
        );
        // Spoofed createdBySystem must NOT match the specific listener or suppress catch-all.
        expect(overrideDelivered).toEqual(["catch-all"]);

        // 13. Single-event deterministic emit replays a crashed pending row instead of dropping it,
        // and getScopedStreamFrontier bounds seq strictly to the thread's authorized lifecycle view.
        const replayEventId = StreamEventId.make("evt:single-replay-pending");
        const replayThread = ThreadId.make("thread:single-replay");
        const replayDelivered: Array<string> = [];
        yield* bus.registerActionExecutor(({ event }) =>
          Effect.sync(() => {
            replayDelivered.push(event.id);
            return "handled" as const;
          }),
        );
        yield* bus.listenForWake(
          replayThread,
          "replay-watcher",
          "thread.completed",
          { scope: { kind: "thread", threadId: replayThread } },
          SYSTEM_AUTH,
        );
        const replayNow = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO event_stream (
            event_id, seq, is_webhook, created_by_system, paused_by_archive, quarantined,
            event_type, scope_kind, scope_id, urgency, title, payload_json, deliver_at,
            status, created_at
          ) VALUES (
            ${replayEventId}, 1001, 0, 1, 0, 0,
            'thread.completed', 'thread', ${replayThread}, '3', 'Done', '{}', ${replayNow},
            'pending', ${replayNow}
          )
        `;
        yield* bus.emit(
          {
            eventType: "thread.completed",
            scope: { kind: "thread", threadId: replayThread },
            title: "Done",
          },
          { ...SYSTEM_AUTH, eventId: replayEventId },
        );
        expect(replayDelivered).toEqual([replayEventId]);

        const isolatedThread = ThreadId.make("thread:scoped-frontier-clean");
        const globalFrontier = yield* bus.getStreamFrontier();
        const scopedFrontier = yield* bus.getScopedStreamFrontier(
          { kind: "thread", threadId: isolatedThread },
          { systemLifecycleOnly: true },
        );
        expect(globalFrontier.latestSeq).toBeGreaterThan(0);
        expect(scopedFrontier.latestSeq).toBe(0);
        expect(scopedFrontier.logId).toBe(globalFrontier.logId);

        // 14. A debounced event arriving mid-flush when maxWaitMs holds debounce_flush_at constant
        // is not stranded by finalizeDeliveredListeners clearing debounce_flush_at.
        const maxWaitThread = ThreadId.make("thread:debounce-maxwait-midflush");
        const maxWaitLis = (yield* bus.listenForWake(
          maxWaitThread,
          "MaxWait debounce listener",
          "deb.maxwait",
          {
            scope: { kind: "thread", threadId: maxWaitThread },
            debounceMs: 10_000,
            maxWaitMs: 10_000,
          },
        )).listener;
        const maxWaitEntered = yield* Deferred.make<void>();
        const releaseMaxWait = yield* Deferred.make<void>();
        const maxWaitBatches: Array<ReadonlyArray<string>> = [];
        yield* bus.registerActionExecutor(({ group }) =>
          Effect.gen(function* () {
            maxWaitBatches.push(group.events.map((e) => e.title));
            if (maxWaitBatches.length === 1) {
              yield* Deferred.succeed(maxWaitEntered, undefined);
              yield* Deferred.await(releaseMaxWait);
            }
            return "handled" as const;
          }),
        );
        yield* bus.emit({
          eventType: "deb.maxwait",
          scope: { kind: "thread", threadId: maxWaitThread },
          title: "mw-1",
        });
        yield* TestClock.adjust(Duration.seconds(11));
        const mwFlushFiber = yield* Effect.forkScoped(bus.runDueWork());
        yield* Deferred.await(maxWaitEntered);
        yield* bus.emit({
          eventType: "deb.maxwait",
          scope: { kind: "thread", threadId: maxWaitThread },
          title: "mw-2",
        });
        yield* Deferred.succeed(releaseMaxWait, undefined);
        yield* Fiber.join(mwFlushFiber);
        yield* TestClock.adjust(Duration.seconds(11));
        yield* bus.runDueWork();
        expect(maxWaitBatches).toEqual([["mw-1"], ["mw-2"]]);
        expect(maxWaitLis.id).toBeTruthy();

        // 15. Buffered flush retries keep the oldest buffered event as primaryEvent even when
        // newer events arrive during retry backoff.
        const retryThread = ThreadId.make("thread:stable-flush-key");
        const debouncedLis = (yield* bus.listenForWake(
          retryThread,
          "Debounced retry listener",
          "retry.stable",
          { scope: { kind: "thread", threadId: retryThread }, debounceMs: 5_000 },
        )).listener;
        const observedBatches: Array<readonly string[]> = [];
        let retryOnce = true;
        yield* bus.registerActionExecutor(({ group }) =>
          Effect.sync(() => {
            observedBatches.push(group.events.map((e) => e.id));
            if (retryOnce) {
              retryOnce = false;
              return "retry" as const;
            }
            return "handled" as const;
          }),
        );
        const firstEvt = (yield* bus.emit({
          eventType: "retry.stable",
          scope: { kind: "thread", threadId: retryThread },
          title: "First buffered",
        })).event;
        yield* TestClock.adjust(Duration.seconds(6));
        yield* bus.runDueWork();
        // A second event buffers while the first flush is in retry backoff.
        const secondEvt = yield* bus.emit({
          eventType: "retry.stable",
          scope: { kind: "thread", threadId: retryThread },
          title: "Second buffered during retry",
        });
        yield* TestClock.adjust(Duration.seconds(35));
        yield* bus.runDueWork();
        yield* bus.runDueWork();
        expect(observedBatches).toEqual([[firstEvt.id], [firstEvt.id], [secondEvt.event.id]]);
        expect(debouncedLis.id).toBeTruthy();

        // 16. Batch dispatch respects next_retry_at when replaying deterministic events.
        const batchThread = ThreadId.make("thread:batch-retry-guard");
        const batchDelivered: Array<string> = [];
        let failFirstBatch = true;
        yield* bus.registerActionExecutor(({ event }) =>
          Effect.sync(() => {
            batchDelivered.push(event.id);
            if (failFirstBatch) {
              failFirstBatch = false;
              return "retry" as const;
            }
            return "handled" as const;
          }),
        );
        yield* bus.listenForWake(batchThread, "Batch watcher", "batch.retry", {
          scope: { kind: "thread", threadId: batchThread },
        });
        const detBatchId1 = StreamEventId.make("evt:batch-backoff-1");
        const detBatchId2 = StreamEventId.make("evt:batch-backoff-2");
        yield* bus.emitBatch(
          [
            {
              eventType: "batch.retry",
              scope: { kind: "thread", threadId: batchThread },
              title: "B1",
            },
            {
              eventType: "batch.retry",
              scope: { kind: "thread", threadId: batchThread },
              title: "B2",
            },
          ],
          { ...SYSTEM_AUTH, eventIds: [detBatchId1, detBatchId2] },
        );
        const attemptsAfterFirst = batchDelivered.length;
        // Replaying the same deterministic batch before retry backoff elapses MUST NOT fire again.
        yield* bus.emitBatch(
          [
            {
              eventType: "batch.retry",
              scope: { kind: "thread", threadId: batchThread },
              title: "B1",
            },
            {
              eventType: "batch.retry",
              scope: { kind: "thread", threadId: batchThread },
              title: "B2",
            },
          ],
          { ...SYSTEM_AUTH, eventIds: [detBatchId1, detBatchId2] },
        );
        expect(batchDelivered.length).toBe(attemptsAfterFirst);

        // 17. cancelThreadSnooze("manual_message") and ("pin") preserve unrelated "working" listeners.
        const manualMsgThread = ThreadId.make("thread:manual-msg-preserves-working");
        yield* bus.snoozeThreadUntil(
          manualMsgThread,
          DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, Duration.hours(1))),
        );
        const workingLis = (yield* bus.listenForWake(
          manualMsgThread,
          "Active working wait",
          "work.done",
          { scope: { kind: "thread", threadId: manualMsgThread }, awaitMode: "working" },
        )).listener;
        yield* bus.cancelThreadSnooze(manualMsgThread, "manual_message");
        expect(yield* bus.getListener(timeSnoozeListenerId(manualMsgThread))).toBeNull();
        expect((yield* bus.getListener(workingLis.id))?.awaitMode).toBe("working");

        // Listener-only operations leave the timer available to independent subscriptions.
        const autoSyncBot = BotId.make("bot:auto-sync-schedule");
        const autoSyncNow = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT OR IGNORE INTO bots (
            bot_id, handle, name, model_selection_json, created_at, updated_at
          ) VALUES (
            ${autoSyncBot}, 'autosync', 'Auto Sync Bot', '{"instanceId":"default","model":"m"}',
            ${autoSyncNow}, ${autoSyncNow}
          )
        `;
        const autoSched = yield* bus.createBotSchedule({
          botId: autoSyncBot,
          name: "Independent timer schedule",
          schedule: { kind: "timer_interval", everyMs: 600_000 },
          actionKind: "bot_inbox",
        });
        const listenerOnly = {
          listenerId: autoSched.listener.id,
          syncExclusiveBotTimerSource: false,
        };
        yield* bus.setListenerEnabled({ ...listenerOnly, enabled: false });
        expect((yield* bus.getSource(autoSched.source.id))?.enabled).toBe(true);
        yield* bus.deleteListener(listenerOnly);
        expect((yield* bus.getSource(autoSched.source.id))?.id).toBe(autoSched.source.id);

        // A new listener attached to an existing timer doesn't own its lifecycle.
        const { listener } = yield* bus.upsertListener({
          name: autoSched.listener.name,
          scope: autoSched.listener.scope,
          owner: autoSched.listener.owner,
          action: autoSched.listener.action,
          sourceId: autoSched.source.id,
          eventTypePattern: autoSched.listener.eventTypePattern,
        });
        const toggle = { listenerId: listener.id };
        yield* bus.setListenerEnabled({ ...toggle, enabled: false });
        expect((yield* bus.getSource(autoSched.source.id))?.enabled).toBe(true);
        yield* bus.deleteListener(toggle);
        expect((yield* bus.getSource(autoSched.source.id))?.enabled).toBe(true);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "delivers thread-scoped events to global listeners and cross-thread listeners while keeping self-scoped listeners isolated from noise",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const watcherThread = ThreadId.make("thread:watcher-global-vis");
        const targetThread = ThreadId.make("thread:target-global-vis");
        const bystanderThread = ThreadId.make("thread:bystander-global-vis");

        const deliveries: Array<{ readonly listener: string; readonly eventType: string }> = [];
        yield* bus.registerActionExecutor(({ listener, event }) =>
          Effect.sync(() => {
            deliveries.push({ listener: listener.name, eventType: event.eventType });
            return "handled" as const;
          }),
        );

        // Global listener filtering on target threadId sees thread-scoped lifecycle events.
        yield* bus.listenForWake(watcherThread, "global-watcher", "thread.*", {
          scope: { kind: "global" },
          filters: [
            { fieldPath: "threadId", equals: targetThread },
            { fieldPath: "scopeKind", equals: "thread" },
          ],
        });
        // Explicit cross-thread listener scoped directly to targetThread also sees them.
        const directWatcher = (yield* bus.listenForWake(
          watcherThread,
          "direct-thread-watcher",
          "thread.*",
          {
            scope: { kind: "thread", threadId: targetThread },
            once: false,
          },
        )).listener;
        // Bystander scoped to its own thread is NOT flooded by targetThread's events.
        yield* bus.listenForWake(bystanderThread, "bystander-self-watcher", "thread.*", {
          scope: { kind: "thread", threadId: bystanderThread },
        });

        // Cross-thread listeners owned by watcherThread do not count as targetThread's own schedules.
        expect(yield* bus.hasActiveThreadSchedule([targetThread])).toBe(false);
        expect(yield* bus.hasActiveThreadSchedule([watcherThread])).toBe(true);

        // Archiving targetThread must NOT pause watcherThread's cross-thread listener.
        yield* bus.onThreadLifecycle(targetThread, "archived");
        expect((yield* bus.getListener(directWatcher.id))?.enabled).toBe(true);

        yield* bus.emit(
          {
            eventType: "thread.completed",
            scope: { kind: "thread", threadId: targetThread },
            title: "Target finished",
            payload: { threadId: targetThread, runId: "run:1", status: "completed" },
          },
          SYSTEM_AUTH,
        );

        expect(deliveries.map((d) => d.listener).toSorted()).toEqual([
          "direct-thread-watcher",
          "global-watcher",
        ]);

        // Deleting targetThread cleans up targetThread's own state without deleting watcherThread's
        // cross-thread listener, so watcherThread can still observe thread.deleted.
        yield* bus.cleanupScope({ kind: "thread", threadId: targetThread });
        expect((yield* bus.getListener(directWatcher.id))?.enabled).toBe(true);
        yield* bus.emit(
          {
            eventType: "thread.deleted",
            scope: { kind: "thread", threadId: targetThread },
            title: "Target deleted",
            payload: { threadId: targetThread },
          },
          SYSTEM_AUTH,
        );
        expect(
          deliveries.some(
            (d) => d.listener === "direct-thread-watcher" && d.eventType === "thread.deleted",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );
});
