import {
  EnvironmentId,
  OrchestratorMcpFailure,
  PeerThreadCacheError,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import * as PeerThreadCache from "./PeerThreadCache.ts";

const localEnvironmentId = EnvironmentId.make("environment-local");
const peerEnvironmentId = EnvironmentId.make("environment-peer");
const threadId = ThreadId.make("thread:peer");
const projectId = ProjectId.make("project:peer");

const input = { environmentId: peerEnvironmentId, threadId };

const fetched = (): PeerThreadCache.PeerThreadFetchResult => ({
  title: "Remote thread",
  projectId,
  projectName: "Remote project",
  updatedAt: "2026-01-01T00:00:00.000Z",
  summaryMarkdown: "# Remote thread\n\nhello",
  messagesJson: '[{"type":"user_message","text":"hello"}]',
});

const offline = () =>
  Effect.fail(
    new PeerThreadCacheError({
      message: "The linked environment stopped answering.",
      environmentId: peerEnvironmentId,
      threadId,
    }),
  );

const buildCache = (fetcher: PeerThreadCache.PeerThreadFetcher) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      PeerThreadCache.makePeerThreadCacheLayer({
        filename: ":memory:",
        localEnvironmentId,
        fetcher,
      }),
    );
    return Context.get(context, PeerThreadCache.PeerThreadCache);
  });

it.effect("short-circuits the local environment without fetching", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const cache = yield* buildCache(() =>
      Ref.modify(calls, (count) => [count, count + 1]).pipe(Effect.as(fetched())),
    );

    const read = yield* cache.read({ environmentId: localEnvironmentId, threadId });
    const warm = yield* cache.warm({ environmentId: localEnvironmentId, threadId });

    expect(read).toEqual({ status: "local", snapshot: null });
    expect(warm).toEqual({
      environmentId: localEnvironmentId,
      threadId,
      status: "local",
      cachedAt: null,
      stale: false,
    });
    expect(yield* Ref.get(calls)).toBe(0);
  }),
);

it.effect("coalesces concurrent reads of one thread into a single fetch", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const cache = yield* buildCache(() =>
      Effect.gen(function* () {
        yield* Ref.modify(calls, (count) => [count, count + 1]);
        yield* Deferred.await(release);
        return fetched();
      }),
    );

    const fibers = yield* Effect.forEach([0, 1, 2], () => Effect.forkChild(cache.read(input)));
    yield* TestClock.adjust("1 millis");
    expect(yield* Ref.get(calls)).toBe(1);
    yield* Deferred.succeed(release, undefined);

    const results = yield* Effect.forEach(fibers, Fiber.join);
    expect(results.map((result) => result.status)).toEqual(["fresh", "fresh", "fresh"]);
    expect(results.map((result) => result.snapshot?.revision)).toEqual([1, 1, 1]);
    expect(yield* Ref.get(calls)).toBe(1);
  }),
);

it.effect("retries a blip and lands fresh", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const cache = yield* buildCache(() =>
      Effect.gen(function* () {
        const attempt = yield* Ref.modify(calls, (count) => [count + 1, count + 1]);
        if (attempt <= 2) return yield* offline();
        return fetched();
      }),
    );

    const fiber = yield* Effect.forkChild(cache.read(input));
    yield* TestClock.adjust("10 seconds");
    const result = yield* Fiber.join(fiber);

    expect(result.status).toBe("fresh");
    expect(result.snapshot?.revision).toBe(1);
    expect(yield* Ref.get(calls)).toBe(3);
  }),
);

it.effect("a peer reconnect wakes a sleeping retry before its backoff ends", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const cache = yield* buildCache(() =>
      Effect.gen(function* () {
        const attempt = yield* Ref.modify(calls, (count) => [count + 1, count + 1]);
        if (attempt === 1) return yield* offline();
        return fetched();
      }),
    );

    const fiber = yield* Effect.forkChild(cache.read(input));
    yield* TestClock.adjust("1 millis");
    expect(yield* Ref.get(calls)).toBe(1);

    const synced = yield* cache.notifyPeerReconnected(peerEnvironmentId);
    const result = yield* Fiber.join(fiber);

    expect(synced).toBe(0);
    expect(result.status).toBe("fresh");
    expect(yield* Ref.get(calls)).toBe(2);
  }),
);

