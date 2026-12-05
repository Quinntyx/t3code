import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ThreadId,
  UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProxyUsageRequests from "../persistence/ProxyUsageRequests.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { proxyUsageRow, proxyUsageTag, proxyUsageTagPrefix } from "./proxyUsage.ts";
import { readSourceManagementKey } from "./UsageLimitSources.ts";

const PAGE_LIMIT = 1000;
const MAX_PAGES_PER_SYNC = 50;
// A hub that just answered is trusted for this long before a launch checks it again.
const AVAILABLE_FOR_MS = 10 * 60_000;
const UNAVAILABLE_FOR_MS = 60_000;

const readEnabledSources = Effect.gen(function* () {
  const settingsService = yield* Settings.ServerSettingsService;
  return yield* settingsService.getSettings.pipe(
    Effect.map((settings: ServerSettings) =>
      Object.entries(settings.usageLimitSources).filter(([, config]) => config.enabled),
    ),
    Effect.orElseSucceed((): ReadonlyArray<[string, UsageLimitSourceConfig]> => []),
  );
});

/**
 * Per-request usage from the CLIProxyAPI hubs in `usageLimitSources`, cached locally so it
 * outlives the hub's retention.
 */
export class ProxyUsageLedger extends Context.Service<
  ProxyUsageLedger,
  {
    /** Imports new ledger rows from every enabled hub. Never fails. */
    readonly sync: Effect.Effect<void>;
    readonly rowsForThreads: ProxyUsageRequests.ProxyUsageRequestsRepository["Service"]["rowsForThreads"];
  }
>()("t3/usage/ProxyUsageLedger") {}

export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const repository = yield* ProxyUsageRequests.ProxyUsageRequestsRepository;
  const secrets = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serviceScope = yield* Effect.scope;
  const enabledSources = readEnabledSources.pipe(
    Effect.provideService(Settings.ServerSettingsService, yield* Settings.ServerSettingsService),
  );

  const syncSource = Effect.fn("ProxyUsageLedger.syncSource")(function* (
    sourceId: string,
    config: UsageLimitSourceConfig,
    tagPrefix: string,
  ) {
    const managementKey = yield* readSourceManagementKey(secrets, config);
    if (managementKey.length === 0) return;
    const hub = { url: config.url, managementKey };
    const stored = yield* repository.cursor(sourceId);
    let ledgerId = stored?.ledgerId;
    let after = stored?.cursor ?? 0;
    for (let page = 0; page < MAX_PAGES_PER_SYNC; page++) {
      const response = yield* api.readUsageRequests(hub, { after, limit: PAGE_LIMIT, tagPrefix });
      const receivedAtMs = yield* Clock.currentTimeMillis;
      if (ledgerId !== undefined && response.ledger_id !== ledgerId && after > 0) {
        // The hub recreated its ledger, so the old cursor means nothing there.
        ledgerId = response.ledger_id;
        after = 0;
        continue;
      }
      ledgerId = response.ledger_id;
      const serverMs = Date.parse(response.server_time);
      const clockOffsetMs = Number.isNaN(serverMs) ? 0 : serverMs - receivedAtMs;
      yield* repository.savePage({
        sourceId,
        cursor: { ledgerId, cursor: response.next_cursor },
        rows: response.requests.flatMap((request) => {
          const row = proxyUsageRow(request, tagPrefix, clockOffsetMs);
          return row === null ? [] : [{ ...row, seq: request.seq }];
        }),
      });
      after = response.next_cursor;
      if (!response.has_more) return;
    }
  });

  let lastFailedAtMs: number | null = null;
  const runSync = Effect.gen(function* () {
    const tagPrefix = proxyUsageTagPrefix(yield* environment.getEnvironmentId);
    const failures = yield* Effect.forEach(
      yield* enabledSources,
      ([sourceId, config]) =>
        syncSource(sourceId, config, tagPrefix).pipe(
          Effect.as(false),
          Effect.catchCause((cause) =>
            Effect.logDebug("proxy usage sync failed", { sourceId, cause }).pipe(Effect.as(true)),
          ),
        ),
      { concurrency: 4 },
    );
    lastFailedAtMs = failures.some(Boolean) ? yield* Clock.currentTimeMillis : null;
  });

  // Concurrent callers share one run on the service scope, so a caller that stops waiting
  // leaves the import running. After a failure, callers start a retry without waiting on it.
  let inFlight: Deferred.Deferred<void> | null = null;
  const sync: Effect.Effect<void> = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let pending = inFlight;
      if (pending === null) {
        const candidate = Deferred.makeUnsafe<void>();
        inFlight = candidate;
        pending = candidate;
        const fiber = yield* runSync.pipe(Effect.forkIn(serviceScope, { startImmediately: true }));
        fiber.addObserver(() => {
          if (inFlight === candidate) inFlight = null;
          Deferred.doneUnsafe(candidate, Effect.void);
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (lastFailedAtMs !== null && nowMs - lastFailedAtMs < UNAVAILABLE_FOR_MS) return;
      yield* restore(Deferred.await(pending));
    }),
  );

  return ProxyUsageLedger.of({ sync, rowsForThreads: repository.rowsForThreads });
});

