import {
  McpCatalogError,
  type McpCatalogInstallInput,
  type McpCatalogInstallResult,
  type McpCatalogItem,
  type McpCatalogSearchInput,
  type McpCatalogSearchResult,
  type McpCatalogUnavailable,
  type McpListingId,
  type McpServerUpdate,
  type McpServerUpdateInput,
  type McpInstallSource,
  type RegisteredMcpServerEntry,
  type RegisteredMcpServerMetadata,
  type RegisteredMcpServerSource,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isValidMcpToolName,
  mcpConfigValueFits,
  missingMcpFields,
  mcpListedBundles,
  type McpConfigField,
  mcpBundleKey,
  noMcpBundleMessage,
  pickMcpBundle,
  parseMcpRegistration,
  parseSource,
  resolveMcpConnection,
} from "@t3tools/shared/mcpRegistration";
import type { SourceControlMcpArtifact } from "@t3tools/source-control-core/server/driver";
import * as Discovery from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
import * as ExternalMcpServers from "./ExternalMcpServers.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";
import * as Listing from "./mcpListing.ts";

const { asRecord, asArray } = Discovery;
const REGISTRIES = {
  official: "https://registry.modelcontextprotocol.io/v0.1/servers",
  github: "https://api.mcp.github.com/v0.1/servers",
} as const;
const PAGE_SIZE = 30;
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const failure = (reason: McpCatalogError["reason"], message: string) =>
  new McpCatalogError({ reason, message });

type Resolved =
  | RegisteredMcpServerSource
  | (McpBundleInstaller.Bundle & {
      readonly kind: "bundle";
      /** Use the listing version in preference to the manifest version. */
      readonly listedIn?: unknown;
    });

type Origin = Extract<McpInstallSource, { kind: "listing" }>;

type Change =
  | McpCatalogInstallInput
  | { id: string; before: RegisteredMcpServerMetadata; source: Origin };

/** A pasted bundle belongs to the user. Only directory installs own their files. */
const ownedBundleDir = (entry: RegisteredMcpServerEntry | undefined) =>
  entry?.metadata?.listing !== undefined && entry.source.kind === "mcpb"
    ? entry.source.bundleDir
    : undefined;

const isStoredSecret = (value: unknown) =>
  value === SECRET_REDACTED || (Array.isArray(value) && value[0] === SECRET_REDACTED);

// New installs omit empty fields. Updates check the plain value but carry the stored marker.
const fitted = (
  fields: readonly McpConfigField[],
  config: RegisteredMcpServerEntry["config"],
  plain?: RegisteredMcpServerEntry["config"],
) =>
  Object.fromEntries(
    fields.flatMap((field) => {
      const value = config[field.key];
      if (value === undefined || (!plain && value === "")) return [];
      const checked = plain && isStoredSecret(value) ? plain[field.key] : value;
      return mcpConfigValueFits(checked, field) ? [[field.key, value] as const] : [];
    }),
  );

/** Install, update and remove each validate and commit in a single settings write. */
export class McpCatalogService extends Context.Service<
  McpCatalogService,
  {
    readonly search: (
      input: McpCatalogSearchInput,
    ) => Effect.Effect<McpCatalogSearchResult, McpCatalogError>;
    readonly install: (
      input: McpCatalogInstallInput,
    ) => Effect.Effect<McpCatalogInstallResult, McpCatalogError>;
    readonly updates: Effect.Effect<ReadonlyArray<McpServerUpdate>, McpCatalogError>;
    readonly update: (
      input: McpServerUpdateInput,
    ) => Effect.Effect<McpCatalogInstallResult, McpCatalogError>;
    readonly remove: (id: string) => Effect.Effect<void, McpCatalogError>;
  }
