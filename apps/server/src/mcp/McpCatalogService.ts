import {
  McpCatalogError,
  type McpCatalogInstallInput,
  type McpCatalogInstallResult,
  type McpCatalogItem,
  type McpCatalogRef,
  type McpCatalogSearchInput,
  type McpCatalogSearchResult,
  type McpCatalogUnavailable,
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
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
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

// Release assets name platforms the way their build tools do, not as Node reports them. No short
// aliases: `win` is inside `darwin`.
const PLATFORM_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  darwin: ["darwin", "macos", "osx"],
  win32: ["win32", "windows"],
  linux: ["linux"],
};
const ARCH_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  x64: ["x64", "amd64", "x86_64"],
  arm64: ["arm64", "aarch64"],
};

/** The platforms or architectures `name` names, by the aliases in `table`. */
const tagsOf = (name: string, table: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.keys(table).filter((key) =>
    (table[key] ?? []).some((alias) => name.toLowerCase().includes(alias)),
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
  return {
    ref: choice.ref,
    name: repo.repository,
    displayName,
    ...(repo.description === undefined ? {} : { description: repo.description }),
    repositoryUrl: repo.url,
    ...(choice.document === undefined ? {} : { variants: mcpListingVariants(choice.document) }),
  };
};

type Resolved =
  | RegisteredMcpServerSource
  | { readonly kind: "bundle"; readonly bytes: Uint8Array; readonly sha256?: string | undefined };

export class McpCatalogService extends Context.Service<
  McpCatalogService,
  {
    readonly search: (
      input: McpCatalogSearchInput,
    ) => Effect.Effect<McpCatalogSearchResult, McpCatalogError>;
    /** Resolves `ref` with this environment's own access and registers it as a new server. */
    readonly install: (
      input: McpCatalogInstallInput,
    ) => Effect.Effect<McpCatalogInstallResult, McpCatalogError>;
  }
>()("t3/mcp/McpCatalogService") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bundles = yield* McpBundleInstaller.McpBundleInstaller;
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
      // A page that could not read some host, as before signing in to it, is asked again at once,
      // so signing in shows its repositories.
      timeToLive: Exit.match({
        onSuccess: (page) => (page.unavailable.length > 0 ? Duration.zero : Duration.minutes(2)),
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
   * What `ref` resolves to here: a source to register, or a bundle's bytes. Unpacking is left to
   * the install, so the step that makes a bundle directory is the one that saves or deletes it.
   */
  const resolve = Effect.fn("McpCatalogService.resolve")(function* (
    ref: McpCatalogRef,
    variant: McpVariantRef | undefined,
  ) {
    const unpack = (bytes: Uint8Array, sha256?: string): Resolved => ({
      kind: "bundle",
      bytes,
      sha256,
    });
    /**
     * A server.json's chosen variant: stored as it is, or, for a bundle, fetched with `download`
     * and unpacked. A repository's own document downloads through its forge, with its access.
     */
    const fromServerJson = Effect.fn("McpCatalogService.fromServerJson")(function* (
      document: unknown,
      download: (url: URL) => Effect.Effect<Uint8Array, McpCatalogError>,
    ) {
      const parsed = parseMcpRegistration(document, variant);
      if (!parsed.ok) return yield* failure("unsupported", parsed.message);
      const chosen = parsed.registration.variant;
      if (chosen?.kind !== "bundle") {
        const source: Resolved = {
          kind: "server.json",
          document,
          ...(chosen === undefined ? {} : { variant: { kind: chosen.kind, index: chosen.index } }),
        };
        return source;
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
      return unpack(yield* download(url), asString(pkg?.fileSha256));
    });

    if (ref.kind === "registry") {
      const url = new URL(
        `${REGISTRIES[ref.registry]}/${encodeURIComponent(ref.name)}/versions/${encodeURIComponent(ref.version)}`,
      );
      return yield* fromServerJson(serverOf(yield* fetchJson(url, "The registry")), (bundle) =>
        downloadMcpArtifact({
          httpClient: http,
          url: bundle,
          maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
          label: bundle.host,
        }),
      );
    }
    const discovery = discoveryFor(ref.provider);
    if (discovery === undefined)
      return yield* failure("unavailable", "This environment cannot read that forge.");
    const target = { host: ref.host, repository: ref.repository };
    if (ref.artifact.kind === "server-json") {
      return yield* fromServerJson(
        yield* discovery.readRootFile({ ...target, commit: ref.commit, path: "server.json" }),
        (bundle) =>
          discovery.download({
            ...target,
            artifact: { kind: "url", url: bundle.href },
            maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
          }),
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

  /**
   * Null when `input` may be registered. An id already registered from the same listing is the
   * same install, answered again, as when a retry follows a response that was lost.
   */
  const conflictOf = (
    existing: ReadonlyArray<RegisteredMcpServerEntry>,
    input: McpCatalogInstallInput,
  ): McpCatalogInstallResult | McpCatalogError | null => {
    const same = existing.find((entry) => entry.id === input.id);
    if (same !== undefined) {
      if (JSON.stringify(same.metadata?.origin) !== JSON.stringify(input.ref)) {
        return failure("conflict", "A server with this id is already installed here.");
      }
      const parsed = parseSource(same.source);
      const missing = parsed.ok ? missingMcpFields(parsed.registration.fields, same.config) : [];
      return { id: same.id, enabled: same.enabled, missing: missing.map((field) => field.key) };
    }
    return existing.some((entry) => entry.toolName === input.toolName)
      ? failure("conflict", `The tool prefix ${input.toolName} is already used here.`)
      : null;
  };

  // Held from the final check to the write, so two installs cannot both claim an id or prefix.
  const registering = yield* Semaphore.make(1);

  const install = Effect.fn("McpCatalogService.install")(function* (input: McpCatalogInstallInput) {
    if (!ID_PATTERN.test(input.id))
      return yield* failure("invalid-input", "The server id is not valid.");
    if (!isValidMcpToolName(input.toolName))
      return yield* failure("invalid-input", "The tool prefix is not valid.");
    const early = conflictOf(yield* registered, input);
    if (isMcpCatalogError(early)) return yield* early;
    if (early !== null) return early;
    const resolved = yield* resolve(input.ref, input.variant);
    // Set once this install has made a bundle directory, which it then owns until it is saved.
    let bundleDir: string | undefined;

    return yield* Effect.gen(function* () {
      const source: RegisteredMcpServerSource =
        resolved.kind === "bundle"
          ? yield* bundles
              .install({ id: input.id, bytes: resolved.bytes, sha256: resolved.sha256 })
              .pipe(
                Effect.map(({ bundleDir: dir, manifest }) => {
                  bundleDir = dir;
                  return { kind: "mcpb", manifest, bundleDir: dir } as const;
                }),
              )
          : resolved;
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
      const { registration } = parsed;
      // Values are checked against what was actually resolved here, not the listing the form showed.
      const config: Record<string, McpConfigValue> = Object.fromEntries(
        registration.fields.flatMap((field) => {
          const value = input.config[field.key];
          return value !== undefined && mcpConfigValueFits(value, field)
            ? [[field.key, value] as const]
            : [];
        }),
      );
      const missing = missingMcpFields(registration.fields, config).map((field) => field.key);
      const document = source.kind === "server.json" ? asRecord(source.document) : undefined;
      const metadata: RegisteredMcpServerMetadata = { origin: input.ref };
      const entry: RegisteredMcpServerEntry = {
        id: input.id,
        // The registry title, such as "Context7", rather than its id `io.github.upstash/context7`.
        name: asString(document?.title)?.trim() || registration.name,
        toolName: input.toolName,
        enabled: missing.length === 0,
        source,
        config,
        metadata,
      };
      return yield* registering.withPermits(1)(
        Effect.gen(function* () {
          // Another request of this same install may have saved it meanwhile.
          const conflict = conflictOf(yield* registered, input);
          if (conflict !== null)
            return yield* isMcpCatalogError(conflict) ? conflict : Effect.succeed(conflict);
          // A save that failed or was refused kept nothing, so its bundle is deleted below.
          const saved = yield* settings
            .updateSettings({ registeredMcpServers: { [entry.id]: entry } })
            .pipe(
              Effect.mapError(() => failure("install-failed", "The server could not be saved.")),
            );
          if (!saved.registeredMcpServers.some((kept) => kept.id === entry.id)) {
            return yield* failure(
              "conflict",
              `The tool prefix ${input.toolName} is already used here.`,
            );
          }
          return {
            id: entry.id,
            enabled: entry.enabled,
            missing,
          } satisfies McpCatalogInstallResult;
        }),
      );
    }).pipe(
      Effect.onError(() => (bundleDir === undefined ? Effect.void : bundles.discard(bundleDir))),
      // Unpacking, saving and cleanup run to the end together: a cancelled install cannot delete the
      // bundle of a registration that was saved, nor leave one that was not.
      Effect.uninterruptible,
    );
  });

  return McpCatalogService.of({
    search: Effect.fn("McpCatalogService.search")(function* (input) {
      return input.source === "linked"
        ? yield* searchLinked(input.query, input.cursor)
        : yield* searchRegistry(input.source, input.query, input.cursor);
    }),
    install,
  });
});

export const layer = Layer.effect(McpCatalogService, make);
