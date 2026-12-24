import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  BotRoomId,
  EnvironmentId,
  EventBusSnapshot,
  EventListenerId,
  EventSourceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "./BotDatabase.ts";
import * as EventBusService from "./EventBusService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { makeEventBusTestLayer, tokenFromWebhookUrl, userEventBus } from "./EventBusTestkit.ts";

const encodeEventBusSnapshot = Schema.encodeEffect(EventBusSnapshot);

it.effect(
  "enforces structural scope isolation: thread C cannot listen to or receive thread A's local events",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const threadA = ThreadId.make("thread:a");
      const threadC = ThreadId.make("thread:c");

      // Thread C attempts to register a listener targeting thread A's local scope -> structurally rejected!
      const forbidden = yield* bus
        .listenForWake(threadC, "snoop-thread-a", "*", {
          scope: { kind: "thread", threadId: threadA },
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

      yield* bus.listenForWake(threadA, "listener-a", "delegate.*", {
        scope: { kind: "thread", threadId: threadA },
      });
      yield* bus.listenForWake(threadC, "listener-c-local", "*", {
        scope: { kind: "thread", threadId: threadC },
      });
      yield* bus.listenForWake(threadC, "listener-c-global", "delegate.*");

      // Emit a thread-local event on thread A: ONLY listener-a fires, NEVER thread C!
      yield* bus.emit({
        eventType: "delegate.completed",
        scope: { kind: "thread", threadId: threadA },
        title: "Delegate finished",
        payload: { result: "ok" },
      });

      expect(deliveries).toEqual([{ eventType: "delegate.completed", listenerName: "listener-a" }]);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "delivers one-shot future timer events once when deliverAt arrives and supports cancellation",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const threadA = ThreadId.make("thread:timer-a");
      const fired: Array<string> = [];

      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          fired.push(event.title);
          return "handled" as const;
        }),
      );

      yield* bus.listenForWake(threadA, "timer-listener", "timer.once", {
        scope: { kind: "thread", threadId: threadA },
        once: true,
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
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "retries failed thread_interrupt deliveries on subsequent sweeps instead of dropping deadlines",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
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
      yield* bus.emit(
        {
          eventType: "thread.lifetime_expired",
          scope: { kind: "thread", threadId },
          title: "Deadline reached",
          deliverAt: DateTime.formatIso(dueIn5m),
        },
        { authority: { kind: "system" } },
      );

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
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "authenticates webhook sources, rotates tokens, and routes matching MCP push notifications",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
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
      expect(deliveredTitles).toEqual(["webhook.deploy:"]);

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

      const mcpSource = yield* bus.globalSource("Linear Push", {
        kind: "mcp_push",
        serverId: "linear",
        methodPattern: "notifications/*",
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
      expect(hb.source.scope.kind).toBe("global");
      expect(hb.listener.action.kind).toBe("bot_inbox");
      expect(dream.source.config.kind).toBe("timer_fixed_time");
      expect(dream.listener.action.kind).toBe("bot_dream");

      yield* sql`INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
        SELECT 'bot:second', 'second', 'Second', model_selection_json, created_at, updated_at FROM bots WHERE bot_id = ${botId}`;
      yield* TestClock.adjust(Duration.minutes(12));
      const second = yield* bus.attachHeartbeatPreset({
        botId: BotId.make("bot:second"),
        everyMinutes: 15,
      });
      expect(second.source.nextFireAt).toBe(hb.source.nextFireAt);
      expect(second.listener.id).not.toBe(hb.listener.id);

      yield* bus.setSourceEnabled({ sourceId: hb.source.id, enabled: false });
      const failed = yield* bus
        .attachHeartbeatPreset({ botId: BotId.make("bot:missing"), everyMinutes: 15 })
        .pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      expect((yield* bus.getSource(hb.source.id))?.enabled).toBe(false);

      // Events may be emitted without a title (unnamed events); sources remain named.
      const unnamedEvent = yield* bus.emit({
        eventType: "custom.ping",
        scope: { kind: "global" },
      });
      expect(unnamedEvent.event.title).toBe("");

      expect(yield* bus.hasWebhookSource(EventSourceId.make("evtsrc:missing"))).toBe(false);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "defers delivery until executor registration, deduplicates partial retries, and enforces dispatch-time scope/ceiling guards",
  () => {
    const awaitedByThread = new Map<string, Set<string>>();
    return Effect.gen(function* () {
      const bus = yield* userEventBus;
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
        .globalSource(
          "Signed Hook Moved",
          { kind: "webhook", eventType: "webhook.signed" },
          { id: signed.source.id },
        )
        .pipe(Effect.flip);
      expect(scopeChangeErr.message).toContain("listeners are bound");

      // Ownership-checked cancellation: botB cannot cancel botA's channel timer, and cannot cancel source-backed events.
      const futureAt = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.hours(1)),
      );
      const sharedRoomId = BotRoomId.make("room:shared");
      const nowRoom = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_rooms (room_id, slug, name, lead_bot_id, created_at, updated_at)
        VALUES (${sharedRoomId}, 'shared', 'Shared Room', ${botA}, ${nowRoom}, ${nowRoom})
      `;
      yield* sql`
        INSERT INTO bot_room_members (room_id, bot_id, joined_at)
        VALUES (${sharedRoomId}, ${botA}, ${nowRoom}), (${sharedRoomId}, ${botB}, ${nowRoom})
      `;
      const botAAuth: EventBusService.EventCallerAuthority = {
        kind: "agent",
        owner: { kind: "bot", botId: botA },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      const botBAuth: EventBusService.EventCallerAuthority = {
        kind: "agent",
        owner: { kind: "bot", botId: botB },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      const roomTimer = (yield* bus.emit(
        {
          eventType: "timer.channel_check",
          scope: { kind: "channel", roomId: sharedRoomId },
          title: "Bot A reminder",
          deliverAt: futureAt,
        },
        { authority: botAAuth },
      )).event;
      const otherCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: roomTimer.id,
        owner: { kind: "bot", botId: botB },
        authority: botBAuth,
      });
      expect(otherCancel.cancelled).toBe(false);
      const ownCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: roomTimer.id,
        owner: { kind: "bot", botId: botA },
        authority: botAAuth,
      });
      expect(ownCancel.cancelled).toBe(true);

      // Thread event listener awaiting persists scheduledTaskWait and releases it on fire, disable-via-upsert, and cascading source delete.
      const waitThread = ThreadId.make("thread:wait-owner");
      const otherThread = ThreadId.make("thread:wait-other");
      const waitSource = (yield* bus.globalSource("Wait Source", {
        kind: "timer_interval",
        everyMs: 600_000,
        eventType: "deploy.done",
      })).source;
      const threadLis = (yield* bus.listenForWake(waitThread, "wait-for-deploy", "deploy.done", {
        sourceId: waitSource.id,
        once: true,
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

      // triggerSourceNow fires an enabled source immediately onto the stream, increments fireCount,
      // and rejects paused sources.
      const triggerHits: Array<string> = [];
      yield* bus.registerActionExecutor(({ event, listener }) =>
        Effect.sync(() => {
          triggerHits.push(`${listener.id}:${event.eventType}`);
          return "handled" as const;
        }),
      );
      const triggerSrc = (yield* bus.upsertSource({
        name: "Manual Fire Timer",
        scope: { kind: "bot", botId: botA },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "timer.manual_test" },
      })).source;
      const triggerLis = (yield* bus.upsertListener({
        name: "listen-manual-fire",
        owner: { kind: "bot", botId: botA },
        scope: { kind: "bot", botId: botA },
        sourceId: triggerSrc.id,
        eventTypePattern: "timer.manual_test",
        action: { kind: "bot_inbox", botId: botA, urgency: "when_idle" },
      })).listener;
      const triggered = yield* bus.triggerSourceNow({ sourceId: triggerSrc.id });
      expect(triggered.source.fireCount).toBe(1);
      expect(triggered.event.eventType).toBe("timer.manual_test");
      expect(triggered.event.status).toBe("delivered");
      expect(triggerHits).toEqual([`${triggerLis.id}:timer.manual_test`]);

      yield* bus.setSourceEnabled({ sourceId: triggerSrc.id, enabled: false });
      const pausedTriggerErr = yield* bus
        .triggerSourceNow({ sourceId: triggerSrc.id })
        .pipe(Effect.flip);
      expect(pausedTriggerErr.message).toContain("paused");

      // Ephemeral events preserve originating bot & thread provenance derived from caller authority.
      const ephemeralRes = yield* bus.emit(
        {
          eventType: "thread.reminder",
          scope: { kind: "bot", botId: botA },
          title: "Follow up on PR",
          deliverAt: futureAt,
        },
        { authority: botAAuth },
      );
      expect(ephemeralRes.event.createdByBotId).toBe(botA);
      expect(ephemeralRes.event.createdByThreadId).toBeUndefined();
      const snapWithOrigin = yield* bus.snapshot({ botId: botA });
      const queuedOrigin = snapWithOrigin.upcomingEvents.find(
        (e) => e.id === ephemeralRes.event.id,
      );
      expect(queuedOrigin?.createdByBotId).toBe(botA);
      const threadOriginRes = yield* bus.emit(
        {
          eventType: "thread.reminder",
          scope: { kind: "thread", threadId: waitThread },
          title: "Thread self-reminder",
          deliverAt: futureAt,
        },
        {
          authority: {
            kind: "agent",
            owner: { kind: "thread", threadId: waitThread },
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        },
      );
      expect(threadOriginRes.event.createdByThreadId).toBe(waitThread);

      // editEvent reschedules, edits metadata, and pullForward dispatches immediately.
      const pulledHits: Array<string> = [];
      yield* bus.registerActionExecutor(({ event, listener }) =>
        Effect.sync(() => {
          pulledHits.push(`${listener.id}:${event.eventType}:${event.urgency}:${event.title}`);
          return "handled" as const;
        }),
      );
      const scheduledWithAction = yield* bus.emitGlobal("reminder.once", "Original reminder", {
        urgency: 4,
        deliverAt: futureAt,
        oneShotAction: {
          kind: "spawn_thread",
          title: "Standalone spawned task",
          promptTemplate: "Run check",
        },
      });
      expect(scheduledWithAction.listener?.action.kind).toBe("spawn_thread");
      const edited = yield* bus.editEvent(
        {
          eventId: scheduledWithAction.event.id,
          title: "Pulled forward reminder",
          urgency: 5,
          pullForward: true,
        },
        undefined,
        { kind: "user" },
      );
      expect(edited.event.status).toBe("delivered");
      expect(edited.event.urgency).toBe(5);
      expect(pulledHits.some((h) => h.includes("reminder.once:5:Pulled forward reminder"))).toBe(
        true,
      );

      // copyFromEventId clones a past event + its paired oneShotAction onto a new scheduled event.
      const cloned = yield* bus.emit({
        copyFromEventId: scheduledWithAction.event.id,
        deliverAt: futureAt,
      });
      expect(cloned.event.eventType).toBe("reminder.once");
      expect(cloned.event.title).toBe("Pulled forward reminder");
      expect(cloned.event.urgency).toBe(5);
      expect(cloned.listener?.action.kind).toBe("spawn_thread");
      const discard = yield* bus.emit({
        copyFromEventId: scheduledWithAction.event.id,
        deliverAt: futureAt,
      });
      const listenerId = discard.listener!.id;
      yield* bus.setListenerEnabled({ listenerId, enabled: false });
      yield* bus.editEvent({ eventId: discard.event.id, pullForward: true }, undefined, {
        kind: "user",
      });
      expect((yield* bus.getListener(listenerId))?.bufferedCount).toBe(1);
      const resumed = yield* bus.setListenerEnabled({
        listenerId,
        enabled: true,
        discardBuffered: true,
      });
      expect(resumed.listener.enabled).toBe(false);
      expect(yield* Effect.isFailure(bus.setListenerEnabled({ listenerId, enabled: true }))).toBe(
        true,
      );

      // Cancelling the cloned event also removes its paired one-shot listener cleanly.
      yield* bus.cancelEvent({ eventId: cloned.event.id });
      const afterCancelListeners = (yield* bus.snapshot()).listeners;
      expect(afterCancelListeners.some((l) => l.id === cloned.listener?.id)).toBe(false);

      // Thread-scoped recurring event sources are visible in thread snapshot and cleaned up on cleanupScope.
      const threadSrc = (yield* bus.upsertSource({
        name: "Training check-in",
        scope: { kind: "thread", threadId: waitThread },
        defaultUrgency: 4,
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.checkin" },
      })).source;
      expect(threadSrc.defaultUrgency).toBe(4);
      const threadSnapBefore = yield* bus.snapshot({ threadId: waitThread });
      expect(threadSnapBefore.sources.some((s) => s.id === threadSrc.id)).toBe(true);
      yield* bus.cleanupScope({ kind: "thread", threadId: waitThread });
      const threadSnapAfter = yield* bus.snapshot({ threadId: waitThread });
      expect(threadSnapAfter.sources.some((s) => s.id === threadSrc.id)).toBe(false);
    }).pipe(Effect.provide(makeEventBusTestLayer({ awaitedByThread })));
  },
);

it.effect(
  "re-checks live listener bindings before each listener during a multi-listener dispatch",
  () => {
    return Effect.gen(function* () {
      const bus = yield* userEventBus;
      const sql = yield* BotDatabase.BotDatabase;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const botA = BotId.make("bot:live-a");
      const botB = BotId.make("bot:live-b");
      yield* sql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
        VALUES (${botA}, 'live-a', 'Live A', '{"instanceId":"codex","model":"gpt-6.1-sol"}', ${nowIso}, ${nowIso}),
               (${botB}, 'live-b', 'Live B', '{"instanceId":"codex","model":"gpt-6.1-sol"}', ${nowIso}, ${nowIso})
      `;

      // Rebinding a listener mid-dispatch prevents its stale binding from executing.
      const rebindSourceA = (yield* bus.globalSource("Rebind Source A", {
        kind: "timer_interval",
        everyMs: 600_000,
        eventType: "rebind.alert",
      })).source;
      const rebindSourceB = (yield* bus.globalSource("Rebind Source B", {
        kind: "timer_interval",
        everyMs: 600_000,
        eventType: "rebind.other",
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
        bus.emitGlobal("rebind.alert", "Mid-dispatch rebind test", { sourceId: rebindSourceA.id }),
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

      // awaitListeners rejects paused sources.
      const waitThread = ThreadId.make("thread:recurring-silent");
      const pausedSrc = (yield* bus.globalSource(
        "Paused Feed",
        { kind: "timer_interval", everyMs: 600_000, eventType: "paused.tick" },
        { enabled: false },
      )).source;
      const pausedWaitLis = (yield* bus.listenForWake(waitThread, "wait-paused", "paused.tick", {
        sourceId: pausedSrc.id,
        once: true,
      })).listener;
      const pausedAwaitRes = yield* bus.awaitListeners({
        threadId: waitThread,
        listenerIds: [pausedWaitLis.id],
        awaited: true,
      });
      expect(pausedAwaitRes.matched).toEqual([]);
      expect(pausedAwaitRes.unmatched).toEqual([pausedWaitLis.id]);
    }).pipe(Effect.provide(makeEventBusTestLayer()));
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
      const bus = yield* userEventBus;
      yield* bus.registerActionExecutor(() => Effect.succeed("handled" as const));
      const raceThread = ThreadId.make("thread:race-wait");
      const onceListener = (yield* bus.listenForWake(raceThread, "race-once", "race.done", {
        once: true,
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
      yield* bus.emitGlobal("race.done", "Race finished");
      yield* Deferred.succeed(resumeLookup, undefined);

      const res = yield* Fiber.join(waitFiber);
      expect(res.matched).toEqual([]);
      expect(awaitedByThread.get(raceThread)?.has(onceListener.id) ?? false).toBe(false);
    }).pipe(
      Effect.provide(
        makeEventBusTestLayer({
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

it.effect(
  "triggerSourceNow dispatches outside mutationPermit (no self-deadlock) and matches wildcard mcp_push listeners",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const sql = yield* BotDatabase.BotDatabase;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
        VALUES ('bot:reentrant', 'reentrant', 'Reentrant Bot', '{"provider":"codex","model":"gpt-5.4"}', ${now}, ${now})
      `;
      const reentrantEvents: Array<string> = [];
      yield* bus.registerActionExecutor(({ event }) =>
        Effect.gen(function* () {
          reentrantEvents.push(event.eventType);
          if (event.eventType.startsWith("mcp.push.")) {
            // Re-entering the event bus from inside a listener action must not deadlock mutationPermit.
            yield* bus
              .emitGlobal("followup.emitted", "Follow-up from listener")
              .pipe(Effect.ignore);
          }
          return "handled" as const;
        }),
      );

      const mcpSrc = (yield* bus.globalSource("Wildcard MCP", {
        kind: "mcp_push",
        serverId: "github",
        methodPattern: "notifications/*",
      })).source;
      yield* bus.upsertListener({
        name: "wildcard-listener",
        owner: { kind: "bot", botId: BotId.make("bot:reentrant") },
        scope: { kind: "global" },
        sourceId: mcpSrc.id,
        eventTypePattern: "mcp.push.notifications/*",
        action: { kind: "bot_inbox", botId: BotId.make("bot:reentrant"), urgency: "when_idle" },
      });

      const triggered = yield* bus.triggerSourceNow({ sourceId: mcpSrc.id });
      expect(triggered.event.eventType).toBe("mcp.push.notifications/test");
      expect(reentrantEvents).toContain("mcp.push.notifications/test");
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "retires obsolete thread sources on bootstrap, cleans up remote lifetimes, isolates catch-all listeners, and enforces webhook policy on triggerSourceNow",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const sql = yield* BotDatabase.BotDatabase;
      const now = DateTime.formatIso(yield* DateTime.now);
      const delivered: Array<{
        readonly listenerId: string;
        readonly eventId: string;
      }> = [];

      for (const botId of ["bot:a", "bot:b"]) {
        yield* sql`
          INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
          VALUES (${botId}, ${botId.slice(4)}, ${botId}, '{"provider":"codex","model":"gpt-5.4"}', ${now}, ${now})
        `;
      }

      // Obsolete evtsrc:thread:* rows are quarantined non-destructively on bootstrap.
      const legacySourceId = "evtsrc:thread:thread:legacy-pending";
      yield* sql`
        INSERT INTO event_sources (source_id, kind, name, enabled, scope_kind, scope_id, config_json, created_at, updated_at)
        VALUES (${legacySourceId}, 'thread', 'Legacy Thread Source', 1, 'bot', 'bot:a', '{"kind":"thread","threadId":"thread:legacy-pending"}', ${now}, ${now})
      `;
      yield* BotDatabase.bootstrapBotDatabaseForTest(sql);
      const remainingSources = yield* sql<{
        readonly source_id: string;
        readonly enabled: number;
        readonly quarantined: number;
      }>`
        SELECT source_id, enabled, quarantined FROM event_sources WHERE source_id = ${legacySourceId}
      `;
      expect(remainingSources).toEqual([{ source_id: legacySourceId, enabled: 1, quarantined: 1 }]);
      expect(yield* bus.getSource(EventSourceId.make(legacySourceId))).toBeNull();

      // cleanupScope removes remote worker lifetime listeners and pending deadline events.
      yield* sql`
        INSERT INTO bot_thread_assignments (environment_key, thread_id, bot_id, environment_id, assigned_at)
        VALUES ('env:remote-cleanup', 'thread:remote-cleanup-1', 'bot:a', 'env:remote-cleanup', ${now})
      `;
      yield* sql`
        INSERT INTO event_listeners (listener_id, name, enabled, once, owner_kind, owner_id, scope_kind, scope_id, source_id, event_type_pattern, filter_json, action_kind, action_config_json, created_at, updated_at)
        VALUES ('evtlis:lifetime:env:remote-cleanup:thread:remote-cleanup-1', 'Remote deadline', 1, 1, 'thread', 'thread:remote-cleanup-1', 'thread', 'thread:remote-cleanup-1', NULL, 'thread.lifetime_expired', '[]', 'thread_interrupt', '{"kind":"thread_interrupt","threadId":"thread:remote-cleanup-1"}', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO event_stream (event_id, source_id, created_by_thread_id, created_by_environment_id, event_type, scope_kind, scope_id, title, payload_json, deliver_at, status, created_at)
        VALUES ('evt:remote-deadline-1', NULL, 'thread:remote-cleanup-1', 'env:remote-cleanup', 'thread.lifetime_expired', 'thread', 'thread:remote-cleanup-1', 'Remote deadline', '{}', '2099-01-01T00:00:00.000Z', 'pending', ${now})
      `;
      yield* bus.cleanupScope({ kind: "bot", botId: BotId.make("bot:a") });
      const remainingRemoteLifetimeListener = yield* sql<{ readonly listener_id: string }>`
        SELECT listener_id FROM event_listeners
        WHERE listener_id = 'evtlis:lifetime:env:remote-cleanup:thread:remote-cleanup-1'
      `;
      expect(remainingRemoteLifetimeListener).toEqual([]);
      const remoteDeadlineEventStatus = yield* sql<{ readonly status: string }>`
        SELECT status FROM event_stream WHERE event_id = 'evt:remote-deadline-1'
      `;
      expect(remoteDeadlineEventStatus).toEqual([{ status: "cancelled" }]);

      // Ineligible listeners (wrong scope) must NOT suppress evtlis:threads:<botId>.
      yield* bus.registerActionExecutor(({ event, listener }) =>
        Effect.sync(() => {
          delivered.push({ listenerId: listener.id, eventId: event.id });
          return "handled" as const;
        }),
      );
      yield* bus.upsertListener({
        id: EventListenerId.make("evtlis:threads:bot:b"),
        name: "B catch-all thread listener",
        owner: { kind: "bot", botId: BotId.make("bot:b") },
        scope: { kind: "bot", botId: BotId.make("bot:b") },
        eventTypePattern: "thread.*",
        action: { kind: "bot_inbox", botId: BotId.make("bot:b"), urgency: "silent" },
      });
      yield* bus.upsertListener({
        id: EventListenerId.make("evtlis:b-global-ineligible"),
        name: "Global scope filter should not suppress bot-scoped catch-all",
        owner: { kind: "bot", botId: BotId.make("bot:b") },
        scope: { kind: "global" },
        eventTypePattern: "thread.*",
        filters: [{ fieldPath: "createdByThreadId", equals: "thread:eligible-check" }],
        action: { kind: "bot_inbox", botId: BotId.make("bot:b"), urgency: "silent" },
      });
      yield* bus.emit(
        {
          eventType: "thread.update",
          scope: { kind: "bot", botId: BotId.make("bot:b") },
          title: "Worker update",
        },
        {
          authority: { kind: "system" },
          createdByEnvironmentId: EnvironmentId.make("env:local"),
        },
      );
      expect(delivered.filter((d) => d.listenerId === "evtlis:threads:bot:b")).toHaveLength(1);

      // triggerSourceNow clamps long derived MCP event types to <=120 chars and includes serverId.
      const longMcpSource = yield* bus.globalSource("Long MCP", {
        kind: "mcp_push",
        serverId: "srv-alpha",
        methodPattern: `notifications/${"segment/".repeat(22)}*`,
      });
      const manualMcp = yield* bus.triggerSourceNow({ sourceId: longMcpSource.source.id });
      expect(manualMcp.event.eventType.length).toBeLessThanOrEqual(120);
      expect(manualMcp.event.payload.serverId).toBe("srv-alpha");
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "refuses triggerSourceNow for webhook sources when managed policy disables webhookTasks",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const sql = yield* BotDatabase.BotDatabase;
      const now = DateTime.formatIso(yield* DateTime.now);
      const sourceId = EventSourceId.make("evtsrc:policy-webhook");
      yield* sql`
      INSERT INTO event_sources (source_id, kind, name, enabled, scope_kind, scope_id, config_json, created_at, updated_at)
      VALUES (${sourceId}, 'webhook', 'Blocked Webhook', 1, 'global', NULL, '{"kind":"webhook","eventType":"hook.blocked"}', ${now}, ${now})
    `;
      const err = yield* bus.triggerSourceNow({ sourceId }).pipe(Effect.flip);
      expect(err.message).toContain("Example Corp");
      expect(err.message).toContain("Webhook event sources are disabled");
    }).pipe(
      Effect.provide(
        makeEventBusTestLayer({
          policyDocument: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { webhookTasks: false },
          },
        }),
      ),
    ),
);

it.effect(
  "isolates remote thread scopes across environments and never widens legacy target_bot_ids_json sources on upgrade",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const sql = yield* BotDatabase.BotDatabase;
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const botId of ["bot:solo", "bot:other"]) {
        yield* sql`
          INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
          VALUES (${botId}, ${botId.slice(4)}, ${botId}, '{"provider":"codex","model":"gpt-5.4"}', ${now}, ${now})
        `;
      }

      // 1. Legacy target_bot_ids_json safety guard: incompatible legacy records are quarantined / paused
      // non-destructively in place without rewriting scopes, splitting sources, or widening delivery.
      yield* sql`ALTER TABLE event_sources ADD COLUMN target_bot_ids_json TEXT`;
      yield* sql`ALTER TABLE event_stream ADD COLUMN target_bot_ids_json TEXT`;
      yield* sql`
        INSERT INTO event_sources (source_id, kind, name, enabled, scope_kind, scope_id, config_json, webhook_token_hash, target_bot_ids_json, created_at, updated_at)
        VALUES
          ('evtsrc:legacy-one', 'timer_interval', 'One bot', 1, 'global', NULL, '{"kind":"timer_interval","everyMs":60000,"eventType":"one.ping"}', NULL, '["bot:solo"]', ${now}, ${now}),
          ('evtsrc:legacy-multi', 'timer_interval', 'Two bots', 1, 'global', NULL, '{"kind":"timer_interval","everyMs":60000,"eventType":"multi.ping"}', NULL, '["bot:solo","bot:other"]', ${now}, ${now}),
          ('evtsrc:legacy-multi-wh', 'webhook', 'Two bots webhook', 1, 'global', NULL, '{"kind":"webhook","eventType":"multi.hook"}', 'hash-multi-wh', '["bot:solo","bot:other"]', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO event_listeners (
          listener_id, name, enabled, once, owner_kind, owner_id, scope_kind, scope_id,
          source_id, event_type_pattern, min_urgency, filter_json, action_kind, action_config_json,
          runtime_mode_ceiling, interaction_mode_ceiling, created_at, updated_at
        ) VALUES
          ('evtlis:legacy-one-solo', 'Solo bound', 1, 0, 'bot', 'bot:solo', 'global', NULL, 'evtsrc:legacy-one', 'one.ping', 1, '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:solo"}', 'full-access', 'default', ${now}, ${now}),
          ('evtlis:legacy-one-other', 'Other bound', 1, 0, 'bot', 'bot:other', 'global', NULL, 'evtsrc:legacy-one', 'one.ping', 1, '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:other"}', 'full-access', 'default', ${now}, ${now}),
          ('evtlis:legacy-multi-solo', 'Multi solo', 1, 0, 'bot', 'bot:solo', 'global', NULL, 'evtsrc:legacy-multi', 'multi.ping', 1, '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:solo"}', 'full-access', 'default', ${now}, ${now}),
          ('evtlis:legacy-multi-other', 'Multi other', 1, 0, 'bot', 'bot:other', 'global', NULL, 'evtsrc:legacy-multi', 'multi.ping', 1, '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:other"}', 'full-access', 'default', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO event_stream (event_id, source_id, event_type, scope_kind, scope_id, title, payload_json, target_bot_ids_json, deliver_at, status, created_at)
        VALUES
          ('evt:legacy-one-pending', 'evtsrc:legacy-one', 'one.ping', 'global', NULL, 'One', '{}', NULL, ${now}, 'pending', ${now}),
          ('evt:legacy-multi-pending', 'evtsrc:legacy-multi', 'multi.ping', 'global', NULL, 'Multi', '{}', NULL, ${now}, 'pending', ${now}),
          ('evt:legacy-multi-wh-pending', 'evtsrc:legacy-multi-wh', 'multi.hook', 'global', NULL, 'Multi WH', '{}', NULL, ${now}, 'pending', ${now}),
          ('evt:legacy-restricted', NULL, 'custom.ping', 'global', NULL, 'Restricted', '{}', '["bot:solo"]', ${now}, 'pending', ${now}),
          ('evt:legacy-restricted-multi', NULL, 'custom.multi', 'global', NULL, 'Restricted Multi', '{}', '["bot:a","bot:b"]', ${now}, 'pending', ${now})
      `;
      yield* BotDatabase.bootstrapBotDatabaseForTest(sql);

      const legacySources = yield* sql<{
        readonly source_id: string;
        readonly scope_kind: string;
        readonly enabled: number;
        readonly quarantined: number;
        readonly target_bot_ids_json: string | null;
      }>`
        SELECT source_id, scope_kind, enabled, quarantined, target_bot_ids_json
        FROM event_sources
        WHERE source_id LIKE 'evtsrc:legacy-%'
        ORDER BY source_id ASC
      `;
      expect(legacySources).toEqual([
        {
          source_id: "evtsrc:legacy-multi",
          scope_kind: "global",
          enabled: 1,
          quarantined: 1,
          target_bot_ids_json: '["bot:solo","bot:other"]',
        },
        {
          source_id: "evtsrc:legacy-multi-wh",
          scope_kind: "global",
          enabled: 1,
          quarantined: 1,
          target_bot_ids_json: '["bot:solo","bot:other"]',
        },
        {
          source_id: "evtsrc:legacy-one",
          scope_kind: "global",
          enabled: 1,
          quarantined: 1,
          target_bot_ids_json: '["bot:solo"]',
        },
      ]);
      const legacyListeners = yield* sql<{
        readonly listener_id: string;
        readonly enabled: number;
        readonly quarantined: number;
      }>`
        SELECT listener_id, enabled, quarantined
        FROM event_listeners
        WHERE listener_id LIKE 'evtlis:legacy-%'
        ORDER BY listener_id ASC
      `;
      expect(legacyListeners).toEqual([
        { listener_id: "evtlis:legacy-multi-other", enabled: 1, quarantined: 1 },
        { listener_id: "evtlis:legacy-multi-solo", enabled: 1, quarantined: 1 },
        { listener_id: "evtlis:legacy-one-other", enabled: 1, quarantined: 1 },
        { listener_id: "evtlis:legacy-one-solo", enabled: 1, quarantined: 1 },
      ]);
      const legacyEvents = yield* sql<{
        readonly event_id: string;
        readonly status: string;
        readonly quarantined: number;
        readonly target_bot_ids_json: string | null;
      }>`
        SELECT event_id, status, quarantined, target_bot_ids_json
        FROM event_stream
        WHERE event_id LIKE 'evt:legacy-%'
        ORDER BY event_id ASC
      `;
      expect(legacyEvents).toEqual([
        {
          event_id: "evt:legacy-multi-pending",
          status: "pending",
          quarantined: 1,
          target_bot_ids_json: null,
        },
        {
          event_id: "evt:legacy-multi-wh-pending",
          status: "pending",
          quarantined: 1,
          target_bot_ids_json: null,
        },
        {
          event_id: "evt:legacy-one-pending",
          status: "pending",
          quarantined: 1,
          target_bot_ids_json: null,
        },
        {
          event_id: "evt:legacy-restricted",
          status: "pending",
          quarantined: 1,
          target_bot_ids_json: '["bot:solo"]',
        },
        {
          event_id: "evt:legacy-restricted-multi",
          status: "pending",
          quarantined: 1,
          target_bot_ids_json: '["bot:a","bot:b"]',
        },
      ]);

      // 2. Remote thread scope with colliding threadId is structurally invisible to local thread reads/listeners.
      const collidingId = ThreadId.make("thread:same-id");
      const remoteEnv = EnvironmentId.make("env:peer-x");
      yield* sql`
        INSERT INTO bot_thread_assignments (environment_key, thread_id, bot_id, environment_id, assigned_at)
        VALUES (${remoteEnv}, ${collidingId}, 'bot:solo', ${remoteEnv}, ${now})
      `;
      const localSubRemote = yield* bus
        .listenForWake(
          collidingId,
          "Local thread trying to peek remote scope",
          "thread.lifetime_expired",
          { scope: { kind: "thread", threadId: collidingId, environmentId: remoteEnv } },
        )
        .pipe(Effect.result);
      expect(localSubRemote._tag).toBe("Failure");

      yield* bus.emit(
        {
          eventType: "thread.lifetime_expired",
          scope: { kind: "thread", threadId: collidingId, environmentId: remoteEnv },
          title: "Remote deadline",
          deliverAt: "2099-01-01T00:00:00.000Z",
        },
        {
          authority: { kind: "system" },
          createdByEnvironmentId: remoteEnv,
        },
      );
      const localUpcoming = yield* bus.listUpcomingForScope({
        kind: "thread",
        threadId: collidingId,
      });
      expect(localUpcoming).toEqual([]);
      const remoteUpcoming = yield* bus.listUpcomingForScope({
        kind: "thread",
        threadId: collidingId,
        environmentId: remoteEnv,
      });
      expect(remoteUpcoming).toHaveLength(1);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "enforces edit-vs-dispatch freshness, explicit clone action clear/scope safety, future-only scheduling, and creator global ownership",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const nowDt = yield* DateTime.now;
      const pastIso = DateTime.formatIso(DateTime.subtractDuration(nowDt, Duration.minutes(5)));
      const dueIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.seconds(10)));
      const laterIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.minutes(20)));
      const threadA = ThreadId.make("thread:owner-a");
      const threadB = ThreadId.make("thread:owner-b");
      const delivered: Array<{ title: string; urgency: number; eventId: string }> = [];

      const threadAAuth: EventBusService.EventCallerAuthority = {
        kind: "agent",
        owner: { kind: "thread", threadId: threadA },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      const threadBAuth: EventBusService.EventCallerAuthority = {
        kind: "agent",
        owner: { kind: "thread", threadId: threadB },
        runtimeMode: "full-access",
        interactionMode: "default",
      };

      // 1. requireFutureDeliverAt rejects past timestamps.
      const pastAttempt = yield* bus
        .emit(
          {
            eventType: "reminder.past",
            scope: { kind: "thread", threadId: threadA },
            title: "Past",
            deliverAt: pastIso,
          },
          { authority: threadAAuth, requireFutureDeliverAt: true },
        )
        .pipe(Effect.result);
      expect(pastAttempt._tag).toBe("Failure");

      // 2. Global scheduled events require full-access runtime mode; creator can edit/cancel, others cannot.
      const lowModeGlobal = yield* bus
        .emit(
          {
            eventType: "release.reminder",
            scope: { kind: "global" },
            title: "Blocked low-mode global",
            deliverAt: laterIso,
          },
          {
            authority: {
              kind: "agent",
              owner: { kind: "thread", threadId: threadA },
              runtimeMode: "auto",
              interactionMode: "default",
            },
            requireFutureDeliverAt: true,
          },
        )
        .pipe(Effect.result);
      expect(lowModeGlobal._tag).toBe("Failure");

      const globalScheduled = (yield* bus.emit(
        {
          eventType: "release.reminder",
          scope: { kind: "global" },
          title: "Initial global title",
          deliverAt: laterIso,
        },
        {
          authority: threadAAuth,
          requireFutureDeliverAt: true,
        },
      )).event;
      const otherEdit = yield* bus
        .editEvent(
          { eventId: globalScheduled.id, title: "Hijacked" },
          { kind: "thread", threadId: threadB },
          threadBAuth,
        )
        .pipe(Effect.result);
      expect(otherEdit._tag).toBe("Failure");
      const ownerEdit = yield* bus.editEvent(
        { eventId: globalScheduled.id, title: "Updated by creator" },
        { kind: "thread", threadId: threadA },
        threadAAuth,
      );
      expect(ownerEdit.event.title).toBe("Updated by creator");
      const otherCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: globalScheduled.id,
        owner: { kind: "thread", threadId: threadB },
        authority: threadBAuth,
      });
      expect(otherCancel.cancelled).toBe(false);
      const ownerCancel = yield* bus.cancelCallerOwnedEvent({
        eventId: globalScheduled.id,
        owner: { kind: "thread", threadId: threadA },
        authority: threadAAuth,
      });
      expect(ownerCancel.cancelled).toBe(true);

      // 3. Clone with explicit oneShotAction: null clears the paired action; thread_wake is never copied to global scope.
      const threadScheduled = yield* bus.emit(
        {
          eventType: "timer.thread",
          scope: { kind: "thread", threadId: threadA },
          title: "Thread reminder",
          deliverAt: laterIso,
          oneShotAction: { kind: "thread_wake", threadId: threadA, promptTemplate: "Check status" },
        },
        { authority: threadAAuth },
      );
      expect(threadScheduled.listener?.action.kind).toBe("thread_wake");

      const clearedClone = yield* bus.emit({
        copyFromEventId: threadScheduled.event.id,
        deliverAt: laterIso,
        oneShotAction: null,
      });
      expect(clearedClone.listener).toBeUndefined();
      expect(clearedClone.event.scope).toEqual({ kind: "thread", threadId: threadA });

      const crossScopeClone = yield* bus.emit({
        copyFromEventId: threadScheduled.event.id,
        scope: { kind: "global" },
        deliverAt: laterIso,
      });
      // thread_wake must NOT be copied onto global scope.
      expect(crossScopeClone.listener).toBeUndefined();

      // 4. Edit-vs-dispatch race: rescheduling an event while a previous due event in the same sweep is running
      // prevents delivery at the old time and delivers with updated title/urgency at the new time.
      const firstPaused = Deferred.makeUnsafe<void>();
      const firstResume = Deferred.makeUnsafe<void>();
      let pausedFirst = false;
      yield* bus.upsertListener({
        name: "Race listener",
        owner: { kind: "global" },
        scope: { kind: "global" },
        eventTypePattern: "race.*",
        action: { kind: "spawn_thread", title: "Race", promptTemplate: "{{title}}" },
      });
      const firstEvt = (yield* bus.emitGlobal("race.first", "First", { deliverAt: dueIso })).event;
      const secondEvt = (yield* bus.emitGlobal("race.second", "Second (old)", {
        urgency: 2,
        deliverAt: dueIso,
      })).event;

      yield* bus.registerActionExecutor(({ event }) =>
        Effect.gen(function* () {
          if (event.id === firstEvt.id && !pausedFirst) {
            pausedFirst = true;
            yield* Deferred.succeed(firstPaused, undefined);
            yield* Deferred.await(firstResume);
          }
          delivered.push({ title: event.title, urgency: event.urgency, eventId: event.id });
          return "handled" as const;
        }),
      );

      yield* TestClock.adjust(Duration.seconds(15));
      const sweepFiber = yield* Effect.forkChild(bus.runDueWork());
      yield* Deferred.await(firstPaused);
      // Editing or cancelling firstEvt while it is actively mid-delivery must fail/refuse cleanly!
      const inFlightEdit = yield* bus
        .editEvent({ eventId: firstEvt.id, deliverAt: laterIso }, undefined, { kind: "user" })
        .pipe(Effect.result);
      expect(inFlightEdit._tag).toBe("Failure");
      const inFlightCancel = yield* bus.cancelEvent({ eventId: firstEvt.id });
      expect(inFlightCancel.cancelled).toBe(false);
      // Reschedule secondEvt into the future while firstEvt is mid-dispatch in the same batch!
      yield* bus.editEvent(
        {
          eventId: secondEvt.id,
          title: "Second (rescheduled)",
          urgency: 5,
          deliverAt: laterIso,
        },
        undefined,
        { kind: "user" },
      );
      yield* Deferred.succeed(firstResume, undefined);
      yield* Fiber.join(sweepFiber);

      // Only firstEvt fired; secondEvt stayed pending for laterIso!
      expect(delivered.map((d) => d.eventId)).toEqual([firstEvt.id]);
      const snapMid = yield* bus.snapshot();
      expect(snapMid.upcomingEvents.find((e) => e.id === secondEvt.id)?.status).toBe("pending");

      // Advance past laterIso -> secondEvt now delivers with updated title and urgency!
      yield* TestClock.adjust(Duration.minutes(25));
      yield* bus.runDueWork();
      expect(delivered).toContainEqual({
        eventId: secondEvt.id,
        title: "Second (rescheduled)",
        urgency: 5,
      });

      // 5. Retry exhaustion marks the event failed and cleans up its paired once-listener so threads never stall.
      yield* bus.registerActionExecutor(() => Effect.succeed("retry" as const));
      const retryDue = DateTime.formatIso(
        DateTime.addDuration(yield* DateTime.now, Duration.seconds(5)),
      );
      const failingScheduled = yield* bus.emit(
        {
          eventType: "retry.exhaust",
          scope: { kind: "thread", threadId: threadA },
          title: "Failing one-shot",
          deliverAt: retryDue,
          oneShotAction: { kind: "thread_wake", threadId: threadA, promptTemplate: "Wake" },
        },
        { authority: threadAAuth },
      );
      expect(failingScheduled.listener).toBeDefined();
      for (const minutes of [1, 2, 4, 8, 16]) {
        yield* TestClock.adjust(Duration.minutes(minutes));
        yield* bus.runDueWork();
      }
      const afterExhaustion = yield* bus.snapshot();
      const failedPairedListener = afterExhaustion.listeners.find(
        (l) => l.id === failingScheduled.listener?.id,
      );
      expect(failedPairedListener?.enabled).toBe(false);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "clamps overlong webhook and MCP push titles to 240 chars, omits redundant JSON bodyText, and includes delivered events in recentEvents",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const deliveredTitles: Array<string> = [];
      const deliveredPayloads: Array<Readonly<Record<string, unknown>>> = [];
      yield* bus.registerActionExecutor(({ event }) => {
        deliveredTitles.push(event.title);
        deliveredPayloads.push(event.payload);
        return Effect.succeed("handled" as const);
      });
      const created = yield* bus.globalSource("Long-title webhook", {
        kind: "webhook",
        eventType: "webhook.long",
      });
      yield* bus.globalSource("Long-title MCP push", {
        kind: "mcp_push",
        serverId: "mcp-1" as never,
        methodPattern: "*",
      });
      yield* bus.listenForSpawn("Catch all", "*", "Run");

      const longTitle = "A".repeat(400);
      const token = created.webhookUrl!.split("/").at(-1)!;
      const whOutcome = yield* bus.handleWebhook({
        sourceId: created.source.id,
        token,
        method: "POST",
        rawBody: new TextEncoder().encode(JSON.stringify({ title: longTitle, ok: true })),
        headers: { "content-type": "application/json" },
      });
      expect(whOutcome.ok).toBe(true);
      expect(deliveredTitles[0]?.length).toBe(240);
      expect(deliveredPayloads[0]).not.toHaveProperty("bodyText");
      expect(deliveredPayloads[0]?.body).toEqual({ title: longTitle, ok: true });

      yield* bus.handleMcpPushNotification({
        serverId: "mcp-1" as never,
        serverName: "MCP Server",
        method: `notifications/${"b".repeat(300)}`,
        params: { ok: true },
      });
      expect(deliveredTitles[1]?.length).toBe(240);

      const snap = yield* bus.snapshot();
      // Encoding the snapshot through EventBusSnapshot contract must succeed (no >240 char violation).
      const encoded = yield* encodeEventBusSnapshot(snap);
      expect(encoded.recentEvents?.length).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "skips fixed-time occurrences missed past the grace window and advances nextFireAt without emitting",
  () =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const fired: Array<string> = [];
      const created = yield* bus.globalSource("Daily morning", {
        kind: "timer_fixed_time",
        timeOfDay: "09:00",
        timeZone: "UTC",
      });
      yield* bus.listenForSpawn("Morning listener", "timer.fixed_time", "Morning", {
        sourceId: created.source.id,
      });

      const originalNext = created.source.nextFireAt!;
      const originalMs = Date.parse(originalNext);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      // Advance 25 minutes past the scheduled fixed-time fire while the server is down (before executor registration).
      yield* TestClock.adjust(Duration.millis(Math.max(0, originalMs - nowMs) + 25 * 60_000));
      yield* bus.registerActionExecutor(({ event }) => {
        fired.push(event.id);
        return Effect.succeed("handled" as const);
      });
      yield* bus.runDueWork();

      expect(fired).toEqual([]);
      const updated = yield* bus.getSource(created.source.id);
      expect(updated?.nextFireAt).not.toBe(originalNext);
      expect(Date.parse(updated!.nextFireAt!)).toBeGreaterThan(
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "preserves listener pause across concurrent dispatch, enforces thread_wake interactionModeCeiling, cancels queued webhooks under policy, and passes unredacted rawWebhookRequest until delivery",
  () => {
    let threadInteractionMode: "plan" | "default" = "plan";
    let webhookPolicyAllowed = true;
    const mockThreadManagement = Layer.mock(ThreadManagementService)({
      getThreadRecords: (threadId) =>
        Effect.succeed({
          thread: {
            id: threadId,
            deletedAt: null,
            runtimeMode: "full-access",
            interactionMode: threadInteractionMode,
            awaitedEventListenerIds: [],
          },
        } as never),
      dispatch: () => Effect.succeed({} as never),
    });
    const dynamicPolicyLayer = Layer.succeed(ManagedPolicy.ManagedPolicy, {
      get document() {
        return webhookPolicyAllowed
          ? undefined
          : { organization: "Acme Policy", limits: { webhookTasks: false } };
      },
      get summary() {
        return undefined;
      },
    } as never);
    const layer = EventBusService.layer.pipe(
      Layer.provideMerge(BotDatabase.layerMemory),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(mockThreadManagement),
      Layer.provide(dynamicPolicyLayer),
    );

    return Effect.gen(function* () {
      const bus = yield* userEventBus;
      const botSql = yield* BotDatabase.BotDatabase;

      // 1. Pausing a recurring listener while its action runs must NOT be undone on dispatch completion.
      const started = Deferred.makeUnsafe<void>();
      const resume = Deferred.makeUnsafe<void>();
      let capturedRawAuthHeader: string | undefined;
      let capturedRedactedAuthHeader: unknown;
      let wakeDeliveredCount = 0;

      const recurring = (yield* bus.listenForSpawn(
        "Recurring webhook listener",
        "webhook.raw",
        "Auth={{headers.authorization}}",
      )).listener;

      const threadId = ThreadId.make("thread:plan-wake");
      yield* bus.upsertListener({
        name: "Plan thread wake",
        owner: { kind: "thread", threadId },
        scope: { kind: "thread", threadId },
        eventTypePattern: "timer.plan-wake",
        action: { kind: "thread_wake", threadId, promptTemplate: "Wake" },
        interactionModeCeiling: "plan",
      });

      yield* bus.registerActionExecutor(({ event, listener, rawWebhookRequest }) =>
        Effect.gen(function* () {
          if (listener.id === recurring.id) {
            capturedRawAuthHeader = rawWebhookRequest?.headers.authorization;
            capturedRedactedAuthHeader = (event.payload.headers as Record<string, unknown>)
              ?.authorization;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
          } else if (listener.action.kind === "thread_wake") {
            wakeDeliveredCount += 1;
          }
          return "handled" as const;
        }),
      );

      const wh = yield* bus.globalSource("Raw header webhook", {
        kind: "webhook",
        eventType: "webhook.raw",
      });
      const token = wh.webhookUrl!.split("/").at(-1)!;
      const hookFiber = yield* Effect.forkChild(
        bus.handleWebhook({
          sourceId: wh.source.id,
          token,
          method: "POST",
          query: "token=secret-query-val",
          rawBody: new TextEncoder().encode(JSON.stringify({ ok: true })),
          headers: {
            "content-type": "application/json",
            authorization: "Bearer top-secret-token",
          },
        }),
      );
      yield* Deferred.await(started);
      // Pause the recurring listener while its action is mid-flight.
      yield* bus.setListenerEnabled({ listenerId: recurring.id, enabled: false });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(hookFiber);

      // Pause must stick (enabled remains false), raw header reached executor while payload was redacted,
      // and raw_webhook_request_json was scrubbed to NULL on delivery!
      const snapAfter = yield* bus.snapshot();
      expect(snapAfter.listeners.find((l) => l.id === recurring.id)?.enabled).toBe(false);
      expect(capturedRawAuthHeader).toBe("Bearer top-secret-token");
      expect(capturedRedactedAuthHeader).toBe("[redacted]");
      const bufferWebhook = () =>
        bus.handleWebhook({
          sourceId: wh.source.id,
          token,
          method: "POST",
          rawBody: new TextEncoder().encode("{}"),
          headers: { authorization: "Bearer buffered" },
        });
      yield* bufferWebhook();
      expect((yield* bus.getListener(recurring.id))?.bufferedCount).toBe(1);
      yield* bus.setListenerEnabled({
        listenerId: recurring.id,
        enabled: true,
        discardBuffered: true,
      });
      const scrubbedRows = yield* botSql<{ readonly raw_webhook_request_json: string | null }>`
        SELECT raw_webhook_request_json FROM event_stream WHERE source_id = ${wh.source.id}
      `;
      expect(scrubbedRows.every((r) => r.raw_webhook_request_json === null)).toBe(true);

      // 2. thread_wake with interactionModeCeiling='plan' blocks once target thread switches to 'default'.
      threadInteractionMode = "default";
      yield* bus.emit({
        eventType: "timer.plan-wake",
        scope: { kind: "thread", threadId },
        title: "Should be blocked",
      });
      expect(wakeDeliveredCount).toBe(0);

      // 3. Queued coalesced webhook is cancelled at dispatch time if managed policy later disables webhookTasks.
      const coalescedWh = yield* bus.globalSource("Policy webhook", {
        kind: "webhook",
        eventType: "webhook.policy",
        dedupe: { coalesceKey: "{{body.k}}", coalesceWindowSeconds: 60 },
      });
      const coalescedToken = coalescedWh.webhookUrl!.split("/").at(-1)!;
      const accepted = yield* bus.handleWebhook({
        sourceId: coalescedWh.source.id,
        token: coalescedToken,
        method: "POST",
        rawBody: new TextEncoder().encode(JSON.stringify({ k: "1" })),
        headers: { "content-type": "application/json" },
      });
      expect(accepted.ok).toBe(true);

      yield* bus.setListenerEnabled({ listenerId: recurring.id, enabled: false });
      yield* bufferWebhook();
      expect((yield* bus.getListener(recurring.id))?.bufferedCount).toBe(1);
      webhookPolicyAllowed = false;
      yield* bus.setListenerEnabled({ listenerId: recurring.id, enabled: true });
      expect(capturedRawAuthHeader).toBe("Bearer top-secret-token");
      expect((yield* bus.getListener(recurring.id))?.bufferedCount).toBe(0);
      yield* TestClock.adjust(Duration.seconds(65));
      yield* bus.runDueWork();
      const policyRows = yield* botSql<{ readonly status: string }>`
        SELECT status FROM event_stream WHERE source_id = ${coalescedWh.source.id}
      `;
      expect(policyRows[0]?.status).toBe("cancelled");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "enforces plan ceilings on bot wakes, clamps long one-shot names, redacts webhook path tokens and read-only webhook payloads, enforces live listener scope, and rejects mismatched emit source scope",
  () =>
    Effect.gen(function* () {
      const botSql = yield* BotDatabase.BotDatabase;
      const bus = yield* userEventBus;
      const nowDt = yield* DateTime.now;
      const nowIso = DateTime.formatIso(nowDt);

      // 1. bot_inbox and bot_dream reject interactionModeCeiling='plan'.
      const botId = BotId.make("bot:plan-guard");
      yield* botSql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, runtime_mode, created_at, updated_at)
        VALUES (${botId}, 'planguard', 'Plan Guard', '{"provider":"codex","model":"gpt-5.4"}', 'full-access', ${nowIso}, ${nowIso})
      `;
      const inboxPlanResult = yield* bus
        .upsertListener({
          name: "Plan inbox",
          owner: { kind: "bot", botId },
          scope: { kind: "bot", botId },
          eventTypePattern: "ping",
          action: { kind: "bot_inbox", botId },
          interactionModeCeiling: "plan",
        })
        .pipe(Effect.result);
      expect(inboxPlanResult._tag).toBe("Failure");
      const dreamPlanResult = yield* bus
        .upsertListener({
          name: "Plan dream",
          owner: { kind: "bot", botId },
          scope: { kind: "bot", botId },
          eventTypePattern: "timer.dream",
          action: { kind: "bot_dream", botId },
          interactionModeCeiling: "plan",
        })
        .pipe(Effect.result);
      expect(dreamPlanResult._tag).toBe("Failure");

      // 2. Long one-shot event titles clamp cleanly to EventBusSnapshot limits.
      const longOneShot = yield* bus.emitGlobal("timer.long", "E".repeat(160), {
        deliverAt: DateTime.formatIso(DateTime.add(nowDt, { hours: 1 })),
        oneShotAction: { kind: "spawn_thread", promptTemplate: "Do work" },
      });
      expect(longOneShot.listener?.name.length).toBeLessThanOrEqual(100);
      expect(yield* encodeEventBusSnapshot(yield* bus.snapshot())).toBeDefined();

      // 3. Webhook bearer tokens in request path are stripped from payload.path and rawWebhookRequest.path,
      // and read-only session redaction strips both webhookUrl and webhook event payloads.
      let capturedPayloadPath: unknown;
      let capturedRawPath: string | undefined;
      const wh = yield* bus.globalSource("Bearer path check", {
        kind: "webhook",
        eventType: "webhook.path_check",
      });
      const token = wh.webhookUrl!.split("/").at(-1)!;
      yield* bus.listenForSpawn("Path listener", "webhook.path_check", "Check path", {
        sourceId: wh.source.id,
      });

      // 4. Moving an unbound listener to another scope mid-dispatch prevents it from running on the old-scope event.
      const firstStarted = Deferred.makeUnsafe<void>();
      const allowFinish = Deferred.makeUnsafe<void>();
      let movedListenerRan = false;
      const blockerLis = (yield* bus.listenForSpawn("First global listener", "scope.race", "First"))
        .listener;
      yield* TestClock.adjust(Duration.seconds(1));
      const movableLis = (yield* bus.upsertListener({
        name: "Movable bot listener",
        owner: { kind: "bot", botId },
        scope: { kind: "global" },
        eventTypePattern: "scope.race",
        action: { kind: "bot_inbox", botId },
      })).listener;

      yield* bus.registerActionExecutor(({ event, listener, rawWebhookRequest }) =>
        Effect.gen(function* () {
          if (event.eventType === "webhook.path_check") {
            capturedPayloadPath = event.payload.path;
            capturedRawPath = rawWebhookRequest?.path;
          } else if (listener.id === blockerLis.id) {
            yield* Deferred.succeed(firstStarted, undefined);
            yield* Deferred.await(allowFinish);
          } else if (listener.id === movableLis.id) {
            movedListenerRan = true;
          }
          return "handled" as const;
        }),
      );

      yield* bus.handleWebhook({
        sourceId: wh.source.id,
        token,
        method: "POST",
        path: `/api/hooks/${encodeURIComponent(wh.source.id)}/${token}`,
        rawBody: new TextEncoder().encode(JSON.stringify({ secretBody: "top-secret" })),
        headers: { "content-type": "application/json" },
      });
      expect(String(capturedPayloadPath)).not.toContain(token);
      expect(String(capturedRawPath)).not.toContain(token);

      const fullSnap = yield* bus.snapshot();
      const readOnlySnap = EventBusService.redactEventBusSnapshotForReadOnly(fullSnap);
      expect(readOnlySnap.sources.every((s) => s.webhookUrl === undefined)).toBe(true);
      const recentWhEvent = (readOnlySnap.recentEvents ?? []).find(
        (e) => e.eventType === "webhook.path_check",
      );
      expect(recentWhEvent).toBeDefined();
      expect(recentWhEvent?.payload).toEqual({});

      const raceFiber = yield* Effect.forkChild(bus.emitGlobal("scope.race", "Race event"));
      yield* Deferred.await(firstStarted);
      yield* bus.upsertListener({
        id: movableLis.id,
        name: movableLis.name,
        owner: { kind: "bot", botId },
        scope: { kind: "bot", botId },
        eventTypePattern: "scope.race",
        action: { kind: "bot_inbox", botId },
      });
      yield* Deferred.succeed(allowFinish, undefined);
      yield* Fiber.join(raceFiber);
      expect(movedListenerRan).toBe(false);

      // 5. Direct emit rejects a sourceId whose scope does not match the event scope.
      const mismatchEmit = yield* bus
        .emit({
          sourceId: wh.source.id,
          eventType: "webhook.path_check",
          scope: { kind: "thread", threadId: ThreadId.make("thread:wrong-scope") },
          title: "Scope mismatch",
        })
        .pipe(Effect.result);
      expect(mismatchEmit._tag).toBe("Failure");
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect(
  "records real event IDs on coalesced/replayed retries, bounds webhook backlog/rate, protects replaced once-listeners, claims live source scope during sweeps, and prunes 7-day history",
  () =>
    Effect.gen(function* () {
      const botSql = yield* BotDatabase.BotDatabase;
      const bus = yield* userEventBus;
      const nowIso = DateTime.formatIso(yield* DateTime.now);

      // 1. Coalesced and replay-deduplicated retries return the real stored event ID.
      const dedupeWh = yield* bus.globalSource("Dedupe receipts webhook", {
        kind: "webhook",
        eventType: "webhook.dedupe_ids",
        dedupe: {
          replayKey: "{{body.rid}}",
          coalesceKey: "{{body.ck}}",
          coalesceWindowSeconds: 120,
        },
      });
      const dedupeToken = dedupeWh.webhookUrl!.split("/").at(-1)!;
      const first = yield* bus.handleWebhook({
        sourceId: dedupeWh.source.id,
        token: dedupeToken,
        method: "POST",
        relayDeliveryId: "relay-1",
        rawBody: new TextEncoder().encode(JSON.stringify({ rid: "r1", ck: "group-a", n: 1 })),
        headers: { "content-type": "application/json" },
      });
      expect(first).toMatchObject({ ok: true, outcome: "accepted" });
      const realEventId = first.ok ? first.eventId : null;
      expect(realEventId).not.toBeNull();

      const coalesced = yield* bus.handleWebhook({
        sourceId: dedupeWh.source.id,
        token: dedupeToken,
        method: "POST",
        relayDeliveryId: "relay-2",
        rawBody: new TextEncoder().encode(JSON.stringify({ rid: "r2", ck: "group-a", n: 2 })),
        headers: { "content-type": "application/json" },
      });
      expect(coalesced).toMatchObject({ ok: true, outcome: "coalesced", eventId: realEventId });

      const retryRelay2 = yield* bus.handleWebhook({
        sourceId: dedupeWh.source.id,
        token: dedupeToken,
        method: "POST",
        relayDeliveryId: "relay-2",
        rawBody: new TextEncoder().encode(JSON.stringify({ rid: "r2", ck: "group-a", n: 2 })),
        headers: { "content-type": "application/json" },
      });
      expect(retryRelay2).toMatchObject({ ok: true, outcome: "duplicate", eventId: realEventId });
      const retryReplay2 = yield* bus.handleWebhook({
        sourceId: dedupeWh.source.id,
        token: dedupeToken,
        method: "POST",
        relayDeliveryId: "relay-3",
        rawBody: new TextEncoder().encode(JSON.stringify({ rid: "r2", ck: "group-a", n: 2 })),
        headers: { "content-type": "application/json" },
      });
      expect(retryReplay2).toMatchObject({ ok: true, outcome: "duplicate", eventId: realEventId });

      // 2. Re-scoping a source cancels its queued pending event at dispatch time.
      const botId = BotId.make("bot:source-rescope");
      yield* botSql`
        INSERT INTO bots (bot_id, handle, name, model_selection_json, runtime_mode, created_at, updated_at)
        VALUES (${botId}, 'rescope', 'Rescope', '{"provider":"codex","model":"gpt-5.4"}', 'auto', ${nowIso}, ${nowIso})
      `;
      let rescopeDelivered = false;
      yield* bus.listenForSpawn("Global watcher", "webhook.dedupe_ids", "Should cancel");
      yield* bus.registerActionExecutor(({ event }) =>
        Effect.sync(() => {
          if (event.id === realEventId) rescopeDelivered = true;
          return "handled" as const;
        }),
      );
      yield* bus.upsertSource({
        id: dedupeWh.source.id,
        name: dedupeWh.source.name,
        scope: { kind: "bot", botId },
        config: dedupeWh.source.config,
      });
      yield* TestClock.adjust(Duration.seconds(125));
      yield* bus.runDueWork();
      expect(rescopeDelivered).toBe(false);
      const rescopeStatus = yield* botSql<{ readonly status: string }>`
        SELECT status FROM event_stream WHERE event_id = ${realEventId!}
      `;
      expect(rescopeStatus).toEqual([{ status: "cancelled" }]);

      // 3. Durable backlog cap (20 pending) and per-minute rate limit (60/min) return 429.
      const backlogWh = yield* bus.globalSource("Backlog capped webhook", {
        kind: "webhook",
        eventType: "webhook.backlog",
        dedupe: { coalesceKey: "{{body.k}}", coalesceWindowSeconds: 300 },
      });
      const backlogToken = backlogWh.webhookUrl!.split("/").at(-1)!;
      for (let i = 0; i < 20; i += 1) {
        const res = yield* bus.handleWebhook({
          sourceId: backlogWh.source.id,
          token: backlogToken,
          method: "POST",
          rawBody: new TextEncoder().encode(JSON.stringify({ k: `item-${i}` })),
          headers: { "content-type": "application/json" },
        });
        expect(res).toMatchObject({ ok: true, outcome: "accepted" });
      }
      const overflow = yield* bus.handleWebhook({
        sourceId: backlogWh.source.id,
        token: backlogToken,
        method: "POST",
        rawBody: new TextEncoder().encode(JSON.stringify({ k: "item-20" })),
        headers: { "content-type": "application/json" },
      });
      expect(overflow).toMatchObject({ ok: false, status: 429, outcome: "queue_full" });

      const rateWh = yield* bus.globalSource("Rate capped webhook", {
        kind: "webhook",
        eventType: "webhook.rate",
      });
      const rateToken = rateWh.webhookUrl!.split("/").at(-1)!;
      for (let i = 0; i < 60; i += 1) {
        const res = yield* bus.handleWebhook({
          sourceId: rateWh.source.id,
          token: rateToken,
          method: "POST",
          rawBody: new TextEncoder().encode(JSON.stringify({ i })),
          headers: { "content-type": "application/json" },
        });
        expect(res).toMatchObject({ ok: true, outcome: "accepted" });
      }
      const rateLimited = yield* bus.handleWebhook({
        sourceId: rateWh.source.id,
        token: rateToken,
        method: "POST",
        rawBody: new TextEncoder().encode(JSON.stringify({ i: 60 })),
        headers: { "content-type": "application/json" },
      });
      expect(rateLimited).toMatchObject({ ok: false, status: 429, outcome: "rate_limited" });

      // 4. Replacing a once-listener while an older delivery is in flight does not disable the replacement.
      const onceId = EventListenerId.make("evtlis:once-replace");
      yield* bus.listenForSpawn("Initial once", "once.race", "v1", { id: onceId, once: true });
      const execStarted = Deferred.makeUnsafe<void>();
      const allowExecFinish = Deferred.makeUnsafe<void>();
      yield* bus.registerActionExecutor(({ listener }) =>
        Effect.gen(function* () {
          if (listener.id === onceId) {
            yield* Deferred.succeed(execStarted, undefined);
            yield* Deferred.await(allowExecFinish);
          }
          return "handled" as const;
        }),
      );
      const emitFiber = yield* Effect.forkChild(bus.emitGlobal("once.race", "Old trigger"));
      yield* Deferred.await(execStarted);
      yield* bus.listenForSpawn("Extended once", "once.race", "v2", {
        id: onceId,
        enabled: true,
        once: true,
      });
      yield* Deferred.succeed(allowExecFinish, undefined);
      yield* Fiber.join(emitFiber);
      const replacedRow = yield* botSql<{ readonly enabled: number; readonly name: string }>`
        SELECT enabled, name FROM event_listeners WHERE listener_id = ${onceId}
      `;
      expect(replacedRow).toEqual([{ enabled: 1, name: "Extended once" }]);

      // 5. hasActiveThreadSchedule recognizes both thread-scoped and global-scoped thread-owned listeners.
      const protectedThread = ThreadId.make("thread:listener-only");
      expect(yield* bus.hasActiveThreadSchedule([protectedThread])).toBe(false);
      yield* bus.upsertListener({
        name: "Thread wake listener on global scope",
        owner: { kind: "thread", threadId: protectedThread },
        scope: { kind: "global" },
        eventTypePattern: "ping",
        action: { kind: "thread_wake", threadId: protectedThread, promptTemplate: "Wake" },
      });
      expect(yield* bus.hasActiveThreadSchedule([protectedThread])).toBe(true);

      // 6. Immutable webhook provenance survives source deletion in read-only redaction.
      const customWh = yield* bus.globalSource("Custom Type Hook", {
        kind: "webhook",
        eventType: "custom.deploy",
      });
      const customToken = customWh.webhookUrl!.split("/").at(-1)!;
      const customRes = yield* bus.handleWebhook({
        sourceId: customWh.source.id,
        token: customToken,
        method: "POST",
        rawBody: new TextEncoder().encode(JSON.stringify({ secret: "TOP_SECRET" })),
        headers: { "content-type": "application/json" },
      });
      expect(customRes.ok).toBe(true);
      yield* bus.deleteSource({ sourceId: customWh.source.id });
      const redactedSnap = EventBusService.redactEventBusSnapshotForReadOnly(yield* bus.snapshot());
      const customEvent = redactedSnap.recentEvents?.find(
        (ev) => customRes.ok && ev.id === customRes.eventId,
      );
      expect(customEvent?.isWebhook).toBe(true);
      expect(customEvent?.payload).toEqual({});
      expect(redactedSnap.logId).toBeTruthy();
      expect(redactedSnap.serverTimeZone).toBeTruthy();

      // 7. Thread archive pauses active thread sources/listeners/events and unarchive restores only archive-paused ones.
      const archThread = ThreadId.make("thread:archive-roundtrip");
      const activeArchSrc = yield* bus.upsertSource({
        name: "Archive active timer",
        scope: { kind: "thread", threadId: archThread },
        config: { kind: "timer_interval", everyMs: 600_000 },
      });
      const manualPausedSrc = yield* bus.upsertSource({
        name: "Manually paused timer",
        enabled: false,
        scope: { kind: "thread", threadId: archThread },
        config: { kind: "timer_interval", everyMs: 600_000 },
      });
      yield* bus.onThreadLifecycle(archThread, "archived");
      expect((yield* bus.getSource(activeArchSrc.source.id))?.enabled).toBe(false);
      expect((yield* bus.getSource(manualPausedSrc.source.id))?.enabled).toBe(false);
      yield* bus.onThreadLifecycle(archThread, "unarchived");
      expect((yield* bus.getSource(activeArchSrc.source.id))?.enabled).toBe(true);
      expect((yield* bus.getSource(manualPausedSrc.source.id))?.enabled).toBe(false);

      // 8. Plan Mode caller authority blocks global emit, global source upsert, and global trigger.
      const planAuthority: EventBusService.EventCallerAuthority = {
        kind: "agent",
        owner: { kind: "thread", threadId: protectedThread },
        runtimeMode: "full-access",
        interactionMode: "plan",
      };
      const planGlobalEmit = yield* bus
        .emit(
          { eventType: "plan.escape", scope: { kind: "global" }, title: "Nope" },
          { authority: planAuthority },
        )
        .pipe(Effect.result);
      expect(planGlobalEmit._tag).toBe("Failure");
      const userGlobalSrc = yield* bus.globalSource("User global timer", {
        kind: "timer_interval",
        everyMs: 600_000,
      });
      const agentTriggerUserSrc = yield* bus
        .triggerSourceNow(
          { sourceId: userGlobalSrc.source.id },
          {
            authority: {
              kind: "agent",
              owner: { kind: "thread", threadId: protectedThread },
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          },
        )
        .pipe(Effect.result);
      expect(agentTriggerUserSrc._tag).toBe("Failure");

      // 9. Periodic retention prunes terminal events, paired one-shot listeners, and webhook receipts older than 7 days
      // while keeping monotonic seq strictly increasing.
      const oneShotScheduled = yield* bus.emitGlobal("paired.prune", "Paired prune test", {
        oneShotAction: { kind: "spawn_thread", promptTemplate: "Run once" },
      });
      const seqBeforePrune = oneShotScheduled.event.seq ?? 0;
      expect(seqBeforePrune).toBeGreaterThan(0);
      yield* TestClock.adjust(Duration.days(8));
      yield* bus.runDueWork();
      const oldCancelled = yield* botSql<{ readonly event_id: string }>`
        SELECT event_id FROM event_stream WHERE event_id = ${realEventId!}
      `;
      expect(oldCancelled).toEqual([]);
      const prunedPairedListeners = yield* botSql<{ readonly listener_id: string }>`
        SELECT listener_id FROM event_listeners WHERE listener_id = ${oneShotScheduled.listener!.id}
      `;
      expect(prunedPairedListeners).toEqual([]);
      const oldReceipts = yield* botSql<{ readonly relay_delivery_id: string }>`
        SELECT relay_delivery_id FROM webhook_deliveries WHERE source_id = ${dedupeWh.source.id}
      `;
      expect(oldReceipts).toEqual([]);
      const afterPrune = yield* bus.emitGlobal("post.prune", "After prune");
      expect(afterPrune.event.seq ?? 0).toBeGreaterThan(seqBeforePrune);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
);

it.effect("groups sources and listeners under an automation and toggles the whole container", () =>
  Effect.gen(function* () {
    const bus = yield* userEventBus;
    const thread = ThreadId.make("thread:automation-owner");
    const otherThread = ThreadId.make("thread:automation-other");
    const owner = { kind: "thread", threadId: thread } as const;
    const created = yield* bus.createAutomation(
      { name: "Morning ops" },
      { authority: { kind: "user" }, owner },
    );
    expect(created.automation.enabled).toBe(true);
    expect(created.automation.owner).toEqual(owner);

    const listed = yield* bus.listAutomationsForOwner(owner);
    expect(listed.map((automation) => automation.id)).toEqual([created.automation.id]);

    // Agent-owned callers cannot attach parts to another owner's automation.
    const deniedSource = yield* bus
      .upsertSource(
        {
          automationId: created.automation.id,
          name: "Denied source",
          scope: { kind: "thread", threadId: otherThread },
          config: { kind: "timer_interval", everyMs: 60_000, eventType: "auto.denied" },
        },
        {
          authority: {
            kind: "agent",
            owner: { kind: "thread", threadId: otherThread },
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        },
      )
      .pipe(Effect.result);
    expect(deniedSource._tag).toBe("Failure");
    if (deniedSource._tag === "Failure") {
      expect(deniedSource.failure.message).toContain("Caller does not own that automation.");
    }

    // Parts added while the automation is off start paused, then resume when it is switched on.
    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: false },
      { authority: { kind: "user" } },
    );
    const source = yield* bus.upsertSource({
      automationId: created.automation.id,
      name: "Automation timer",
      scope: { kind: "thread", threadId: thread },
      config: { kind: "timer_interval", everyMs: 600_000, eventType: "auto.tick" },
    });
    const listener = yield* bus.upsertListener({
      automationId: created.automation.id,
      name: "Automation listener",
      owner,
      scope: { kind: "thread", threadId: thread },
      eventTypePattern: "auto.tick",
      action: { kind: "thread_wake", threadId: thread },
    });
    expect(source.source.automationId).toBe(created.automation.id);
    expect(source.source.enabled).toBe(false);
    expect(source.source.nextFireAt).toBeNull();
    expect(listener.listener.automationId).toBe(created.automation.id);
    expect(listener.listener.enabled).toBe(false);

    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: true },
      { authority: { kind: "user" } },
    );
    const snapshot = yield* bus.snapshot();
    const activeSource = snapshot.sources.find((candidate) => candidate.id === source.source.id);
    const activeListener = snapshot.listeners.find(
      (candidate) => candidate.id === listener.listener.id,
    );
    expect(activeSource?.enabled).toBe(true);
    expect(activeSource?.nextFireAt).not.toBeNull();
    expect(activeListener?.enabled).toBe(true);

    // Switching the automation off pauses its sources and blocks manual firing or re-enabling parts.
    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: false },
      { authority: { kind: "user" } },
    );
    const pausedSnapshot = yield* bus.snapshot();
    expect(
      pausedSnapshot.sources.find((candidate) => candidate.id === source.source.id)?.enabled,
    ).toBe(false);
    expect(
      pausedSnapshot.listeners.find((candidate) => candidate.id === listener.listener.id)?.enabled,
    ).toBe(false);
    const blockedSource = yield* bus
      .setSourceEnabled({ sourceId: source.source.id, enabled: true })
      .pipe(Effect.flip);
    expect(blockedSource.message).toContain("Automation is paused");
    const blockedListener = yield* bus
      .setListenerEnabled({ listenerId: listener.listener.id, enabled: true })
      .pipe(Effect.flip);
    expect(blockedListener.message).toContain("Automation is paused");
    const pausedTrigger = yield* bus
      .triggerSourceNow({ sourceId: source.source.id })
      .pipe(Effect.flip);
    expect(pausedTrigger.message).toContain("paused");

    // A part paused explicitly while active stays paused across automation off/on cycles.
    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: true },
      { authority: { kind: "user" } },
    );
    yield* bus.setSourceEnabled({ sourceId: source.source.id, enabled: false });
    yield* bus.setListenerEnabled({ listenerId: listener.listener.id, enabled: false });
    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: false },
      { authority: { kind: "user" } },
    );
    yield* bus.setAutomationEnabled(
      { automationId: created.automation.id, enabled: true },
      { authority: { kind: "user" } },
    );
    const stillPaused = yield* bus.snapshot();
    expect(
      stillPaused.sources.find((candidate) => candidate.id === source.source.id)?.enabled,
    ).toBe(false);
    expect(
      stillPaused.listeners.find((candidate) => candidate.id === listener.listener.id)?.enabled,
    ).toBe(false);
  }).pipe(Effect.provide(makeEventBusTestLayer())),
);
