// @effect-diagnostics globalTimers:off - Shelf placement timers run in web and native clients, outside an Effect runtime.
import { waitingOnAgents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import { effectiveSnoozed, threadSnoozeWakeAt } from "./threadSettled.ts";

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
> &
  Partial<Pick<EnvironmentThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">>;

/** Working for shelf placement: the thread's own runs, or the pull request it is generating. */
export function isThreadWorkingInShelf(thread: WorkingThreadInput & ThreadKeyInput): boolean {
  return (
    isThreadWorking(thread) ||
    isPullRequestGenerating({ environmentId: thread.environmentId, threadId: thread.id })
  );
}

const threadKey = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;

type PullRequestGenerationKey = {
  readonly environmentId: EnvironmentThreadShell["environmentId"];
  readonly threadId: EnvironmentThreadShell["id"];
};

const pullRequestGenerationKey = (thread: PullRequestGenerationKey) =>
  `${thread.environmentId}:${thread.threadId}`;

// The PR is composed over the source-control RPC, not by a provider turn, so no thread
// shell reports it and clients track the generation here.
const pullRequestGenerations = new Map<string, number>();
const pullRequestGenerationListeners = new Set<() => void>();

export function subscribePullRequestGeneration(listener: () => void): () => void {
  pullRequestGenerationListeners.add(listener);
  return () => {
    pullRequestGenerationListeners.delete(listener);
  };
}

/** Counts a pull request generation on the thread until the returned release runs. */
export function beginPullRequestGeneration(thread: PullRequestGenerationKey): () => void {
  const key = pullRequestGenerationKey(thread);
  pullRequestGenerations.set(key, (pullRequestGenerations.get(key) ?? 0) + 1);
  for (const listener of pullRequestGenerationListeners) listener();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (pullRequestGenerations.get(key) ?? 1) - 1;
    if (remaining > 0) pullRequestGenerations.set(key, remaining);
    else pullRequestGenerations.delete(key);
    for (const listener of pullRequestGenerationListeners) listener();
  };
}

export function isPullRequestGenerating(thread: PullRequestGenerationKey): boolean {
  return pullRequestGenerations.has(pullRequestGenerationKey(thread));
}

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  // A stalled thread's latest run failed, but the server retries it, so it keeps working.
  if (thread.runtime?.stalled === true) return true;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  if (waitingOnAgents(thread)) return true;
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun"
>;

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => number | undefined,
): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
        observedReturnAt?.(thread) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "lastSnoozeWakeAt"
      | "snoozedEventListeners"
      | "activeOrderKey"
      | "pendingGuestMessageCount"
    >
  >;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
interface InboxTrackState {
  working: boolean;
  deadline: number | null;
  hasPlacement: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  settledOverride: string | null;
  settledAt: string | null;
  snoozedAt: string | null;
  snoozeWakeAt: string | null;
  activeOrderKey: string | null;
  endedAt: number | null;
  epoch: number;
}

const EMPTY_INBOX_RETURNS: ReadonlyMap<string, number> = new Map();

