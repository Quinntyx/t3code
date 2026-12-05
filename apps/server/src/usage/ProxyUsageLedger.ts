import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ThreadId,
  UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClientError } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { ProxyUsageRequestsRepositoryError } from "../persistence/Errors.ts";
import * as ProxyUsageRequests from "../persistence/ProxyUsageRequests.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import {
  proxyUsageRecord,
  proxyUsageTag,
  proxyUsageTagPrefix,
  servedByHub,
  type ProxyUsageRow,
} from "./proxyUsage.ts";
import { readSourceManagementKey } from "./UsageLimitSources.ts";

const PAGE_LIMIT = 1000;
const MAX_PAGES_PER_SYNC = 50;
// Well inside the hub's retention, so no row expires before it is imported.
const IMPORT_INTERVAL = "5 minutes";
// A hub that answered is trusted this long before a launch asks it again.
const ANSWERED_FOR_MS = 10 * 60_000;
const UNREACHABLE_FOR_MS = 60_000;
// The hub appends a request's row just after the request ends.
const ROW_APPEND_GRACE_MS = 10_000;

type HubState = "answering" | "disabled" | "unreachable";

interface HubHealth {
  readonly state: HubState;
  readonly checkedAtMs: number;
  /** T3 time at which the last complete import began; every earlier row is cached. */
  readonly importedThroughMs: number | null;
}

interface Hub {
  /** Settings id and URL, so editing a hub's URL forgets what the old address said. */
  readonly key: string;
  readonly config: UsageLimitSourceConfig;
}

export interface ProxyUsageTagInput {
  /** The provider's effective inference endpoint, such as Claude's ANTHROPIC_BASE_URL. */
  readonly baseUrl: string | undefined;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
}

export interface ProxyUsageTaggingService {
  /** The tag to send, or null unless the endpoint is a hub whose request ledger answers. */
  readonly tagFor: (input: ProxyUsageTagInput) => Effect.Effect<string | null>;
}

/**
 * Per-request usage from the CLIProxyAPI hubs in `usageLimitSources`, imported in the
 * background and cached locally so it outlives the hub's retention.
 */
export class ProxyUsageLedger extends Context.Service<
  ProxyUsageLedger,
  ProxyUsageTaggingService & {
    /** Imports new rows from every enabled hub; concurrent callers share one run. */
    readonly sync: Effect.Effect<void>;
    /** Waits briefly for rows up to `throughMs` when a hub that holds them is answering. */
    readonly catchUp: (throughMs: number) => Effect.Effect<void>;
    readonly read: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<
      {
        readonly rows: ReadonlyArray<ProxyUsageRow>;
        /** Tagged requests that ended before this T3 time are all cached; null before any import. */
        readonly importedThroughMs: number | null;
      },
      ProxyUsageRequestsRepositoryError
    >;
  }
>()("t3/usage/ProxyUsageLedger") {}

const ledgerDisabled = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  (error.reason.response.status === 404 || error.reason.response.status === 503);