>()("t3/mcp/McpCatalogService") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bundles = yield* McpBundleInstaller.McpBundleInstaller;
  const servers = yield* ExternalMcpServers.ExternalMcpServers;
  const drivers = yield* SourceControlDrivers.SourceControlDrivers;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const home = (yield* HostProcess.HomeDirectory) || HostProcess.HomeDirectory.defaultValue();
  const movesEndpoint = (
    entry: RegisteredMcpServerEntry,
    source: RegisteredMcpServerSource,
    fields: readonly McpConfigField[],
  ) => {
    const urlOf = (entry: Pick<RegisteredMcpServerEntry, "source" | "config">) => {
      const result = resolveMcpConnection(entry, { home, platform });
      return result.ok && result.connection.kind === "http" ? result.connection.url : undefined;
    };
    const before = urlOf(entry);
    const after = urlOf({ source, config: fitted(fields, entry.config, entry.config) });
    return before !== undefined && after !== undefined && before !== after;
  };
  const noBundleForHere = failure("unsupported", noMcpBundleMessage(platform, arch));
  const bundleForHere = (names: ReadonlyArray<string>) => pickMcpBundle(names, platform, arch);

  const discoveryFor = (provider: string) =>
    drivers.find((entry) => entry.driver.kind === provider)?.instance.mcpDiscovery;

  const fetchJson = Effect.fn("McpCatalogService.fetchJson")(function* (url: URL) {
    const label = "The registry";
    const bytes = yield* downloadMcpArtifact({
      httpClient: http,
      url,
      maxBytes: MAX_REGISTRY_BYTES,
      label,
    });
    const parsed = Discovery.parseJson(new TextDecoder().decode(bytes));
    if (Option.isNone(parsed))
      return yield* failure("unavailable", `${label} sent an unreadable answer.`);
    return parsed.value;
  });

  const registryVersion = (
    { registry, name }: Extract<McpListingId, { kind: "registry" }>,
    version: string,
  ) => {
    const path = `${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
    return fetchJson(new URL(`${REGISTRIES[registry]}/${path}`));
  };

  const searchRegistry = Effect.fn("McpCatalogService.searchRegistry")(function* (
    registry: keyof typeof REGISTRIES,
    query: string,
    cursor: string | undefined,
  ) {
    const url = new URL(REGISTRIES[registry]);
    url.searchParams.set("version", "latest");
    url.searchParams.set("limit", String(PAGE_SIZE));
    if (query.trim() !== "") url.searchParams.set("search", query.trim());
    if (cursor !== undefined && cursor !== "") url.searchParams.set("cursor", cursor);
    const page = asRecord(yield* fetchJson(url));
    return {
      items: asArray(page?.servers).flatMap((entry) => Listing.registryItem(registry, entry) ?? []),
      nextCursor: Listing.asString(asRecord(page?.metadata)?.nextCursor) ?? null,
      unavailable: [],
    } satisfies McpCatalogSearchResult;
  });

  const linkedPages = yield* Cache.makeWith(
    (request: { provider: string; query: string; cursor: string | undefined }) => {
      const { provider, ...page } = request;
      return discoveryFor(provider)!.listRepositories(page);
    },
    {
      capacity: 128,
      // Cache incomplete or empty results briefly so signing in takes effect soon.
      timeToLive: Exit.match({
        onSuccess: (page) =>
          page.unavailable.length > 0 || page.repositories.length === 0
            ? Duration.seconds(20)
            : Duration.minutes(2),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const searchLinked = Effect.fn("McpCatalogService.searchLinked")(function* (
    query: string,
    cursor: string | undefined,
  ) {
    const state = asRecord(Discovery.cursorData(cursor ?? ""));
    const first = cursor === undefined;
    const providers = drivers.flatMap(({ driver, instance }) => {
      const provider = driver.kind as SourceControlProviderKind;
      const cursor = Listing.asString(state?.[provider]);
      return instance.mcpDiscovery && (first || cursor !== undefined)
        ? [{ provider, query, cursor }]
        : [];
    });
    const pages = yield* Effect.forEach(
      providers,
      (request) =>
        Cache.get(linkedPages, request).pipe(
          Effect.result,
          Effect.map((result) => ({ provider: request.provider, result })),
        ),
      { concurrency: "unbounded" },
    );
    const next: Record<string, string> = {};
    const items: McpCatalogItem[] = [];
    const unavailable: McpCatalogUnavailable[] = [];
    for (const { provider, result } of pages) {
      if (result._tag === "Failure") {
        unavailable.push({ provider, host: provider, message: result.failure.message });
        continue;
      }
      const page = result.success;
      if (page.nextCursor !== null) next[provider] = page.nextCursor;
      items.push(
        ...page.repositories.flatMap((repo) => Listing.repositoryItem(provider, repo) ?? []),
      );
      unavailable.push(...page.unavailable.map((entry) => ({ provider, ...entry })));
    }
    return { items, nextCursor: Discovery.nextCursor(next, false), unavailable };
  });

  /** Use the destination credentials and platform even when another host ran the search. */
  const resolve = Effect.fn("McpCatalogService.resolve")(function* (source: McpInstallSource) {
    const unpack = (bytes: Uint8Array, sha256?: string, listedIn?: unknown): Resolved => ({
      kind: "bundle",
      bytes,
      sha256,
      listedIn,
    });
    const fromDocument = Effect.fn("McpCatalogService.fromServerJson")(function* (
      document: unknown,
      download?: (url: URL) => Effect.Effect<Uint8Array, McpCatalogError>,
    ): Effect.fn.Return<Resolved, McpCatalogError> {
      const parsed =
        source.kind === "listing"
          ? parseMcpRegistration(document, source.variant, { listing: true })
          : parseMcpRegistration(document);
      if (!parsed.ok) return yield* failure("unsupported", parsed.message);
      const { variant, sourceKind } = parsed.registration;
      if (source.kind === "document" && sourceKind === "mcpb") {
        if (source.bundleDir === undefined)
          return yield* failure("invalid-input", "Set the directory the manifest's files live in.");
        return { kind: "mcpb", manifest: document, bundleDir: source.bundleDir };
      }
      if (variant?.kind !== "bundle") {
        return {
          kind: "server.json",
          document,
          ...(variant && { variant: { kind: variant.kind, index: variant.index } }),
        };
      }
      if (!download)
        return yield* failure(
          "unsupported",
          "This server is published only as bundles. Install it from the directory.",
        );
      // Bundles compete by their file name, not their URL's path, which can name the repository.
      const offered = mcpListedBundles(document);
      const pickedFile = bundleForHere(offered.map((bundle) => bundle.file));
      const picked = offered.find((bundle) => bundle.file === pickedFile);
      if (picked === undefined) return yield* noBundleForHere;
      const url = URL.parse(picked.identifier);
      if (url === null) return yield* failure("unsupported", "The bundle has no download address.");
      return unpack(yield* download(url), picked.sha256, document);
    });

    if (source.kind === "document") return yield* fromDocument(source.document);
    const { listing, artifact } = source;
    if (listing.kind === "registry") {
      if (artifact.kind !== "registry") {
        return yield* failure("invalid-input", "A registry listing installs a registry version.");
      }
      const entry = yield* registryVersion(listing, artifact.version);
      return yield* fromDocument(Listing.serverOf(entry), (bundle) =>
        // Installing runs the bundle anyway, so its address is not vetted beyond being HTTPS,
        // which every redirect must stay too.
        bundle.protocol === "https:"
          ? downloadMcpArtifact({
              httpClient: http,
              url: bundle,
              maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
              label: bundle.host,
            })
          : Effect.fail(failure("unsupported", "The bundle's address is not HTTPS.")),
      );
    }
    const discovery = discoveryFor(listing.provider);
    if (discovery === undefined)
      return yield* failure("unavailable", "This environment cannot read that forge.");
    const target = { host: listing.host, repository: listing.repository };
    const download = (fetched: SourceControlMcpArtifact) =>
      discovery.download({
        ...target,
        artifact: fetched,
        maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
      });
    switch (artifact.kind) {
      case "registry":
        return yield* failure("invalid-input", "A repository installs from its own files.");
      case "file":
        return yield* fromDocument(
          yield* discovery.readRootFile({
            ...target,
            commit: artifact.commit,
            path: "server.json",
          }),
          (bundle) => download({ kind: "url", url: bundle.href }),
        );
      case "archive":
        return unpack(yield* download(artifact));
      case "release": {
        const assetName = bundleForHere(artifact.assetNames);
        if (assetName === undefined) return yield* noBundleForHere;
        return unpack(yield* download({ kind: "release-asset", tag: artifact.tag, assetName }));
      }
    }
  });

  const registered = settings.getSettings.pipe(
    Effect.map((current) => current.registeredMcpServers),
    Effect.mapError(() => failure("unavailable", "Settings could not be read.")),
  );

  const resultOf = (entry: RegisteredMcpServerEntry): McpCatalogInstallResult => {
    const parsed = parseSource(entry.source);
    const missing = parsed.ok ? missingMcpFields(parsed.registration.fields, entry.config) : [];
    return { id: entry.id, enabled: entry.enabled, missing: missing.map((field) => field.label) };
  };

  type Entries = ReadonlyArray<RegisteredMcpServerEntry>;
  const save = (change: (entries: Entries, plain: Entries) => Entries | McpCatalogError) =>
    settings
      .updateRegisteredMcpServers((entries, plain) => {
        const next = change(entries, plain);
        return "_tag" in next ? Effect.fail(next) : Effect.succeed(next);
      })
      .pipe(
        Effect.catchTags({
          ServerSettingsError: () =>
            Effect.fail(failure("install-failed", "The server could not be saved.")),
        }),
        Effect.map((saved) => saved.registeredMcpServers),
      );

  // Hold the lock through registration so concurrent cleanup cannot remove an unsaved bundle.
  const writing = yield* Semaphore.make(1);

  /** Only trust the last write: a failed settings read can look like an empty server list. */
  const releaseUnnamed = (
    bundleDir: string | undefined,
    saved: ReadonlyArray<RegisteredMcpServerEntry>,
  ) =>
    bundleDir === undefined ||
    saved.some((entry) => entry.source.kind === "mcpb" && entry.source.bundleDir === bundleDir)
      ? Effect.void
      : bundles.release(bundleDir);

  const prepare = Effect.fn("McpCatalogService.prepare")(function* (
    change: Change,
    source: RegisteredMcpServerSource,
    listedIn?: unknown,
  ) {
    // A bundle names the platforms it runs on; the file name it was picked by is only a guess.
    const manifest = source.kind === "mcpb" ? asRecord(source.manifest) : undefined;
    const platforms = asArray(asRecord(manifest?.compatibility)?.platforms).filter(
      (platform) => typeof platform === "string",
    );
    if (platforms.length > 0 && !platforms.includes(platform)) {
      return yield* failure("unsupported", `This bundle does not run on ${platform}.`);
    }
    const parsed = parseSource(source);
    if (!parsed.ok) return yield* failure("unsupported", parsed.message);
    const document = source.kind === "server.json" ? asRecord(source.document) : undefined;
    const name = Listing.asString(document?.title)?.trim() || parsed.registration.name;
    const fields = parsed.registration.fields;
    if (change.source.kind !== "listing") return { name, fields, source };
    const { listing, artifact, variant } = change.source;
    const version = Listing.versionOf(
      listing.kind === "repository" ? listing.provider : undefined,
      artifact,
      source.kind === "server.json" ? source.document : (listedIn ?? source.manifest),
    );
    const key = source.kind === "mcpb" ? mcpBundleKey(artifact) : parsed.registration.variant?.key;
    if ("before" in change) {
      if (key === undefined || key !== change.before.key) {
        return yield* failure(
          "unsupported",
          "That version runs another package or endpoint. Remove the server and install it again to switch.",
        );
      }
      if (!Listing.isLater(artifact, version, change.before)) {
        return yield* failure("invalid-input", "That version is not newer than the installed one.");
      }
    }
    const metadata: RegisteredMcpServerMetadata = {
      listing,
      artifact,
      ...(variant && { variant }),
      ...(version === undefined ? {} : { version }),
      ...(key === undefined ? {} : { key }),
    };
    return { name, fields, source, metadata };
  });

  const notInstalled = failure("not-found", "This server is not installed here.");
  const commit = Effect.fn("McpCatalogService.commit")(
    function* (change: Change, resolved: Resolved) {
      const { id, source } = change;
      let found = resolved;
      const listedIn = resolved.kind === "bundle" ? resolved.listedIn : undefined;
      let unpacked: McpBundleInstaller.InstalledBundle | undefined;
      if (found.kind === "bundle") {
        unpacked = yield* bundles.install(found);
        found = { kind: "mcpb", manifest: unpacked.manifest, bundleDir: unpacked.bundleDir };
      }
      let previousBundle: string | undefined;
      const saved = yield* prepare(change, found, listedIn).pipe(
        Effect.flatMap((prepared) =>
          save((entries, plain) => {
            const { fields, ...next } = prepared;
            const current = plain.find((entry) => entry.id === id);
            if ("before" in change) {
              const stored = entries.find((entry) => entry.id === id);
              if (!stored) return notInstalled;
              if (!Listing.selects(stored.metadata, change.before)) {
                return Listing.selects(stored.metadata, change.source)
                  ? entries
                  : failure("conflict", "The server changed while it updated. Try again.");
              }
              // A changed default can move a templated URL without changing its key. Never carry auth across.
              if (current && movesEndpoint(current, next.source, fields)) {
                return failure(
                  "unsupported",
                  "That version connects to another address. Remove the server and install it again to switch.",
                );
              }
              previousBundle = ownedBundleDir(stored);
              const config = fitted(fields, stored.config, current?.config ?? {});
              return entries.map((entry) =>
                entry.id === id ? { ...entry, ...next, config } : entry,
              );
            }
            if (current) {
              const retry =
                source.kind === "listing"
                  ? Listing.selects(current.metadata, source)
                  : current.metadata?.listing === undefined &&
                    Listing.same(current.source, next.source);
              return retry
                ? entries
                : failure("conflict", "A server with this id is already installed here.");
            }
            const { toolName, config } = change;
            if (entries.some((entry) => entry.toolName === toolName))
              return failure("conflict", `The tool prefix ${toolName} is already used here.`);
            return [
              ...entries,
              { id, toolName, enabled: true, ...next, config: fitted(fields, config) },
            ];
          }),
        ),
        Effect.onError(() =>
          unpacked?.created ? bundles.release(unpacked.bundleDir) : Effect.void,
        ),
      );
      yield* releaseUnnamed(unpacked?.bundleDir, saved);
      const kept = saved.find((entry) => entry.id === id);
      if (!kept) {
        if ("before" in change) return yield* notInstalled;
        return yield* failure("install-failed", "The server could not be saved.");
      }
      if (previousBundle !== undefined) {
        // Restart onto the new bundle before deleting the old one.
        yield* servers.restart(id);
        yield* releaseUnnamed(previousBundle, saved);
      }
      return resultOf(kept);
    },
    Effect.uninterruptible,
    writing.withPermits(1),
  );

  const install = Effect.fn("McpCatalogService.install")(function* (input: McpCatalogInstallInput) {
    if (!ID_PATTERN.test(input.id))
      return yield* failure("invalid-input", "The server id is not valid.");
    if (!isValidMcpToolName(input.toolName))
      return yield* failure("invalid-input", "The tool prefix is not valid.");
    const { source } = input;
    // A retry after a lost response returns the original install.
    const existing = (yield* registered).find((entry) => entry.id === input.id);
    if (existing && source.kind === "listing" && Listing.selects(existing.metadata, source))
      return resultOf(existing);
    return yield* commit(input, yield* resolve(source));
  });

  const currentRows = yield* Cache.makeWith(
    (listing: McpListingId) =>
      Effect.gen(function* () {
        if (listing.kind === "registry") {
          return Listing.registryItem(listing.registry, yield* registryVersion(listing, "latest"));
        }
        const discovery = discoveryFor(listing.provider);
        if (discovery === undefined) return undefined;
        const repo = yield* discovery.readRepository(listing);
        return repo === undefined ? undefined : Listing.repositoryItem(listing.provider, repo);
      }),
    {
      capacity: 256,
      timeToLive: Exit.match({
        onSuccess: () => Duration.minutes(5),
        onFailure: () => Duration.zero,
      }),
    },
  );

  /** Omit unreachable listings rather than failing all update checks. */
  const updates = Effect.gen(function* () {
    const entries = yield* registered;
    const found = yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          const listing = entry.metadata?.listing;
          if (listing === undefined) return [];
          const options = (yield* Cache.get(currentRows, listing))?.options ?? [];
          const found = Listing.updateOf(entry.metadata, options, platform, arch);
          return found === undefined ? [] : [{ id: entry.id, ...found } satisfies McpServerUpdate];
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<McpServerUpdate> => [])),
      { concurrency: 4 },
    );
    return found.flat();
  }).pipe(Effect.withSpan("McpCatalogService.updates"));

  const update = Effect.fn("McpCatalogService.update")(function* (input: McpServerUpdateInput) {
    const current = (yield* registered).find((entry) => entry.id === input.id);
    if (current === undefined) return yield* notInstalled;
    const before = current.metadata;
    if (!before?.listing) {
      return yield* failure("invalid-input", "This server was not installed from the directory.");
    }
    const { id, artifact, variant } = input;
    const source: Origin = {
      kind: "listing",
      listing: before.listing,
      artifact,
      ...(variant && { variant }),
    };
    if (Listing.selects(before, source)) return resultOf(current);
    return yield* commit({ id, before, source }, yield* resolve(source));
  });

  const remove = Effect.fn("McpCatalogService.remove")(function* (id: string) {
    // Already gone, as on a retry: only what a first attempt may have left is released.
    if (!(yield* registered).some((entry) => entry.id === id)) return yield* servers.release(id);
    let removed: RegisteredMcpServerEntry | undefined;
    const saved = yield* save((entries) => {
      removed = entries.find((entry) => entry.id === id);
      return entries.filter((entry) => entry.id !== id);
    });
    // Stopped before its files go, so nothing still runs from a deleted bundle.
    yield* servers.release(id);
    yield* releaseUnnamed(ownedBundleDir(removed), saved);
  }, writing.withPermits(1));

  return McpCatalogService.of({
    search: Effect.fn("McpCatalogService.search")(function* (input) {
      return input.source === "linked"
        ? yield* searchLinked(input.query, input.cursor)
        : yield* searchRegistry(input.source, input.query, input.cursor);
    }),
    install,
    updates,
    update,
    remove,
  });
});

export const layer = Layer.effect(McpCatalogService, make);
