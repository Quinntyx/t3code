// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Migrator from "effect/sql/Migrator";

import { FORK_MIGRATION_TABLE } from "./ForkMigrations.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import { reconciledForkHistory } from "./reconcileForkMigration.ts";

type RecordedMigrations =
  | {
      readonly upstream: ReadonlyArray<{ readonly id: number; readonly name: string }>;
      readonly fork: ReadonlyArray<{ readonly id: number; readonly name: string }>;
    }
  | Migrator.MigrationError;

// Creating a new database can discard committed pages in a previous database's WAL.
export function missingDatabaseError(databasePath: string) {
  try {
    // SQLite keeps the WAL beside the link target, which realpath can no longer resolve.
    if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return new Migrator.MigrationError({
        kind: "Failed",
        message: `The database link at ${databasePath} points to a missing file. Quit T3 Code and preserve the -wal and -shm files beside the target. Restore the matching database or repair the link before restarting.`,
      });
    }
    const wal = NodeFS.statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
    if (!wal || wal.size === 0) return;
  } catch {
    // If the WAL cannot be inspected, do not assume it is empty.
  }
  return new Migrator.MigrationError({
    // Desktop treats BadState as a version mismatch. Only restoring the file can help here.
    kind: "Failed",
    message: `The database at ${databasePath} is missing. Its write-ahead log may contain committed changes. Quit T3 Code and preserve the -wal and -shm files. Restore the matching database file or a complete backup before restarting.`,
  });
}

/** A missing database has no migrations. An unreadable database has unknown history. */
export function recordedMigrations(databasePath: string): RecordedMigrations | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    // The first V2 start imports this file before running migrations.
    if (NodePath.basename(databasePath) === "statev2.sqlite") {
      return recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"));
    }
    return { upstream: [], fork: [] };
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
  if (recorded === null || "message" in recorded) return undefined;
  const upstream = reconciledForkHistory(recorded.upstream);
  return upstream === null
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...upstream.map(({ id }) => id));
}
