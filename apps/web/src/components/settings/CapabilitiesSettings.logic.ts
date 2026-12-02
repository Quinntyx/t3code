import {
  maxMcpToolPrefixLength,
  mcpServerIdFromName,
  type EnvironmentId,
  type McpCatalogItem,
  type McpCatalogRef,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import {
  isValidMcpToolName,
  parseMcpRegistration,
  remoteMcpDocument,
} from "@t3tools/shared/mcpRegistration";

import { msg } from "gt-react";
import { m } from "~/i18n/messages";

/**
 * The tool prefix a new server gets: its name slugged, without a registry name's reverse-DNS
 * namespace, which would spend most of a tool name's length (`io.github.acme/notes` is `notes`).
 */
export const defaultToolName = (name: string) => {
  const slug = mcpServerIdFromName(name.slice(name.lastIndexOf("/") + 1))
    .replaceAll("-", "_")
    .slice(0, maxMcpToolPrefixLength)
    .replace(/_+$/u, "");
  return isValidMcpToolName(slug) ? slug : "mcp";
};

/** Everything wrong with a candidate entry, so the form can refuse to save it. */
export const validateEntry = (
  candidate: RegisteredMcpServerEntry,
  others: ReadonlyArray<RegisteredMcpServerEntry>,
): string | null => {
  if (!isValidMcpToolName(candidate.toolName)) {
    return m(
      msg("The tool name must start with a lowercase letter and use only a-z, 0-9, _ and -."),
    );
  }
  if (others.some((entry) => entry.toolName === candidate.toolName)) {
    return m(msg("Another registered server already uses that tool name."));
  }
  if (others.some((entry) => entry.id === candidate.id)) {
    return m(msg("That server is already registered."));
  }
  return null;
};

const idAlphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

const randomIdSuffix = () =>
  Array.from({ length: 6 }, () => idAlphabet[Math.floor(Math.random() * idAlphabet.length)]).join(
    "",
  );

/**
 * A new entry's id: the name's last segment plus a random suffix, so a server removed and installed
 * again is a different entry, and a stale form cannot edit the new one. One install shares it.
 */
export const newServerId = (name: string, suffix: () => string = randomIdSuffix) =>
  `${mcpServerIdFromName(name.slice(name.lastIndexOf("/") + 1))
    .slice(0, 40)
    .replace(/-+$/u, "")}-${suffix()}`;

export type CustomServerRead =
  | { readonly kind: "document"; readonly json: unknown }
  | { readonly kind: "url"; readonly document: unknown }
  | { readonly kind: "error"; readonly message: string };

/** What the paste box holds: a server.json, an MCPB manifest, or an endpoint address. */
export const readCustomServer = (text: string): CustomServerRead => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return {
      kind: "error",
      message: m(msg("Paste a server.json, an MCPB manifest.json, or a https:// address.")),
    };
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return { kind: "error", message: m(msg("That is not a valid address.")) };
    }
    return { kind: "url", document: remoteMcpDocument(url.toString(), url.hostname) };
  }
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return {
      kind: "error",
      message: m(msg("That is not valid JSON. Paste the whole server.json or MCPB manifest.json.")),
    };
  }
  const parsed = parseMcpRegistration(json);
  if (!parsed.ok) return { kind: "error", message: parsed.message };
  // A bundle needs downloading and unpacking, which only the directory does.
  if (parsed.registration.variant?.kind === "bundle") {
    return {
      kind: "error",
      message: m(msg("This server is published only as bundles. Install it from the directory.")),
    };
  }
  return { kind: "document", json };
};

const installable = (item: McpCatalogItem) =>
  item.variants === undefined || item.variants.some((variant) => variant.unsupported === undefined);

/**
 * Public results arrive per registry and show one listing per name: the first that T3 can
 * install, in the order the lists come, so a listing it cannot run never hides one it can.
 */
export const mergeCatalogItems = (
  lists: ReadonlyArray<ReadonlyArray<McpCatalogItem>>,
): ReadonlyArray<McpCatalogItem> => {
  const byName = new Map<string, McpCatalogItem>();
  for (const item of lists.flat()) {
    const kept = byName.get(item.name);
    if (kept === undefined || (!installable(kept) && installable(item)))
      byName.set(item.name, item);
  }
  return [...byName.values()];
};

/**
 * Whether a registered entry came from the same listing as `ref`. A registry listing is the same
 * server at another version, and a repository listing is the same file at another commit.
 */
export const sameListing = (origin: McpCatalogRef | undefined, ref: McpCatalogRef): boolean => {
  if (origin === undefined) return false;
  if (origin.kind === "registry" && ref.kind === "registry") {
    return origin.registry === ref.registry && origin.name === ref.name;
  }
  if (origin.kind === "repository" && ref.kind === "repository") {
    return (
      origin.provider === ref.provider &&
      origin.host === ref.host &&
      origin.repository === ref.repository
    );
  }
  return false;
};

export interface InstalledServerRow {
  readonly id: string;
  readonly name: string;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly entry: RegisteredMcpServerEntry;
  }>;
}

/** One row per server id across environments, in the order the environments list them. */
export const groupInstalledServers = (
  perEnvironment: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly entries: ReadonlyArray<RegisteredMcpServerEntry>;
  }>,
): ReadonlyArray<InstalledServerRow> => {
  const rows = new Map<
    string,
    { id: string; name: string; environments: InstalledServerRow["environments"][number][] }
  >();
  for (const { environmentId, entries } of perEnvironment) {
    for (const entry of entries) {
      const existing = rows.get(entry.id);
      const row = existing ?? { id: entry.id, name: entry.name, environments: [] };
      rows.set(entry.id, row);
      if (row.environments.some((member) => member.environmentId === environmentId)) continue;
      row.environments.push({ environmentId, entry });
    }
  }
  return [...rows.values()];
};
