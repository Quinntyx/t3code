import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EventBusError, ProjectId, RunId, ThreadId, threadWatchSourceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BotDatabase from "../bots/BotDatabase.ts";
import * as EventBusService from "../bots/EventBusService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { registerThreadWatchOnEventBus } from "./threadWatch.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";

describe("ThreadWatchReactor registration and durable publication", () => {
  it.effect(
    "registers listener before enabling local watch source and keeps source enabled if event publication fails",
    () =>
      Effect.gen(function* () {
        const watcherThreadId = ThreadId.make("thread:tw-watcher");
        const targetThreadId = ThreadId.make("thread:tw-target");
        const targetRunId = RunId.make("run:tw-target-1");
        const failEmitRef = yield* Ref.make(true);
        const callOrder: Array<string> = [];

        const threadManagementStub = Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: watcherThreadId,
                projectId: ProjectId.make("project:tw"),
                deletedAt: null,
                awaitedEventListeners: [],
                awaitedEventListenerIds: [],
                snoozedEventListeners: [],
              },
              runtimeRequests: [],
            }),
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          waitForThread: () =>
            Effect.succeed({
              timedOut: false,
              run: { id: targetRunId, status: "completed", outcome: "completed" },
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]);

        const baseBusLayer = EventBusService.layer.pipe(
          Layer.provideMerge(BotDatabase.layerMemory),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(threadManagementStub),
        );

        yield* Effect.gen(function* () {
          const realBus = yield* EventBusService.EventBusService;
          const delivered: Array<string> = [];
          yield* realBus.registerActionExecutor(({ event }) =>
            Effect.sync(() => {
              delivered.push(event.eventType);
              return "handled" as const;
            }),
          );

          const wrappedBus: EventBusService.EventBusService["Service"] = {
            ...realBus,
            syncSystemSource: (input) =>
              Effect.sync(() => {
                callOrder.push(`source:${input.enabled ? "enabled" : "disabled"}`);
              }).pipe(Effect.andThen(realBus.syncSystemSource(input))),
            upsertListener: (input, opts) =>
              Effect.sync(() => {
                callOrder.push("listener:upsert");
              }).pipe(Effect.andThen(realBus.upsertListener(input, opts))),
            emit: (input, origin) =>
              Effect.gen(function* () {
                const shouldFail = yield* Ref.get(failEmitRef);
                if (shouldFail) {
                  return yield* new EventBusError({ message: "simulated busy" });
                }
                return yield* realBus.emit(input, origin);
              }),
          };

          // 1. Registration binds the listener BEFORE enabling the watch source.
          yield* registerThreadWatchOnEventBus(wrappedBus, {
            watcherThreadId,
            targetThreadId,
            targetRunId,
            targetTitle: "Target worker",
            runtimeMode: "full-access",
          });
          expect(callOrder).toEqual(["source:disabled", "listener:upsert", "source:enabled"]);

          // 2. When the target run completes while eventBus.emit fails, ThreadWatchReactor must
          // NOT disable the source; once emit succeeds, it publishes and disables cleanly.
          const reactorLayer = ThreadWatchReactor.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EventBusService.EventBusService, wrappedBus),
                Layer.succeed(Orchestrator.OrchestratorV2, {
                  streamStoredEventsFrom: () => Stream.empty,
                } as unknown as Orchestrator.OrchestratorV2["Service"]),
                Layer.succeed(EventSink.EventSinkV2, {
                  latestSequence: () => Effect.succeed(0),
                } as unknown as EventSink.EventSinkV2["Service"]),
                Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: {
                        id: targetThreadId,
                        projectId: ProjectId.make("project:tw"),
                        deletedAt: null,
                      },
                      runtimeRequests: [],
                      nodes: [],
                    }),
                } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
                Layer.succeed(ThreadManagement.ThreadManagementService, {
                  waitForThread: () =>
                    Effect.succeed({
                      timedOut: false,
                      run: { id: targetRunId, status: "completed", outcome: "completed" },
                    }),
                } as unknown as ThreadManagement.ThreadManagementService["Service"]),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
            yield* reactor.start();
            const runCompletedEvent = {
              type: "run.updated",
              threadId: targetThreadId,
              payload: { id: targetRunId, status: "completed" },
            } as unknown as Parameters<typeof reactor.handle>[0];

            // First attempt fails publication -> source MUST stay enabled!
            yield* reactor.handle(runCompletedEvent);
            const sourceId = threadWatchSourceId(watcherThreadId, targetThreadId);
            const afterFail = yield* realBus.getSource(sourceId);
            expect(afterFail?.enabled).toBe(true);
            expect(delivered).toEqual([]);

            // Clear the simulated failure and advance TestClock -> retry sweep recovers
            // automatically WITHOUT requiring another domain notification or manual handle() call!
            yield* Ref.set(failEmitRef, false);
            yield* TestClock.adjust(Duration.seconds(6));
            const afterSuccess = yield* realBus.getSource(sourceId);
            expect(afterSuccess?.enabled).toBe(false);
            expect(delivered).toEqual(["thread.completed"]);
          }).pipe(Effect.provide(reactorLayer));
        }).pipe(Effect.provide(baseBusLayer));
      }),
  );

  it.effect(
    "ignores stale in-flight watch result when a newer run registration replaces it on the same (watcher, target)",
    () =>
      Effect.gen(function* () {
        const watcherThreadId = ThreadId.make("thread:tw-stale-watcher");
        const targetThreadId = ThreadId.make("thread:tw-stale-target");
        const runA = RunId.make("run:tw-run-a");
        const runB = RunId.make("run:tw-run-b");
        const runALookupEntered = yield* Deferred.make<void>();
        const releaseRunALookup = yield* Deferred.make<void>();
        let runBCompleted = false;

        const threadManagementStub = Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: watcherThreadId,
                projectId: ProjectId.make("project:tw"),
                deletedAt: null,
                awaitedEventListeners: [],
                awaitedEventListenerIds: [],
                snoozedEventListeners: [],
              },
              runtimeRequests: [],
            }),
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          waitForThread: (input: { readonly runId?: RunId }) =>
            input.runId === runA
              ? Deferred.succeed(runALookupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRunALookup)),
                  Effect.as({
                    timedOut: false,
                    run: { id: runA, status: "completed", outcome: "completed" },
                  }),
                )
              : input.runId === runB && runBCompleted
                ? Effect.succeed({
                    timedOut: false,
                    run: { id: runB, status: "completed", outcome: "completed" },
                  })
                : Effect.succeed({ timedOut: true, run: null }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]);

        const baseBusLayer = EventBusService.layer.pipe(
          Layer.provideMerge(BotDatabase.layerMemory),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(threadManagementStub),
        );

        yield* Effect.gen(function* () {
          const bus = yield* EventBusService.EventBusService;
          const deliveredRuns: Array<string> = [];
          yield* bus.registerActionExecutor(({ event }) =>
            Effect.sync(() => {
              deliveredRuns.push(String(event.payload.runId ?? ""));
              return "handled" as const;
            }),
          );

          yield* registerThreadWatchOnEventBus(bus, {
            watcherThreadId,
            targetThreadId,
            targetRunId: runA,
            targetTitle: "Run A",
            runtimeMode: "full-access",
          });

          const reactorLayer = ThreadWatchReactor.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EventBusService.EventBusService, bus),
                Layer.succeed(Orchestrator.OrchestratorV2, {
                  streamStoredEventsFrom: () => Stream.empty,
                } as unknown as Orchestrator.OrchestratorV2["Service"]),
                Layer.succeed(EventSink.EventSinkV2, {
                  latestSequence: () => Effect.succeed(0),
                } as unknown as EventSink.EventSinkV2["Service"]),
                Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: {
                        id: targetThreadId,
                        projectId: ProjectId.make("project:tw"),
                        deletedAt: null,
                      },
                      runtimeRequests: [],
                      nodes: [],
                    }),
                } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
                threadManagementStub,
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
            const handleFiber = yield* Effect.forkScoped(
              reactor.handle({
                type: "run.updated",
                threadId: targetThreadId,
                payload: { id: runA, status: "completed" },
              } as unknown as Parameters<typeof reactor.handle>[0]),
            );
            // Wait until run A's outcome lookup is in flight, then re-arm watch for run B AND
            // deliver run B's completion signal while run A still holds the in-flight slot!
            yield* Deferred.await(runALookupEntered);
            yield* TestClock.adjust(Duration.seconds(1));
            yield* registerThreadWatchOnEventBus(bus, {
              watcherThreadId,
              targetThreadId,
              targetRunId: runB,
              targetTitle: "Run B",
              runtimeMode: "full-access",
            });
            runBCompleted = true;
            // Fire run B's terminal event while run A is STILL in flight — must coalesce a recheck!
            yield* reactor.handle({
              type: "run.updated",
              threadId: targetThreadId,
              payload: { id: runB, status: "completed" },
            } as unknown as Parameters<typeof reactor.handle>[0]);
            // Now release run A's stale completion lookup!
            yield* Deferred.succeed(releaseRunALookup, undefined);
            yield* Fiber.join(handleFiber);

            // Run A's stale result MUST be ignored while the coalesced recheck completes run B!
            const sourceId = threadWatchSourceId(watcherThreadId, targetThreadId);
            const afterRunB = yield* bus.getSource(sourceId);
            expect(afterRunB?.enabled).toBe(false);
            expect(deliveredRuns).toEqual([runB]);
          }).pipe(Effect.provide(reactorLayer));
        }).pipe(Effect.provide(baseBusLayer));
      }),
  );

  it.effect(
    "ignores pending live runtimeRequests from a different run when reconciling a run-scoped thread watch",
    () =>
      Effect.gen(function* () {
        const threadMgmt = Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:watcher-run-filter"),
                projectId: ProjectId.make("project:tw"),
                deletedAt: null,
                awaitedEventListeners: [],
                awaitedEventListenerIds: [],
                snoozedEventListeners: [],
              },
              runtimeRequests: [],
              nodes: [],
            }),
          dispatch: () => Effect.succeed({ sequence: 1 }),
          waitForThread: () => Effect.succeed({ run: null, timedOut: true }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]);
        const baseBusLayer = EventBusService.layer.pipe(
          Layer.provideMerge(BotDatabase.layerMemory),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(threadMgmt),
        );
        yield* Effect.gen(function* () {
          const bus = yield* EventBusService.EventBusService;
          const watcherThreadId = ThreadId.make("thread:watcher-run-filter");
          const targetThreadId = ThreadId.make("thread:target-run-filter");
          const runA = RunId.make("run:watch-a");
          const runB = RunId.make("run:watch-b");
          const deliveredEvents: Array<string> = [];
          yield* bus.registerActionExecutor(({ event }) =>
            Effect.sync(() => {
              deliveredEvents.push(event.eventType);
              return "handled" as const;
            }),
          );
          yield* registerThreadWatchOnEventBus(bus, {
            watcherThreadId,
            targetThreadId,
            targetRunId: runA,
            targetTitle: "Run A",
            runtimeMode: "full-access",
          });
          const reqCreatedAt = DateTime.addDuration(yield* DateTime.now, Duration.seconds(1));
          const reactorLayer = ThreadWatchReactor.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EventBusService.EventBusService, bus),
                Layer.succeed(Orchestrator.OrchestratorV2, {
                  streamStoredEventsFrom: () => Stream.empty,
                } as unknown as Orchestrator.OrchestratorV2["Service"]),
                Layer.succeed(EventSink.EventSinkV2, {
                  latestSequence: () => Effect.succeed(0),
                } as unknown as EventSink.EventSinkV2["Service"]),
                Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: {
                        id: targetThreadId,
                        projectId: ProjectId.make("project:tw"),
                        deletedAt: null,
                      },
                      nodes: [{ id: "node:run-b-req", runId: runB }],
                      runtimeRequests: [
                        {
                          id: "req:run-b",
                          nodeId: "node:run-b-req",
                          kind: "user_input",
                          status: "pending",
                          responseCapability: { type: "live", providerSessionId: "sess:1" },
                          createdAt: reqCreatedAt,
                        },
                      ],
                    }),
                } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
                Layer.succeed(ThreadManagement.ThreadManagementService, {
                  waitForThread: () => Effect.succeed({ run: null, timedOut: true }),
                } as unknown as ThreadManagement.ThreadManagementService["Service"]),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
            yield* reactor.handle({
              type: "runtime-request.opened",
              threadId: targetThreadId,
              payload: { id: "req:run-b" },
            } as unknown as Parameters<typeof reactor.handle>[0]);
            expect(deliveredEvents).toEqual([]);
            const sourceId = threadWatchSourceId(watcherThreadId, targetThreadId);
            expect((yield* bus.getSource(sourceId))?.enabled).toBe(true);
          }).pipe(Effect.provide(reactorLayer));
        }).pipe(Effect.provide(baseBusLayer));
      }),
  );
});
