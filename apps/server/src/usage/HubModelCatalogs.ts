import type { ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts";
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";

// Pi launches wait on this read. A hub that answered is trusted for a minute, while a failed
// refresh keeps the last known good catalog and retries on a short window instead of reading as
// an empty catalog for a full minute.
const CATALOG_TTL_MS = Duration.toMillis(Duration.minutes(1));
const RETRY_TTL_MS = Duration.toMillis(Duration.seconds(15));
const READ_TIMEOUT = Duration.seconds(4);

interface CachedCatalog {
  readonly models: ReadonlyArray<string>;
  readonly credentialFingerprint: string;
  readonly expiresAtMs: number;
}

const credentialFingerprint = (config: UsageLimitSourceConfig): string =>
  JSON.stringify(config.managementKey);

const catalogsFor = (
  entries: ReadonlyMap<string, CachedCatalog>,
  urls: ReadonlyArray<string>,
): ReadonlyArray<HubModelCatalog> =>
  urls.flatMap((url) => {
    const entry = entries.get(url);
    return entry === undefined || entry.models.length === 0 ? [] : [{ url, models: entry.models }];
  });

type CatalogReadResult =
  | { readonly _tag: "Loaded"; readonly models: ReadonlyArray<string> }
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

  const uniqueEnabledSources = (
    settings: ServerSettings,
  ): ReadonlyArray<UsageLimitSourceConfig> => {
    const byUrl = new Map<string, UsageLimitSourceConfig>();
    for (const config of Object.values(settings.usageLimitSources)) {
      if (config.enabled && !byUrl.has(config.url)) {
        byUrl.set(config.url, config);
      }
    }
    return [...byUrl.values()];
  };

  const read = Effect.fn("HubModelCatalogs.read")(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const previous = yield* Ref.get(cache);
    if (settings === null) return catalogsFor(previous, [...previous.keys()]);

    const sources = uniqueEnabledSources(settings);
    const startedAt = yield* Clock.currentTimeMillis;
    const entries = yield* Effect.forEach(
      sources,
      (config) =>
        Effect.gen(function* () {
          const fingerprint = credentialFingerprint(config);
          const entry = previous.get(config.url);
          const sameCredential = entry !== undefined && entry.credentialFingerprint === fingerprint;
          if (sameCredential && startedAt < entry.expiresAtMs) {
            return [config.url, entry] as const;
          }
          const result = yield* readCatalog(config);
          const finishedAt = yield* Clock.currentTimeMillis;
          switch (result._tag) {
            case "Cleared":
              return undefined;
            case "Loaded":
              return [
                config.url,
                {
                  models: result.models,
                  credentialFingerprint: fingerprint,
                  expiresAtMs: finishedAt + CATALOG_TTL_MS,
                },
              ] as const;
            case "Failed":
              return [
                config.url,
                {
                  models: sameCredential ? entry.models : [],
                  credentialFingerprint: fingerprint,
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
    const latestSources = uniqueEnabledSources(latestSettings);
    const activeUrls = latestSources.map((config) => config.url);
    const latestFingerprints = new Map(
      latestSources.map((config) => [config.url, credentialFingerprint(config)]),
    );
    const next = new Map<string, CachedCatalog>();
    for (const pair of entries) {
      if (pair !== undefined && latestFingerprints.get(pair[0]) === pair[1].credentialFingerprint) {
        next.set(pair[0], pair[1]);
      }
    }
    yield* Ref.set(cache, next);
    return catalogsFor(next, activeUrls);
  });

  return permit.withPermits(1)(read());
});