export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const repository = yield* ProxyUsageRequests.ProxyUsageRequestsRepository;
  const secrets = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settingsService = yield* Settings.ServerSettingsService;
  const serviceScope = yield* Effect.scope;
  const health = yield* Ref.make(new Map<string, HubHealth>());

  const enabledHubs = settingsService.getSettings.pipe(
    Effect.map((settings: ServerSettings) =>
      Object.entries(settings.usageLimitSources).flatMap(([id, config]): Array<Hub> =>
        config.enabled ? [{ key: `${id}\u0000${config.url}`, config }] : [],
      ),
    ),
    Effect.orElseSucceed((): ReadonlyArray<Hub> => []),
  );

  const record = (key: string, state: HubState, importedThroughMs?: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((checkedAtMs) =>
        Ref.update(health, (current) =>
          new Map(current).set(key, {
            state,
            checkedAtMs,
            importedThroughMs: importedThroughMs ?? current.get(key)?.importedThroughMs ?? null,
          }),
        ),
      ),
    );

  const importHub = Effect.fn("ProxyUsageLedger.importHub")(function* (
    hub: Hub,
    tagPrefix: string,
  ) {
    const startedAtMs = yield* Clock.currentTimeMillis;
    const managementKey = yield* readSourceManagementKey(secrets, hub.config);
    if (managementKey.length === 0) return yield* record(hub.key, "unreachable");
    const source = { url: hub.config.url, managementKey };
    const stored = yield* repository.cursor(hub.key);
    let ledgerId = stored?.ledgerId;
    let after = stored?.cursor ?? 0;
    for (let page = 0; page < MAX_PAGES_PER_SYNC; page++) {
      const response = yield* api.readUsageRequests(source, {
        after,
        limit: PAGE_LIMIT,
        tagPrefix,
      });
      if (ledgerId !== undefined && response.ledger_id !== ledgerId && after > 0) {
        // The hub recreated its ledger, so the old cursor means nothing there.
        ledgerId = response.ledger_id;
        after = 0;
        continue;
      }
      if (after > 0 && after + 1 < response.oldest_seq) {
        yield* Effect.logWarning("proxy usage rows expired on the hub before T3 imported them", {
          hub: hub.config.url,
          after,
          oldestSeq: response.oldest_seq,
        });
      }
      const id = response.ledger_id;
      ledgerId = id;
      yield* repository.savePage({
        sourceKey: hub.key,
        cursor: { ledgerId: id, cursor: response.next_cursor },
        records: response.requests.flatMap((request) => {
          const row = proxyUsageRecord(id, request, tagPrefix);
          return row === null ? [] : [row];
        }),
      });
      after = response.next_cursor;
      if (!response.has_more) return yield* record(hub.key, "answering", startedAtMs);
    }
    // More pages remain; the next run continues from the saved cursor.
    yield* record(hub.key, "answering");
  });

  const runImport = Effect.gen(function* () {
    const tagPrefix = proxyUsageTagPrefix(yield* environment.getEnvironmentId);
    yield* Effect.forEach(
      yield* enabledHubs,
      (hub) =>
        importHub(hub, tagPrefix).pipe(
          Effect.catchCause((cause) =>
            record(hub.key, ledgerDisabled(Cause.squash(cause)) ? "disabled" : "unreachable").pipe(
              Effect.andThen(Effect.logDebug("proxy usage import failed", { cause })),
            ),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  // Concurrent callers share one run on the service scope, so a caller that stops waiting
  // leaves the import running.
  let inFlight: Deferred.Deferred<void> | null = null;
  const sync: Effect.Effect<void> = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let pending = inFlight;
      if (pending === null) {
        const candidate = Deferred.makeUnsafe<void>();
        inFlight = candidate;
        pending = candidate;
        const fiber = yield* runImport.pipe(
          Effect.forkIn(serviceScope, { startImmediately: true }),
        );
        fiber.addObserver(() => {
          if (inFlight === candidate) inFlight = null;
          Deferred.doneUnsafe(candidate, Effect.void);
        });
      }
      yield* restore(Deferred.await(pending));
    }),
  );

  const importedThroughMs = Effect.gen(function* () {
    const hubs = yield* enabledHubs;
    const current = yield* Ref.get(health);
    // Hubs with their ledger off never tag a request, so they cannot be behind.
    const relevant = hubs.flatMap((hub) => {
      const entry = current.get(hub.key);
      return entry?.state === "disabled" ? [] : [entry?.importedThroughMs ?? null];
    });
    if (relevant.length === 0 || relevant.includes(null)) return null;
    return Math.min(...(relevant as Array<number>)) - ROW_APPEND_GRACE_MS;
  });

  const catchUp = Effect.fn("ProxyUsageLedger.catchUp")(function* (throughMs: number) {
    const through = yield* importedThroughMs;
    if (through !== null && through >= throughMs) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const current = yield* Ref.get(health);
    const answering = (yield* enabledHubs).some((hub) => {
      const entry = current.get(hub.key);
      return (
        entry === undefined ||
        entry.state === "answering" ||
        nowMs - entry.checkedAtMs >= UNREACHABLE_FOR_MS
      );
    });
    if (!answering) return;
    yield* sync.pipe(Effect.timeout("1500 millis"), Effect.ignore);
  });

  const read = Effect.fn("ProxyUsageLedger.read")(function* (threadIds: ReadonlyArray<ThreadId>) {
    return {
      rows: yield* repository.rowsForThreads(threadIds),
      importedThroughMs: yield* importedThroughMs,
    };
  });

  const tagFor = Effect.fn("ProxyUsageLedger.tagFor")(function* (input: ProxyUsageTagInput) {
    const { baseUrl } = input;
    if (baseUrl === undefined || baseUrl.trim().length === 0) return null;
    const hubs = (yield* enabledHubs).filter((hub) => servedByHub(baseUrl, hub.config.url));
    if (hubs.length === 0) return null;
    const answers = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const current = yield* Ref.get(health);
      const states = hubs.map((hub) => {
        const entry = current.get(hub.key);
        const fresh =
          entry !== undefined &&
          nowMs - entry.checkedAtMs <
            (entry.state === "answering" ? ANSWERED_FOR_MS : UNREACHABLE_FOR_MS);
        return fresh ? entry.state : undefined;
      });
      return { answering: states.includes("answering"), stale: states.includes(undefined) };
    });
    let state = yield* answers;
    if (!state.answering && state.stale) {
      // The tag is fixed for the process's lifetime, so a launch waits briefly for the check.
      yield* sync.pipe(Effect.timeout("3 seconds"), Effect.ignore);
      state = yield* answers;
    }
    if (!state.answering) return null;
    return proxyUsageTag({
      environmentId: yield* environment.getEnvironmentId,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      threadId: input.threadId,
    });
  });

  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changes,
    Stream.runForEach(() => sync),
    Effect.forkScoped,
  );
  yield* Effect.forever(Effect.sleep(IMPORT_INTERVAL).pipe(Effect.andThen(sync))).pipe(
    Effect.forkScoped,
  );
  yield* sync.pipe(Effect.forkScoped);

  return ProxyUsageLedger.of({ sync, catchUp, read, tagFor });
});

export const layer = Layer.effect(ProxyUsageLedger, make).pipe(
  Layer.provide(ProxyUsageRequests.layer),
  Layer.provide(SecretResolverLayer.layer),
);

/** What provider adapters read when they are built; by default nothing is tagged. */
export class ProxyUsageTagging extends Context.Reference<ProxyUsageTaggingService>(
  "t3/usage/ProxyUsageTagging",
  {
    defaultValue: () => ({ tagFor: () => Effect.succeed(null) }),
  },
) {}

export const layerTagging = Layer.effect(
  ProxyUsageTagging,
  Effect.gen(function* () {
    const ledger = yield* ProxyUsageLedger;
    return { tagFor: ledger.tagFor };
  }),
);
