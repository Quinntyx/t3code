import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ThreadId,
  UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { ProxyUsageRequestsRepositoryError } from "../persistence/Errors.ts";
import * as ProxyUsageRequests from "../persistence/ProxyUsageRequests.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import {
  proxyUsagePageAdvances,
  proxyUsageRecord,
  proxyUsageTag,
  proxyUsageTagPrefix,
  decodeProxyUsageRequest,
  servedByHub,
  type ProxyUsageObservation,
  type ProxyUsageRow,
} from "./proxyUsage.ts";
import { readSourceManagementKey } from "./UsageLimitSources.ts";

const PAGE_LIMIT = 1000;
const MAX_PAGES_PER_IMPORT = 50;
// Well inside the hub's retention, so no row expires before it is imported.
const IMPORT_INTERVAL = "5 minutes";
const FRESH_FOR_MS: Record<HubState, number> = {
  answering: 10 * 60_000,
  disabled: 5 * 60_000,
  unreachable: 60_000,
};

type HubState = "answering" | "disabled" | "unreachable";

interface HubHealth {
  readonly state: HubState;
  readonly checkedAtMs: number;
}

interface Hub {
  readonly sourceId: string;
  readonly config: UsageLimitSourceConfig;
}

export interface ProxyUsageTagInput {
  /** The provider's effective inference endpoint, such as Claude's ANTHROPIC_BASE_URL. */
  readonly baseUrl: string | undefined;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
}

export interface ProxyUsageTag {
  readonly tag: string;
  /** The usage limit source whose hub will meter the tagged requests. */
  readonly sourceId: string;
}

export interface ProxyUsageTaggingService {
  /** Null unless the endpoint is the address of a hub whose request ledger answers. */
  readonly tagFor: (input: ProxyUsageTagInput) => Effect.Effect<ProxyUsageTag | null>;
  /** Records a response a tagged process received; returns at once and never fails. */
  readonly observe: (observation: ProxyUsageObservation) => void;
}

/** What T3 knows about one enabled hub that keeps a request ledger. */
export interface ProxyUsageHubImport {
  /** Imports are succeeding, so rows not here yet are on their way. */
  readonly answering: boolean;
  /** T3 time at which the last import that reached the end of the hub's ledger began. */
  readonly drainedAtMs: number | null;
}

/**
 * Per-request usage from the CLIProxyAPI hubs in `usageLimitSources`, imported in the
 * background and cached locally so it outlives the hub's retention.
 */
export class ProxyUsageLedger extends Context.Service<
  ProxyUsageLedger,
  ProxyUsageTaggingService & {
    /** Imports new rows from every enabled hub; concurrent callers share one run. */
    readonly sync: Effect.Effect<void>;
    /** Starts an import no earlier than `afterMs` without waiting for it. */
    readonly importAfter: (afterMs: number) => Effect.Effect<void>;
    readonly read: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<
      {
        /** Hub rows, and Claude's own figures with their hub for responses without one yet. */
        readonly rows: ReadonlyArray<ProxyUsageRow & { readonly sourceId: string | null }>;
        /** By source id. A hub missing here was removed, disabled or has its ledger off. */
        readonly hubs: ReadonlyMap<string, ProxyUsageHubImport>;
      },
      ProxyUsageRequestsRepositoryError
    >;
  }
>()("t3/usage/ProxyUsageLedger") {}

