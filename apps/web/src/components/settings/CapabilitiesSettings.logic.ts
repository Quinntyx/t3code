import {
  maxMcpToolPrefixLength,
  mcpServerIdFromName,
  type EnvironmentId,
  type ExecutionEnvironmentPlatform,
  type McpCatalogItem,
  type McpInstallOption,
  type McpListingId,
  type McpConfigFieldView,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import {
  isValidMcpToolName,
  mcpOptionProblem,
  parseMcpRegistration,
  remoteMcpDocument,
} from "@t3tools/shared/mcpRegistration";

import { msg } from "gt-react";
import { m } from "~/i18n/messages";

/** The required settings `config` leaves empty with no default; an unset switch is off, not empty. */
export const missingSettings = (
  fields: ReadonlyArray<McpConfigFieldView>,
  config: Readonly<Record<string, unknown>>,
) =>
  fields.filter((field) => {
    const value = config[field.key];
    return (
      field.required &&
      !field.hasDefault &&
      field.type !== "boolean" &&
      (value === undefined || value === "" || (Array.isArray(value) && value.length === 0))
    );
  });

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
  candidate: Pick<RegisteredMcpServerEntry, "id" | "toolName">,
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

/** Whether T3 can install some option of `item`. */
export const installable = (item: McpCatalogItem) =>
  item.options.some((option) => option.unsupported === undefined);

/**
 * An option exactly: the content it pins and the entry it runs. Two options can run the same
 * package or endpoint, as an image's flavours or a keyed and an open remote do, and still differ.
 */
export const optionId = (option: McpInstallOption) =>
  JSON.stringify([option.artifact, option.variant ?? null]);

/** An environment's machine as Node names it, as the server judges bundles; unknown when unreported. */
export const machineOf = (platform: ExecutionEnvironmentPlatform | undefined) =>
  platform === undefined || platform.os === "unknown"
    ? undefined
    : { platform: platform.os === "windows" ? "win32" : platform.os, arch: platform.arch };

/** Why `option` does not run on `machine`; a machine that is not known is judged at install. */
export const optionProblemOn = (
  option: McpInstallOption,
  machine: ReturnType<typeof machineOf>,
): string | undefined =>
  machine === undefined
    ? option.unsupported
    : mcpOptionProblem(option, machine.platform, machine.arch);

/** Equal only when two listings offer the same things: content, version, settings and all. */
const offerOf = (item: McpCatalogItem) => JSON.stringify(item.options);

/**
 * Public results arrive per registry. Both registries often list one server identically, and
 * that shows once; listings of one name that offer different things both show, so neither hides
 * a way to run the other has.
 */
export const mergeCatalogItems = (
  lists: ReadonlyArray<ReadonlyArray<McpCatalogItem>>,
): ReadonlyArray<{
  readonly item: McpCatalogItem;
  /** Every listing the row stands for, so an install from any of them counts as this row's. */
  readonly listings: ReadonlyArray<McpListingId>;
}> => {
  const rows = new Map<string, { item: McpCatalogItem; listings: McpListingId[] }>();
  for (const item of lists.flat()) {
    const key = JSON.stringify([item.name, offerOf(item)]);
    const row = rows.get(key);
    if (row === undefined) rows.set(key, { item, listings: [item.listing] });
    else row.listings.push(item.listing);
  }
  return [...rows.values()];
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