it.effect("serves a stale snapshot immediately (SWR) and flushes pending sync on reconnect", () =>
  Effect.gen(function* () {
    const peer = yield* Ref.make<"up" | "down">("up");
    const version = yield* Ref.make(1);
    const cache = yield* buildCache(() =>
      Effect.gen(function* () {
        if ((yield* Ref.get(peer)) === "down") return yield* offline();
        const v = yield* Ref.get(version);
        return { ...fetched(), summaryMarkdown: `# Remote thread v${v}` };
      }),
    );

    const first = yield* cache.read(input);
    expect(first.status).toBe("fresh");
    expect(first.snapshot?.revision).toBe(1);

    yield* TestClock.adjust("31 seconds");
    yield* Ref.set(peer, "down");

    // Stale read returns immediately without blocking on retry backoffs.
    const stale = yield* cache.read(input);
    expect(stale.status).toBe("stale");
    expect(stale.snapshot?.stale).toBe(true);
    expect(stale.snapshot?.revision).toBe(1);

    // Let background SWR retries complete and enqueue pending sync.
    yield* TestClock.adjust("10 seconds");
    expect(yield* cache.listPendingSync(peerEnvironmentId)).toEqual([
      { environmentId: peerEnvironmentId, threadId, reason: "manual", attempts: 1 },
    ]);

    // Unchanged content keeps revision at 1; changed content bumps revision to 2.
    yield* Ref.set(peer, "up");
    expect(yield* cache.notifyPeerReconnected(peerEnvironmentId)).toBe(1);
    expect((yield* cache.getCached(peerEnvironmentId, threadId))?.revision).toBe(1);
    expect(yield* cache.listPendingSync(peerEnvironmentId)).toEqual([]);

    yield* Ref.set(version, 2);
    const forced = yield* cache.read({ ...input, forceRefresh: true });
    expect(forced.status).toBe("fresh");
    expect(forced.snapshot?.revision).toBe(2);
  }),
);

it.effect("keeps oversized messagesJson as valid JSON and preserves monotonic seeds", () =>
  Effect.gen(function* () {
    const hugeItems = Array.from({ length: 400 }, (_, i) => ({
      id: i,
      text: "x".repeat(1_000),
    }));
    const bounded = PeerThreadCache.serializeBoundedMessagesJson(hugeItems);
    expect(bounded.length).toBeLessThanOrEqual(256_000);
    const parsed = JSON.parse(bounded) as Array<{ id: number }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.at(-1)?.id).toBe(399);

    const cache = yield* buildCache(() =>
      Effect.succeed({
        ...fetched(),
        updatedAt: "2026-06-01T00:00:00.000Z",
        messagesJson: bounded,
      }),
    );

    const first = yield* cache.read(input);
    expect(() => JSON.parse(first.snapshot?.messagesJson ?? "")).not.toThrow();

    // Older seed must not overwrite a fresher cached snapshot.
    const older = yield* cache.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Older seed",
      updatedAt: "2025-01-01T00:00:00.000Z",
      summaryMarkdown: "# Old",
      messagesJson: "[]",
    });
    expect(older.snapshot.title).toBe("Remote thread");
    expect(older.snapshot.updatedAt).toBe("2026-06-01T00:00:00.000Z");
  }),
);

it.effect("evicts peer-fetched snapshots on unlink while retaining client-seeded snapshots", () =>
  Effect.gen(function* () {
    const seededThreadId = ThreadId.make("thread:seeded");
    const cache = yield* buildCache(() => Effect.succeed(fetched()));

    yield* cache.read(input);
    yield* cache.seed({
      environmentId: peerEnvironmentId,
      threadId: seededThreadId,
      title: "Explicitly seeded",
      summaryMarkdown: "# Seeded",
      messagesJson: "[]",
    });

    const evicted = yield* cache.evictPeerFetched(peerEnvironmentId);
    expect(evicted).toBe(1);
    expect(yield* cache.getCached(peerEnvironmentId, threadId)).toBeNull();
    expect((yield* cache.getCached(peerEnvironmentId, seededThreadId))?.title).toBe(
      "Explicitly seeded",
    );
  }),
);

it.effect("does not cancel coalesced waiters when the first caller is interrupted", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const cache = yield* buildCache(() => Deferred.await(release).pipe(Effect.as(fetched())));

    const first = yield* Effect.forkChild(cache.read(input));
    const second = yield* Effect.forkChild(cache.read(input));
    yield* TestClock.adjust("1 millis");
    yield* Fiber.interrupt(first);
    yield* Deferred.succeed(release, undefined);

    const result = yield* Fiber.join(second);
    expect(result.status).toBe("fresh");
    expect(result.snapshot?.title).toBe("Remote thread");
  }),
);

