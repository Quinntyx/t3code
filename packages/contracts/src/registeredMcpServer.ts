import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

/** A config value a registered MCP server accepts from the user. */
export const RegisteredMcpServerConfigValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Array(Schema.String),
]);
export type RegisteredMcpServerConfigValue = typeof RegisteredMcpServerConfigValue.Type;

/** Which server a listing is, whatever its version or commit. */
export const McpListingId = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("registry"),
    registry: Schema.Literals(["official", "github"]),
    name: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("repository"),
    provider: SourceControlProviderKind,
    host: TrimmedNonEmptyString,
    repository: TrimmedNonEmptyString,
  }),
]);
export type McpListingId = typeof McpListingId.Type;

/**
 * The content a listing installs from, pinned so every environment that reads it gets the same
 * document: a registry version, a repository's root `server.json` or its files at a commit, or a
 * release, whose bundle each environment picks for its own platform.
 */
export const McpArtifact = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("registry"), version: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("file"), commit: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("archive"), commit: TrimmedNonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("release"),
    tag: TrimmedNonEmptyString,
    assetNames: Schema.NonEmptyArray(TrimmedNonEmptyString),
  }),
]);
export type McpArtifact = typeof McpArtifact.Type;

/** One way to run a `server.json` server: an entry in its `packages` or its `remotes`. */
export const McpVariantRef = Schema.Struct({
  kind: Schema.Literals(["package", "bundle", "remote"]),
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type McpVariantRef = typeof McpVariantRef.Type;

/** Where a directory install came from; absent on pasted servers, which are not updated. */
export const RegisteredMcpServerMetadata = Schema.Struct({
  listing: Schema.optionalKey(McpListingId),
  artifact: Schema.optionalKey(McpArtifact),
  /** The `server.json` entry installed, which with `artifact` is exactly what was chosen. */
  variant: Schema.optionalKey(McpVariantRef),
  /** The version installed, as its listing names it. */
  version: Schema.optionalKey(TrimmedNonEmptyString),
  /** What it runs whatever its version, as `McpInstallOption.key`; an update keeps this. */
  key: Schema.optionalKey(Schema.String),
});
export type RegisteredMcpServerMetadata = typeof RegisteredMcpServerMetadata.Type;

/**
 * The document verbatim, so the launch command can be re-derived without the registry. The server
 * keeps it in the secret store, since a document can carry a key anywhere; clients never get it.
 */
export const RegisteredMcpServerSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server.json"),
    document: Schema.Unknown,
    /** The package or remote it runs; the first T3 can run when absent. */
    variant: Schema.optionalKey(McpVariantRef),
  }),
  Schema.Struct({
    kind: Schema.Literal("mcpb"),
    manifest: Schema.Unknown,
    bundleDir: Schema.String,
  }),
]);
export type RegisteredMcpServerSource = typeof RegisteredMcpServerSource.Type;

/** A setting a server asks for, as clients see it: never a value that could be a credential. */
export const McpConfigFieldView = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  type: Schema.Literals(["string", "number", "boolean", "path", "choice"]),
  required: Schema.Boolean,
  /** Entered masked. Every text value is stored as a secret whatever this says. */
  secret: Schema.Boolean,
  /** Only for a number, switch or choice; a text default stays on the server. */
  default: Schema.optionalKey(RegisteredMcpServerConfigValue),
  hasDefault: Schema.Boolean,
  /** Whether a saved value is sent back; when not, it can only be replaced or cleared. */
  readable: Schema.Boolean,
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  multiple: Schema.optionalKey(Schema.Boolean),
  min: Schema.optionalKey(Schema.Number),
  max: Schema.optionalKey(Schema.Number),
});
export type McpConfigFieldView = typeof McpConfigFieldView.Type;

/** One way to install a listing: its pinned content and, in a `server.json`, the entry it runs. */
export const McpInstallOption = Schema.Struct({
  artifact: McpArtifact,
  /** What it runs whatever its version: a package without its version, an endpoint, or a bundle's source. */
  key: Schema.String,
  /** The `server.json` entry; absent for a bundle that is not listed in one. */
  variant: Schema.optionalKey(McpVariantRef),
  kind: Schema.Literals(["package", "bundle", "remote"]),
  /** A package name, or a remote's origin; never a remote's path or query, which can carry a key. */
  label: Schema.String,
  version: Schema.optionalKey(TrimmedNonEmptyString),
  /** Why T3 cannot run it; absent when it can. */
  unsupported: Schema.optionalKey(Schema.String),
  /** A bundle's file names, one per platform, of which each environment installs its own. */
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The settings it asks for; absent for a release bundle, whose manifest is inside it. */
  fields: Schema.optionalKey(Schema.Array(McpConfigFieldView)),
});
export type McpInstallOption = typeof McpInstallOption.Type;

/** What clients are shown of a registered server's source in place of the document. */
export const RegisteredMcpServerView = Schema.Struct({
  fields: Schema.Array(McpConfigFieldView),
  /** A remote server's endpoint origin. */
  remoteOrigin: Schema.optionalKey(Schema.String),
  /** Why the source cannot be read or run. */
  error: Schema.optionalKey(Schema.String),
});
export type RegisteredMcpServerView = typeof RegisteredMcpServerView.Type;

/**
 * One MCP server the user registered. Its source document and every text config value are kept in
 * the settings secret store, so plain settings hold only redaction markers for them.
 */
export const RegisteredMcpServerEntry = Schema.Struct({
  /** Stable id, also the settings page path. */
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  /** Prefix for the server's tools as T3 exposes them. */
  toolName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  source: RegisteredMcpServerSource,
  config: Schema.Record(Schema.String, RegisteredMcpServerConfigValue),
  metadata: Schema.optionalKey(RegisteredMcpServerMetadata),
  /** Only in what clients receive, derived from the source on the server. */
  view: Schema.optionalKey(RegisteredMcpServerView),
});
export type RegisteredMcpServerEntry = typeof RegisteredMcpServerEntry.Type;

/**
 * A client's change to an existing entry: only the fields it names, so two edits cannot undo each
 * other. Adding, updating and removing a server go through `McpCatalogService` instead.
 */
export const RegisteredMcpServerEdit = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  toolName: Schema.optionalKey(TrimmedNonEmptyString),
  /** Merged per key; null clears a value. */
  config: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(RegisteredMcpServerConfigValue)),
  ),
});
export type RegisteredMcpServerEdit = typeof RegisteredMcpServerEdit.Type;

export const maxMcpToolPrefixLength = 20;

/** `name` as a stable settings id: lowercase letters, digits and single dashes. */
export function mcpServerIdFromName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 64);
  return slug === "" ? "mcp-server" : slug;
}

export const registeredMcpServersDefault = Schema.Array(RegisteredMcpServerEntry).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
