import { ThreadId, timeSnoozeEventId, timeSnoozeListenerId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const snoozes = yield* sql<{ readonly thread_id: string; readonly deadline: string }>`
    SELECT thread_id, json_extract(payload_json, '$.snoozedUntil') AS deadline
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL AND json_valid(payload_json)
      AND julianday(deadline) > julianday(${now})
      AND json_type(payload_json, '$.snoozedEventListeners') IS NULL
  `;
  for (const { thread_id: id, deadline } of snoozes) {
    const commandId = `migrate:snooze:${id}`;
    const threadId = ThreadId.make(id);
    const eventId = timeSnoozeEventId(threadId, deadline, commandId);
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(json_remove(payload_json, '$.snoozedUntil'),
        '$.snoozedEventListeners', json_array(json_object(
          'listenerId', ${timeSnoozeListenerId(threadId)}, 'label', 'Snooze', 'sourceKind', 'timer',
          'nextFireAt', ${deadline}, 'pairedEventId', ${eventId})))
      WHERE thread_id = ${id}
    `;
    const type = "thread.snooze.schedule";
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:${commandId}:${type}`}, ${commandId}, ${id}, ${type},
        json_object('type', ${type}, 'snoozedUntil', ${deadline}, 'eventId', ${eventId}),
        'pending', ${now}, ${now}, ${now}
      )
    `;
  }
});
