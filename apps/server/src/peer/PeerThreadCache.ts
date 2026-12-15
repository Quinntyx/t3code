import {
  EnvironmentId,
  type IsoDateTime,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  PEER_THREAD_MESSAGES_JSON_MAX_CHARS,
  PEER_THREAD_SUMMARY_MAX_CHARS,
  PeerLinkError,
  PeerThreadCacheError,
  type PeerThreadReadInput,
  type PeerThreadReadResult,
  type PeerThreadSeedInput,
  type PeerThreadSeedResult,
  type PeerThreadSnapshot,
  type PeerThreadWarmInput,
  type PeerThreadWarmReason,
  type PeerThreadWarmResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/** A cached thread older than this is served stale while a background refresh runs. */
const FRESH_WINDOW_MS = 30_000;

/** Four retries, five attempts: a peer is usually blipping, not gone. */
const RETRY_BACKOFF_MS = [300, 800, 2_000, 4_000] as const;

const MAX_PENDING_SYNC_ROWS = 500;
const PENDING_SWEEP_INTERVAL = Duration.seconds(30);

type SnapshotSource = "peer_fetch" | "client_seed";

/** A thread as a peer last served it, before this environment wrote it down. */
export interface PeerThreadFetchResult {
  readonly title: string | null;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
  readonly updatedAt: IsoDateTime | null;
  readonly summaryMarkdown: string;
  readonly messagesJson: string;
}

export type PeerThreadFetcher = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => Effect.Effect<PeerThreadFetchResult, PeerThreadCacheError>;

export interface PeerThreadCacheOptions {
  readonly filename: string;
  readonly localEnvironmentId: EnvironmentId;
  readonly fetcher: PeerThreadFetcher;
  readonly peerEvents?: Stream.Stream<PeerLinks.PeerLinkLifecycleEvent>;
  readonly enablePeriodicSweep?: boolean;
}

export class PeerThreadCache extends Context.Service<
  PeerThreadCache,
  {
    readonly read: (
      input: PeerThreadReadInput,
    ) => Effect.Effect<PeerThreadReadResult, PeerThreadCacheError>;
    readonly warm: (
      input: PeerThreadWarmInput,
    ) => Effect.Effect<PeerThreadWarmResult, PeerThreadCacheError>;
    readonly seed: (
      input: PeerThreadSeedInput,
    ) => Effect.Effect<PeerThreadSeedResult, PeerThreadCacheError>;
    readonly getCached: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<PeerThreadSnapshot | null, PeerThreadCacheError>;
    readonly notifyPeerReconnected: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<number, PeerThreadCacheError>;
    readonly evictPeerFetched: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<number, PeerThreadCacheError>;
    readonly listPendingSync: (environmentId?: EnvironmentId) => Effect.Effect<
      ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly reason: string;
        readonly attempts: number;
      }>,
      PeerThreadCacheError
    >;
  }
>()("t3/peer/PeerThreadCache") {}

interface CacheRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly title: string | null;
  readonly project_id: string | null;
  readonly project_name: string | null;
  readonly updated_at: string | null;
  readonly revision: number;
  readonly summary_markdown: string;
  readonly messages_json: string;
  readonly snapshot_source: string;
  readonly messages_source: string;
  readonly cached_at: string;
}

interface PendingRow {
  readonly environment_id: string;
  readonly thread_id: string;
  readonly reason: string;
  readonly attempts: number;
}

interface SnapshotInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
  readonly updatedAt: IsoDateTime | null;
  readonly summaryMarkdown: string;
  readonly messagesJson: string;
  readonly source: SnapshotSource;
  readonly messagesSource: SnapshotSource;
}

type RefreshOutcome =
  | { readonly kind: "refreshed"; readonly snapshot: PeerThreadSnapshot }
  | { readonly kind: "failed"; readonly permanent: boolean };

/** A peer's reconnect, as sleeping retries see it: an attempt older than the epoch retries at once. */
interface ReconnectSignal {
  readonly epoch: number;
  readonly wakeup: Deferred.Deferred<void>;
}

