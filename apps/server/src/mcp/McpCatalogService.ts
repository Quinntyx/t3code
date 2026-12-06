import {
  McpCatalogError,
  type McpCatalogInstallInput,
  type McpCatalogInstallResult,
  type McpArtifact,
  type McpCatalogItem,
  type McpCatalogSearchInput,
  type McpCatalogSearchResult,
  type McpCatalogUnavailable,
  type McpInstallOption,
  type McpListingId,
  type McpServerUpdate,
  type McpServerUpdateInput,
  type McpVariantRef,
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
  listMcpVariants,
  isNewerMcpVersion,
  type McpConfigField,
  mcpDocumentOptions,
  parseMcpRegistration,
  parseSource,
  type McpConfigValue,
} from "@t3tools/shared/mcpRegistration";
import type {
  SourceControlMcpArtifact,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { isMcpbManifest } from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
import * as ExternalMcpServers from "./ExternalMcpServers.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";

const REGISTRIES = {
  official: "https://registry.modelcontextprotocol.io/v0.1/servers",
  github: "https://api.mcp.github.com/v0.1/servers",
} as const;
const PAGE_SIZE = 30;
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const failure = (reason: McpCatalogError["reason"], message: string) =>
  new McpCatalogError({ reason, message });

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
const webUrl = (value: unknown) => {
  const parsed = URL.parse(asString(value) ?? "");
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.href
    : undefined;
};
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeCursor = (cursor: string | undefined) =>
  asRecord(Option.getOrUndefined(decodeJson(Buffer.from(cursor ?? "", "base64url").toString()))) ??
  {};
const encodeCursor = (state: Readonly<Record<string, string>>) =>
  Object.keys(state).length === 0 ? null : Buffer.from(JSON.stringify(state)).toString("base64url");

/** Whether two values describe the same listing, artifact or entry. */
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const listingKey = (listing: McpListingId) => JSON.stringify(listing);

/** A registry entry wraps its `server.json` as `server`, beside registry metadata. */
const serverOf = (entry: unknown) => {
  const record = asRecord(entry);
  return asRecord(record?.server) ?? record;
};

const registryItem = (
  registry: keyof typeof REGISTRIES,
  entry: unknown,
): McpCatalogItem | undefined => {
  const server = serverOf(entry);
  const name = asString(server?.name)?.trim();
  const version = asString(server?.version)?.trim();
  if (server === undefined || !name || !version) return undefined;
  const options = mcpDocumentOptions(server, { kind: "registry", version }, version);
  // A listing with neither packages nor remotes has nothing to install.
  if (options.length === 0) return undefined;
  const description = asString(server.description);
  // Every client loads the icon, app.t3.codes included, so it must not be plain HTTP.
  const icon = webUrl(asRecord(asArray(server.icons)[0])?.src);
  const repositoryUrl = webUrl(asRecord(server.repository)?.url);
  const websiteUrl = webUrl(server.websiteUrl);
  return {
    listing: { kind: "registry", registry, name },
    name,
    displayName: asString(server.title)?.trim() || name,
    ...(description === undefined ? {} : { description }),
    ...(icon === undefined || !icon.startsWith("https:") ? {} : { iconUrl: icon }),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    ...(websiteUrl === undefined ? {} : { websiteUrl }),
    options,
  };
};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

// Release assets name platforms the way their build tools do, not as Node reports them. Aliases
// match whole words, so `win` is not found inside `darwin`.
const PLATFORM_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  darwin: ["darwin", "macos", "osx", "mac"],
  win32: ["win32", "windows", "win"],
  linux: ["linux"],
};
const ARCH_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  x64: ["x64", "amd64", "x86_64"],
  arm64: ["arm64", "aarch64"],
};

