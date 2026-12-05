import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keyed by the hub's own identity for a request, so two settings entries for one hub, or a
  // hub removed and added again, never store a request twice.
  yield* sql`
    CREATE TABLE IF NOT EXISTS proxy_usage_requests (
      ledger_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      response_model TEXT,
      response_id TEXT,
      service_tier TEXT,
      response_service_tier TEXT,
      agent_id TEXT,
      parent_agent_id TEXT,
      failed INTEGER NOT NULL,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER NOT NULL,
      quality TEXT NOT NULL,
      input_uncached_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      unclassified_tokens INTEGER NOT NULL,
      PRIMARY KEY (ledger_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS proxy_usage_requests_thread_idx
    ON proxy_usage_requests(thread_id, started_at_ms)
  `;
  // drained_at_ms: T3 time at which the last import that reached the end of the hub's ledger began.
  yield* sql`
    CREATE TABLE IF NOT EXISTS proxy_usage_cursors (
      source_id TEXT NOT NULL,
      url TEXT NOT NULL,
      ledger_id TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      drained_at_ms INTEGER,
      PRIMARY KEY (source_id, url)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS proxy_usage_requests_response_idx
    ON proxy_usage_requests(response_id)
  `;
  // The responses the Claude adapter saw in each turn of a tagged process, so a hub row joins its
  // turn by response id and a turn is complete once every response it saw has a row.
  yield* sql`
    CREATE TABLE IF NOT EXISTS proxy_usage_responses (
      response_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      source_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS proxy_usage_responses_thread_idx
    ON proxy_usage_responses(thread_id)
  `;
});
