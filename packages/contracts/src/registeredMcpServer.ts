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

/** What a destination environment fetches to install a listing, resolved there with its own access. */
export const McpCatalogRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("registry"),
    registry: Schema.Literals(["official", "github"]),
    name: TrimmedNonEmptyString,
    version: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("repository"),
    provider: SourceControlProviderKind,
    host: TrimmedNonEmptyString,
    repository: TrimmedNonEmptyString,
    /** The commit the listing was read at; a repository file installs from exactly this. */
    commit: TrimmedNonEmptyString,
    artifact: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("server-json") }),
      Schema.Struct({ kind: Schema.Literal("manifest") }),
      Schema.Struct({
        kind: Schema.Literal("release-asset"),
        tag: TrimmedNonEmptyString,
        assetName: TrimmedNonEmptyString,
      }),
    ]),
  }),
]);
export type McpCatalogRef = typeof McpCatalogRef.Type;

/** Display details and where a directory install came from; absent on pasted servers. */
export const RegisteredMcpServerMetadata = Schema.Struct({
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
  iconUrl: Schema.optionalKey(TrimmedNonEmptyString),
  repositoryUrl: Schema.optionalKey(TrimmedNonEmptyString),
  websiteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  origin: Schema.optionalKey(McpCatalogRef),
});
export type RegisteredMcpServerMetadata = typeof RegisteredMcpServerMetadata.Type;

/** The pasted document verbatim, so the launch command can be re-derived without the registry. */
export const RegisteredMcpServerSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("server.json"), document: Schema.Unknown }),
  Schema.Struct({
    kind: Schema.Literal("mcpb"),
    manifest: Schema.Unknown,
    bundleDir: Schema.String,
  }),
]);
export type RegisteredMcpServerSource = typeof RegisteredMcpServerSource.Type;

/**
 * One locally launched MCP server the user registered. A secret config value is kept in the
 * settings secret store, so `config` holds only the redaction marker for a saved one.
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
});
export type RegisteredMcpServerEntry = typeof RegisteredMcpServerEntry.Type;

/** A change to an existing entry: only the fields it names, so two edits cannot undo each other. */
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
