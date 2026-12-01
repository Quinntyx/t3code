import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep this predicate identical to ProjectionStore's delegated-completions cohortPending branch;
  // json_valid keeps malformed payloads writable.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_cohort_pending_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.delegatedCompletion.cohortPending') = 1
        AND json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
      ELSE 0 END
  `;
});
