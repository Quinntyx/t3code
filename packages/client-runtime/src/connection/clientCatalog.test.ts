import { it } from "@effect/vitest";
import { EnvironmentAuthInvalidError, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import {
  listClientConnections,
  pairClientConnection,
  removeClientConnection,
} from "./clientCatalog.ts";
import { mapRemoteDpopEnvironmentError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type NetworkStatus,
  PrimaryConnectionTarget,
} from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";

const localId = EnvironmentId.make("env-local");
const remoteId = EnvironmentId.make("env-remote");

const localEntry: ConnectionCatalogEntry = {
  target: new PrimaryConnectionTarget({
    environmentId: localId,
    label: "Local",
    httpBaseUrl: "http://127.0.0.1:3773/",
    wsBaseUrl: "ws://127.0.0.1:3773/",
  }),
  profile: Option.none(),
  enabled: true,
};

const remoteEntry: ConnectionCatalogEntry = {
  target: new BearerConnectionTarget({
    environmentId: remoteId,
    label: "Remote Server",
    connectionId: `bearer:${remoteId}:https://remote.example`,
  }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: `bearer:${remoteId}:https://remote.example`,
      environmentId: remoteId,
      label: "Remote Server",
      httpBaseUrl: "https://remote.example/",
      wsBaseUrl: "wss://remote.example/",
    }),
  ),
  enabled: true,
};

describe("client connection catalog operations", () => {
  it.effect(
    "lists, pairs, and removes connections via EnvironmentRegistry and ConnectionOnboarding",
    () =>
      Effect.gen(function* () {
        const entriesRef = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[localId, localEntry]]));

        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries: entriesRef,
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          start: Effect.void,
          register: () => Effect.succeed(true),
          relayGeneration: Effect.succeed(0),
          assertKnownAddress: () => Effect.void,
          reconcilePlatform: () => Effect.void,
          isPlatformManaged: (id) => Effect.succeed(id === localId),
          remove: (id) =>
            Effect.gen(function* () {
              if (id === localId) {
                return yield* new EnvironmentRegistry.PlatformEnvironmentRemovalError({
                  environmentId: id,
                });
              }
              const current = yield* SubscriptionRef.get(entriesRef);
              if (!current.has(id)) {
                return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({
                  environmentId: id,
                });
              }
              yield* SubscriptionRef.update(entriesRef, (map) => {
                const next = new Map(map);
                next.delete(id);
                return next;
              });
            }),
          removeRoute: () => Effect.void,
          reorderRoutes: () => Effect.void,
          removeRelayEnvironments: () => Effect.void,
          retryNow: () => Effect.void,
          setEnabled: () => Effect.void,
          setCompatibility: () => Effect.void,
          state: () => Effect.succeed(AVAILABLE_CONNECTION_STATE),
          stateChanges: () => Effect.die("unused") as never,
          run: () => Effect.die("unused") as never,
          runStream: () => Effect.die("unused") as never,
          followStream: () => Effect.die("unused") as never,
        });

        const onboarding = ConnectionOnboarding.ConnectionOnboarding.of({
          registerPairing: () =>
            SubscriptionRef.update(entriesRef, (map) =>
              new Map(map).set(remoteId, remoteEntry),
            ).pipe(Effect.as(remoteId)),
          registerSsh: () => Effect.die("unused"),
          pairDirectly: () => Effect.die("unused"),
          updateBearer: () => Effect.die("unused"),
          reaches: () => Effect.succeed(true),
        });

        const initial = yield* listClientConnections.pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        );
        expect(initial).toEqual([
          {
            environmentId: localId,
            label: "Local",
            kind: "primary",
            url: "http://127.0.0.1:3773/",
            urls: ["http://127.0.0.1:3773/"],
            routes: [{ kind: "primary", url: "http://127.0.0.1:3773/" }],
            enabled: true,
            removable: false,
            phase: "available",
          },
        ]);

        const paired = yield* pairClientConnection({
          pairingUrl: "https://remote.example/pair#token=ABCD2345EFGH",
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.provideService(ConnectionOnboarding.ConnectionOnboarding, onboarding),
        );
        expect(paired).toMatchObject({
          environmentId: remoteId,
          label: "Remote Server",
          kind: "bearer",
          url: "https://remote.example/",
          removable: true,
        });

        const localRemoveFailure = yield* removeClientConnection(localId).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.flip,
        );
        expect(localRemoveFailure._tag).toBe("PlatformEnvironmentRemovalError");

        const removed = yield* removeClientConnection(remoteId).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        );
        expect(removed).toEqual({ environmentId: remoteId, removed: true });

        const removedAgain = yield* removeClientConnection(remoteId).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        );
        expect(removedAgain).toEqual({ environmentId: remoteId, removed: false });
      }),
  );

  it("maps environment-link pairing purpose mismatch errors to a clear client message", () => {
    const error = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      pairingPurposeMismatch: {
        tokenPurpose: "environment-link",
        attemptedPurpose: "client",
      },
      traceId: "trace-1",
    });
    for (const mapped of [
      mapRemoteEnvironmentError(error),
      mapRemoteDpopEnvironmentError(error, "direct"),
    ]) {
      expect(mapped._tag).toBe("ConnectionBlockedError");
      expect(mapped.message).toContain("linking environments, not pairing a client");
    }
  });
});
