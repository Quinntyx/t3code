import {
  CommandId,
  EventSourceId,
  isOrchestrationV2WorkActive,
  isSystemManagedEventSourceId,
  MessageId,
  StreamEventId,
  type EventSource,
  type OrchestrationV2Notification,
  type ProjectId,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestThreadCommentsResult,
  type ThreadPullRequestLink,
  type ThreadId,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import {
  changeRequestsClosedBy,
  isChangeRequestCloseCommand,
} from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type ProviderChangeRequestWatchFingerprint,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as EventBusService from "../bots/EventBusService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  retirePullRequestWatchBinding,
  syncPullRequestWatchBinding,
} from "./ResourceCleanupService.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import {
  combinePullRequestWatchWakes,
  evaluatePullRequestWatch,
  PULL_REQUEST_WATCH_NO_CHECKS_MS,
  pullRequestChangeEventTypes,
  pullRequestWatchEndMessage,
  pullRequestWatchListenerId,
  pullRequestWatchMessage,
  pullRequestWatchSourceId,
} from "./pullRequestWatch.ts";

const ThreadPullRequestWatchJsonSchema = Schema.fromJsonString(ThreadPullRequestWatch);
const decodeThreadPullRequestWatchJsonOption = Schema.decodeOption(
  ThreadPullRequestWatchJsonSchema,
);
const encodeThreadPullRequestWatchJsonOption = Schema.encodeOption(
  ThreadPullRequestWatchJsonSchema,
);

/** Checks take minutes; faster sweeps waste the account's shared host quota. */
const SWEEP_MINUTES = 2;
const READ_FAILURE_LIMIT = 8;
/** Group reads in flight at once, inside the host's own request limit. */
const GROUP_READS = 4;
/** Without fingerprints, reread quiet PRs on snapshot changes or this interval to catch edits. */
const QUIET_REREAD_MS = 10 * 60_000;
/** Reread despite unchanged fingerprints; they miss review-thread comment edits. */
const FINGERPRINT_REREAD_MS = 30 * 60_000;

const isProviderError = Schema.is(PullRequestProviderError);

const providerFailureReason = (cause: Cause.Cause<PullRequestService.PullRequestError>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => null,
    onSome: (error) =>
      error._tag === "PullRequestOperationError" && isProviderError(error.cause)
        ? error.cause.reason
        : null,
  });

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

interface WatchTarget {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
  readonly watch: ThreadPullRequestWatch;
}

interface WatchGroup {
  readonly key: string;
  readonly targets: ReadonlyArray<WatchTarget>;
  readonly fingerprint: string;
}

interface LastRead {
  readonly at: number;
  readonly fingerprint: string;
  readonly inFlight: boolean;
  readonly remarksComplete: boolean;
  readonly watches: ReadonlySet<string>;
  readonly status: string | null;
  readonly remarks: string | null;
}

interface ReadPlan {
  readonly detail: boolean;
  readonly activity: boolean;
}

interface Wake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly includesRemarks?: boolean;
}

/** A wake a pass holds back so each thread gets one for everything the pass found. */
interface HeldWake {
  readonly groupKey: string;
  readonly target: WatchTarget;
  readonly next: ThreadPullRequestWatch | null;
  readonly endedWatch?: ThreadPullRequestWatch;
  readonly wake: Wake;
  readonly eventTypes: ReadonlyArray<string>;
  readonly reason?: WatchEndReason;
}

const watchKey = ({ thread, watch }: WatchTarget) => `${thread.id} ${watch.startedAt}`;

type WatchEndReason =
  | "merged"
  | "closed"
  | "unreadable"
  | "comment-limit"
  | "settled"
  | "subagent"
  | "stopped";

interface WatchLife {
  readonly threadId: string;
  readonly pullRequest: string;
  readonly startedAt: number;
  readonly headSha: string | null;
  readonly pushedAt: number;
  readonly longestQuietMs: number;
  readonly wakes: number;
  readonly reads: number;
}

const lifeKeyOf = (threadId: string, link: ThreadPullRequestLink, watch: ThreadPullRequestWatch) =>
  `${threadId} ${threadPullRequestKeyOf(link)} ${watch.startedAt}`;
const lifeKey = ({ thread, link, watch }: WatchTarget) => lifeKeyOf(thread.id, link, watch);

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

const snapshotFingerprint = ({ link }: WatchTarget) => {
  const snapshot = link.snapshot;
  return snapshot === null
    ? ""
    : [
        snapshot.state,
        snapshot.updatedAt,
        snapshot.checksState,
        snapshot.mergeability,
        snapshot.rebaseRequired,
        snapshot.reviewDecision,
        snapshot.isDraft,
      ].join(" ");
};

function planRead(
  group: WatchGroup,
  last: LastRead | undefined,
  fingerprint: ProviderChangeRequestWatchFingerprint | null,
  now: number,
): ReadPlan {
  if (last === undefined || group.targets.some((target) => !last.watches.has(watchKey(target)))) {
    return { detail: true, activity: true };
  }
  // Nothing on the host changes when the no-checks deadline passes, or when a push to another
  // branch clears a watch's answer, so either alone prompts a read.
  const checksDue = group.targets.some(
    ({ watch }) =>
      watch.checksPending === undefined ||
      (watch.checksAwaitedSince != null &&
        now - Date.parse(watch.checksAwaitedSince) >= PULL_REQUEST_WATCH_NO_CHECKS_MS),
  );
  if (fingerprint === null) {
    const read =
      last.inFlight ||
      !last.remarksComplete ||
      last.fingerprint !== group.fingerprint ||
      now - last.at >= QUIET_REREAD_MS;
    return { detail: read || checksDue, activity: read };
  }
  const activity =
    last.remarks !== fingerprint.remarks ||
    !last.remarksComplete ||
    now - last.at >= FINGERPRINT_REREAD_MS;
  return {
    detail:
      activity ||
      checksDue ||
      last.status !== fingerprint.status ||
      (last.inFlight && fingerprint.coversDetail !== true),
    activity,
  };
}

// Lets the orchestrator tell that a push cleared the answer while this read was in flight.
const checksPendingBeforeOf = ({ watch }: WatchTarget) =>
  watch.checksPending === undefined ? {} : { checksPendingBefore: watch.checksPending };

function watchesEqual(left: ThreadPullRequestWatch, right: ThreadPullRequestWatch): boolean {
  return (
    left.startedAt === right.startedAt &&
    left.headSha === right.headSha &&
    left.failedChecks.join("\n") === right.failedChecks.join("\n") &&
    left.passed === right.passed &&
    left.passedChecks.join("\n") === right.passedChecks.join("\n") &&
    (left.owedChecks ?? []).join("\n") === (right.owedChecks ?? []).join("\n") &&
    (left.awaitingApproval ?? []).join("\n") === (right.awaitingApproval ?? []).join("\n") &&
    (left.approvalAnnounced ?? false) === (right.approvalAnnounced ?? false) &&
    left.remarksThrough === right.remarksThrough &&
    left.remarkIds.join("\n") === right.remarkIds.join("\n") &&
    left.conflicting === right.conflicting &&
    left.rebaseRequired === right.rebaseRequired &&
    left.mergeQueueRemovalId === right.mergeQueueRemovalId &&
    left.wakes === right.wakes &&
    left.awaitingBaseline === right.awaitingBaseline &&
    left.checksAwaitedSince === right.checksAwaitedSince &&
    left.checksPending === right.checksPending &&
    left.until === right.until
  );
}

