import type { UsageLimitSourceConfig } from "@t3tools/contracts";
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { readSourceManagementKey } from "./UsageLimitSources.ts";

// Pi launches wait on this read. A hub that answered is trusted for a minute, while a failed
// refresh keeps the last known good catalog and retries on a short window instead of reading as
// an empty catalog for a full minute.
const CATALOG_TTL_MS = Duration.toMillis(Duration.minutes(1));
const RETRY_TTL_MS = Duration.toMillis(Duration.seconds(15));
const READ_TIMEOUT = Duration.seconds(4);

interface CachedCatalog {
  readonly models: ReadonlyArray<string>;
  readonly expiresAtMs: number;
}

const catalogsFor = (
  entries: ReadonlyMap<string, CachedCatalog>,
  urls: ReadonlyArray<string>,
): ReadonlyArray<HubModelCatalog> =>
  urls.flatMap((url) => {
    const entry = entries.get(url);
    return entry === undefined || entry.models.length === 0 ? [] : [{ url, models: entry.models }];
  });

/** Reads every enabled usage hub's model catalog through its management key. */
export const makeHubModelCatalogs = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const cache = yield* Ref.make<ReadonlyMap<string, CachedCatalog>>(new Map());
  const permit = yield* Semaphore.make(1);

  const readCatalog = (config: UsageLimitSourceConfig) =>
    readSourceManagementKey(secrets, config).pipe(
      Effect.flatMap((managementKey) =>
        managementKey.length === 0
          ? Effect.succeed([])
          : api.readModels({ url: config.url, managementKey }),
      ),
      Effect.timeout(READ_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logDebug("hub model catalog read failed", { url: config.url, cause }).pipe(
          Effect.as<ReadonlyArray<string> | null>(null),
        ),
      ),
    );

  const read = Effect.fn("HubModelCatalogs.read")(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const previous = yield* Ref.get(cache);
    if (settings === null) return catalogsFor(previous, [...previous.keys()]);

    const sources = Object.values(settings.usageLimitSources).filter((config) => config.enabled);
    const now = yield* Clock.currentTimeMillis;
    const entries = yield* Effect.forEach(
      sources,
      (config) =>
        Effect.gen(function* () {
          const entry = previous.get(config.url);
          if (entry !== undefined && now < entry.expiresAtMs) {
            return [config.url, entry] as const;
          }
          const models = yield* readCatalog(config);
          const next: CachedCatalog =
            models !== null && models.length > 0
              ? { models, expiresAtMs: now + CATALOG_TTL_MS }
              : { models: entry?.models ?? [], expiresAtMs: now + RETRY_TTL_MS };
          return [config.url, next] as const;
        }),
      { concurrency: 4 },
    );
    const next = new Map(entries);
    yield* Ref.set(cache, next);
    return catalogsFor(
      next,
      sources.map((config) => config.url),
    );
  });

  return permit.withPermits(1)(read());
});
