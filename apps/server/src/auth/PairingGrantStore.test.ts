import { AuthStandardClientScopes } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@t3tools/shared/desktopBootstrapToken";

import * as ServerConfig from "../config.ts";
import * as AuthConnectDevices from "../persistence/AuthConnectDevices.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import {
  CLIENT_PAIRING_SUBJECT,
  MCP_APPROVAL_SUBJECT_PREFIX,
  PEER_LINK_ANY_ACCESS_SUBJECT,
} from "../persistence/AuthPairingLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";

const layerServerConfig = (
  overrides?: Partial<
    Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken" | "desktopBootstrapSecret">
  >,
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-bootstrap-test-" })),
  );

const layerPairingGrantStore = (
  overrides?: Partial<
    Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken" | "desktopBootstrapSecret">
  >,
) =>
  PairingGrantStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(layerServerConfig(overrides)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PairingGrantStore.layer", (it) => {
  it.effect("accepts lowercase one-time tokens exactly once", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const issued = yield* bootstrapCredentials.issueOneTimeToken({ label: "Julius iPhone" });
      const first = yield* bootstrapCredentials.consume(issued.credential.toLowerCase());
      const second = yield* Effect.flip(bootstrapCredentials.consume(issued.credential));

      expect(first.method).toBe("one-time-token");
      expect(first.scopes).toEqual(AuthStandardClientScopes);
      expect(first.subject).toBe("one-time-token");
      expect(first.label).toBe("Julius iPhone");
      expect(issued.label).toBe("Julius iPhone");
      expect(second._tag).toBe("UnknownBootstrapCredentialError");
      expect(second.message).toContain("Unknown bootstrap credential");
    }).pipe(
      Effect.provide(layerPairingGrantStore()),
      Effect.provideService(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(8)),
      ),
    ),
  );

  it.effect("accepts a one-time token typed in hyphen- or space-separated groups", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const issued = yield* bootstrapCredentials.issueOneTimeToken();
      const formatted = issued.credential.match(/.{1,4}/g)!.join("-");
      const consumed = yield* bootstrapCredentials.consume(formatted.toLowerCase());
      const second = yield* bootstrapCredentials.issueOneTimeToken();
      const spaced = yield* bootstrapCredentials.consume(
        second.credential.match(/.{1,4}/g)!.join(" "),
      );

      expect(consumed.method).toBe("one-time-token");
      expect(spaced.method).toBe("one-time-token");
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("atomically consumes a one-time token when multiple requests race", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const token = yield* bootstrapCredentials.issueOneTimeToken();
      const results = yield* Effect.all(
        Array.from({ length: 8 }, () =>
          Effect.result(
            bootstrapCredentials.consume(token.credential, {
              requestedScopes: ["orchestration:read"],
            }),
          ),
        ),
        {
          concurrency: "unbounded",
        },
      );

      const successes = results.filter((result) => result._tag === "Success");
      const failures = results.filter((result) => result._tag === "Failure");

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(7);
      for (const failure of failures) {
        expect(failure.failure._tag).toBe("UnknownBootstrapCredentialError");
        expect(failure.failure.message).toContain("Unknown bootstrap credential");
      }
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("requires the bound proof key thumbprint when present", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const token = yield* bootstrapCredentials.issueOneTimeToken({
        proofKeyThumbprint: "client-proof-key-thumbprint",
        scopes: ["orchestration:read"],
      });

      const missing = yield* Effect.flip(bootstrapCredentials.consume(token.credential));
      const wrong = yield* Effect.flip(
        bootstrapCredentials.consume(token.credential, {
          proofKeyThumbprint: "other-proof-key-thumbprint",
          requestedScopes: ["access:write"],
        }),
      );
      const forbiddenScope = yield* Effect.flip(
        bootstrapCredentials.consume(token.credential, {
          proofKeyThumbprint: "client-proof-key-thumbprint",
          requestedScopes: ["access:write"],
        }),
      );
      const consumed = yield* bootstrapCredentials.consume(token.credential, {
        proofKeyThumbprint: "client-proof-key-thumbprint",
        requestedScopes: ["orchestration:read"],
      });

      expect(missing.message).toContain("proof key mismatch");
      expect(wrong.message).toContain("proof key mismatch");
      expect(forbiddenScope._tag).toBe("BootstrapCredentialScopeNotGrantedError");
      expect(consumed.proofKeyThumbprint).toBe("client-proof-key-thumbprint");
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("matches a seeded desktop bootstrap credential exactly", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const exact = yield* bootstrapCredentials.consume("abcdefghjkmn");
      const otherCase = yield* Effect.flip(bootstrapCredentials.consume("ABCDEFGHJKMN"));

      expect(exact.method).toBe("desktop-bootstrap");
      expect(otherCase._tag).toBe("UnknownBootstrapCredentialError");
    }).pipe(
      Effect.provide(
        layerPairingGrantStore({
          desktopBootstrapToken: "abcdefghjkmn",
        }),
      ),
    ),
  );

  it.effect("reports seeded desktop bootstrap credentials as expired after their ttl", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;

      yield* TestClock.adjust(Duration.hours(12));
      const stillValid = yield* bootstrapCredentials.consume("desktop-bootstrap-token");
      expect(stillValid.method).toBe("desktop-bootstrap");

      yield* TestClock.adjust(Duration.hours(13));
      const expired = yield* Effect.flip(bootstrapCredentials.consume("desktop-bootstrap-token"));

      expect(expired._tag).toBe("ExpiredBootstrapCredentialError");
      expect(expired.message).toContain("Bootstrap credential expired");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerPairingGrantStore({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect("accepts rotating desktop bootstrap tokens derived from the desktop secret", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const window = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;

      yield* TestClock.adjust(Duration.days(5));
      const now = 5 * 24 * 60 * 60 * 1000;
      const current = yield* bootstrapCredentials.consume(
        yield* currentDesktopBootstrapToken("desktop-secret", now).pipe(
          Effect.provide(NodeCrypto.layerMac),
        ),
      );
      expect(current.method).toBe("desktop-bootstrap");

      const staleToken = yield* currentDesktopBootstrapToken(
        "desktop-secret",
        now - 2 * window,
      ).pipe(Effect.provide(NodeCrypto.layerMac));
      const stale = yield* Effect.flip(bootstrapCredentials.consume(staleToken));
      expect(stale._tag).toBe("UnknownBootstrapCredentialError");

      const launch = yield* Effect.flip(bootstrapCredentials.consume("desktop-bootstrap-token"));
      expect(launch._tag).toBe("UnknownBootstrapCredentialError");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerPairingGrantStore({
            desktopBootstrapToken: "desktop-bootstrap-token",
            desktopBootstrapSecret: "desktop-secret",
          }),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect("keeps credentials out of pairing lists and change events", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const changes = yield* Queue.unbounded<PairingGrantStore.BootstrapCredentialChange>();
      yield* grants.streamChanges.pipe(
        Stream.runForEach((change) => Queue.offer(changes, change)),
        Effect.forkScoped({ startImmediately: true }),
      );
      // An app approval code sends no update, issued or spent; the next belongs to a plain code.
      const approval = yield* grants.issueOneTimeToken({ mcpApproval: "auto" });
      yield* grants.consume(approval.credential, {
        allowedSubject: `${MCP_APPROVAL_SUBJECT_PREFIX}auto`,
      });
      for (const input of [{}, { label: "Synthetic phone" }]) {
        const issued = yield* grants.issueOneTimeToken(input);
        const change = yield* Queue.take(changes);
        expect(change?.type).toBe("pairingLinkUpserted");
        if (change?.type !== "pairingLinkUpserted")
          throw new Error("Expected a pairing link update");
        expect(change.pairingLink.id).toBe(issued.id);
        expect(change.pairingLink).not.toHaveProperty("credential");
        const listed = (yield* grants.listActive()).find((link) => link.id === issued.id);
        expect(listed).toEqual(change.pairingLink);
        const consumed = yield* grants.consume(issued.credential);
        expect(consumed.scopes).toEqual(change.pairingLink.scopes);
        expect(yield* Queue.take(changes)).toEqual({ type: "pairingLinkRemoved", id: issued.id });
      }
    }).pipe(Effect.scoped, Effect.provide(layerPairingGrantStore())),
  );

  it.effect("orders upsert before removal in streamChanges when revoke races with issue", () =>
    Effect.gen(function* () {
      const createdInDb = yield* Deferred.make<string>();
      const releaseCreate = yield* Deferred.make<void>();
      const baseRepo = yield* AuthPairingLinks.AuthPairingLinkRepository;
      const wrappedRepo: AuthPairingLinks.AuthPairingLinkRepository["Service"] = {
        ...baseRepo,
        create: (input) =>
          baseRepo.create(input).pipe(
            Effect.tap(() => Deferred.succeed(createdInDb, input.id)),
            Effect.tap(() => Deferred.await(releaseCreate)),
          ),
      };
      const storeLayer = Layer.effect(
        PairingGrantStore.PairingGrantStore,
        PairingGrantStore.make,
      ).pipe(
        Layer.provide(Layer.succeed(AuthPairingLinks.AuthPairingLinkRepository, wrappedRepo)),
        Layer.provide(AuthConnectDevices.layer),
      );
      const grants = yield* PairingGrantStore.PairingGrantStore.pipe(Effect.provide(storeLayer));

      const changes = yield* Queue.unbounded<PairingGrantStore.BootstrapCredentialChange>();
      yield* grants.streamChanges.pipe(
        Stream.runForEach((change) => Queue.offer(changes, change)),
        Effect.forkScoped({ startImmediately: true }),
      );

      const issueFiber = yield* grants.issueOneTimeToken({ label: "raced" }).pipe(Effect.forkChild);
      const createdId = yield* Deferred.await(createdInDb);

      const revokeFiber = yield* grants
        .revoke(createdId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseCreate, undefined);

      yield* Fiber.join(issueFiber);
      const revoked = yield* Fiber.join(revokeFiber);
      expect(revoked).toBe(true);

      const first = yield* Queue.take(changes);
      const second = yield* Queue.take(changes);
      expect(first.type).toBe("pairingLinkUpserted");
      expect(second).toEqual({ type: "pairingLinkRemoved", id: createdId });
      expect(yield* grants.listActive()).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(AuthPairingLinks.layer, AuthConnectDevices.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect(
    "preserves atomic single-use, purpose scoping, expiry, and event-log consistency across concurrent schedules",
    () =>
      Effect.gen(function* () {
        const grants = yield* PairingGrantStore.PairingGrantStore;
        const changes = yield* Queue.unbounded<PairingGrantStore.BootstrapCredentialChange>();
        yield* grants.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );

        // 1. Concurrent valid + purpose-mismatched redemptions never burn a purpose-scoped token.
        const clientToken = yield* grants.issueOneTimeToken({ subject: CLIENT_PAIRING_SUBJECT });
        const envLinkToken = yield* grants.issueOneTimeToken({
          subject: PEER_LINK_ANY_ACCESS_SUBJECT,
        });

        const clientRace = yield* Effect.all(
          [
            Effect.result(
              grants.consume(clientToken.credential, {
                allowClientPairing: false,
                attemptedPurpose: "environment-link",
              }),
            ),
            Effect.result(
              grants.consume(clientToken.credential, {
                allowClientPairing: false,
                attemptedPurpose: "mcp-approval",
              }),
            ),
            Effect.result(grants.consume(clientToken.credential, { attemptedPurpose: "client" })),
            Effect.result(grants.consume(clientToken.credential, { attemptedPurpose: "client" })),
          ],
          { concurrency: "unbounded" },
        );
        expect(clientRace.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect(clientRace[0]?._tag).toBe("Failure");
        expect(clientRace[1]?._tag).toBe("Failure");

        const envLinkRace = yield* Effect.all(
          [
            Effect.result(grants.consume(envLinkToken.credential, { attemptedPurpose: "client" })),
            Effect.result(
              grants.consume(envLinkToken.credential, {
                allowClientPairing: false,
                attemptedPurpose: "mcp-approval",
              }),
            ),
            Effect.result(
              grants.consume(envLinkToken.credential, {
                allowClientPairing: false,
                attemptedPurpose: "environment-link",
                allowedSubjects: [PEER_LINK_ANY_ACCESS_SUBJECT],
              }),
            ),
            Effect.result(
              grants.consume(envLinkToken.credential, {
                allowClientPairing: false,
                attemptedPurpose: "environment-link",
                allowedSubjects: [PEER_LINK_ANY_ACCESS_SUBJECT],
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(envLinkRace.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect(envLinkRace[0]?._tag).toBe("Failure");
        expect(envLinkRace[1]?._tag).toBe("Failure");

        // 2. Expiry boundary under TestClock: expiresAt - 1ms succeeds, exact expiresAt fails.
        const shortLived = yield* grants.issueOneTimeToken({ ttl: Duration.seconds(10) });
        const expiring = yield* grants.issueOneTimeToken({ ttl: Duration.seconds(10) });
        yield* TestClock.adjust(Duration.millis(9_999));
        const justInTime = yield* grants.consume(shortLived.credential);
        expect(justInTime.method).toBe("one-time-token");

        yield* TestClock.adjust(Duration.millis(1));
        const atBoundary = yield* Effect.flip(grants.consume(expiring.credential));
        expect(atBoundary._tag).toBe("ExpiredBootstrapCredentialError");

        // 3. Seeded concurrent issue/consume/revoke workload: replay of streamChanges matches listActive.
        let rng = 0x5eed1234;
        const nextInt = (max: number) => {
          rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
          return rng % max;
        };
        const issued = yield* Effect.all(
          Array.from({ length: 12 }, (_, index) =>
            grants.issueOneTimeToken({
              ttl: Duration.minutes(10),
              label: `batch-${index}`,
              subject:
                index % 3 === 0
                  ? CLIENT_PAIRING_SUBJECT
                  : index % 3 === 1
                    ? PEER_LINK_ANY_ACCESS_SUBJECT
                    : "one-time-token",
            }),
          ),
          { concurrency: "unbounded" },
        );

        const operations = issued.flatMap((token, index) => {
          const ops: Array<
            Effect.Effect<string, PairingGrantStore.BootstrapCredentialInternalError>
          > = [];
          const consumeInput =
            index % 3 === 1
              ? {
                  allowClientPairing: false,
                  attemptedPurpose: "environment-link" as const,
                  allowedSubjects: [PEER_LINK_ANY_ACCESS_SUBJECT],
                }
              : { attemptedPurpose: "client" as const };
          if (nextInt(3) !== 0) {
            ops.push(
              Effect.result(grants.consume(token.credential, consumeInput)).pipe(
                Effect.map((res) => (res._tag === "Success" ? `consumed:${token.id}` : "miss")),
              ),
            );
            ops.push(
              Effect.result(grants.consume(token.credential, consumeInput)).pipe(
                Effect.map((res) => (res._tag === "Success" ? `consumed:${token.id}` : "miss")),
              ),
            );
          }
          if (nextInt(2) === 0) {
            ops.push(
              grants.revoke(token.id).pipe(Effect.map((ok) => (ok ? `revoked:${token.id}` : "no"))),
            );
          }
          return ops;
        });

        const outcomes = yield* Effect.all(operations, { concurrency: "unbounded" });
        const consumedCounts = new Map<string, number>();
        for (const outcome of outcomes) {
          if (outcome.startsWith("consumed:") || outcome.startsWith("revoked:")) {
            const id = outcome.slice(outcome.indexOf(":") + 1);
            consumedCounts.set(id, (consumedCounts.get(id) ?? 0) + 1);
          }
        }
        // Every token can be consumed or revoked at most once in total.
        for (const count of consumedCounts.values()) {
          expect(count).toBe(1);
        }

        const drained = yield* Queue.takeAll(changes);
        const now = yield* DateTime.now;
        const replayed = new Map<string, boolean>();
        for (const event of drained) {
          if (event.type === "pairingLinkUpserted") {
            if (DateTime.isGreaterThan(event.pairingLink.expiresAt, now)) {
              replayed.set(event.pairingLink.id, true);
            }
          } else if (event.type === "pairingLinkRemoved") {
            replayed.delete(event.id);
          }
        }
        const activeIds = new Set((yield* grants.listActive()).map((link) => link.id));
        expect(new Set(replayed.keys())).toEqual(activeIds);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(layerPairingGrantStore(), TestClock.layer())),
      ),
  );
});
