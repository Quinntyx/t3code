import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { BotId, BotRoomId, EventSourceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "./BotDatabase.ts";
import * as EventBusService from "./EventBusService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

const makeTestLayer = (options?: {
  readonly awaitedByThread?: Map<string, Set<string>>;
  readonly failWaitDispatch?: boolean;
  readonly onGetThreadRecords?: (threadId: string) => Effect.Effect<void>;
}) => {
  const awaitedByThread = options?.awaitedByThread ?? new Map<string, Set<string>>();
  const mockThreadManagement = Layer.mock(ThreadManagementService)({
    getThreadRecords: (threadId) =>
      Effect.gen(function* () {
        if (options?.onGetThreadRecords) {
          yield* options.onGetThreadRecords(threadId);
        }
        return {
          thread: {
            id: threadId,
            deletedAt: null,
            runtimeMode: "full-access",
            awaitedScheduledTaskIds: [...(awaitedByThread.get(threadId) ?? [])],
          },
        } as never;
      }),
    dispatch: (command) => {
      if (command.type === "thread.metadata.update" && command.scheduledTaskWait !== undefined) {
        if (options?.failWaitDispatch) {
          return Effect.fail(new Error("Simulated wait dispatch failure") as never);
        }
        const set = awaitedByThread.get(command.threadId) ?? new Set<string>();
        for (const taskId of command.scheduledTaskWait.taskIds) {
          if (command.scheduledTaskWait.awaited) set.add(taskId);
          else set.delete(taskId);
        }
        awaitedByThread.set(command.threadId, set);
      }
      return Effect.succeed({ sequence: 1 } as never);
    },
  });
  return EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(mockThreadManagement),
    Layer.provide(NodeCrypto.layer),
  );
};

const tokenFromWebhookUrl = (url: string | null | undefined): string => {
  expect(url).toBeTruthy();
  return decodeURIComponent((url ?? "").split("/").at(-1) ?? "");
};

