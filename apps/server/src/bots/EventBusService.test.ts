import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { BotId, EventSourceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "./BotDatabase.ts";
import * as EventBusService from "./EventBusService.ts";

const makeTestLayer = () =>
  EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(NodeCrypto.layer),
  );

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
          return true;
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
          return true;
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
          return attempts >= 2;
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
      // Background sweep ran attempt 1 and left the event pending because executor returned false!
      expect(attempts).toBe(1);

      const stillPending = yield* bus.listUpcomingForScope({ kind: "thread", threadId });
      expect(stillPending).toHaveLength(1);

      // Next sweep retries and marks delivered once executor returns true.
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
          return true;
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

      expect(yield* bus.hasWebhookSource(EventSourceId.make("evtsrc:missing"))).toBe(false);
    }).pipe(Effect.provide(makeTestLayer())),
);