export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const repository = yield* ProxyUsageRequests.ProxyUsageRequestsRepository;
  const secrets = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settingsService = yield* Settings.ServerSettingsService;
  const serviceScope = yield* Effect.scope;
  // Keyed by source id and URL, so editing a hub's URL forgets what the old address said.
  const health = yield* Ref.make(new Map<string, HubHealth>());
  const healthKey = (hub: Hub) => JSON.stringify([hub.sourceId, hub.config.url]);

  const enabledHubs = settingsService.getSettings.pipe(
    Effect.map((settings: ServerSettings) =>
      Object.entries(settings.usageLimitSources).flatMap(([sourceId, config]): Array<Hub> =>
        config.enabled ? [{ sourceId, config }] : [],
      ),
    ),
    Effect.orElseSucceed((): ReadonlyArray<Hub> => []),
  );

  const record = (hub: Hub, state: HubState) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((checkedAtMs) =>
        Ref.update(health, (current) =>
          new Map(current).set(healthKey(hub), { state, checkedAtMs }),
        ),
      ),
    );

  const importHub = Effect.fn("ProxyUsageLedger.importHub")(function* (
    hub: Hub,
    tagPrefix: string,
  ) {
    const startedAtMs = yield* Clock.currentTimeMillis;
    const managementKey = yield* readSourceManagementKey(secrets, hub.config);
    if (managementKey.length === 0) return yield* record(hub, "unreachable");
    const source = { sourceId: hub.sourceId, url: hub.config.url };
    const stored = yield* repository.importState(source);
    let ledgerId = stored?.ledgerId;
    let after = stored?.cursor ?? 0;
    for (let page = 0; page < MAX_PAGES_PER_IMPORT; page++) {
      const response = yield* api.readUsageRequests(
        { url: hub.config.url, managementKey },
        { after, limit: PAGE_LIMIT, tagPrefix },
      );
      if (response === "disabled") return yield* record(hub, "disabled");
      yield* record(hub, "answering");
      if (ledgerId !== undefined && response.ledger_id !== ledgerId && after > 0) {
        // The hub recreated its ledger, so the old cursor means nothing there.
        ledgerId = response.ledger_id;
        after = 0;
        continue;
      }
      const decoded = response.requests.map((request) => decodeProxyUsageRequest(request));
      const valid = decoded.flatMap((request) => (Option.isSome(request) ? [request.value] : []));
      if (
        !proxyUsagePageAdvances(
          response,
          valid.map((request) => request.seq),
          after,
        )
      ) {
        yield* Effect.logWarning("proxy usage page does not advance; stopping the import", {
          hub: hub.config.url,
          after,
        });
        return yield* record(hub, "unreachable");
      }
      const id = response.ledger_id;
      ledgerId = id;
      // The lost rows' turns stay short of rows, so they fall back to Claude's own figures.
      if (after > 0 && after + 1 < response.oldest_seq) {
        yield* Effect.logWarning("proxy usage rows expired on the hub before T3 imported them", {
          hub: hub.config.url,
          after,
          oldestSeq: response.oldest_seq,
        });
      }
      const ours = valid.filter((request) => request.tag.startsWith(tagPrefix));
      const records = ours.flatMap((request) => {
        const row = proxyUsageRecord(id, request, tagPrefix);
        return row === null ? [] : [row];
      });
      // Their responses stay unmatched, so Claude's own figures keep standing in for them.
      const malformed = decoded.length - valid.length + ours.length - records.length;
      if (malformed > 0) {
        yield* Effect.logWarning("proxy usage rows outside the contract were skipped", {
          hub: hub.config.url,
          count: malformed,
        });
      }
      yield* repository.savePage({
        source,
        ledgerId: id,
        cursor: response.next_cursor,
        records,
        ...(response.has_more ? {} : { drainedAtMs: startedAtMs }),
      });
      after = response.next_cursor;
      if (!response.has_more) return;
    }
  });

  // Responses are written as they stream in. A failed batch goes back on the queue, and what is
  // left is written when the server stops, so a seen response is never mistaken for an unseen one.
  const observations = yield* Queue.unbounded<ProxyUsageObservation>();
  const writeObservations = (batch: ReadonlyArray<ProxyUsageObservation>) =>
    batch.length === 0
      ? Effect.void
      : repository
          .observe(batch)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("proxy usage responses not recorded yet", { cause }).pipe(
                Effect.andThen(Queue.offerAll(observations, batch)),
                Effect.andThen(Effect.sleep("1 second")),
              ),
            ),
          );
  yield* Queue.takeAll(observations).pipe(
    Effect.flatMap(writeObservations),
    Effect.forever,
    Effect.forkScoped,
  );
  const flushObservations = Queue.clear(observations).pipe(Effect.flatMap(writeObservations));
  yield* Effect.addFinalizer(() => flushObservations.pipe(Effect.ignore));

  const runImport = Effect.gen(function* () {
    yield* flushObservations;
    const tagPrefix = proxyUsageTagPrefix(yield* environment.getEnvironmentId);
    yield* Effect.forEach(
      yield* enabledHubs,
      (hub) =>
        importHub(hub, tagPrefix).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const before = (yield* Ref.get(health)).get(healthKey(hub))?.state;
              yield* record(hub, "unreachable");
              // A wrong key or a broken hub should be visible once, not on every retry.
              const log = before === "unreachable" ? Effect.logDebug : Effect.logWarning;
              yield* log("proxy usage import failed", { hub: hub.config.url, cause });
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  // Concurrent callers share one run on the service scope, so a caller that stops waiting
  // leaves the import running.
  let inFlight: Deferred.Deferred<void> | null = null;
  const sync: Effect.Effect<void> = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let pending = inFlight;
      if (pending === null) {
        const candidate = Deferred.makeUnsafe<void>();
        inFlight = candidate;
        pending = candidate;
        const fiber = yield* runImport.pipe(
          Effect.forkIn(serviceScope, { startImmediately: true }),
        );
        fiber.addObserver(() => {
          if (inFlight === candidate) inFlight = null;
          Deferred.doneUnsafe(candidate, Effect.void);
        });
      }
      yield* restore(Deferred.await(pending));
    }),
  );

  let scheduledAtMs: number | null = null;
  const importAfter = Effect.fn("ProxyUsageLedger.importAfter")(function* (afterMs: number) {
    if (scheduledAtMs !== null && scheduledAtMs >= afterMs) return;
    const at = afterMs;
    scheduledAtMs = at;
    const waitMs = Math.max(0, at - (yield* Clock.currentTimeMillis));
    yield* Effect.sleep(waitMs).pipe(
      Effect.andThen(sync),
      Effect.ensuring(
        Effect.sync(() => {
          if (scheduledAtMs === at) scheduledAtMs = null;
        }),
      ),
      Effect.forkIn(serviceScope),
    );
  });

  const read = Effect.fn("ProxyUsageLedger.read")(function* (threadIds: ReadonlyArray<ThreadId>) {
    const nowMs = yield* Clock.currentTimeMillis;
    const current = yield* Ref.get(health);
    const hubs = new Map<string, ProxyUsageHubImport>();
    for (const hub of yield* enabledHubs) {
      const entry = current.get(healthKey(hub));
      if (entry?.state === "disabled") continue;
      const stored = yield* repository.importState({ sourceId: hub.sourceId, url: hub.config.url });
      hubs.set(hub.sourceId, {
        // Before the first answer the startup import is on its way; a stuck import goes stale.
        answering:
          entry === undefined ||
          (entry.state === "answering" && nowMs - entry.checkedAtMs < FRESH_FOR_MS.answering),
        drainedAtMs: stored?.drainedAtMs ?? null,
      });
    }
    return {
      rows: yield* repository.usageForThreads(threadIds),
      hubs,
    };
  });

  const observe = (observation: ProxyUsageObservation) => {
    Queue.offerUnsafe(observations, observation);
  };

  const tagFor = Effect.fn("ProxyUsageLedger.tagFor")(function* (input: ProxyUsageTagInput) {
    const { baseUrl } = input;
    if (baseUrl === undefined || baseUrl.trim().length === 0) return null;
    const hubs = (yield* enabledHubs).filter((hub) => servedByHub(baseUrl, hub.config.url));
    if (hubs.length === 0) return null;
    const check = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const current = yield* Ref.get(health);
      const states = hubs.map((hub) => {
        const entry = current.get(healthKey(hub));
        return entry !== undefined && nowMs - entry.checkedAtMs < FRESH_FOR_MS[entry.state]
          ? entry.state
          : undefined;
      });
      return { answering: hubs.find((_, index) => states[index] === "answering"), states };
    });
    let state = yield* check;
    if (state.answering === undefined && state.states.includes(undefined)) {
      // The tag is fixed for the process's lifetime, so a launch waits briefly for the check.
      yield* sync.pipe(Effect.timeout("3 seconds"), Effect.ignore);
      state = yield* check;
    }
    if (state.answering === undefined) return null;
    const tag = proxyUsageTag({
      environmentId: yield* environment.getEnvironmentId,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      threadId: input.threadId,
    });
    return tag === null ? null : { tag, sourceId: state.answering.sourceId };
  });

  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changes,
    Stream.runForEach(() => sync),
    Effect.forkScoped,
  );
  yield* Effect.forever(Effect.sleep(IMPORT_INTERVAL).pipe(Effect.andThen(sync))).pipe(
    Effect.forkScoped,
  );
  yield* sync.pipe(Effect.forkScoped);

  return ProxyUsageLedger.of({ sync, importAfter, read, tagFor, observe });
});

export const layer = Layer.effect(ProxyUsageLedger, make).pipe(
  Layer.provide(ProxyUsageRequests.layer),
  Layer.provide(SecretResolverLayer.layer),
);

/** What provider adapters read when they are built; by default nothing is tagged. */
export class ProxyUsageTagging extends Context.Reference<ProxyUsageTaggingService>(
  "t3/usage/ProxyUsageTagging",
  {
    defaultValue: () => ({ tagFor: () => Effect.succeed(null), observe: () => {} }),
  },
) {}

export const layerTagging = Layer.effect(
  ProxyUsageTagging,
  Effect.gen(function* () {
    const ledger = yield* ProxyUsageLedger;
    return { tagFor: ledger.tagFor, observe: ledger.observe };
  }),
);
