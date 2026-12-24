import {
  BOT_MEMORY_MARKDOWN_MAX_CHARS,
  EventFilterPredicate,
  isReservedSystemEventType,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

const decodeFilterPredicates = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(EventFilterPredicate)),
);

/**
 * Dedicated SQLite client for Bots, Rooms, Categories, and the unified Event Bus.
 * Deliberately separate from `statev2.sqlite` so fork bot/event tables never collide
 * with upstream T3 Code numbered migrations.
 */
export class BotDatabase extends Context.Service<BotDatabase, SqlClient.SqlClient>()(
  "t3/bots/BotDatabase",
) {}

const bootstrapSchema = Effect.fn("BotDatabase.bootstrapSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql`PRAGMA temp_store = MEMORY`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_categories (
      category_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      collapsed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      handle TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar_emoji TEXT,
      avatar_image TEXT,
      accent_color TEXT NOT NULL DEFAULT 'sky',
      category_id TEXT REFERENCES bot_categories(category_id) ON DELETE SET NULL,
      position INTEGER NOT NULL DEFAULT 0,
      model_selection_json TEXT NOT NULL,
      fallback_model_selections_json TEXT NOT NULL DEFAULT '[]',
      folding_model_selection_json TEXT,
      persona_prompt TEXT NOT NULL DEFAULT '',
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      default_thread_lifetime_minutes INTEGER,
      context_release_grace_minutes INTEGER NOT NULL DEFAULT 15,
      dm_thread_id TEXT,
      dm_context_release_after TEXT,
      dm_context_reset_requested INTEGER NOT NULL DEFAULT 0,
      dm_last_released_at TEXT,
      memory_core TEXT NOT NULL DEFAULT '',
      memory_itches TEXT NOT NULL DEFAULT '',
      memory_journal TEXT NOT NULL DEFAULT '',
      memory_thread_index TEXT NOT NULL DEFAULT '',
      memory_markdown TEXT NOT NULL DEFAULT '',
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
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_handle_active
    ON bots(handle) WHERE archived = 0
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bots_dm_thread ON bots(dm_thread_id)`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_rooms (
      room_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category_id TEXT REFERENCES bot_categories(category_id) ON DELETE SET NULL,
      position INTEGER NOT NULL DEFAULT 0,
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
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_rooms_slug_active
    ON bot_rooms(slug) WHERE archived = 0
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_room_members (
      room_id TEXT NOT NULL REFERENCES bot_rooms(room_id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (room_id, bot_id)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_room_sessions (
      bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      room_id TEXT NOT NULL REFERENCES bot_rooms(room_id) ON DELETE CASCADE,
      provider_thread_id TEXT NOT NULL,
      context_release_after TEXT,
      context_reset_requested INTEGER NOT NULL DEFAULT 0,
      last_released_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (bot_id, room_id)
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_room_sessions_thread
    ON bot_room_sessions(provider_thread_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_messages (
      message_id TEXT PRIMARY KEY,
      bot_id TEXT REFERENCES bots(bot_id) ON DELETE CASCADE,
      room_id TEXT REFERENCES bot_rooms(room_id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'visible',
      kind TEXT NOT NULL DEFAULT 'bot_message',
      text TEXT NOT NULL,
      run_id TEXT,
      thread_id TEXT,
      environment_id TEXT,
      action_ref_json TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_messages_dm
    ON bot_messages(bot_id, created_at) WHERE room_id IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_messages_room
    ON bot_messages(room_id, created_at) WHERE room_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_inbox_events (
      event_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      room_id TEXT REFERENCES bot_rooms(room_id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'silent',
      thread_id TEXT,
      environment_id TEXT,
      project_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      event_stream_id TEXT,
      model_override_json TEXT,
      dedupe_key TEXT,
      is_heartbeat INTEGER NOT NULL DEFAULT 0,
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      digested_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_inbox_bot_undigested
    ON bot_inbox_events(bot_id, created_at) WHERE digested_at IS NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_inbox_dedupe
    ON bot_inbox_events(bot_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND digested_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_thread_assignments (
      environment_key TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      environment_id TEXT,
      last_observed_run_id TEXT,
      last_observed_run_status TEXT,
      origin_room_id TEXT REFERENCES bot_rooms(room_id) ON DELETE SET NULL,
      assigned_at TEXT NOT NULL,
      lifetime_minutes INTEGER,
      expires_at TEXT,
      expired_at TEXT,
      lifetime_event_id TEXT,
      settled_at TEXT,
      last_folded_run_ordinal INTEGER NOT NULL DEFAULT 0,
      last_folded_at TEXT,
      episode_summary TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (environment_key, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_thread_assignments_bot
    ON bot_thread_assignments(bot_id, assigned_at DESC)
  `;

  // Unified top-down Event Bus: Event Sources -> Scoped Event Stream -> Filter Listeners.
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_automations (
      automation_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      created_by_agent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_sources (
      source_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      icon TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      paused_by_archive INTEGER NOT NULL DEFAULT 0,
      quarantined INTEGER NOT NULL DEFAULT 0,
      default_urgency INTEGER NOT NULL DEFAULT 3,
      scope_kind TEXT NOT NULL,
      scope_id TEXT,
      config_json TEXT NOT NULL,
      webhook_token_hash TEXT,
      webhook_secret TEXT,
      next_fire_at TEXT,
      forecast_json TEXT,
      last_fired_at TEXT,
      fire_count INTEGER NOT NULL DEFAULT 0,
      created_by_agent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_sources_next_fire
    ON event_sources(next_fire_at) WHERE enabled = 1 AND next_fire_at IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_stream_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      log_id TEXT NOT NULL DEFAULT '',
      next_seq INTEGER NOT NULL DEFAULT 1,
      pruned_through_seq INTEGER NOT NULL DEFAULT 0
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_stream (
      event_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0,
      is_webhook INTEGER NOT NULL DEFAULT 0,
      paused_by_archive INTEGER NOT NULL DEFAULT 0,
      quarantined INTEGER NOT NULL DEFAULT 0,
      source_id TEXT REFERENCES event_sources(source_id) ON DELETE SET NULL,
      published_source_id TEXT,
      created_by_bot_id TEXT,
      created_by_thread_id TEXT,
      created_by_environment_id TEXT,
      event_type TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT,
      urgency TEXT NOT NULL DEFAULT '3',
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      deliver_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      coalesce_key TEXT,
      raw_webhook_request_json TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    )
  `;
  // Return the original columns so legacy backfills can distinguish a new column from a default value.
  const upgradeColumns = Effect.fn("BotDatabase.upgradeColumns")(function* (
    table: string,
    definitions: Record<string, string>,
  ) {
    const rows = yield* sql<{
      readonly name: string;
    }>`SELECT name FROM pragma_table_info(${table})`;
    const original = new Set(rows.map(({ name }) => name));
    for (const [name, definition] of Object.entries(definitions)) {
      if (!original.has(name))
        yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    return original;
  });
  const zeroDefault = "INTEGER NOT NULL DEFAULT 0";
  yield* upgradeColumns("bots", {
    thread_listener_seeded: zeroDefault,
    avatar_image: "TEXT",
    position: zeroDefault,
    dm_context_reset_requested: zeroDefault,
    dm_prev_release_at: "TEXT",
    memory_markdown: "TEXT NOT NULL DEFAULT ''",
  });
  yield* upgradeColumns("bot_rooms", { position: zeroDefault });
  yield* upgradeColumns("bot_room_members", { context_reset_requested: zeroDefault });
  yield* upgradeColumns("bot_room_sessions", {
    context_reset_requested: zeroDefault,
    prev_release_at: "TEXT",
  });
  yield* upgradeColumns("bot_messages", { environment_id: "TEXT" });
  yield* upgradeColumns("bot_inbox_events", { environment_id: "TEXT" });
  const assignmentColumns = yield* upgradeColumns("bot_thread_assignments", {
    environment_id: "TEXT",
    last_observed_run_id: "TEXT",
    last_observed_run_status: "TEXT",
  });
  yield* upgradeColumns("event_stream_meta", {
    log_id: "TEXT NOT NULL DEFAULT ''",
    pruned_through_seq: zeroDefault,
  });
  yield* sql`
    INSERT OR IGNORE INTO event_stream_meta (singleton, log_id, next_seq, pruned_through_seq)
    VALUES (1, lower(hex(randomblob(16))), 1, 0)
  `;
  yield* sql`
    UPDATE event_stream_meta
    SET log_id = lower(hex(randomblob(16)))
    WHERE singleton = 1 AND (log_id IS NULL OR log_id = '')
  `;
  const streamColumns = yield* upgradeColumns("event_stream", {
    seq: zeroDefault,
    is_webhook: zeroDefault,
    published_source_id: "TEXT",
    // Never infer system authority from a legacy event name.
    created_by_system: zeroDefault,
    paused_by_archive: zeroDefault,
    quarantined: zeroDefault,
    coalesce_key: "TEXT",
    raw_webhook_request_json: "TEXT",
    urgency: "TEXT NOT NULL DEFAULT '3'",
    created_by_bot_id: "TEXT",
    created_by_thread_id: "TEXT",
    created_by_environment_id: "TEXT",
  });
  const sourceColumns = yield* upgradeColumns("event_sources", {
    paused_by_archive: zeroDefault,
    quarantined: zeroDefault,
    runtime_state_json: "TEXT",
    created_by_agent: zeroDefault,
    forecast_json: "TEXT",
    icon: "TEXT",
    default_urgency: "INTEGER NOT NULL DEFAULT 3",
    automation_id: "TEXT REFERENCES event_automations(automation_id) ON DELETE SET NULL",
    automation_suspended: zeroDefault,
  });
  // Upgrade legacy single-column PK (thread_id) to composite PK (environment_key, thread_id)
  // atomically inside a transaction so a crash mid-migration can never drop or corrupt assignments.
  if (!assignmentColumns.has("environment_key")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DROP TABLE IF EXISTS bot_thread_assignments_v2`;
        yield* sql`
          CREATE TABLE bot_thread_assignments_v2 (
            environment_key TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL,
            bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
            environment_id TEXT,
            last_observed_run_id TEXT,
            last_observed_run_status TEXT,
            origin_room_id TEXT REFERENCES bot_rooms(room_id) ON DELETE SET NULL,
            assigned_at TEXT NOT NULL,
            lifetime_minutes INTEGER,
            expires_at TEXT,
            expired_at TEXT,
            lifetime_event_id TEXT,
            settled_at TEXT,
            last_folded_run_ordinal INTEGER NOT NULL DEFAULT 0,
            last_folded_at TEXT,
            episode_summary TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (environment_key, thread_id)
          )
        `;
        yield* sql`
          INSERT INTO bot_thread_assignments_v2 (
            environment_key, thread_id, bot_id, environment_id, last_observed_run_id,
            last_observed_run_status, origin_room_id, assigned_at, lifetime_minutes, expires_at,
            expired_at, lifetime_event_id, settled_at, last_folded_run_ordinal, last_folded_at,
            episode_summary
          )
          SELECT
            COALESCE(environment_id, ''), thread_id, bot_id, environment_id, last_observed_run_id,
            last_observed_run_status, origin_room_id, assigned_at, lifetime_minutes, expires_at,
            expired_at, lifetime_event_id, settled_at, last_folded_run_ordinal, last_folded_at,
            episode_summary
          FROM bot_thread_assignments
        `;
        yield* sql`DROP TABLE bot_thread_assignments`;
        yield* sql`ALTER TABLE bot_thread_assignments_v2 RENAME TO bot_thread_assignments`;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_bot_thread_assignments_bot
          ON bot_thread_assignments(bot_id, assigned_at DESC)
        `;
      }),
    );
  }
  // Drop immutability triggers before schema upgrades; legacy backfills run strictly AFTER
  // quarantine classification below so unmigrated quarantined rows are never mutated.
  yield* sql`DROP TRIGGER IF EXISTS trg_event_stream_immutable_published`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_stream_immutable_quarantined_update`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_stream_immutable_quarantined_delete`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_sources_immutable_quarantined_update`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_sources_immutable_quarantined_delete`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_listeners_immutable_quarantined_update`;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_listeners_immutable_quarantined_delete`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_stream_pending_deliver
    ON event_stream(deliver_at) WHERE status = 'pending'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_stream_scope
    ON event_stream(scope_kind, scope_id, deliver_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_stream_seq
    ON event_stream(seq)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_listeners (
      listener_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      paused_by_archive INTEGER NOT NULL DEFAULT 0,
      quarantined INTEGER NOT NULL DEFAULT 0,
      once INTEGER NOT NULL DEFAULT 0,
      await_mode TEXT NOT NULL DEFAULT 'none',
      blocking INTEGER NOT NULL DEFAULT 0,
      pause_behavior TEXT NOT NULL DEFAULT 'buffer',
      debounce_ms INTEGER,
      max_wait_ms INTEGER,
      debounce_started_at TEXT,
      debounce_flush_at TEXT,
      system_kind TEXT,
      paired_event_id TEXT,
      next_fire_at TEXT,
      is_catch_all_thread_listener INTEGER NOT NULL DEFAULT 0,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT,
      source_environment_id TEXT,
      source_id TEXT REFERENCES event_sources(source_id) ON DELETE CASCADE,
      remote_source_id TEXT,
      event_type_pattern TEXT NOT NULL,
      min_urgency INTEGER NOT NULL DEFAULT 1,
      filter_json TEXT NOT NULL DEFAULT '[]',
      action_kind TEXT NOT NULL,
      action_config_json TEXT NOT NULL,
      runtime_mode_ceiling TEXT NOT NULL DEFAULT 'full-access',
      interaction_mode_ceiling TEXT NOT NULL DEFAULT 'default',
      last_triggered_at TEXT,
      trigger_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  const listenerColumns = yield* upgradeColumns("event_listeners", {
    paused_by_archive: zeroDefault,
    paused_by_unlink: zeroDefault,
    revision: "INTEGER NOT NULL DEFAULT 1",
    flush_attempts: zeroDefault,
    quarantined: zeroDefault,
    await_mode: "TEXT NOT NULL DEFAULT 'none'",
    blocking: zeroDefault,
    pause_behavior: "TEXT NOT NULL DEFAULT 'buffer'",
    debounce_ms: "INTEGER",
    max_wait_ms: "INTEGER",
    debounce_started_at: "TEXT",
    debounce_flush_at: "TEXT",
    flush_retry_at: "TEXT",
    drop_pending_frontier: zeroDefault,
    system_kind: "TEXT",
    source_environment_id: "TEXT",
    remote_source_id: "TEXT",
    paired_event_id: "TEXT",
    next_fire_at: "TEXT",
    is_catch_all_thread_listener: zeroDefault,
    min_urgency: "INTEGER NOT NULL DEFAULT 1",
    interaction_mode_ceiling: "TEXT NOT NULL DEFAULT 'default'",
    user_paused: zeroDefault,
    automation_id: "TEXT REFERENCES event_automations(automation_id) ON DELETE SET NULL",
    automation_suspended: zeroDefault,
  });
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_automation
    ON event_listeners(automation_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_sources_automation
    ON event_sources(automation_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_owner
    ON event_listeners(owner_kind, owner_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_scope
    ON event_listeners(scope_kind, scope_id) WHERE enabled = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_paired_event
    ON event_listeners(paired_event_id) WHERE paired_event_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_debounce_flush
    ON event_listeners(debounce_flush_at) WHERE enabled = 1 AND debounce_flush_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_flush_retry
    ON event_listeners(flush_retry_at) WHERE enabled = 1 AND flush_retry_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_source_env
    ON event_listeners(source_environment_id) WHERE source_environment_id IS NOT NULL
  `;

  // Fold pre-automation sources and listeners into containers so existing events stay visible.
  const legacySources = yield* sql<{
    readonly source_id: string;
    readonly name: string;
    readonly scope_kind: string;
    readonly scope_id: string | null;
    readonly created_at: string;
    readonly updated_at: string;
  }>`
    SELECT source_id, name, scope_kind, scope_id, created_at, updated_at
    FROM event_sources
    WHERE automation_id IS NULL
      AND quarantined = 0
      AND kind NOT IN ('quota_refill', 'peer_link', 'thread_watch')
  `;
  for (const row of legacySources) {
    const automationId = `evtauto:legacy:source:${row.source_id}`;
    const ownerKind =
      row.scope_kind === "thread"
        ? "thread"
        : row.scope_kind === "bot"
          ? "bot"
          : row.scope_kind === "channel"
            ? "room"
            : "global";
    const ownerId = row.scope_id ?? (ownerKind === "global" ? "global" : "");
    yield* sql`
      INSERT OR IGNORE INTO event_automations (
        automation_id, name, enabled, owner_kind, owner_id, created_by_agent, created_at, updated_at
      ) VALUES (
        ${automationId}, ${row.name}, 1, ${ownerKind}, ${ownerId}, 0, ${row.created_at}, ${row.updated_at}
      )
    `;
    yield* sql`
      UPDATE event_sources SET automation_id = ${automationId} WHERE source_id = ${row.source_id}
    `;
  }
  const legacyListeners = yield* sql<{
    readonly listener_id: string;
    readonly name: string;
    readonly owner_kind: string;
    readonly owner_id: string;
    readonly source_id: string | null;
    readonly created_at: string;
    readonly updated_at: string;
  }>`
    SELECT listener_id, name, owner_kind, owner_id, source_id, created_at, updated_at
    FROM event_listeners
    WHERE automation_id IS NULL
      AND quarantined = 0
      AND system_kind IS NULL
      AND listener_id NOT LIKE 'evtlis:lifetime:%'
      AND listener_id NOT LIKE 'evtlis:pr:%'
      AND listener_id NOT LIKE 'evtlis:thread_watch:%'
      AND listener_id NOT LIKE 'evtlis:quota_resume:%'
      AND listener_id NOT LIKE 'evtlis:snooze:%'
  `;
  for (const row of legacyListeners) {
    let automationId: string | null = null;
    if (row.source_id !== null) {
      const sourceRows = yield* sql<{ readonly automation_id: string | null }>`
        SELECT automation_id FROM event_sources WHERE source_id = ${row.source_id}
      `;
      automationId = sourceRows[0]?.automation_id ?? null;
    }
    if (automationId === null) {
      automationId = `evtauto:legacy:listener:${row.listener_id}`;
      yield* sql`
        INSERT OR IGNORE INTO event_automations (
          automation_id, name, enabled, owner_kind, owner_id, created_by_agent, created_at, updated_at
        ) VALUES (
          ${automationId}, ${row.name}, 1, ${row.owner_kind}, ${row.owner_id}, 0, ${row.created_at}, ${row.updated_at}
        )
      `;
    }
    yield* sql`
      UPDATE event_listeners SET automation_id = ${automationId} WHERE listener_id = ${row.listener_id}
    `;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_thread_flush_retries (
      thread_id TEXT PRIMARY KEY,
      retry_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_peer_cursors (
      source_environment_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      remote_log_id TEXT,
      last_seen_seq INTEGER NOT NULL DEFAULT 0,
      last_pulled_at TEXT,
      last_gap_at TEXT,
      last_gap_reason TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (source_environment_id, source_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_blocking
    ON event_listeners(owner_kind, owner_id) WHERE enabled = 1 AND quarantined = 0 AND blocking = 1
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_deliveries (
      event_id TEXT NOT NULL REFERENCES event_stream(event_id) ON DELETE CASCADE,
      listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
      outcome TEXT NOT NULL DEFAULT 'handled',
      status TEXT NOT NULL DEFAULT 'delivered',
      buffer_reason TEXT,
      retry_key TEXT,
      buffered_at TEXT,
      delivered_at TEXT NOT NULL,
      PRIMARY KEY (event_id, listener_id)
    )
  `;
  yield* upgradeColumns("event_deliveries", {
    outcome: "TEXT NOT NULL DEFAULT 'handled'",
    status: "TEXT NOT NULL DEFAULT 'delivered'",
    buffer_reason: "TEXT",
    retry_key: "TEXT",
    buffered_at: "TEXT",
  });
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_deliveries_buffered
    ON event_deliveries(listener_id, status, buffer_reason) WHERE status = 'buffered'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_remote_buffered_deliveries (
      delivery_id TEXT PRIMARY KEY,
      listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      source_environment_id TEXT NOT NULL DEFAULT '',
      remote_log_id TEXT NOT NULL DEFAULT '',
      remote_seq INTEGER NOT NULL DEFAULT 0,
      event_id TEXT NOT NULL,
      event_json TEXT NOT NULL,
      gap_json TEXT,
      buffer_reason TEXT NOT NULL DEFAULT 'blocked',
      retry_key TEXT,
      buffered_at TEXT NOT NULL,
      UNIQUE(listener_id, source_environment_id, remote_log_id, remote_seq, event_id)
    )
  `;
  const bufferColumns = yield* upgradeColumns("event_remote_buffered_deliveries", {
    buffer_reason: "TEXT NOT NULL DEFAULT 'blocked'",
    retry_key: "TEXT",
  });
  if (!bufferColumns.has("remote_log_id")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const legacyBuffered = yield* sql<{
          readonly delivery_id: string;
          readonly listener_id: string;
          readonly thread_id: string;
          readonly event_id: string;
          readonly event_json: string;
          readonly gap_json: string | null;
          readonly buffer_reason: string;
          readonly buffered_at: string;
        }>`
          SELECT delivery_id, listener_id, thread_id, event_id, event_json, gap_json, buffer_reason, buffered_at
          FROM event_remote_buffered_deliveries
        `;
        yield* sql`DROP TABLE IF EXISTS event_remote_buffered_deliveries_v2`;
        yield* sql`
          CREATE TABLE event_remote_buffered_deliveries_v2 (
            delivery_id TEXT PRIMARY KEY,
            listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL,
            source_environment_id TEXT NOT NULL DEFAULT '',
            remote_log_id TEXT NOT NULL DEFAULT '',
            remote_seq INTEGER NOT NULL DEFAULT 0,
            event_id TEXT NOT NULL,
            event_json TEXT NOT NULL,
            gap_json TEXT,
            buffer_reason TEXT NOT NULL DEFAULT 'blocked',
            retry_key TEXT,
            buffered_at TEXT NOT NULL,
            UNIQUE(listener_id, source_environment_id, remote_log_id, remote_seq, event_id)
          )
        `;
        const decodeLegacyRemoteMeta = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({
              seq: Schema.optional(Schema.Number),
            }),
          ),
        );
        for (const row of legacyBuffered) {
          const decodedMeta = decodeLegacyRemoteMeta(row.event_json);
          const remoteSeq =
            decodedMeta._tag === "Some" &&
            typeof decodedMeta.value.seq === "number" &&
            Number.isFinite(decodedMeta.value.seq)
              ? Math.trunc(decodedMeta.value.seq)
              : 0;
          yield* sql`
            INSERT OR IGNORE INTO event_remote_buffered_deliveries_v2 (
              delivery_id, listener_id, thread_id, source_environment_id, remote_log_id,
              remote_seq, event_id, event_json, gap_json, buffer_reason, buffered_at
            ) VALUES (
              ${row.delivery_id}, ${row.listener_id}, ${row.thread_id}, '', '',
              ${remoteSeq}, ${row.event_id}, ${row.event_json}, ${row.gap_json},
              ${row.buffer_reason}, ${row.buffered_at}
            )
          `;
        }
        yield* sql`DROP TABLE event_remote_buffered_deliveries`;
        yield* sql`ALTER TABLE event_remote_buffered_deliveries_v2 RENAME TO event_remote_buffered_deliveries`;
      }),
    );
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_remote_buffered_thread
    ON event_remote_buffered_deliveries(thread_id, buffered_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_remote_buffered_listener
    ON event_remote_buffered_deliveries(listener_id, buffer_reason, buffered_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_remote_receipts (
      source_environment_id TEXT NOT NULL,
      log_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      listener_id TEXT NOT NULL,
      delivered_at TEXT NOT NULL,
      PRIMARY KEY (source_environment_id, log_id, seq, listener_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_remote_receipts_delivered
    ON event_remote_receipts(delivered_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_peer_thread_grants (
      peer_environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      min_seq INTEGER NOT NULL DEFAULT 0,
      log_id TEXT,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (peer_environment_id, thread_id)
    )
  `;
  yield* upgradeColumns("event_peer_thread_grants", {
    min_seq: zeroDefault,
    log_id: "TEXT",
  });

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_orchestration_cursor (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      last_published_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_stream_scope_prunes (
      scope_kind TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      pruned_through_seq INTEGER NOT NULL DEFAULT 0,
      pruned_system_lifecycle_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope_kind, scope_key)
    )
  `;
  yield* upgradeColumns("event_stream_scope_prunes", { pruned_system_lifecycle_seq: zeroDefault });

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_stream_source_prunes (
      scope_kind TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      source_id TEXT NOT NULL,
      pruned_through_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope_kind, scope_key, source_id)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_spawn_claims (
      event_id TEXT NOT NULL,
      listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (event_id, listener_id)
    )
  `;
  // Drop legacy event_stream FK on event_spawn_claims so remote peer events (which live on the
  // remote peer's log rather than local event_stream) can persist spawn idempotency claims.
  const spawnClaimFks = yield* sql<{ readonly table: string }>`
    PRAGMA foreign_key_list(event_spawn_claims)
  `;
  if (spawnClaimFks.some((fk) => fk.table === "event_stream")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DROP TABLE IF EXISTS event_spawn_claims_v2`;
        yield* sql`
          CREATE TABLE event_spawn_claims_v2 (
            event_id TEXT NOT NULL,
            listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (event_id, listener_id)
          )
        `;
        yield* sql`
          INSERT INTO event_spawn_claims_v2 (event_id, listener_id, thread_id, created_at)
          SELECT event_id, listener_id, thread_id, created_at FROM event_spawn_claims
        `;
        yield* sql`DROP TABLE event_spawn_claims`;
        yield* sql`ALTER TABLE event_spawn_claims_v2 RENAME TO event_spawn_claims`;
      }),
    );
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      source_id TEXT NOT NULL REFERENCES event_sources(source_id) ON DELETE CASCADE,
      relay_delivery_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (source_id, relay_delivery_id)
    )
  `;

  // Migrate legacy 4-bucket memory columns into unified memory_markdown once,
  // clearing legacy columns so clearing memory never resurrects old buckets on restart.
  const legacyMemoryRows = yield* sql<{
    readonly bot_id: string;
    readonly memory_core: string;
    readonly memory_itches: string;
    readonly memory_journal: string;
    readonly memory_thread_index: string;
  }>`
    SELECT bot_id, memory_core, memory_itches, memory_journal, memory_thread_index
    FROM bots
    WHERE memory_markdown = ''
      AND (
        memory_core != ''
        OR memory_itches != ''
        OR memory_journal != ''
        OR memory_thread_index != ''
      )
  `;
  for (const row of legacyMemoryRows) {
    const sections: string[] = [];
    if (row.memory_core.trim()) sections.push(`## Core Memory\n\n${row.memory_core.trim()}`);
    if (row.memory_itches.trim()) sections.push(`## Notes\n\n${row.memory_itches.trim()}`);
    if (row.memory_journal.trim())
      sections.push(`## Recent Journal\n\n${row.memory_journal.trim()}`);
    if (row.memory_thread_index.trim()) {
      sections.push(`## Thread Index\n\n${row.memory_thread_index.trim()}`);
    }
    const combined = sections.join("\n\n").slice(0, BOT_MEMORY_MARKDOWN_MAX_CHARS);
    yield* sql`
      UPDATE bots
      SET memory_markdown = ${combined},
          memory_core = '',
          memory_itches = '',
          memory_journal = '',
          memory_thread_index = ''
      WHERE bot_id = ${row.bot_id}
    `;
  }

  // Classify and quarantine incompatible legacy rows FIRST before any normalization or backfill
  // updates run, so quarantined legacy records are preserved byte-for-byte untouched.
  yield* sql`
    UPDATE event_sources
    SET quarantined = 1
    WHERE (kind = 'thread' OR source_id LIKE 'evtsrc:thread:%') AND quarantined = 0
  `;
  // Quarantine legacy non-system sources whose configured eventType is now reserved for
  // authoritative server producers, without mutating their stored config or enabled flags.
  const configuredSourceEventTypes = yield* sql<{
    readonly source_id: string;
    readonly event_type: string | null;
  }>`
    SELECT source_id, json_extract(config_json, '$.eventType') AS event_type
    FROM event_sources
    WHERE quarantined = 0
      AND kind NOT IN ('peer_link', 'pull_request', 'thread_watch', 'quota_refill')
      AND json_type(config_json, '$.eventType') = 'text'
  `;
  for (const row of configuredSourceEventTypes) {
    if (typeof row.event_type === "string" && isReservedSystemEventType(row.event_type)) {
      yield* sql`
        UPDATE event_sources
        SET quarantined = 1
        WHERE source_id = ${row.source_id} AND quarantined = 0
      `;
    }
  }

  // Quarantine legacy `target_bot_ids_json` rows non-destructively (no rewriting, splitting,
  // cancelling, or clearing raw webhook payloads, enabled flags, or status) so unmigrated rows
  // never execute, widen delivery, or lose data.
  if (sourceColumns.has("target_bot_ids_json")) {
    yield* sql`
      UPDATE event_sources
      SET quarantined = 1
      WHERE target_bot_ids_json IS NOT NULL AND quarantined = 0
    `;
  }
  yield* sql`
    UPDATE event_listeners
    SET quarantined = 1
    WHERE quarantined = 0
      AND source_id IN (SELECT source_id FROM event_sources WHERE quarantined = 1)
  `;
  yield* sql`
    UPDATE event_stream
    SET quarantined = 1
    WHERE quarantined = 0
      AND (
        source_id IN (SELECT source_id FROM event_sources WHERE quarantined = 1)
        OR published_source_id IN (SELECT source_id FROM event_sources WHERE quarantined = 1)
      )
  `;
  if (streamColumns.has("target_bot_ids_json")) {
    yield* sql`
      UPDATE event_stream
      SET quarantined = 1
      WHERE quarantined = 0 AND target_bot_ids_json IS NOT NULL
    `;
  }

  // Normalize legacy string urgency values on non-quarantined event_stream rows to integer tier 1..5.
  yield* sql`
    UPDATE event_stream
    SET urgency = CASE urgency
      WHEN 'silent' THEN '2'
      WHEN 'when_idle' THEN '3'
      WHEN 'interrupt' THEN '5'
      WHEN '' THEN '3'
      ELSE urgency
    END
    WHERE quarantined = 0
      AND urgency IN ('silent', 'when_idle', 'interrupt', '')
  `;

  if (!listenerColumns.has("user_paused")) {
    yield* sql`
      UPDATE event_listeners
      SET user_paused = 1
      WHERE enabled = 0
        AND paused_by_archive = 0
        AND paused_by_unlink = 0
        AND quarantined = 0
        AND (
          once = 0
          OR (
            trigger_count = 0
            AND last_triggered_at IS NULL
            AND system_kind IS NULL
          )
        )
    `;
  }

  // Backfill immutable published_source_id on live rows before sequencing and recreating triggers
  // so deleting a live event_source later (ON DELETE SET NULL on source_id) never rewrites history.
  yield* sql`
    UPDATE event_stream
    SET published_source_id = source_id
    WHERE quarantined = 0 AND published_source_id IS NULL AND source_id IS NOT NULL
  `;

  // Backfill immutable webhook provenance on live event_stream rows. For already-sequenced rows (seq > 0),
  // rely strictly on immutable per-row evidence (never mutable event_sources.kind); for legacy
  // unsequenced rows (seq = 0) prior to one-time sequencing below, also consult event_sources.kind.
  yield* sql`
    UPDATE event_stream
    SET is_webhook = 1
    WHERE quarantined = 0
      AND is_webhook = 0
      AND (
        event_type LIKE 'webhook.%'
        OR raw_webhook_request_json IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM webhook_deliveries w
          WHERE w.event_id = event_stream.event_id
        )
        OR (
          seq = 0
          AND EXISTS (
            SELECT 1 FROM event_sources s
            WHERE s.source_id = event_stream.source_id AND s.kind = 'webhook'
          )
        )
      )
  `;

  // Backfill monotonic seq values for any unnumbered event_stream rows and keep event_stream_meta ahead.
  // Never sequence retired/quarantined legacy rows so unmigrated records stay out of the peer publication log.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const metaRows = yield* sql<{ readonly next_seq: number }>`
        SELECT next_seq FROM event_stream_meta WHERE singleton = 1
      `;
      const maxRows = yield* sql<{ readonly max_seq: number | null }>`
        SELECT MAX(seq) AS max_seq FROM event_stream
      `;
      let nextSeq = Math.max(metaRows[0]?.next_seq ?? 1, (maxRows[0]?.max_seq ?? 0) + 1);
      const unsequenced = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM event_stream
        WHERE seq = 0
          AND quarantined = 0
          AND status IN ('delivered', 'failed')
        ORDER BY created_at ASC, rowid ASC
      `;
      for (const row of unsequenced) {
        yield* sql`UPDATE event_stream SET seq = ${nextSeq} WHERE event_id = ${row.event_id}`;
        nextSeq += 1;
      }
      yield* sql`UPDATE event_stream_meta SET next_seq = ${nextSeq} WHERE singleton = 1`;
    }),
  );

  // Backfill explicit paired_event_id and is_catch_all_thread_listener flags on live event_listeners.
  const unpairedOnceRows = yield* sql<{
    readonly listener_id: string;
    readonly filter_json: string;
  }>`
    SELECT listener_id, filter_json FROM event_listeners
    WHERE quarantined = 0 AND once = 1 AND paired_event_id IS NULL AND filter_json LIKE '%"eventId"%'
  `;
  for (const row of unpairedOnceRows) {
    const decodedFilters = decodeFilterPredicates(row.filter_json);
    if (decodedFilters._tag !== "Some") continue;
    const match = decodedFilters.value.find(
      (filter) =>
        filter.fieldPath === "eventId" &&
        typeof filter.equals === "string" &&
        filter.equals.length > 0,
    );
    if (match?.equals) {
      yield* sql`
        UPDATE event_listeners
        SET paired_event_id = ${match.equals}
        WHERE listener_id = ${row.listener_id} AND quarantined = 0
      `;
    }
  }
  yield* sql`
    UPDATE event_listeners
    SET is_catch_all_thread_listener = 1
    WHERE quarantined = 0
      AND is_catch_all_thread_listener = 0
      AND listener_id LIKE 'evtlis:threads:%'
  `;

  // Remove empty legacy default categories so new workspaces start uncategorized.
  yield* sql`
    DELETE FROM bot_categories
    WHERE category_id IN ('cat:dms', 'cat:channels')
      AND NOT EXISTS (SELECT 1 FROM bots WHERE bots.category_id = bot_categories.category_id)
      AND NOT EXISTS (SELECT 1 FROM bot_rooms WHERE bot_rooms.category_id = bot_categories.category_id)
  `;

  // Physically enforce append-only immutability on sequenced (published) event_stream rows:
  // once seq > 0 is assigned, the row's sequence, identity, provenance, published_source_id,
  // content, and peer visibility can never be rewritten, paused, or cancelled (only local delivery
  // status/retries/retention prune, plus ON DELETE SET NULL on the mutable source_id FK).
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_event_stream_published_seq
    ON event_stream(seq) WHERE seq > 0
  `;
  yield* sql`DROP TRIGGER IF EXISTS trg_event_stream_immutable_published`;
  yield* sql`
    CREATE TRIGGER trg_event_stream_immutable_published
    BEFORE UPDATE ON event_stream
    WHEN OLD.seq > 0 AND (
      NEW.event_id <> OLD.event_id
      OR NEW.seq <> OLD.seq
      OR COALESCE(NEW.published_source_id, '') <> COALESCE(OLD.published_source_id, '')
      OR NEW.event_type <> OLD.event_type
      OR NEW.scope_kind <> OLD.scope_kind
      OR COALESCE(NEW.scope_id, '') <> COALESCE(OLD.scope_id, '')
      OR NEW.title <> OLD.title
      OR NEW.payload_json <> OLD.payload_json
      OR NEW.urgency <> OLD.urgency
      OR COALESCE(NEW.created_by_thread_id, '') <> COALESCE(OLD.created_by_thread_id, '')
      OR COALESCE(NEW.created_by_bot_id, '') <> COALESCE(OLD.created_by_bot_id, '')
      OR COALESCE(NEW.created_by_environment_id, '') <> COALESCE(OLD.created_by_environment_id, '')
      OR NEW.created_by_system <> OLD.created_by_system
      OR NEW.is_webhook <> OLD.is_webhook
      OR NEW.deliver_at <> OLD.deliver_at
      OR NEW.status IN ('cancelled', 'paused')
    )
    BEGIN
      SELECT RAISE(ABORT, 'published event_stream rows (seq > 0) are immutable');
    END
  `;
  // Physically enforce non-destructive immutability on quarantined legacy event_stream rows
  // while still permitting SQLite FK `ON DELETE SET NULL` on `source_id` when a live source
  // that owns mixed historical quarantined rows is deleted.
  yield* sql`
    CREATE TRIGGER trg_event_stream_immutable_quarantined_update
    BEFORE UPDATE ON event_stream
    WHEN OLD.quarantined = 1
      AND NOT (
        NEW.source_id IS NULL
        AND NEW.quarantined = OLD.quarantined
        AND NEW.seq = OLD.seq
        AND NEW.status = OLD.status
        AND NEW.event_type = OLD.event_type
        AND NEW.scope_kind = OLD.scope_kind
        AND COALESCE(NEW.scope_id, '') = COALESCE(OLD.scope_id, '')
        AND NEW.urgency = OLD.urgency
        AND NEW.title = OLD.title
        AND NEW.payload_json = OLD.payload_json
        AND NEW.deliver_at = OLD.deliver_at
        AND COALESCE(NEW.published_source_id, '') = COALESCE(OLD.published_source_id, '')
      )
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_stream rows are immutable');
    END
  `;
  yield* sql`
    CREATE TRIGGER trg_event_stream_immutable_quarantined_delete
    BEFORE DELETE ON event_stream
    WHEN OLD.quarantined = 1
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_stream rows cannot be deleted');
    END
  `;
  yield* sql`
    CREATE TRIGGER trg_event_sources_immutable_quarantined_update
    BEFORE UPDATE ON event_sources
    WHEN OLD.quarantined = 1
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_sources rows are immutable');
    END
  `;
  yield* sql`
    CREATE TRIGGER trg_event_sources_immutable_quarantined_delete
    BEFORE DELETE ON event_sources
    WHEN OLD.quarantined = 1
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_sources rows cannot be deleted');
    END
  `;
  yield* sql`
    CREATE TRIGGER trg_event_listeners_immutable_quarantined_update
    BEFORE UPDATE ON event_listeners
    WHEN OLD.quarantined = 1
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_listeners rows are immutable');
    END
  `;
  yield* sql`
    CREATE TRIGGER trg_event_listeners_immutable_quarantined_delete
    BEFORE DELETE ON event_listeners
    WHEN OLD.quarantined = 1
    BEGIN
      SELECT RAISE(ABORT, 'quarantined legacy event_listeners rows cannot be deleted');
    END
  `;
});

export const bootstrapBotDatabaseForTest = bootstrapSchema;

const layerForFile = (filename: string) =>
  Layer.effect(
    BotDatabase,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bootstrapSchema(sql);
      return sql;
    }),
  ).pipe(Layer.provide(NodeSqliteClient.layer({ filename })));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(path.dirname(config.dbPath), "bots.sqlite");
    yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
    return layerForFile(filename);
  }),
);

export const layerMemory = layerForFile(":memory:");