export const layer = Layer.effect(ProxyUsageLedger, make).pipe(
  Layer.provide(ProxyUsageRequests.layer),
  Layer.provide(SecretResolverLayer.layer),
);

export interface ProxyUsageTagInput {
  /** The provider's effective inference endpoint, such as Claude's ANTHROPIC_BASE_URL. */
  readonly baseUrl: string | undefined;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
}

/**
 * Read by provider adapters when they are built. A provider whose traffic goes through a hub
 * with its request ledger on tags each request with its thread; by default nothing is tagged.
 */
export interface ProxyUsageTaggingService {
  readonly tagFor: (input: ProxyUsageTagInput) => Effect.Effect<string | null>;
}

export class ProxyUsageTagging extends Context.Reference<ProxyUsageTaggingService>(
  "t3/usage/ProxyUsageTagging",
  {
    defaultValue: () => ({ tagFor: () => Effect.succeed(null) }),
  },
) {}

interface SourceStatus {
  readonly available: boolean;
  readonly checkedAtMs: number;
}

const sameOrigin = (left: string, right: string) => {
  const a = URL.parse(left);
  const b = URL.parse(right);
  return a !== null && b !== null && /^https?:$/.test(a.protocol) && a.origin === b.origin;
};

export const makeTagging = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const secrets = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settingsService = yield* Settings.ServerSettingsService;
  const enabledSources = readEnabledSources.pipe(
    Effect.provideService(Settings.ServerSettingsService, settingsService),
  );
  const statuses = yield* Ref.make(new Map<string, SourceStatus>());

  // A 200 means the hub has the ledger on, and so strips the tag before forwarding upstream.
  const probe = Effect.fn("ProxyUsageTagging.probe")(function* (
    sourceId: string,
    config: UsageLimitSourceConfig,
    tagPrefix: string,
  ) {
    const managementKey = yield* readSourceManagementKey(secrets, config);
    const available =
      managementKey.length > 0 &&
      (yield* api
        .readUsageRequests({ url: config.url, managementKey }, { after: 0, limit: 1, tagPrefix })
        .pipe(
          Effect.timeout("3 seconds"),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    const checkedAtMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(statuses, (current) =>
      new Map(current).set(sourceId, { available, checkedAtMs }),
    );
    return available;
  });

  const tagFor = Effect.fn("ProxyUsageTagging.tagFor")(function* (input: ProxyUsageTagInput) {
    const { baseUrl } = input;
    if (baseUrl === undefined || baseUrl.trim().length === 0) return null;
    const hubs = (yield* enabledSources).filter(([, config]) => sameOrigin(config.url, baseUrl));
    if (hubs.length === 0) return null;
    const environmentId = yield* environment.getEnvironmentId;
    const nowMs = yield* Clock.currentTimeMillis;
    const current = yield* Ref.get(statuses);
    const answers = yield* Effect.forEach(
      hubs,
      ([sourceId, config]) => {
        const status = current.get(sourceId);
        const fresh =
          status !== undefined &&
          nowMs - status.checkedAtMs < (status.available ? AVAILABLE_FOR_MS : UNAVAILABLE_FOR_MS);
        // The tag is fixed for the process's lifetime, so a launch waits briefly for the check.
        return fresh
          ? Effect.succeed(status.available)
          : probe(sourceId, config, proxyUsageTagPrefix(environmentId));
      },
      { concurrency: "unbounded" },
    );
    if (!answers.some(Boolean)) return null;
    return proxyUsageTag({
      environmentId,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      threadId: input.threadId,
    });
  });

  return { tagFor };
});

export const layerTagging = Layer.effect(ProxyUsageTagging, makeTagging).pipe(
  Layer.provide(SecretResolverLayer.layer),
);