it.effect(
  "enforces structural scope isolation: thread C cannot listen to or receive thread A's local events",
  () =>
    Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const threadA = ThreadId.make("thread:a");
      const threadC = ThreadId.make("thread:c");

      // Thread C attempts to register a listener targeting thread A's local scope -> structurally rejected!
      const forbidden = yield* bus
        .upsertListener({
          name: "snoop-thread-a",
          owner: { kind: "thread", threadId: threadC },
          scope: { kind: "thread", threadId: threadA },
          eventTypePattern: "*",
          action: { kind: "thread_wake", threadId: threadC },
        })
        .pipe(Effect.flip);
      expect(forbidden._tag).toBe("EventBusError");
      expect(forbidden.message).toContain("another thread's local events");

      // Thread C attempts to target thread A in its action -> structurally rejected!
      const forbiddenAction = yield* bus
        .upsertListener({
          name: "wake-thread-a",
          owner: { kind: "thread", threadId: threadC },
          scope: { kind: "global" },
          eventTypePattern: "ci.*",
          action: { kind: "thread_wake", threadId: threadA },
        })
        .pipe(Effect.flip);
      expect(forbiddenAction._tag).toBe("EventBusError");
      expect(forbiddenAction.message).toContain("only target its own thread");

      // Register legitimate listeners: Thread A on thread:a, Thread C on thread:c + global.
      const deliveries: Array<{ readonly eventType: string; readonly listenerName: string }> = [];
      yield* bus.registerActionExecutor(({ event, listener }) =>
        Effect.sync(() => {
          deliveries.push({ eventType: event.eventType, listenerName: listener.name });
          return "handled" as const;
        }),
      );

      yield* bus.upsertListener({
        name: "listener-a",
        owner: { kind: "thread", threadId: threadA },
        scope: { kind: "thread", threadId: threadA },
        eventTypePattern: "delegate.*",
        action: { kind: "thread_wake", threadId: threadA },
      });
      yield* bus.upsertListener({
        name: "listener-c-local",
        owner: { kind: "thread", threadId: threadC },
        scope: { kind: "thread", threadId: threadC },
        eventTypePattern: "*",
        action: { kind: "thread_wake", threadId: threadC },
      });
      yield* bus.upsertListener({
        name: "listener-c-global",
        owner: { kind: "thread", threadId: threadC },
        scope: { kind: "global" },
        eventTypePattern: "delegate.*",
        action: { kind: "thread_wake", threadId: threadC },
      });

      // Emit a thread-local event on thread A: ONLY listener-a fires, NEVER thread C!
      yield* bus.emit({
        eventType: "delegate.completed",
        scope: { kind: "thread", threadId: threadA },
        title: "Delegate finished",
        payload: { result: "ok" },
      });

      expect(deliveries).toEqual([{ eventType: "delegate.completed", listenerName: "listener-a" }]);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "delivers one-shot future timer events once when deliverAt arrives and supports cancellation",
  () =>
    Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const threadA = ThreadId.make("thread:timer-a");
      const fired: Array<string> = [];

      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          fired.push(event.title);
          return "handled" as const;
        }),
      );

      yield* bus.upsertListener({
        name: "timer-listener",
        owner: { kind: "thread", threadId: threadA },
        scope: { kind: "thread", threadId: threadA },
        eventTypePattern: "timer.once",
        once: true,
        action: { kind: "thread_wake", threadId: threadA },
      });

      const now = yield* DateTime.now;
      const dueIn10m = DateTime.formatIso(DateTime.addDuration(now, Duration.minutes(10)));
      const dueIn20m = DateTime.formatIso(DateTime.addDuration(now, Duration.minutes(20)));

      const first = yield* bus.emit({
        eventType: "timer.once",
        scope: { kind: "thread", threadId: threadA },
        title: "Check deploy in 10m",
        deliverAt: dueIn10m,
      });
      const second = yield* bus.emit({
        eventType: "timer.once",
        scope: { kind: "thread", threadId: threadA },
        title: "Cancel me",
        deliverAt: dueIn20m,
      });

      expect(fired).toEqual([]);
      const upcomingBefore = yield* bus.listUpcomingForScope({ kind: "thread", threadId: threadA });
      expect(upcomingBefore.map((e) => e.id)).toEqual([first.event.id, second.event.id]);

      const cancelled = yield* bus.cancelEvent({ eventId: second.event.id });
      expect(cancelled.cancelled).toBe(true);

      yield* TestClock.adjust(Duration.minutes(11));
      yield* bus.runDueWork();
      expect(fired).toEqual(["Check deploy in 10m"]);

      yield* TestClock.adjust(Duration.minutes(15));
      yield* bus.runDueWork();
      expect(fired).toEqual(["Check deploy in 10m"]);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "retries failed thread_interrupt deliveries on subsequent sweeps instead of dropping deadlines",
  () =>
    Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const threadId = ThreadId.make("thread:deadline");
      let attempts = 0;

      yield* bus.registerActionExecutor(() =>
        Effect.sync(() => {
          attempts += 1;
          return attempts >= 2 ? ("handled" as const) : ("retry" as const);
        }),
      );

      yield* bus.upsertListener({
        name: "deadline-interrupt",
        owner: { kind: "thread", threadId },
        scope: { kind: "thread", threadId },
        eventTypePattern: "thread.lifetime_expired",
        once: true,
        action: { kind: "thread_interrupt", threadId, reason: "Budget exhausted" },
      });

      const now = yield* DateTime.now;
      const dueIn5m = DateTime.addDuration(now, Duration.minutes(5));
      yield* bus.emit({
        eventType: "thread.lifetime_expired",
        scope: { kind: "thread", threadId },
        title: "Deadline reached",
        deliverAt: DateTime.formatIso(dueIn5m),
      });

      yield* TestClock.setTime(DateTime.toEpochMillis(dueIn5m) + 1_000);
      // Background sweep ran attempt 1 and left the event pending with backoff because executor returned "retry"!
      expect(attempts).toBe(1);

      const stillPending = yield* bus.listUpcomingForScope({ kind: "thread", threadId });
      expect(stillPending).toHaveLength(1);

      // Advance past the 30s retry backoff -> retry succeeds and marks delivered.
      yield* TestClock.adjust(Duration.seconds(35));
      yield* bus.runDueWork();
      expect(attempts).toBe(2);
      const remaining = yield* bus.listUpcomingForScope({ kind: "thread", threadId });
      expect(remaining).toHaveLength(0);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "authenticates webhook sources, rotates tokens, and routes matching MCP push notifications",
  () =>
    Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const sql = yield* BotDatabase.BotDatabase;
      const botId = BotId.make("bot:ops");
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bots (
          bot_id, handle, name, model_selection_json, created_at, updated_at
        ) VALUES (
          ${botId}, 'ops', 'Ops Bot', '{"instanceId":"codex","model":"gpt-6.1-sol"}', ${nowIso}, ${nowIso}
        )
      `;
      const deliveredTitles: Array<string> = [];

      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          deliveredTitles.push(`${event.eventType}:${event.title}`);
          return "handled" as const;
        }),
      );

      const created = yield* bus.upsertSource({
        name: "GitHub Deploy Hook",
        scope: { kind: "bot", botId },
        config: { kind: "webhook", eventType: "webhook.deploy" },
      });
      const initialToken = tokenFromWebhookUrl(created.webhookUrl);
      expect(initialToken.length).toBeGreaterThan(8);

      yield* bus.upsertListener({
        name: "deploy-alert",
        owner: { kind: "bot", botId },
        scope: { kind: "bot", botId },
        sourceId: created.source.id,
        eventTypePattern: "webhook.*",
        filters: [{ fieldPath: "env", equals: "prod" }],
        action: { kind: "bot_inbox", botId, urgency: "when_idle" },
      });

      const rejected = yield* bus.handleWebhook({
        sourceId: created.source.id,
        token: "wrong-token",
        method: "POST",
        headers: {},
        rawBody: new TextEncoder().encode('{"env":"prod"}'),
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.status).toBe(401);

      const staging = yield* bus.handleWebhook({
        sourceId: created.source.id,
        token: initialToken,
        method: "POST",
        headers: {},
        rawBody: new TextEncoder().encode('{"env":"staging"}'),
      });
      expect(staging.ok).toBe(true);
      expect(deliveredTitles).toEqual([]);

      const prod = yield* bus.handleWebhook({
        sourceId: created.source.id,
        token: initialToken,
        method: "POST",
        headers: {},
        rawBody: new TextEncoder().encode('{"env":"prod"}'),
      });
      expect(prod.ok).toBe(true);
      expect(deliveredTitles).toEqual(["webhook.deploy:Webhook: GitHub Deploy Hook"]);

      const rotated = yield* bus.rotateWebhookToken({ sourceId: created.source.id });
      const rotatedToken = tokenFromWebhookUrl(rotated.webhookUrl);
      expect(rotated.webhookUrl).toMatch(/^\/api\/hooks\/evtsrc%3A/);
      const oldTokenResp = yield* bus.handleWebhook({
        sourceId: created.source.id,
        token: initialToken,
        method: "POST",
        headers: {},
        rawBody: new TextEncoder().encode('{"env":"prod"}'),
      });
      expect(oldTokenResp.ok).toBe(false);
      expect(rotatedToken).not.toBe(initialToken);

      const mcpSource = yield* bus.upsertSource({
        name: "Linear Push",
        scope: { kind: "global" },
        config: { kind: "mcp_push", serverId: "linear", methodPattern: "notifications/*" },
      });
      yield* bus.upsertListener({
        name: "linear-inbox",
        owner: { kind: "bot", botId },
        scope: { kind: "global" },
        sourceId: mcpSource.source.id,
        eventTypePattern: "mcp.push.*",
        action: { kind: "bot_inbox", botId, urgency: "when_idle" },
      });
      yield* bus.handleMcpPushNotification({
        serverId: "linear",
        serverName: "Linear",
        method: "notifications/issues_updated",
        params: { issue: "ENG-42" },
      });
      expect(deliveredTitles).toHaveLength(2);
      expect(deliveredTitles[1]).toContain("notifications/issues_updated");
      expect(deliveredTitles[1]).toContain("linear");

      const hb = yield* bus.attachHeartbeatPreset({ botId, everyMinutes: 15 });
      const dream = yield* bus.attachDreamingPreset({ botId, timeOfDay: "03:00" });
      expect(hb.source.config.kind).toBe("timer_interval");
      expect(hb.listener.action.kind).toBe("bot_inbox");
      expect(dream.source.config.kind).toBe("timer_fixed_time");
      expect(dream.listener.action.kind).toBe("bot_dream");

      // Unnamed webhook delivers eventType as title instead of a dangling "Webhook: ".
      const unnamedHook = yield* bus.upsertSource({
        name: "",
        scope: { kind: "global" },
        config: { kind: "webhook", eventType: "webhook.unnamed_ping" },
      });
      yield* bus.upsertListener({
        name: "unnamed-hook-listener",
        owner: { kind: "bot", botId },
        scope: { kind: "global" },
        sourceId: unnamedHook.source.id,
        eventTypePattern: "webhook.*",
        action: { kind: "bot_inbox", botId, urgency: "when_idle" },
      });
      const unnamedHookToken = tokenFromWebhookUrl(unnamedHook.webhookUrl);
      const unnamedHookResp = yield* bus.handleWebhook({
        sourceId: unnamedHook.source.id,
        token: unnamedHookToken,
        method: "POST",
        headers: {},
        rawBody: new TextEncoder().encode('{"ok":true}'),
      });
      expect(unnamedHookResp.ok).toBe(true);
      expect(deliveredTitles).toContain("webhook.unnamed_ping:webhook.unnamed_ping");

      expect(yield* bus.hasWebhookSource(EventSourceId.make("evtsrc:missing"))).toBe(false);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "defers delivery until executor registration, deduplicates partial retries, and enforces dispatch-time scope/ceiling guards",
  () => {
    const awaitedByThread = new Map<string, Set<string>>();
    return Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const sql = yield* BotDatabase.BotDatabase;
      const botA = BotId.make("bot:a");
      const botB = BotId.make("bot:b");
      const threadA = ThreadId.make("thread:owned-a");
      const threadC = ThreadId.make("thread:owned-c");
      const foreignThread = ThreadId.make("thread:foreign-z");
      const nowIso = DateTime.formatIso(yield* DateTime.now);

      yield* sql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, runtime_mode, created_at, updated_at)
        VALUES
          (${botA}, 'bota', 'Bot A', '{"instanceId":"codex","model":"gpt-6.1-sol"}', 'approval-required', ${nowIso}, ${nowIso}),
          (${botB}, 'botb', 'Bot B', '{"instanceId":"codex","model":"gpt-6.1-sol"}', 'full-access', ${nowIso}, ${nowIso})
      `;
      yield* sql`
        INSERT INTO bot_thread_assignments (thread_id, bot_id, assigned_at)
        VALUES
          (${threadA}, ${botA}, ${nowIso}),
          (${threadC}, ${botA}, ${nowIso})
      `;

      // Cross-thread bot listener from threadA targeting threadC MUST be rejected!
      const crossThreadErr = yield* bus
        .upsertListener({
          name: "cross-thread",
          owner: { kind: "bot", botId: botA },
          scope: { kind: "thread", threadId: threadA },
          eventTypePattern: "custom.*",
          action: { kind: "thread_wake", threadId: threadC },
        })
        .pipe(Effect.flip);
      expect(crossThreadErr.message).toContain("different thread");

      // Bot listener targeting an unowned thread MUST be rejected!
      const unownedThreadErr = yield* bus
        .upsertListener({
          name: "unowned-thread",
          owner: { kind: "bot", botId: botA },
          scope: { kind: "global" },
          eventTypePattern: "custom.*",
          action: { kind: "thread_interrupt", threadId: foreignThread },
        })
        .pipe(Effect.flip);
      expect(unownedThreadErr.message).toContain("owned by that bot");

      // Create two listeners before registering executor: one succeeds immediately, one fails once then succeeds.
      const l1 = (yield* bus.upsertListener({
        name: "listener-ok",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "bot", botId: botA },
        eventTypePattern: "startup.*",
        once: false,
        action: { kind: "bot_inbox", botId: botA, urgency: "when_idle" },
        runtimeModeCeiling: "approval-required",
      })).listener;
      const l2 = (yield* bus.upsertListener({
        name: "listener-flaky",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "bot", botId: botA },
        eventTypePattern: "startup.*",
        once: true,
        action: { kind: "bot_inbox", botId: botA, urgency: "silent" },
        runtimeModeCeiling: "approval-required",
      })).listener;

      // Updating listener with a different owner MUST fail!
      const ownerChangeErr = yield* bus
        .upsertListener({
          id: l1.id,
          name: "hijack",
          owner: { kind: "bot", botId: botB },
          scope: { kind: "bot", botId: botB },
          eventTypePattern: "startup.*",
          action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
        })
        .pipe(Effect.flip);
      expect(ownerChangeErr.message).toContain("owner");

      // Emit BEFORE registering executor: event stays pending even if runDueWork runs!
      const preStartup = (yield* bus.emit({
        eventType: "startup.check",
        scope: { kind: "bot", botId: botA },
        title: "Queued before executor",
      })).event;
      expect(preStartup.status).toBe("pending");
      yield* bus.runDueWork();
      expect(yield* bus.listUpcomingForScope({ kind: "bot", botId: botA })).toHaveLength(1);

      const calls: Array<string> = [];
      let flakyAttempts = 0;
      yield* bus.registerActionExecutor(({ listener }) =>
        Effect.sync(() => {
          calls.push(listener.id);
          if (listener.id === l2.id) {
            flakyAttempts += 1;
            return flakyAttempts >= 2 ? ("handled" as const) : ("retry" as const);
          }
          return "handled" as const;
        }),
      );

      // Advance past initial 30s retry backoff, then concurrent sweeps retry ONLY l2 (never re-firing l1) strictly once!
      yield* TestClock.adjust(Duration.seconds(35));
      yield* Effect.all([bus.runDueWork(), bus.runDueWork()], { concurrency: "unbounded" });
      expect(calls).toEqual([l1.id, l2.id, l2.id]);
      expect(yield* bus.listUpcomingForScope({ kind: "bot", botId: botA })).toHaveLength(0);

      // Updating l1 without re-sending runtimeModeCeiling MUST preserve 'approval-required' (no silent escalation)!
      const updatedL1 = (yield* bus.upsertListener({
        id: l1.id,
        name: "listener-ok-renamed",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "bot", botId: botA },
        eventTypePattern: "startup.*",
        action: { kind: "bot_inbox", botId: botA, urgency: "when_idle" },
      })).listener;
      expect(updatedL1.runtimeModeCeiling).toBe("approval-required");

      // Raise botA runtime_mode above l1's ceiling ('approval-required') -> dispatch MUST block execution!
      yield* sql`UPDATE bots SET runtime_mode = 'full-access' WHERE bot_id = ${botA}`;
      const callsBeforeEscalation = calls.length;
      yield* bus.emit({
        eventType: "startup.after-escalation",
        scope: { kind: "bot", botId: botA },
        title: "Blocked by ceiling",
      });
      expect(calls.length).toBe(callsBeforeEscalation);

      // Non-evtsrc: webhook source IDs MUST be rejected!
      const badWebhookId = yield* bus
        .upsertSource({
          id: EventSourceId.make("custom:hook"),
          name: "Bad Hook",
          scope: { kind: "bot", botId: botB },
          config: { kind: "webhook", eventType: "webhook.bad" },
        })
        .pipe(Effect.flip);
      expect(badWebhookId.message).toContain("evtsrc:");

      // Signed webhook + maxDeliveryAgeMinutes + relayDeliveryId dedup + payload method/body preservation.
      const signed = yield* bus.upsertSource({
        name: "Signed Hook",
        scope: { kind: "bot", botId: botB },
        config: {
          kind: "webhook",
          eventType: "webhook.signed",
          maxDeliveryAgeMinutes: 5,
          signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
        },
        webhookSigningSecret: "top-secret-key",
      });
      expect(signed.webhookSigningSecret).toBe("top-secret-key");
      const token = tokenFromWebhookUrl(signed.webhookUrl);
      const rawBody = new TextEncoder().encode('{"method":"SPOOF","body":"SPOOF","ok":true}');

      // Missing signature -> 401
      const noSig = yield* bus.handleWebhook({
        sourceId: signed.source.id,
        token,
        method: "POST",
        headers: {},
        rawBody,
      });
      expect(noSig.ok).toBe(false);
      if (!noSig.ok) expect(noSig.status).toBe(401);

      // Stale relayReceivedAt (>5m) with valid signature -> 410
      const oldReceivedAt = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, Duration.minutes(10)),
      );
      const { createHmac } = yield* Effect.promise(() => import("node:crypto"));
      const validSig = `sha256=${createHmac("sha256", "top-secret-key").update(rawBody).digest("hex")}`;
      const stale = yield* bus.handleWebhook({
        sourceId: signed.source.id,
        token,
        method: "POST",
        headers: { "x-hub-signature-256": validSig },
        rawBody,
        relayReceivedAt: oldReceivedAt,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.status).toBe(410);

      // Fresh valid signature -> 202, preserves real method + body, and deduplicates retried relayDeliveryId!
      const capturedPayloads: Array<Record<string, unknown>> = [];
      yield* bus.upsertListener({
        name: "signed-listener",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "bot", botId: botB },
        sourceId: signed.source.id,
        eventTypePattern: "webhook.signed",
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });
      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          capturedPayloads.push(event.payload);
          return "handled" as const;
        }),
      );
      const [fresh, dup] = yield* Effect.all(
        [
          bus.handleWebhook({
            sourceId: signed.source.id,
            token,
            method: "POST",
            headers: { "x-hub-signature-256": validSig },
            rawBody,
            relayDeliveryId: "relay-dup-1",
            relayReceivedAt: DateTime.formatIso(yield* DateTime.now),
          }),
          bus.handleWebhook({
            sourceId: signed.source.id,
            token,
            method: "POST",
            headers: { "x-hub-signature-256": validSig },
            rawBody,
            relayDeliveryId: "relay-dup-1",
            relayReceivedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(fresh.ok).toBe(true);
      expect(dup.ok).toBe(true);
      if (fresh.ok && dup.ok) {
        expect(dup.eventId).toBe(fresh.eventId);
      }
      expect(capturedPayloads).toHaveLength(1);
      expect(capturedPayloads[0]?.method).toBe("POST");
      expect(capturedPayloads[0]?.body).toEqual({ method: "SPOOF", body: "SPOOF", ok: true });

      // Mismatched source scope vs listener scope MUST be rejected!
      const mismatchedScopeErr = yield* bus
        .upsertListener({
          name: "mismatched-source-scope",
          owner: { kind: "bot", botId: botB },
          scope: { kind: "global" },
          sourceId: signed.source.id,
          eventTypePattern: "webhook.*",
          action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
        })
        .pipe(Effect.flip);
      expect(mismatchedScopeErr.message).toContain("scope must match");

      // bot_dream enforces runtimeModeCeiling just like bot_inbox!
      const dreamCeilingErr = yield* bus
        .upsertListener({
          name: "dream-above-ceiling",
          owner: { kind: "bot", botId: botA },
          scope: { kind: "bot", botId: botA },
          eventTypePattern: "timer.dream",
          action: { kind: "bot_dream", botId: botA },
          runtimeModeCeiling: "approval-required",
        })
        .pipe(Effect.flip);
      expect(dreamCeilingErr.message).toContain("ceiling");

      // "ignored" outcome does NOT disable a once:true listener, and permanently failing events cap at 5 attempts ('failed')!
      let ignoredCalls = 0;
      let handledCalls = 0;
      yield* bus.upsertListener({
        name: "once-with-ignore",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "bot", botId: botB },
        eventTypePattern: "ignore.test",
        once: true,
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });
      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          if (event.title === "spoof") {
            ignoredCalls += 1;
            return "ignored" as const;
          }
          if (event.title === "always-fail") {
            return "retry" as const;
          }
          handledCalls += 1;
          return "handled" as const;
        }),
      );
      yield* bus.emit({
        eventType: "ignore.test",
        scope: { kind: "bot", botId: botB },
        title: "spoof",
      });
      yield* bus.emit({
        eventType: "ignore.test",
        scope: { kind: "bot", botId: botB },
        title: "real",
      });
      expect(ignoredCalls).toBe(1);
      expect(handledCalls).toBe(1);

      // Permanent failure transitions to 'failed' after bounded attempts instead of starving queue.
      yield* bus.upsertListener({
        name: "fail-forever",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "bot", botId: botB },
        eventTypePattern: "fail.test",
        once: false,
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });
      const failingEvt = (yield* bus.emit({
        eventType: "fail.test",
        scope: { kind: "bot", botId: botB },
        title: "always-fail",
      })).event;
      expect(failingEvt.status).toBe("pending");
      for (const waitMinutes of [1, 2, 4, 8]) {
        yield* TestClock.adjust(Duration.minutes(waitMinutes));
        yield* bus.runDueWork();
      }
      const statusRow = yield* sql<{ readonly status: string }>`
        SELECT status FROM event_stream WHERE event_id = ${failingEvt.id}
      `;
      expect(statusRow[0]?.status).toBe("failed");

      // Source scope change while bound by listeners MUST fail, and non-existent target bot MUST fail.
      const scopeChangeErr = yield* bus
        .upsertSource({
          id: signed.source.id,
          name: "Signed Hook Moved",
          scope: { kind: "global" },
          config: { kind: "webhook", eventType: "webhook.signed" },
        })
        .pipe(Effect.flip);
      expect(scopeChangeErr.message).toContain("listeners are bound");

      // Ownership-checked cancellation: botB cannot cancel botA's channel timer, and cannot cancel source-backed events.
      const futureAt = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.hours(1)),
      );
      const roomTimer = (yield* bus.emit({
        eventType: "timer.channel_check",
        scope: { kind: "channel", roomId: BotRoomId.make("room:shared") },
        title: "Bot A reminder",
        deliverAt: futureAt,
        createdByBotId: botA,
      })).event;
      const otherCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: roomTimer.id,
        owner: { kind: "bot", botId: botB },
      });
      expect(otherCancel.cancelled).toBe(false);
      const ownCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: roomTimer.id,
        owner: { kind: "bot", botId: botA },
      });
      expect(ownCancel.cancelled).toBe(true);

      // Source targetBotIds audience restriction blocks non-targeted bots at registration, snapshot, & dispatch (and fails closed on source deletion).
      const targetedSource = (yield* bus.upsertSource({
        name: "Bot A Only Source",
        scope: { kind: "global" },
        targetBotIds: [botA],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "targeted.tick" },
      })).source;
      expect(targetedSource.targetBotIds).toEqual([botA]);
      const botBSnap = yield* bus.snapshot({ botId: botB });
      expect(botBSnap.sources.some((s) => s.id === targetedSource.id)).toBe(false);
      const deniedTargetErr = yield* bus
        .upsertListener({
          name: "bot-b-sub-to-bot-a-source",
          owner: { kind: "bot", botId: botB },
          scope: { kind: "global" },
          sourceId: targetedSource.id,
          eventTypePattern: "targeted.*",
          action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
        })
        .pipe(Effect.flip);
      expect(deniedTargetErr.message).toContain("does not publish to that bot");
      // "Specific bots" sources must NEVER publish directly to a shared channel, even if a targeted bot is a member.
      yield* sql`
        INSERT OR IGNORE INTO bot_rooms (room_id, slug, name, lead_bot_id, created_at, updated_at)
        VALUES ('room:shared', 'shared', 'Shared', ${botA}, ${nowIso}, ${nowIso})
      `;
      const deniedRoomTargetErr = yield* bus
        .upsertListener({
          name: "room-sub-to-bot-a-only-source",
          owner: { kind: "room", roomId: BotRoomId.make("room:shared") },
          scope: { kind: "global" },
          sourceId: targetedSource.id,
          eventTypePattern: "targeted.*",
          action: { kind: "room_message", roomId: BotRoomId.make("room:shared") },
        })
        .pipe(Effect.flip);
      expect(deniedRoomTargetErr.message).toContain("cannot post directly to a channel");
      // snapshot({ threadId }) hides targetBotIds-restricted global sources from unowned threads.
      const unownedThreadSnap = yield* bus.snapshot({
        threadId: ThreadId.make("thread:unowned-viewer"),
      });
      expect(unownedThreadSnap.sources.some((s) => s.id === targetedSource.id)).toBe(false);

      // Pending event from targetedSource is hidden from botB snapshot and cancelled on deleteSource (never fails open).
      yield* bus.upsertListener({
        name: "bot-b-wildcard-targeted",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "global" },
        sourceId: null,
        eventTypePattern: "targeted.*",
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });
      const pendingTargeted = (yield* bus.emit({
        sourceId: targetedSource.id,
        eventType: "targeted.tick",
        scope: { kind: "global" },
        title: "Secret for Bot A",
        deliverAt: futureAt,
      })).event;
      expect(
        (yield* bus.snapshot({ botId: botB })).upcomingEvents.some(
          (e) => e.id === pendingTargeted.id,
        ),
      ).toBe(false);
      expect(
        (yield* bus.snapshot({ botId: botA })).upcomingEvents.some(
          (e) => e.id === pendingTargeted.id,
        ),
      ).toBe(true);
      yield* bus.deleteSource({ sourceId: targetedSource.id });
      const afterDeleteTarget = yield* bus.snapshot();
      expect(afterDeleteTarget.upcomingEvents.some((e) => e.id === pendingTargeted.id)).toBe(false);

      // cleanupScope({ kind: "bot" }) prunes deleted bot from targetBotIds and disables orphaned single-bot sources fail-closed.
      const sharedTargetSource = (yield* bus.upsertSource({
        name: "Shared Targeted Source",
        scope: { kind: "global" },
        targetBotIds: [botA, botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "shared.tick" },
      })).source;
      const singleBotSource = (yield* bus.upsertSource({
        name: "Single Bot Source",
        scope: { kind: "global" },
        targetBotIds: [botA],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "single.tick" },
      })).source;
      yield* bus.cleanupScope({ kind: "bot", botId: botA });
      const prunedShared = yield* bus.getSource(sharedTargetSource.id);
      expect(prunedShared?.targetBotIds).toEqual([botB]);
      expect(prunedShared?.enabled).toBe(true);
      const disabledSingle = yield* bus.getSource(singleBotSource.id);
      expect(disabledSingle?.enabled).toBe(false);
      expect(disabledSingle?.targetBotIds).toEqual([]);

      // Thread event listener awaiting persists scheduledTaskWait and releases it on fire, disable-via-upsert, and cascading source delete.
      const waitThread = ThreadId.make("thread:wait-owner");
      const otherThread = ThreadId.make("thread:wait-other");
      const waitSource = (yield* bus.upsertSource({
        name: "Wait Source",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "deploy.done" },
      })).source;
      const threadLis = (yield* bus.upsertListener({
        name: "wait-for-deploy",
        owner: { kind: "thread", threadId: waitThread },
        scope: { kind: "global" },
        sourceId: waitSource.id,
        eventTypePattern: "deploy.done",
        once: true,
        action: { kind: "thread_wake", threadId: waitThread },
      })).listener;
      const waitRes = yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [threadLis.id, "evtlis:nonexistent"],
        awaited: true,
      });
      expect(waitRes.matched).toEqual([threadLis.id]);
      expect(waitRes.unmatched).toEqual(["evtlis:nonexistent"]);
      expect(awaitedByThread.get(waitThread)?.has(threadLis.id)).toBe(true);
      const wrongOwnerWait = yield* bus.awaitListeners({
        threadId: otherThread,
        listenerIds: [threadLis.id],
        awaited: true,
      });
      expect(wrongOwnerWait.matched).toEqual([]);
      expect(wrongOwnerWait.unmatched).toEqual([threadLis.id]);

      // Disabling via upsertListener releases the thread wait.
      yield* bus.upsertListener({
        id: threadLis.id,
        name: threadLis.name,
        enabled: false,
        owner: threadLis.owner,
        scope: threadLis.scope,
        sourceId: threadLis.sourceId,
        eventTypePattern: threadLis.eventTypePattern,
        action: threadLis.action,
      });
      expect(awaitedByThread.get(waitThread)?.has(threadLis.id)).toBe(false);

      // Re-enabling, re-awaiting, and deleting the source releases the thread wait before cascade delete.
      yield* bus.setListenerEnabled({ listenerId: threadLis.id, enabled: true });
      yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [threadLis.id],
        awaited: true,
      });
      expect(awaitedByThread.get(waitThread)?.has(threadLis.id)).toBe(true);
      yield* bus.deleteSource({ sourceId: waitSource.id });
      expect(awaitedByThread.get(waitThread)?.has(threadLis.id)).toBe(false);

      // Retargeting a source after enqueue MUST NOT expose the older pending event to newly added bots,
      // and narrowing a source's audience disables incompatible listeners and releases stranded waits.
      const retargetSource = (yield* bus.upsertSource({
        name: "Retarget Source",
        scope: { kind: "global" },
        targetBotIds: [botA],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "retarget.alert" },
      })).source;
      const deliveredToBots: Array<string> = [];
      let failBotAOnce = true;
      yield* bus.registerActionExecutor(({ listener }) =>
        Effect.sync(() => {
          if (listener.owner.kind === "bot" && listener.owner.botId === botA && failBotAOnce) {
            failBotAOnce = false;
            return "retry" as const;
          }
          if (listener.owner.kind === "bot") {
            deliveredToBots.push(listener.owner.botId);
          }
          return "handled" as const;
        }),
      );
      yield* bus.upsertListener({
        name: "botA-retarget",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "global" },
        sourceId: retargetSource.id,
        eventTypePattern: "retarget.*",
        action: { kind: "bot_inbox", botId: botA, urgency: "silent" },
      });
      yield* bus.emit({
        sourceId: retargetSource.id,
        eventType: "retarget.alert",
        scope: { kind: "global" },
        title: "Private to botA at emit time",
      });
      // Retarget source from botA -> botB before the retry sweep, and subscribe botB.
      yield* bus.upsertSource({
        id: retargetSource.id,
        name: retargetSource.name,
        scope: { kind: "global" },
        targetBotIds: [botB],
        config: retargetSource.config,
      });
      yield* bus.upsertListener({
        name: "botB-retarget",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "global" },
        sourceId: retargetSource.id,
        eventTypePattern: "retarget.*",
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });
      yield* TestClock.adjust(Duration.seconds(35));
      yield* bus.runDueWork();
      expect(deliveredToBots).toEqual([]);

      // Narrowing an unrestricted source to [botA] releases a waiting unassigned thread listener,
      // and neither setListenerEnabled nor awaitListeners can revive or await an ineligible listener.
      const narrowSource = (yield* bus.upsertSource({
        name: "Narrow Source",
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "narrow.tick" },
      })).source;
      const narrowThreadLis = (yield* bus.upsertListener({
        name: "wait-narrow",
        owner: { kind: "thread", threadId: waitThread },
        scope: { kind: "global" },
        sourceId: narrowSource.id,
        eventTypePattern: "narrow.tick",
        once: true,
        action: { kind: "thread_wake", threadId: waitThread },
      })).listener;
      yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [narrowThreadLis.id],
        awaited: true,
      });
      expect(awaitedByThread.get(waitThread)?.has(narrowThreadLis.id)).toBe(true);
      yield* bus.upsertSource({
        id: narrowSource.id,
        name: narrowSource.name,
        scope: { kind: "global" },
        targetBotIds: [botA],
        config: narrowSource.config,
      });
      expect(awaitedByThread.get(waitThread)?.has(narrowThreadLis.id)).toBe(false);
      const reviveErr = yield* bus
        .setListenerEnabled({ listenerId: narrowThreadLis.id, enabled: true })
        .pipe(Effect.flip);
      expect(reviveErr.message).toContain("does not publish to that thread");
      const ineligibleAwait = yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [narrowThreadLis.id],
        awaited: true,
      });
      expect(ineligibleAwait.matched).toEqual([]);
      expect(ineligibleAwait.unmatched).toEqual([narrowThreadLis.id]);

      // Public upsertSource rejects thread-kind sources and rejects overwriting managed thread sources;
      // ensureThreadSource rejects stale bot owners when bot_thread_assignments disagrees.
      const ownedThread = ThreadId.make("thread:managed-src");
      const ownedNowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_thread_assignments (thread_id, bot_id, assigned_at)
        VALUES (${ownedThread}, ${botA}, ${ownedNowIso})
      `;
      const managedThreadSrc = yield* bus.ensureThreadSource({
        threadId: ownedThread,
        botId: botA,
        title: "Managed Worker",
      });
      const publicCreateThreadSrcErr = yield* bus
        .upsertSource({
          name: "Spoofed Thread Source",
          scope: { kind: "global" },
          config: { kind: "thread", threadId: ownedThread, eventType: "thread.update" },
        })
        .pipe(Effect.flip);
      expect(publicCreateThreadSrcErr.message).toContain("managed automatically");
      const publicMutateThreadSrcErr = yield* bus
        .upsertSource({
          id: managedThreadSrc.id,
          name: "Hijacked Thread Source",
          scope: { kind: "global" },
          config: { kind: "timer_interval", everyMs: 60_000, eventType: "hijack.tick" },
        })
        .pipe(Effect.flip);
      expect(publicMutateThreadSrcErr.message).toContain("cannot be modified directly");
      const staleOwnerErr = yield* bus
        .ensureThreadSource({
          threadId: ownedThread,
          botId: botB,
          title: "Stale Reversion",
        })
        .pipe(Effect.flip);
      expect(staleOwnerErr.message).toContain("no longer matches");

      // Multi-bot source pruning on bot deletion disables & releases waits for the deleted bot's thread listeners.
      const multiTargetSrc = (yield* bus.upsertSource({
        name: "Multi Target Source",
        scope: { kind: "global" },
        targetBotIds: [botA, botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "multi.tick" },
      })).source;
      const ownedThreadWaitLis = (yield* bus.upsertListener({
        name: "owned-thread-multi-wait",
        owner: { kind: "thread", threadId: ownedThread },
        scope: { kind: "global" },
        sourceId: multiTargetSrc.id,
        eventTypePattern: "multi.tick",
        once: true,
        action: { kind: "thread_wake", threadId: ownedThread },
      })).listener;
      yield* bus.awaitListeners({
        threadId: ownedThread,
        listenerIds: [ownedThreadWaitLis.id],
        awaited: true,
      });
      expect(awaitedByThread.get(ownedThread)?.has(ownedThreadWaitLis.id)).toBe(true);
      yield* bus.cleanupScope({ kind: "bot", botId: botA });
      expect(awaitedByThread.get(ownedThread)?.has(ownedThreadWaitLis.id)).toBe(false);
      expect(
        (yield* bus.snapshot({ threadId: ownedThread })).listeners.find(
          (l) => l.id === ownedThreadWaitLis.id,
        )?.enabled,
      ).toBe(false);

      // Deleting the sole target bot leaves targetBotIds=[] (orphaned) and blocks blind re-enable.
      const orphanSource = (yield* bus.upsertSource({
        name: "Single Bot Only",
        scope: { kind: "global" },
        targetBotIds: [botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "orphan.tick" },
      })).source;
      yield* bus.cleanupScope({ kind: "bot", botId: botB });
      const orphanedAfterDelete = yield* bus.getSource(orphanSource.id);
      expect(orphanedAfterDelete?.enabled).toBe(false);
      expect(orphanedAfterDelete?.targetBotIds).toEqual([]);
      const reenableErr = yield* bus
        .setSourceEnabled({ sourceId: orphanSource.id, enabled: true })
        .pipe(Effect.flip);
      expect(reenableErr.message).toContain("no active target bots");
    }).pipe(Effect.provide(makeTestLayer({ awaitedByThread })));
  },
);

it.effect(
  "re-checks live source audience before each listener during a multi-listener dispatch",
  () => {
    const firstEntered = Deferred.makeUnsafe<void>();
    const resumeFirst = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      const sql = yield* BotDatabase.BotDatabase;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const botA = BotId.make("bot:live-a");
      const botB = BotId.make("bot:live-b");
      yield* sql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
        VALUES (${botA}, 'live-a', 'Live A', '{"instanceId":"codex","model":"gpt-6.1-sol"}', ${nowIso}, ${nowIso}),
               (${botB}, 'live-b', 'Live B', '{"instanceId":"codex","model":"gpt-6.1-sol"}', ${nowIso}, ${nowIso})
      `;
      const source = (yield* bus.upsertSource({
        name: "Live Audience Source",
        scope: { kind: "global" },
        targetBotIds: [botA, botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "live.alert" },
      })).source;
      yield* bus.upsertListener({
        name: "listener-a",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "global" },
        sourceId: source.id,
        eventTypePattern: "live.alert",
        action: { kind: "bot_inbox", botId: botA, urgency: "silent" },
      });
      yield* bus.upsertListener({
        name: "listener-b",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "global" },
        sourceId: source.id,
        eventTypePattern: "live.alert",
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      });

      const delivered: Array<string> = [];
      let pausedFirst = false;
      yield* bus.registerActionExecutor(({ listener }) =>
        Effect.gen(function* () {
          if (listener.owner.kind === "bot") {
            delivered.push(listener.owner.botId);
          }
          if (!pausedFirst) {
            pausedFirst = true;
            yield* Deferred.succeed(firstEntered, undefined);
            yield* Deferred.await(resumeFirst);
          }
          return "handled" as const;
        }),
      );

      const emitFiber = yield* Effect.forkChild(
        bus.emit({
          sourceId: source.id,
          eventType: "live.alert",
          scope: { kind: "global" },
          title: "Mid-dispatch narrow test",
        }),
      );
      yield* Deferred.await(firstEntered);
      // Narrow source to only whichever bot ran first so the second listener must NOT receive delivery.
      const firstBot = delivered[0] as BotId;
      yield* bus.upsertSource({
        id: source.id,
        name: source.name,
        scope: { kind: "global" },
        targetBotIds: [firstBot],
        config: source.config,
      });
      yield* Deferred.succeed(resumeFirst, undefined);
      yield* Fiber.join(emitFiber);

      expect(delivered).toEqual([firstBot]);

      // Rebinding a listener mid-dispatch prevents its stale binding from executing.
      const rebindSourceA = (yield* bus.upsertSource({
        name: "Rebind Source A",
        scope: { kind: "global" },
        targetBotIds: [botA, botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "rebind.alert" },
      })).source;
      const rebindSourceB = (yield* bus.upsertSource({
        name: "Rebind Source B",
        scope: { kind: "global" },
        targetBotIds: [botA, botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "rebind.other" },
      })).source;
      const rebindLisA = (yield* bus.upsertListener({
        name: "rebind-a",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "global" },
        sourceId: rebindSourceA.id,
        eventTypePattern: "rebind.alert",
        action: { kind: "bot_inbox", botId: botA, urgency: "silent" },
      })).listener;
      const rebindLisB = (yield* bus.upsertListener({
        name: "rebind-b",
        owner: { kind: "bot", botId: botB },
        scope: { kind: "global" },
        sourceId: rebindSourceA.id,
        eventTypePattern: "rebind.alert",
        action: { kind: "bot_inbox", botId: botB, urgency: "silent" },
      })).listener;
      const rebindEntered = Deferred.makeUnsafe<void>();
      const rebindResume = Deferred.makeUnsafe<void>();
      const rebindDelivered: Array<string> = [];
      let pausedRebind = false;
      yield* bus.registerActionExecutor(({ listener }) =>
        Effect.gen(function* () {
          rebindDelivered.push(listener.id);
          if (!pausedRebind) {
            pausedRebind = true;
            yield* Deferred.succeed(rebindEntered, undefined);
            yield* Deferred.await(rebindResume);
          }
          return "handled" as const;
        }),
      );
      const rebindFiber = yield* Effect.forkChild(
        bus.emit({
          sourceId: rebindSourceA.id,
          eventType: "rebind.alert",
          scope: { kind: "global" },
          title: "Mid-dispatch rebind test",
        }),
      );
      yield* Deferred.await(rebindEntered);
      const secondLis = rebindDelivered[0] === rebindLisA.id ? rebindLisB : rebindLisA;
      yield* bus.upsertListener({
        id: secondLis.id,
        name: secondLis.name,
        owner: secondLis.owner,
        scope: secondLis.scope,
        sourceId: rebindSourceB.id,
        eventTypePattern: "rebind.other",
        action: secondLis.action,
      });
      yield* Deferred.succeed(rebindResume, undefined);
      yield* Fiber.join(rebindFiber);
      expect(rebindDelivered).toHaveLength(1);

      // Recurring thread wait releases on a silent outcome, and awaitListeners rejects paused sources.
      const awaitedByThread = new Map<string, Set<string>>();
      const waitThread = ThreadId.make("thread:recurring-silent");
      const pausedSrc = (yield* bus.upsertSource({
        name: "Paused Feed",
        enabled: false,
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "paused.tick" },
      })).source;
      const pausedWaitLis = (yield* bus.upsertListener({
        name: "wait-paused",
        owner: { kind: "thread", threadId: waitThread },
        scope: { kind: "global" },
        sourceId: pausedSrc.id,
        eventTypePattern: "paused.tick",
        once: true,
        action: { kind: "thread_wake", threadId: waitThread },
      })).listener;
      const pausedAwaitRes = yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [pausedWaitLis.id],
        awaited: true,
      });
      expect(pausedAwaitRes.matched).toEqual([]);
      expect(pausedAwaitRes.unmatched).toEqual([pausedWaitLis.id]);
      expect(awaitedByThread.size).toBe(0);

      // snapshot({ botId }) paginates past >60 earlier pending events restricted to another bot.
      const botAOnlySrc = (yield* bus.upsertSource({
        name: "Bot A Flood",
        scope: { kind: "global" },
        targetBotIds: [botA],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "flood.a" },
      })).source;
      const botBOnlySrc = (yield* bus.upsertSource({
        name: "Bot B Hidden",
        scope: { kind: "global" },
        targetBotIds: [botB],
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "flood.b" },
      })).source;
      const futureIso = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const laterIso = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 2 }));
      for (let i = 0; i < 65; i++) {
        yield* bus.emit({
          sourceId: botAOnlySrc.id,
          eventType: "flood.a",
          scope: { kind: "global" },
          title: `Flood A ${i}`,
          deliverAt: futureIso,
        });
      }
      yield* bus.emit({
        sourceId: botBOnlySrc.id,
        eventType: "flood.b",
        scope: { kind: "global" },
        title: "Expected B event after flood",
        deliverAt: laterIso,
      });
      const botBSnap = yield* bus.snapshot({ botId: botB });
      expect(
        botBSnap.upcomingEvents.some((evt) => evt.title === "Expected B event after flood"),
      ).toBe(true);
    }).pipe(Effect.provide(makeTestLayer()));
  },
);

