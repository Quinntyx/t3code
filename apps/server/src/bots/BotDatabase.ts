import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

/**
 * Dedicated SQLite client for Bots, Rooms, Categories, and the unified Event Bus.
 * Deliberately separate from `statev2.sqlite` so fork bot/event tables never collide
 * with upstream T3 Code numbered migrations.
 */
export class BotDatabase extends Context.Service<BotDatabase, SqlClient.SqlClient>()(
  "t3/bots/BotDatabase",
) {}

export const DEFAULT_DM_CATEGORY_ID = "cat:dms";
export const DEFAULT_CHANNELS_CATEGORY_ID = "cat:channels";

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
    CREATE INDEX IF NOT EXISTS idx_bot_thread_assignments_bot
    ON bot_thread_assignments(bot_id, assigned_at DESC)
  `;

  // Unified top-down Event Bus: Event Sources -> Scoped Event Stream -> Filter Listeners.
  yield* sql`
    CREATE TABLE IF NOT EXISTS event_sources (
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
    CREATE INDEX IF NOT EXISTS idx_event_sources_next_fire
    ON event_sources(next_fire_at) WHERE enabled = 1 AND next_fire_at IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_stream (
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
  // Additive column upgrades for existing dev/local bots.sqlite files.
  const ensureColumn = Effect.fn("BotDatabase.ensureColumn")(function* (
    table: string,
    column: string,
    definition: string,
  ) {
    const cols = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${table})
    `;
    if (!cols.some((c) => c.name === column)) {
      yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  });
  yield* ensureColumn("bots", "thread_listener_seeded", "INTEGER NOT NULL DEFAULT 0");
  yield* ensureColumn("bots", "avatar_image", "TEXT");
  yield* ensureColumn("event_sources", "icon", "TEXT");
  yield* ensureColumn("event_sources", "target_bot_ids_json", "TEXT");
  yield* ensureColumn("event_stream", "urgency", "TEXT NOT NULL DEFAULT ''");
  yield* ensureColumn("event_stream", "target_bot_ids_json", "TEXT");
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_stream_pending_deliver
    ON event_stream(deliver_at) WHERE status = 'pending'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_stream_scope
    ON event_stream(scope_kind, scope_id, deliver_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_listeners (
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
    CREATE INDEX IF NOT EXISTS idx_event_listeners_owner
    ON event_listeners(owner_kind, owner_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_event_listeners_scope
    ON event_listeners(scope_kind, scope_id) WHERE enabled = 1
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_deliveries (
      event_id TEXT NOT NULL REFERENCES event_stream(event_id) ON DELETE CASCADE,
      listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
      outcome TEXT NOT NULL DEFAULT 'handled',
      delivered_at TEXT NOT NULL,
      PRIMARY KEY (event_id, listener_id)
    )
  `;
  yield* ensureColumn("event_deliveries", "outcome", "TEXT NOT NULL DEFAULT 'handled'");

  yield* sql`
    CREATE TABLE IF NOT EXISTS event_spawn_claims (
      event_id TEXT NOT NULL REFERENCES event_stream(event_id) ON DELETE CASCADE,
      listener_id TEXT NOT NULL REFERENCES event_listeners(listener_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (event_id, listener_id)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      source_id TEXT NOT NULL REFERENCES event_sources(source_id) ON DELETE CASCADE,
      relay_delivery_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (source_id, relay_delivery_id)
    )
  `;

  // Seed default Discord-style categories once when empty.
  const existingCategories = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM bot_categories
  `;
  if ((existingCategories[0]?.count ?? 0) === 0) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR IGNORE INTO bot_categories (category_id, name, position, collapsed, created_at, updated_at)
      VALUES
        (${DEFAULT_DM_CATEGORY_ID}, 'DMs', 0, 0, ${now}, ${now}),
        (${DEFAULT_CHANNELS_CATEGORY_ID}, 'Channels', 1, 0, ${now}, ${now})
    `;
  }
});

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
