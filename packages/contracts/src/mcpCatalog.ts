import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  McpArtifact,
  McpInstallOption,
  McpListingId,
  McpVariantRef,
  RegisteredMcpServerConfigValue,
} from "./registeredMcpServer.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

const MCP_CATALOG_QUERY_MAX_LENGTH = 200;

/** Where a directory listing comes from. `linked` is this environment's own forge accounts. */
export const McpCatalogSource = Schema.Literals(["official", "github", "linked"]);
export type McpCatalogSource = typeof McpCatalogSource.Type;

export const McpCatalogItem = Schema.Struct({
  listing: McpListingId,
  /** The server's registry name, or the repository path; the same server shares it across sources. */
  name: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  iconUrl: Schema.optionalKey(TrimmedNonEmptyString),
  repositoryUrl: Schema.optionalKey(TrimmedNonEmptyString),
  websiteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.Array(McpInstallOption),
});
export type McpCatalogItem = typeof McpCatalogItem.Type;

export const McpCatalogSearchInput = Schema.Struct({
  source: McpCatalogSource,
  query: Schema.String.check(Schema.isMaxLength(MCP_CATALOG_QUERY_MAX_LENGTH)),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_048))),
});
export type McpCatalogSearchInput = typeof McpCatalogSearchInput.Type;

export const McpCatalogUnavailable = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  message: Schema.String,
});
export type McpCatalogUnavailable = typeof McpCatalogUnavailable.Type;

export const McpCatalogSearchResult = Schema.Struct({
  items: Schema.Array(McpCatalogItem),
  nextCursor: Schema.NullOr(Schema.String),
  unavailable: Schema.Array(McpCatalogUnavailable),
});
export type McpCatalogSearchResult = typeof McpCatalogSearchResult.Type;

/** What to install: a directory listing, resolved by each destination, or a pasted document. */
export const McpInstallSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("listing"),
    listing: McpListingId,
    artifact: McpArtifact,
    variant: Schema.optionalKey(McpVariantRef),
  }),
  Schema.Struct({
    kind: Schema.Literal("document"),
    document: Schema.Unknown,
    /** Where a pasted MCPB manifest's files are on the destination machine. */
    bundleDir: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type McpInstallSource = typeof McpInstallSource.Type;

export const McpCatalogInstallInput = Schema.Struct({
  /** Chosen by the client once per install and shared by every destination; must be new here. */
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  toolName: TrimmedNonEmptyString,
  source: McpInstallSource,
  config: Schema.Record(Schema.String, RegisteredMcpServerConfigValue),
});
export type McpCatalogInstallInput = typeof McpCatalogInstallInput.Type;

/** An update keeps the installed identity and compatible settings. */
export const McpServerUpdateInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  artifact: McpArtifact,
  variant: Schema.optionalKey(McpVariantRef),
});
export type McpServerUpdateInput = typeof McpServerUpdateInput.Type;

/** Only one matching option can continue an install. Otherwise the user must reinstall. */
export const McpServerUpdate = Schema.Struct({
  id: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  continues: Schema.optionalKey(McpInstallOption),
});
export type McpServerUpdate = typeof McpServerUpdate.Type;

export const McpServerUpdates = Schema.Struct({ updates: Schema.Array(McpServerUpdate) });
export type McpServerUpdates = typeof McpServerUpdates.Type;

export const McpCatalogInstallResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  /** The labels of required settings still unset; the server starts once they are. */
  missing: Schema.Array(Schema.String),
});
export type McpCatalogInstallResult = typeof McpCatalogInstallResult.Type;

export class McpCatalogError extends Schema.TaggedError<McpCatalogError>()("McpCatalogError", {
  reason: Schema.Literals([
    "invalid-input",
    "not-found",
    "unsupported",
    "conflict",
    "unavailable",
    "install-failed",
  ]),
  message: Schema.String,
}) {}

export const McpServerRuntimeState = Schema.Struct({
  id: TrimmedNonEmptyString,
  phase: Schema.Literals(["running", "starting", "stopped", "error", "needs-sign-in"]),
  tools: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.String),
  signedIn: Schema.Boolean,
});
export type McpServerRuntimeState = typeof McpServerRuntimeState.Type;

export const McpServerRuntimeStates = Schema.Struct({
  servers: Schema.Array(McpServerRuntimeState),
});
export type McpServerRuntimeStates = typeof McpServerRuntimeStates.Type;

export const McpServerIdInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type McpServerIdInput = typeof McpServerIdInput.Type;

export const McpServerSignInStartResult = Schema.Struct({
  authorizationUrl: TrimmedNonEmptyString,
});
export type McpServerSignInStartResult = typeof McpServerSignInStartResult.Type;

export const McpServerSignInCompleteInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The address the browser landed on after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type McpServerSignInCompleteInput = typeof McpServerSignInCompleteInput.Type;

/** Safe to show: never carries the callback URL, codes or tokens. */
export class McpServerSignInError extends Schema.TaggedError<McpServerSignInError>()(
  "McpServerSignInError",
  { message: Schema.String },
) {}
