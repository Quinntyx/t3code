import type { ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts";
import type { HubCatalogModel, HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi, managementBaseUrl } from "./cliproxyApi.ts";

// Pi launches wait on this read. A hub that answered is trusted for a minute, while a failed
// refresh keeps the last known good catalog and retries on a short window instead of reading as
// an empty catalog for a full minute.
const CATALOG_TTL_MS = Duration.toMillis(Duration.minutes(1));
const RETRY_TTL_MS = Duration.toMillis(Duration.seconds(15));
const READ_TIMEOUT = Duration.seconds(4);

interface CachedCatalog {
  readonly url: string;
  readonly models: ReadonlyArray<HubCatalogModel>;
  readonly expiresAtMs: number;
  readonly loadedAtMs: number;
  readonly stale: boolean;
}

const credentialFingerprint = (config: UsageLimitSourceConfig): string =>
  JSON.stringify(config.managementKey);

const sourceKey = (config: UsageLimitSourceConfig): string =>
  `${config.url}\0${credentialFingerprint(config)}`;

const catalogsFor = (
  entries: ReadonlyMap<string, CachedCatalog>,
  keys: ReadonlyArray<string>,
): ReadonlyArray<HubModelCatalog> => {
  const byUrl = new Map<string, CachedCatalog[]>();
  for (const key of keys) {
    const entry = entries.get(key);
    if (entry) byUrl.set(entry.url, [...(byUrl.get(entry.url) ?? []), entry]);
  }
  return [...byUrl].flatMap(([url, sources]) => {
    // Fall back to the latest good inventory only when every credential failed.
    const healthy = sources.filter((source) => !source.stale);
    const latest = Math.max(...sources.map((source) => source.loadedAtMs));
    const catalogs = healthy.length
      ? healthy
      : sources.filter((source) => source.loadedAtMs === latest);
    const models = new Map<string, HubCatalogModel>();
    for (const catalog of catalogs) {
      for (const model of catalog.models) {
        if (!models.has(model.id) || (model.serviceTiers && !models.get(model.id)?.serviceTiers)) {
          models.set(model.id, model);
        }
      }
    }
    return models.size ? [{ url, models: [...models.values()] }] : [];
  });
};

type CatalogReadResult =
  | { readonly _tag: "Loaded"; readonly models: ReadonlyArray<HubCatalogModel> }
  | { readonly _tag: "Cleared" }
  | { readonly _tag: "Failed" };

/** Reads every enabled usage hub's model catalog through its management key. */
export const makeHubModelCatalogs = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const cache = yield* Ref.make<ReadonlyMap<string, CachedCatalog>>(new Map());
  const permit = yield* Semaphore.make(1);

  const readCatalog = (config: UsageLimitSourceConfig): Effect.Effect<CatalogReadResult> =>
    requireSettingsSecret(secrets, config.managementKey).pipe(
      Effect.flatMap((managementKey): Effect.Effect<CatalogReadResult, unknown> =>
        managementKey.trim().length === 0
          ? Effect.succeed({ _tag: "Cleared" })
          : api
              .readModels({ url: config.url, managementKey })
              .pipe(Effect.map((models): CatalogReadResult => ({ _tag: "Loaded", models }))),
      ),
      Effect.timeout(READ_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logDebug("hub model catalog read failed", { url: config.url, cause }).pipe(
          Effect.as<CatalogReadResult>({ _tag: "Failed" }),
        ),
      ),
    );

  // Deduplicate identical (url, credentials) pairs while keeping distinct keys at the same URL
  // independent so a stale first entry never masks a working second entry.
  const uniqueEnabledSources = (
    settings: ServerSettings,
  ): ReadonlyArray<readonly [string, UsageLimitSourceConfig]> => {
    const byKey = new Map<string, UsageLimitSourceConfig>();
    for (const config of Object.values(settings.usageLimitSources)) {
      if (!config.enabled) continue;
      const url = managementBaseUrl(config.url);
      if (url === undefined) continue;
      const source = { ...config, url };
      const key = sourceKey(source);
      if (!byKey.has(key)) byKey.set(key, source);
    }
    return [...byKey.entries()];
  };

  const read = Effect.fn("HubModelCatalogs.read")(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const previous = yield* Ref.get(cache);
    if (settings === null) return catalogsFor(previous, [...previous.keys()]);

    const sources = uniqueEnabledSources(settings);
    const startedAt = yield* Clock.currentTimeMillis;
    const entries = yield* Effect.forEach(
      sources,
      ([key, config]) =>
        Effect.gen(function* () {
          const entry = previous.get(key);
          if (entry !== undefined && startedAt < entry.expiresAtMs) {
            return [key, entry] as const;
          }
          const result = yield* readCatalog(config);
          const finishedAt = yield* Clock.currentTimeMillis;
          switch (result._tag) {
            case "Cleared":
              return undefined;
            case "Loaded":
              return [
                key,
                {
                  url: config.url,
                  models: result.models,
                  stale: false,
                  loadedAtMs: finishedAt,
                  expiresAtMs: finishedAt + CATALOG_TTL_MS,
                },
              ] as const;
            case "Failed":
              return [
                key,
                {
                  models: entry !== undefined ? entry.models : [],
                  url: config.url,
                  stale: true,
                  loadedAtMs: entry?.loadedAtMs ?? -1,
                  expiresAtMs: finishedAt + RETRY_TTL_MS,
                },
              ] as const;
          }
        }),
      { concurrency: 4 },
    );

    // Re-read enabled hubs after network I/O so a hub disabled or rekeyed mid-refresh is dropped.
    const latestSettings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => settings),
    );
    const latestKeys = uniqueEnabledSources(latestSettings).map(([key]) => key);
    const latestKeySet = new Set(latestKeys);
    const next = new Map<string, CachedCatalog>();
    for (const pair of entries) {
      if (pair !== undefined && latestKeySet.has(pair[0])) {
        next.set(pair[0], pair[1]);
      }
    }
    yield* Ref.set(cache, next);
    return catalogsFor(next, latestKeys);
  });

  const cached = Effect.fn("HubModelCatalogs.cached")(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const entries = yield* Ref.get(cache);
    const keys =
      settings === null ? [...entries.keys()] : uniqueEnabledSources(settings).map(([key]) => key);
    return catalogsFor(entries, keys);
  });

  return {
    read: permit.withPermits(1)(read()),
    cached: cached(),
  };
});
