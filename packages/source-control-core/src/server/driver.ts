import type {
  McpCatalogError,
  SourceControlAppAccess,
  SourceControlProviderKind,
  SourceControlSignInError,
  SourceControlSignInPrompt,
  SourceControlSignInResult,
} from "@t3tools/contracts";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as FeatureFlags from "@t3tools/shared/FeatureFlags";

import type { SourceControlDefinition } from "../shared/definition.ts";

import type { SourceControlProviderDiscoverySpec } from "./discovery.ts";
import type { IssueTrackerApi } from "./IssueTracker.ts";
import type { PullRequestProviderApi } from "./PullRequestProvider.ts";
import type * as SourceControlHost from "./SourceControlHost.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";
import type * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

export interface SourceControlMediaRequest {
  /** A `fetchUrl` this host's definition returned from `mediaUrl`. */
  readonly url: string;
  /** Request headers to forward, such as `range`. */
  readonly headers: Readonly<Record<string, string>>;
  /** `owner/name` of the change request the media is in, else of the checkout it was shown in. */
  readonly repository?: string;
}

/** The server side of a definition's `credentials.appSignIn`. */
export interface SourceControlSignIn {
  /** Replaces any sign-in already pending for `host`; the driver finishes it on its own. */
  readonly start: (
    host: string,
  ) => Effect.Effect<SourceControlSignInPrompt, SourceControlSignInError>;
  /** The outcome of the latest sign-in `start` began for `host`, waiting for it if pending. */
  readonly wait: (
    host: string,
  ) => Effect.Effect<SourceControlSignInResult, SourceControlSignInError>;
  /** Ends the sign-in pending for `host`; its `wait` fails as cancelled. */
  readonly cancel: (host: string) => Effect.Effect<void>;
  /** Whether the sign-in reaches `owner/name`, so clients can suggest installing the app there. */
  readonly access: (
    host: string,
    repository: string,
  ) => Effect.Effect<SourceControlAppAccess["status"]>;
}

export const MCP_DISCOVERY_PAGE_SIZE = 20;
export const MCP_DISCOVERY_SCAN_LIMIT = 500;
/** Inspecting a repository costs requests of its own, so a call inspects at most this many. */
export const MCP_DISCOVERY_INSPECT_LIMIT = 25;

/** A repository with an MCP server that the environment's own forge account can read. */
export interface SourceControlMcpRepository {
  readonly host: string;
  /** `owner/name`, or the forge's own full path. */
  readonly repository: string;
  readonly url: string;
  readonly description?: string | undefined;
  readonly isPrivate: boolean;
  /** The default branch's head commit, which the root files were read at. */
  readonly commit: string;
  /** Root `server.json`, parsed, when present. */
  readonly serverJson?: unknown;
  /** Root `manifest.json`, parsed, when present. */
  readonly manifest?: unknown;
  /** The latest release, when it has `.mcpb` assets. */
  readonly release?:
    | { readonly tag: string; readonly assetNames: ReadonlyArray<string> }
    | undefined;
}

export type SourceControlMcpArtifact =
  | { readonly kind: "release-asset"; readonly tag: string; readonly assetName: string }
  /** The repository's files at a commit, as a zip archive. */
  | { readonly kind: "archive"; readonly commit: string }
  /** A bundle the repository's own `server.json` names by address, such as its release download. */
  | { readonly kind: "url"; readonly url: string };

