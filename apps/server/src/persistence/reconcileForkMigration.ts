import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { FORK_MIGRATION_TABLE } from "./ForkMigrations.ts";

type MigrationRow = { readonly id: number; readonly name: string };

export const LEGACY_FORK_MIGRATION_START_ID = 81;

const forkPrefix = [
  "VoiceNotificationIndex",
  "SubagentLineageIndex",
  "OverloadedFailureIndex",
  "WaitingEmailRequestIndex",
  "ScratchDocuments",
  "CohortPendingRecoveryIndex",
];

const legacyTails = [
  { startId: 81, names: ["VoiceNotificationIndex", "SubagentLineageIndex"] },
  {
    startId: 103,
    names: [
      "VoiceNotificationIndex",
      "SubagentLineageIndex",
      "WaitingEmailRequestIndex",
      "ScratchDocuments",
    ],
  },
  { startId: 111, names: [...forkPrefix.slice(0, 5), "AwaitedEventListenersIndex"] },
  { startId: 111, names: [...forkPrefix, "AwaitedEventListenersIndex"] },
  { startId: 111, names: [...forkPrefix, "ProxyUsageRequests"] },
];

export const isLegacyForkRow = (row: MigrationRow) =>
  legacyTails.some(({ startId, names }) => names[row.id - startId] === row.name);

export function classifyLegacyForkTail(history: ReadonlyArray<MigrationRow>) {
  const first = history.filter(isLegacyForkRow).toSorted((a, b) => a.id - b.id)[0];
  if (!first) return { kind: "none" } as const;
  const later = history.filter((row) => row.id >= first.id).toSorted((a, b) => a.id - b.id);
  const tail = legacyTails.find(
    ({ startId, names }) =>
      startId === first.id &&
      later.every((row, index) => row.id === startId + index && row.name === names[index]),
  );
  if (tail && history.some((row) => row.id === tail.startId - 1)) {
    return { kind: "legacy", startId: tail.startId } as const;
  }
  return { kind: "invalid", offending: later.map((row) => `${row.id}_${row.name}`) } as const;
}

/** The history as startup's fork reconciliation leaves it, or null when startup rejects it. */
export function reconciledForkHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const classified = classifyLegacyForkTail(history);
  if (classified.kind === "none") return history;
  if (classified.kind === "invalid") return null;
  return history.filter((row) => row.id < classified.startId);
}

export const reconcileForkMigration = Effect.fn("reconcileForkMigration")(function* (
  checkProjectedPrefix: (projected: ReadonlyArray<MigrationRow>) => ReadonlyArray<string>,
  toMigrationInclusive?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows =
        yield* sql<MigrationRow>`SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id`;
      const classified = classifyLegacyForkTail(rows);
      if (classified.kind === "none") return;
      if (classified.kind === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `Cannot upgrade legacy fork database with unexpected migration tail: ${classified.offending.join(", ")}.`,
        });
      }
      if (toMigrationInclusive !== undefined && toMigrationInclusive < classified.startId) return;
      const projected = rows.filter((row) => row.id < classified.startId);
      const skippedPrefix = checkProjectedPrefix(projected);
      if (skippedPrefix.length > 0) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `Cannot reconcile legacy fork migrations because earlier V2 history is inconsistent: ${skippedPrefix.join(", ")}.`,
        });
      }
      if (classified.startId === 111) {
        yield* Migrator.make({})({ table: FORK_MIGRATION_TABLE, loader: Migrator.fromRecord({}) });
        // Record only the matching prefix. Reapply the early listener index or proxy tables in order.
        yield* sql`
          INSERT INTO ${sql(FORK_MIGRATION_TABLE)} (migration_id, name, created_at)
          SELECT migration_id - 111 + 10000, name, created_at FROM effect_sql_migrations
          WHERE migration_id >= 111 AND name != 'ProxyUsageRequests'
            AND NOT (migration_id = 116 AND name = 'AwaitedEventListenersIndex')
        `;
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= ${classified.startId}`;
    }),
  );
});
