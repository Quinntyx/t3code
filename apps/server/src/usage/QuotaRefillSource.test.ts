import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EventBusError,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "../bots/BotDatabase.ts";
import * as EventBusService from "../bots/EventBusService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import {
  buildQuotaForecast,
  make as makeQuotaRefillSource,
  observeLimitReport,
  quotaRefillSourceId,
  quotaResumeListenerId,
  reconcileProviderAccountIdentity,
  selectBlockingQuotaWindow,
} from "./QuotaRefillSource.ts";
import { matchesEventFilters } from "../bots/BotPrompts.ts";

const NOW_ISO = "2026-12-05T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_ID = ProviderInstanceId.make("codex");
const HUB_ORIGIN = "http://hub.example:8317";
const HUB_SOURCE_ID = UsageLimitSourceId.make("hub");

function makeWindow(overrides: Partial<ServerProviderUsageLimits["windows"][number]> = {}) {
  return {
    id: "primary",
    kind: "session" as const,
    label: "5-hour window",
    usedPercent: 100,
    resetsAt: "2026-12-05T14:00:00.000Z",
    ...overrides,
  };
}

describe("QuotaRefillSource helpers", () => {
  it("detects quota refill when an exhausted window drops below 100% or advances resetsAt", () => {
    const prev: ServerProviderUsageLimits = {
      checkedAt: NOW_ISO,
      windows: [makeWindow({ usedPercent: 100, resetsAt: "2026-12-05T14:00:00.000Z" })],
    };
    const stillExhausted: ServerProviderUsageLimits = {
      checkedAt: "2026-12-05T12:30:00.000Z",
      windows: [makeWindow({ usedPercent: 100, resetsAt: "2026-12-05T14:00:00.000Z" })],
    };
    const unchanged = observeLimitReport(
      new Map([[CLAUDE_ID, prev]]),
      new Map([[CLAUDE_ID, stillExhausted]]),
      Date.parse("2026-12-05T12:30:00.000Z"),
    );
    expect(unchanged.observedWindows.size).toBe(0);
    expect(unchanged.spentWindows.get(CLAUDE_ID)).toEqual(["primary"]);

    const refilled: ServerProviderUsageLimits = {
      checkedAt: "2026-12-05T14:01:00.000Z",
      windows: [makeWindow({ usedPercent: 5, resetsAt: "2026-12-05T19:00:00.000Z" })],
    };
    const observed = observeLimitReport(
      new Map([[CLAUDE_ID, prev]]),
      new Map([[CLAUDE_ID, refilled]]),
      Date.parse("2026-12-05T14:01:00.000Z"),
    );
    expect(observed.observedWindows.get(CLAUDE_ID)).toEqual(["primary"]);
    expect(observed.limits.get(CLAUDE_ID)).toEqual(refilled);
  });

  it("treats account identity switches as a refill baseline break", () => {
    const prevLimits: ServerProviderUsageLimits = {
      checkedAt: NOW_ISO,
      windows: [makeWindow()],
    };
    const reported: ServerProviderUsageLimits = {
      checkedAt: "2026-12-05T12:10:00.000Z",
      windows: [makeWindow({ usedPercent: 10 })],
    };
    const switched = reconcileProviderAccountIdentity({
      prevLimits,
      prevId: { email: "a@example.com" },
      reported,
      nextId: { email: "b@example.com" },
    });
    expect(switched.keepBaseline).toBe(false);
    expect(switched.switched).toBe(true);
    expect(switched.effectiveId).toEqual({ email: "b@example.com" });

    const same = reconcileProviderAccountIdentity({
      prevLimits,
      prevId: { email: "a@example.com" },
      reported,
      nextId: { email: "a@example.com" },
    });
    expect(same.keepBaseline).toBe(true);
    expect(same.switched).toBe(false);
  });

  it("builds sorted forecast entries and earliest nextFireAt from provider usage windows", () => {
    const provider: Pick<ServerProvider, "driver" | "auth" | "usageLimits" | "usageRoutes"> = {
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: NOW_ISO,
        windows: [
          makeWindow({
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 80,
            resetsAt: "2026-12-08T00:00:00.000Z",
          }),
          makeWindow({
            id: "five-hour",
            kind: "session",
            label: "5-hour",
            usedPercent: 100,
            resetsAt: "2026-12-05T13:30:00.000Z",
          }),
          makeWindow({
            id: "expired",
            kind: "other",
            label: "Past",
            usedPercent: 50,
            resetsAt: "2026-12-05T11:00:00.000Z",
          }),
        ],
      },
      usageRoutes: [],
    };
    const result = buildQuotaForecast(
      provider,
      [] as ReadonlyArray<UsageLimitSourceSnapshot>,
      NOW_MS,
    );
    expect(result.nextFireAt).toBe("2026-12-05T13:30:00.000Z");
    expect(result.forecast).toHaveLength(2);
    expect(result.forecast[0]).toMatchObject({
      eventType: "quota.refilled",
      expectedAt: "2026-12-05T13:30:00.000Z",
      confidence: "exact",
    });
    expect(result.forecast[1]).toMatchObject({
      eventType: "quota.refilled",
      expectedAt: "2026-12-08T00:00:00.000Z",
      confidence: "exact",
    });
  });

  it("produces deterministic IDs for quota refill sources and resume listeners", () => {
    expect(quotaRefillSourceId(CLAUDE_ID)).toBe("evtsrc:quota_refill:claudeAgent");
    expect(quotaResumeListenerId(ThreadId.make("thread-1"))).toBe("evtlis:quota_resume:thread-1");
  });

  it("selects the latest-resetting spent window and matches array windowIds accurately without false wakes", () => {
    const fiveHour = makeWindow({
      id: "five-hour",
      kind: "session",
      usedPercent: 100,
      resetsAt: "2026-12-05T14:00:00.000Z",
    });
    const weekly = makeWindow({
      id: "weekly",
      kind: "weekly",
      usedPercent: 100,
      resetsAt: "2026-12-08T00:00:00.000Z",
    });
    const blocking = selectBlockingQuotaWindow([fiveHour, weekly], null, NOW_MS);
    expect(blocking?.id).toBe("weekly");

    const filters = [{ fieldPath: "windowIds", equals: blocking!.id }];
    // 5h window refilling must NOT wake a thread blocked on the weekly window.
    expect(matchesEventFilters({ windowIds: ["five-hour"] }, filters)).toBe(false);
    // Weekly window refilling DOES wake it.
    expect(matchesEventFilters({ windowIds: ["five-hour", "weekly"] }, filters)).toBe(true);

    // Partial report omitting a previously spent weekly window even past its old resetsAt
    // carries the spent window forward so it is never falsely classified as refilled.
    const prevBoth: ServerProviderUsageLimits = {
      checkedAt: NOW_ISO,
      windows: [
        makeWindow({ id: "five-hour", usedPercent: 100, resetsAt: "2026-12-05T13:00:00.000Z" }),
        makeWindow({
          id: "weekly",
          kind: "weekly",
          usedPercent: 100,
          resetsAt: "2026-12-05T13:00:00.000Z",
        }),
      ],
    };
    const partialAfterExpiry: ServerProviderUsageLimits = {
      checkedAt: "2026-12-05T14:00:00.000Z",
      windows: [
        makeWindow({ id: "five-hour", usedPercent: 10, resetsAt: "2026-12-05T18:00:00.000Z" }),
      ],
    };
    const partialObs = observeLimitReport(
      new Map([[CLAUDE_ID, prevBoth]]),
      new Map([[CLAUDE_ID, partialAfterExpiry]]),
      Date.parse("2026-12-05T14:00:00.000Z"),
    );
    expect(partialObs.observedWindows.get(CLAUDE_ID)).toEqual(["five-hour"]);
    expect(partialObs.spentWindows.get(CLAUDE_ID)).toEqual(["weekly"]);
  });
});