export function createInboxReturnTracker() {
  const keyOf = threadKey;
  const states = new Map<string, InboxTrackState>();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let observeEpoch = 0;
  let lastObservedWorking: ReadonlyMap<string, boolean> | null = null;
  let lastObservedReturns: ReadonlyMap<string, number> | null = null;
  let lastObserved: {
    readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
    readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
  } | null = null;
  const now = () => {
    // @effect-diagnostics-next-line globalDate:off - The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (knownNext?: number) => {
    let next = knownNext;
    if (next === undefined) {
      next = Infinity;
      for (const state of states.values()) {
        if (state.deadline !== null && state.deadline < next) next = state.deadline;
      }
    }
    if (next === Infinity) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const at = now();
        for (const [key, state] of states) {
          if (state.deadline !== null && state.deadline <= at) {
            state.working = false;
            state.deadline = null;
            returns.set(key, at);
          }
        }
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      // A generation starts and ends outside any shell update, so it repartitions too.
      const unsubscribeGeneration = subscribePullRequestGeneration(() => {
        version++;
        listener();
      });
      return () => {
        listeners.delete(listener);
        unsubscribeGeneration();
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
      readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
    } {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        returns.clear();
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        return { isWorking: isThreadWorkingInShelf, returnedAt: () => undefined };
      }
      observeEpoch += 1;
      const epoch = observeEpoch;
      const initialStateCount = states.size;
      let seenExisting = 0;
      let sawDuplicate = false;
      let workingChanged = false;
      let returnsChanged = false;
      let nextDeadline = Infinity;
      const at = now();
      let observedAt: string | undefined;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        const key = keyOf(thread);
        const previous = states.get(key);
        if (previous !== undefined) {
          if (previous.epoch === epoch) sawDuplicate = true;
          else seenExisting += 1;
        }
        const actual = isThreadWorkingInShelf(thread);
        const hasPlacement = actual || previous?.working === true;
        const archivedAt = hasPlacement ? (thread.archivedAt ?? null) : null;
        const deletedAt = hasPlacement ? (thread.deletedAt ?? null) : null;
        const pinnedAt = hasPlacement ? (thread.pinnedAt ?? null) : null;
        const settledOverride = hasPlacement ? (thread.settledOverride ?? null) : null;
        const settledAt = hasPlacement ? (thread.settledAt ?? null) : null;
        const snoozedAt = hasPlacement ? (thread.snoozedAt ?? null) : null;
        const activeOrderKey = hasPlacement ? (thread.activeOrderKey ?? null) : null;
        let snoozeWakeAt: string | null = null;
        if (hasPlacement) {
          snoozeWakeAt =
            threadSnoozeWakeAt(thread, {
              // @effect-diagnostics-next-line globalDate:off - Snooze checks compare wall-clock ISO times.
              now: (observedAt ??= new Date(at).toISOString()),
            }) ?? null;
        }
        const moved =
          previous !== undefined &&
          (previous.hasPlacement !== hasPlacement ||
            previous.archivedAt !== archivedAt ||
            previous.deletedAt !== deletedAt ||
            previous.pinnedAt !== pinnedAt ||
            previous.settledOverride !== settledOverride ||
            previous.settledAt !== settledAt ||
            previous.snoozedAt !== snoozedAt ||
            previous.snoozeWakeAt !== snoozeWakeAt ||
            previous.activeOrderKey !== activeOrderKey);
        const actionable =
          thread.hasPendingApprovals ||
          thread.hasPendingUserInput ||
          thread.pendingSubagentRequest != null ||
          (thread.pendingGuestMessageCount ?? 0) > 0 ||
          (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
          thread.runtime?.lastError != null ||
          thread.latestRun?.status === "failed";
        const excluded =
          thread.archivedAt != null ||
          thread.deletedAt != null ||
          thread.pinnedAt != null ||
          thread.settledOverride === "settled" ||
          effectiveSnoozed(thread, {
            // @effect-diagnostics-next-line globalDate:off - Snooze checks compare wall-clock ISO times.
            now: (observedAt ??= new Date(at).toISOString()),
          });
        // Only shelf placement is held: execution state and attention requests stay authoritative.
        const endedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
        // A run end already seen while the thread kept working (background subagents) is not stale.
        const endedLongAgo =
          endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous?.endedAt !== endedAt;
        const deadline =
          !actual && previous?.working && !actionable && !moved && !excluded && !endedLongAgo
            ? (previous.deadline ?? at + WORKING_EXIT_GRACE_MS)
            : null;
        const working = actual || (deadline !== null && deadline > at);
        if (previous?.working && !working) {
          if (returns.get(key) !== at) {
            returns.set(key, at);
            returnsChanged = true;
          }
        }
        const stateDeadline = working ? deadline : null;
        if (stateDeadline !== null && stateDeadline < nextDeadline) {
          nextDeadline = stateDeadline;
        }
        if (previous === undefined) {
          workingChanged = true;
          states.set(key, {
            working,
            deadline: stateDeadline,
            hasPlacement,
            archivedAt,
            deletedAt,
            pinnedAt,
            settledOverride,
            settledAt,
            snoozedAt,
            snoozeWakeAt,
            activeOrderKey,
            endedAt,
            epoch,
          });
        } else {
          if (previous.working !== working) workingChanged = true;
          previous.working = working;
          previous.deadline = stateDeadline;
          previous.hasPlacement = hasPlacement;
          previous.archivedAt = archivedAt;
          previous.deletedAt = deletedAt;
          previous.pinnedAt = pinnedAt;
          previous.settledOverride = settledOverride;
          previous.settledAt = settledAt;
          previous.snoozedAt = snoozedAt;
          previous.snoozeWakeAt = snoozeWakeAt;
          previous.activeOrderKey = activeOrderKey;
          previous.endedAt = endedAt;
          previous.epoch = epoch;
        }
      }
      if (seenExisting < initialStateCount) {
        for (const [key, state] of states) {
          if (state.epoch !== epoch) {
            states.delete(key);
            workingChanged = true;
            if (returns.delete(key)) returnsChanged = true;
          }
        }
      }
      schedule(sawDuplicate ? undefined : nextDeadline);
      if (lastObserved !== null && !workingChanged && !returnsChanged) {
        return lastObserved;
      }
      const observedWorking =
        lastObservedWorking !== null && !workingChanged
          ? lastObservedWorking
          : (() => {
              const map = new Map<string, boolean>();
              for (const [key, state] of states) map.set(key, state.working);
              return map;
            })();
      const observedReturns =
        lastObservedReturns !== null && !returnsChanged
          ? lastObservedReturns
          : returns.size === 0
            ? EMPTY_INBOX_RETURNS
            : new Map(returns);
      lastObservedWorking = observedWorking;
      lastObservedReturns = observedReturns;
      lastObserved = {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorkingInShelf(thread),
        returnedAt: (thread) => observedReturns.get(keyOf(thread)),
      };
      return lastObserved;
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorkingInShelf(thread),
    returnedAt: (thread: ThreadKeyInput) => returns.get(keyOf(thread)),
  };
}