const bootstrapSchema = Effect.fn("PeerThreadCache.bootstrapSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql`PRAGMA temp_store = MEMORY`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_thread_cache (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      title TEXT,
      project_id TEXT,
      project_name TEXT,
      updated_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      summary_markdown TEXT NOT NULL DEFAULT '',
      messages_json TEXT NOT NULL DEFAULT '[]',
      snapshot_source TEXT NOT NULL DEFAULT 'peer_fetch',
      messages_source TEXT NOT NULL DEFAULT 'peer_fetch',
      cached_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(peer_thread_cache)`;
  if (!columns.some((col) => col.name === "snapshot_source")) {
    yield* sql`
      ALTER TABLE peer_thread_cache
      ADD COLUMN snapshot_source TEXT NOT NULL DEFAULT 'peer_fetch'
    `;
  }
  if (!columns.some((col) => col.name === "messages_source")) {
    yield* sql`
      ALTER TABLE peer_thread_cache
      ADD COLUMN messages_source TEXT NOT NULL DEFAULT 'peer_fetch'
    `;
    yield* sql`UPDATE peer_thread_cache SET messages_source = snapshot_source`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_thread_pending_sync (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'manual',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      enqueued_at TEXT NOT NULL,
      last_attempt_at TEXT,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
});

const clamp = (value: string, maxChars: number) =>
  value.length > maxChars ? value.slice(0, maxChars) : value;

/** Build a valid JSON array from the newest items that fit within the byte budget. */
export const serializeBoundedMessagesJson = (
  items: ReadonlyArray<unknown>,
  maxChars = PEER_THREAD_MESSAGES_JSON_MAX_CHARS,
): string => {
  const encoded: Array<string> = [];
  let total = 2; // []
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const piece = JSON.stringify(items[i]);
    if (piece === undefined) continue;
    const extra = encoded.length === 0 ? piece.length : piece.length + 1;
    if (total + extra > maxChars) break;
    encoded.unshift(piece);
    total += extra;
  }
  return `[${encoded.join(",")}]`;
};

const normalizeMessagesJson = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "[]";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return trimmed.length <= PEER_THREAD_MESSAGES_JSON_MAX_CHARS
        ? trimmed
        : serializeBoundedMessagesJson(parsed, PEER_THREAD_MESSAGES_JSON_MAX_CHARS);
    }
    return "[]";
  } catch {
    return "[]";
  }
};

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isPeerLinkError = Schema.is(PeerLinkError);

const isPermanentCause = (cause: unknown, depth = 0): boolean => {
  if (cause === null || cause === undefined || depth > 4) return false;
  if (isOrchestratorMcpFailure(cause)) {
    return (
      cause.code === "capability_denied" ||
      cause.code === "thread_not_found" ||
      cause.code === "invalid_request"
    );
  }
  if (isPeerLinkError(cause)) {
    return (
      cause.reason === "unknown_link" ||
      cause.reason === "expired" ||
      cause.reason === "incompatible" ||
      cause.reason === "disabled"
    );
  }
  if (typeof cause === "object" && "cause" in cause) {
    return isPermanentCause((cause as { readonly cause?: unknown }).cause, depth + 1);
  }
  return false;
};

const isPermanentFetchError = (error: PeerThreadCacheError): boolean =>
  isPermanentCause(error.cause);

const isPeerThreadCacheError = Schema.is(PeerThreadCacheError);

const asCacheError = (
  cause: unknown,
  environmentId?: EnvironmentId,
  threadId?: ThreadId,
): PeerThreadCacheError =>
  isPeerThreadCacheError(cause)
    ? cause
    : new PeerThreadCacheError({
        message:
          cause instanceof Error && cause.message.length > 0
            ? cause.message
            : "The peer thread cache failed.",
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(threadId === undefined ? {} : { threadId }),
        cause,
      });

/** Whatever the cache touches fails as one error, so callers never see a driver type. */
const guard = <A, E>(
  effect: Effect.Effect<A, E>,
  environmentId?: EnvironmentId,
  threadId?: ThreadId,
): Effect.Effect<A, PeerThreadCacheError> =>
  effect.pipe(Effect.mapError((cause) => asCacheError(cause, environmentId, threadId)));

const toSnapshot = (row: CacheRow, stale: boolean): PeerThreadSnapshot => ({
  environmentId: EnvironmentId.make(row.environment_id),
  threadId: ThreadId.make(row.thread_id),
  title: row.title,
  projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
  projectName: row.project_name,
  updatedAt: row.updated_at,
  revision: row.revision,
  summaryMarkdown: row.summary_markdown,
  messagesJson: row.messages_json,
  cachedAt: row.cached_at,
  stale,
});

const parseTimestampMs = (iso: string | null): number | null => {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

const make = Effect.fn("PeerThreadCache.make")(function* (options: PeerThreadCacheOptions) {
  const sql = yield* SqlClient.SqlClient;
  const serviceScope = yield* Effect.scope;
  yield* bootstrapSchema(sql);

  const inflight = yield* Ref.make<
    ReadonlyMap<string, Deferred.Deferred<Exit.Exit<RefreshOutcome, PeerThreadCacheError>>>
  >(new Map());
  const reconnects = yield* Ref.make<ReadonlyMap<string, ReconnectSignal>>(new Map());
  // Bumped on evictPeerFetched so refreshes started before an unlink never write snapshots back afterward.
  const unlinkEpochs = yield* Ref.make<ReadonlyMap<EnvironmentId, number>>(new Map());
  const activeReconnectDrains = yield* Ref.make<
    ReadonlyMap<EnvironmentId, Fiber.Fiber<void, never>>
  >(new Map());
  const cacheWritePermit = yield* Semaphore.make(1);
  const readUnlinkEpoch = (environmentId: EnvironmentId) =>
    Ref.get(unlinkEpochs).pipe(Effect.map((map) => map.get(environmentId) ?? 0));

  const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const loadRow = Effect.fn("PeerThreadCache.loadRow")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const rows = yield* guard(
      sql<CacheRow>`
          SELECT environment_id, thread_id, title, project_id, project_name, updated_at,
                 revision, summary_markdown, messages_json, snapshot_source, messages_source, cached_at
          FROM peer_thread_cache
          WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
        `,
      environmentId,
      threadId,
    );
    return rows[0] ?? null;
  });

  const load = Effect.fn("PeerThreadCache.load")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const row = yield* loadRow(environmentId, threadId);
    return row === null ? null : toSnapshot(row, false);
  });

  const isFresh = Effect.fnUntraced(function* (snapshot: PeerThreadSnapshot) {
    const cachedAtMs = DateTime.toEpochMillis(DateTime.makeUnsafe(snapshot.cachedAt));
    return (yield* nowMillis) - cachedAtMs < FRESH_WINDOW_MS;
  });

  const write = Effect.fn("PeerThreadCache.write")(function* (input: SnapshotInput) {
    const cachedAt = yield* nowIso;
    const existing = yield* loadRow(input.environmentId, input.threadId);
    const contentChanged =
      existing === null ||
      existing.title !== input.title ||
      existing.project_id !== input.projectId ||
      existing.project_name !== input.projectName ||
      existing.updated_at !== input.updatedAt ||
      existing.summary_markdown !== input.summaryMarkdown ||
      existing.messages_json !== input.messagesJson;
    const nextRevision =
      existing === null ? 1 : contentChanged ? existing.revision + 1 : existing.revision;
    const nextSource: SnapshotSource = input.source;
    const nextMessagesSource: SnapshotSource = input.messagesSource;

    yield* guard(
      sql`
          INSERT INTO peer_thread_cache (
            environment_id, thread_id, title, project_id, project_name, updated_at,
            revision, summary_markdown, messages_json, snapshot_source, messages_source, cached_at
          )
          VALUES (
            ${input.environmentId}, ${input.threadId}, ${input.title}, ${input.projectId},
            ${input.projectName}, ${input.updatedAt}, ${nextRevision}, ${input.summaryMarkdown},
            ${input.messagesJson}, ${nextSource}, ${nextMessagesSource}, ${cachedAt}
          )
          ON CONFLICT(environment_id, thread_id) DO UPDATE SET
            title = excluded.title,
            project_id = excluded.project_id,
            project_name = excluded.project_name,
            updated_at = excluded.updated_at,
            revision = excluded.revision,
            summary_markdown = excluded.summary_markdown,
            messages_json = excluded.messages_json,
            snapshot_source = excluded.snapshot_source,
            messages_source = excluded.messages_source,
            cached_at = excluded.cached_at
        `,
      input.environmentId,
      input.threadId,
    );
    yield* sql`
      DELETE FROM peer_thread_cache
      WHERE rowid NOT IN (
        SELECT rowid FROM peer_thread_cache
        ORDER BY cached_at DESC
        LIMIT 1000
      )
    `.pipe(Effect.ignore);
    return { revision: nextRevision, cachedAt };
  });

  const enqueuePendingSync = Effect.fn("PeerThreadCache.enqueuePendingSync")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    reason: PeerThreadWarmReason,
    lastError: string,
  ) {
    const now = yield* nowIso;
    yield* guard(
      sql`
          INSERT INTO peer_thread_pending_sync (
            environment_id, thread_id, reason, attempts, last_error, enqueued_at, last_attempt_at
          )
          VALUES (${environmentId}, ${threadId}, ${reason}, 1, ${lastError}, ${now}, ${now})
          ON CONFLICT(environment_id, thread_id) DO UPDATE SET
            reason = excluded.reason,
            attempts = peer_thread_pending_sync.attempts + 1,
            last_error = excluded.last_error,
            last_attempt_at = excluded.last_attempt_at
        `,
      environmentId,
      threadId,
    );
    yield* guard(
      sql`
          DELETE FROM peer_thread_pending_sync
          WHERE rowid IN (
            SELECT rowid FROM peer_thread_pending_sync
            ORDER BY enqueued_at DESC
            LIMIT -1 OFFSET ${MAX_PENDING_SYNC_ROWS}
          )
        `,
      environmentId,
      threadId,
    );
  });

  const clearPendingSync = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    yield* guard(
      sql`
          DELETE FROM peer_thread_pending_sync
          WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
        `,
      environmentId,
      threadId,
    );
  });

  const pendingRows = Effect.fn("PeerThreadCache.pendingRows")(function* (
    environmentId: EnvironmentId | undefined,
  ) {
    return environmentId === undefined
      ? yield* guard(
          sql<PendingRow>`
              SELECT environment_id, thread_id, reason, attempts
              FROM peer_thread_pending_sync
              ORDER BY enqueued_at
            `,
        )
      : yield* guard(
          sql<PendingRow>`
              SELECT environment_id, thread_id, reason, attempts
              FROM peer_thread_pending_sync
              WHERE environment_id = ${environmentId}
              ORDER BY enqueued_at
            `,
          environmentId,
        );
  });

  const reconnectSignal = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const fresh = yield* Deferred.make<void>();
    return yield* Ref.modify(reconnects, (map) => {
      const existing = map.get(environmentId);
      if (existing !== undefined) return [existing, map];
      const created: ReconnectSignal = { epoch: 0, wakeup: fresh };
      return [created, new Map(map).set(environmentId, created)];
    });
  });

  const signalReconnect = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const fresh = yield* Deferred.make<void>();
    const previous = yield* Ref.modify(reconnects, (map) => {
      const existing = map.get(environmentId);
      const next: ReconnectSignal = { epoch: (existing?.epoch ?? 0) + 1, wakeup: fresh };
      return [existing, new Map(map).set(environmentId, next)];
    });
    if (previous !== undefined) yield* Deferred.succeed(previous.wakeup, undefined);
  });

  // A reconnect that lands between attempts must not cost a full backoff, so the
  // attempt's epoch decides: an older epoch means the peer is back already.
  const waitForReconnect = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    delayMs: number,
    epochAtAttempt: number,
  ) {
    const signal = yield* reconnectSignal(environmentId);
    if (signal.epoch > epochAtAttempt) return;
    yield* Effect.raceFirst(Effect.sleep(Duration.millis(delayMs)), Deferred.await(signal.wakeup));
  });

  const fetchWithRetries = Effect.fn("PeerThreadCache.fetchWithRetries")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    retry: boolean,
  ) {
    let attempt = 0;
    while (true) {
      const epoch = (yield* reconnectSignal(environmentId)).epoch;
      const result = yield* Effect.result(options.fetcher(environmentId, threadId));
      if (Result.isSuccess(result)) return result.success;
      if (isPermanentFetchError(result.failure)) return yield* result.failure;
      const delayMs = retry ? RETRY_BACKOFF_MS[attempt] : undefined;
      if (delayMs === undefined) return yield* result.failure;
      yield* waitForReconnect(environmentId, delayMs, epoch);
      attempt += 1;
    }
  });

  const refresh = Effect.fn("PeerThreadCache.refresh")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    reason: PeerThreadWarmReason,
    retry: boolean,
  ): Effect.fn.Return<RefreshOutcome, PeerThreadCacheError> {
    const epochBeforeFetch = yield* readUnlinkEpoch(environmentId);
    const fetched = yield* Effect.result(fetchWithRetries(environmentId, threadId, retry));
    // Check unlink epoch and commit under cacheWritePermit so evictPeerFetched can never race
    // past the epoch check while an in-flight refresh writes to SQLite.
    return yield* cacheWritePermit.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* readUnlinkEpoch(environmentId)) !== epochBeforeFetch) {
          return { kind: "failed", permanent: true } as const;
        }
        if (Result.isFailure(fetched)) {
          if (isPermanentFetchError(fetched.failure)) {
            // Permanent denial / 404 / unlinked: evict any peer-fetched cached transcript
            // (including peer-fetched messages backfilled into a client_seed row) so subsequent
            // reads cannot keep serving revoked peer data.
            yield* guard(
              sql`
                DELETE FROM peer_thread_cache
                WHERE environment_id = ${environmentId}
                  AND thread_id = ${threadId}
                  AND snapshot_source = 'peer_fetch'
              `,
              environmentId,
              threadId,
            );
            yield* guard(
              sql`
                UPDATE peer_thread_cache
                SET messages_json = '[]',
                    messages_source = 'client_seed',
                    revision = revision + 1
                WHERE environment_id = ${environmentId}
                  AND thread_id = ${threadId}
                  AND snapshot_source = 'client_seed'
                  AND messages_source = 'peer_fetch'
              `,
              environmentId,
              threadId,
            );
            yield* clearPendingSync(environmentId, threadId);
            return { kind: "failed", permanent: true } as const;
          }
          yield* enqueuePendingSync(environmentId, threadId, reason, fetched.failure.message);
          return { kind: "failed", permanent: false } as const;
        }
        const existingRow = yield* loadRow(environmentId, threadId);
        const existingMs = parseTimestampMs(existingRow?.updated_at ?? null);
        const fetchedMs = parseTimestampMs(fetched.success.updatedAt);
        const fetchedMessagesJson = normalizeMessagesJson(fetched.success.messagesJson);
        if (
          existingRow !== null &&
          existingMs !== null &&
          (fetchedMs === null || fetchedMs < existingMs)
        ) {
          // A newer snapshot (e.g. from a client seed) landed while this fetch was in flight.
          // Preserve the newer metadata, backfill transcript messages (marking messages_source =
          // 'peer_fetch' and bumping revision so unlink/denial strips them cleanly), bump
          // cached_at, and clear pending_sync so SWR / sweeps stop looping.
          const refreshedAt = yield* nowIso;
          const backfilledMessages =
            existingRow.messages_json === "[]" && fetchedMessagesJson !== "[]";
          const nextMessagesJson = backfilledMessages
            ? fetchedMessagesJson
            : existingRow.messages_json;
          const nextMessagesSource = backfilledMessages
            ? "peer_fetch"
            : existingRow.messages_source;
          const nextRevision = backfilledMessages ? existingRow.revision + 1 : existingRow.revision;
          yield* guard(
            sql`
              UPDATE peer_thread_cache
              SET cached_at = ${refreshedAt},
                  messages_json = ${nextMessagesJson},
                  messages_source = ${nextMessagesSource},
                  revision = ${nextRevision}
              WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
            `,
            environmentId,
            threadId,
          );
          yield* clearPendingSync(environmentId, threadId);
          return {
            kind: "refreshed",
            snapshot: toSnapshot(
              {
                ...existingRow,
                cached_at: refreshedAt,
                messages_json: nextMessagesJson,
                messages_source: nextMessagesSource,
                revision: nextRevision,
              },
              false,
            ),
          } as const;
        }
        const summaryMarkdown = clamp(
          fetched.success.summaryMarkdown,
          PEER_THREAD_SUMMARY_MAX_CHARS,
        );
        const messagesJson = fetchedMessagesJson;
        const written = yield* write({
          environmentId,
          threadId,
          title: fetched.success.title,
          projectId: fetched.success.projectId,
          projectName: fetched.success.projectName,
          updatedAt: fetched.success.updatedAt,
          summaryMarkdown,
          messagesJson,
          source: "peer_fetch",
          messagesSource: "peer_fetch",
        });
        yield* clearPendingSync(environmentId, threadId);
        return {
          kind: "refreshed",
          snapshot: {
            environmentId,
            threadId,
            title: fetched.success.title,
            projectId: fetched.success.projectId,
            projectName: fetched.success.projectName,
            updatedAt: fetched.success.updatedAt,
            revision: written.revision,
            summaryMarkdown,
            messagesJson,
            cachedAt: written.cachedAt,
            stale: false,
          },
        } as const;
      }),
    );
  });

  // One remote read per thread at a time: publishing the Deferred and forking the
  // service-owned producer are uninterruptible together so interrupting the initiating
  // caller can never strand an uncompleted entry in `inflight`.
  const refreshOnce = Effect.fn("PeerThreadCache.refreshOnce")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    reason: PeerThreadWarmReason,
    retry: boolean,
  ): Effect.fn.Return<RefreshOutcome, PeerThreadCacheError> {
    const key = `${environmentId}\u0000${threadId}`;
    const target = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const created = yield* Deferred.make<Exit.Exit<RefreshOutcome, PeerThreadCacheError>>();
        const shared = yield* Ref.modify(inflight, (map) => {
          const existing = map.get(key);
          if (existing !== undefined) return [existing, map];
          return [null, new Map(map).set(key, created)];
        });
        if (shared !== null) return shared;
        yield* Effect.forkIn(
          Effect.exit(restore(refresh(environmentId, threadId, reason, retry))).pipe(
            Effect.flatMap((resolved) =>
              Ref.update(inflight, (map) => {
                if (map.get(key) !== created) return map;
                const next = new Map(map);
                next.delete(key);
                return next;
              }).pipe(Effect.andThen(Deferred.succeed(created, resolved))),
            ),
          ),
          serviceScope,
        );
        return created;
      }),
    );

    const exit = yield* Deferred.await(target);
    if (Exit.isSuccess(exit)) return exit.value;
    return yield* Effect.failCause(exit.cause);
  });

  const read: PeerThreadCache["Service"]["read"] = Effect.fn("PeerThreadCache.read")(
    function* (input) {
      const { environmentId, threadId } = input;
      if (environmentId === options.localEnvironmentId) {
        return { status: "local", snapshot: null };
      }
      const cached = yield* load(environmentId, threadId);
      if (cached !== null && input.forceRefresh !== true) {
        if (yield* isFresh(cached)) {
          return { status: "fresh", snapshot: cached };
        }
        // True stale-while-revalidate: serve cached immediately and refresh in background.
        yield* Effect.forkIn(
          refreshOnce(environmentId, threadId, "manual", true).pipe(Effect.ignore),
          serviceScope,
        );
        return { status: "stale", snapshot: { ...cached, stale: true } };
      }
      const outcome = yield* refreshOnce(environmentId, threadId, "manual", true);
      if (outcome.kind === "refreshed") return { status: "fresh", snapshot: outcome.snapshot };
      // Always re-read SQLite after refresh fails: unlink/denial may have evicted a prior
      // peer_fetch row, or a concurrent client-bridge seed() may have populated a cold cache.
      const remaining = yield* load(environmentId, threadId);
      return remaining === null
        ? { status: outcome.permanent ? "unavailable" : "pending_sync", snapshot: null }
        : { status: "stale", snapshot: { ...remaining, stale: true } };
    },
  );

  const warm: PeerThreadCache["Service"]["warm"] = Effect.fn("PeerThreadCache.warm")(
    function* (input) {
      const { environmentId, threadId } = input;
      if (environmentId === options.localEnvironmentId) {
        return { environmentId, threadId, status: "local", cachedAt: null, stale: false };
      }
      const cached = yield* load(environmentId, threadId);
      if (cached !== null && (yield* isFresh(cached))) {
        return {
          environmentId,
          threadId,
          status: "cached",
          cachedAt: cached.cachedAt,
          stale: false,
        };
      }
      const outcome = yield* refreshOnce(environmentId, threadId, input.reason ?? "manual", true);
      if (outcome.kind === "refreshed") {
        return {
          environmentId,
          threadId,
          status: "cached",
          cachedAt: outcome.snapshot.cachedAt,
          stale: false,
        };
      }
      const remaining = yield* load(environmentId, threadId);
      return remaining === null
        ? {
            environmentId,
            threadId,
            status: outcome.permanent ? "unavailable" : "pending_sync",
            cachedAt: null,
            stale: false,
          }
        : {
            environmentId,
            threadId,
            status: "stale_cached",
            cachedAt: remaining.cachedAt,
            stale: true,
          };
    },
  );

  const seed: PeerThreadCache["Service"]["seed"] = Effect.fn("PeerThreadCache.seed")(
    function* (input) {
      if (input.environmentId === options.localEnvironmentId) {
        const cachedAt = yield* nowIso;
        return {
          snapshot: {
            environmentId: input.environmentId,
            threadId: input.threadId,
            title: input.title ?? null,
            projectId: input.projectId ?? null,
            projectName: input.projectName ?? null,
            updatedAt: input.updatedAt ?? null,
            revision: 0,
            summaryMarkdown: clamp(input.summaryMarkdown, PEER_THREAD_SUMMARY_MAX_CHARS),
            messagesJson:
              input.messagesJson !== undefined ? normalizeMessagesJson(input.messagesJson) : "[]",
            cachedAt,
            stale: false,
          },
        };
      }
      return yield* cacheWritePermit.withPermits(1)(
        Effect.gen(function* () {
          const existingRow = yield* loadRow(input.environmentId, input.threadId);
          const existing = existingRow === null ? null : toSnapshot(existingRow, false);
          const existingMs = parseTimestampMs(existing?.updatedAt ?? null);
          const incomingMs = parseTimestampMs(input.updatedAt ?? null);
          if (
            existing !== null &&
            existingMs !== null &&
            (incomingMs === null || incomingMs < existingMs)
          ) {
            return { snapshot: existing };
          }
          const summaryMarkdown = clamp(input.summaryMarkdown, PEER_THREAD_SUMMARY_MAX_CHARS);
          const normalizedIncomingMessages =
            input.messagesJson !== undefined ? normalizeMessagesJson(input.messagesJson) : "[]";
          const hasExistingMessages = existingRow !== null && existingRow.messages_json !== "[]";
          // Treat an empty "[]" seed over an already-populated peer_fetch row as summary-only so
          // it cannot clobber real messages or relabel peer_fetch as client_seed to bypass unlink.
          const hasIncomingMessages =
            input.messagesJson !== undefined &&
            (normalizedIncomingMessages !== "[]" || !hasExistingMessages);
          const preservesPeerMessages = !hasIncomingMessages && hasExistingMessages;
          const messagesJson = preservesPeerMessages
            ? existingRow.messages_json
            : normalizedIncomingMessages;
          // Summary-only updates (no transcript messages supplied) must never relabel a
          // peer_fetch row as client_seed (which would bypass unlink eviction) and must not
          // clear pending_sync before the full transcript is fetched.
          const nextSource: SnapshotSource =
            !hasIncomingMessages && existingRow?.snapshot_source === "peer_fetch"
              ? "peer_fetch"
              : "client_seed";
          const nextMessagesSource: SnapshotSource = preservesPeerMessages
            ? existingRow.messages_source === "client_seed"
              ? "client_seed"
              : "peer_fetch"
            : "client_seed";

          const written = yield* write({
            environmentId: input.environmentId,
            threadId: input.threadId,
            title: input.title ?? existing?.title ?? null,
            projectId: input.projectId ?? existing?.projectId ?? null,
            projectName: input.projectName ?? existing?.projectName ?? null,
            updatedAt: input.updatedAt ?? existing?.updatedAt ?? null,
            summaryMarkdown,
            messagesJson,
            source: nextSource,
            messagesSource: nextMessagesSource,
          });
          if (hasIncomingMessages) {
            yield* clearPendingSync(input.environmentId, input.threadId);
          }
          return {
            snapshot: {
              environmentId: input.environmentId,
              threadId: input.threadId,
              title: input.title ?? existing?.title ?? null,
              projectId: input.projectId ?? existing?.projectId ?? null,
              projectName: input.projectName ?? existing?.projectName ?? null,
              updatedAt: input.updatedAt ?? existing?.updatedAt ?? null,
              revision: written.revision,
              summaryMarkdown,
              messagesJson,
              cachedAt: written.cachedAt,
              stale: false,
            },
          };
        }),
      );
    },
  );

  const getCached: PeerThreadCache["Service"]["getCached"] = Effect.fn("PeerThreadCache.getCached")(
    function* (environmentId, threadId) {
      const cached = yield* load(environmentId, threadId);
      if (cached === null) return null;
      return { ...cached, stale: !(yield* isFresh(cached)) };
    },
  );

  const drainPendingForEnvironment = Effect.fn("PeerThreadCache.drainPendingForEnvironment")(
    function* (environmentId: EnvironmentId) {
      const pending = yield* pendingRows(environmentId);
      const epochAtStart = yield* readUnlinkEpoch(environmentId);
      let synced = 0;
      for (const row of pending) {
        if ((yield* readUnlinkEpoch(environmentId)) !== epochAtStart) {
          break;
        }
        const outcome = yield* refreshOnce(
          EnvironmentId.make(row.environment_id),
          ThreadId.make(row.thread_id),
          "reconnect",
          false,
        );
        if (outcome.kind === "refreshed") {
          synced += 1;
        } else if (!outcome.permanent) {
          // Short-circuit the rest of this environment's pending rows on first transient offline failure.
          break;
        }
      }
      return synced;
    },
  );

  const notifyPeerReconnected: PeerThreadCache["Service"]["notifyPeerReconnected"] = Effect.fn(
    "PeerThreadCache.notifyPeerReconnected",
  )(function* (environmentId) {
    yield* signalReconnect(environmentId);
    return yield* drainPendingForEnvironment(environmentId);
  });

  const evictPeerFetched: PeerThreadCache["Service"]["evictPeerFetched"] = Effect.fn(
    "PeerThreadCache.evictPeerFetched",
  )(function* (environmentId) {
    return yield* cacheWritePermit.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.update(unlinkEpochs, (map) => {
          const next = new Map(map);
          next.set(environmentId, (map.get(environmentId) ?? 0) + 1);
          return next;
        });
        const deleted = yield* guard(
          sql<{ readonly thread_id: string }>`
              DELETE FROM peer_thread_cache
              WHERE environment_id = ${environmentId} AND snapshot_source = 'peer_fetch'
              RETURNING thread_id
            `,
          environmentId,
        );
        const stripped = yield* guard(
          sql<{ readonly thread_id: string }>`
              UPDATE peer_thread_cache
              SET messages_json = '[]',
                  messages_source = 'client_seed',
                  revision = revision + 1
              WHERE environment_id = ${environmentId}
                AND snapshot_source = 'client_seed'
                AND messages_source = 'peer_fetch'
              RETURNING thread_id
            `,
          environmentId,
        );
        yield* guard(
          sql`DELETE FROM peer_thread_pending_sync WHERE environment_id = ${environmentId}`,
          environmentId,
        );
        return deleted.length + stripped.length;
      }),
    );
  });

  const listPendingSync: PeerThreadCache["Service"]["listPendingSync"] = Effect.fn(
    "PeerThreadCache.listPendingSync",
  )(function* (environmentId) {
    const rows = yield* pendingRows(environmentId);
    return rows.map((row) => ({
      environmentId: EnvironmentId.make(row.environment_id),
      threadId: ThreadId.make(row.thread_id),
      reason: row.reason,
      attempts: row.attempts,
    }));
  });

  if (options.peerEvents !== undefined) {
    yield* options.peerEvents.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.kind === "unlinked") {
            const existingDrain = yield* Ref.modify(activeReconnectDrains, (map) => {
              const found = map.get(event.environmentId);
              if (found === undefined) return [undefined, map];
              const next = new Map(map);
              next.delete(event.environmentId);
              return [found, next];
            });
            if (existingDrain !== undefined) {
              yield* Fiber.interrupt(existingDrain).pipe(
                Effect.ignore,
                Effect.forkIn(serviceScope),
              );
            }
            yield* evictPeerFetched(event.environmentId).pipe(Effect.asVoid, Effect.ignore);
            return;
          }
          // Fork reconnect drains so an incoming unlink event is processed immediately.
          const drainFiber = yield* Effect.forkIn(
            notifyPeerReconnected(event.environmentId).pipe(Effect.asVoid, Effect.ignore),
            serviceScope,
          );
          yield* Ref.update(activeReconnectDrains, (map) =>
            new Map(map).set(event.environmentId, drainFiber),
          );
        }),
      ),
      Effect.forkScoped,
    );
  }

  if (options.enablePeriodicSweep === true) {
    yield* Effect.gen(function* () {
      const pending = yield* pendingRows(undefined).pipe(Effect.orElseSucceed(() => []));
      const envs = new Set(pending.map((row) => EnvironmentId.make(row.environment_id)));
      for (const envId of envs) {
        yield* drainPendingForEnvironment(envId).pipe(Effect.ignore);
      }
    }).pipe(Effect.repeat(Schedule.spaced(PENDING_SWEEP_INTERVAL)), Effect.forkScoped);
  }

  return {
    read,
    warm,
    seed,
    getCached,
    notifyPeerReconnected,
    evictPeerFetched,
    listPendingSync,
  };
});

export const makePeerThreadCacheLayer = (options: PeerThreadCacheOptions) =>
  Layer.effect(PeerThreadCache, make(options)).pipe(
    Layer.provide(NodeSqliteClient.layer({ filename: options.filename })),
  );

const summaryFrom = (result: OrchestratorMcpThreadReadResult): string => {
  const lines = [`# ${result.thread.title}`];
  for (const item of result.items) {
    const text = item.text?.trim() ?? "";
    if (text.length === 0) continue;
    lines.push("", `**${item.title ?? item.type}**`, "", text);
  }
  return clamp(lines.join("\n"), PEER_THREAD_SUMMARY_MAX_CHARS);
};

