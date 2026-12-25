import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  EnvironmentId,
  EventSourceId,
  StreamEventId,
  ThreadId,
  quotaResumeListenerId,
  streamEventCapabilities,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import * as BotDatabase from "./BotDatabase.ts";
import * as EventBusService from "./EventBusService.ts";
import { makeEventBusTestLayer, userEventBus } from "./EventBusTestkit.ts";

const USER_AUTH = { authority: { kind: "user" } as const };
const SYSTEM_AUTH = { authority: { kind: "system" } as const };
const remotePair = (peerEnv: EnvironmentId) =>
  Effect.gen(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const evt1 = {
      id: StreamEventId.make("evt:remote-receipt-1"),
      seq: 10,
      sourceId: null,
      eventType: "remote.one",
      scope: { kind: "global" as const },
      urgency: 3 as const,
      createdByEnvironmentId: peerEnv,
      title: "One",
      payload: {},
      deliverAt: nowIso,
      status: "delivered" as const,
      createdAt: nowIso,
      deliveredAt: nowIso,
    };
    const evt2 = {
      ...evt1,
      id: StreamEventId.make("evt:remote-receipt-2"),
      seq: 11,
      eventType: "remote.two",
      title: "Two",
    };
    return [evt1, evt2] as const;
  });

describe("BotDatabase base-schema upgrade (30ce33c06f -> HEAD)", () => {
  it.effect(
    "upgrades a pre-PR 30ce33c06f SQLite database cleanly without losing legacy data or forging system provenance",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);

        // Construct the exact pre-PR 30ce33c06f schema without any new columns
        // (`created_by_thread_id`, `quarantined`, `system_kind`, `seq`, `published_source_id`, etc.).
        yield* sql`
          CREATE TABLE bots (
            bot_id TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            avatar_emoji TEXT,
            avatar_image TEXT,
            accent_color TEXT NOT NULL DEFAULT 'sky',
            category_id TEXT,
            model_selection_json TEXT NOT NULL,
            fallback_model_selections_json TEXT NOT NULL DEFAULT '[]',
            folding_model_selection_json TEXT,
            persona_prompt TEXT NOT NULL DEFAULT '',
            runtime_mode TEXT NOT NULL DEFAULT 'full-access',
            default_thread_lifetime_minutes INTEGER,
            context_release_grace_minutes INTEGER NOT NULL DEFAULT 15,
            dm_thread_id TEXT,
            dm_context_release_after TEXT,
            dm_last_released_at TEXT,
            memory_core TEXT NOT NULL DEFAULT '',
            memory_itches TEXT NOT NULL DEFAULT '',
            memory_journal TEXT NOT NULL DEFAULT '',
            memory_thread_index TEXT NOT NULL DEFAULT '',
            memory_updated_at TEXT,
            last_user_message_at TEXT,
            last_activity_at TEXT,
            last_read_at TEXT,
            last_reflection_at TEXT,
            thread_listener_seeded INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE bot_rooms (
            room_id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            category_id TEXT,
            project_id TEXT,
            lead_bot_id TEXT REFERENCES bots(bot_id) ON DELETE SET NULL,
            mention_hop_count INTEGER NOT NULL DEFAULT 0,
            last_message_at TEXT,
            last_read_at TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE bot_thread_assignments (
            thread_id TEXT PRIMARY KEY,
            bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
            origin_room_id TEXT REFERENCES bot_rooms(room_id) ON DELETE SET NULL,
            assigned_at TEXT NOT NULL,
            lifetime_minutes INTEGER,
            expires_at TEXT,
            expired_at TEXT,
            lifetime_event_id TEXT,
            settled_at TEXT,
            last_folded_run_ordinal INTEGER NOT NULL DEFAULT 0,
            last_folded_at TEXT,
            episode_summary TEXT NOT NULL DEFAULT ''
          )
        `;
        yield* sql`
          CREATE TABLE event_sources (
            source_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            icon TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            scope_kind TEXT NOT NULL,
            scope_id TEXT,
            config_json TEXT NOT NULL,
            target_bot_ids_json TEXT,
            webhook_token_hash TEXT,
            webhook_secret TEXT,
            next_fire_at TEXT,
            last_fired_at TEXT,
            fire_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE event_stream (
            event_id TEXT PRIMARY KEY,
            source_id TEXT REFERENCES event_sources(source_id) ON DELETE SET NULL,
            created_by_bot_id TEXT,
            event_type TEXT NOT NULL,
            scope_kind TEXT NOT NULL,
            scope_id TEXT,
            urgency TEXT NOT NULL DEFAULT '',
            target_bot_ids_json TEXT,
            title TEXT NOT NULL,
            payload_json TEXT NOT NULL DEFAULT '{}',
            deliver_at TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            next_retry_at TEXT,
            created_at TEXT NOT NULL,
            delivered_at TEXT
          )
        `;
        yield* sql`
          CREATE TABLE event_listeners (
            listener_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            once INTEGER NOT NULL DEFAULT 0,
            owner_kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            scope_kind TEXT NOT NULL,
            scope_id TEXT,
            source_id TEXT REFERENCES event_sources(source_id) ON DELETE CASCADE,
            event_type_pattern TEXT NOT NULL,
            filter_json TEXT NOT NULL DEFAULT '[]',
            action_kind TEXT NOT NULL,
            action_config_json TEXT NOT NULL,
            runtime_mode_ceiling TEXT NOT NULL DEFAULT 'full-access',
            last_triggered_at TEXT,
            trigger_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE event_deliveries (
            event_id TEXT NOT NULL REFERENCES event_stream(event_id) ON DELETE CASCADE,
            listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
            outcome TEXT NOT NULL DEFAULT 'handled',
            delivered_at TEXT NOT NULL,
            PRIMARY KEY (event_id, listener_id)
          )
        `;

        yield* sql`
          INSERT INTO bots (bot_id, handle, name, model_selection_json, created_at, updated_at)
          VALUES ('bot:legacy', 'legacy', 'Legacy Bot', '{"provider":"codex","model":"gpt-5.4"}', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO event_sources (source_id, kind, name, enabled, scope_kind, scope_id, config_json, target_bot_ids_json, created_at, updated_at)
          VALUES
            ('evtsrc:legacy-target', 'timer_interval', 'Legacy Targeted', 1, 'global', NULL, '{"kind":"timer_interval","everyMs":60000}', '["bot:legacy"]', ${now}, ${now}),
            ('evtsrc:legacy-reserved-type', 'timer_interval', 'Legacy Reserved Type', 1, 'global', NULL, '{"kind":"timer_interval","everyMs":60000,"eventType":"thread.completed"}', NULL, ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO event_listeners (
            listener_id, name, enabled, once, owner_kind, owner_id, scope_kind, scope_id,
            source_id, event_type_pattern, filter_json, action_kind, action_config_json,
            runtime_mode_ceiling, created_at, updated_at
          ) VALUES
            ('evtlis:legacy-paused', 'Paused listener', 0, 0, 'bot', 'bot:legacy', 'bot', 'bot:legacy', NULL, 'custom.*', '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:legacy"}', 'full-access', ${now}, ${now}),
            ('evtlis:legacy-src-bound', 'Legacy bound', 1, 0, 'bot', 'bot:legacy', 'global', NULL, 'evtsrc:legacy-target', 'timer.*', '[]', 'bot_inbox', '{"kind":"bot_inbox","botId":"bot:legacy"}', 'full-access', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO event_stream (
            event_id, source_id, created_by_bot_id, event_type, scope_kind, scope_id,
            urgency, target_bot_ids_json, title, payload_json, deliver_at, status, created_at, delivered_at
          ) VALUES
            ('evt:legacy-spoof-name', NULL, NULL, 'thread.completed', 'global', NULL, 'normal', NULL, 'Old event with system name', '{}', ${now}, 'delivered', ${now}, ${now}),
            ('evt:legacy-pending-restricted', 'evtsrc:legacy-target', NULL, 'timer.interval', 'global', NULL, 'normal', '["bot:legacy"]', 'Restricted', '{}', ${now}, 'pending', ${now}, NULL)
        `;

        // Must upgrade cleanly in-place with zero SQL errors!
        yield* BotDatabase.bootstrapBotDatabaseForTest(sql);

        // Legacy event with reserved name must NEVER be retroactively granted created_by_system = 1!
        const legacyEvent = yield* sql<{
          readonly created_by_system: number;
          readonly urgency: string;
        }>`SELECT created_by_system, urgency FROM event_stream WHERE event_id = 'evt:legacy-spoof-name'`;
        expect(legacyEvent).toEqual([{ created_by_system: 0, urgency: "normal" }]);

        // Legacy target_bot_ids_json source, bound listener, and pending event are safely quarantined/paused non-destructively!
        const src = yield* sql<{
          readonly enabled: number;
          readonly quarantined: number;
          readonly target_bot_ids_json: string | null;
        }>`SELECT enabled, quarantined, target_bot_ids_json FROM event_sources WHERE source_id = 'evtsrc:legacy-target'`;
        expect(src).toEqual([
          { enabled: 1, quarantined: 1, target_bot_ids_json: '["bot:legacy"]' },
        ]);

        // Legacy non-system source configured with a reserved system eventType is quarantined non-destructively.
        const reservedSrc = yield* sql<{
          readonly enabled: number;
          readonly quarantined: number;
          readonly config_json: string;
        }>`SELECT enabled, quarantined, config_json FROM event_sources WHERE source_id = 'evtsrc:legacy-reserved-type'`;
        expect(reservedSrc).toEqual([
          {
            enabled: 1,
            quarantined: 1,
            config_json: '{"kind":"timer_interval","everyMs":60000,"eventType":"thread.completed"}',
          },
        ]);

        const pausedLis = yield* sql<{ readonly user_paused: number }>`
          SELECT user_paused FROM event_listeners WHERE listener_id = 'evtlis:legacy-paused'
        `;
        expect(pausedLis).toEqual([{ user_paused: 1 }]);

        const boundLis = yield* sql<{
          readonly enabled: number;
          readonly quarantined: number;
        }>`
          SELECT enabled, quarantined FROM event_listeners WHERE listener_id = 'evtlis:legacy-src-bound'
        `;
        expect(boundLis).toEqual([{ enabled: 1, quarantined: 1 }]);

        const pendingEvt = yield* sql<{
          readonly status: string;
          readonly quarantined: number;
          readonly source_id: string | null;
          readonly published_source_id: string | null;
        }>`
          SELECT status, quarantined, source_id, published_source_id FROM event_stream WHERE event_id = 'evt:legacy-pending-restricted'
        `;
        expect(pendingEvt).toEqual([
          {
            status: "pending",
            quarantined: 1,
            source_id: "evtsrc:legacy-target",
            published_source_id: null,
          },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("EventBusService hardening invariants", () => {
  it.effect(
    "preserves published_source_id in peer pulls after source deletion and blocks SQL provenance tampering",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sql = yield* BotDatabase.BotDatabase;
        yield* bus.registerActionExecutor(() => Effect.succeed("handled" as const));
        const src = (yield* bus.globalSource("Audit timer", {
          kind: "timer_interval",
          everyMs: 600_000,
          eventType: "audit.tick",
        })).source;

        const emitted = (yield* bus.emit(
          {
            sourceId: src.id,
            eventType: "audit.tick",
            scope: { kind: "global" },
            title: "Audit tick",
          },
          SYSTEM_AUTH,
        )).event;

        // Delete the source: FK ON DELETE SET NULL clears source_id, while published_source_id remains intact.
        yield* bus.deleteSource({ sourceId: src.id });
        const pulled = yield* bus.pullEventsForPeer(
          { scope: { kind: "global" }, afterSeq: 0, sourceId: src.id, limit: 10 },
          null,
        );
        expect(pulled.events.map((e) => e.id)).toEqual([emitted.id]);
        expect(pulled.events[0]?.sourceId).toBe(src.id);

        // Expanded SQLite immutability trigger blocks mutating provenance, payload, and published_source_id.
        const tamperSystem = yield* sql`
          UPDATE event_stream SET created_by_system = 0 WHERE event_id = ${emitted.id}
        `.pipe(Effect.result);
        expect(tamperSystem._tag).toBe("Failure");

        const tamperSource = yield* sql`
          UPDATE event_stream SET published_source_id = NULL WHERE event_id = ${emitted.id}
        `.pipe(Effect.result);
        expect(tamperSource._tag).toBe("Failure");

        const tamperPayload = yield* sql`
          UPDATE event_stream SET payload_json = '{"tampered":true}' WHERE event_id = ${emitted.id}
        `.pipe(Effect.result);
        expect(tamperPayload._tag).toBe("Failure");
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "delivers already-sequenced terminal pull_request and thread_watch events across retry even after source disable",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const threadId = ThreadId.make("thread:terminal-retry");
        const prSrcId = EventSourceId.make(`evtsrc:pr:${threadId}:github.com/org/repo#7`);
        yield* bus.syncSystemSource({
          id: prSrcId,
          name: "PR #7",
          enabled: true,
          scope: { kind: "thread", threadId },
          config: {
            kind: "pull_request",
            host: "github.com",
            repository: "org/repo",
            number: 7,
            url: "https://github.com/org/repo/pull/7",
          },
          nextFireAt: null,
        });
        yield* bus.listenForWake(
          threadId,
          "PR #7 watcher",
          "pr.*",
          { once: true, scope: { kind: "thread", threadId }, sourceId: prSrcId },
          { ...SYSTEM_AUTH, systemKind: "pull_request_watch" },
        );

        let attempts = 0;
        const delivered: Array<string> = [];
        yield* bus.registerActionExecutor(({ event }) =>
          Effect.sync(() => {
            attempts += 1;
            if (attempts === 1) return "retry" as const;
            delivered.push(event.eventType);
            return "handled" as const;
          }),
        );

        yield* bus.emit(
          {
            sourceId: prSrcId,
            eventType: "pr.merged",
            scope: { kind: "thread", threadId },
            title: "PR #7 merged",
          },
          SYSTEM_AUTH,
        );
        expect(attempts).toBe(1);
        expect(delivered).toEqual([]);
        expect(yield* bus.hasPendingEventsForSource(prSrcId)).toBe(true);

        // Disable the terminal watch source while the event is waiting to retry.
        yield* bus.syncSystemSource({
          id: prSrcId,
          name: "PR #7",
          enabled: false,
          scope: { kind: "thread", threadId },
          config: {
            kind: "pull_request",
            host: "github.com",
            repository: "org/repo",
            number: 7,
            url: "https://github.com/org/repo/pull/7",
          },
          nextFireAt: null,
        });

        yield* TestClock.adjust(Duration.minutes(2));
        yield* bus.runDueWork();
        expect(delivered).toEqual(["pr.merged"]);
        expect(yield* bus.hasPendingEventsForSource(prSrcId)).toBe(false);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "disarms a blocking listener on max flush-retry exhaustion so blocked sibling wakes do not strand",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const threadId = ThreadId.make("thread:blocker-exhaust");
        const delivered: Array<string> = [];

        const blocker = (yield* bus.listenForWake(threadId, "failing-blocker", "gate.fail", {
          enabled: true,
          debounceMs: 1_000,
          once: true,
          awaitMode: "snoozed",
          blocking: true,
          scope: { kind: "thread", threadId },
        })).listener;
        const sibling = (yield* bus.listenForWake(threadId, "sibling-wake", "sibling.ping", {
          scope: { kind: "thread", threadId },
        })).listener;

        yield* bus.registerActionExecutor(({ listener, group }) =>
          Effect.sync(() => {
            if (listener.id === blocker.id) return "retry" as const;
            delivered.push(...group.events.map((e) => e.eventType));
            return "handled" as const;
          }),
        );

        // Buffer a blocked sibling wake and a debounced blocker event.
        yield* bus.emit({
          eventType: "sibling.ping",
          scope: { kind: "thread", threadId },
          title: "Sibling",
        });
        yield* bus.emit({
          eventType: "gate.fail",
          scope: { kind: "thread", threadId },
          title: "Gate",
        });
        expect(delivered).toEqual([]);

        // Advance past debounce and exhaust all flush retries on blocker.
        for (let i = 0; i < 6; i += 1) {
          yield* TestClock.adjust(Duration.minutes(20));
          yield* bus.runDueWork();
        }

        // Blocker is now disarmed and sibling wake flushed cleanly!
        const reloadedBlocker = yield* bus.getListener(blocker.id);
        expect(reloadedBlocker?.blocking).toBe(false);
        expect(reloadedBlocker?.awaitMode).toBe("none");
        expect(delivered).toEqual(["sibling.ping"]);
        expect(yield* bus.getListener(sibling.id)).not.toBeNull();
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect.each([0, 1000])("keeps the remote retry batch stable with debounce %i", (debounceMs) =>
    Effect.gen(function* () {
      const bus = yield* userEventBus;
      const peerEnv = EnvironmentId.make("env:peer-retry");
      const { listener } = yield* bus.listenForSpawn("remote-retry", "remote.*", "Process", {
        sourceEnvironmentId: peerEnv,
        ...(debounceMs ? { debounceMs } : {}),
      });
      const attempts: Array<{ key: string | undefined; ids: readonly string[]; primary: string }> =
        [];
      yield* bus.registerActionExecutor(({ event, group, deliveryKey }) =>
        Effect.sync(() => {
          attempts.push({
            key: deliveryKey,
            ids: group.events.map((e) => e.id),
            primary: event.id,
          });
          return attempts.length === 1 ? ("retry" as const) : ("handled" as const);
        }),
      );
      const [evt1, evt2] = yield* remotePair(peerEnv);
      const send = (events: readonly (typeof evt1)[]) =>
        bus.deliverRemoteEventGroup({
          listenerId: listener.id,
          remoteLogId: "log",
          reason: "immediate",
          events,
        });
      const evt3 = { ...evt2, id: StreamEventId.make("evt:remote-receipt-3"), seq: 12 };
      yield* send([evt1, evt2]);

      if (debounceMs) {
        yield* TestClock.adjust("2 seconds");
        yield* bus.runDueWork();
      }
      yield* send([evt1, evt2, evt3]);
      if (debounceMs) {
        yield* TestClock.adjust("31 seconds");
        yield* bus.runDueWork();
        yield* bus.runDueWork();
      } else {
        yield* send([evt1, evt2, evt3]);
      }
      expect(attempts.map((a) => a.ids)).toEqual([
        [evt1.id, evt2.id],
        [evt1.id, evt2.id],
        [evt3.id],
      ]);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(attempts[2]?.key).not.toBe(attempts[0]?.key);
    }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "deduplicates remote event deliveries across cursor write failures via event_remote_receipts",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const peerEnv = EnvironmentId.make("env:peer-receipts");
        const deliveredIds: Array<string> = [];
        yield* bus.registerActionExecutor(({ group }) =>
          Effect.sync(() => {
            deliveredIds.push(...group.events.map((e) => e.id));
            return "handled" as const;
          }),
        );

        const lis = (yield* bus.listenForSpawn(
          "remote-receipt-listener",
          "remote.*",
          "Handle remote",
          { sourceEnvironmentId: peerEnv },
        )).listener;

        const [evt1, evt2] = yield* remotePair(peerEnv);

        const first = yield* bus.deliverRemoteEventGroup({
          listenerId: lis.id,
          remoteLogId: "log-peer-1",
          events: [evt1],
          reason: "immediate",
        });
        expect(first.status).toBe("delivered");
        expect(deliveredIds).toEqual([evt1.id]);

        // Replaying evt1 alone is a no-op duplicate (dropped without invoking executor).
        const dup = yield* bus.deliverRemoteEventGroup({
          listenerId: lis.id,
          remoteLogId: "log-peer-1",
          events: [evt1],
          reason: "immediate",
        });
        expect(dup.status).toBe("dropped");
        expect(deliveredIds).toEqual([evt1.id]);

        // Replaying [evt1, evt2] (cursor write failed while remote tail grew) delivers ONLY evt2!
        const grown = yield* bus.deliverRemoteEventGroup({
          listenerId: lis.id,
          remoteLogId: "log-peer-1",
          events: [evt1, evt2],
          reason: "immediate",
        });
        expect(grown.status).toBe("delivered");
        expect(deliveredIds).toEqual([evt1.id, evt2.id]);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "protects quota_resume listeners from agent tampering, lifetime deadlines from user cancel, and unlinked peer subscriptions from manual re-enable",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const threadId = ThreadId.make("thread:auth-hardening");
        const unlinkedPeer = EnvironmentId.make("env:unlinked-peer");
        const agentAuth: EventBusService.EventCallerAuthority = {
          kind: "agent",
          owner: { kind: "thread", threadId },
          runtimeMode: "full-access",
          interactionMode: "default",
        };

        // 1. Agent cannot create or delete a quota_resume system listener.
        const quotaId = quotaResumeListenerId(threadId);
        const agentCreateQuota = yield* bus
          .listenForWake(
            threadId,
            "Fake quota resume",
            "quota.refilled",
            { id: quotaId },
            { authority: agentAuth },
          )
          .pipe(Effect.result);
        expect(agentCreateQuota._tag).toBe("Failure");

        yield* bus.listenForWake(
          threadId,
          "Real quota resume",
          "quota.refilled",
          { id: quotaId },
          { ...SYSTEM_AUTH, systemKind: "quota_resume" },
        );
        const agentDeleteQuota = yield* bus
          .deleteListener({ listenerId: quotaId }, { authority: agentAuth })
          .pipe(Effect.result);
        expect(agentDeleteQuota._tag).toBe("Failure");

        // 2. Non-system callers cannot cancel a thread.lifetime_expired deadline event.
        const futureIso = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.hours(2)),
        );
        const deadline = (yield* bus.emit(
          {
            eventType: "thread.lifetime_expired",
            scope: { kind: "thread", threadId },
            title: "Deadline",
            deliverAt: futureIso,
          },
          SYSTEM_AUTH,
        )).event;
        const userCancel = yield* bus.cancelEvent({ eventId: deadline.id }).pipe(Effect.result);
        expect(userCancel._tag).toBe("Failure");
        const sysCancel = yield* bus.cancelEvent({ eventId: deadline.id }, SYSTEM_AUTH);
        expect(sysCancel.cancelled).toBe(true);

        // 3. Re-enabling a remote subscription for an unlinked peer is rejected.
        const remoteLis = (yield* bus.upsertListener(
          {
            name: "Unlinked peer listener",
            enabled: false,
            owner: { kind: "global" },
            scope: { kind: "global" },
            sourceEnvironmentId: unlinkedPeer,
            eventTypePattern: "peer.*",
            action: { kind: "spawn_thread", promptTemplate: "Peer" },
          },
          SYSTEM_AUTH,
        )).listener;
        const reenableUnlinked = yield* bus
          .setListenerEnabled({ listenerId: remoteLis.id, enabled: true })
          .pipe(Effect.result);
        expect(reenableUnlinked._tag).toBe("Failure");

        // 4. Linked callers can still read/copy events across scopes (scope is not a fence),
        //    while forbidThreadSpawning still blocks deferred spawn_thread actions.
        const globalEvt = (yield* bus.emitGlobal("shared.global", "Shared global event", {
          payload: { note: "visible" },
        })).event;
        const linkedAuth = {
          kind: "agent" as const,
          owner: { kind: "thread" as const, threadId },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          forbidThreadSpawning: true,
        };
        const linkedCopy = yield* bus
          .emit(
            {
              copyFromEventId: globalEvt.id,
              scope: { kind: "thread", threadId },
              deliverAt: futureIso,
            },
            { authority: linkedAuth },
          )
          .pipe(Effect.result);
        expect(linkedCopy._tag).toBe("Success");

        const fencedSpawnListener = yield* bus
          .upsertListener(
            {
              name: "Fenced spawn",
              owner: { kind: "thread", threadId },
              scope: { kind: "thread", threadId },
              eventTypePattern: "ping",
              action: { kind: "spawn_thread", promptTemplate: "Spawned" },
            },
            { authority: linkedAuth },
          )
          .pipe(Effect.result);
        expect(fencedSpawnListener._tag).toBe("Failure");
      }).pipe(Effect.provide(makeEventBusTestLayer({ linkedPeers: new Set() }))),
  );

  it.effect(
    "rejects source kind mutation, survives repeated DB bootstrap with trigger installed, and preserves quarantined legacy retention rows",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sql = yield* BotDatabase.BotDatabase;
        yield* bus.registerActionExecutor(() => Effect.succeed("handled" as const));
        const src = (yield* bus.globalSource("Immutable kind timer", {
          kind: "timer_interval",
          everyMs: 600_000,
          eventType: "kind.tick",
        })).source;

        const emitted = (yield* bus.emit(
          {
            sourceId: src.id,
            eventType: "kind.tick",
            scope: { kind: "global" },
            title: "Tick",
          },
          SYSTEM_AUTH,
        )).event;

        // Changing an existing source's kind (e.g. timer -> webhook) is rejected cleanly.
        const retype = yield* bus
          .globalSource(
            "Immutable kind timer",
            { kind: "webhook", signature: null },
            { id: src.id },
          )
          .pipe(Effect.result);
        expect(retype._tag).toBe("Failure");

        const log = yield* sql`SELECT log_id, next_seq FROM event_stream_meta`;
        yield* sql`ALTER TABLE event_stream_meta DROP COLUMN pruned_through_seq`;
        yield* BotDatabase.bootstrapBotDatabaseForTest(sql);
        expect(yield* sql`SELECT log_id, next_seq FROM event_stream_meta`).toEqual(log);
        const evtRow = yield* sql<{ readonly is_webhook: number }>`
          SELECT is_webhook FROM event_stream WHERE event_id = ${emitted.id}
        `;
        expect(evtRow[0]?.is_webhook).toBe(0);

        // Retention pruning preserves quarantined legacy webhook deliveries and target_bot_ids_json rows.
        yield* sql`ALTER TABLE event_stream ADD COLUMN target_bot_ids_json TEXT`;
        yield* sql`
          INSERT INTO event_sources (
            source_id, kind, name, enabled, quarantined, default_urgency,
            scope_kind, scope_id, config_json, created_at, updated_at
          ) VALUES (
            'evtsrc:legacy-q', 'webhook', 'Legacy Q', 0, 1, '3',
            'global', NULL, '{"kind":"webhook","signature":null}',
            '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO event_stream (
            event_id, seq, source_id, published_source_id, event_type, scope_kind, scope_id,
            urgency, title, payload_json, deliver_at, status, created_at, delivered_at,
            target_bot_ids_json
          ) VALUES (
            'evt:legacy-retained', 0, 'evtsrc:legacy-q', 'evtsrc:legacy-q', 'webhook.received',
            'global', NULL, '3', 'Legacy', '{}',
            '2020-01-01T00:00:00.000Z', 'delivered', '2020-01-01T00:00:00.000Z',
            '2020-01-01T00:00:00.000Z', '["bot:legacy"]'
          )
        `;
        yield* sql`
          INSERT INTO webhook_deliveries (source_id, relay_delivery_id, event_id, received_at)
          VALUES ('evtsrc:legacy-q', 'relay-legacy-1', 'evt:legacy-retained', '2020-01-01T00:00:00.000Z')
        `;
        // Also insert a pending source-less legacy bot-targeted row with legacy string urgency
        // ('silent') to verify quarantine runs BEFORE normalization so quarantined rows are never mutated.
        yield* sql`
          INSERT INTO event_stream (
            event_id, seq, source_id, published_source_id, event_type, scope_kind, scope_id,
            urgency, title, payload_json, deliver_at, status, created_at, delivered_at,
            target_bot_ids_json
          ) VALUES (
            'evt:legacy-pending-bot', 0, NULL, NULL, 'legacy.targeted',
            'global', NULL, 'silent', 'Legacy pending', '{}',
            '2020-01-01T00:00:00.000Z', 'pending', '2020-01-01T00:00:00.000Z',
            NULL, '["bot:legacy"]'
          )
        `;
        // Run upgrade bootstrap so legacy rows are stamped quarantined = 1 and protected by triggers.
        yield* BotDatabase.bootstrapBotDatabaseForTest(sql);
        const legacyUrgencyRow = yield* sql<{
          readonly urgency: string;
          readonly quarantined: number;
        }>`
          SELECT urgency, quarantined FROM event_stream WHERE event_id = 'evt:legacy-pending-bot'
        `;
        expect(legacyUrgencyRow).toEqual([{ urgency: "silent", quarantined: 1 }]);

        // Quarantined legacy rows are hidden from snapshot and blocked from edit/resume/cancel/copy/SQL delete.
        const snapWithLegacy = yield* bus.snapshot({});
        expect(snapWithLegacy.upcomingEvents.some((e) => e.id === "evt:legacy-pending-bot")).toBe(
          false,
        );
        expect(
          (snapWithLegacy.recentEvents ?? []).some((e) => e.id === "evt:legacy-retained"),
        ).toBe(false);
        const editLegacy = yield* bus
          .editEvent(
            { eventId: StreamEventId.make("evt:legacy-pending-bot"), paused: false },
            undefined,
            USER_AUTH.authority,
          )
          .pipe(Effect.result);
        expect(editLegacy._tag).toBe("Failure");
        const cancelLegacy = yield* bus
          .cancelEvent({ eventId: StreamEventId.make("evt:legacy-pending-bot") })
          .pipe(Effect.result);
        expect(cancelLegacy._tag).toBe("Failure");
        const copyLegacy = yield* bus
          .emit({
            eventType: "copied.legacy",
            scope: { kind: "global" },
            copyFromEventId: StreamEventId.make("evt:legacy-retained"),
          })
          .pipe(Effect.result);
        expect(copyLegacy._tag).toBe("Failure");
        const sqlDeleteLegacy = yield* sql`
          DELETE FROM event_stream WHERE event_id = 'evt:legacy-retained'
        `.pipe(Effect.result);
        expect(sqlDeleteLegacy._tag).toBe("Failure");

        yield* TestClock.adjust(Duration.days(10));
        yield* bus.runDueWork();

        const retainedEvt = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM event_stream WHERE event_id = 'evt:legacy-retained'
        `;
        expect(retainedEvt).toEqual([{ event_id: "evt:legacy-retained" }]);
        const retainedWh = yield* sql<{ readonly relay_delivery_id: string }>`
          SELECT relay_delivery_id FROM webhook_deliveries WHERE relay_delivery_id = 'relay-legacy-1'
        `;
        expect(retainedWh).toEqual([{ relay_delivery_id: "relay-legacy-1" }]);
        // Normal 10-day-old terminal non-legacy event WAS pruned.
        const prunedNormal = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM event_stream WHERE event_id = ${emitted.id}
        `;
        expect(prunedNormal).toEqual([]);

        // Re-running bootstrap must NEVER sequence legacy target_bot_ids_json delivered/failed rows
        // or expose them to peer pull.
        yield* BotDatabase.bootstrapBotDatabaseForTest(sql);
        const legacySeqRows = yield* sql<{ readonly seq: number }>`
          SELECT seq FROM event_stream WHERE event_id = 'evt:legacy-retained'
        `;
        expect(legacySeqRows).toEqual([{ seq: 0 }]);
        const globalPull = yield* bus.pullEventsForPeer(
          { scope: { kind: "global" }, afterSeq: 0, limit: 50 },
          null,
        );
        expect(globalPull.events.some((e) => e.id === "evt:legacy-retained")).toBe(false);

        // Per-scope retention pruning: pruning an old global event MUST NOT trigger retentionGap
        // on an unrelated thread scope!
        const cleanThread = ThreadId.make("thread:per-scope-prune");
        const threadEvt = (yield* bus.emit(
          {
            eventType: "thread.completed",
            scope: { kind: "thread", threadId: cleanThread },
            title: "Thread done",
          },
          SYSTEM_AUTH,
        )).event;
        const threadPull = yield* bus.pullEventsForPeer(
          { scope: { kind: "thread", threadId: cleanThread }, afterSeq: 0, limit: 50 },
          null,
        );
        expect(threadPull.retentionGap).toBe(false);
        expect(threadPull.events.some((e) => e.id === threadEvt.id)).toBe(true);

        // Fenced peer pull MUST NOT leak unrelated global latestSeq or trigger false retentionGap
        // when scopePrunedThroughSeq <= restriction.minSeq.
        const fencedMinSeq = Math.max(0, (threadEvt.seq ?? 1) - 1);
        yield* bus.emitGlobal("unrelated.global.activity", "Unrelated global");
        const fencedPull = yield* bus.pullEventsForPeer(
          { scope: { kind: "thread", threadId: cleanThread }, afterSeq: 0, limit: 50 },
          null,
          { minSeq: fencedMinSeq, systemLifecycleOnly: true },
        );
        expect(fencedPull.retentionGap).toBe(false);
        expect(fencedPull.latestSeq).toBe(threadEvt.seq);
        expect(fencedPull.oldestAvailableSeq).toBe(threadEvt.seq);

        // cleanupScope preserves quarantined/legacy rows AND peer thread pull grants so deleted
        // thread tombstones stay readable by previously authorized fenced peers.
        yield* bus.grantPeerThreadPullAccess("peer-session-1", cleanThread, 0);
        yield* sql`
          INSERT INTO event_stream (
            event_id, seq, source_id, published_source_id, event_type, scope_kind, scope_id,
            urgency, title, payload_json, deliver_at, status, created_at, delivered_at,
            target_bot_ids_json
          ) VALUES (
            'evt:legacy-thread-preserved', 0, NULL, NULL, 'legacy.note',
            'thread', ${cleanThread}, '3', 'Legacy thread row', '{}',
            '2020-01-01T00:00:00.000Z', 'delivered', '2020-01-01T00:00:00.000Z',
            '2020-01-01T00:00:00.000Z', '["bot:legacy"]'
          )
        `;
        yield* BotDatabase.bootstrapBotDatabaseForTest(sql);
        yield* bus.cleanupScope({ kind: "thread", threadId: cleanThread });
        const preservedLegacyThreadRow = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM event_stream WHERE event_id = 'evt:legacy-thread-preserved'
        `;
        expect(preservedLegacyThreadRow).toEqual([{ event_id: "evt:legacy-thread-preserved" }]);
        const preservedGrant = yield* bus.getPeerThreadPullGrant("peer-session-1", cleanThread);
        expect(preservedGrant).toEqual({ minSeq: 0, logId: expect.any(String) });
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "prevents payload spoofing of createdBySystem in filters, blocks user edits on thread.lifetime_expired, and creates bot schedules atomically",
    () =>
      Effect.gen(function* () {
        const bus = yield* userEventBus;
        const sql = yield* BotDatabase.BotDatabase;
        const deliveredTypes: Array<string> = [];
        yield* bus.registerActionExecutor(({ event }) =>
          Effect.sync(() => {
            deliveredTypes.push(event.eventType);
            return "handled" as const;
          }),
        );

        // 1. Untrusted payload cannot spoof createdBySystem: true in listener filters.
        yield* bus.listenForSpawn("System-only listener", "spoof.*", "Sys", {
          filters: [{ fieldPath: "createdBySystem", equals: "true" }],
        });
        yield* bus.emitGlobal("spoof.attempt", "Spoof", {
          payload: { createdBySystem: true, isWebhook: true },
        });
        expect(deliveredTypes).toEqual([]);

        // 2. Non-system editEvent cannot cancel or edit thread.lifetime_expired even when callerOwner is undefined.
        const nowDt = yield* DateTime.now;
        const futureIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(1)));
        const deadlineThread = ThreadId.make("thread:deadline-edit-guard");
        const deadlineEvt = (yield* bus.emit(
          {
            eventType: "thread.lifetime_expired",
            scope: { kind: "thread", threadId: deadlineThread },
            title: "Deadline",
            deliverAt: futureIso,
          },
          SYSTEM_AUTH,
        )).event;
        const userCancel = yield* bus
          .editEvent({ eventId: deadlineEvt.id, cancel: true }, undefined, USER_AUTH.authority)
          .pipe(Effect.result);
        expect(userCancel._tag).toBe("Failure");

        // 3. createBotSchedule atomically creates source + listener with UTC timeZone,
        // rejects missing bots, and rejects reserved system event types.
        const missingBot = yield* bus
          .createBotSchedule({
            botId: BotId.make("bot:missing"),
            name: "Missing bot schedule",
            schedule: { kind: "timer_fixed_time", timeOfDay: "09:00", timeZone: "UTC" },
            actionKind: "bot_inbox",
          })
          .pipe(Effect.result);
        expect(missingBot._tag).toBe("Failure");

        const activeBotId = BotId.make("bot:sched-atomic");
        const nowIso = DateTime.formatIso(nowDt);
        yield* sql`
          INSERT INTO bots (
            bot_id, name, handle, model_selection_json, archived, created_at, updated_at
          ) VALUES (
            ${activeBotId}, 'Sched Bot', 'schedbot', '{}', 0, ${nowIso}, ${nowIso}
          )
        `;
        const reservedSched = yield* bus
          .createBotSchedule({
            botId: activeBotId,
            name: "Spoof quota refill",
            schedule: {
              kind: "timer_fixed_time",
              timeOfDay: "08:30",
              timeZone: "UTC",
              eventType: "quota.refilled",
            },
            actionKind: "bot_inbox",
          })
          .pipe(Effect.result);
        expect(reservedSched._tag).toBe("Failure");

        const created = yield* bus.createBotSchedule({
          botId: activeBotId,
          name: "Morning check-in",
          schedule: {
            kind: "timer_fixed_time",
            timeOfDay: "08:30",
            timeZone: "UTC",
            eventType: "timer.fixed_time",
          },
          actionKind: "bot_inbox",
          defaultUrgency: 3,
        });
        expect(created.source.scope).toEqual({ kind: "bot", botId: activeBotId });
        expect(created.source.config).toMatchObject({
          kind: "timer_fixed_time",
          timeOfDay: "08:30",
          timeZone: "UTC",
        });
        expect(created.listener.sourceId).toBe(created.source.id);
        expect(created.listener.owner).toEqual({ kind: "bot", botId: activeBotId });
        expect(created.listener.eventTypePattern).toBe("*");

        // Editing a bot schedule's eventType keeps its generated listener matching, and
        // metadata-only edits on an enabled interval source preserve its nextFireAt.
        const intervalSched = yield* bus.createBotSchedule({
          botId: activeBotId,
          name: "Weekly digest",
          schedule: {
            kind: "timer_interval",
            everyMs: 600_000,
            eventType: "timer.digest",
          },
          actionKind: "bot_inbox",
        });
        const initialNextFireAt = intervalSched.source.nextFireAt;
        expect(initialNextFireAt).not.toBeNull();
        yield* TestClock.adjust(Duration.minutes(5));
        const renamedInterval = (yield* bus.upsertSource({
          id: intervalSched.source.id,
          name: "Weekly digest renamed",
          scope: intervalSched.source.scope,
          config: {
            kind: "timer_interval",
            everyMs: 600_000,
            eventType: "timer.digest_v2",
          },
        })).source;
        expect(renamedInterval.nextFireAt).toBe(initialNextFireAt);
        yield* TestClock.adjust(Duration.minutes(6));
        yield* bus.runDueWork();
        expect(deliveredTypes).toContain("timer.digest_v2");

        // 4. runDueWork self-heals a stranded paused delivery on an already-enabled listener.
        const strandedLis = (yield* bus.listenForSpawn(
          "Stranded pause listener",
          "stranded.*",
          "Stranded",
          { enabled: false, pauseBehavior: "buffer" },
        )).listener;
        yield* bus.emitGlobal("stranded.ping", "Stranded ping");
        // Simulate crash between re-enabling listener in SQLite and flushing buffered rows.
        yield* sql`
          UPDATE event_listeners SET enabled = 1, user_paused = 0 WHERE listener_id = ${strandedLis.id}
        `;
        expect(deliveredTypes).not.toContain("stranded.ping");
        yield* bus.runDueWork();
        expect(deliveredTypes).toContain("stranded.ping");
        // Quarantine triggers block destructive delete/update on quarantined sources & listeners,
        // while deleting a live source that owns mixed quarantined stream rows succeeds cleanly.
        const nowQuarantine = DateTime.formatIso(yield* DateTime.now);
        const liveWithMixed = (yield* bus.globalSource("Mixed live source", {
          kind: "timer_interval",
          everyMs: 600_000,
          eventType: "mixed.tick",
        })).source;
        yield* sql`
          INSERT INTO event_stream (
            event_id, seq, source_id, published_source_id, created_by_system, event_type,
            scope_kind, scope_id, urgency, title, payload_json, deliver_at, status,
            quarantined, created_at
          ) VALUES (
            'evt:mixed-quarantined-pending', 0, ${liveWithMixed.id}, ${liveWithMixed.id}, 0,
            'mixed.tick', 'global', NULL, 3, 'Legacy pending', '{}', ${nowQuarantine}, 'pending',
            1, ${nowQuarantine}
          )
        `;
        yield* bus.deleteSource({ sourceId: liveWithMixed.id });
        const mixedSurviving = yield* sql<{
          readonly source_id: string | null;
          readonly status: string;
        }>`
          SELECT source_id, status FROM event_stream WHERE event_id = 'evt:mixed-quarantined-pending'
        `;
        expect(mixedSurviving).toEqual([{ source_id: null, status: "pending" }]);

        // Attempting to delete a quarantined source or listener fails cleanly (non-destructive).
        yield* sql`
          INSERT INTO event_sources (
            source_id, kind, name, enabled, scope_kind, scope_id, config_json,
            quarantined, created_at, updated_at
          ) VALUES (
            'evtsrc:q-protected', 'timer_interval', 'Quarantined', 1, 'global', NULL,
            '{"kind":"timer_interval","everyMs":60000}', 1, ${nowQuarantine}, ${nowQuarantine}
          )
        `;
        const delQuarantinedSrc = yield* bus
          .deleteSource({ sourceId: EventSourceId.make("evtsrc:q-protected") })
          .pipe(Effect.result);
        expect(delQuarantinedSrc._tag).toBe("Failure");

        // System-managed pending timers (snooze expiry, quota fallback) cannot be edited or
        // cancelled via user authority, and streamEventCapabilities reports them read-only.
        const snoozeEvtId = StreamEventId.make("evt:protected-snooze");
        const quotaEvtId = StreamEventId.make("evt:protected-quota");
        const futureDeliver = DateTime.formatIso(
          DateTime.addDuration(yield* DateTime.now, Duration.hours(1)),
        );
        yield* bus.emit(
          {
            eventType: "thread.snooze_expired",
            scope: { kind: "thread", threadId: ThreadId.make("thread:sys-protect") },
            deliverAt: futureDeliver,
            title: "Snooze expired",
          },
          { ...SYSTEM_AUTH, eventId: snoozeEvtId },
        );
        yield* bus.emit(
          {
            eventType: "quota.refilled",
            scope: { kind: "global" },
            deliverAt: futureDeliver,
            title: "Quota fallback",
          },
          { ...SYSTEM_AUTH, eventId: quotaEvtId },
        );
        expect(streamEventCapabilities({ eventType: "thread.snooze_expired" }).canEdit).toBe(false);
        expect(streamEventCapabilities({ eventType: "quota.refilled" }).canCancel).toBe(false);
        expect(
          streamEventCapabilities({ eventType: "custom.note", createdBySystem: true })
            .canPullForward,
        ).toBe(false);
        expect(
          (yield* bus
            .editEvent({ eventId: snoozeEvtId, pullForward: true }, undefined, USER_AUTH.authority)
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect((yield* bus.cancelEvent({ eventId: quotaEvtId }).pipe(Effect.result))._tag).toBe(
          "Failure",
        );

        // A timer source configured with a reserved system event type MUST refuse to emit during
        // sweep even if already present in SQLite.
        const reservedTimerId = EventSourceId.make("evtsrc:legacy-reserved-timer");
        yield* sql`
          INSERT INTO event_sources (
            source_id, kind, name, enabled, scope_kind, scope_id, config_json,
            next_fire_at, quarantined, created_at, updated_at
          ) VALUES (
            ${reservedTimerId}, 'timer_interval', 'Bad legacy timer', 1, 'global', NULL,
            '{"kind":"timer_interval","everyMs":60000,"eventType":"thread.completed"}',
            ${nowQuarantine}, 0, ${nowQuarantine}, ${nowQuarantine}
          )
        `;
        yield* bus.runDueWork();
        const forgedRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM event_stream WHERE source_id = ${reservedTimerId}
        `;
        expect(forgedRows[0]?.count).toBe(0);
      }).pipe(Effect.provide(makeEventBusTestLayer())),
  );

  it.effect(
    "keeps archive-paused remote listeners paused_by_unlink when peer unlinks while archived, and fences remote discard against listener revision edits",
    () =>
      Effect.gen(function* () {
        const linkedPeers = new Set<EnvironmentId>([EnvironmentId.make("env:peer-unarchive")]);
        const peerEnv = EnvironmentId.make("env:peer-unarchive");
        const layer = makeEventBusTestLayer({ linkedPeers });
        yield* Effect.gen(function* () {
          const bus = yield* userEventBus;
          const sql = yield* BotDatabase.BotDatabase;
          const ownerThread = ThreadId.make("thread:archive-remote-unlink");

          const remoteLis = (yield* bus.listenForWake(
            ownerThread,
            "Remote watcher",
            "remote.ping",
            { sourceEnvironmentId: peerEnv },
          )).listener;

          yield* bus.onThreadLifecycle(ownerThread, "archived");
          // Unlink the peer while the thread is archived.
          linkedPeers.delete(peerEnv);
          yield* bus.onThreadLifecycle(ownerThread, "unarchived");

          const afterUnarchive = yield* sql<{
            readonly enabled: number;
            readonly paused_by_archive: number;
            readonly paused_by_unlink: number;
          }>`
            SELECT enabled, paused_by_archive, paused_by_unlink
            FROM event_listeners WHERE listener_id = ${remoteLis.id}
          `;
          expect(afterUnarchive).toEqual([
            { enabled: 0, paused_by_archive: 0, paused_by_unlink: 1 },
          ]);

          // Re-link peer and verify revision mismatch during frontier capture rejects resume
          // without discarding local buffered deliveries.
          linkedPeers.add(peerEnv);
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO event_remote_buffered_deliveries (
              delivery_id, listener_id, thread_id, source_environment_id, remote_log_id, remote_seq,
              event_id, event_json, buffer_reason, buffered_at
            ) VALUES (
              'rbuf:keep-on-rev-mismatch', ${remoteLis.id}, ${ownerThread}, ${peerEnv}, 'log:peer', 1,
              'evt:remote-1',
              ${JSON.stringify({
                id: "evt:remote-1",
                seq: 1,
                sourceId: null,
                eventType: "remote.ping",
                scope: { kind: "global" },
                urgency: 3,
                title: "Remote",
                payload: {},
                deliverAt: nowIso,
                status: "delivered",
                createdAt: nowIso,
                deliveredAt: nowIso,
              })},
              'paused', ${nowIso}
            )
          `;
          const captureEntered = yield* Deferred.make<void>();
          const releaseCapture = yield* Deferred.make<void>();
          yield* bus.registerPeerFrontierCapturer(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(captureEntered, undefined);
              yield* Deferred.await(releaseCapture);
              return { logId: "log:peer", latestSeq: 5 };
            }),
          );
          const resumeFiber = yield* Effect.forkScoped(
            bus
              .setListenerEnabled({
                listenerId: remoteLis.id,
                enabled: true,
                discardBuffered: true,
              })
              .pipe(Effect.result),
          );
          yield* Deferred.await(captureEntered);
          // Mutate the listener while frontier capture is in flight, bumping revision without clearing buffers.
          yield* bus.listenForWake(ownerThread, "Remote watcher updated", "remote.ping", {
            id: remoteLis.id,
            enabled: false,
            sourceEnvironmentId: peerEnv,
          });
          yield* Deferred.succeed(releaseCapture, undefined);
          const resumeOutcome = yield* Fiber.join(resumeFiber);
          expect(resumeOutcome._tag).toBe("Failure");
          // Buffered remote delivery MUST still exist and cursor must NOT advance on revision mismatch.
          const survivingBuf = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM event_remote_buffered_deliveries
            WHERE delivery_id = 'rbuf:keep-on-rev-mismatch'
          `;
          expect(survivingBuf[0]?.count).toBe(1);
          expect(yield* bus.getPeerCursor(peerEnv, `listener:${remoteLis.id}`)).toBeNull();
        }).pipe(Effect.provide(layer));
      }),
  );
});
