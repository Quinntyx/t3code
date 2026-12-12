import {
  MessageId,
  type EnvironmentId,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadWatch,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ThreadId,
  threadWatchListenerId,
  threadWatchSourceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as EventBusService from "../bots/EventBusService.ts";
import { peerSubscriptionCursorKey } from "../peer/PeerEventSync.ts";

/** Long enough for a quick child to finish in-call; anything longer becomes a watch. */
export const AGENT_THREAD_WAIT_MS = 60_000;

export type ThreadWatchOutcome =
  | { readonly kind: "ended"; readonly status: OrchestrationV2Run["status"] }
  | { readonly kind: "needs_input" }
  | { readonly kind: "gone" };

const OUTCOMES: Record<
  OrchestrationV2Run["status"],
  { readonly outcome: OrchestrationV2Notification["outcome"]; readonly verb: string }
> = {
  completed: { outcome: "completed", verb: "finished" },
  waiting: { outcome: "completed", verb: "finished" },
  failed: { outcome: "failed", verb: "failed" },
  cancelled: { outcome: "cancelled", verb: "was stopped" },
  interrupted: { outcome: "cancelled", verb: "was interrupted" },
  rolled_back: { outcome: "cancelled", verb: "was rolled back" },
  queued: { outcome: "unknown", verb: "ended" },
  preparing: { outcome: "unknown", verb: "ended" },
  starting: { outcome: "unknown", verb: "ended" },
  running: { outcome: "unknown", verb: "ended" },
};

export { threadWatchSourceId } from "@t3tools/contracts";

export function threadWatchOutcomeEventType(outcome: ThreadWatchOutcome): string {
  if (outcome.kind === "gone") return "thread.deleted";
  if (outcome.kind === "needs_input") return "thread.needs_input";
  if (outcome.status === "failed") return "thread.failed";
  if (
    outcome.status === "cancelled" ||
    outcome.status === "interrupted" ||
    outcome.status === "rolled_back"
  ) {
    return "thread.interrupted";
  }
  return "thread.completed";
}

export const registerThreadWatchOnEventBus = Effect.fn("registerThreadWatchOnEventBus")(function* (
  eventBus: EventBusService.EventBusService["Service"],
  input: {
    readonly watcherThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetEnvironmentId?: EnvironmentId | undefined;
    readonly targetRunId?: RunId | undefined;
    readonly targetTitle?: string | undefined;
    readonly waitStartedAt?: string | undefined;
    readonly initialCursor?:
      | { readonly remoteLogId: string; readonly lastSeenSeq: number }
      | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
) {
  const sourceId = threadWatchSourceId(
    input.watcherThreadId,
    input.targetThreadId,
    input.targetEnvironmentId,
  );
  const listenerId = threadWatchListenerId(
    input.watcherThreadId,
    input.targetThreadId,
    input.targetEnvironmentId,
  );
  const label = input.targetTitle?.trim() || input.targetThreadId;
  const isRemote = input.targetEnvironmentId !== undefined;

  // Create the source DISABLED first so the local listener can bind its foreign key cleanly
  // without racing ThreadWatchReactor.checkNewSources before the listener exists, then enable
  // the source AFTER the listener is registered and awaited so any already-finished target run
  // is guaranteed to hit the attached listener.
  const effectiveWaitStartedAt = input.waitStartedAt ?? DateTime.formatIso(yield* DateTime.now);
  yield* eventBus.syncSystemSource({
    id: sourceId,
    name: `Watch thread: ${label}`,
    icon: "eye",
    enabled: false,
    scope: { kind: "thread", threadId: input.watcherThreadId },
    config: {
      kind: "thread_watch",
      targetThreadId: input.targetThreadId,
      ...(input.targetEnvironmentId !== undefined
        ? { targetEnvironmentId: input.targetEnvironmentId }
        : {}),
      ...(input.targetRunId !== undefined ? { targetRunId: input.targetRunId } : {}),
      ...(input.targetTitle !== undefined ? { targetTitle: input.targetTitle } : {}),
      waitStartedAt: effectiveWaitStartedAt,
    },
    defaultUrgency: 3,
    nextFireAt: null,
  });

  const remotePromptTemplate = isRemote
    ? `Thread "${label}" you waited on (threadId ${input.targetThreadId}, environmentId ${input.targetEnvironmentId}) reported an update. Read it with t3_thread_read before you continue.`
    : undefined;

  const watchFilters = [
    { fieldPath: "threadId", equals: input.targetThreadId },
    ...(input.targetRunId !== undefined ? [{ fieldPath: "runId", equals: input.targetRunId }] : []),
  ];

  // Seed/advance the remote peer cursor BEFORE creating/enabling the remote listener so no
  // concurrent PeerEventSync sweep can ever pull from afterSeq = 0 and replay stale history.
  if (isRemote && input.initialCursor !== undefined && input.targetEnvironmentId !== undefined) {
    const cursorKey = peerSubscriptionCursorKey({ listenerId });
    const existingCursor = yield* eventBus
      .getPeerCursor(input.targetEnvironmentId, cursorKey)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      existingCursor === null ||
      existingCursor.remoteLogId !== input.initialCursor.remoteLogId ||
      existingCursor.lastSeenSeq < input.initialCursor.lastSeenSeq
    ) {
      yield* eventBus.upsertPeerCursor({
        sourceEnvironmentId: input.targetEnvironmentId,
        sourceId: cursorKey,
        remoteLogId: input.initialCursor.remoteLogId,
        lastSeenSeq: input.initialCursor.lastSeenSeq,
        ...(existingCursor !== null
          ? {
              expectedPreviousLogId: existingCursor.remoteLogId,
              expectedPreviousSeq: existingCursor.lastSeenSeq,
            }
          : {}),
      });
    }
  }

  yield* eventBus.upsertListener(
    {
      id: listenerId,
      name: `Thread: ${label}`,
      enabled: true,
      once: true,
      awaitMode: "working",
      blocking: false,
      owner: { kind: "thread", threadId: input.watcherThreadId },
      scope: isRemote
        ? { kind: "thread", threadId: input.targetThreadId }
        : { kind: "thread", threadId: input.watcherThreadId },
      sourceEnvironmentId: input.targetEnvironmentId ?? null,
      sourceId: isRemote ? null : sourceId,
      eventTypePattern: "thread.*",
      filters: watchFilters,
      action: {
        kind: "thread_wake",
        threadId: input.watcherThreadId,
        ...(remotePromptTemplate !== undefined ? { promptTemplate: remotePromptTemplate } : {}),
      },
      ...(input.runtimeMode !== undefined ? { runtimeModeCeiling: input.runtimeMode } : {}),
      ...(input.interactionMode !== undefined
        ? { interactionModeCeiling: input.interactionMode }
        : {}),
    },
    { systemKind: "thread_watch", authority: { kind: "system" } },
  );

  // Enable the watch source now that the listener is durably bound (and before awaitListeners
  // validates that the local source is enabled).
  yield* eventBus.syncSystemSource({
    id: sourceId,
    name: `Watch thread: ${label}`,
    icon: "eye",
    enabled: true,
    scope: { kind: "thread", threadId: input.watcherThreadId },
    config: {
      kind: "thread_watch",
      targetThreadId: input.targetThreadId,
      ...(input.targetEnvironmentId !== undefined
        ? { targetEnvironmentId: input.targetEnvironmentId }
        : {}),
      ...(input.targetRunId !== undefined ? { targetRunId: input.targetRunId } : {}),
      ...(input.targetTitle !== undefined ? { targetTitle: input.targetTitle } : {}),
      waitStartedAt: effectiveWaitStartedAt,
    },
    defaultUrgency: 3,
    nextFireAt: null,
  });

  yield* eventBus.awaitListeners({
    threadId: input.watcherThreadId,
    listenerIds: [listenerId],
    awaitMode: "working",
  });

  return { sourceId, listenerId };
});

/** The message that wakes `watcherThreadId` once, with ids a retry repeats instead of resending. */
export function threadWatchWake(
  watcherThreadId: ThreadId,
  watch: OrchestrationV2ThreadWatch,
  outcome: ThreadWatchOutcome,
): {
  readonly messageId: MessageId;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
} {
  const name = watch.title === undefined ? "The thread" : `Thread "${watch.title}"`;
  const target = `threadId ${watch.threadId}${
    watch.environmentId === undefined ? "" : `, environmentId ${watch.environmentId}`
  }`;
  const label = watch.title ?? "Watched thread";
  const reported =
    outcome.kind === "ended"
      ? {
          text: `${name} you waited on (${target}) ${OUTCOMES[outcome.status].verb}. Read it with t3_thread_read before you continue.`,
          outcome: OUTCOMES[outcome.status].outcome,
          summary: `${label} ${OUTCOMES[outcome.status].verb}`,
        }
      : outcome.kind === "needs_input"
        ? {
            text: `${name} you waited on (${target}) stopped to ask for input. Read it with t3_thread_read. Answer it with t3_pending_request if the answer follows from your task, otherwise ask the user. Call t3_thread_wait again to keep waiting.`,
            outcome: "updated" as const,
            summary: `${label} needs input`,
          }
        : {
            text: `${name} you waited on (${target}) was deleted or can no longer be reached.`,
            outcome: "cancelled" as const,
            summary: `${label} is gone`,
          };
  return {
    messageId: MessageId.make(
      `message:thread-watch:${watcherThreadId}:${watch.environmentId ?? "here"}:${watch.threadId}:${watch.startedAt}`,
    ),
    text: reported.text,
    notification: {
      source: { kind: "monitor" },
      outcome: reported.outcome,
      summary: reported.summary,
    },
  };
}
