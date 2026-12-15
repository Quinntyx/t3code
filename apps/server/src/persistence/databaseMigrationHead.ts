// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { FORK_MIGRATION_TABLE } from "./ForkMigrations.ts";
import { migrationManifest } from "./Migrations.ts";
import { reconciledForkHistory } from "./reconcileForkMigration.ts";

export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

/** A missing database has no migrations. An unreadable database has unknown history. */
export function recordedMigrations(databasePath: string) {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return NodeFS.existsSync(databasePath) ? null : { upstream: [], fork: [] };
  }
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    const read = (table: "effect_sql_migrations" | typeof FORK_MIGRATION_TABLE) => {
      if (hasTable.get(table) === undefined) return [];
      return db
        .prepare(`SELECT migration_id, name FROM ${table} ORDER BY migration_id`)
        .all()
        .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
    };
    return { upstream: read("effect_sql_migrations"), fork: read(FORK_MIGRATION_TABLE) };
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

// The npm launcher's release metadata and track comparisons use upstream migration ids only.
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  const upstream = recorded && reconciledForkHistory(recorded.upstream);
  return upstream === null
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...upstream.map(({ id }) => id));
}
