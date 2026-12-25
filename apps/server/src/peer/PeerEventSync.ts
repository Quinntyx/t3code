import {
  EventPeerPullResult,
  followRunContinuations,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type RunId,
  StreamEventId,
  type EnvironmentId,
  type EventGroupGap,
  type EventGroupReason,
  type EventListener,
  type StreamEvent,
  type ThreadId,
  peerLinkSourceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import { threadWatchOutcomeEventType } from "../orchestration-v2/threadWatch.ts";
import { eventMatchesListener, peerSubscriptionCursorKey } from "../bots/EventBusModel.ts";
import * as EventBusService from "../bots/EventBusService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const PULL_PAGE_LIMIT = 100;
const MAX_PAGES_PER_PULL = 5;

const TERMINAL_RUN_STATUSES = new Set<OrchestratorMcpThreadRun["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

export { peerLinkSourceId } from "@t3tools/contracts";

export { peerSubscriptionCursorKey };

function filterEventsForListener(
  listener: EventListener,
  events: ReadonlyArray<StreamEvent>,
): ReadonlyArray<StreamEvent> {
  return events.filter((event) => eventMatchesListener(listener, event));
}

const logUnlessInterrupted = (message: string) => (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning(message, { cause });

export class PeerEventSync extends Context.Service<
  PeerEventSync,
  {
    readonly syncPeerLinkSources: Effect.Effect<void>;
    readonly pullPeerSubscriptions: (
      environmentId: EnvironmentId,
      reason?: EventGroupReason,
    ) => Effect.Effect<void>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/peer/PeerEventSync") {}

const make = Effect.gen(function* () {
  const peerLinks = yield* PeerLinks.PeerLinks;
  const peerMcp = yield* PeerMcpClient.PeerMcpClient;
  const eventBus = yield* EventBusService.EventBusService;
  const pullPermits = new Map<EnvironmentId, Semaphore.Semaphore>();
  const getPeerPullPermit = Effect.fn("PeerEventSync.getPeerPullPermit")(function* (
    environmentId: EnvironmentId,
  ) {
    let permit = pullPermits.get(environmentId);
    if (permit === undefined) {
      permit = yield* Semaphore.make(1);
      pullPermits.set(environmentId, permit);
    }
    return permit;
  });

  const ensurePeerLinkSource = Effect.fn("PeerEventSync.ensurePeerLinkSource")(function* (
    environmentId: EnvironmentId,
    label: string,
    enabled: boolean,
  ) {
    const cleanLabel =
      label
        .trim()
        .replace(/\s+peer link$/i, "")
        .trim() || environmentId;
    return yield* eventBus.syncSystemSource({
      id: peerLinkSourceId(environmentId),
      name: `${cleanLabel} peer link`,
      icon: "link-2",
      enabled,
      scope: { kind: "global" },
      config: { kind: "peer_link", environmentId },
      defaultUrgency: 3,
      nextFireAt: null,
    });
  });

  const syncPeerLinkSources = Effect.fn("PeerEventSync.syncPeerLinkSources")(function* () {
    const enabled = yield* peerLinks.enabled;
    if (!enabled) return;
    const names = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
    const activeIds = new Set<string>();
    for (const peer of names) {
      activeIds.add(peerLinkSourceId(peer.environmentId));
      yield* ensurePeerLinkSource(peer.environmentId, peer.label, true).pipe(Effect.ignore);
    }
    const existing = yield* eventBus
      .listSourcesByKind("peer_link", { enabledOnly: true })
      .pipe(Effect.orElseSucceed(() => []));
    for (const source of existing) {
      if (source.config.kind === "peer_link" && !activeIds.has(source.id)) {
        yield* ensurePeerLinkSource(source.config.environmentId, source.name, false).pipe(
          Effect.ignore,
        );
      }
    }
  });

  const resolveWatch = Effect.fn("PeerEventSync.resolveWatch")(
    function* (environmentId: EnvironmentId, threadId: ThreadId, runId?: string) {
      const limits = { runtimeMode: "approval-required", interactionMode: "plan" } as const;
      const { thread, recentRuns } = yield* peerMcp.call({
        environmentId,
        tool: "t3_thread_read",
        arguments: {
          threadId,
          limit: 1,
          runLimit: 50,
          ...(runId === undefined ? {} : { settlementRunId: runId as RunId }),
        },
        limits,
        success: OrchestratorMcpThreadReadResult,
      });
      if (runId !== undefined) {
        const matched = recentRuns.find((run) => run.runId === (runId as RunId));
        if (matched !== undefined) {
          const current = followRunContinuations(recentRuns, matched).at(-1) ?? matched;
          if (current.continuationPending === true) return null;
          if (TERMINAL_RUN_STATUSES.has(current.status)) {
            return threadWatchOutcomeEventType({ kind: "ended", status: current.status });
          }
          if (thread.pendingRequestCount > 0) return "thread.needs_input";
          return null;
        }
        if (thread.pendingRequestCount > 0) return "thread.needs_input";
        if (
          !thread.archived &&
          ["running", "queued", "preparing", "starting"].includes(thread.status)
        ) {
          return null;
        }
        return thread.status === "idle"
          ? "thread.deleted"
          : threadWatchOutcomeEventType({ kind: "ended", status: thread.status });
      }
      if (thread.pendingRequestCount > 0) return "thread.needs_input";
      if (
        !thread.archived &&
        ["running", "queued", "preparing", "starting"].includes(thread.status)
      )
        return null;
      return thread.status === "idle"
        ? "thread.completed"
        : threadWatchOutcomeEventType({ kind: "ended", status: thread.status });
    },
    Effect.catchIf(
      (error) =>
        (isMcpFailure(error) && error.code === "thread_not_found") ||
        /not found|no longer available/i.test(String(error)),
      () => Effect.succeed("thread.deleted"),
    ),
  );

  const pullPeerSubscriptions = Effect.fn("PeerEventSync.pullPeerSubscriptions")(function* (
    environmentId: EnvironmentId,
    reason: EventGroupReason = "immediate",
  ) {
    const permit = yield* getPeerPullPermit(environmentId);
    yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const linksEnabled = yield* peerLinks.enabled;
        if (!linksEnabled) return;

        const listeners = yield* eventBus
          .listRemoteSubscribedListeners(environmentId, { includePaused: true })
          .pipe(Effect.orElseSucceed(() => []));
        if (listeners.length === 0) return;

        // Each listener owns its own durable (remoteLogId, lastSeenSeq) cursor so a blocked
        // thread never stalls or duplicates delivery for another subscriber. Identical
        // (sourceId, scope, afterSeq, expectedLogId) pulls are deduplicated within a pass.
        type PullOutcome = {
          readonly pulledAnyPage: boolean;
          readonly reachedFrontier: boolean;
          readonly latestLogId: string | null;
          readonly highestSeenSeq: number;
          readonly detectedGap: EventGroupGap | undefined;
          readonly pulledEvents: ReadonlyArray<StreamEvent>;
        };
        const pullCache = new Map<string, PullOutcome>();

        for (const listener of listeners) {
          const cursorKey = peerSubscriptionCursorKey({ listenerId: listener.id });
          const cursor = yield* eventBus
            .getPeerCursor(environmentId, cursorKey)
            .pipe(Effect.orElseSucceed(() => null));
          const initialAfterSeq = cursor?.lastSeenSeq ?? 0;
          const initialExpectedLogId = cursor?.remoteLogId ?? undefined;
          const scopeTag =
            listener.scope.kind === "thread"
              ? `thread:${listener.scope.threadId}`
              : listener.scope.kind === "bot"
                ? `bot:${listener.scope.botId}`
                : listener.scope.kind === "channel"
                  ? `channel:${listener.scope.roomId}`
                  : "global";
          const cacheKey = `${listener.sourceId ?? ""}|${scopeTag}|${initialAfterSeq}|${initialExpectedLogId ?? ""}`;

          let outcome = pullCache.get(cacheKey);
          if (outcome === undefined) {
            let afterSeq = initialAfterSeq;
            let expectedLogId = initialExpectedLogId;
            let latestLogId = cursor?.remoteLogId ?? null;
            let batchLogId: string | null = null;
            let highestSeenSeq = afterSeq;
            let detectedGap: EventGroupGap | undefined;
            const pulledEvents: Array<StreamEvent> = [];
            let pulledAnyPage = false;
            let reachedFrontier = false;

            for (let page = 0; page < MAX_PAGES_PER_PULL; page++) {
              const pullResult = yield* peerMcp
                .call({
                  environmentId,
                  tool: "event_pull",
                  arguments: {
                    ...(listener.sourceId !== null ? { sourceId: listener.sourceId } : {}),
                    scope: listener.scope,
                    afterSeq,
                    ...(expectedLogId !== undefined ? { expectedLogId } : {}),
                    limit: PULL_PAGE_LIMIT,
                  },
                  limits: { runtimeMode: "approval-required", interactionMode: "plan" },
                  success: EventPeerPullResult,
                })
                .pipe(Effect.result);
              if (pullResult._tag === "Failure") {
                yield* Effect.logWarning("peer.event-sync.pull-failed", {
                  environmentId,
                  listenerId: listener.id,
                  afterSeq,
                  error: pullResult.failure,
                });
                break;
              }
              const pageData = pullResult.success;
              // Strictly scope each pull batch to ONE remote logId. If a log reset happens between
              // pages after we already collected events from the previous logId, stop accumulating
              // here so we deliver/checkpoint the previous logId cleanly and pull the new logId from
              // seq 0 on the next pass without skipping or mixing logs.
              if (batchLogId !== null && (pageData.logReset || pageData.logId !== batchLogId)) {
                break;
              }

              pulledAnyPage = true;
              latestLogId = pageData.logId;
              batchLogId = pageData.logId;

              if (pageData.logReset) {
                detectedGap = {
                  kind: "log_reset",
                  sourceEnvironmentId: environmentId,
                  previousLogId: expectedLogId ?? null,
                  currentLogId: pageData.logId,
                  missedBeforeSeq: pageData.oldestAvailableSeq,
                };
                // Reset cursor watermark to 0 and advance strictly by actually pulled pages below
                // so unread tail pages are never skipped on page cap or mid-pull failures.
                highestSeenSeq = 0;
              } else if (pageData.retentionGap && detectedGap === undefined) {
                detectedGap = {
                  kind: "retention_gap",
                  sourceEnvironmentId: environmentId,
                  previousLogId: expectedLogId ?? null,
                  currentLogId: pageData.logId,
                  missedBeforeSeq: pageData.oldestAvailableSeq,
                };
              }

              // After the first page, track the current logId so subsequent pages don't re-flag logReset.
              expectedLogId = pageData.logId;
              for (const event of pageData.events) {
                pulledEvents.push(event);
                if ((event.seq ?? 0) > highestSeenSeq) {
                  highestSeenSeq = event.seq ?? 0;
                }
              }
              if (pageData.events.length === 0) {
                if (!pageData.hasMore) {
                  reachedFrontier = true;
                  if (pageData.latestSeq > highestSeenSeq) {
                    highestSeenSeq = pageData.latestSeq;
                  }
                }
                break;
              }
              afterSeq = pageData.events[pageData.events.length - 1]!.seq ?? afterSeq;
              if (!pageData.hasMore) {
                reachedFrontier = true;
                if (pageData.latestSeq > highestSeenSeq) {
                  highestSeenSeq = pageData.latestSeq;
                }
                break;
              }
            }

            outcome = {
              pulledAnyPage,
              reachedFrontier,
              latestLogId,
              highestSeenSeq,
              detectedGap,
              pulledEvents,
            };
            pullCache.set(cacheKey, outcome);
          }

          if (!outcome.pulledAnyPage) continue;

          let canAdvanceCursor = true;
          let expectedRevisionForCursor = listener.revision;
          if (outcome.pulledEvents.length > 0 || outcome.detectedGap !== undefined) {
            const deliveryReason: EventGroupReason =
              outcome.detectedGap !== undefined || reason === "resumed" ? "resumed" : "immediate";
            let matched = filterEventsForListener(listener, outcome.pulledEvents);
            const candidate = matched[0];
            const needsConfirmation =
              candidate?.eventType === "thread.failed" ||
              (candidate?.eventType === "thread.interrupted" && candidate.payload.runId != null);
            if (
              listener.systemKind === "thread_watch" &&
              listener.scope.kind === "thread" &&
              ((candidate === undefined && outcome.detectedGap !== undefined) || needsConfirmation)
            ) {
              const threadId = listener.scope.threadId;
              const runId =
                listener.filters.find((f) => f.fieldPath === "runId")?.equals ??
                candidate?.payload.runId;
              const checked = yield* resolveWatch(
                environmentId,
                threadId,
                typeof runId === "string" ? runId : undefined,
              ).pipe(Effect.result);
              // Keep a recoverable failure under the cursor until the peer reports the final continuation.
              if (checked._tag === "Failure" || (needsConfirmation && !checked.success)) continue;
              if (checked.success) {
                const eventType = checked.success;
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const synthesized: StreamEvent = {
                  id: StreamEventId.make(
                    `evt:thread-watch:${listener.id}:${outcome.latestLogId ?? "none"}:${outcome.highestSeenSeq}`,
                  ),
                  seq: outcome.highestSeenSeq,
                  sourceId: null,
                  eventType,
                  scope: listener.scope,
                  urgency: 3,
                  createdBySystem: true,
                  title: `Thread watch reconciled (${eventType})`,
                  payload: {
                    threadId,
                    ...(typeof runId === "string" ? { runId } : {}),
                    ...(outcome.detectedGap ? { reconciledFromGap: outcome.detectedGap.kind } : {}),
                  },
                  deliverAt: nowIso,
                  deliveredAt: null,
                  createdAt: nowIso,
                  status: "pending",
                };
                matched =
                  candidate?.eventType === eventType
                    ? [candidate]
                    : filterEventsForListener(listener, [synthesized]);
              }
            }

            // A history/retention gap with no matching events must NEVER consume a one-shot listener
            // or thread_watch; record gap metadata on the cursor and keep the watch armed.
            const shouldDeliverGapOnly =
              matched.length === 0 &&
              outcome.detectedGap !== undefined &&
              !listener.once &&
              listener.systemKind !== "thread_watch";
            if (matched.length > 0 || shouldDeliverGapOnly) {
              const deliveryResult = yield* eventBus
                .deliverRemoteEventGroup({
                  listenerId: listener.id,
                  sourceEnvironmentId: environmentId,
                  remoteLogId: outcome.latestLogId,
                  expectedRevision: listener.revision,
                  events: matched,
                  ...(outcome.detectedGap !== undefined ? { gap: outcome.detectedGap } : {}),
                  reason: deliveryReason,
                })
                .pipe(
                  Effect.orElseSucceed(() => ({
                    status: "retry" as const,
                    postRevision: undefined,
                  })),
                );
              canAdvanceCursor =
                deliveryResult.status === "delivered" || deliveryResult.status === "dropped";
              if (deliveryResult.postRevision !== undefined) {
                expectedRevisionForCursor = deliveryResult.postRevision;
              }
            }
          }

          // Advance cursor strictly by (remoteLogId, seq) ONLY when delivery succeeded or was dropped
          // AND the post-settlement listener revision and prior cursor match what we pulled against.
          if (canAdvanceCursor && outcome.latestLogId !== null) {
            yield* eventBus
              .upsertPeerCursor({
                sourceEnvironmentId: environmentId,
                sourceId: cursorKey,
                remoteLogId: outcome.latestLogId,
                lastSeenSeq: outcome.highestSeenSeq,
                ...(outcome.detectedGap !== undefined
                  ? { lastGapReason: outcome.detectedGap.kind }
                  : {}),
                expectedListenerId: listener.id,
                expectedListenerRevision: expectedRevisionForCursor,
                expectedPreviousLogId: cursor?.remoteLogId ?? null,
                expectedPreviousSeq: initialAfterSeq,
              })
              .pipe(Effect.ignore);
          }
        }
      }),
    );
  });

  const handleLifecycleEvent = Effect.fn("PeerEventSync.handleLifecycleEvent")(function* (
    event: PeerLinks.PeerLinkLifecycleEvent,
  ) {
    const linkOpt = yield* peerLinks
      .get(event.environmentId)
      .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
    const label = linkOpt._tag === "Some" ? linkOpt.value.label : event.environmentId;
    const sourceId = peerLinkSourceId(event.environmentId);

    if (event.kind === "reached") {
      yield* ensurePeerLinkSource(event.environmentId, label, true).pipe(Effect.ignore);
      yield* eventBus.resumePeerSubscriptions(event.environmentId).pipe(Effect.ignore);
      yield* eventBus
        .emit(
          {
            sourceId,
            eventType: "peer.reached",
            scope: { kind: "global" },
            urgency: 3,
            title: `${label} is reachable`,
            payload: { environmentId: event.environmentId, label },
          },
          { authority: { kind: "system" } },
        )
        .pipe(Effect.ignore);
      yield* pullPeerSubscriptions(event.environmentId, "resumed").pipe(
        Effect.catchCause(logUnlessInterrupted("peer.event-sync.reached-pull-failed")),
      );
      return;
    }

    // peer.unlinked: emit event, pause remote subscriptions targeting this peer, and disable source.
    yield* eventBus
      .emit(
        {
          sourceId,
          eventType: "peer.unlinked",
          scope: { kind: "global" },
          urgency: 3,
          title: `${label} unlinked`,
          payload: { environmentId: event.environmentId, label },
        },
        { authority: { kind: "system" } },
      )
      .pipe(Effect.ignore);
    yield* eventBus.pausePeerSubscriptions(event.environmentId).pipe(Effect.ignore);
    yield* ensurePeerLinkSource(event.environmentId, label, false).pipe(Effect.ignore);
  });

  const sweep = Effect.fn("PeerEventSync.sweep")(function* () {
    yield* syncPeerLinkSources();
    const listeners = yield* eventBus
      .listRemoteSubscribedListeners(undefined, { includePaused: true })
      .pipe(Effect.orElseSucceed(() => []));
    const peerIds = new Set<EnvironmentId>();
    for (const listener of listeners) {
      if (listener.sourceEnvironmentId) {
        peerIds.add(listener.sourceEnvironmentId);
      }
    }
    yield* Effect.forEach(
      [...peerIds],
      (peerId) =>
        pullPeerSubscriptions(peerId, "immediate").pipe(
          Effect.catchCause(logUnlessInterrupted("peer.event-sync.sweep-pull-failed")),
        ),
      { concurrency: 4, discard: true },
    );
  });

  // Register a lightweight remote frontier capturer so EventBusService.setListenerEnabled can
  // pin an exact (remoteLogId, latestSeq) discard boundary BEFORE acknowledging remote resume.
  yield* eventBus.registerPeerFrontierCapturer(
    Effect.fn("PeerEventSync.captureRemoteFrontier")(function* (listener) {
      if (listener.sourceEnvironmentId == null) return null;
      const pullResult = yield* peerMcp
        .call({
          environmentId: listener.sourceEnvironmentId,
          tool: "event_pull",
          arguments: {
            ...(listener.sourceId !== null ? { sourceId: listener.sourceId } : {}),
            scope: listener.scope,
            afterSeq: 0,
            limit: 1,
          },
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: EventPeerPullResult,
        })
        .pipe(Effect.result);
      if (pullResult._tag === "Failure") return null;
      return {
        logId: pullResult.success.logId,
        latestSeq: pullResult.success.latestSeq,
      };
    }),
  );

  // Initial sync on startup.
  yield* syncPeerLinkSources().pipe(
    Effect.catchCause(logUnlessInterrupted("peer.event-sync.initial-sync-failed")),
  );

  // React live to peer.reached and peer.unlinked lifecycle events.
  yield* forkParked(
    Stream.runForEach(peerLinks.events, (event) =>
      handleLifecycleEvent(event).pipe(
        Effect.catchCause(logUnlessInterrupted("peer.event-sync.lifecycle-failed")),
      ),
    ),
  );

  // Revoke incoming peer thread-pull grants keyed by OAuth sessionId whenever SessionStore
  // removes a client session on this environment (revoke, revokeAllExcept, revokeByProofKey, etc.).
  const sessionStoreOption = yield* Effect.serviceOption(SessionStore.SessionStore);
  if (Option.isSome(sessionStoreOption)) {
    yield* forkParked(
      Stream.runForEach(sessionStoreOption.value.streamChanges, (change) =>
        change.type === "clientRemoved"
          ? eventBus
              .revokePeerThreadPullGrants(change.sessionId)
              .pipe(
                Effect.catchCause(
                  logUnlessInterrupted("peer.event-sync.session-grant-revoke-failed"),
                ),
              )
          : Effect.void,
      ),
    );
  }

  return PeerEventSync.of({
    syncPeerLinkSources: syncPeerLinkSources(),
    pullPeerSubscriptions,
    sweep: sweep(),
  });
});

export const layer = Layer.effect(
  PeerEventSync,
  Effect.gen(function* () {
    const service = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("peer-event-sync", service.sweep);
    return service;
  }),
);
