import {
  type EventSource,
  type EventSourceId,
  type OrchestrationV2DomainEvent,
  type RunId,
  StreamEventId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EventBusService from "../bots/EventBusService.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  threadWatchOutcomeEventType,
  threadWatchWake,
  type ThreadWatchOutcome,
} from "./threadWatch.ts";

type LocalThreadWatchSource = EventSource & {
  readonly config: Extract<EventSource["config"], { readonly kind: "thread_watch" }>;
};

/**
 * Observes local `thread_watch` Event Sources and emits lifecycle events onto each source's scope.
 * Remote thread watches are served directly by `PeerEventSync` over `(logId, seq)` cursor-pull.
 */
export class ThreadWatchReactor extends Context.Service<
  ThreadWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventBus = yield* EventBusService.EventBusService;
  const followers = yield* Scope.Scope;
  const seenSourceRevisions = new Set<string>();
  const inFlightSources = new Set<string>();
  const pendingRecheckSources = new Set<EventSourceId>();
  const pendingRetrySources = new Set<EventSourceId>();

  const watchGenerationOf = (source: LocalThreadWatchSource): string =>
    source.config.waitStartedAt ?? source.createdAt;

  const watchRegistrationKey = (source: LocalThreadWatchSource): string =>
    `${source.id}:${source.config.targetRunId ?? "any"}:${watchGenerationOf(source)}`;

  const isSameWatchRegistration = (
    expected: LocalThreadWatchSource,
    live: EventSource | null,
  ): boolean =>
    live !== null &&
    live.enabled &&
    live.config.kind === "thread_watch" &&
    live.config.targetThreadId === expected.config.targetThreadId &&
    live.config.targetRunId === expected.config.targetRunId &&
    (live.config.waitStartedAt ?? live.createdAt) === watchGenerationOf(expected);

  const outcomeHere = Effect.fn("ThreadWatchReactor.outcomeHere")(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly targetRunId?: RunId | undefined;
    readonly startedAt: string;
  }) {
    const target = yield* projections
      .getThreadRecords(input.targetThreadId, ["runtimeRequests", "nodes"])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.undefined }));
    if (target === undefined || target.thread.deletedAt !== null) {
      return { kind: "gone" } as const;
    }
    const waited = yield* threads
      .waitForThread({
        projectId: target.thread.projectId,
        threadId: input.targetThreadId,
        ...(input.targetRunId !== undefined ? { runId: input.targetRunId } : {}),
        timeoutMs: 0,
      })
      .pipe(
        Effect.catchTags({
          ThreadManagementRunNotFoundError: () => Effect.succeed({ run: null, timedOut: false }),
        }),
      );
    // Check whether the watched run already ended BEFORE matching live input requests so a newer
    // run's approval/question can never consume an older run's watch as `needs_input`.
    if (!waited.timedOut) {
      return waited.run === null
        ? ({ kind: "gone" } as const)
        : ({ kind: "ended", status: runOutcome(waited.run) } as const);
    }
    const startedAt = Date.parse(input.startedAt);
    const nodeRunIdByNodeId = new Map(target.nodes.map((node) => [node.id, node.runId] as const));
    if (
      target.runtimeRequests.some((request) => {
        if (
          request.status !== "pending" ||
          request.kind === "auth_refresh" ||
          request.responseCapability.type !== "live" ||
          DateTime.toEpochMillis(request.createdAt) < startedAt
        ) {
          return false;
        }
        if (input.targetRunId !== undefined) {
          return nodeRunIdByNodeId.get(request.nodeId) === input.targetRunId;
        }
        return true;
      })
    ) {
      return { kind: "needs_input" } as const;
    }
    return undefined;
  });

  const emitAndDisableSource = Effect.fn("ThreadWatchReactor.emitAndDisableSource")(function* (
    source: LocalThreadWatchSource,
    outcome: ThreadWatchOutcome,
  ) {
    // Re-read the live registration before emitting so an in-flight check for an older run
    // can never consume a newly re-armed watch listener or disable the newer registration.
    const liveBeforeEmit = yield* eventBus
      .getSource(source.id)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isSameWatchRegistration(source, liveBeforeEmit)) {
      pendingRetrySources.delete(source.id);
      return;
    }

    const cfg = source.config;
    const eventType = threadWatchOutcomeEventType(outcome);
    const watcherThreadId =
      source.scope.kind === "thread" ? source.scope.threadId : cfg.targetThreadId;
    const wake = threadWatchWake(
      watcherThreadId,
      {
        threadId: cfg.targetThreadId,
        runId: cfg.targetRunId ?? ("run:unknown" as RunId),
        ...(cfg.targetTitle !== undefined && cfg.targetTitle !== null
          ? { title: cfg.targetTitle }
          : {}),
        startedAt: source.createdAt,
      },
      outcome,
    );
    const generation = watchGenerationOf(source);
    const deterministicEventId = StreamEventId.make(
      `evt:thread_watch:${source.id}:${cfg.targetRunId ?? "any"}:${generation}:${eventType}`,
    );
    const emitResult = yield* eventBus
      .emit(
        {
          sourceId: source.id,
          eventType,
          scope: source.scope,
          urgency: eventType === "thread.failed" || eventType === "thread.needs_input" ? 4 : 3,
          title: wake.notification.summary,
          payload: {
            threadId: cfg.targetThreadId,
            ...(cfg.targetRunId !== undefined ? { runId: cfg.targetRunId } : {}),
            outcome: outcome.kind,
            ...(outcome.kind === "ended" ? { status: outcome.status } : {}),
            summary: wake.notification.summary,
            message: wake.text,
          },
        },
        { authority: { kind: "system" }, eventId: deterministicEventId },
      )
      .pipe(Effect.result);
    if (emitResult._tag === "Failure") {
      // Never disable the watch source before durable publication succeeds; queue for automatic
      // retry sweep so transient append errors recover without another domain notification.
      seenSourceRevisions.delete(watchRegistrationKey(source));
      pendingRetrySources.add(source.id);
      yield* Effect.logWarning("thread watch event publication failed; queuing automatic retry", {
        sourceId: source.id,
        targetThreadId: cfg.targetThreadId,
        error: emitResult.failure.message,
      });
      return;
    }
    pendingRetrySources.delete(source.id);
    // Atomically verify inside EventBusSources's write lock that this watch registration has not
    // been replaced by a newer re-arm before disabling it.
    yield* eventBus
      .syncSystemSource({
        id: source.id,
        name: source.name,
        ...(source.icon ? { icon: source.icon } : {}),
        enabled: false,
        scope: source.scope,
        config: cfg,
        defaultUrgency: source.defaultUrgency,
        nextFireAt: null,
        onlyIf: (live) => isSameWatchRegistration(source, live),
      })
      .pipe(Effect.ignore);
  });

  const checkSource = Effect.fn("ThreadWatchReactor.checkSource")(function* (
    initialSource: LocalThreadWatchSource,
  ) {
    if (inFlightSources.has(initialSource.id)) {
      pendingRecheckSources.add(initialSource.id);
      return;
    }
    inFlightSources.add(initialSource.id);
    yield* Effect.ensuring(
      Effect.gen(function* () {
        let current: LocalThreadWatchSource | null = initialSource;
        while (current !== null) {
          const cfg = current.config;
          const outcome = yield* outcomeHere({
            targetThreadId: cfg.targetThreadId,
            ...(cfg.targetRunId !== undefined ? { targetRunId: cfg.targetRunId } : {}),
            startedAt: watchGenerationOf(current),
          });
          if (outcome !== undefined) {
            yield* emitAndDisableSource(current, outcome);
          }
          if (!pendingRecheckSources.delete(initialSource.id)) {
            break;
          }
          const latest = yield* eventBus
            .getSource(initialSource.id)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            latest !== null &&
            latest.enabled &&
            latest.config.kind === "thread_watch" &&
            latest.config.targetEnvironmentId === undefined
          ) {
            current = latest as LocalThreadWatchSource;
          } else {
            break;
          }
        }
      }),
      Effect.sync(() => {
        inFlightSources.delete(initialSource.id);
      }),
    );
  });

  const listLocalThreadWatchSources = (targetThreadId?: ThreadId) =>
    eventBus.listSourcesByKind("thread_watch", { enabledOnly: true }).pipe(
      Effect.map((sources) =>
        sources.filter(
          (source): source is LocalThreadWatchSource =>
            source.config.kind === "thread_watch" &&
            source.config.targetEnvironmentId === undefined &&
            (targetThreadId === undefined || source.config.targetThreadId === targetThreadId),
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<LocalThreadWatchSource> => []),
    );

  const checkLocalWatchersOf = (targetThreadId?: ThreadId) =>
    listLocalThreadWatchSources(targetThreadId).pipe(
      Effect.flatMap((sources) =>
        Effect.forEach(
          sources,
          (source) =>
            checkSource(source).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("checking a thread watch source failed", {
                  sourceId: source.id,
                  targetThreadId: source.config.targetThreadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
    );

  const checkNewSources = Effect.fn("ThreadWatchReactor.checkNewSources")(function* () {
    const sources = yield* listLocalThreadWatchSources();
    const activeKeys = new Set<string>();
    const unseen: Array<LocalThreadWatchSource> = [];
    for (const source of sources) {
      const revKey = watchRegistrationKey(source);
      activeKeys.add(revKey);
      if (!seenSourceRevisions.has(revKey)) {
        seenSourceRevisions.add(revKey);
        unseen.push(source);
      }
    }
    for (const key of seenSourceRevisions) {
      if (!activeKeys.has(key)) seenSourceRevisions.delete(key);
    }
    if (unseen.length > 0) {
      yield* Effect.forEach(unseen, checkSource, { discard: true });
    }
  });

  // Runs for every domain event; most return before any read.
  const handle: ThreadWatchReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      switch (event.type) {
        case "run.updated":
          if (ThreadManagement.isTerminalRunStatus(event.payload.status)) {
            yield* checkLocalWatchersOf(event.threadId);
          }
          return;
        case "runtime-request.updated":
          if (event.payload.status === "pending") {
            yield* checkLocalWatchersOf(event.threadId);
          }
          return;
        case "turn-item.updated":
          // A Stop on a stalled thread ends it with no further run event.
          if (event.payload.type === "run_interrupt_request") {
            yield* checkLocalWatchersOf(event.threadId);
          }
          return;
        case "thread.deleted":
          yield* checkLocalWatchersOf(event.threadId);
          return;
        default:
          return;
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread watch event failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const retryPendingFailedPublishes = Effect.fn("ThreadWatchReactor.retryPendingFailedPublishes")(
    function* () {
      if (pendingRetrySources.size === 0) return;
      const retryIds = [...pendingRetrySources];
      for (const sourceId of retryIds) {
        const live = yield* eventBus.getSource(sourceId).pipe(Effect.orElseSucceed(() => null));
        if (
          live === null ||
          !live.enabled ||
          live.config.kind !== "thread_watch" ||
          live.config.targetEnvironmentId !== undefined
        ) {
          pendingRetrySources.delete(sourceId);
          continue;
        }
        yield* checkSource(live as LocalThreadWatchSource).pipe(Effect.ignoreCause({ log: true }));
      }
    },
  );

  const start: ThreadWatchReactor["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Events from before the startup sweep replay after it, so a run that ends during it is seen.
        const afterSequence = yield* eventSink.latestSequence();
        yield* Stream.runForEach(engine.streamStoredEventsFrom({ afterSequence }), (stored) =>
          handle(stored.event),
        ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(followers));
        // A newly-created local thread_watch source may target a run that just finished before registration.
        yield* Stream.runForEach(eventBus.onChange, () =>
          checkNewSources().pipe(Effect.ignoreCause({ log: true })),
        ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(followers));
        // Automatically retry watch sources whose terminal publication failed transiently.
        yield* retryPendingFailedPublishes().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.repeat(Schedule.spaced(Duration.seconds(5))),
          Effect.forkIn(followers),
        );
        yield* checkLocalWatchersOf();
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadWatchReactor.of({ start, handle });
});

export const layer = Layer.effect(ThreadWatchReactor, make);