function makeServerProvider(usageLimits: ServerProviderUsageLimits | undefined): ServerProvider {
  return {
    instanceId: CLAUDE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated", accountEmail: "dev@example.com" },
    checkedAt: NOW_ISO,
    models: [],
    slashCommands: [],
    skills: [],
    usageRoutes: [],
    ...(usageLimits !== undefined ? { usageLimits } : {}),
  } as unknown as ServerProvider;
}

function quotaRecoveryLayer(
  providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>,
  nowDt: DateTime.Utc,
  failures: ReadonlyArray<{
    threadId: ThreadId;
    runId: RunId;
    resetAt?: string | null;
  }>,
  startup = true,
) {
  const mockThreadManagement = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadRecords: (threadId) => {
      const failure = failures.find((item) => item.threadId === threadId);
      if (!failure) return Effect.die(`Unexpected quota lookup: ${threadId}`);
      const { runId, resetAt } = failure;
      return Effect.succeed({
        thread: {
          id: threadId,
          providerInstanceId: CLAUDE_ID,
          deletedAt: null,
          archivedAt: null,
          settledOverride: null,
          runtimeMode: startup ? "auto" : "full-access",
          interactionMode: "default" as const,
          lineage: { parentThreadId: null },
          activeProviderThreadId: null,
          pullRequests: [],
          awaitedEventListeners: [],
          awaitedEventListenerIds: [],
        },
        runs: [
          {
            id: runId,
            ordinal: 1,
            rootNodeId: null,
            status: "failed" as const,
            providerInstanceId: CLAUDE_ID,
            modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4" },
            startedAt: nowDt,
            requestedAt: nowDt,
            completedAt: nowDt,
          },
        ],
        turnItems: [
          {
            id: `item:${runId}`,
            runId,
            nodeId: null,
            ordinal: 1,
            threadId,
            type: "error" as const,
            status: "failed" as const,
            updatedAt: nowDt,
            failure: {
              class: "usage_limit" as const,
              message: "Rate limit exceeded",
              ...(resetAt === undefined ? {} : { resetAt }),
            },
          },
        ],
        runtimeRequests: [],
        providerThreads: [],
      } as never);
    },
    dispatch: () => Effect.succeed({ sequence: 1 } as never),
  });
  const baseBusLayer = EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(mockThreadManagement),
  );
  return Layer.mergeAll(
    baseBusLayer,
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.empty,
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
    Layer.succeed(UsageLimitSources.UsageLimitSources, {
      current: Effect.succeed([]),
      streamChanges: Stream.empty,
    } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getUsageLimitFailuresWithoutReset: () => Effect.succeed([]),
      getShellSnapshot: () =>
        Effect.succeed({
          threads: startup
            ? failures.map(({ threadId }) => ({
                id: threadId,
                status: "failed",
                archivedAt: null,
                settledAt: null,
                deletedAt: null,
              }))
            : [],
        }),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    mockThreadManagement,
    Layer.succeed(Orchestrator.OrchestratorV2, {
      streamDomainEvents: Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2["Service"]),
    Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.succeed({ autoResumeLimitedThreads: true }),
    } as unknown as ServerSettings.ServerSettingsService["Service"]),
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      {} as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
    ),
    Layer.succeed(EventSink.EventSinkV2, {} as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(IdAllocator.IdAllocatorV2, {} as unknown as IdAllocator.IdAllocatorV2["Service"]),
  );
}
function makeHubCodexProvider(): ServerProvider {
  return {
    instanceId: CODEX_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated", endpoint: `${HUB_ORIGIN}/v1` },
    checkedAt: NOW_ISO,
    models: [],
    slashCommands: [],
    skills: [],
    usageRoutes: [],
    usageLimits: {
      checkedAt: NOW_ISO,
      windows: [],
      unavailable: { reason: "unsupported" },
    },
  } as unknown as ServerProvider;
}