it.effect(
  "reconciles awaitListeners when a one-shot listener fires concurrently during registration",
  () => {
    const awaitedByThread = new Map<string, Set<string>>();
    const enteredLookup = Deferred.makeUnsafe<void>();
    const resumeLookup = Deferred.makeUnsafe<void>();
    let pauseNextLookup = false;
    return Effect.gen(function* () {
      const bus = yield* EventBusService.EventBusService;
      yield* bus.registerActionExecutor(() => Effect.succeed("handled" as const));
      const raceThread = ThreadId.make("thread:race-wait");
      const onceListener = (yield* bus.upsertListener({
        name: "race-once",
        owner: { kind: "thread", threadId: raceThread },
        scope: { kind: "global" },
        eventTypePattern: "race.done",
        once: true,
        action: { kind: "thread_wake", threadId: raceThread },
      })).listener;

      pauseNextLookup = true;
      const waitFiber = yield* Effect.forkChild(
        bus.awaitListeners({
          threadId: raceThread,
          listenerIds: [onceListener.id],
          awaited: true,
        }),
      );
      yield* Deferred.await(enteredLookup);

      // Fire the matching one-shot event while awaitListeners is paused before writing wait state.
      yield* bus.emit({
        eventType: "race.done",
        scope: { kind: "global" },
        title: "Race finished",
      });
      yield* Deferred.succeed(resumeLookup, undefined);

      const res = yield* Fiber.join(waitFiber);
      expect(res.matched).toEqual([]);
      expect(awaitedByThread.get(raceThread)?.has(onceListener.id) ?? false).toBe(false);
    }).pipe(
      Effect.provide(
        makeTestLayer({
          awaitedByThread,
          onGetThreadRecords: () =>
            Effect.gen(function* () {
              if (!pauseNextLookup) return;
              pauseNextLookup = false;
              yield* Deferred.succeed(enteredLookup, undefined);
              yield* Deferred.await(resumeLookup);
            }),
        }),
      ),
    );
  },
);