const PeerProjectTitleResult = Schema.Struct({
  title: Schema.String,
});

const fetcherFrom = (peers: PeerMcpClient.PeerMcpClient["Service"]): PeerThreadFetcher => {
  const projectTitles = new Map<string, string>();
  return (environmentId, threadId) =>
    Effect.gen(function* () {
      const result = yield* peers.call({
        environmentId,
        tool: "t3_thread_read",
        arguments: { threadId, view: "messages", limit: 30 },
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
        success: OrchestratorMcpThreadReadResult,
      });
      let projectName: string | null = null;
      if (result.thread.projectId !== null) {
        const cacheKey = `${environmentId}\u0000${result.thread.projectId}`;
        const cachedTitle = projectTitles.get(cacheKey);
        if (cachedTitle !== undefined) {
          projectName = cachedTitle;
        } else {
          const projectResult = yield* peers
            .call({
              environmentId,
              tool: "t3_project_read",
              arguments: { projectId: result.thread.projectId },
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
              success: PeerProjectTitleResult,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (projectResult !== null && projectResult.title.trim().length > 0) {
            projectName = projectResult.title;
            if (projectTitles.size >= 500) {
              const oldestKey = projectTitles.keys().next().value;
              if (oldestKey !== undefined) projectTitles.delete(oldestKey);
            }
            projectTitles.set(cacheKey, projectName);
          }
        }
      }
      return {
        title: result.thread.title,
        projectId: result.thread.projectId,
        projectName,
        updatedAt: result.thread.updatedAt,
        summaryMarkdown: summaryFrom(result),
        messagesJson: serializeBoundedMessagesJson(
          result.items,
          PEER_THREAD_MESSAGES_JSON_MAX_CHARS,
        ),
      };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new PeerThreadCacheError({
            message: cause.message.length > 0 ? cause.message : "The peer read failed.",
            environmentId,
            threadId,
            cause,
          }),
      ),
    );
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const peers = yield* PeerMcpClient.PeerMcpClient;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const filename = path.join(path.dirname(config.dbPath), "peer-thread-cache.sqlite");
    yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
    return makePeerThreadCacheLayer({
      filename,
      localEnvironmentId: yield* environment.getEnvironmentId,
      fetcher: fetcherFrom(peers),
      peerEvents: peerLinks.events,
      enablePeriodicSweep: true,
    });
  }),
);