function hubCodexWindow(id: "primary" | "secondary", usedPercent: number, resetsAt: string) {
  return makeWindow({
    id,
    kind: id === "primary" ? "session" : "weekly",
    label: id === "primary" ? "Session" : "Weekly",
    usedPercent,
    resetsAt,
  });
}

function makeHubSource(
  accounts: ReadonlyArray<{
    readonly id: string;
    readonly windows: ReadonlyArray<ServerProviderUsageLimits["windows"][number]>;
  }>,
  checkedAt = NOW_ISO,
): UsageLimitSourceSnapshot {
  return {
    id: HUB_SOURCE_ID,
    kind: "cliproxy",
    label: "Hub",
    origin: HUB_ORIGIN,
    endpoint: HUB_ORIGIN,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: ProviderDriverKind.make("codex"),
      email: `${account.id}@example.com`,
      models: ["gpt-6.3-astra"],
      usageLimits: { checkedAt, windows: [...account.windows] },
    })),
  };
}

function hubQuotaLayer(
  providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>,
  sourcesRef: Ref.Ref<ReadonlyArray<UsageLimitSourceSnapshot>>,
  failure?: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly resetAt?: string | null;
  },
) {
  const nowDt = DateTime.makeUnsafe(Date.parse(NOW_ISO)) as DateTime.Utc;
  const mockThreadManagement = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadRecords: (threadId) => {
      if (failure === undefined || failure.threadId !== threadId) {
        return Effect.succeed({
          thread: {
            id: threadId,
            providerInstanceId: CODEX_ID,
            deletedAt: null,
            archivedAt: null,
            settledOverride: null,
            runtimeMode: "full-access",
            interactionMode: "default" as const,
            lineage: { parentThreadId: null },
            activeProviderThreadId: null,
            pullRequests: [],
            awaitedEventListeners: [],
            awaitedEventListenerIds: [],
          },
          runs: [],
          turnItems: [],
          runtimeRequests: [],
          providerThreads: [],
        } as never);
      }
      const { runId, resetAt } = failure;
      return Effect.succeed({
        thread: {
          id: threadId,
          providerInstanceId: CODEX_ID,
          deletedAt: null,
          archivedAt: null,
          settledOverride: null,
          runtimeMode: "full-access",
          interactionMode: "default" as const,
          lineage: { parentThreadId: null },
          activeProviderThreadId: null,
          pullRequests: [],
          awaitedEventListeners: [],
          awaitedEventListenerIds: [],
        },
        runs: [
          {
            id: runId,
            ordinal: 1,
            rootNodeId: null,
            status: "failed" as const,
            providerInstanceId: CODEX_ID,
            modelSelection: { instanceId: CODEX_ID, model: "gpt-6.3-astra" },
            startedAt: nowDt,
            requestedAt: nowDt,
            completedAt: nowDt,
          },
        ],
        turnItems: [
          {
            id: `item:${runId}`,
            runId,
            nodeId: null,
            ordinal: 1,
            threadId,
            type: "error" as const,
            status: "failed" as const,
            updatedAt: nowDt,
            failure: {
              class: "usage_limit" as const,
              message: "Rate limit exceeded",
              ...(resetAt === undefined ? {} : { resetAt }),
            },
          },
        ],
        runtimeRequests: [],
        providerThreads: [],
      } as never);
    },
    dispatch: () => Effect.succeed({ sequence: 1 } as never),
  });
  const baseBusLayer = EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(mockThreadManagement),
  );
  return Layer.mergeAll(
    baseBusLayer,
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.empty,
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
    Layer.succeed(UsageLimitSources.UsageLimitSources, {
      current: Ref.get(sourcesRef),
      streamChanges: Stream.empty,
      refresh: Effect.void,
    } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getUsageLimitFailuresWithoutReset: () => Effect.succeed([]),
      getShellSnapshot: () => Effect.succeed({ threads: [] }),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    mockThreadManagement,
    Layer.succeed(Orchestrator.OrchestratorV2, {
      streamDomainEvents: Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2["Service"]),
    Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.succeed({ autoResumeLimitedThreads: true }),
    } as unknown as ServerSettings.ServerSettingsService["Service"]),
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      {} as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
    ),
    Layer.succeed(EventSink.EventSinkV2, {} as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(IdAllocator.IdAllocatorV2, {} as unknown as IdAllocator.IdAllocatorV2["Service"]),
  );
}

