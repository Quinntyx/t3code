import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  // Remote subscriptions require a new grant and a cursor from the peer.
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at
    )
    SELECT 'effect:migrate:watch:' || t.thread_id || ':' || w.key,
      'migrate:watch:' || t.thread_id || ':' || w.key, t.thread_id, 'thread.watch.restore',
      json_object('type', 'thread.watch.restore', 'watch', json(w.value)), 'pending', ${now}, ${now}, ${now}
    FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.threadWatches') w
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND json_valid(t.payload_json)
      AND w.type = 'object' AND json_extract(w.value, '$.environmentId') IS NULL
  `;
});
