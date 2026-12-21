import {
  isListedThreadLineage,
  type CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";

/**
 * Collects a top-level thread and its owned same-project descendants (subagents, side chats)
 * in deterministic parent-before-child BFS order, excluding independent listed forks.
 */
export function collectOwnedMoveFamily<
  T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">,
>(root: T, sameProjectThreads: ReadonlyArray<T>): ReadonlyArray<T> {
  const family: Array<T> = [root];
  const seen = new Set<ThreadId>([root.id]);
  let frontier: ReadonlyArray<ThreadId> = [root.id];
  while (frontier.length > 0) {
    const frontierSet = new Set<ThreadId>(frontier);
    const nextLevel = sameProjectThreads
      .filter(
        (candidate) =>
          !seen.has(candidate.id) &&
          !isListedThreadLineage(candidate.lineage) &&
          candidate.lineage.parentThreadId !== null &&
          frontierSet.has(candidate.lineage.parentThreadId),
      )
      .toSorted((left, right) => left.id.localeCompare(right.id));
    for (const candidate of nextLevel) {
      seen.add(candidate.id);
      family.push(candidate);
    }
    frontier = nextLevel.map((candidate) => candidate.id);
  }
  return family;
}

/**
 * Orders an arbitrary set of project threads deterministically parent-before-child so multi-thread
 * lock acquisition matches Orchestrator's parent-before-child lock order without deadlocks.
 */
export function orderThreadsParentFirst<
  T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">,
>(threads: ReadonlyArray<T>): ReadonlyArray<T> {
  const byId = new Map<ThreadId, T>(threads.map((thread) => [thread.id, thread]));
  const ordered: Array<T> = [];
  const seen = new Set<ThreadId>();
  const roots = threads
    .filter(
      (thread) =>
        thread.lineage.parentThreadId === null || !byId.has(thread.lineage.parentThreadId),
    )
    .toSorted((left, right) => left.id.localeCompare(right.id));
  for (const root of roots) {
    let frontier: ReadonlyArray<T> = [root];
    while (frontier.length > 0) {
      const frontierIds = new Set<ThreadId>();
      for (const item of frontier) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        ordered.push(item);
        frontierIds.add(item.id);
      }
      frontier = threads
        .filter(
          (candidate) =>
            !seen.has(candidate.id) &&
            candidate.lineage.parentThreadId !== null &&
            frontierIds.has(candidate.lineage.parentThreadId),
        )
        .toSorted((left, right) => left.id.localeCompare(right.id));
    }
  }
  for (const thread of threads.toSorted((left, right) => left.id.localeCompare(right.id))) {
    if (!seen.has(thread.id)) {
      seen.add(thread.id);
      ordered.push(thread);
    }
  }
  return ordered;
}
export type ThreadMovableCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "deleted" | "unfinished_work" | "running_delegated_tasks";
      readonly reason: string;
    };

const threadMoveHasUnfinishedWork = (
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests">,
): boolean =>
  projection.runs.some(
    (run) =>
      run.status !== "completed" &&
      run.status !== "failed" &&
      run.status !== "cancelled" &&
      run.status !== "interrupted" &&
      run.status !== "rolled_back",
  ) || projection.runtimeRequests.some((request) => request.status === "pending");

const threadMoveHasRunningDelegatedTasks = (
  subagents: OrchestrationV2ThreadProjection["subagents"],
): boolean =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      (task.status === "pending" || task.status === "running" || task.status === "waiting"),
  );

export const checkThreadMovable = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "subagents"
  >,
): ThreadMovableCheckResult => {
  if (projection.thread.deletedAt !== null) {
    return { ok: false, kind: "deleted", reason: "is deleted." };
  }
  if (threadMoveHasUnfinishedWork(projection)) {
    return {
      ok: false,
      kind: "unfinished_work",
      reason: "is still working. Finish or stop it first.",
    };
  }
  if (threadMoveHasRunningDelegatedTasks(projection.subagents)) {
    return {
      ok: false,
      kind: "running_delegated_tasks",
      reason: "has running delegated tasks. Wait for them or cancel them before moving.",
    };
  }
  return { ok: true };
};

export interface ThreadProjectMovePlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export const planThreadProjectMove = Effect.fn("ThreadProjectMove.planThreadProjectMove")(
  function* (input: {
    readonly commandId: CommandId;
    readonly thread: OrchestrationV2ThreadProjection["thread"];
    readonly targetProjectId: ProjectId;
    readonly worktreePath: string | null;
    readonly worktreeRepositoryRoot?: string | null | undefined;
    readonly branch?: string | null | undefined;
    readonly baseBranch?: string | null | undefined;
    readonly liveSessionsToDetach?: ReadonlyArray<OrchestrationV2ProviderSession> | undefined;
    readonly now: DateTime.Utc;
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  }): Effect.fn.Return<ThreadProjectMovePlan, IdAllocator.IdAllocatorV2Error> {
    const {
      commandId,
      thread,
      targetProjectId,
      worktreePath,
      worktreeRepositoryRoot,
      branch,
      baseBranch,
      now,
    } = input;
    const liveSessions = input.liveSessionsToDetach ?? [];
    const events: Array<OrchestrationV2DomainEvent> = [];
    const effects: Array<PendingOrchestrationEffectV2> = [];

    const metadataEventId = yield* input.idAllocator.allocate.event({
      threadId: thread.id,
      commandId,
    });
    events.push({
      id: metadataEventId,
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        ...thread,
        projectId: targetProjectId,
        worktreePath,
        ...(worktreeRepositoryRoot === undefined ? {} : { worktreeRepositoryRoot }),
        ...(branch === undefined ? {} : { branch }),
        ...(baseBranch === undefined ? {} : { baseBranch }),
        updatedAt: now,
      },
    });

    for (const session of liveSessions) {
      const sessionEventId = yield* input.idAllocator.allocate.event({
        threadId: thread.id,
        commandId,
      });
      events.push({
        id: sessionEventId,
        type: "provider-session.detached",
        threadId: thread.id,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          reason: "Workspace changed.",
        },
      });
      effects.push({
        id: `effect:${commandId}:provider-session.detach:${session.id}`,
        commandId,
        threadId: thread.id,
        request: {
          type: "provider-session.detach",
          providerSessionId: session.id,
          detail: "Workspace changed.",
        },
      });
    }

    return { events, effects };
  },
);
