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
  parseMcpRegistration,
  sanitizeMcpDocument,
  type McpConfigValue,
  type McpVariantRef,
} from "@t3tools/shared/mcpRegistration";
import type {
  SourceControlMcpArtifact,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
    document: sanitizeMcpDocument(server).document,
  };
};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** The release asset for this machine when a release ships one per platform, else the first. */
const pickAsset = (names: ReadonlyArray<string>, platform: string, arch: string) =>
  names.find((name) => name.includes(platform) && name.includes(arch)) ?? names[0];

const repositoryItem = (
  provider: SourceControlProviderKind,
  repo: SourceControlMcpRepository,
  host: { readonly platform: string; readonly arch: string },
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
  const asset = pickAsset(repo.release?.assetNames ?? [], host.platform, host.arch);
  // The publisher's server.json describes the server best; otherwise a built bundle beats source.
  const choice: { readonly ref: McpCatalogRef; readonly document: unknown } | undefined =
    repo.serverJson !== undefined
      ? { ref: { ...base, artifact: { kind: "server-json" } }, document: repo.serverJson }
      : asset !== undefined && repo.release !== undefined
        ? {
            ref: {
              ...base,
              artifact: { kind: "release-asset", tag: repo.release.tag, assetName: asset },
            },
            document: manifest,
          }
        : manifest !== undefined
          ? { ref: { ...base, artifact: { kind: "manifest" } }, document: manifest }
          : undefined;
  if (choice === undefined) return undefined;
  const parsed = choice.document === undefined ? undefined : parseMcpRegistration(choice.document);
  const displayName = parsed?.ok === true ? parsed.registration.name : repo.repository;
  return {
    ref: choice.ref,
    name: repo.repository,
    displayName,
    ...(repo.description === undefined ? {} : { description: repo.description }),
    repositoryUrl: repo.url,
    ...(choice.document === undefined
      ? {}
      : { document: sanitizeMcpDocument(choice.document).document }),
  };
};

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
        entry.instance
          .mcpDiscovery!.listRepositories({ query, cursor: asString(state[entry.driver.kind]) })
          .pipe(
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
      items.push(...page.repositories.flatMap((repo) => repositoryItem(kind, repo, host) ?? []));
      unavailable.push(...page.unavailable.map((entry) => ({ provider: kind, ...entry })));
    }
    return { items, nextCursor: encodeCursor(next), unavailable } satisfies McpCatalogSearchResult;
  });

  /** The registered server `ref` resolves to here, with any bundle unpacked as `id`'s. */
  const resolve = Effect.fn("McpCatalogService.resolve")(function* (
    id: string,
    ref: McpCatalogRef,
    variant: McpVariantRef | undefined,
  ) {
    const unpack = (bytes: Uint8Array, sha256?: string) =>
      bundles.install({ id, bytes, sha256 }).pipe(
        Effect.map(({ bundleDir, manifest }): RegisteredMcpServerSource => ({
          kind: "mcpb",
          manifest,
          bundleDir,
        })),
      );
    /** A server.json's chosen variant: stored as it is, or, for a bundle, fetched and unpacked. */
    const fromServerJson = Effect.fn("McpCatalogService.fromServerJson")(function* (
      document: unknown,
    ) {
      const parsed = parseMcpRegistration(document, variant);
      if (!parsed.ok) return yield* failure("unsupported", parsed.message);
      const chosen = parsed.registration.variant;
      if (chosen?.kind !== "bundle") {
        return {
          kind: "server.json",
          document: sanitizeMcpDocument(document, chosen).document,
        } satisfies RegisteredMcpServerSource;
      }
      const pkg = asRecord(asArray(asRecord(document)?.packages)[chosen.index]);
      const url = URL.parse(asString(pkg?.identifier) ?? "");
      if (url === null) return yield* failure("unsupported", "The bundle has no download address.");
      const bytes = yield* downloadMcpArtifact({
        httpClient: http,
        url,
        maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
        label: url.host,
      });
      return yield* unpack(bytes, asString(pkg?.fileSha256));
    });

    if (ref.kind === "registry") {
      const url = new URL(
        `${REGISTRIES[ref.registry]}/${encodeURIComponent(ref.name)}/versions/${encodeURIComponent(ref.version)}`,
      );
      return yield* fromServerJson(serverOf(yield* fetchJson(url, "The registry")));
    }
    const discovery = discoveryFor(ref.provider);
    if (discovery === undefined)
      return yield* failure("unavailable", "This environment cannot read that forge.");
    const target = { host: ref.host, repository: ref.repository };
    if (ref.artifact.kind === "server-json") {
      return yield* fromServerJson(
        yield* discovery.readRootFile({ ...target, commit: ref.commit, path: "server.json" }),
      );
    }
    const artifact: SourceControlMcpArtifact =
      ref.artifact.kind === "release-asset"
        ? { kind: "release-asset", tag: ref.artifact.tag, assetName: ref.artifact.assetName }
        : { kind: "archive", commit: ref.commit };
    return yield* unpack(
      yield* discovery.download({
        ...target,
        artifact,
        maxBytes: McpBundleInstaller.MAX_MCPB_BYTES,
      }),
    );
  });

  const install = Effect.fn("McpCatalogService.install")(function* (input: McpCatalogInstallInput) {
    if (!ID_PATTERN.test(input.id))
      return yield* failure("invalid-input", "The server id is not valid.");
    if (!isValidMcpToolName(input.toolName))
      return yield* failure("invalid-input", "The tool prefix is not valid.");
    const existing = (yield* settings.getSettings.pipe(
      Effect.mapError(() => failure("unavailable", "Settings could not be read.")),
    )).registeredMcpServers;
    if (existing.some((entry) => entry.id === input.id)) {
      return yield* failure("conflict", "A server with this id is already installed here.");
    }
    if (existing.some((entry) => entry.toolName === input.toolName)) {
      return yield* failure("conflict", `The tool prefix ${input.toolName} is already used here.`);
    }
    const source = yield* resolve(input.id, input.ref, input.variant);
    const bundleDir = source.kind === "mcpb" ? source.bundleDir : undefined;
    return yield* Effect.gen(function* () {
      const parsed = parseMcpRegistration(
        source.kind === "server.json" ? source.document : source.manifest,
      );
      if (!parsed.ok) return yield* failure("unsupported", parsed.message);
      const { registration } = parsed;
      // Values are checked against what was actually resolved here, not the listing the form showed.
      const config: Record<string, McpConfigValue> = Object.fromEntries(
        registration.fields.flatMap((field) => {
          const value = input.config[field.key];
          return value !== undefined && mcpConfigValueFits(value, field)
            ? [[field.key, value]]
            : [];
        }),
      );
      const missing = missingMcpFields(registration.fields, config).map((field) => field.key);
      const document = source.kind === "server.json" ? asRecord(source.document) : undefined;
      const metadata: RegisteredMcpServerMetadata = {
        ...(registration.description === undefined
          ? {}
          : { description: registration.description }),
        origin: input.ref,
      };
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
      yield* settings
        .updateSettings({ registeredMcpServers: { [entry.id]: entry } })
        .pipe(Effect.mapError(() => failure("install-failed", "The server could not be saved.")));
      return { id: entry.id, enabled: entry.enabled, missing } satisfies McpCatalogInstallResult;
    }).pipe(
      Effect.onError(() => (bundleDir === undefined ? Effect.void : bundles.discard(bundleDir))),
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
