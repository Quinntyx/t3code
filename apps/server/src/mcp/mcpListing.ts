import type {
  McpArtifact,
  McpCatalogItem,
  McpInstallOption,
  McpListingId,
  McpServerUpdate,
  RegisteredMcpServerMetadata,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  isNewerMcpVersion,
  mcpBundleKey,
  mcpDocumentOptions,
  mcpOptionProblem,
  parseMcpRegistration,
} from "@t3tools/shared/mcpRegistration";
import type { SourceControlMcpRepository } from "@t3tools/source-control-core/server/driver";
import {
  asArray,
  asRecord,
  isMcpbManifest,
} from "@t3tools/source-control-core/server/mcpDiscovery";
import { isReadonlyArrayNonEmpty } from "effect/Array";

export const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
const webUrl = (value: unknown) => {
  const parsed = URL.parse(asString(value) ?? "");
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.href
    : undefined;
};

export const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

/** A registry entry wraps its `server.json` as `server`, beside registry metadata. */
export const serverOf = (entry: unknown) => {
  const record = asRecord(entry);
  return asRecord(record?.server) ?? record;
};

export const registryItem = (
  registry: Extract<McpListingId, { kind: "registry" }>["registry"],
  entry: unknown,
): McpCatalogItem | undefined => {
  const server = serverOf(entry);
  const name = asString(server?.name)?.trim();
  const version = asString(server?.version)?.trim();
  if (server === undefined || !name || !version) return undefined;
  const options = mcpDocumentOptions(server, { kind: "registry", version }, version);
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

/**
 * The version `artifact` installs, as a label: the registry's; a release's tag; a `server.json`'s
 * own `version`; or a repository's files at a commit, after their manifest's `version`, since
 * every commit is new code. Bitbucket's Downloads are files with no version.
 */
export const versionOf = (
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
      return asString(asRecord(document)?.version)?.trim() || undefined;
    case "archive": {
      const version = asString(asRecord(document)?.version)?.trim();
      const commit = artifact.commit.slice(0, 7);
      return version ? `${version} (${commit})` : commit;
    }
  }
};

/** Whether a registration was installed from exactly this listing, content and entry. */
export const selects = (
  metadata: RegisteredMcpServerMetadata | undefined,
  { listing, artifact, variant }: RegisteredMcpServerMetadata,
) =>
  same(metadata?.listing, listing) &&
  same(metadata?.artifact, artifact) &&
  same(metadata?.variant, variant);

// Registry, release and file installs follow semver. Source archives follow the commit.
export const isLater = (
  artifact: McpArtifact,
  version: string | undefined,
  metadata: RegisteredMcpServerMetadata | undefined,
) => {
  const installed = metadata?.artifact;
  if (installed === undefined || installed.kind !== artifact.kind) return false;
  if (artifact.kind === "archive")
    return installed.kind === "archive" && installed.commit !== artifact.commit;
  return (
    version !== undefined &&
    metadata?.version !== undefined &&
    isNewerMcpVersion(version, metadata.version)
  );
};

// A different package or endpoint is advertised but cannot replace the installed one.
export const updateOf = (
  metadata: RegisteredMcpServerMetadata | undefined,
  options: ReadonlyArray<McpInstallOption>,
  platform: string,
  arch: string,
): Pick<McpServerUpdate, "version" | "continues"> | undefined => {
  if (metadata?.key === undefined) return undefined;
  const later = options.filter(
    (option) =>
      mcpOptionProblem(option, platform, arch) === undefined &&
      isLater(option.artifact, option.version, metadata),
  );
  const matches = later.filter((option) => option.key === metadata.key);
  const continues =
    matches.length === 1
      ? matches[0]
      : matches.find((option) => same(option.variant, metadata.variant));
  const version = (continues ?? later[0])?.version;
  return version === undefined ? undefined : { version, ...(continues && { continues }) };
};

export const repositoryItem = (
  provider: SourceControlProviderKind,
  repo: SourceControlMcpRepository,
): McpCatalogItem | undefined => {
  const manifest = isMcpbManifest(repo.manifest) ? repo.manifest : undefined;
  const options: McpInstallOption[] = [];
  const addDocument = (kind: "file" | "archive", document: unknown) => {
    const artifact: McpArtifact = { kind, commit: repo.commit };
    options.push(
      ...mcpDocumentOptions(document, artifact, versionOf(provider, artifact, document)),
    );
  };
  if (repo.serverJson !== undefined) addDocument("file", repo.serverJson);
  const { release } = repo;
  if (release && isReadonlyArrayNonEmpty(release.assetNames)) {
    const artifact: McpArtifact = {
      kind: "release",
      tag: release.tag,
      assetNames: release.assetNames,
    };
    const version = versionOf(provider, artifact, undefined);
    options.push({
      artifact,
      key: mcpBundleKey(artifact),
      kind: "bundle",
      label: release.tag,
      files: release.assetNames,
      ...(version === undefined ? {} : { version }),
    });
  }
  // Last: the files run only when the repository commits what its manifest starts.
  if (manifest !== undefined) addDocument("archive", manifest);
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