describe("QuotaRefillSource service invariants", () => {
  it.effect(
    "does not early-resume on a partial post-restart reading omitting the blocked window, resumes on positive evidence, preserves baseline on failed publish, and serializes concurrent syncs",
    () =>
      Effect.gen(function* () {
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          // Partial reading: includes only 5-hour window (unspent), OMITS the blocked 'weekly' window!
          makeServerProvider({
            checkedAt: NOW_ISO,
            windows: [
              makeWindow({
                id: "five-hour",
                kind: "session",
                usedPercent: 10,
                resetsAt: "2026-12-05T14:00:00.000Z",
              }),
            ],
          }),
        ]);
        const failNextEmitRef = yield* Ref.make(false);

        const baseBusLayer = EventBusService.layer.pipe(
          Layer.provideMerge(BotDatabase.layerMemory),
          Layer.provide(NodeCrypto.layer),
        );
        const stubDeps = Layer.mergeAll(
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Ref.get(providersRef),
            streamChanges: Stream.empty,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(UsageLimitSources.UsageLimitSources, {
            current: Effect.succeed([] as ReadonlyArray<UsageLimitSourceSnapshot>),
            streamChanges: Stream.empty,
          } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
          Layer.succeed(
            ProjectionStore.ProjectionStoreV2,
            {} as unknown as ProjectionStore.ProjectionStoreV2["Service"],
          ),
          Layer.succeed(
            ThreadManagement.ThreadManagementService,
            {} as unknown as ThreadManagement.ThreadManagementService["Service"],
          ),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.empty,
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(
            ServerSettings.ServerSettingsService,
            {} as unknown as ServerSettings.ServerSettingsService["Service"],
          ),
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {} as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
          ),
          Layer.succeed(EventSink.EventSinkV2, {} as unknown as EventSink.EventSinkV2["Service"]),
          Layer.succeed(
            IdAllocator.IdAllocatorV2,
            {} as unknown as IdAllocator.IdAllocatorV2["Service"],
          ),
        );

        yield* Effect.gen(function* () {
          const realBus = yield* EventBusService.EventBusService;
          const emittedEvents: Array<{
            readonly eventType: string;
            readonly windowIds: ReadonlyArray<string>;
          }> = [];
          yield* realBus.registerActionExecutor(({ event }) =>
            Effect.sync(() => {
              const windowIds = Array.isArray(event.payload.windowIds)
                ? (event.payload.windowIds as ReadonlyArray<string>)
                : [];
              emittedEvents.push({ eventType: event.eventType, windowIds });
              return "handled" as const;
            }),
          );

          // Pre-seed the quota_refill source and persisted quota_resume listener waiting on 'weekly'.
          const sourceId = quotaRefillSourceId(CLAUDE_ID);
          yield* realBus.syncSystemSource({
            id: sourceId,
            name: "Claude quota refill",
            icon: "gauge",
            enabled: true,
            scope: { kind: "global" },
            config: { kind: "quota_refill", providerInstanceId: CLAUDE_ID },
            defaultUrgency: 3,
            nextFireAt: null,
          });
          const blockedThread = ThreadId.make("thread:quota-restart");
          yield* realBus.upsertListener(
            {
              id: quotaResumeListenerId(blockedThread),
              name: "Resume on weekly refill",
              enabled: true,
              once: true,
              awaitMode: "snoozed",
              blocking: true,
              owner: { kind: "thread", threadId: blockedThread },
              scope: { kind: "global" },
              sourceId,
              eventTypePattern: "quota.refilled",
              filters: [{ fieldPath: "windowIds", equals: "weekly" }],
              action: { kind: "thread_wake", threadId: blockedThread },
            },
            { systemKind: "quota_resume", authority: { kind: "system" } },
          );
          // Also add a second snoozed thread waiting on 'monthly' (also absent on initial boot)
          // to verify per-window startup recovery recovers it when 'monthly' first appears unspent.
          const monthlyThread = ThreadId.make("thread:quota-monthly-recovery");
          yield* realBus.upsertListener(
            {
              id: quotaResumeListenerId(monthlyThread),
              name: "Resume after monthly quota refill",
              enabled: true,
              once: true,
              awaitMode: "snoozed",
              blocking: true,
              owner: { kind: "thread", threadId: monthlyThread },
              scope: { kind: "global" },
              sourceId,
              eventTypePattern: "quota.refilled",
              filters: [{ fieldPath: "windowIds", equals: "monthly" }],
              action: { kind: "thread_wake", threadId: monthlyThread },
            },
            { systemKind: "quota_resume", authority: { kind: "system" } },
          );
          // Also add a recurring observer on quota.refilled to count total publications cleanly.
          yield* realBus.upsertListener(
            {
              name: "Quota observer",
              enabled: true,
              once: false,
              owner: { kind: "global" },
              scope: { kind: "global" },
              sourceId,
              eventTypePattern: "quota.refilled",
              filters: [],
              action: { kind: "spawn_thread", promptTemplate: "Observed" },
            },
            { authority: { kind: "user" } },
          );

          const wrappedBus: EventBusService.EventBusService["Service"] = {
            ...realBus,
            emit: (input, origin) =>
              Effect.gen(function* () {
                const shouldFail = yield* Ref.getAndSet(failNextEmitRef, false);
                if (shouldFail) {
                  return yield* new EventBusError({ message: "simulated SQLite busy" });
                }
                return yield* realBus.emit(input, origin);
              }),
          };

          // 1. Initial boot with partial reading (only 'five-hour', missing 'weekly') must NOT
          // falsely trigger startup recovery for the listener waiting on 'weekly'!
          const worker = yield* makeQuotaRefillSource.pipe(
            Effect.provideService(EventBusService.EventBusService, wrappedBus),
          );
          expect(emittedEvents).toHaveLength(0);
          const stillSnoozed = (yield* realBus.snapshot({
            threadId: blockedThread,
          })).listeners.find((l) => l.id === quotaResumeListenerId(blockedThread));
          expect(stillSnoozed?.enabled).toBe(true);

          // 2. Now observe 'weekly' as spent, then refill it while simulating an append failure:
          // observation state MUST NOT advance, so the next refreshAll publishes the refill!
          yield* Ref.set(providersRef, [
            makeServerProvider({
              checkedAt: "2026-12-05T12:10:00.000Z",
              windows: [
                makeWindow({
                  id: "weekly",
                  kind: "weekly",
                  usedPercent: 100,
                  resetsAt: "2026-12-08T00:00:00.000Z",
                }),
              ],
            }),
          ]);
          yield* worker.refreshAll;
          expect(emittedEvents).toHaveLength(0);

          // Refill arrives while emit fails once.
          yield* Ref.set(providersRef, [
            makeServerProvider({
              checkedAt: "2026-12-08T00:01:00.000Z",
              windows: [
                makeWindow({
                  id: "weekly",
                  kind: "weekly",
                  usedPercent: 0,
                  resetsAt: "2026-12-15T00:00:00.000Z",
                }),
              ],
            }),
          ]);
          yield* Ref.set(failNextEmitRef, true);
          yield* worker.refreshAll;
          expect(emittedEvents).toHaveLength(0);

          // Next concurrent pair of refreshAll calls is serialized by syncPermit:
          // retries the failed refill and emits quota.refilled ONCE (waking both listeners once).
          yield* Effect.all([worker.refreshAll, worker.refreshAll], {
            concurrency: "unbounded",
          });
          expect(emittedEvents.filter((e) => e.windowIds.includes("weekly"))).toHaveLength(2);
          const afterResume = (yield* realBus.snapshot({ threadId: blockedThread })).listeners.find(
            (l) => l.id === quotaResumeListenerId(blockedThread),
          );
          expect(afterResume?.enabled).toBe(false);

          // 3. Later reading introduces 'monthly' for the first time (already unspent):
          // per-window startup recovery MUST still emit quota.refilled for 'monthly' and wake it!
          yield* Ref.set(providersRef, [
            makeServerProvider({
              checkedAt: "2026-12-08T00:05:00.000Z",
              windows: [
                makeWindow({
                  id: "weekly",
                  kind: "weekly",
                  usedPercent: 0,
                  resetsAt: "2026-12-15T00:00:00.000Z",
                }),
                makeWindow({
                  id: "monthly",
                  kind: "monthly",
                  usedPercent: 10,
                  resetsAt: "2027-01-01T00:00:00.000Z",
                }),
              ],
            }),
          ]);
          yield* worker.refreshAll;
          const afterMonthlyResume = (yield* realBus.snapshot({
            threadId: monthlyThread,
          })).listeners.find((l) => l.id === quotaResumeListenerId(monthlyThread));
          expect(afterMonthlyResume?.enabled).toBe(false);
        }).pipe(Effect.provide(Layer.mergeAll(baseBusLayer, stubDeps)));
      }),
  );

  it.effect(
    "isolates per-window refill recovery across windows and uses exact resetAt timer when Usage window is unspent",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nowDt = yield* DateTime.now;
          const nowIso = DateTime.formatIso(nowDt);
          const soonResetIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.minutes(5)));
          const farResetIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(4)));
          const weeklyResetIso = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.days(3)));

          const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            makeServerProvider({
              checkedAt: nowIso,
              windows: [
                makeWindow({
                  id: "session",
                  kind: "session",
                  usedPercent: 100,
                  resetsAt: farResetIso,
                }),
                makeWindow({
                  id: "weekly",
                  kind: "weekly",
                  usedPercent: 95,
                  resetsAt: weeklyResetIso,
                }),
              ],
            }),
          ]);

          const weeklyThread = ThreadId.make("thread:quota-weekly-iso");
          const burstThread = ThreadId.make("thread:quota-burst-reset");
          const recovery = quotaRecoveryLayer(
            providersRef,
            nowDt,
            [
              { threadId: weeklyThread, runId: RunId.make("run:weekly-1") },
              { threadId: burstThread, runId: RunId.make("run:burst-1"), resetAt: soonResetIso },
            ],
            false,
          );
          yield* Effect.gen(function* () {
            const realBus = yield* EventBusService.EventBusService;
            const wokeThreads: Array<string> = [];
            yield* realBus.registerActionExecutor(({ listener }) =>
              Effect.sync(() => {
                if (listener.action.kind === "thread_wake") {
                  wokeThreads.push(listener.action.threadId);
                }
                return "handled" as const;
              }),
            );

            const worker = yield* makeQuotaRefillSource;

            // 1. Refill ONLY the 'session' window (leaving 'weekly' unspent at 95% with no refill).
            yield* Ref.set(providersRef, [
              makeServerProvider({
                checkedAt: nowIso,
                windows: [
                  makeWindow({
                    id: "session",
                    kind: "session",
                    usedPercent: 0,
                    resetsAt: farResetIso,
                  }),
                  makeWindow({
                    id: "weekly",
                    kind: "weekly",
                    usedPercent: 95,
                    resetsAt: weeklyResetIso,
                  }),
                ],
              }),
            ]);
            yield* worker.refreshAll;

            // Now a thread fails with ONLY 'weekly' left (e.g. session dropped out of modelWindows or weekly is selected):
            // Refilling 'session' MUST NOT trigger arm-vs-refill false wake on a 'weekly'-blocked thread!
            yield* Ref.set(providersRef, [
              makeServerProvider({
                checkedAt: nowIso,
                windows: [
                  makeWindow({
                    id: "weekly",
                    kind: "weekly",
                    usedPercent: 95,
                    resetsAt: weeklyResetIso,
                  }),
                ],
              }),
            ]);
            yield* worker.handleUsageLimitThread(weeklyThread);
            expect(wokeThreads).toEqual([]);
            const weeklyListener = yield* realBus.getListener(quotaResumeListenerId(weeklyThread));
            expect(weeklyListener?.enabled).toBe(true);
            expect(weeklyListener?.filters).toEqual([{ fieldPath: "windowIds", equals: "weekly" }]);

            // 2. A thread hits a short burst limit (`resetAt` = +5m) while the Usage window is unspent (95%).
            // It MUST arm a thread-scoped one-shot timer at `resetAt` (Case 2) and wake cleanly at +5m!
            yield* worker.handleUsageLimitThread(burstThread);
            const burstListener = yield* realBus.getListener(quotaResumeListenerId(burstThread));
            expect(burstListener?.enabled).toBe(true);
            expect(burstListener?.scope).toEqual({ kind: "thread", threadId: burstThread });
            expect(wokeThreads).toEqual([]);

            yield* TestClock.adjust(Duration.minutes(6));
            yield* realBus.runDueWork();
            expect(wokeThreads).toEqual([burstThread]);
          }).pipe(Effect.provide(recovery));
        }),
      ),
  );

  it.effect(
    "recovers already-failed usage_limit threads on startup when a crash occurred before live arming",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nowDt = yield* DateTime.now;
          const soonResetIso = DateTime.formatIso(
            DateTime.addDuration(nowDt, Duration.minutes(10)),
          );
          const recoveredThread = ThreadId.make("thread:quota-startup-recover");
          const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            makeServerProvider({
              checkedAt: DateTime.formatIso(nowDt),
              windows: [],
            }),
          ]);
          const recovery = quotaRecoveryLayer(providersRef, nowDt, [
            {
              threadId: recoveredThread,
              runId: RunId.make("run:startup-1"),
              resetAt: soonResetIso,
            },
          ]);
          yield* Effect.gen(function* () {
            const realBus = yield* EventBusService.EventBusService;
            // Startup alone (with Stream.empty domain events) must arm the failed thread!
            const worker = yield* makeQuotaRefillSource;
            yield* worker.recoveryDone;
            const armed = yield* realBus.getListener(quotaResumeListenerId(recoveredThread));
            expect(armed?.enabled).toBe(true);
            expect(armed?.awaitMode).toBe("snoozed");
            expect(armed?.blocking).toBe(true);
          }).pipe(Effect.provide(recovery));
        }),
      ),
  );

  it.effect(
    "does not snooze on a 0%-used window when the usage_limit error has no valid future resetAt",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nowDt = yield* DateTime.now;
          const zeroPctThread = ThreadId.make("thread:quota-zero-pct");
          const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            makeServerProvider({
              checkedAt: DateTime.formatIso(nowDt),
              windows: [
                makeWindow({
                  id: "five-hour",
                  usedPercent: 0,
                  resetsAt: DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(4))),
                }),
              ],
            }),
          ]);
          const recovery = quotaRecoveryLayer(providersRef, nowDt, [
            { threadId: zeroPctThread, runId: RunId.make("run:zero-1"), resetAt: null },
          ]);
          yield* Effect.gen(function* () {
            const realBus = yield* EventBusService.EventBusService;
            const worker = yield* makeQuotaRefillSource;
            yield* worker.recoveryDone;
            const armed = yield* realBus.getListener(quotaResumeListenerId(zeroPctThread));
            expect(armed).toBeNull();
          }).pipe(Effect.provide(recovery));
        }),
      ),
  );

  it.effect("keeps an unspent quota window armed across restart and respects opt-out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nowDt = yield* DateTime.now;
        const unspentThread = ThreadId.make("thread:quota-unspent-restart");
        const unspentResetsAt = DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(3)));
        const unspentProvidersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeServerProvider({
            checkedAt: DateTime.formatIso(nowDt),
            windows: [
              makeWindow({
                id: "five-hour",
                usedPercent: 45,
                resetsAt: unspentResetsAt,
              }),
            ],
          }),
        ]);
        const unspent = quotaRecoveryLayer(unspentProvidersRef, nowDt, [
          { threadId: unspentThread, runId: RunId.make("run:unspent-1"), resetAt: null },
        ]);
        yield* Effect.gen(function* () {
          const realBus = yield* EventBusService.EventBusService;
          // Boot 1 arms the unspent-window listener and persists its 45% baseline.
          const worker1 = yield* makeQuotaRefillSource;
          yield* worker1.recoveryDone;
          const armed = yield* realBus.getListener(quotaResumeListenerId(unspentThread));
          expect(armed?.enabled).toBe(true);
          // Boot 2 (simulated server restart with same 45% window) must NOT emit quota.refilled!
          const worker2 = yield* makeQuotaRefillSource;
          yield* worker2.recoveryDone;
          const stillArmed = yield* realBus.getListener(quotaResumeListenerId(unspentThread));
          expect(stillArmed?.enabled).toBe(true);
          // User deletes/dismisses the quota_resume listener; Boot 3 must respect opt-out and NOT re-arm the same failed runId!
          yield* realBus.deleteListener(
            { listenerId: quotaResumeListenerId(unspentThread) },
            { authority: { kind: "user" } },
          );
          const worker3 = yield* makeQuotaRefillSource;
          yield* worker3.recoveryDone;
          const afterOptOut = yield* realBus.getListener(quotaResumeListenerId(unspentThread));
          expect(afterOptOut).toBeNull();

          // Case 2 conditional syncSystemSource (onlyIf: existing === null) preserves an existing
          // live quota_refill source's nextFireAt and forecast without clobbering it.
          const liveQuotaSourceId = quotaRefillSourceId(CLAUDE_ID);
          const beforeCase2 = yield* realBus.getSource(liveQuotaSourceId);
          expect(beforeCase2?.nextFireAt).not.toBeNull();
          expect(beforeCase2?.forecast?.length ?? 0).toBeGreaterThan(0);
          yield* realBus.syncSystemSource({
            id: liveQuotaSourceId,
            name: "Claude quota refill",
            icon: "gauge",
            enabled: true,
            scope: { kind: "global" },
            config: { kind: "quota_refill", providerInstanceId: CLAUDE_ID },
            defaultUrgency: 3,
            nextFireAt: null,
            onlyIf: (existing) => existing === null,
          });
          const afterCase2 = yield* realBus.getSource(liveQuotaSourceId);
          expect(afterCase2?.nextFireAt).toBe(beforeCase2?.nextFireAt);
          expect(afterCase2?.forecast).toEqual(beforeCase2?.forecast);

          // Transitioning a window to spent (100%) clears any stale unspentArmBaselines entry so
          // a later restart after refill recovers cleanly instead of comparing against the old cycle.
          const runtimeBeforeSpent = yield* realBus.getSourceRuntimeState(liveQuotaSourceId);
          expect(runtimeBeforeSpent).toContain("five-hour");
          yield* Ref.set(unspentProvidersRef, [
            makeServerProvider({
              checkedAt: DateTime.formatIso(DateTime.addDuration(nowDt, Duration.minutes(1))),
              windows: [
                makeWindow({
                  id: "five-hour",
                  usedPercent: 100,
                  resetsAt: unspentResetsAt,
                }),
              ],
            }),
          ]);
          yield* worker3.refreshAll;
          const runtimeAfterSpent = yield* realBus.getSourceRuntimeState(liveQuotaSourceId);
          expect(runtimeAfterSpent).not.toContain('"five-hour"');
        }).pipe(Effect.provide(unspent));
      }),
    ),
  );

  it.effect("fires quota.refilled when the first routed hub account becomes usable", () =>
    Effect.gen(function* () {
      const nowDt = yield* DateTime.now;
      const plusHours = (hours: number) =>
        DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(hours)));
      const nowIso = DateTime.formatIso(nowDt);
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([makeHubCodexProvider()]);
      const sourcesRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([
        makeHubSource(
          [
            {
              id: "account-a",
              windows: [
                hubCodexWindow("primary", 100, plusHours(1)),
                hubCodexWindow("secondary", 10, plusHours(48)),
              ],
            },
            {
              id: "account-b",
              windows: [
                hubCodexWindow("primary", 100, plusHours(2)),
                hubCodexWindow("secondary", 10, plusHours(48)),
              ],
            },
            {
              id: "account-c",
              windows: [
                hubCodexWindow("primary", 100, plusHours(3)),
                hubCodexWindow("secondary", 10, plusHours(48)),
              ],
            },
          ],
          nowIso,
        ),
      ]);
      const layer = hubQuotaLayer(providersRef, sourcesRef);
      yield* Effect.gen(function* () {
        const realBus = yield* EventBusService.EventBusService;
        const woke: Array<string> = [];
        yield* realBus.registerActionExecutor(({ listener }) =>
          Effect.sync(() => {
            if (listener.action.kind === "thread_wake") {
              woke.push(listener.action.threadId);
            }
            return "handled" as const;
          }),
        );
        const sourceId = quotaRefillSourceId(CODEX_ID);
        const threadId = ThreadId.make("thread:hub-pool");
        const worker = yield* makeQuotaRefillSource;
        yield* realBus.upsertListener(
          {
            id: quotaResumeListenerId(threadId),
            name: "Resume on hub quota refill",
            enabled: true,
            once: true,
            awaitMode: "snoozed",
            blocking: true,
            owner: { kind: "thread", threadId },
            scope: { kind: "global" },
            sourceId,
            eventTypePattern: "quota.refilled",
            filters: [],
            action: { kind: "thread_wake", threadId },
          },
          { systemKind: "quota_resume", authority: { kind: "system" } },
        );

        const source = yield* realBus.getSource(sourceId);
        expect(source?.enabled).toBe(true);
        expect(source?.nextFireAt).toBe(plusHours(1));
        expect(woke).toEqual([]);

        // A short window reset on an account whose weekly window is still spent is not usable quota.
        yield* Ref.set(sourcesRef, [
          makeHubSource(
            [
              {
                id: "account-a",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(1)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
              {
                id: "account-b",
                windows: [
                  hubCodexWindow("primary", 0, plusHours(5)),
                  hubCodexWindow("secondary", 100, plusHours(10)),
                ],
              },
              {
                id: "account-c",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(3)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
            ],
            plusHours(1),
          ),
        ]);
        yield* worker.refreshAll;
        expect(woke).toEqual([]);

        // Account A becomes usable first; the pool must wake instead of waiting for account B/C.
        yield* Ref.set(sourcesRef, [
          makeHubSource(
            [
              {
                id: "account-a",
                windows: [
                  hubCodexWindow("primary", 0, plusHours(5)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
              {
                id: "account-b",
                windows: [
                  hubCodexWindow("primary", 0, plusHours(5)),
                  hubCodexWindow("secondary", 100, plusHours(10)),
                ],
              },
              {
                id: "account-c",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(3)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
            ],
            plusHours(2),
          ),
        ]);
        yield* worker.refreshAll;
        expect(woke).toEqual([threadId]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "arms a hub-routed limited thread at the earliest pooled account refill instead of one account cycle",
    () =>
      Effect.gen(function* () {
        const nowDt = yield* DateTime.now;
        const plusHours = (hours: number) =>
          DateTime.formatIso(DateTime.addDuration(nowDt, Duration.hours(hours)));
        const nowIso = DateTime.formatIso(nowDt);
        const threadId = ThreadId.make("thread:hub-limited");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeHubCodexProvider(),
        ]);
        const sourcesRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([
          makeHubSource(
            [
              {
                id: "account-a",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(1)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
              {
                id: "account-b",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(2)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
              {
                id: "account-c",
                windows: [
                  hubCodexWindow("primary", 100, plusHours(3)),
                  hubCodexWindow("secondary", 10, plusHours(48)),
                ],
              },
            ],
            nowIso,
          ),
        ]);
        const layer = hubQuotaLayer(providersRef, sourcesRef, {
          threadId,
          runId: RunId.make("run:hub-limited-1"),
          // Proxy error timestamp from a slower account's cycle; must not pin the resume timer.
          resetAt: plusHours(8),
        });
        yield* Effect.gen(function* () {
          const realBus = yield* EventBusService.EventBusService;
          const woke: Array<string> = [];
          yield* realBus.registerActionExecutor(({ listener }) =>
            Effect.sync(() => {
              if (listener.action.kind === "thread_wake") {
                woke.push(listener.action.threadId);
              }
              return "handled" as const;
            }),
          );
          const worker = yield* makeQuotaRefillSource;
          yield* worker.recoveryDone;
          yield* worker.handleUsageLimitThread(threadId);

          const listener = yield* realBus.getListener(quotaResumeListenerId(threadId));
          expect(listener?.enabled).toBe(true);
          expect(listener?.sourceId).toBe(quotaRefillSourceId(CODEX_ID));
          expect(listener?.filters).toEqual([]);
          const snap = yield* realBus.snapshot({ threadId });
          expect(snap.upcomingEvents.some((event) => event.payload.fallbackTimer === true)).toBe(
            false,
          );

          yield* Ref.set(sourcesRef, [
            makeHubSource(
              [
                {
                  id: "account-a",
                  windows: [
                    hubCodexWindow("primary", 0, plusHours(5)),
                    hubCodexWindow("secondary", 10, plusHours(48)),
                  ],
                },
                {
                  id: "account-b",
                  windows: [
                    hubCodexWindow("primary", 100, plusHours(2)),
                    hubCodexWindow("secondary", 10, plusHours(48)),
                  ],
                },
                {
                  id: "account-c",
                  windows: [
                    hubCodexWindow("primary", 100, plusHours(3)),
                    hubCodexWindow("secondary", 10, plusHours(48)),
                  ],
                },
              ],
              plusHours(1),
            ),
          ]);
          yield* worker.refreshAll;
          expect(woke).toEqual([threadId]);
        }).pipe(Effect.provide(layer));
      }),
  );
});