/** The platforms or architectures `name` names, by the aliases in `table`. */
const tagsOf = (name: string, table: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.keys(table).filter((key) =>
    (table[key] ?? []).some((alias) =>
      new RegExp(`(^|[^a-z0-9])${alias}($|[^a-z0-9])`, "u").test(name.toLowerCase()),
    ),
  );

/**
 * The bundle for this machine. One that names another platform or architecture never is; of the
 * rest, one naming this machine's beats one naming nothing. Undefined when none fits.
 */
const pickBundle = (names: ReadonlyArray<string>, platform: string, arch: string) =>
  names
    .flatMap((name) => {
      const platforms = tagsOf(name, PLATFORM_NAMES);
      const arches = tagsOf(name, ARCH_NAMES);
      if (platforms.length > 0 && !platforms.includes(platform)) return [];
      if (arches.length > 0 && !arches.includes(arch)) return [];
      return [{ name, specificity: platforms.length + arches.length }];
    })
    .toSorted((left, right) => right.specificity - left.specificity)[0]?.name;

const noBundleForHere = (platform: string, arch: string) =>
  failure("unsupported", `This server publishes no bundle for ${platform} ${arch}.`);

/**
 * The version `artifact` installs, as a label: the registry's; a release's tag; a document's own
 * `version`; or else the commit it is at. Bitbucket's Downloads are files with no version.
 */
const versionOf = (
  provider: string | undefined,
  artifact: McpArtifact,
  document: unknown,
): string | undefined => {
  switch (artifact.kind) {
    case "registry":
      return artifact.version;
    case "release":
      return provider === "bitbucket" ? undefined : artifact.tag;
    case "file":
    case "archive":
      return asString(asRecord(document)?.version)?.trim() || artifact.commit.slice(0, 12);
  }
};

/**
 * Where a bundle comes from, which an update keeps: a `server.json` entry, a release, or the
 * repository's files. Bundles from one place are one thing, since each machine picks its own file.
 */
const bundleFamily = (artifact: McpArtifact) =>
  artifact.kind === "release" ? "release" : artifact.kind === "archive" ? "archive" : "listed";

/**
 * What an option runs whatever its version, read from the `server.json` it came from: an update
 * continues an install only when this matches.
 */
const continuationOf = (option: McpInstallOption, serverJson: unknown) =>
  option.kind === "bundle"
    ? `bundle ${bundleFamily(option.artifact)}`
    : listMcpVariants(serverJson, true).find(
        (variant) =>
          variant.kind === option.variant?.kind && variant.index === option.variant.index,
      )?.key;

/** What a registration runs now, keyed as `continuationOf` keys an option. */
const installedContinuation = (entry: RegisteredMcpServerEntry) => {
  const artifact = entry.metadata?.artifact;
  if (entry.source.kind === "mcpb") {
    return artifact === undefined ? undefined : `bundle ${bundleFamily(artifact)}`;
  }
  const parsed = parseSource(entry.source);
  return parsed.ok ? parsed.registration.variant?.key : undefined;
};

/** Whether a registration's recorded selection is exactly `artifact` and `variant`. */
const selects = (
  metadata: RegisteredMcpServerMetadata | undefined,
  artifact: McpArtifact,
  variant: McpVariantRef | undefined,
) => same(metadata?.artifact, artifact) && same(metadata?.variant, variant);

/**
 * Whether `artifact` is later content of the same kind than what `metadata` installed: a higher
 * semver for a registry version or a release tag, another commit for a repository's files.
 * Anything else, a tag that is not semver included, is not an update.
 */
const isLater = (
  artifact: McpArtifact,
  version: string | undefined,
  metadata: RegisteredMcpServerMetadata | undefined,
) => {
  const installed = metadata?.artifact;
  if (installed === undefined || installed.kind !== artifact.kind) return false;
  switch (artifact.kind) {
    case "registry":
    case "release":
      return (
        version !== undefined &&
        metadata?.version !== undefined &&
        isNewerMcpVersion(version, metadata.version)
      );
    case "file":
    case "archive":
      return "commit" in installed && installed.commit !== artifact.commit;
  }
};

/**
 * A repository's row, with every way it can be installed side by side: each entry of its root
 * `server.json`, its latest release's bundles, and its source files with their MCPB manifest.
 */
const repositoryItem = (
  provider: SourceControlProviderKind,
  repo: SourceControlMcpRepository,
): McpCatalogItem | undefined => {
  const manifest = isMcpbManifest(repo.manifest) ? repo.manifest : undefined;
  const fromFile: McpArtifact = { kind: "file", commit: repo.commit };
  const fromArchive: McpArtifact = { kind: "archive", commit: repo.commit };
  const release = repo.release;
  const fromRelease: McpArtifact | undefined =
    release === undefined || release.assetNames.length === 0
      ? undefined
      : {
          kind: "release",
          tag: release.tag,
          assetNames: release.assetNames as readonly [string, ...Array<string>],
        };
  // The files run only when the repository commits what its manifest starts, so they are offered
  // only when no release ships a built bundle.
  const fromSource = fromRelease === undefined ? manifest : undefined;
  const options: ReadonlyArray<McpInstallOption> = [
    ...(repo.serverJson === undefined
      ? []
      : mcpDocumentOptions(
          repo.serverJson,
          fromFile,
          versionOf(provider, fromFile, repo.serverJson),
        )),
    ...(fromRelease === undefined
      ? []
      : [
          {
            artifact: fromRelease,
            kind: "bundle" as const,
            label: fromRelease.tag,
            ...(versionOf(provider, fromRelease, undefined) === undefined
              ? {}
              : { version: versionOf(provider, fromRelease, undefined)! }),
          },
        ]),
    ...(fromSource === undefined
      ? []
      : mcpDocumentOptions(fromSource, fromArchive, versionOf(provider, fromArchive, fromSource))),
  ];
  if (options.length === 0) return undefined;
  const named = parseMcpRegistration(repo.serverJson ?? manifest);
  return {
    listing: { kind: "repository", provider, host: repo.host, repository: repo.repository },
    name: repo.repository,
    displayName: named.ok ? named.registration.name : repo.repository,
    ...(repo.description === undefined ? {} : { description: repo.description }),
    repositoryUrl: repo.url,
    options,
  };
};

/** What a source resolves to here, with the document its version is read from. */
interface Resolved {
  readonly found:
    | RegisteredMcpServerSource
    | { readonly kind: "bundle"; readonly bytes: Uint8Array; readonly sha256?: string | undefined };
  /** The server.json the bundle was listed in; a bundle without one is described by its manifest. */
  readonly listedIn?: unknown;
}

/** The listing, pinned content and `server.json` entry an install came from. */
interface Origin {
  readonly listing: McpListingId;
  readonly artifact: McpArtifact;
  readonly variant?: McpVariantRef | undefined;
}

/** A resolved source, unpacked and checked, as a registration would save it. */
interface Prepared {
  readonly source: RegisteredMcpServerSource;
  readonly fields: ReadonlyArray<McpConfigField>;
  readonly name: string;
  readonly version: string | undefined;
  /** What it runs, which an update looks for in the next version. */
  readonly key: string | undefined;
}

/** The bundle directory an entry installed from the directory owns; a pasted one's is the user's. */
const ownedBundleDir = (entry: RegisteredMcpServerEntry | undefined) =>
  entry?.metadata?.listing !== undefined && entry.source.kind === "mcpb"
    ? entry.source.bundleDir
    : undefined;

/** A value kept in the secret store reads as its marker in stored settings, and keeps its secret. */
const isStoredSecret = (value: unknown) =>
  value === SECRET_REDACTED || (Array.isArray(value) && value[0] === SECRET_REDACTED);

/**
 * The stored values an update keeps: those whose value, as `plain` holds it, the new version's
 * field still accepts. A value kept in the secret store stays as its marker, so the secret is
 * kept by name. The variant is the same package or endpoint, so every value goes where it went.
 */
const carriedConfig = (
  stored: Readonly<Record<string, unknown>>,
  plain: Readonly<Record<string, unknown>>,
  fields: ReadonlyArray<McpConfigField>,
): Record<string, McpConfigValue> =>
  Object.fromEntries(
    fields.flatMap((field) => {
      const value = stored[field.key];
      if (value === undefined) return [];
      const checked = isStoredSecret(value) ? plain[field.key] : value;
      return checked !== undefined && mcpConfigValueFits(checked, field)
        ? [[field.key, value as McpConfigValue] as const]
        : [];
    }),
  );

/**
 * Searches the directory, and owns every registered MCP server's lifecycle: install, update and
 * removal all happen here, each checked and saved in one settings write. Clients only edit a
 * registered server's switch, tool name and values through settings.
 */
export class McpCatalogService extends Context.Service<
  McpCatalogService,
  {
    readonly search: (
      input: McpCatalogSearchInput,
    ) => Effect.Effect<McpCatalogSearchResult, McpCatalogError>;
    /** Resolves a listing with this environment's own access, or reads a pasted document. */
    readonly install: (
      input: McpCatalogInstallInput,
    ) => Effect.Effect<McpCatalogInstallResult, McpCatalogError>;
    /** The later versions of servers installed here, each found from its own listing. */
    readonly updates: Effect.Effect<ReadonlyArray<McpServerUpdate>, McpCatalogError>;
    /**
     * Moves a server to another option of the listing it came from, keeping its id, tool name and
     * switch, and every value the new option takes when it runs the same package or endpoint.
     */
    readonly update: (
      input: McpServerUpdateInput,
    ) => Effect.Effect<McpCatalogInstallResult, McpCatalogError>;
    /** Removes a server with its sign-in and the bundle it installed. Removing it twice is fine. */
    readonly remove: (id: string) => Effect.Effect<void, McpCatalogError>;
  }
>()("t3/mcp/McpCatalogService") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bundles = yield* McpBundleInstaller.McpBundleInstaller;
  const servers = yield* ExternalMcpServers.ExternalMcpServers;
  const drivers = yield* SourceControlDrivers.SourceControlDrivers;
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };

  const discoveryFor = (provider: string) =>
    drivers.find((entry) => entry.driver.kind === provider)?.instance.mcpDiscovery;

  const fetchJson = Effect.fn("McpCatalogService.fetchJson")(function* (url: URL, label: string) {
    const bytes = yield* downloadMcpArtifact({
      httpClient: http,
      url,
      maxBytes: MAX_REGISTRY_BYTES,
      label,
    });
    const parsed = decodeJson(new TextDecoder().decode(bytes));
    if (Option.isNone(parsed))
      return yield* failure("unavailable", `${label} sent an unreadable answer.`);
    return parsed.value;
  });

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
    const page = asRecord(yield* fetchJson(url, "The registry"));
    return {
      items: asArray(page?.servers).flatMap((entry) => registryItem(registry, entry) ?? []),
      nextCursor: asString(asRecord(page?.metadata)?.nextCursor) ?? null,
      unavailable: [],
    } satisfies McpCatalogSearchResult;
  });

  // Each keystroke of a search asks again; a forge's answer is reused for a short while.
  const linkedPages = yield* Cache.makeWith(
    (key: string) => {
      const { provider, query, cursor } = JSON.parse(key) as {
        readonly provider: string;
        readonly query: string;
        readonly cursor: string | null;
      };
      return discoveryFor(provider)!.listRepositories({ query, cursor: cursor ?? undefined });
    },
    {
      capacity: 128,
      // A page that could not read some host, as before signing in to it, is asked again at once.
      // One that found nothing, as before pushing the repository, is kept only briefly, so typing
      // a search does not scan every forge per keystroke.
      timeToLive: Exit.match({
        onSuccess: (page) =>
          page.unavailable.length > 0
            ? Duration.zero
            : page.repositories.length === 0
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
    const state = decodeCursor(cursor);
    const first = cursor === undefined;
    const pages = yield* Effect.forEach(
      drivers.filter(
        (entry) =>
          entry.instance.mcpDiscovery !== undefined &&
          (first || asString(state[entry.driver.kind]) !== undefined),
      ),
      (entry) =>
        Cache.get(
          linkedPages,
          JSON.stringify({
            provider: entry.driver.kind,
            query,
            cursor: asString(state[entry.driver.kind]) ?? null,
          }),
        ).pipe(
          Effect.map((page) => ({ provider: entry.driver.kind, page })),
          Effect.catch((error) =>
            Effect.succeed({
              provider: entry.driver.kind,
              page: {
                repositories: [],
                nextCursor: null,
                unavailable: [{ host: entry.driver.kind, message: error.message }],
              },
            }),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const next: Record<string, string> = {};
    const items: Array<McpCatalogItem> = [];
    const unavailable: Array<McpCatalogUnavailable> = [];
    for (const { provider, page } of pages) {
      if (page.nextCursor !== null) next[provider] = page.nextCursor;
      const kind = provider as SourceControlProviderKind;
      items.push(...page.repositories.flatMap((repo) => repositoryItem(kind, repo) ?? []));
      unavailable.push(...page.unavailable.map((entry) => ({ provider: kind, ...entry })));
    }
    return { items, nextCursor: encodeCursor(next), unavailable } satisfies McpCatalogSearchResult;
  });

  /**
   * What `artifact` of `listing` resolves to here, read with this environment's own access: a
   * source to register, or a bundle's bytes to unpack. In a `server.json`, `variant` is the entry
   * to run; a bundle entry stands for every platform's, and this machine takes its own.
   */
  const resolve = Effect.fn("McpCatalogService.resolve")(function* (
    listing: McpListingId,
    artifact: McpArtifact,
    variant: McpVariantRef | undefined,
  ) {
    const unpack = (bytes: Uint8Array, sha256?: string, listedIn?: unknown): Resolved => ({
      found: { kind: "bundle", bytes, sha256 },
      listedIn,
    });
    /** A server.json's entry: stored as it is, or, for a bundle, fetched with `download`. */
    const fromServerJson = Effect.fn("McpCatalogService.fromServerJson")(function* (
      document: unknown,
      download: (url: URL) => Effect.Effect<Uint8Array, McpCatalogError>,
    ) {
      const parsed = parseMcpRegistration(document, variant, { listing: true });
      if (!parsed.ok) return yield* failure("unsupported", parsed.message);
      const chosen = parsed.registration.variant;
      if (chosen?.kind !== "bundle") {
        const resolved: Resolved = {
          found: {
            kind: "server.json",
            document,
            ...(chosen === undefined
              ? {}
              : { variant: { kind: chosen.kind, index: chosen.index } }),
          },
        };
        return resolved;
      }
      // Bundles compete by their file name, not their URL's path, which can name the repository.
      const packages = asArray(asRecord(document)?.packages);
      const offered = listMcpVariants(document, true).flatMap((candidate) => {
        const pkg = asRecord(packages[candidate.index]);
        const identifier = asString(pkg?.identifier);
        return candidate.kind === "bundle" &&
          candidate.unsupported === undefined &&
          identifier !== undefined
          ? [{ pkg, identifier, file: identifier.slice(identifier.lastIndexOf("/") + 1) }]
          : [];
      });
      const pickedFile = pickBundle(
        offered.map((bundle) => bundle.file),
        host.platform,
        host.arch,
      );
      const picked = offered.find((bundle) => bundle.file === pickedFile);
      if (picked === undefined) return yield* noBundleForHere(host.platform, host.arch);
      const url = URL.parse(picked.identifier);
      if (url === null) return yield* failure("unsupported", "The bundle has no download address.");
      return unpack(yield* download(url), asString(picked.pkg?.fileSha256), document);
    });

    if (listing.kind === "registry") {
      if (artifact.kind !== "registry") {
        return yield* failure("invalid-input", "A registry listing installs a registry version.");
      }
      const url = new URL(
        `${REGISTRIES[listing.registry]}/${encodeURIComponent(listing.name)}/versions/${encodeURIComponent(artifact.version)}`,
      );
      return yield* fromServerJson(serverOf(yield* fetchJson(url, "The registry")), (bundle) =>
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
        return yield* fromServerJson(
          yield* discovery.readRootFile({
            ...target,
            commit: artifact.commit,
            path: "server.json",
          }),
          (bundle) => download({ kind: "url", url: bundle.href }),
        );
      case "archive":
        return unpack(yield* download({ kind: "archive", commit: artifact.commit }));
      case "release": {
        const assetName = pickBundle(artifact.assetNames, host.platform, host.arch);
        if (assetName === undefined) return yield* noBundleForHere(host.platform, host.arch);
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
    return { id: entry.id, enabled: entry.enabled, missing: missing.map((field) => field.key) };
  };

  /** Saves what `change` makes of the registered servers, answering with the list saved. */
  const save = (
    change: (
      current: ReadonlyArray<RegisteredMcpServerEntry>,
      plain: ReadonlyArray<RegisteredMcpServerEntry>,
    ) => Effect.Effect<ReadonlyArray<RegisteredMcpServerEntry>, McpCatalogError>,
  ) =>
    settings.updateRegisteredMcpServers(change).pipe(
      Effect.catchTags({
        ServerSettingsError: () =>
          Effect.fail(failure("install-failed", "The server could not be saved.")),
      }),
      Effect.map((saved) => saved.registeredMcpServers),
    );

  // Held from unpacking a bundle until its registration is saved or it is deleted, so no bundle
  // directory is ever deleted while another request is about to name it.
  const writing = yield* Semaphore.make(1);

  /**
   * Deletes an installed bundle directory no entry of `saved`, the list just written, names. Read
   * settings are not asked: a file that does not parse reads as no servers at all.
   */
  const releaseUnnamed = (
    bundleDir: string | undefined,
    saved: ReadonlyArray<RegisteredMcpServerEntry>,
  ) =>
    bundleDir === undefined ||
    saved.some((entry) => entry.source.kind === "mcpb" && entry.source.bundleDir === bundleDir)
      ? Effect.void
      : bundles.release(bundleDir);

  /**
   * Unpacks `resolved` if it is a bundle and checks it runs here, then saves what `register` makes
   * of it. A bundle directory this unpacked is deleted again unless the list saved names it.
   */
  const withPrepared = <A>(
    origin: Origin | undefined,
    resolved: Resolved,
    register: (
      source: Prepared,
    ) => Effect.Effect<
      { readonly result: A; readonly saved: ReadonlyArray<RegisteredMcpServerEntry> },
      McpCatalogError
    >,
  ) =>
    writing.withPermits(1)(
      Effect.gen(function* () {
        const { found } = resolved;
        const unpacked =
          found.kind === "bundle"
            ? yield* bundles.install({ bytes: found.bytes, sha256: found.sha256 })
            : undefined;
        const outcome = yield* prepare(
          origin,
          resolved,
          unpacked === undefined
            ? (found as RegisteredMcpServerSource)
            : { kind: "mcpb", manifest: unpacked.manifest, bundleDir: unpacked.bundleDir },
        ).pipe(
          Effect.flatMap(register),
          Effect.onError(() =>
            unpacked?.created === true ? bundles.release(unpacked.bundleDir) : Effect.void,
          ),
        );
        yield* releaseUnnamed(unpacked?.bundleDir, outcome.saved);
        return outcome;
      }).pipe(
        // Unpacking, saving and cleanup finish together: a cancelled request cannot delete a
        // bundle that saved settings already name, nor leave one they do not.
        Effect.uninterruptible,
      ),
    );

  /** Checks a source runs here and reads what a registration records of it. */
  const prepare = Effect.fn("McpCatalogService.prepare")(function* (
    origin: Origin | undefined,
    resolved: Resolved,
    source: RegisteredMcpServerSource,
  ) {
    // A bundle names the platforms it runs on; the file name it was picked by is only a guess.
    const platforms = asArray(
      asRecord(asRecord(source.kind === "mcpb" ? source.manifest : undefined)?.compatibility)
        ?.platforms,
    ).filter((platform) => typeof platform === "string");
    if (platforms.length > 0 && !platforms.includes(host.platform)) {
      return yield* failure("unsupported", `This bundle does not run on ${host.platform}.`);
    }
    const parsed = parseSource(source);
    if (!parsed.ok) return yield* failure("unsupported", parsed.message);
    const document = source.kind === "server.json" ? asRecord(source.document) : undefined;
    const variant = parsed.registration.variant;
    return {
      source,
      fields: parsed.registration.fields,
      // The registry title, such as "Context7", rather than its id `io.github.upstash/context7`.
      name: asString(document?.title)?.trim() || parsed.registration.name,
      version:
        origin === undefined
          ? undefined
          : versionOf(
              origin.listing.kind === "repository" ? origin.listing.provider : undefined,
              origin.artifact,
              source.kind === "server.json"
                ? source.document
                : (resolved.listedIn ?? source.manifest),
            ),
      key:
        source.kind === "mcpb"
          ? origin === undefined
            ? undefined
            : `bundle ${bundleFamily(origin.artifact)}`
          : variant?.key,
    } satisfies Prepared;
  });

  const metadataOf = (origin: Origin, prepared: Prepared): RegisteredMcpServerMetadata => ({
    listing: origin.listing,
    artifact: origin.artifact,
    ...(origin.variant === undefined ? {} : { variant: origin.variant }),
    ...(prepared.version === undefined ? {} : { version: prepared.version }),
  });

  /** A pasted document as a source: a server.json at the variant T3 runs, or an MCPB manifest. */
  const pasted = (
    document: unknown,
    bundleDir: string | undefined,
  ): Effect.Effect<Resolved, McpCatalogError> => {
    const parsed = parseMcpRegistration(document);
    if (!parsed.ok) return Effect.fail(failure("unsupported", parsed.message));
    if (parsed.registration.sourceKind === "mcpb") {
      return bundleDir === undefined
        ? Effect.fail(failure("invalid-input", "Set the directory the manifest's files live in."))
        : Effect.succeed({ found: { kind: "mcpb", manifest: document, bundleDir } });
    }
    const variant = parsed.registration.variant;
    // A bundle needs downloading and unpacking, which only a directory listing does.
    if (variant === undefined || variant.kind === "bundle") {
      return Effect.fail(
        failure(
          "unsupported",
          "This server is published only as bundles. Install it from the directory.",
        ),
      );
    }
    return Effect.succeed({
      found: {
        kind: "server.json",
        document,
        variant: { kind: variant.kind, index: variant.index },
      },
    });
  };

  /** The values of `config` that `fields` accept. */
  const fitted = (
    fields: ReadonlyArray<McpConfigField>,
    config: Readonly<Record<string, unknown>> | undefined,
  ): Record<string, McpConfigValue> =>
    Object.fromEntries(
      fields.flatMap((field) => {
        const value = config?.[field.key];
        // An emptied field is left unset, so its default applies.
        return value !== undefined && value !== "" && mcpConfigValueFits(value, field)
          ? [[field.key, value as McpConfigValue] as const]
          : [];
      }),
    );

  const install = Effect.fn("McpCatalogService.install")(function* (input: McpCatalogInstallInput) {
    if (!ID_PATTERN.test(input.id))
      return yield* failure("invalid-input", "The server id is not valid.");
    if (!isValidMcpToolName(input.toolName))
      return yield* failure("invalid-input", "The tool prefix is not valid.");
    const { source } = input;
    const origin: Origin | undefined =
      source.kind === "listing"
        ? { listing: source.listing, artifact: source.artifact, variant: source.variant }
        : undefined;
    // An id already registered with exactly this selection is the same install, answered again,
    // as when a retry follows a response that was lost.
    const sameInstall = (entry: RegisteredMcpServerEntry) =>
      origin !== undefined &&
      same(entry.metadata?.listing, origin.listing) &&
      selects(entry.metadata, origin.artifact, origin.variant);
    const existing = (yield* registered).find((entry) => entry.id === input.id);
    if (existing !== undefined && sameInstall(existing)) return resultOf(existing);
    const resolved =
      source.kind === "listing"
        ? yield* resolve(source.listing, source.artifact, source.variant)
        : yield* pasted(source.document, source.bundleDir);
    const { result } = yield* withPrepared(origin, resolved, (prepared) =>
      Effect.gen(function* () {
        const config = fitted(prepared.fields, input.config);
        const entry: RegisteredMcpServerEntry = {
          id: input.id,
          name: prepared.name,
          toolName: input.toolName,
          enabled: missingMcpFields(prepared.fields, config).length === 0,
          source: prepared.source,
          config,
          ...(origin === undefined ? {} : { metadata: metadataOf(origin, prepared) }),
        };
        const saved = yield* save((current) => {
          const same = current.find((candidate) => candidate.id === input.id);
          if (same !== undefined) {
            return sameInstall(same)
              ? Effect.succeed(current)
              : Effect.fail(
                  failure("conflict", "A server with this id is already installed here."),
                );
          }
          return current.some((candidate) => candidate.toolName === input.toolName)
            ? Effect.fail(
                failure("conflict", `The tool prefix ${input.toolName} is already used here.`),
              )
            : Effect.succeed([...current, entry]);
        });
        const kept = saved.find((candidate) => candidate.id === input.id);
        if (kept === undefined) {
          return yield* failure("install-failed", "The server could not be saved.");
        }
        return { result: resultOf(kept), saved };
      }),
    );
    return result;
  });

  // The listings `currentRows` has been asked for, by key, so its lookup has the listing itself.
  const asked = new Map<string, McpListingId>();
  /** A listing's current row as this environment reads it, kept briefly per listing. */
  const currentRows = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const listing = asked.get(key);
        if (listing === undefined) return { item: undefined, serverJson: undefined };
        if (listing.kind === "registry") {
          const url = new URL(
            `${REGISTRIES[listing.registry]}/${encodeURIComponent(listing.name)}/versions/latest`,
          );
          const entry = yield* fetchJson(url, "The registry");
          return { item: registryItem(listing.registry, entry), serverJson: serverOf(entry) };
        }
        const discovery = discoveryFor(listing.provider);
        if (discovery === undefined) return { item: undefined, serverJson: undefined };
        const repo = yield* discovery.readRepository({
          host: listing.host,
          repository: listing.repository,
        });
        return {
          item: repo === undefined ? undefined : repositoryItem(listing.provider, repo),
          serverJson: repo?.serverJson,
        };
      }),
    {
      capacity: 256,
      timeToLive: Exit.match({
        onSuccess: () => Duration.minutes(5),
        onFailure: () => Duration.zero,
      }),
    },
  );

  /**
   * The later versions of what this environment installed from the directory, each found by
   * reading its own listing again. A listing that cannot be read is left out, not reported.
   */
  const updates = Effect.gen(function* () {
    const entries = yield* registered;
    const found = yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          const listing = entry.metadata?.listing;
          if (listing === undefined) return [];
          const key = listingKey(listing);
          asked.set(key, listing);
          const row = yield* Cache.get(currentRows, key);
          const runnable = (row.item?.options ?? []).filter(
            (option) => option.unsupported === undefined,
          );
          // Later content of the kind installed: a release install follows releases.
          const later = runnable.filter((option) =>
            isLater(option.artifact, option.version, entry.metadata),
          );
          const target = later.find((option) => option.version !== undefined);
          if (target?.version === undefined) return [];
          const runs = installedContinuation(entry);
          const continuing = later.filter(
            (option) => continuationOf(option, row.serverJson) === runs,
          );
          return [
            {
              id: entry.id,
              version: target.version,
              ...(continuing.length === 1 ? { continues: continuing[0]! } : {}),
              options: runnable,
            } satisfies McpServerUpdate,
          ];
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<McpServerUpdate> => [])),
      { concurrency: 4 },
    );
    return found.flat();
  }).pipe(Effect.withSpan("McpCatalogService.updates"));

  const update = Effect.fn("McpCatalogService.update")(function* (input: McpServerUpdateInput) {
    const notInstalled = failure("not-found", "This server is not installed here.");
    const current = (yield* registered).find((entry) => entry.id === input.id);
    if (current === undefined) return yield* notInstalled;
    const listing = current.metadata?.listing;
    if (listing === undefined) {
      return yield* failure("invalid-input", "This server was not installed from the directory.");
    }
    // Already there, as when a retry follows a response that was lost.
    if (selects(current.metadata, input.artifact, input.variant)) return resultOf(current);
    const origin: Origin = { listing, artifact: input.artifact, variant: input.variant };
    const runs = installedContinuation(current);
    const resolved = yield* resolve(listing, input.artifact, input.variant);
    const { result } = yield* withPrepared(origin, resolved, (prepared) =>
      Effect.gen(function* () {
        const continues = prepared.key !== undefined && prepared.key === runs;
        // Moving to the same package or endpoint is only ever forward; another one the user chose.
        if (continues && !isLater(input.artifact, prepared.version, current.metadata)) {
          return yield* failure(
            "invalid-input",
            "That version is not newer than the installed one.",
          );
        }
        let replaced: RegisteredMcpServerEntry | undefined;
        const saved = yield* save((entries, plain) => {
          const stored = entries.find((entry) => entry.id === input.id);
          if (stored === undefined) return Effect.fail(notInstalled);
          const before = current.metadata;
          if (
            before?.artifact === undefined ||
            !selects(stored.metadata, before.artifact, before.variant)
          ) {
            return selects(stored.metadata, input.artifact, input.variant)
              ? Effect.succeed(entries)
              : Effect.fail(failure("conflict", "The server changed while it updated. Try again."));
          }
          replaced = stored;
          // The switch and values come from the stored entry, so one changed meanwhile is kept. A
          // value goes on only to the same package or endpoint; another gets numbers and switches.
          const carried = carriedConfig(
            stored.config,
            plain.find((entry) => entry.id === input.id)?.config ?? {},
            prepared.fields,
          );
          // Values entered for this update always apply, over whatever was carried.
          const config = {
            ...(continues
              ? carried
              : Object.fromEntries(
                  Object.entries(carried).filter(
                    ([, value]) => typeof value === "number" || typeof value === "boolean",
                  ),
                )),
            ...fitted(prepared.fields, input.config),
          };
          const missing = missingMcpFields(prepared.fields, config);
          return Effect.succeed(
            entries.map((entry) =>
              entry.id === input.id
                ? {
                    ...entry,
                    name: prepared.name,
                    source: prepared.source,
                    metadata: metadataOf(origin, prepared),
                    config,
                    // A setting the new version needs keeps it off until it is set.
                    enabled: missing.length === 0 && entry.enabled,
                  }
                : entry,
            ),
          );
        });
        const kept = saved.find((entry) => entry.id === input.id);
        if (kept === undefined) return yield* notInstalled;
        const previousBundle = ownedBundleDir(replaced);
        if (previousBundle !== undefined) {
          // Restarted onto the new bundle before the old one goes, so nothing runs from it.
          yield* servers.restart(input.id);
          yield* releaseUnnamed(previousBundle, saved);
        }
        // A sign-in belongs to the endpoint it was made for; another one starts signed out.
        if (!continues) yield* servers.signOut(input.id).pipe(Effect.ignore);
        return { result: resultOf(kept), saved };
      }),
    );
    return result;
  });

  const remove = Effect.fn("McpCatalogService.remove")(function* (id: string) {
    yield* writing.withPermits(1)(
      Effect.gen(function* () {
        // Already gone, as on a retry: only what a first attempt may have left is released.
        if (!(yield* registered).some((entry) => entry.id === id))
          return yield* servers.release(id);
        let removed: RegisteredMcpServerEntry | undefined;
        const saved = yield* save((entries) => {
          removed = entries.find((entry) => entry.id === id);
          return Effect.succeed(entries.filter((entry) => entry.id !== id));
        });
        // Stopped before its files go, so nothing still runs from a deleted bundle.
        yield* servers.release(id);
        yield* releaseUnnamed(ownedBundleDir(removed), saved);
      }),
    );
  });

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
