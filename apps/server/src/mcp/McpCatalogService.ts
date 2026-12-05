import {
  McpCatalogError,
  type McpCatalogInstallInput,
  type McpCatalogInstallResult,
  type McpCatalogItem,
  type McpCatalogRef,
  type McpCatalogSearchInput,
  type McpCatalogSearchResult,
  type McpCatalogUnavailable,
  type McpServerUpdateInput,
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
  sameMcpListing,
  type McpConfigField,
  mcpListingVariants,
  parseMcpRegistration,
  parseSource,
  type McpConfigValue,
  type McpVariantRef,
} from "@t3tools/shared/mcpRegistration";
import type {
  SourceControlMcpArtifact,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { isPublicAddress } from "@t3tools/source-control-core/server/credentialedFetch";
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

const isMcpCatalogError = Schema.is(McpCatalogError);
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

/** Whether two refs name the same listing at the same version or commit. */
const sameRef = (left: McpCatalogRef | undefined, right: McpCatalogRef) =>
  JSON.stringify(left) === JSON.stringify(right);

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
  const description = asString(server.description);
  const icon = webUrl(asRecord(asArray(server.icons)[0])?.src);
  const repositoryUrl = webUrl(asRecord(server.repository)?.url);
  const websiteUrl = webUrl(server.websiteUrl);
  return {
    ref: { kind: "registry", registry, name, version },
    name,
    displayName: asString(server.title)?.trim() || name,
    ...(description === undefined ? {} : { description }),
    version,
    ...(icon === undefined ? {} : { iconUrl: icon }),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    ...(websiteUrl === undefined ? {} : { websiteUrl }),
    variants: mcpListingVariants(server),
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
 * The version a listing installs, compared to offer updates: the registry's, a release's tag, or
 * the version the repository's own document declares.
 */
const versionOf = (ref: McpCatalogRef, document: unknown) =>
  ref.kind === "registry"
    ? ref.version
    : ref.artifact.kind === "release-asset"
      ? // Bitbucket's Downloads are files, not releases, so they carry no version to update by.
        ref.provider === "bitbucket"
        ? undefined
        : ref.artifact.tag
      : asString(asRecord(document)?.version)?.trim() || undefined;

const variantGone = (key: string | undefined) =>
  failure(
    "unsupported",
    key === undefined
      ? "This listing does not say which package or remote to run."
      : "This version no longer offers the package or remote the server runs.",
  );

/**
 * The variant a listing names by `key`, found by what it runs rather than where the listing puts
 * it, so every environment and every version picks the same package or endpoint.
 */
const keyedVariant = (key: string | undefined, document: unknown) => {
  const found = listMcpVariants(document).find(
    (variant) => variant.unsupported === undefined && variant.key === key,
  );
  return found === undefined
    ? variantGone(key)
    : ({ kind: found.kind, index: found.index } satisfies McpVariantRef);
};

const repositoryItem = (
  provider: SourceControlProviderKind,
  repo: SourceControlMcpRepository,
): McpCatalogItem | undefined => {
  const base = {
    kind: "repository" as const,
    provider,
    host: repo.host,
    repository: repo.repository,
    commit: repo.commit,
  };
  const manifest =
    asRecord(asRecord(repo.manifest)?.server)?.mcp_config === undefined ? undefined : repo.manifest;
  const [firstAsset, ...otherAssets] = repo.release?.assetNames ?? [];
  // The publisher's server.json describes the server best when T3 can run some part of it;
  // otherwise a built bundle beats source, and an unrunnable server.json is shown with its reason.
  const runnable =
    repo.serverJson !== undefined &&
    mcpListingVariants(repo.serverJson).some((variant) => variant.unsupported === undefined);
  const choice: { readonly ref: McpCatalogRef; readonly document: unknown } | undefined = runnable
    ? { ref: { ...base, artifact: { kind: "server-json" } }, document: repo.serverJson }
    : firstAsset !== undefined && repo.release !== undefined
      ? {
          ref: {
            ...base,
            artifact: {
              kind: "release-asset",
              tag: repo.release.tag,
              assetNames: [firstAsset, ...otherAssets],
            },
          },
          // The release's own manifest is inside its bundle; the branch's may differ, so its
          // settings show after install rather than from a file that is not what installs.
          document: undefined,
        }
      : manifest !== undefined
        ? { ref: { ...base, artifact: { kind: "manifest" } }, document: manifest }
        : repo.serverJson !== undefined
          ? { ref: { ...base, artifact: { kind: "server-json" } }, document: repo.serverJson }
          : undefined;
  if (choice === undefined) return undefined;
  const named = parseMcpRegistration(choice.document ?? manifest);
  const displayName = named.ok ? named.registration.name : repo.repository;
  const version = versionOf(choice.ref, choice.document);
  return {
    ref: choice.ref,
    name: repo.repository,
    displayName,
    ...(repo.description === undefined ? {} : { description: repo.description }),
    ...(version === undefined ? {} : { version }),
    repositoryUrl: repo.url,
    ...(choice.document === undefined ? {} : { variants: mcpListingVariants(choice.document) }),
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

/** A resolved source, unpacked and checked, as a registration would save it. */
interface Prepared {
  readonly source: RegisteredMcpServerSource;
  readonly fields: ReadonlyArray<McpConfigField>;
  readonly name: string;
  readonly version: string | undefined;
  /** The variant's key, which an update looks for in the next version. */
  readonly variant: string | undefined;
}

/** The bundle directory an entry installed from the directory owns; a pasted one's is the user's. */
const ownedBundleDir = (entry: RegisteredMcpServerEntry | undefined) =>
  entry?.metadata?.origin !== undefined && entry.source.kind === "mcpb"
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
    /**
     * Resolves `ref`, another version of the listing a server was installed from, and moves the
     * server to it, keeping its tool name, its switch and every setting the new version still takes.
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

  /** What `ref` resolves to here: a source to register, or a bundle's bytes to unpack. */
  const resolve = Effect.fn("McpCatalogService.resolve")(function* (
    ref: McpCatalogRef,
    variantOf: (document: unknown) => McpVariantRef | McpCatalogError | undefined,
  ) {
    const unpack = (bytes: Uint8Array, sha256?: string, listedIn?: unknown): Resolved => ({
      found: { kind: "bundle", bytes, sha256 },
      listedIn,
    });
    /**
     * A server.json's chosen variant: stored as it is, or, for a bundle, fetched with `download`
     * and unpacked. A repository's own document downloads through its forge, with its access.
     */
    const fromServerJson = Effect.fn("McpCatalogService.fromServerJson")(function* (
      document: unknown,
      download: (url: URL) => Effect.Effect<Uint8Array, McpCatalogError>,
    ) {
      const wanted = variantOf(document);
      if (isMcpCatalogError(wanted)) return yield* wanted;
      const parsed = parseMcpRegistration(document, wanted);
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
      // A listing may publish one bundle per platform; this environment takes its own.
      // Only bundles the directory offered compete, matched by their file name, not their URL's
      // path, which can name the repository rather than the platform.
      const packages = asArray(asRecord(document)?.packages);
      const bundles = listMcpVariants(document).flatMap((candidate) => {
        const pkg = asRecord(packages[candidate.index]);
        const identifier = asString(pkg?.identifier);
        return candidate.kind === "bundle" &&
          candidate.unsupported === undefined &&
          identifier !== undefined
          ? [{ pkg, identifier, file: identifier.slice(identifier.lastIndexOf("/") + 1) }]
          : [];
      });
      const pickedFile = pickBundle(
        bundles.map((bundle) => bundle.file),
        host.platform,
        host.arch,
      );
      const picked = bundles.find((bundle) => bundle.file === pickedFile)?.identifier;
      if (picked === undefined) return yield* noBundleForHere(host.platform, host.arch);
      const pkg = bundles.find((bundle) => bundle.identifier === picked)?.pkg;
      const url = URL.parse(picked);
      if (url === null) return yield* failure("unsupported", "The bundle has no download address.");
      return unpack(yield* download(url), asString(pkg?.fileSha256), document);
    });

    /** A listing names any address, so it gets no request to this machine or its network. */
    const publicOnly = Effect.fn("McpCatalogService.publicOnly")(function* (
      url: URL,
      download: (url: URL) => Effect.Effect<Uint8Array, McpCatalogError>,
    ) {
      if (!isPublicAddress(url)) {
        return yield* failure("unsupported", "The bundle's address is not a public HTTPS address.");
      }
      return yield* download(url);
    });

    if (ref.kind === "registry") {
      const url = new URL(
        `${REGISTRIES[ref.registry]}/${encodeURIComponent(ref.name)}/versions/${encodeURIComponent(ref.version)}`,
      );
      return yield* fromServerJson(serverOf(yield* fetchJson(url, "The registry")), (bundle) =>
        publicOnly(bundle, (address) =>
          downloadMcpArtifact({
            httpClient: http,
            url: address,
            maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
            label: address.host,
          }),
        ),
      );
    }
    const discovery = discoveryFor(ref.provider);
    if (discovery === undefined)
      return yield* failure("unavailable", "This environment cannot read that forge.");
    const target = { host: ref.host, repository: ref.repository };
    if (ref.artifact.kind === "server-json") {
      return yield* fromServerJson(
        yield* discovery.readRootFile({ ...target, commit: ref.commit, path: "server.json" }),
        (bundle) => {
          const download = (address: URL) =>
            discovery.download({
              ...target,
              artifact: { kind: "url", url: address.href },
              maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
            });
          // The repository's own forge may be served on the user's network; anywhere else may not.
          return bundle.hostname === ref.host || bundle.host === ref.host
            ? download(bundle)
            : publicOnly(bundle, download);
        },
      );
    }
    let artifact: SourceControlMcpArtifact = { kind: "archive", commit: ref.commit };
    if (ref.artifact.kind === "release-asset") {
      const assetName = pickBundle(ref.artifact.assetNames, host.platform, host.arch);
      if (assetName === undefined) return yield* noBundleForHere(host.platform, host.arch);
      artifact = { kind: "release-asset", tag: ref.artifact.tag, assetName };
    }
    return unpack(
      yield* discovery.download({
        ...target,
        artifact,
        maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
      }),
    );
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
    ref: McpCatalogRef | undefined,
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
          ref,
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
    ref: McpCatalogRef | undefined,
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
        ref === undefined
          ? undefined
          : versionOf(
              ref,
              source.kind === "server.json"
                ? source.document
                : (resolved.listedIn ?? source.manifest),
            ),
      variant: source.kind === "mcpb" ? "bundle" : variant?.key,
    } satisfies Prepared;
  });

  const metadataOf = (ref: McpCatalogRef, prepared: Prepared): RegisteredMcpServerMetadata => ({
    origin: ref,
    ...(prepared.version === undefined ? {} : { version: prepared.version }),
    ...(prepared.variant === undefined ? {} : { variant: prepared.variant }),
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

  const install = Effect.fn("McpCatalogService.install")(function* (input: McpCatalogInstallInput) {
    if (!ID_PATTERN.test(input.id))
      return yield* failure("invalid-input", "The server id is not valid.");
    if (!isValidMcpToolName(input.toolName))
      return yield* failure("invalid-input", "The tool prefix is not valid.");
    const ref = input.source.kind === "listing" ? input.source.ref : undefined;
    // An id already registered from the same listing is the same install, answered again, as when
    // a retry follows a response that was lost.
    const sameInstall = (entry: RegisteredMcpServerEntry) =>
      ref !== undefined && sameRef(entry.metadata?.origin, ref);
    const existing = (yield* registered).find((entry) => entry.id === input.id);
    if (existing !== undefined && sameInstall(existing)) return resultOf(existing);
    const { source } = input;
    const wanted = source.kind === "listing" ? source.variant : undefined;
    const resolved =
      source.kind === "listing"
        ? yield* resolve(source.ref, (document) =>
            wanted === undefined ? undefined : keyedVariant(wanted, document),
          )
        : yield* pasted(source.document, source.bundleDir);
    const { result } = yield* withPrepared(ref, resolved, (prepared) =>
      Effect.gen(function* () {
        if (wanted !== undefined && prepared.variant !== wanted) return yield* variantGone(wanted);
        const config: Record<string, McpConfigValue> = Object.fromEntries(
          prepared.fields.flatMap((field) => {
            const value = input.config[field.key];
            return value !== undefined && mcpConfigValueFits(value, field)
              ? [[field.key, value] as const]
              : [];
          }),
        );
        const entry: RegisteredMcpServerEntry = {
          id: input.id,
          name: prepared.name,
          toolName: input.toolName,
          enabled: missingMcpFields(prepared.fields, config).length === 0,
          source: prepared.source,
          config,
          ...(ref === undefined ? {} : { metadata: metadataOf(ref, prepared) }),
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

  const update = Effect.fn("McpCatalogService.update")(function* (input: McpServerUpdateInput) {
    const notInstalled = failure("not-found", "This server is not installed here.");
    const current = (yield* registered).find((entry) => entry.id === input.id);
    if (current === undefined) return yield* notInstalled;
    const origin = current.metadata?.origin;
    if (origin === undefined || !sameMcpListing(origin, input.ref)) {
      return yield* failure("invalid-input", "That listing is not an update of this server.");
    }
    // Already there, as when a retry follows a response that was lost.
    if (sameRef(origin, input.ref)) return resultOf(current);

    const runs = current.metadata?.variant;
    const resolved = yield* resolve(input.ref, (document) => keyedVariant(runs, document));
    const { result } = yield* withPrepared(input.ref, resolved, (prepared) =>
      Effect.gen(function* () {
        // A release or source archive resolves to a bundle whatever the install ran.
        if (prepared.variant !== runs) return yield* variantGone(runs);
        const installed = current.metadata?.version;
        if (
          installed !== undefined &&
          prepared.version !== undefined &&
          !isNewerMcpVersion(prepared.version, installed)
        ) {
          return yield* failure(
            "invalid-input",
            "That listing is not newer than the installed version.",
          );
        }
        let replaced: RegisteredMcpServerEntry | undefined;
        const saved = yield* save((entries, plain) => {
          const stored = entries.find((entry) => entry.id === input.id);
          if (stored === undefined) return Effect.fail(notInstalled);
          if (sameRef(stored.metadata?.origin, input.ref)) return Effect.succeed(entries);
          if (!sameRef(stored.metadata?.origin, origin)) {
            return Effect.fail(
              failure("conflict", "The server changed while it updated. Try again."),
            );
          }
          replaced = stored;
          // The switch and values come from the stored entry, so one changed meanwhile is kept.
          const config = carriedConfig(
            stored.config,
            plain.find((entry) => entry.id === input.id)?.config ?? {},
            prepared.fields,
          );
          const missing = missingMcpFields(prepared.fields, config);
          return Effect.succeed(
            entries.map((entry) =>
              entry.id === input.id
                ? {
                    ...entry,
                    name: prepared.name,
                    source: prepared.source,
                    metadata: metadataOf(input.ref, prepared),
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
    update,
    remove,
  });
});

export const layer = Layer.effect(McpCatalogService, make);
