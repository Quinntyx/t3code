import type {
  BackgroundScope,
  ChatAttachment,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderCompatibilityLookup } from "./compatibility.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "t3"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

/** A speed tier in Pi's `serviceTiers` shape; its id is sent as the request's `service_tier`. */
export interface HubServiceTier {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export const STANDARD_SERVICE_TIER = "default";

const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

// Both hub catalogs and Pi extensions supply external tier records. Standard is implicit.
export function normalizeServiceTiers(value: unknown): ReadonlyArray<HubServiceTier> {
  if (!Array.isArray(value)) return [];
  const tiers = new Map<string, HubServiceTier>();
  for (const tier of value) {
    if (!Predicate.isObject(tier)) continue;
    const id = nonEmptyString(tier["id"]);
    if (id === undefined || id === STANDARD_SERVICE_TIER || tiers.has(id)) continue;
    const description = nonEmptyString(tier["description"]);
    tiers.set(id, {
      id,
      name:
        nonEmptyString(tier["name"]) ??
        (id === "fast" || id === "priority" ? "Fast" : id === "ultrafast" ? "Ultrafast" : id),
      ...(description === undefined ? {} : { description }),
    });
  }
  return [...tiers.values()];
}

export interface HubCatalogModel {
  readonly id: string;
  readonly serviceTiers?: ReadonlyArray<HubServiceTier>;
}

/** The models one usage hub exposes, keyed by the hub URL from settings. */
export interface HubModelCatalog {
  readonly url: string;
  readonly models: ReadonlyArray<HubCatalogModel>;
}

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /** Catalogs of this environment's enabled usage hubs; never fails. */
    readonly hubModels?: Effect.Effect<ReadonlyArray<HubModelCatalog>>;
    /** The catalogs `hubModels` last read, without waiting on a hub. */
    readonly cachedHubModels?: Effect.Effect<ReadonlyArray<HubModelCatalog>>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * T3CODE_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: ProviderCompatibilityLookup;
  }
>()("@t3tools/provider-core/server/ProviderHost") {}