/** Finds and fetches MCP servers in repositories, with this environment's forge credentials. */
export interface SourceControlMcpDiscovery {
  /**
   * Repositories matching `query` with a root `server.json`, MCPB `manifest.json` or `.mcpb` release
   * assets. Scans in order, inspecting only matches, until `MCP_DISCOVERY_PAGE_SIZE` are found,
   * `MCP_DISCOVERY_INSPECT_LIMIT` inspected or `MCP_DISCOVERY_SCAN_LIMIT` examined; `nextCursor`
   * resumes. Unreadable hosts go in `unavailable`.
   */
  readonly listRepositories: (input: {
    readonly query: string;
    readonly cursor?: string | undefined;
  }) => Effect.Effect<
    {
      readonly repositories: ReadonlyArray<SourceControlMcpRepository>;
      readonly nextCursor: string | null;
      readonly unavailable: ReadonlyArray<{ readonly host: string; readonly message: string }>;
    },
    McpCatalogError
  >;
  /**
   * `repository` described as `listRepositories` would describe it, read now at its default
   * branch's head; undefined when it has no MCP files or the account cannot read it.
   */
  readonly readRepository: (input: {
    readonly host: string;
    readonly repository: string;
  }) => Effect.Effect<SourceControlMcpRepository | undefined, McpCatalogError>;
  /** A root file of `repository` at `commit`, parsed as JSON. */
  readonly readRootFile: (input: {
    readonly host: string;
    readonly repository: string;
    readonly commit: string;
    readonly path: "server.json" | "manifest.json";
  }) => Effect.Effect<unknown, McpCatalogError>;
  /** The artifact's bytes, at most `maxBytes`. Credentials go only to the forge's own origin. */
  readonly download: (input: {
    readonly host: string;
    readonly repository: string;
    readonly artifact: SourceControlMcpArtifact;
    readonly maxBytes: number;
  }) => Effect.Effect<Uint8Array, McpCatalogError>;
}

export interface SourceControlDriverInstance {
  readonly sourceControl: SourceControlProvider.SourceControlProvider["Service"];
  readonly discovery: SourceControlProviderDiscoverySpec;
  /** Null for a host whose pull requests this build cannot read. */
  readonly pullRequests: PullRequestProviderApi | null;
  /** Absent for a host whose issues this build cannot read. */
  readonly issues?: IssueTrackerApi;
  /** Absent for a forge whose repositories this build does not search for MCP servers. */
  readonly mcpDiscovery?: SourceControlMcpDiscovery;
  /**
   * Fetches media the definition's `mediaUrl` claimed, with the credential the host serves it
   * to. Null when the fetch went nowhere a response could come from, such as a redirect loop.
   */
  readonly fetchMedia?: (
    request: SourceControlMediaRequest,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse | null,
    HttpClientError.HttpClientError,
    Scope.Scope
  >;
  readonly signIn?: SourceControlSignIn;
  /** Whether the server's account on `host` starred `repository` (`owner/name`). */
  readonly isRepositoryStarred?: (host: string, repository: string) => Effect.Effect<boolean>;
  /** Stars `repository` as the server's account on `host`; false when the forge refused. */
  readonly starRepository?: (host: string, repository: string) => Effect.Effect<boolean>;
}

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SourceControlDriverServices =
  | SourceControlHost.SourceControlHost
  | SourceControlRateLimit.SourceControlRateLimit
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Digest.Digest
  | FeatureFlags.FeatureFlags;

export interface SourceControlDriver {
  readonly kind: SourceControlProviderKind;
  readonly definition: SourceControlDefinition;
  /**
   * Run once per server, in a scope that lasts as long as the server. State a host shares across
   * everything that talks to it, such as GitHub's quota reserve and rate-limit pause, lives in
   * what this builds, so building it twice would split that state.
   */
  readonly make: Effect.Effect<
    SourceControlDriverInstance,
    never,
    SourceControlDriverServices | Scope.Scope
  >;
}

export const defineSourceControlDriver = (driver: SourceControlDriver): SourceControlDriver =>
  driver;

/**
 * `make` over a host's own `services`, built into the caller's scope so they live as long as the
 * instance that holds them.
 */
export const withOwnServices = <A, R, ROut, RIn>(
  make: Effect.Effect<A, never, R>,
  services: Layer.Layer<ROut, never, RIn>,
): Effect.Effect<A, never, Exclude<R, ROut> | RIn | Scope.Scope> =>
  Layer.build(services).pipe(Effect.flatMap((context) => make.pipe(Effect.provide(context))));