export class PullRequestWatchReactor extends Context.Service<
  PullRequestWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestWatchReactor") {}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;
  const eventBusOption = yield* Effect.serviceOption(EventBusService.EventBusService);
  const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
  const bootedAt = yield* Clock.currentTimeMillis;
  const lives = new Map<string, WatchLife>();
  const standaloneWatchStates = new Map<EventSourceId, ThreadPullRequestWatch>();
  let observedByPrKey = new Map<
    string,
    {
      readonly detail: PullRequestDetail;
      readonly remarks: ReadonlyArray<PullRequestComment> | null;
    }
  >();

  const lifeOf = (target: WatchTarget): WatchLife => {
    const existing = lives.get(lifeKey(target));
    if (existing !== undefined) return existing;
    const startedAt = Date.parse(target.watch.startedAt);
    const life: WatchLife = {
      threadId: target.thread.id,
      pullRequest: threadPullRequestKeyOf(target.link),
      startedAt,
      headSha: target.watch.headSha,
      pushedAt: startedAt,
      longestQuietMs: 0,
      wakes: 0,
      reads: 0,
    };
    lives.set(lifeKey(target), life);
    return life;
  };
  const woke = (target: WatchTarget) =>
    Effect.sync(() => {
      const life = lifeOf(target);
      lives.set(lifeKey(target), { ...life, wakes: life.wakes + 1 });
    });

  const reportEnd = Effect.fn("PullRequestWatchReactor.reportEnd")(function* (
    key: string,
    life: WatchLife,
    reason: WatchEndReason,
  ) {
    lives.delete(key);
    const now = yield* Clock.currentTimeMillis;
    const quietMs = now - life.pushedAt;
    yield* Effect.logInfo("pull request watch ended", {
      threadId: life.threadId,
      pullRequest: life.pullRequest,
      reason,
      minutes: minutes(now - life.startedAt),
      quietMinutes: minutes(quietMs),
      longestQuietMinutes: minutes(Math.max(life.longestQuietMs, quietMs)),
      wakes: life.wakes,
      reads: life.reads,
      partial: life.startedAt < bootedAt,
    });
  });
  const ended = (target: WatchTarget, reason: WatchEndReason) =>
    Effect.suspend(() => reportEnd(lifeKey(target), lifeOf(target), reason));

  const readFailures = new Map<string, number>();
  /** The last sweep's groups, whose pull requests get host change feeds. */
  let currentGroups: ReadonlyArray<WatchGroup> = [];
  // A pass reads watches and records new ones, so passes must not overlap.
  const passes = Semaphore.makeUnsafe(1);
  const lastReads = new Map<string, LastRead>();
  /**
   * Each thread's merge and close commands, by item, with the pull requests each names. One counts
   * while it runs and, if it succeeded, until the read at its end is done.
   */
  const agentEnds = new Map<ThreadId, Map<string, ReadonlySet<number> | "any">>();
  // The agent needs no wake for a merge or close it made itself. Anything ending later, as a
  // `--auto` merge does, is news.
  const endedByAgent = (target: WatchTarget) =>
    [...(agentEnds.get(target.thread.id)?.values() ?? [])].some(
      (named) => named === "any" || named.has(target.link.number),
    );
  const threadTails = new Map<
    string,
    {
      readonly fetchedAt: number;
      readonly visibleThrough: number;
      readonly tails: ReadonlyMap<
        string,
        { readonly count: number; readonly comments: ReadonlyArray<PullRequestComment> }
      >;
    }
  >();

  const identityOf = (link: ThreadPullRequestLink) => ({
    host: normalizeThreadPullRequestKey(link).host,
    repository: link.repository,
    number: link.number,
  });

  const syncEventBusWatchState = Effect.fn("PullRequestWatchReactor.syncEventBusWatchState")(
    function* (target: WatchTarget, next: ThreadPullRequestWatch | null) {
      if (Option.isNone(eventBusOption)) return;
      const eventBus = eventBusOption.value;
      const key = threadPullRequestKeyOf(target.link);
      const sourceId = pullRequestWatchSourceId(target.thread.id, key);
      const listenerId = pullRequestWatchListenerId(target.thread.id, key);
      if (next === null) {
        yield* retirePullRequestWatchBinding(eventBus, {
          threadId: target.thread.id,
          sourceId,
          listenerId,
          host: normalizeThreadPullRequestKey(target.link).host,
          repository: target.link.repository,
          number: target.link.number,
          url: target.link.url,
        });
        return;
      }
      const until = next.until ?? "checks";
      const awaitMode = until === "merged" || next.checksPending !== false ? "working" : "none";
      yield* eventBus
        .awaitListeners({
          threadId: target.thread.id,
          listenerIds: [listenerId],
          awaitMode,
        })
        .pipe(Effect.ignore);
    },
  );

  const ensureEventBusWatchListener = Effect.fn(
    "PullRequestWatchReactor.ensureEventBusWatchListener",
  )(function* (target: WatchTarget): Effect.fn.Return<boolean> {
    if (Option.isNone(eventBusOption)) return false;
    const eventBus = eventBusOption.value;
    const key = threadPullRequestKeyOf(target.link);
    const sourceId = pullRequestWatchSourceId(target.thread.id, key);
    const listenerId = pullRequestWatchListenerId(target.thread.id, key);
    const exists = yield* eventBus.hasListener(listenerId).pipe(Effect.orElseSucceed(() => false));
    if (exists) return true;
    // Domain watches started from web/mobile or present before upgrade may not yet have their
    // Event Bus source/listener bound when the first sweep lands; bind them idempotently here so
    // every watch entry point wakes consistently through the Event Bus.
    const identity = identityOf(target.link);
    const bound = yield* Effect.gen(function* () {
      const threadShell = yield* projections
        .getThreadProjection(target.thread.id)
        .pipe(Effect.orElseSucceed(() => null));
      yield* syncPullRequestWatchBinding(eventBus, {
        threadId: target.thread.id,
        sourceId,
        listenerId,
        host: identity.host,
        repository: identity.repository,
        number: identity.number,
        url: target.link.url,
        until: target.watch.until,
        checksPending: target.watch.checksPending,
        watchStartedAt: target.watch.startedAt,
        ...(threadShell !== null
          ? {
              runtimeMode: threadShell.thread.runtimeMode,
              interactionMode: threadShell.thread.interactionMode,
            }
          : {}),
      });
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
    return bound;
  });

  const PR_EVENT_PRIORITY: ReadonlyArray<string> = [
    "pr.merged",
    "pr.closed",
    "pr.conflict",
    "pr.checks_failed",
    "pr.review_received",
    "pr.comment_received",
    "pr.checks_passed",
    "pr.updated",
  ];

  const emitPullRequestEventBusEvents = Effect.fn(
    "PullRequestWatchReactor.emitPullRequestEventBusEvents",
  )(function* (input: {
    readonly batchKey?: string;
    readonly sourceId: EventSourceId;
    readonly scope: EventSource["scope"];
    readonly eventTypes: ReadonlyArray<string>;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
    readonly wake: Wake;
    readonly watchEnded?: boolean;
  }) {
    if (Option.isNone(eventBusOption)) return;
    const eventBus = eventBusOption.value;
    const orderedTypes =
      input.eventTypes.length > 0
        ? [...new Set(input.eventTypes)].toSorted((a, b) => {
            const ai = PR_EVENT_PRIORITY.indexOf(a);
            const bi = PR_EVENT_PRIORITY.indexOf(b);
            return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
          })
        : ["pr.updated"];
    // Emit every constituent PR change event in a single batch with deterministic eventIds so
    // exact listeners (e.g. `pr.review_received`) match while `pr.*` listeners receive ONE
    // consolidated EventGroup, and transient DB retries remain idempotent.
    const batchInputs = orderedTypes.map((eventType) => {
      const highUrgency =
        eventType === "pr.checks_failed" ||
        eventType === "pr.conflict" ||
        eventType === "pr.review_received";
      return {
        sourceId: input.sourceId,
        eventType,
        scope: input.scope,
        urgency: (highUrgency ? 4 : 3) as 3 | 4,
        title: input.wake.notification.summary,
        payload: {
          host: input.host,
          repository: input.repository,
          number: input.number,
          url: input.url,
          changes: orderedTypes,
          summary: input.wake.notification.summary,
          outcome: input.wake.notification.outcome,
          message: input.wake.text,
          watchEnded: input.watchEnded ?? false,
        },
      };
    });
    const eventIds =
      input.batchKey === undefined
        ? undefined
        : orderedTypes.map((eventType, index) =>
            StreamEventId.make(`evt:pr:${input.batchKey}:${index}:${eventType}`),
          );
    yield* eventBus
      .emitBatch(batchInputs, {
        authority: { kind: "system" },
        ...(eventIds === undefined ? {} : { eventIds }),
      })
      .pipe(Effect.retry({ times: 3, schedule: Schedule.spaced(Duration.millis(100)) }));
  });

  /**
   * The orchestrator applies this only while the same watch is on, so a stop or restart
   * that lands during the host read wins.
   */
  const record = Effect.fn("PullRequestWatchReactor.record")(function* (
    target: WatchTarget,
    next: ThreadPullRequestWatch | null,
    wake?: Wake,
    endedWatch?: ThreadPullRequestWatch,
  ) {
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${target.thread.id}:${uuid}`),
      threadId: target.thread.id,
      ...identityOf(target.link),
      startedAt: target.watch.startedAt,
      watch: next,
      ...checksPendingBeforeOf(target),
      ...(endedWatch === undefined ? {} : { endedWatch }),
      ...(wake === undefined
        ? {}
        : { wake: { ...wake, messageId: MessageId.make(`message:pr-watch:${uuid}`) } }),
    });
    yield* syncEventBusWatchState(target, next);
  });

  const giveUp = (target: WatchTarget, cause: Cause.Cause<PullRequestService.PullRequestError>) => {
    const error = Option.getOrUndefined(Cause.findErrorOption(cause));
    // The message is the host's own setup instruction, never the subprocess output in `cause`.
    const unusable =
      error?._tag === "PullRequestUnavailableError" && error.reason !== "provider-unsupported"
        ? error.message
        : null;
    return record(target, null, {
      text:
        unusable === null
          ? `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because it failed to read it from the host ${READ_FAILURE_LIMIT} times in a row. Check it yourself, and call watch_pull_request only if it is still open.`
          : `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because the T3 Code server cannot use the host: ${unusable} Fix that on the server, then call watch_pull_request only if it is still open.`,
      notification: {
        source: { kind: "monitor" },
        outcome: "failed",
        summary: `#${target.link.number}: stopped watching, ${unusable === null ? "could not read it" : "host not set up on the server"}`,
      },
    }).pipe(
      Effect.tap(() => woke(target)),
      Effect.catch(() => record(target, null)),
      Effect.tap(() => ended(target, "unreadable")),
    );
  };

  const readRemarks = Effect.fn("PullRequestWatchReactor.readRemarks")(
    function* (
      key: string,
      reference: PullRequestRef,
      activity: PullRequestActivity,
      now: number,
      rereadMs: number,
    ) {
      // Comment cursors cannot account for missing threads. Only finish a truncated read
      // when the host confirms that every thread was listed.
      if (activity.commentsTruncated && activity.reviewThreadsTruncated !== false) return null;

      const visibleThrough = activity.comments.reduce(
        (latest, comment) => Math.max(latest, Date.parse(comment.editedAt ?? comment.createdAt)),
        0,
      );
      const paginated = activity.reviewThreads.filter(
        (thread) => thread.nextCommentsCursor != null,
      );
      const cached = threadTails.get(key);
      // All tails share one watermark, so newer visible remarks or a changed thread must
      // refresh the entire group before any remarks can advance it.
      const reuse =
        cached !== undefined &&
        now - cached.fetchedAt < rereadMs &&
        cached.visibleThrough === visibleThrough &&
        cached.tails.size === paginated.length &&
        paginated.every(
          (thread) => cached.tails.get(thread.id)?.count === (thread.commentCount ?? 0),
        );
      const tails = new Map<
        string,
        { count: number; comments: ReadonlyArray<PullRequestComment> }
      >();
      const remarks = [...activity.comments];
      for (const thread of paginated) {
        let cursor = thread.nextCommentsCursor ?? null;
        const count = thread.commentCount ?? 0;
        let tail = reuse ? cached.tails.get(thread.id) : undefined;
        if (tail === undefined) {
          const comments = new Map<string, PullRequestComment>();
          const cursors = new Set<string>();
          let hidden = 0;
          while (cursor !== null) {
            if (cursors.has(cursor)) return null;
            cursors.add(cursor);
            const page: PullRequestThreadCommentsResult = yield* pullRequests.threadComments({
              ...reference,
              threadId: thread.id,
              cursor,
            });
            for (const comment of page.comments) {
              comments.set(comment.id, {
                ...comment,
                kind: "review-comment",
                path: thread.path,
                reviewState: null,
              });
            }
            hidden += page.hiddenCount ?? 0;
            cursor = page.nextCursor;
          }
          if (thread.comments.length + comments.size + hidden < count) return null;
          tail = { count, comments: [...comments.values()] };
        }
        tails.set(thread.id, tail);
        remarks.push(...tail.comments);
      }
      threadTails.set(key, {
        fetchedAt: reuse ? cached.fetchedAt : now,
        visibleThrough,
        tails,
      });
      return remarks.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    },
    Effect.catch((error) =>
      Effect.logWarning("pull request watch comment pagination failed", { error }).pipe(
        Effect.as(null),
      ),
    ),
    (effect, key) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            // A retry must refresh every tail before advancing the shared remark watermark.
            if (Exit.isFailure(exit) || exit.value === null) threadTails.delete(key);
          }),
        ),
      ),
  );

  /** Wakes the current pass found, sent by `sendHeld` once every read of the pass is done. */
  let held: Array<HeldWake> = [];
  const hold = (wake: HeldWake) => Effect.sync(() => void held.push(wake));

  const isWatchStillActive = Effect.fn("PullRequestWatchReactor.isWatchStillActive")(function* (
    target: WatchTarget,
  ): Effect.fn.Return<boolean> {
    const threads = yield* projections
      .getThreadsWithPullRequests(target.thread.id)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
    const thread = threads.find((entry) => entry.id === target.thread.id);
    if (thread === undefined) return false;
    const key = threadPullRequestKeyOf(target.link);
    const link = visibleThreadPullRequests(thread.pullRequests ?? []).find(
      (entry) => threadPullRequestKeyOf(entry) === key,
    );
    return link?.watch !== undefined && link.watch.startedAt === target.watch.startedAt;
  });

  const sendOne = Effect.fn("PullRequestWatchReactor.sendOne")(function* (item: HeldWake) {
    if (Option.isSome(eventBusOption)) {
      const key = threadPullRequestKeyOf(item.target.link);
      const sourceId = pullRequestWatchSourceId(item.target.thread.id, key);
      const identity = identityOf(item.target.link);
      const uuid = yield* random.uuidV4();
      yield* Effect.gen(function* () {
        if (!(yield* isWatchStillActive(item.target))) {
          return;
        }
        const hasListener = yield* ensureEventBusWatchListener(item.target);
        if (!hasListener) {
          // Do not advance or retire the watch baseline if Event Bus binding failed transiently;
          // retrying on the next pass preserves the transition and its wake.
          return;
        }
        // Commit the Orchestrator watch watermark and enqueue the replay-safe Event Bus
        // publication effect atomically in one transaction (zero lost wakes, zero ghost wakes).
        const dispatched = yield* engine.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`server:pr-watch:${item.target.thread.id}:${uuid}`),
          threadId: item.target.thread.id,
          ...identity,
          startedAt: item.target.watch.startedAt,
          watch: item.next,
          ...checksPendingBeforeOf(item.target),
          ...(item.endedWatch === undefined ? {} : { endedWatch: item.endedWatch }),
          ...(hasListener
            ? {
                eventBusPublish: [
                  {
                    batchKey: `${item.target.thread.id}:${key}:${uuid}`,
                    sourceId,
                    eventTypes: [...item.eventTypes],
                    host: identity.host,
                    repository: identity.repository,
                    number: identity.number,
                    url: item.target.link.url,
                    wakeText: item.wake.text,
                    wakeSummary: item.wake.notification.summary,
                    watchEnded: item.next === null,
                    watchStartedAt: item.target.watch.startedAt,
                    outcome: item.wake.notification.outcome,
                  },
                ],
              }
            : {}),
        });
        if (dispatched.storedEvents.length === 0) {
          return;
        }
        // When `hasListener && item.next === null`, post-publish cleanup runs inside the
        // `pr-watch.event-bus.publish` outbox effect AFTER emitBatch succeeds so the source and
        // listener are never deleted before the terminal event publishes.
        if (!(hasListener && item.next === null)) {
          yield* syncEventBusWatchState(item.target, item.next);
        }
        if (hasListener) {
          yield* woke(item.target);
        }
        if (item.reason !== undefined) {
          yield* ended(item.target, item.reason);
        }
      }).pipe(
        Effect.catchCause((cause) => {
          lastReads.delete(item.groupKey);
          return logFailure("pull request watch Event Bus update failed", {
            threadId: item.target.thread.id,
            pullRequest: item.groupKey,
          })(cause);
        }),
      );
      return;
    }
    yield* record(item.target, item.next, item.wake, item.endedWatch).pipe(
      Effect.tap(() => woke(item.target)),
      Effect.tap(() => (item.reason === undefined ? Effect.void : ended(item.target, item.reason))),
      Effect.catchCause((cause) => {
        lastReads.delete(item.groupKey);
        return logFailure("pull request watch update failed", {
          threadId: item.target.thread.id,
          pullRequest: item.groupKey,
        })(cause);
      }),
    );
  });

  const sendTogether = Effect.fn("PullRequestWatchReactor.sendTogether")(function* (
    items: readonly [HeldWake, ...ReadonlyArray<HeldWake>],
  ) {
    if (Option.isSome(eventBusOption)) {
      const uuid = yield* random.uuidV4();
      const activeItems: Array<{ readonly item: HeldWake; readonly hasListener: boolean }> = [];
      for (const item of items) {
        if (!(yield* isWatchStillActive(item.target))) continue;
        const hasListener = yield* ensureEventBusWatchListener(item.target);
        if (!hasListener) continue;
        activeItems.push({ item, hasListener });
      }
      if (activeItems.length === 0) {
        return;
      }
      const [activeFirst, ...activeRest] = activeItems;
      const activeFirstIdentity = identityOf(activeFirst!.item.target.link);
      const eventBusPublish = activeItems
        .filter((entry) => entry.hasListener)
        .map(({ item }) => {
          const itemKey = threadPullRequestKeyOf(item.target.link);
          const itemIdentity = identityOf(item.target.link);
          return {
            batchKey: `${item.target.thread.id}:${itemKey}:${uuid}`,
            sourceId: pullRequestWatchSourceId(item.target.thread.id, itemKey),
            eventTypes: [...item.eventTypes],
            host: itemIdentity.host,
            repository: itemIdentity.repository,
            number: itemIdentity.number,
            url: item.target.link.url,
            wakeText: item.wake.text,
            wakeSummary: item.wake.notification.summary,
            watchEnded: item.next === null,
            watchStartedAt: item.target.watch.startedAt,
            outcome: item.wake.notification.outcome,
          };
        });
      // Commit the batch watch watermark and enqueue transactional Event Bus publication in one
      // transaction; dispatch failure propagates so `sendHeld` can fall back cleanly to `sendOne`.
      const dispatched = yield* engine.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`server:pr-watch:${activeFirst!.item.target.thread.id}:${uuid}`),
        threadId: activeFirst!.item.target.thread.id,
        ...activeFirstIdentity,
        startedAt: activeFirst!.item.target.watch.startedAt,
        watch: activeFirst!.item.next,
        ...checksPendingBeforeOf(activeFirst!.item.target),
        ...(activeFirst!.item.endedWatch === undefined
          ? {}
          : { endedWatch: activeFirst!.item.endedWatch }),
        others: activeRest.map(({ item }) => ({
          ...identityOf(item.target.link),
          startedAt: item.target.watch.startedAt,
          watch: item.next,
          ...checksPendingBeforeOf(item.target),
          ...(item.endedWatch === undefined ? {} : { endedWatch: item.endedWatch }),
          ...(item.wake.includesRemarks === true ? { includesRemarks: true } : {}),
        })),
        ...(eventBusPublish.length > 0 ? { eventBusPublish } : {}),
      });
      if (dispatched.storedEvents.length === 0) {
        return;
      }
      for (const { item, hasListener } of activeItems) {
        if (!(hasListener && item.next === null)) {
          yield* syncEventBusWatchState(item.target, item.next);
        }
        if (hasListener) {
          yield* woke(item.target);
        }
        if (item.reason !== undefined) {
          yield* ended(item.target, item.reason);
        }
      }
      return;
    }
    const [first, ...rest] = items;
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${first.target.thread.id}:${uuid}`),
      threadId: first.target.thread.id,
      ...identityOf(first.target.link),
      startedAt: first.target.watch.startedAt,
      watch: first.next,
      ...checksPendingBeforeOf(first.target),
      ...(first.endedWatch === undefined ? {} : { endedWatch: first.endedWatch }),
      others: rest.map((item) => ({
        ...identityOf(item.target.link),
        startedAt: item.target.watch.startedAt,
        watch: item.next,
        ...checksPendingBeforeOf(item.target),
        ...(item.endedWatch === undefined ? {} : { endedWatch: item.endedWatch }),
        ...(item.wake.includesRemarks === true ? { includesRemarks: true } : {}),
      })),
      wake: {
        ...combinePullRequestWatchWakes([first.wake, ...rest.map((item) => item.wake)]),
        ...(first.wake.includesRemarks === true ? { includesRemarks: true } : {}),
        sections: items.map(({ wake }) => ({
          text: wake.text,
          outcome: wake.notification.outcome,
          summary: wake.notification.summary,
        })),
        messageId: MessageId.make(`message:pr-watch:${uuid}`),
      },
    });
    yield* Effect.forEach(
      items,
      (item) =>
        woke(item.target).pipe(
          Effect.andThen(item.reason === undefined ? Effect.void : ended(item.target, item.reason)),
        ),
      { discard: true },
    );
  });

  const sendHeld = Effect.suspend(() => {
    const byThread = new Map<string, Array<HeldWake>>();
    for (const item of held) {
      byThread.set(item.target.thread.id, [...(byThread.get(item.target.thread.id) ?? []), item]);
    }
    held = [];
    return Effect.forEach(
      byThread.values(),
      ([first, ...rest]) =>
        rest.length === 0
          ? sendOne(first!)
          : // A watch that ended or moved during the pass fails the whole command; each then
            // goes on its own, as the orchestrator decides for it alone.
            sendTogether([first!, ...rest]).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.forEach([first!, ...rest], sendOne, { discard: true }),
              ),
            ),
      { discard: true },
    );
  });

  const finished = (
    groupKey: string,
    target: WatchTarget,
    detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">,
  ) => {
    const reason = detail.state === "merged" ? "merged" : "closed";
    return endedByAgent(target)
      ? record(target, null).pipe(Effect.tap(() => ended(target, reason)))
      : hold({
          groupKey,
          target,
          next: null,
          wake: pullRequestWatchEndMessage({
            number: target.link.number,
            url: target.link.url,
            detail,
          }),
          eventTypes: [reason === "merged" ? "pr.merged" : "pr.closed"],
          reason,
        });
  };

  // A merged snapshot still gets one read, so the wake can name the merge commit.
  const endsWithoutRead = ({ thread }: WatchTarget): WatchEndReason | undefined =>
    thread.settledOverride === "settled" || thread.settledAt !== null
      ? "settled"
      : thread.lineage.relationshipToParent === "subagent"
        ? "subagent"
        : undefined;

  const eachTarget = <E>(
    group: WatchGroup,
    step: (target: WatchTarget) => Effect.Effect<void, E>,
  ) =>
    Effect.forEach(group.targets, (target) =>
      step(target).pipe(
        Effect.as(true),
        Effect.catchCause((cause) => {
          lastReads.delete(group.key);
          return logFailure("pull request watch update failed", {
            threadId: target.thread.id,
            pullRequest: group.key,
          })(cause).pipe(Effect.as(false));
        }),
      ),
    ).pipe(Effect.map((landed) => landed.every(Boolean)));

  // A merged PR's watch holds its thread from settling, so it must not wait out the host.
  const endMergedSnapshots = (group: WatchGroup) => {
    const merged = group.targets.filter((target) => target.link.snapshot?.state === "merged");
    return eachTarget({ ...group, targets: merged }, (target) =>
      target.link.snapshot ? finished(group.key, target, target.link.snapshot) : Effect.void,
    ).pipe(
      Effect.as({ ...group, targets: group.targets.filter((target) => !merged.includes(target)) }),
    );
  };

  const referenceOf = (group: WatchGroup) => {
    const first = group.targets[0]!;
    return { projectId: first.thread.projectId, ...identityOf(first.link) };
  };

  const fingerprintOf = (group: WatchGroup) =>
    pullRequests.watchFingerprint(referenceOf(group)).pipe(
      Effect.catchCause(
        (cause): Effect.Effect<ProviderChangeRequestWatchFingerprint | null | "paused"> =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : providerFailureReason(cause) === "rate-limited"
              ? Effect.succeed("paused")
              : Effect.logDebug("pull request watch fingerprint failed", {
                  pullRequest: group.key,
                  cause,
                }).pipe(Effect.as(null)),
      ),
    );

  const readGroup = Effect.fn("PullRequestWatchReactor.readGroup")(function* (
    group: WatchGroup,
    fingerprint: ProviderChangeRequestWatchFingerprint | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = lastReads.get(group.key);
    const plan = planRead(group, last, fingerprint, now);
    if (!plan.detail) return;
    if (
      last === undefined ||
      group.targets.some((target) => !last.watches.has(watchKey(target))) ||
      (fingerprint !== null && last.remarks !== fingerprint.remarks)
    ) {
      // A new watch or changed host remarks needs a fresh view of every tail.
      threadTails.delete(group.key);
    }
    const reference = referenceOf(group);
    // Invalidate cached reads before using the newer fingerprint; clients receive no notification.
    if (fingerprint !== null) yield* pullRequests.invalidate({ reference });
    const [detailRead, activityRead] = yield* Effect.all(
      [
        Effect.exit(pullRequests.detail({ ...reference, allowStale: false })),
        Effect.exit(
          plan.activity
            ? pullRequests.activity(reference).pipe(Effect.asSome)
            : Effect.succeed(Option.none<PullRequestActivity>()),
        ),
      ],
      { concurrency: 2 },
    );
    if (Exit.isFailure(detailRead)) {
      if (Cause.hasInterruptsOnly(detailRead.cause))
        return yield* Effect.failCause(detailRead.cause);
      lastReads.delete(group.key);
      const unended = yield* endMergedSnapshots(group);
      if (unended.targets.length === 0) {
        readFailures.delete(group.key);
        return;
      }
      const reason = providerFailureReason(detailRead.cause);
      if (reason === "rate-limited") return;
      // Transport and host failures can outlast the failure limit; keep the watch for recovery.
      if (reason === "failed") {
        readFailures.delete(group.key);
        return yield* Effect.failCause(detailRead.cause);
      }
      const failures = (readFailures.get(group.key) ?? 0) + 1;
      readFailures.set(group.key, failures);
      if (
        failures >= READ_FAILURE_LIMIT &&
        (yield* eachTarget(unended, (target) => giveUp(target, detailRead.cause)))
      ) {
        readFailures.delete(group.key);
      }
      return yield* Effect.failCause(detailRead.cause);
    }
    readFailures.delete(group.key);
    const detail = detailRead.value;
    for (const target of group.targets) {
      const life = lifeOf(target);
      const headSha = detail.headSha ?? life.headSha;
      const pushed = life.headSha !== null && headSha !== life.headSha;
      lives.set(lifeKey(target), {
        ...life,
        headSha,
        reads: life.reads + 1,
        ...(pushed
          ? { pushedAt: now, longestQuietMs: Math.max(life.longestQuietMs, now - life.pushedAt) }
          : {}),
      });
    }
    if (detail.state !== "open") {
      observedByPrKey.set(threadPullRequestKeyOf(group.targets[0]!.link), {
        detail,
        remarks: null,
      });
      lastReads.delete(group.key);
      return yield* eachTarget(group, (target) => finished(group.key, target, detail));
    }

    // A failed comments read leaves remarks incomplete, so the next pass reads them again;
    // checks, head and conflicts from the detail still reach the evaluator.
    if (Exit.isFailure(activityRead)) {
      threadTails.delete(group.key);
      if (providerFailureReason(activityRead.cause) !== "rate-limited") {
        yield* logFailure("pull request watch activity read failed", { pullRequest: group.key })(
          activityRead.cause,
        );
      }
    }
    const activity = Exit.isSuccess(activityRead)
      ? activityRead.value
      : Option.none<PullRequestActivity>();

    // Never advance the remark watermark past comments an incomplete read could have missed.
    const remarks = Option.isSome(activity)
      ? yield* readRemarks(
          group.key,
          reference,
          activity.value,
          now,
          fingerprint === null ? QUIET_REREAD_MS : FINGERPRINT_REREAD_MS,
        )
      : null;
    observedByPrKey.set(threadPullRequestKeyOf(group.targets[0]!.link), {
      detail,
      remarks,
    });
    lastReads.set(group.key, {
      at:
        plan.activity || last === undefined
          ? (threadTails.get(group.key)?.fetchedAt ?? now)
          : last.at,
      fingerprint: group.fingerprint,
      inFlight:
        detail.mergeability === "unknown" ||
        detail.checks.some((check) => check.status === "pending"),
      remarksComplete: plan.activity ? remarks !== null : (last?.remarksComplete ?? false),
      watches: new Set(group.targets.map(watchKey)),
      status: fingerprint?.status ?? null,
      remarks: fingerprint?.remarks ?? null,
    });
    yield* eachTarget(group, (target) => {
      const report = evaluatePullRequestWatch(target.watch, detail, remarks, now);
      if (report.changes.length > 0) {
        const wake = {
          ...pullRequestWatchMessage({
            number: target.link.number,
            url: target.link.url,
            baseBranch: detail.baseBranch,
            headSha: report.next.headSha,
            report,
          }),
          includesRemarks: report.changes.some((change) => change.kind === "remarks"),
        };
        const eventTypes = pullRequestChangeEventTypes(report.changes);
        // An ending watch keeps what this pass saw, so watching again starts from it.
        return hold(
          report.exhausted
            ? {
                groupKey: group.key,
                target,
                next: null,
                endedWatch: report.next,
                wake,
                eventTypes,
                reason: "comment-limit",
              }
            : { groupKey: group.key, target, next: report.next, wake, eventTypes },
        );
      }
      return watchesEqual(report.next, target.watch) ? Effect.void : record(target, report.next);
    });
  });

  const resolveCandidateProjectsForStandalonePr = Effect.fn(
    "PullRequestWatchReactor.resolveCandidateProjectsForStandalonePr",
  )(function* (): Effect.fn.Return<ReadonlyArray<ProjectId>> {
    if (Option.isNone(projectServiceOption)) return [];
    const projects = yield* projectServiceOption.value
      .listShells()
      .pipe(Effect.orElseSucceed(() => []));
    const served: Array<ProjectId> = [];
    for (const project of projects) {
      const serves = yield* pullRequests
        .servesProject(project.id)
        .pipe(Effect.orElseSucceed(() => false));
      if (serves) served.push(project.id);
    }
    return served.length > 0 ? served : projects.map((p) => p.id);
  });

  const pollStandalonePullRequestSources = Effect.fn(
    "PullRequestWatchReactor.pollStandalonePullRequestSources",
  )(function* (changed: string | undefined, coveredSourceIds: ReadonlySet<string>) {
    if (Option.isNone(eventBusOption)) return;
    const eventBus = eventBusOption.value;
    const sources = yield* eventBus
      .listSourcesByKind("pull_request", { enabledOnly: true })
      .pipe(Effect.orElseSucceed(() => []));
    const standalone = sources.filter(
      (source) =>
        source.config.kind === "pull_request" &&
        !isSystemManagedEventSourceId(source.id) &&
        !coveredSourceIds.has(source.id),
    );
    const activeIds = new Set(standalone.map((source) => source.id));
    for (const id of standaloneWatchStates.keys()) {
      if (!activeIds.has(id)) standaloneWatchStates.delete(id);
    }
    if (standalone.length === 0) return;

    const nowDt = yield* DateTime.now;
    const now = DateTime.toEpochMillis(nowDt);
    const nowIso = DateTime.formatIso(nowDt);
    let candidateProjectIds: ReadonlyArray<ProjectId> | undefined;

    for (const source of standalone) {
      const cfg = source.config;
      if (cfg.kind !== "pull_request") continue;
      const prKey = threadPullRequestKeyOf({
        host: cfg.host,
        repository: cfg.repository,
        number: cfg.number,
      });
      if (changed !== undefined && prKey !== changed) continue;

      let observed = observedByPrKey.get(prKey);
      if (observed === undefined) {
        if (candidateProjectIds === undefined) {
          candidateProjectIds = yield* resolveCandidateProjectsForStandalonePr();
        }
        if (candidateProjectIds.length === 0) continue;
        // Try served projects in order until one can authenticate & resolve cfg.host/cfg.repository.
        for (const projectId of candidateProjectIds) {
          const ref: PullRequestRef = {
            projectId,
            host: cfg.host,
            repository: cfg.repository,
            number: cfg.number,
            allowStale: false,
          };
          const detailResult = yield* pullRequests.detail(ref).pipe(Effect.result);
          if (detailResult._tag === "Failure") continue;
          const detail = detailResult.success;
          let remarks: ReadonlyArray<PullRequestComment> | null = null;
          if (detail.state === "open") {
            const actResult = yield* pullRequests.activity(ref).pipe(Effect.result);
            if (actResult._tag === "Success") {
              remarks = yield* readRemarks(
                `standalone:${prKey}`,
                ref,
                actResult.success,
                now,
                QUIET_REREAD_MS,
              );
            }
          }
          observed = { detail, remarks };
          observedByPrKey.set(prKey, observed);
          break;
        }
        if (observed === undefined) continue;
      }

      const { detail, remarks } = observed;
      const url = cfg.url ?? detail.url;
      if (detail.state !== "open") {
        const endEventType = detail.state === "merged" ? "pr.merged" : "pr.closed";
        const endWake = pullRequestWatchEndMessage({
          number: cfg.number,
          url,
          detail,
        });
        const emitted = yield* emitPullRequestEventBusEvents({
          sourceId: source.id,
          scope: source.scope,
          eventTypes: [endEventType],
          host: cfg.host,
          repository: cfg.repository,
          number: cfg.number,
          url,
          wake: endWake,
          watchEnded: true,
        }).pipe(Effect.result);
        if (emitted._tag === "Failure") {
          continue;
        }
        standaloneWatchStates.delete(source.id);
        yield* eventBus.setSourceRuntimeState(source.id, null).pipe(Effect.ignore);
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
            // Only disable the existing registration that produced this terminal event; never
            // resurrect a standalone source the user deleted or replaced while polling.
            onlyIf: (existing) =>
              existing !== null && existing.enabled && existing.updatedAt === source.updatedAt,
          })
          .pipe(Effect.ignore);
        continue;
      }

      // Restore persisted watch baseline across server restarts so CI transitions occurring while
      // the server was down are not misclassified as pre-existing baseline failures.
      let priorWatch = standaloneWatchStates.get(source.id);
      if (priorWatch === undefined) {
        const persistedJson = yield* eventBus
          .getSourceRuntimeState(source.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (persistedJson !== null) {
          const decodedWatch = decodeThreadPullRequestWatchJsonOption(persistedJson);
          if (Option.isSome(decodedWatch)) {
            priorWatch = decodedWatch.value;
          }
        }
      }
      const watermarkStart = source.lastFiredAt ?? source.createdAt ?? nowIso;
      const effectivePriorWatch: ThreadPullRequestWatch = priorWatch ?? {
        startedAt: source.createdAt || nowIso,
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: watermarkStart,
        remarkIds: [],
        conflicting: false,
        rebaseRequired: false,
        mergeQueueRemovalId: null,
        wakes: 0,
        awaitingBaseline: "all",
        checksAwaitedSince: nowIso,
        ...(cfg.until === "merged" ? { until: "merged" as const } : {}),
      };
      const report = evaluatePullRequestWatch(effectivePriorWatch, detail, remarks, now);
      const persistStandaloneState = (nextWatch: ThreadPullRequestWatch) => {
        standaloneWatchStates.set(source.id, nextWatch);
        const encoded = encodeThreadPullRequestWatchJsonOption(nextWatch);
        return Option.isSome(encoded)
          ? eventBus.setSourceRuntimeState(source.id, encoded.value).pipe(Effect.ignore)
          : Effect.void;
      };
      if (report.changes.length > 0) {
        const wake = pullRequestWatchMessage({
          number: cfg.number,
          url,
          baseBranch: detail.baseBranch,
          headSha: report.next.headSha,
          report,
        });
        const emitted = yield* emitPullRequestEventBusEvents({
          sourceId: source.id,
          scope: source.scope,
          eventTypes: pullRequestChangeEventTypes(report.changes),
          host: cfg.host,
          repository: cfg.repository,
          number: cfg.number,
          url,
          wake,
        }).pipe(Effect.result);
        if (emitted._tag === "Success") {
          yield* persistStandaloneState(report.next);
        }
      } else {
        yield* persistStandaloneState(report.next);
      }
    }
  });

  /** Every watch, or with `changed`, only that pull request's after its host reported a change. */
  // The sweep and change reads each name their own span.
  const pass = Effect.fnUntraced(function* (changed: string | undefined) {
    held = [];
    observedByPrKey = new Map();
    const threads = yield* projections.getThreadsWithPullRequests();
    const targets = threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
        link.watch === undefined ||
        (changed !== undefined && threadPullRequestKeyOf(link) !== changed)
          ? []
          : [{ thread, link, watch: link.watch }],
      ),
    );
    if (changed === undefined) {
      const present = new Set(targets.map(lifeKey));
      yield* Effect.forEach(
        [...lives].filter(([key]) => !present.has(key)),
        ([key, life]) => reportEnd(key, life, "stopped"),
        { discard: true },
      );
    }
    for (const target of targets) lifeOf(target);
    const byPullRequest = new Map<string, Array<WatchTarget>>();
    const ending: Array<readonly [WatchTarget, WatchEndReason]> = [];
    for (const target of targets) {
      const reason = endsWithoutRead(target);
      if (reason !== undefined) {
        ending.push([target, reason]);
        continue;
      }
      // Group by project because checkout access differs; one failure must not end another project's watches.
      const key = `${target.thread.projectId} ${threadPullRequestKeyOf(target.link)}`;
      byPullRequest.set(key, [...(byPullRequest.get(key) ?? []), target]);
    }
    const groups = [...byPullRequest].map(([key, members]): WatchGroup => ({
      key,
      targets: members,
      fingerprint: [...new Set(members.map(snapshotFingerprint))].toSorted().join("\n"),
    }));
    if (changed === undefined) {
      currentGroups = groups;
      for (const cache of [readFailures, lastReads, threadTails]) {
        for (const key of cache.keys()) if (!byPullRequest.has(key)) cache.delete(key);
      }
    }
    yield* Effect.forEach(
      ending,
      ([target, reason]) =>
        record(target, null).pipe(
          Effect.tap(() => ended(target, reason)),
          Effect.catchCause(
            logFailure("pull request watch stop failed", {
              threadId: target.thread.id,
              pullRequest: threadPullRequestKeyOf(target.link),
            }),
          ),
        ),
      { discard: true },
    );
    // Every fingerprint is asked for at once so the host can batch them, and each group reads
    // as soon as its own answer lands rather than waiting on the slowest host.
    const reads = yield* Semaphore.make(GROUP_READS);
    yield* Effect.forEach(
      groups,
      (group) =>
        // The host just reported a change, so a cached fingerprint may predate it.
        (changed === undefined
          ? Effect.void
          : pullRequests.invalidate({ reference: referenceOf(group) })
        ).pipe(
          Effect.andThen(fingerprintOf(group)),
          Effect.tap((fingerprint) => {
            const last = lastReads.get(group.key);
            // Open pull request views refresh only when the host state moved.
            return changed !== undefined &&
              fingerprint !== null &&
              fingerprint !== "paused" &&
              (last === undefined ||
                last.status !== fingerprint.status ||
                last.remarks !== fingerprint.remarks)
              ? pullRequests.invalidate({ reference: referenceOf(group) }, { notifyReaders: true })
              : Effect.void;
          }),
          Effect.flatMap((fingerprint) =>
            fingerprint === "paused"
              ? endMergedSnapshots(group).pipe(Effect.asVoid)
              : reads.withPermit(
                  readGroup(group, fingerprint).pipe(
                    Effect.catchCause(
                      logFailure("pull request watch check failed", { pullRequest: group.key }),
                    ),
                  ),
                ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* sendHeld;
    const coveredSourceIds = new Set(
      targets.map((target) =>
        pullRequestWatchSourceId(target.thread.id, threadPullRequestKeyOf(target.link)),
      ),
    );
    yield* pollStandalonePullRequestSources(changed, coveredSourceIds).pipe(
      Effect.catchCause(logFailure("standalone pull request source poll failed", {})),
    );
  }, passes.withPermit);

  const sweep = pass(undefined).pipe(
    Effect.catchCause(logFailure("pull request watch sweep failed", {})),
    Effect.withSpan("PullRequestWatchReactor.sweep"),
  );

  const pullRequestOf = (group: WatchGroup) => threadPullRequestKeyOf(group.targets[0]!.link);

  const readOnChange = (pullRequest: string) =>
    pass(pullRequest).pipe(
      Effect.catchCause(logFailure("pull request watch change read failed", { pullRequest })),
      Effect.withSpan("PullRequestWatchReactor.readOnChange"),
    );

  // A full read, since an unchanged fingerprint or snapshot would otherwise skip the detail.
  const readThreadWatches = (threadId: ThreadId) =>
    projections.getThreadsWithPullRequests(threadId).pipe(
      Effect.flatMap((threads) =>
        Effect.forEach(
          threads.flatMap((thread) =>
            visibleThreadPullRequests(thread.pullRequests ?? [])
              .filter((link) => link.watch !== undefined)
              .map((link) => [thread.projectId, threadPullRequestKeyOf(link)] as const),
          ),
          ([projectId, pullRequest]) =>
            // After any pass in flight, which could record a read from before the merge.
            passes
              .withPermit(Effect.sync(() => lastReads.delete(`${projectId} ${pullRequest}`)))
              .pipe(Effect.andThen(readOnChange(pullRequest))),
          { discard: true },
        ),
      ),
      Effect.catchCause(logFailure("pull request watch read after a merge failed", { threadId })),
    );

  const start: PullRequestWatchReactor["Service"]["start"] = Effect.fn(
    "PullRequestWatchReactor.start",
  )(function* () {
    // Reading a thread's watches as its agent's merge or close ends lets them end at once.
    const agentReads = yield* FiberMap.make<string>();
    const finished = new Set<string>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type === "run.updated") {
          // A run can stop before its command reports that it ended.
          const commands = agentEnds.get(event.threadId);
          if (commands === undefined || !isTerminalRunStatus(event.payload.status)) {
            return Effect.void;
          }
          for (const id of commands.keys()) if (!finished.has(id)) commands.delete(id);
          if (commands.size === 0) agentEnds.delete(event.threadId);
          return Effect.void;
        }
        if (event.type !== "turn-item.updated") return Effect.void;
        const item = event.payload;
        if (
          item.type !== "command_execution" ||
          finished.has(item.id) ||
          !isChangeRequestCloseCommand(item.input)
        ) {
          return Effect.void;
        }
        const commands = agentEnds.get(event.threadId) ?? new Map();
        agentEnds.set(event.threadId, commands);
        commands.set(item.id, changeRequestsClosedBy(item.input));
        if (isOrchestrationV2WorkActive(item.status)) return Effect.void;
        finished.add(item.id);
        const done = Effect.sync(() => {
          commands.delete(item.id);
          if (commands.size === 0 && agentEnds.get(event.threadId) === commands) {
            agentEnds.delete(event.threadId);
          }
        });
        // Some providers report a command that failed as completed.
        return Effect.andThen(
          item.status === "completed" && !commandIndicatesFailure(item) ? Effect.void : done,
          FiberMap.run(
            agentReads,
            item.id,
          )(readThreadWatches(event.threadId).pipe(Effect.ensuring(done))),
        );
      }).pipe(Effect.catchCause(logFailure("pull request watch command stream failed", {}))),
    );
    // One feed per pull request: the host keeps one subscription per pull request and account.
    const feeds = yield* FiberMap.make<string>();
    const follow = Effect.gen(function* () {
      const wanted = new Map(currentGroups.map((group) => [pullRequestOf(group), group]));
      const stale = Array.from(feeds, ([pullRequest]) => pullRequest).filter(
        (pullRequest) => !wanted.has(pullRequest),
      );
      yield* Effect.forEach(stale, (pullRequest) => FiberMap.remove(feeds, pullRequest), {
        discard: true,
      });
      for (const [pullRequest, group] of wanted) {
        // An ended feed restarts here, so a host that refused it is asked again each sweep.
        yield* FiberMap.run(feeds, pullRequest, { onlyIfMissing: true })(
          pullRequests.changes(referenceOf(group)).pipe(
            // A review sends an event per comment; those landing during a read make one more.
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
            Stream.runForEach(() => readOnChange(pullRequest)),
          ),
        );
      }
    });
    // A watch's first read is its baseline, so it reads now: CI that finishes before the next
    // sweep would otherwise be taken as old news and never wake the thread.
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type !== "thread.pull-request-synced") return Effect.void;
        const unread = visibleThreadPullRequests(event.payload.pullRequests ?? []).flatMap(
          (link) =>
            link.watch === undefined || lives.has(lifeKeyOf(event.threadId, link, link.watch))
              ? []
              : [threadPullRequestKeyOf(link)],
        );
        return Effect.forEach(new Set(unread), readOnChange, { discard: true });
      }).pipe(Effect.catchCause(logFailure("pull request watch event stream failed", {}))),
    );
    yield* forkParked(
      sweep.pipe(
        Effect.andThen(follow),
        Effect.repeat(Schedule.spaced(`${SWEEP_MINUTES} minutes`)),
        Effect.asVoid,
      ),
    );
  });

  return { start, sweep } satisfies PullRequestWatchReactor["Service"];
});

export const layer = Layer.effect(PullRequestWatchReactor, make);