it.effect("seeds a snapshot locally and drops its pending sync", () =>
  Effect.gen(function* () {
    const cache = yield* buildCache(() => offline());

    const fiber = yield* Effect.forkChild(cache.read(input));
    yield* TestClock.adjust("10 seconds");
    expect((yield* Fiber.join(fiber)).status).toBe("pending_sync");
    expect(yield* cache.listPendingSync()).toHaveLength(1);

    // A summary-only seed (no messagesJson) on a cache miss must NOT clear pending_sync.
    yield* cache.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Summary without messages",
      summaryMarkdown: "# Partial summary",
    });
    expect(yield* cache.listPendingSync(peerEnvironmentId)).toHaveLength(1);

    const seeded = yield* cache.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Seeded thread",
      projectId,
      summaryMarkdown: "# Seeded thread",
      messagesJson: "[]",
    });

    expect(seeded.snapshot.revision).toBe(2);
    expect(seeded.snapshot.title).toBe("Seeded thread");
    expect(yield* cache.listPendingSync(peerEnvironmentId)).toEqual([]);
    expect((yield* cache.getCached(peerEnvironmentId, threadId))?.title).toBe("Seeded thread");
  }),
);

it.effect("fences in-flight fetches across peer unlink and skips persisting local seeds", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const cache = yield* buildCache(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return fetched();
      }),
    );

    const inflightRead = yield* Effect.forkChild(cache.read(input));
    yield* Deferred.await(started);

    // Unlink fires while the remote fetch is still in flight.
    yield* cache.evictPeerFetched(peerEnvironmentId);
    yield* Deferred.succeed(release, undefined);

    const outcome = yield* Fiber.join(inflightRead);
    expect(outcome.status).toBe("unavailable");
    expect(yield* cache.getCached(peerEnvironmentId, threadId)).toBeNull();
    expect(yield* cache.listPendingSync(peerEnvironmentId)).toEqual([]);

    // Summary-only seed (or empty "[]" messagesJson over a populated peer_fetch row) preserves
    // peer_fetch source and messages so unlink still evicts it.
    const cache2 = yield* buildCache(() => Effect.succeed(fetched()));
    yield* cache2.read(input);
    yield* cache2.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Updated summary only",
      summaryMarkdown: "# Callback summary",
      messagesJson: "[]",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const afterEmptySeed = yield* cache2.getCached(peerEnvironmentId, threadId);
    expect(afterEmptySeed?.messagesJson).not.toBe("[]");
    expect(yield* cache2.evictPeerFetched(peerEnvironmentId)).toBe(1);
    expect(yield* cache2.getCached(peerEnvironmentId, threadId)).toBeNull();

    // A late in-flight peer fetch carrying an older updatedAt must NOT overwrite a newer client seed,
    // while still backfilling an empty messagesJson, bumping cachedAt, and clearing pending_sync.
    let lateFetchCalls = 0;
    const staleFetchStarted = yield* Deferred.make<void>();
    const staleFetchRelease = yield* Deferred.make<void>();
    const cacheLateFetch = yield* buildCache(() =>
      Effect.gen(function* () {
        lateFetchCalls += 1;
        yield* Deferred.succeed(staleFetchStarted, undefined);
        yield* Deferred.await(staleFetchRelease);
        return {
          ...fetched(),
          title: "Older peer snapshot",
          messagesJson: '[{"role":"user","text":"backfilled"}]',
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
      }),
    );
    const lateFetchFiber = yield* Effect.forkChild(cacheLateFetch.read(input));
    yield* Deferred.await(staleFetchStarted);
    yield* cacheLateFetch.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Newer client seed",
      summaryMarkdown: "# Newer",
      messagesJson: "[]",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    yield* TestClock.adjust("45 seconds");
    yield* Deferred.succeed(staleFetchRelease, undefined);
    const lateOutcome = yield* Fiber.join(lateFetchFiber);
    expect(lateOutcome.snapshot?.title).toBe("Newer client seed");
    expect(lateOutcome.snapshot?.messagesJson).toBe('[{"role":"user","text":"backfilled"}]');
    expect(lateOutcome.snapshot?.stale).toBe(false);
    expect(yield* cacheLateFetch.listPendingSync(peerEnvironmentId)).toEqual([]);
    const cachedAfterLate = yield* cacheLateFetch.getCached(peerEnvironmentId, threadId);
    expect(cachedAfterLate?.title).toBe("Newer client seed");
    expect(cachedAfterLate?.messagesJson).toBe('[{"role":"user","text":"backfilled"}]');
    expect(cachedAfterLate?.revision).toBe(2);
    const nextRead = yield* cacheLateFetch.read(input);
    expect(nextRead.status).toBe("fresh");
    expect(lateFetchCalls).toBe(1);
    // Unlink MUST strip peer-fetched messages backfilled into a client_seed row while keeping client metadata.
    expect(yield* cacheLateFetch.evictPeerFetched(peerEnvironmentId)).toBe(1);
    const afterUnlink = yield* cacheLateFetch.getCached(peerEnvironmentId, threadId);
    expect(afterUnlink?.title).toBe("Newer client seed");
    expect(afterUnlink?.messagesJson).toBe("[]");
    expect(afterUnlink?.revision).toBe(3);

    // Unlink during an in-flight forceRefresh over an existing peer_fetch row must NOT fall back
    // to the pre-refresh cached snapshot.
    let refreshCount = 0;
    const forceStarted = yield* Deferred.make<void>();
    const forceRelease = yield* Deferred.make<void>();
    const cache3 = yield* buildCache(() =>
      Effect.gen(function* () {
        refreshCount += 1;
        if (refreshCount === 1) return fetched();
        yield* Deferred.succeed(forceStarted, undefined);
        yield* Deferred.await(forceRelease);
        return { ...fetched(), title: "Stale in-flight after unlink" };
      }),
    );
    expect((yield* cache3.read(input)).status).toBe("fresh");
    const forceRead = yield* Effect.forkChild(cache3.read({ ...input, forceRefresh: true }));
    yield* Deferred.await(forceStarted);
    expect(yield* cache3.evictPeerFetched(peerEnvironmentId)).toBe(1);
    yield* Deferred.succeed(forceRelease, undefined);
    const forceOutcome = yield* Fiber.join(forceRead);
    expect(forceOutcome.status).toBe("unavailable");
    expect(forceOutcome.snapshot).toBeNull();

    // Permanent access denial via typed OrchestratorMcpFailure (HTTP 401 revoked link whose
    // human message contains neither "401" nor "403") must NOT retry and MUST evict peer_fetch.
    let denyCalls = 0;
    const cache4 = yield* buildCache(() => {
      denyCalls += 1;
      return denyCalls === 1
        ? Effect.succeed(fetched())
        : Effect.fail(
            new PeerThreadCacheError({
              message:
                "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
              cause: new OrchestratorMcpFailure({
                code: "capability_denied",
                message:
                  "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
              }),
            }),
          );
    });
    expect((yield* cache4.read(input)).status).toBe("fresh");
    const deniedRead = yield* cache4.read({ ...input, forceRefresh: true });
    expect(deniedRead.status).toBe("unavailable");
    expect(deniedRead.snapshot).toBeNull();
    expect(denyCalls).toBe(2);
    expect(yield* cache4.getCached(peerEnvironmentId, threadId)).toBeNull();
    expect(yield* cache4.listPendingSync(peerEnvironmentId)).toEqual([]);

    // Concurrent client-bridge seed() during a cold-cache transient retry is served instead of
    // returning pending_sync with snapshot: null.
    const coldStarted = yield* Deferred.make<void>();
    const coldRelease = yield* Deferred.make<void>();
    const cache5 = yield* buildCache(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(coldStarted, undefined);
        yield* Deferred.await(coldRelease);
        return yield* offline();
      }),
    );
    const coldRead = yield* Effect.forkChild(cache5.read(input));
    yield* Deferred.await(coldStarted);
    yield* cache5.seed({
      environmentId: peerEnvironmentId,
      threadId,
      title: "Client bridged during outage",
      summaryMarkdown: "# Client seed",
      messagesJson: "[]",
    });
    yield* Deferred.succeed(coldRelease, undefined);
    yield* TestClock.adjust("10 seconds");
    const coldOutcome = yield* Fiber.join(coldRead);
    expect(coldOutcome.status).toBe("stale");
    expect(coldOutcome.snapshot?.title).toBe("Client bridged during outage");

    // Seeding the local environment never writes into peer_thread_cache.
    const localSeed = yield* cache.seed({
      environmentId: localEnvironmentId,
      threadId,
      title: "Local thread",
      summaryMarkdown: "# Local",
      messagesJson: "[]",
    });
    expect(localSeed.snapshot.revision).toBe(0);
    expect(yield* cache.getCached(localEnvironmentId, threadId)).toBeNull();
  }),
);
