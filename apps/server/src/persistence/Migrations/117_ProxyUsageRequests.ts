import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS proxy_usage_requests (
      source_id TEXT NOT NULL,
      ledger_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      agent_id TEXT,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER NOT NULL,
      uncached_input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      PRIMARY KEY (source_id, ledger_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS proxy_usage_requests_thread_idx
    ON proxy_usage_requests(thread_id, started_at_ms)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS proxy_usage_cursors (
      source_id TEXT PRIMARY KEY,
      ledger_id TEXT NOT NULL,
      cursor INTEGER NOT NULL
    )
  `;
});
