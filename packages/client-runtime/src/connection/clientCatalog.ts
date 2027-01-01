import type {
  ClientConnectionKind,
  ClientConnectionRouteSummary,
  ClientConnectionSummary,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type { ConnectionTarget } from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import { connectionCatalogDisplayUrl, presentConnectionState } from "./presentation.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes } from "./routes.ts";

function targetKind(target: ConnectionTarget): ClientConnectionKind {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "primary";
    case "RelayConnectionTarget":
      return "relay";
    case "BearerConnectionTarget":
      return "bearer";
    case "SshConnectionTarget":
      return "ssh";
  }
}

function summarizeRoute(route: ConnectionRoute): ClientConnectionRouteSummary {
  const kind = targetKind(route.target);
  switch (route.target._tag) {
    case "PrimaryConnectionTarget":
      return { kind, url: route.target.httpBaseUrl };
    case "RelayConnectionTarget":
      return { kind, url: null };
    case "BearerConnectionTarget": {
      const profile =
        Option.isSome(route.profile) && route.profile.value._tag === "BearerConnectionProfile"
          ? route.profile.value
          : null;
      return {
        kind,
        url: profile?.httpBaseUrl ?? null,
        ...(profile?.learned === true ? { learned: true } : {}),
      };
    }
    case "SshConnectionTarget": {
      const profile =
        Option.isSome(route.profile) && route.profile.value._tag === "SshConnectionProfile"
          ? route.profile.value
          : null;
      return {
        kind,
        url: profile ? `${profile.target.username}@${profile.target.hostname}` : null,
      };
    }
  }
}

function summarizeClientConnectionEntry(
  entry: ConnectionCatalogEntry,
  options?: {
    readonly removable?: boolean;
    readonly phase?: string;
  },
): ClientConnectionSummary {
  const routes = connectionRoutes(entry).map(summarizeRoute);
  const urls = [...new Set(routes.flatMap((route) => (route.url === null ? [] : [route.url])))];
  const removable = options?.removable ?? entry.target._tag !== "PrimaryConnectionTarget";
  return {
    environmentId: entry.target.environmentId,
    label: entry.target.label,
    kind: targetKind(entry.target),
    url: connectionCatalogDisplayUrl(entry),
    urls,
    routes,
    enabled: entry.enabled,
    removable,
    ...(options?.phase !== undefined ? { phase: options.phase } : {}),
  };
}

const isEntryRemovable = (
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  entry: ConnectionCatalogEntry,
) =>
  registry.isPlatformManaged
    ? registry
        .isPlatformManaged(entry.target.environmentId)
        .pipe(Effect.map((platformManaged) => !platformManaged))
    : Effect.succeed(entry.target._tag !== "PrimaryConnectionTarget");

const summarizeRegisteredEntry = Effect.fn(
  "clientRuntime.connection.clientCatalog.summarizeRegisteredEntry",
)(function* (
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  entry: ConnectionCatalogEntry,
) {
  const removable = yield* isEntryRemovable(registry, entry);
  const state = yield* registry.state(entry.target.environmentId).pipe(Effect.option);
  const phase = Option.isSome(state) ? presentConnectionState(state.value).phase : undefined;
  return summarizeClientConnectionEntry(entry, {
    removable,
    ...(phase !== undefined ? { phase } : {}),
  });
});

export const listClientConnections: Effect.Effect<
  ReadonlyArray<ClientConnectionSummary>,
  never,
  EnvironmentRegistry.EnvironmentRegistry
> = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const entries = yield* SubscriptionRef.get(registry.entries);
  return yield* Effect.forEach(entries.values(), (entry) =>
    summarizeRegisteredEntry(registry, entry),
  );
}).pipe(Effect.withSpan("clientRuntime.connection.clientCatalog.list"));

export const pairClientConnection = Effect.fn("clientRuntime.connection.clientCatalog.pair")(
  function* (input: ConnectionOnboarding.PairingConnectionInput) {
    const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const environmentId = yield* onboarding.registerPairing(input);
    const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
    if (entry === undefined) {
      return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId });
    }
    return yield* summarizeRegisteredEntry(registry, entry);
  },
);

export const removeClientConnection = Effect.fn("clientRuntime.connection.clientCatalog.remove")(
  function* (environmentId: EnvironmentId) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.remove(environmentId).pipe(
      Effect.as({ environmentId, removed: true } as const),
      Effect.catchTags({
        EnvironmentNotRegisteredError: () =>
          Effect.succeed({ environmentId, removed: false } as const),
      }),
    );
  },
);
