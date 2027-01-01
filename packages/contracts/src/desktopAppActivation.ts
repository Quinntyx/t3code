import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION = 1 as const;

export const DesktopAppActivationPlatform = Schema.Literals(["darwin", "linux", "win32"]);
export type DesktopAppActivationPlatform = typeof DesktopAppActivationPlatform.Type;

export const ClientConnectionKind = Schema.Literals(["primary", "relay", "bearer", "ssh"]);
export type ClientConnectionKind = typeof ClientConnectionKind.Type;

export const ClientConnectionRouteSummary = Schema.Struct({
  kind: ClientConnectionKind,
  url: Schema.NullOr(Schema.String),
  learned: Schema.optionalKey(Schema.Boolean),
});
export type ClientConnectionRouteSummary = typeof ClientConnectionRouteSummary.Type;

export const ClientConnectionSummary = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  kind: ClientConnectionKind,
  url: Schema.NullOr(Schema.String),
  urls: Schema.Array(Schema.String),
  routes: Schema.Array(ClientConnectionRouteSummary),
  enabled: Schema.Boolean,
  removable: Schema.Boolean,
  phase: Schema.optionalKey(Schema.String),
});
export type ClientConnectionSummary = typeof ClientConnectionSummary.Type;

export const DesktopAppOpenWorkspaceRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("open-workspace"),
  workspaceRoot: TrimmedNonEmptyString,
  platform: DesktopAppActivationPlatform,
});
export type DesktopAppOpenWorkspaceRequest = typeof DesktopAppOpenWorkspaceRequest.Type;

export const DesktopAppListClientConnectionsRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("list-client-connections"),
});
export type DesktopAppListClientConnectionsRequest =
  typeof DesktopAppListClientConnectionsRequest.Type;

export const DesktopAppPairClientConnectionRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("pair-client-connection"),
  pairingUrl: Schema.optionalKey(TrimmedNonEmptyString),
  host: Schema.optionalKey(TrimmedNonEmptyString),
  pairingCode: Schema.optionalKey(TrimmedNonEmptyString),
  expectedEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type DesktopAppPairClientConnectionRequest =
  typeof DesktopAppPairClientConnectionRequest.Type;

export const DesktopAppRemoveClientConnectionRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("remove-client-connection"),
  environmentId: EnvironmentId,
});
export type DesktopAppRemoveClientConnectionRequest =
  typeof DesktopAppRemoveClientConnectionRequest.Type;

export const DesktopAppActivationRequest = Schema.Union([
  DesktopAppOpenWorkspaceRequest,
  DesktopAppListClientConnectionsRequest,
  DesktopAppPairClientConnectionRequest,
  DesktopAppRemoveClientConnectionRequest,
]);
export type DesktopAppActivationRequest = typeof DesktopAppActivationRequest.Type;

export const DesktopAppActivationErrorCode = Schema.Literals([
  "invalid-request",
  "renderer-unavailable",
  "environment-unavailable",
  "platform-mismatch",
  "project-create-failed",
  "thread-open-failed",
  "request-timeout",
  "catalog-unavailable",
  "pairing-failed",
  "connection-not-found",
  "connection-not-removable",
  "internal-error",
]);
export type DesktopAppActivationErrorCode = typeof DesktopAppActivationErrorCode.Type;

export const DesktopAppActivationSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  projectId: ProjectId,
  threadId: ThreadId,
});
export type DesktopAppActivationSuccess = typeof DesktopAppActivationSuccess.Type;

export const DesktopAppListClientConnectionsSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  type: Schema.Literal("list-client-connections"),
  connections: Schema.Array(ClientConnectionSummary),
});
export type DesktopAppListClientConnectionsSuccess =
  typeof DesktopAppListClientConnectionsSuccess.Type;

export const DesktopAppPairClientConnectionSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  type: Schema.Literal("pair-client-connection"),
  connection: ClientConnectionSummary,
});
export type DesktopAppPairClientConnectionSuccess =
  typeof DesktopAppPairClientConnectionSuccess.Type;

export const DesktopAppRemoveClientConnectionSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  type: Schema.Literal("remove-client-connection"),
  environmentId: EnvironmentId,
  removed: Schema.Boolean,
});
export type DesktopAppRemoveClientConnectionSuccess =
  typeof DesktopAppRemoveClientConnectionSuccess.Type;

export const DesktopAppActivationFailure = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(false),
  code: DesktopAppActivationErrorCode,
  message: TrimmedNonEmptyString,
});
export type DesktopAppActivationFailure = typeof DesktopAppActivationFailure.Type;

export const DesktopAppActivationResponse = Schema.Union([
  DesktopAppActivationSuccess,
  DesktopAppListClientConnectionsSuccess,
  DesktopAppPairClientConnectionSuccess,
  DesktopAppRemoveClientConnectionSuccess,
  DesktopAppActivationFailure,
]);
export type DesktopAppActivationResponse = typeof DesktopAppActivationResponse.Type;
