import { it } from "@effect/vitest";
import { EnvironmentAuthInvalidError, EnvironmentId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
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

  it.effect(
    "handles concurrent remove mid-pair, cancellation mid-pair, and randomized list/pair/remove schedules cleanly",
    () =>
      Effect.gen(function* () {
        const entriesRef = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[localId, localEntry]]));
        const networkStatusRef = yield* SubscriptionRef.make<NetworkStatus>("online");
        const lock = yield* Semaphore.make(1);

        const makeRegistry = (hooks?: {
          readonly beforeState?: (id: EnvironmentId) => Effect.Effect<void>;
        }) =>
          EnvironmentRegistry.EnvironmentRegistry.of({
            entries: entriesRef,
            networkStatus: networkStatusRef,
            start: Effect.void,
            register: () => Effect.succeed(true),
            relayGeneration: Effect.succeed(0),
            assertKnownAddress: () => Effect.void,
            reconcilePlatform: () => Effect.void,
            isPlatformManaged: (id) => Effect.succeed(id === localId),
            remove: (id) =>
              lock.withPermits(1)(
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
              ),
            removeRoute: () => Effect.void,
            reorderRoutes: () => Effect.void,
            removeRelayEnvironments: () => Effect.void,
            retryNow: () => Effect.void,
            setEnabled: () => Effect.void,
            setCompatibility: () => Effect.void,
            state: (id) =>
              Effect.gen(function* () {
                if (hooks?.beforeState) yield* hooks.beforeState(id);
                const current = yield* SubscriptionRef.get(entriesRef);
                if (!current.has(id)) {
                  return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({
                    environmentId: id,
                  });
                }
                return AVAILABLE_CONNECTION_STATE;
              }),
            stateChanges: () => Effect.die("unused") as never,
            run: () => Effect.die("unused") as never,
            runStream: () => Effect.die("unused") as never,
            followStream: () => Effect.die("unused") as never,
          });

        // Interleaving 1: remove runs between onboarding.registerPairing and entries lookup in pairClientConnection.
        const registeredGate = yield* Deferred.make<void>();
        const releaseRegister = yield* Deferred.make<void>();
        const registry1 = makeRegistry();
        const onboarding1 = ConnectionOnboarding.ConnectionOnboarding.of({
          registerPairing: () =>
            Effect.gen(function* () {
              yield* lock.withPermits(1)(
                SubscriptionRef.update(entriesRef, (map) =>
                  new Map(map).set(remoteId, remoteEntry),
                ),
              );
              yield* Deferred.succeed(registeredGate, undefined);
              yield* Deferred.await(releaseRegister);
              return remoteId;
            }),
          registerSsh: () => Effect.die("unused"),
          pairDirectly: () => Effect.die("unused"),
          updateBearer: () => Effect.die("unused"),
          reaches: () => Effect.succeed(true),
        });

        const pairFiber = yield* pairClientConnection({
          pairingUrl: "https://remote.example/pair#token=ABCD2345EFGH",
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
          Effect.provideService(ConnectionOnboarding.ConnectionOnboarding, onboarding1),
          Effect.exit,
          Effect.forkChild,
        );
        yield* Deferred.await(registeredGate);
        const removedMidPair = yield* removeClientConnection(remoteId).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
        );
        expect(removedMidPair).toEqual({ environmentId: remoteId, removed: true });
        yield* Deferred.succeed(releaseRegister, undefined);
        const pairExit = yield* Fiber.join(pairFiber);
        expect(Exit.isFailure(pairExit)).toBe(true);

        // Interleaving 2: fiber interrupted mid-pair leaves catalog consistent and unlocked.
        const interruptStarted = yield* Deferred.make<void>();
        const neverResolves = yield* Deferred.make<void>();
        const onboarding2 = ConnectionOnboarding.ConnectionOnboarding.of({
          ...onboarding1,
          registerPairing: () =>
            Deferred.succeed(interruptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(neverResolves)),
              Effect.as(remoteId),
            ),
        });
        const interruptedFiber = yield* pairClientConnection({
          pairingUrl: "https://remote.example/pair#token=INTERRUPTED1",
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
          Effect.provideService(ConnectionOnboarding.ConnectionOnboarding, onboarding2),
          Effect.forkChild,
        );
        yield* Deferred.await(interruptStarted);
        yield* Fiber.interrupt(interruptedFiber);
        expect(
          yield* listClientConnections.pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
          ),
        ).toHaveLength(1);

        // Interleaving 3: remove runs between entries snapshot and registry.state() in listClientConnections.
        yield* SubscriptionRef.update(entriesRef, (map) => new Map(map).set(remoteId, remoteEntry));
        const stateEntered = yield* Deferred.make<void>();
        const releaseState = yield* Deferred.make<void>();
        const registry3 = makeRegistry({
          beforeState: (id) =>
            id === remoteId
              ? Deferred.succeed(stateEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseState)),
                )
              : Effect.void,
        });
        const listFiber = yield* listClientConnections.pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry3),
          Effect.forkChild,
        );
        yield* Deferred.await(stateEntered);
        expect(
          yield* removeClientConnection(remoteId).pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry3),
          ),
        ).toEqual({ environmentId: remoteId, removed: true });
        yield* Deferred.succeed(releaseState, undefined);
        const listedDuringRemove = yield* Fiber.join(listFiber);
        expect(listedDuringRemove.find((item) => item.environmentId === remoteId)?.phase).toBe(
          undefined,
        );

        // Interleaving 4: seeded concurrent list/pair/remove storm never throws defects or corrupts local entry.
        const immediateOnboarding = ConnectionOnboarding.ConnectionOnboarding.of({
          ...onboarding1,
          registerPairing: () =>
            lock
              .withPermits(1)(
                SubscriptionRef.update(entriesRef, (map) =>
                  new Map(map).set(remoteId, remoteEntry),
                ),
              )
              .pipe(Effect.as(remoteId)),
        });
        let rng = 0x13579bdf;
        const nextInt = (max: number) => {
          rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
          return rng % max;
        };
        const storm = Array.from({ length: 30 }, (_, index) => {
          const op = nextInt(4);
          if (op === 0) {
            return listClientConnections.pipe(
              Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
              Effect.asVoid,
            );
          }
          if (op === 1) {
            return pairClientConnection({
              pairingUrl: `https://remote.example/pair#token=CODE${index}`,
            }).pipe(
              Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
              Effect.provideService(ConnectionOnboarding.ConnectionOnboarding, immediateOnboarding),
              Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
              Effect.asVoid,
            );
          }
          if (op === 2) {
            return removeClientConnection(remoteId).pipe(
              Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
              Effect.asVoid,
            );
          }
          return removeClientConnection(localId).pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
            Effect.flip,
            Effect.map((err) => expect(err._tag).toBe("PlatformEnvironmentRemovalError")),
          );
        });
        yield* Effect.all(storm, { concurrency: "unbounded" });
        const finalList = yield* listClientConnections.pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry1),
        );
        expect(finalList.some((entry) => entry.environmentId === localId && !entry.removable)).toBe(
          true,
        );
      }),
  );
});
