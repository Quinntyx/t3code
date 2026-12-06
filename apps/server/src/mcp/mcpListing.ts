import type {
  McpArtifact,
  McpCatalogItem,
  McpInstallOption,
  McpListingId,
  McpServerUpdate,
  McpVariantRef,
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
import { isMcpbManifest } from "@t3tools/source-control-core/server/mcpDiscovery";

/**
 * What a directory listing offers, read from a registry entry or a repository: the same for every
 * environment that reads it. Whether an option runs on one machine is judged by that machine.
 */

export const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
export const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
const webUrl = (value: unknown) => {
  const parsed = URL.parse(asString(value) ?? "");
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.href
    : undefined;
};

export const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

export const listingKey = (listing: McpListingId) => JSON.stringify(listing);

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

export const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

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
  listing: McpListingId,
  artifact: McpArtifact,
  variant: McpVariantRef | undefined,
) =>
  same(metadata?.listing, listing) &&
  same(metadata?.artifact, artifact) &&
  same(metadata?.variant, variant);

/**
 * Whether `artifact` is later content of the same kind than what `metadata` installed: a higher
 * semver for a registry version, a release tag or a `server.json`, whose packages are what runs;
 * another commit for a repository's files. Anything else, a version that is not semver included,
 * is not an update.
 */
export const isLater = (
  artifact: McpArtifact,
  version: string | undefined,
  metadata: RegisteredMcpServerMetadata | undefined,
) => {
  const installed = metadata?.artifact;
  if (installed === undefined || installed.kind !== artifact.kind) return false;
  switch (artifact.kind) {
    case "registry":
    case "release":
    case "file":
      return (
        version !== undefined &&
        metadata?.version !== undefined &&
        isNewerMcpVersion(version, metadata.version)
      );
    case "archive":
      return installed.kind === "archive" && installed.commit !== artifact.commit;
  }
};

const sameVariant = (option: McpInstallOption, metadata: RegisteredMcpServerMetadata) =>
  same(option.variant, metadata.variant);

/**
 * The update a listing's current `options` hold for what `metadata` installed, on a machine named
 * as Node names it: later content of the kind installed that runs there. It continues the install
 * when exactly one such option runs the same thing; otherwise it only reports the later version.
 * An install that recorded no key is not followed.
 */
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
  const same = later.filter((option) => option.key === metadata.key);
  // Of several running the same thing, the entry installed continues; otherwise none can say.
  const continues =
    same.length === 1 ? same[0] : same.find((option) => sameVariant(option, metadata));
  const target = continues ?? later[0];
  if (target?.version === undefined) return undefined;
  return continues === undefined
    ? { version: target.version }
    : { version: target.version, continues };
};

/**
 * A repository's row, with every way it can be installed side by side: each entry of its root
 * `server.json`, its latest release's bundles, and its source files with their MCPB manifest.
 */
export const repositoryItem = (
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
            key: mcpBundleKey(fromRelease),
            kind: "bundle" as const,
            label: fromRelease.tag,
            files: fromRelease.assetNames,
            ...(versionOf(provider, fromRelease, undefined) === undefined
              ? {}
              : { version: versionOf(provider, fromRelease, undefined)! }),
          },
        ]),
    // Last: the files run only when the repository commits what its manifest starts.
    ...(manifest === undefined
      ? []
      : mcpDocumentOptions(manifest, fromArchive, versionOf(provider, fromArchive, manifest))),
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
