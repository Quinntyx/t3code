import type {
  OrchestrationV2ThreadLinkMetadata,
  GuestShareId,
  OrchestrationV2EmailRequestStatus,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
} from "@t3tools/contracts";
import {
  failedRunIsStalled,
  latestExecutedRun,
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
  overloadedRun,
  runRanAfter,
  stalledRun,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadIssueKeysEqual } from "@t3tools/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../sourceControl/threadPullRequests.ts";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type ChatAttachment,
  CommandId,
  type GuestMessageId,
  isCompactionCommandMessage,
  isDeliveredProviderTurn,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  isTimeSnoozeListenerId,
  MessageId,
  timeSnoozeEventId,
  timeSnoozeListenerId,
  type NodeId,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2Notification,
  type OrchestrationV2StallRecoveryUpdate,
  type OrchestrationV2ServerCommand,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentFailure,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  parseGoalCommand,
  orchestrationV2RunWorkStartedAt,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderInteractionMode,
  isRuntimeModeAbove,
  resolveProviderInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
  type ProviderSessionId,
  RunId,
  RuntimeMode,
  ThreadLinkedPullRequest,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
  managedRuntimeModeCeilingMessage,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { modelSwitchSince } from "./modelSwitch.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";
import { outputRequestProblem } from "./runOutput.ts";
import { recordThreadOpen } from "@t3tools/shared/paletteSearch";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  hasPendingBackgroundSubagent,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import {
  CommandPolicyV2,
  followUpOwnerRun,
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
} from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import {
  ContextHandoffServiceV2,
  readForkHistoryItems,
  readInheritedHandoffItems,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isRestartContinuationSource,
  runOutcome,
} from "./RestartBackgroundNote.ts";
import {
  isBufferedProviderNotification,
  isUndeliveredMailboxSteer,
} from "./NotificationMailbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import {
  decideGuestMessageSend,
  guestShareAfterCancelledSend,
  releasedGuestAttachmentIds,
  withoutGuestAttribution,
  decideGuestShareCommand,
  type GuestShareCommand,
} from "./GuestShareDecider.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import type { OrchestrationEffectRequestV2, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  narrowToCeiling,
  type RuntimeModeCeiling,
  runtimeModeCeilingRefusal,
  threadsStartingWork,
} from "./DispatchModeLimit.ts";
import {
  applyToProjection,
  emptyProjection,
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { isAutomaticCompletionRun, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { isRuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  makeSubagentChildThread,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  forkableSourceRunStatusError,
  isForkableSourceRunStatus,
  ThreadForkServiceV2,
} from "./ThreadForkService.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import {
  checkThreadMovable,
  collectOwnedMoveFamily,
  planThreadProjectMove,
} from "./ThreadProjectMove.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorThreadAlreadyExistsError extends Schema.TaggedError<OrchestratorThreadAlreadyExistsError>()(
  "OrchestratorThreadAlreadyExistsError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} already exists. Use a new thread id.`;
  }
}

export class OrchestratorCommandRejectedError extends Schema.TaggedError<OrchestratorCommandRejectedError>()(
  "OrchestratorCommandRejectedError",
  { commandId: CommandId, commandType: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Orchestration command ${this.commandType} (${this.commandId}) was rejected before commit.`;
  }
}

export class OrchestratorProjectionError extends Schema.TaggedError<OrchestratorProjectionError>()(
  "OrchestratorProjectionError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);

export class OrchestratorDomainEventStreamError extends Schema.TaggedError<OrchestratorDomainEventStreamError>()(
  "OrchestratorDomainEventStreamError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed while streaming orchestration domain events.";
  }
}

export class OrchestratorProviderAdapterError extends Schema.TaggedError<OrchestratorProviderAdapterError>()(
  "OrchestratorProviderAdapterError",
  {
    commandId: CommandId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter failed while dispatching orchestration command ${this.commandId}.`;
  }
}

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<OrchestratorSubagentThreadReadOnlyError>()(
  "OrchestratorSubagentThreadReadOnlyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

export class OrchestratorThreadAboveModeLimitError extends Schema.TaggedError<OrchestratorThreadAboveModeLimitError>()(
  "OrchestratorThreadAboveModeLimitError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    mode: Schema.Literals(["runtime", "interaction"]),
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} now runs in ${this.runtimeMode}/${this.interactionMode} mode, above what this caller may change.`;
  }
}

export class OrchestratorProviderSelectionBusyError extends Schema.TaggedError<OrchestratorProviderSelectionBusyError>()(
  "OrchestratorProviderSelectionBusyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has an active turn. Wait for it to finish, then retry the provider selection change.`;
  }
}

const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);

/** The ceiling refusal under however many dispatch errors wrapped it on the way out. */
function runtimePolicyCeilingCause(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isRuntimePolicyAboveCeilingError(current) ? current : undefined;
}

export class OrchestratorRuntimeModeAboveCeilingError extends Schema.TaggedError<OrchestratorRuntimeModeAboveCeilingError>()(
  "OrchestratorRuntimeModeAboveCeilingError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    refused: Schema.Literals(["mode", "turn"]),
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    const limit = managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode);
    return this.refused === "turn" ? `${limit} Switch this thread's mode to continue.` : limit;
  }
}

export class OrchestratorCommandPreviouslyRejectedError extends Schema.TaggedError<OrchestratorCommandPreviouslyRejectedError>()(
  "OrchestratorCommandPreviouslyRejectedError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was previously rejected: ${this.detail}`;
  }
}

export class OrchestratorCommandIdConflictError extends Schema.TaggedError<OrchestratorCommandIdConflictError>()(
  "OrchestratorCommandIdConflictError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    receiptThreadId: ThreadId,
    commandThreadId: ThreadId,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was already handled for thread ${this.receiptThreadId} and cannot be replayed for ${this.commandThreadId}.`;
  }
}

export const OrchestratorV2Error = Schema.Union([
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

type RunInterruptCommand = Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }> & {
  readonly allowAlreadySettled?: true;
};
type DispatchCommand =
  | Exclude<OrchestrationV2ServerCommand, { readonly type: "run.interrupt" }>
  | RunInterruptCommand;

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; analytics skip it. */
  readonly replayed?: true;
}

export interface OrchestratorV2Shape {
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Commits cancellation with the child's Stop after descendants accept stopping. */
  readonly cancelDelegatedTask: <E, R>(input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>;
    readonly stopDescendants: (
      dispatch: OrchestratorV2Shape["dispatch"],
    ) => Effect.Effect<void, E, R>;
  }) => Effect.Effect<void, E | OrchestratorV2Error, R>;
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly dispatch: (
    command: DispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly autoArmStallRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly stallRecovery: OrchestrationV2StallRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  readonly findGuestShareThreadId: (
    shareId: GuestShareId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly listPreviousAgents: (
    input: Parameters<ProjectionStoreV2["Service"]["listPreviousAgents"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["listPreviousAgents"]>>,
    OrchestratorV2Error
  >;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "t3/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

/**
 * Stamp at wake start; queued prompts lack start times and delegated results jump the queue.
 * Auto-drained agent messages continue active work; explicit queue starts reset it.
 */
function wakeWorkStartedAt(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  trigger: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "senderThreadId"
  > & {
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
  },
  delivery: "immediate" | "automatic-queue" | "explicit-queue" = "immediate",
): Pick<OrchestrationV2Run, "workStartedAt"> {
  if (
    trigger.notification === undefined &&
    trigger.delegatedCompletion === undefined &&
    trigger.restartContinuationOfRunId === undefined &&
    !(
      trigger.createdBy === "agent" &&
      trigger.creationSource === "mcp" &&
      trigger.senderThreadId !== undefined &&
      (delivery === "automatic-queue" ||
        (delivery === "immediate" &&
          projection.subagents.some(
            (subagent) =>
              subagent.origin === "app_owned" && subagent.childThreadId === trigger.senderThreadId,
          )))
    )
  ) {
    return {};
  }
  const previous = projection.runs
    .flatMap((run) => (run.startedAt === null ? [] : [{ run, startedAt: run.startedAt }]))
    .toSorted(
      (left, right) =>
        DateTime.Order(right.startedAt, left.startedAt) || right.run.ordinal - left.run.ordinal,
    )[0]?.run;
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "thread.create":
    case "thread.machine-import":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-share.close":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.project.adopt-folder":
    case "thread.project.move":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.interrupt.unresponsive":
    case "thread.stop":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.start":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "secret_request.record":
    case "email_request.record":
    case "link_request.record":
    case "feedback_request.record":
      return command.threadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
  }
}

/**
 * Whether recording `next` replaces an email card's `current` status. A card is answered once,
 * except that a send outranks a close that raced it: the card must not hide mail that left.
 */
export const emailRecordReplaces = (
  current: OrchestrationV2EmailRequestStatus,
  next: OrchestrationV2EmailRequestStatus,
) => (current === "pending" ? next !== "pending" : current === "cancelled" && next === "sent");

// Validate before resolving the request: adapters may otherwise coerce unusable answers.
const decodeUserInputAnswers = Schema.decodeUnknownEffect(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" or
// an agent's placeholder. Any other title on a thread without messages was chosen on purpose.
// A fork or side chat starts with a title its first message replaces, so only a rename keeps it.
function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  if (thread.titleRenamed === true) return true;
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== "New thread" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}

function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;
const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "T3 Code could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

function withoutPreparationResult(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  const { output: _output, exitCode: _exitCode, outputIndicatesFailure: _failure, ...rest } = item;
  return rest;
}

/** Stop ended this task, so its result is not delivered to the parent agent. */
function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
}

function askedForLinkedMachine(
  card: Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>,
  linked: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
): boolean {
  if (card.requestedAccess !== linked.requestedAccess) return false;
  if (card.environmentId !== undefined) return card.environmentId === linked.linkedEnvironmentId;
  if (card.url !== undefined) return linked.url !== undefined && card.url === linked.url;
  const normalize = (text: string | undefined) => text?.trim().toLowerCase() ?? "";
  const hint = normalize(card.hint);
  return hint !== "" && hint === normalize(linked.hint) && hint === normalize(linked.linkedLabel);
}

// A workspace change detaches the session, which can settle the calling run at once. Queuing its
// follow-up in a later command would let a delegated task report its result before that exists.
function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  return command.continuation === undefined
    ? undefined
    : {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.continuation.messageId,
        text: command.continuation.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      };
}

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

function isAutomatedMessage(message: {
  readonly triggerEventId?: unknown;
  readonly scheduledTaskId?: unknown;
}): boolean {
  return message.triggerEventId !== undefined || message.scheduledTaskId !== undefined;
}

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (isAutomatedMessage(command) || command.restartContinuationOfRunId !== undefined) return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined ||
    command.stallContinuationOfRunId !== undefined
  );
}

/** Waiting runs only drain post-terminal output; their agent turn is over and still needs a wake. */
function isLiveRun(run: OrchestrationV2Run): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

function hasLiveRun(projection: Pick<OrchestrationV2ThreadProjection, "runs">): boolean {
  return projection.runs.some(isLiveRun);
}

function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

const withoutChecksAnswer = ({
  checksPending: _answer,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: canonicalizeGitCafePullRequestUrl(linked.url),
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}

const DELEGATED_RESULT_INLINE_BYTES = 16_000;
const QUEUED_TURN_STEER_WINDOW_MS = 5 * 60_000;

function formatDelegatedFailureTag(
  failure: OrchestrationV2SubagentFailure | null | undefined,
): string {
  if (failure == null) return "";
  const parts: Array<string> = [failure.class];
  if (failure.code !== null) parts.push(`code=${failure.code}`);
  if (failure.overloaded === true) parts.push("overloaded");
  if (failure.retryable !== null) parts.push(`retryable=${String(failure.retryable)}`);
  if (failure.resetAt != null) parts.push(`resetsAt=${failure.resetAt}`);
  return `: ${parts.join(", ")}`;
}

function hasActiveCohortSiblings(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  parentRunId: RunId,
  excludeTaskId?: NodeId,
): boolean {
  return subagents.some(
    (candidate) =>
      candidate.origin === "app_owned" &&
      candidate.runId === parentRunId &&
      candidate.id !== excludeTaskId &&
      candidate.wakePolicy === "cohort" &&
      candidate.completionDelivery?.state !== "disposed" &&
      isOrchestrationV2WorkActive(candidate.status),
  );
}

function cohortBlocked(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  parentRun: OrchestrationV2Run,
  excludeTaskId?: NodeId,
): boolean {
  return (
    delegatedTaskTerminalStatus(parentRun.status) === null ||
    hasActiveCohortSiblings(subagents, parentRun.id, excludeTaskId)
  );
}

function withCohortPending(
  cohort: OrchestrationV2DelegatedCompletionCohort,
  cohortPending: boolean,
): OrchestrationV2DelegatedCompletionCohort {
  const { cohortPending: _prev, ...base } = cohort;
  return cohortPending ? { ...base, cohortPending: true } : base;
}

function pendingCohortSiblings(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  parentRunId: RunId,
  excludeTaskId?: NodeId,
): ReadonlyArray<OrchestrationV2Subagent> {
  return subagents.filter(
    (candidate) =>
      candidate.origin === "app_owned" &&
      candidate.runId === parentRunId &&
      candidate.id !== excludeTaskId &&
      candidate.wakePolicy === "cohort" &&
      candidate.completionDelivery?.state === "pending" &&
      isTerminalDelegatedTaskStatus(candidate.status),
  );
}

function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const statusTag =
        task === undefined
          ? " reached a terminal state"
          : ` [${task.status}${task.status === "failed" ? formatDelegatedFailureTag(task.failure) : ""}]`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${statusTag}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

/**
 * Failed worktree setup keeps the queue held so queued messages cannot start in the project checkout.
 * A run that started had its worktree, so ending it later is not a failed setup.
 */
function worktreeSetupPending(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.worktreePath === null &&
    projection.runs.some(
      (run) =>
        (run.status === "failed" || run.status === "interrupted") &&
        run.startedAt === null &&
        run.workspacePreparation?.type === "worktree",
    )
  );
}

function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find((run) => run.queueHeld !== true);
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return followsCurrentConversation(message)
    ? projection.thread.modelSelection
    : run.modelSelection;
}

/** The selection the thread will be on once every queued run has started. */
function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  return (
    queuedRunsInDeliveryOrder(projection).findLast(
      (run) =>
        !followsCurrentConversation(
          projection.messages.find((message) => message.id === run.userMessageId),
        ),
    )?.modelSelection ?? projection.thread.modelSelection
  );
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  stamp: MonitorPullRequestStamp,
): boolean {
  const link = threadPullRequestsOf(projection.thread).find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const endedWithNotice = projection.messages.some((message) =>
      monitorPullRequestStamps(message.notification?.source).some(
        (ending) =>
          ending.watchEnded === true &&
          ending.watchStartedAt === stamp.watchStartedAt &&
          threadPullRequestKeysEqual(ending, stamp),
      ),
    );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

function isStalePullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  );
  return (
    stamps.length > 0 && stamps.every((stamp) => isStalePullRequestWatchStamp(projection, stamp))
  );
}

/**
 * A queued wake covering several pull requests, rebuilt from the ones still current, or
 * undefined when it needs no change.
 */
function currentPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): OrchestrationV2ConversationMessage | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (message === undefined || stamps.length < 2) return undefined;
  const current = stamps.filter((stamp) => !isStalePullRequestWatchStamp(projection, stamp));
  const [first, ...rest] = current;
  if (first === undefined || rest.length === stamps.length - 1) return undefined;
  const sections = current.flatMap(({ section }) => (section === undefined ? [] : [section]));
  if (sections.length !== current.length) return undefined;
  const wake = combinePullRequestWatchWakes(
    sections.map(({ text, outcome, summary }) => ({
      text,
      notification: { source: { kind: "monitor" }, outcome, summary },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
  );
  return {
    ...message,
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: rest.length === 0 ? withoutSection(first) : first,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}

function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs
    .filter((run) => run.status !== "queued")
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
}

function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed" && run.checkpointId !== null)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints">,
  sourcePoint: Extract<
    OrchestrationV2Command,
    { readonly type: "thread.fork" | "thread.merge_back" }
  >["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
    case "checkpoint": {
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === sourcePoint.checkpointId,
      );
      return checkpoint?.runId === null || checkpoint === undefined
        ? null
        : (projection.runs.find((run) => run.id === checkpoint.runId) ?? null);
    }
  }
}

const DELEGATED_CHILD_RUN_WINDOW = 20;

type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

export function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }
  const latest = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  if (latest !== undefined) {
    return latest;
  }
  const namedTurnId = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId,
  )?.providerTurnId;
  return namedTurnId === undefined || namedTurnId === null
    ? undefined
    : projection.providerTurns.find((turn) => turn.id === namedTurnId);
}

function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(run.checkpointId === null ? {} : { checkpointId: run.checkpointId }),
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

/** A fork transfer still pending when a fresh run starts would bring the parent's context back. */
function forkTransferSupersededEvent(
  transfer: OrchestrationV2ContextTransfer,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): Omit<OrchestrationV2DomainEvent, "id"> {
  return {
    type: "context-transfer.updated",
    threadId: transfer.targetThreadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      status: "superseded",
      error: "Superseded by a fresh session.",
      updatedAt: now,
    },
  };
}

function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

function latestContextTransfer(
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): OrchestrationV2ContextTransfer | undefined {
  return transfers.reduce<OrchestrationV2ContextTransfer | undefined>((latest, transfer) => {
    if (latest === undefined) {
      return transfer;
    }
    return DateTime.toEpochMillis(transfer.updatedAt) >= DateTime.toEpochMillis(latest.updatedAt)
      ? transfer
      : latest;
  }, undefined);
}

export function shouldPrepareLegacyImportHandoff(input: {
  readonly hasNativeHistory?: boolean;
  readonly hasCompletedRun: boolean;
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly legacyImportItemCount: number;
}): boolean {
  return (
    (input.historyOrigin === "v1_import" || input.historyOrigin === "machine_handoff") &&
    !input.hasNativeHistory &&
    !input.hasCompletedRun &&
    input.legacyImportItemCount > 0
  );
}

function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

/** The provider thread a message continues: the active one, unless a fresh-session schedule run started it or it predates the latest fresh start. */
function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
): OrchestrationV2ProviderThread | undefined {
  const startedByScheduledFreshRun = (providerThread: OrchestrationV2ProviderThread) =>
    projection.runs.some(
      (run) =>
        run.ordinal === providerThread.firstRunOrdinal &&
        isScheduledFreshRun(run, projection.turnItems),
    );
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const boundary = contextBoundaryOrdinal(projection);
  // A pre-clear session that is still alive (background work) can become active again on its updates.
  if (!startedByScheduledFreshRun(active) && !providerThreadPredatesBoundary(active, boundary)) {
    return active;
  }
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !providerThreadPredatesBoundary(candidate, boundary) &&
          !startedByScheduledFreshRun(candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/**
 * Wakes and fresh starts act on the active session; a message continues the conversation. A
 * delegated task's completion goes back to the session its dispatching run ran on.
 */
function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
  freshContext: boolean,
): OrchestrationV2ProviderThread | undefined {
  if (freshContext || message.notification !== undefined) {
    return projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
  }
  const parentRunId = message.delegatedCompletion?.parentRunId;
  const parentProviderThreadId =
    parentRunId === undefined
      ? undefined
      : projection.runs.find((run) => run.id === parentRunId)?.providerThreadId;
  const parentProviderThread = projection.providerThreads.find(
    (candidate) => candidate.id === parentProviderThreadId,
  );
  return parentProviderThread !== undefined &&
    !providerThreadPredatesBoundary(parentProviderThread, contextBoundaryOrdinal(projection))
    ? parentProviderThread
    : conversationProviderThread(projection);
}

/** Threads with no started run (imported, or reserved by another queued run) never cross it. */
function providerThreadPredatesBoundary(
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  boundary: number,
): boolean {
  return (
    boundary > 0 &&
    (providerThread.firstRunOrdinal === null || providerThread.firstRunOrdinal < boundary)
  );
}

/** A provider that hosts one native thread per session keeps the old conversation alive otherwise. */
function sessionsReleasedByFreshContext(
  projection: Pick<OrchestrationV2ThreadProjection, "providerSessions">,
  activeProviderThread: OrchestrationV2ProviderThread | undefined,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  const sessionId = activeProviderThread?.providerSessionId ?? null;
  return projection.providerSessions.filter(
    (session) =>
      session.id === sessionId &&
      session.status !== "stopped" &&
      session.status !== "error" &&
      !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
  );
}

const FRESH_CONTEXT_DETACH_REASON = "Started a fresh session.";

function uniqueSessions(
  sessions: ReadonlyArray<OrchestrationV2ProviderSession>,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  return Array.from(new Map(sessions.map((session) => [session.id, session])).values());
}

function rootProviderThreadsForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ModelSelection["instanceId"],
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const boundary = contextBoundaryOrdinal(projection);
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  return projection.runs.findLast(
    (run) =>
      isHandoffSourceRun(run) &&
      run.providerThreadId === providerThreadId &&
      (run.status === "completed" ||
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
        )),
  );
}

type DyingNativeSubagent = {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagent: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
  >;
};

const nativeSubagentRef = (subagent: OrchestrationV2Subagent): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
});

const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const checkpointService = yield* CheckpointServiceV2;
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimePolicy = yield* RuntimePolicyV2;
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Usage snapshots repeat the running turn. Once the queue is empty, only parking
  // another steer under the thread lock can give this attempt something to deliver.
  const checkedSteers = new Map<
    ThreadId,
    NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>
  >();
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  // Read once: the policy is fixed for the server's life, and dispatch takes it as an input.
  const { managedPolicy } = serverSettings;
  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const makeEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      command: OrchestrationV2ServerCommand,
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* mapDispatchError(command)(
        idAllocator.allocate.event({
          threadId: event.threadId,
          commandId: command.commandId,
        }),
      );
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
      Effect.gen(function* () {
        const withId = yield* makeEvent(command, event);
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // Runs in every command transaction; avoid reading thousands of finished leaf nodes.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["sinceLastCompaction"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          turnItemTypes: ["user_message", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads a settled task's node or its child's provider thread.
          omitSettledSubagentRecords: true,
          // Commands act on pending forks and merge-backs only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { sinceLastCompaction: recent }),
        },
      )
      .pipe(
        Effect.map((records): OrchestrationV2ThreadProjection => ({
          ...records,
          checkpoints: [],
          plans: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: records.thread.updatedAt,
        })),
        Effect.flatMap(holdRunAwaitingCapture),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  // Commands decide as if the latest run were still `waiting` until its turn-end capture commits:
  // the capture keeps the thread's effect lane, and steers and queued turns must line up behind it.
  const holdRunAwaitingCapture = Effect.fn("Orchestrator.holdRunAwaitingCapture")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const latest = latestStartedRun(projection.runs);
    if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return projection;
    return {
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === latest.id ? { ...run, status: "waiting" as const, completedAt: null } : run,
      ),
    };
  });

  // Command reads omit settled tasks, but a completion notice counts its whole cohort.
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getThreadRecords(
        threadId,
        ["turnItems"],
        runIds === undefined ? undefined : { turnItemRunIds: runIds },
      )
      .pipe(
        Effect.map((records) => records.turnItems),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  const readInheritedItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(projectionStore, thread).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  /** Includes tombstones, which still reserve their id. */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /** Side chats live inside their parent, so deleting or archiving the parent takes them too. */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  /** Owned same-project descendants (side chats, subagents) moved atomically with their parent. */
  const ownedSameProjectDescendantIds = Effect.fn("Orchestrator.ownedSameProjectDescendantIds")(
    function* (threadId: ThreadId) {
      const root = yield* projectionStore.getThreadShell(threadId);
      if (root === null || root.deletedAt !== null) return [] as ReadonlyArray<ThreadId>;
      const snapshot = yield* projectionStore.getShellSnapshot({ familyOf: threadId });
      const sameProjectThreads = [...snapshot.threads, ...snapshot.archivedThreads].filter(
        (candidate) => candidate.projectId === root.projectId,
      );
      return collectOwnedMoveFamily(root, sameProjectThreads)
        .slice(1)
        .map((member) => member.id);
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["sinceLastCompaction"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // A thread created here has no stored row: create and fork refuse used ids, delegation derives a fresh one.
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const writeSystemEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
      effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
      options: { readonly updateDelegatedCompletionOnly?: boolean } = {},
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({ events: withIds, effects, ...options });
    });

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null;

  /** Parent run, claimed siblings, and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly claimedSiblings?: ReadonlyArray<OrchestrationV2Subagent>;
      readonly parentRun: OrchestrationV2Run | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.claimedSiblings ?? []).map((sibling) => ({
      type: "subagent.updated" as const,
      threadId,
      ...(sibling.runId === null ? {} : { runId: sibling.runId }),
      nodeId: sibling.id,
      driver: sibling.driver,
      providerInstanceId: sibling.providerInstanceId,
      occurredAt,
      payload: sibling,
    })),
    ...(plan.parentRun === undefined
      ? []
      : [
          {
            type: "run.updated" as const,
            threadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt,
            payload: plan.parentRun,
          },
        ]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
            occurredAt,
            payload: plan.message,
          },
        ]),
  ];

  /** The parent records `planDelegatedCompletionDelivery` reads for one task: its run, cohort siblings, and the queued wake's message, run and tasks. */
  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, task: OrchestrationV2Subagent) {
      const loadCohort = task.wakePolicy === "cohort" && task.runId !== null;
      const {
        thread,
        runs: [parentRun],
        subagents: initialCohortSubagents = [],
      } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        loadCohort ? ["runs", "subagents"] : ["runs"],
        {
          runIds: task.runId === null ? [] : [task.runId],
          ...(loadCohort ? { subagentRunIds: [task.runId] } : {}),
        },
      );
      // An "each" sibling on a parent with parked cohort siblings must see the cohort so it does
      // not wipe cohortPending when planning its own delivery.
      const cohortSubagents =
        !loadCohort && parentRun?.delegatedCompletion?.cohortPending === true && task.runId !== null
          ? (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
              subagentRunIds: [task.runId],
            })).subagents
          : initialCohortSubagents;
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null)
        return { thread, parentRun, runs: [], messages: [], subagents: cohortSubagents };
      const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [delivery.messageId],
        messageRoles: ["user"],
      });
      const deliveryRunId = messages[0]?.runId;
      const cohortIds = new Set(cohortSubagents.map((candidate) => candidate.id));
      const extraTaskIds = [...delivery.taskIds, task.id].filter((id) => !cohortIds.has(id));
      const { runs, subagents: extraSubagents = [] } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        extraTaskIds.length === 0 ? ["runs"] : ["runs", "subagents"],
        {
          runIds: deliveryRunId == null ? [] : [deliveryRunId],
          ...(extraTaskIds.length === 0 ? {} : { subagentIds: extraTaskIds }),
        },
      );
      return {
        thread,
        parentRun,
        runs,
        messages,
        subagents: [...cohortSubagents, ...extraSubagents],
      };
    });

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        delivery.taskIds.length === 0 ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      for (const run of projection.runs) {
        if (
          run.delegatedCompletion?.delivery !== undefined &&
          run.delegatedCompletion.delivery !== null
        ) {
          yield* offerDelegatedCompletionDelivery(threadId, run.id);
        }
      }
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      for (const parentRunId of parentRunIds) {
        yield* releasePendingCohortDeliveries(parentThreadId, parentRunId);
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRunId);
      }
    });

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
  }) {
    const { projection, now } = input;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    const threadId = projection.thread.id;
    const parentIsLive = hasLiveRun({ runs: [parentRun] });
    const pendingTasks =
      projection.thread.archivedAt === null && projection.thread.deletedAt === null
        ? projection.subagents.filter(
            (task) =>
              task.origin === "app_owned" &&
              task.runId === parentRun.id &&
              task.completionDelivery?.state === "pending" &&
              isTerminalDelegatedTaskStatus(task.status) &&
              (!parentIsLive || task.completionWake === "always"),
          )
        : [];
    const cohortIsBlocked = cohortBlocked(projection.subagents, parentRun);
    const pendingTaskIds = pendingTasks
      .filter((task) => !cohortIsBlocked || task.wakePolicy !== "cohort")
      .map((task) => task.id);
    const stillHasPendingCohort =
      cohortIsBlocked && pendingTasks.some((task) => task.wakePolicy === "cohort");
    const nextDelivery =
      pendingTaskIds.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) +
                  1,
              }),
            ),
            taskIds: pendingTaskIds,
          };
    const emitEvent = emit(input.events, input.command);
    const acceptedIds = new Set(delivery.taskIds);
    const pendingIds = new Set(pendingTaskIds);
    for (const task of projection.subagents) {
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? "delivered"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        runId: parentRun.id,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: withCohortPending(
          {
            ...cohort,
            nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
            delivery: nextDelivery,
          },
          stillHasPendingCohort,
        ),
      },
    });
    return parentRun.id;
  });

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(input.projection, input.run, input.now)) {
        yield* emitEvent(event);
      }
    },
  );

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId?: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message"], messageRoles: ["user"] },
    );
    const queuedRun =
      queuedRunId === undefined
        ? nextQueuedRun(projection)
        : projection.runs.find((run) => run.id === queuedRunId && run.status === "queued");
    if (queuedRun === undefined) return;
    // A steer that fell back to the queue keeps its user item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.filter(
      (item) => item.type === "user_message" && item.runId === queuedRun.id,
    );
    const now = yield* DateTime.now;
    const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
    const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (entry) => entry.id === queuedRun.providerThreadId,
    );
    const handoffUnsupported =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "CommandPolicyCapabilityUnsupportedError";
    const failureCause =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "OrchestratorDispatchError" &&
      "cause" in cause
        ? cause.cause
        : cause;
    const failure = makeProviderFailure({
      cause: failureCause,
      code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
      class: handoffUnsupported ? "validation_error" : "unknown",
    });
    yield* writeSystemEvents([
      ...retainedUserItems.map((item) => ({
        type: "turn-item.updated" as const,
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status: "failed" as const, completedAt: now, updatedAt: now },
      })),
      ...(attempt !== undefined && rootNode !== undefined
        ? [
            {
              type: "run-attempt.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...attempt, status: "failed" as const, completedAt: now },
            },
          ]
        : []),
      ...(rootNode === undefined
        ? []
        : [
            {
              type: "node.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...rootNode, status: "failed" as const, completedAt: now },
            },
          ]),
      ...(rootNode === undefined || providerThread === undefined
        ? []
        : [
            {
              type: "turn-item.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: providerThread.driver,
                  nativeItemId: `queued-start-failure:${queuedRun.id}`,
                }),
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: yield* nextTurnItemOrdinal(projection),
                status: "failed" as const,
                title: "Queued provider could not start",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error" as const,
                failure,
              },
            },
          ]),
      {
        type: "run.updated",
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
      },
    ]);
  });

  const isStaleQuestionWake = Effect.fn("Orchestrator.isStaleQuestionWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    if (notification?.source.kind !== "delegated_task" || notification.outcome !== "updated")
      return false;
    const source = notification.source;
    const threadId = projection.thread.id;
    const task =
      projection.subagents.find((candidate) => source.taskIds.includes(candidate.id)) ??
      // Command projections omit settled tasks whose result was already handed over.
      (yield* projectionStore
        .getThreadRecords(threadId, ["subagents"], { subagentIds: source.taskIds })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .subagents[0];
    // An unknown task gives no evidence the question is obsolete.
    if (task === undefined) return false;
    const childThreadId = task.childThreadId;
    if (
      childThreadId === null ||
      ["completed", "failed", "cancelled", "interrupted"].includes(task.status)
    )
      return true;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
    return !child.runtimeRequests.some(
      (request) =>
        request.kind === "user_input" &&
        request.status === "pending" &&
        messageId === `message:delegated-task-question:${threadId}:${request.id}`,
    );
  });

  const cancelStaleQuestionWakes = Effect.fn("Orchestrator.cancelStaleQuestionWakes")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    for (const run of projection.runs) {
      if (run.status !== "queued") continue;
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      if (
        message === undefined ||
        !(yield* isStaleQuestionWake(projection, message.id, message.notification).pipe(
          // A child thread read must not fail the parent's unrelated next queued run.
          Effect.catchTags({
            OrchestratorProjectionError: (cause) =>
              Effect.logWarning("Failed to check a queued task question wake", {
                runId: run.id,
                cause,
              }).pipe(Effect.as(false)),
          }),
        ))
      )
        continue;
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-question:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection,
        run,
        now: yield* DateTime.now,
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  const startNextQueuedRunOnce = Effect.fn("Orchestrator.startNextQueuedRun")(
    function* (
      threadId: ThreadId,
      options?: {
        readonly failedRunId?: RunId;
        readonly endedRunId?: RunId;
        readonly queuedRunId?: RunId;
        /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
        readonly latestRunEnded?: boolean;
        readonly userStarted?: boolean;
      },
    ) {
      if (!(yield* projectionStore.canStartQueuedRun(threadId))) return;
      let projection = yield* readCommandProjection(threadId);
      if (
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runs.some(isActiveRun)
      ) {
        return;
      }

      if (yield* cancelStaleQuestionWakes(projection)) {
        projection = yield* readCommandProjection(threadId);
      }
      let storedQueuedRun =
        options?.queuedRunId === undefined
          ? nextQueuedRun(projection)
          : projection.runs.find(
              (run) => run.id === options.queuedRunId && run.status === "queued",
            );
      while (
        storedQueuedRun !== undefined &&
        isStalePullRequestWatchWake(projection, storedQueuedRun)
      ) {
        yield* writeSystemEvents(
          queuedRunCancellationEvents(projection, storedQueuedRun, yield* DateTime.now),
        );
        projection = yield* readCommandProjection(threadId);
        storedQueuedRun = nextQueuedRun(projection);
      }
      // A wake that outlived some of its pull requests tells only the current ones.
      const currentWake =
        storedQueuedRun === undefined
          ? undefined
          : currentPullRequestWatchWake(projection, storedQueuedRun);
      if (storedQueuedRun !== undefined && currentWake !== undefined) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "message.updated",
            threadId,
            runId: storedQueuedRun.id,
            ...(storedQueuedRun.rootNodeId === null ? {} : { nodeId: storedQueuedRun.rootNodeId }),
            providerInstanceId: storedQueuedRun.providerInstanceId,
            occurredAt: now,
            payload: { ...currentWake, updatedAt: now },
          },
        ]);
        const runId = storedQueuedRun.id;
        projection = yield* readCommandProjection(threadId);
        storedQueuedRun = projection.runs.find((run) => run.id === runId);
      }
      if (storedQueuedRun === undefined) {
        return;
      }
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === storedQueuedRun.userMessageId,
      );
      const modelSelection = queuedRunModelSelection(projection, storedQueuedRun);
      const queuedRun = {
        ...storedQueuedRun,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      };
      // A limited provider would fail and consume every waiting message.
      if (
        usageLimitHoldsQueue(
          projection,
          queuedRun.providerInstanceId,
          options?.userStarted === true ? undefined : yield* DateTime.now,
        )
      ) {
        return;
      }
      // Waits without a hold: lowering the thread's mode starts the queue again.
      if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
        return;
      }
      // Failed worktree creation would run queued work in the project checkout; wait for the user.
      const failedRun = latestExecutedRun(projection.runs);
      const endedRunId = options?.latestRunEnded === true ? failedRun?.id : options?.endedRunId;
      const failedRunId =
        options?.latestRunEnded === true && failedRun?.status === "failed"
          ? failedRun.id
          : options?.failedRunId;
      const failureClass =
        failedRun && failedRunId !== undefined && failedRun.id === failedRunId
          ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
          : undefined;
      const worktreeMissing =
        endedRunId !== undefined &&
        failedRun?.id === endedRunId &&
        failedRun.startedAt === null &&
        failedRun.workspacePreparation?.type === "worktree" &&
        projection.thread.worktreePath === null;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const projectOverride =
        settings.projectSettingsOverrides[projection.thread.projectId]?.providerInstances?.[
          queuedRun.providerInstanceId
        ]?.enabled;
      const machineInstance = Object.hasOwn(
        settings.providerInstances,
        queuedRun.providerInstanceId,
      )
        ? settings.providerInstances[queuedRun.providerInstanceId]
        : undefined;
      const instanceDisabledForProject =
        projectOverride !== undefined
          ? !projectOverride
          : machineInstance !== undefined && !resolveProviderInstanceEnabled(machineInstance);
      const providerFailed =
        failureClass !== undefined &&
        failureClass !== "validation_error" &&
        failedRun?.providerInstanceId === queuedRun.providerInstanceId;
      if (worktreeMissing || instanceDisabledForProject || providerFailed) {
        // A buffered wake prompts nothing: it replays output the CLI already produced.
        const wakes =
          worktreeMissing || instanceDisabledForProject
            ? []
            : queuedRunsInDeliveryOrder(projection).filter((run) => {
                const message = projection.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return (
                  run.queueHeld !== true &&
                  message !== undefined &&
                  isBufferedProviderNotification(message)
                );
              });
        const now = yield* DateTime.now;
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued" && !wakes.some((wake) => wake.id === run.id))
            .map((run) => ({
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
        );
        return wakes.length > 0;
      }
      // Move queued ordinals after runs that started while they waited to preserve transcript and checkpoint order.
      // Started runs have prompts; cancelled queued messages do not.
      const newerRunIds = projection.runs
        .filter((run) => run.status !== "queued" && run.ordinal > queuedRun.ordinal)
        .map((run) => run.id);
      const startedAhead =
        newerRunIds.length > 0 &&
        (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message", "notification"],
          turnItemRunIds: newerRunIds,
        })).turnItems.length > 0;
      const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
      const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
      const rootNodeId = queuedRun.rootNodeId;
      const attemptId = queuedRun.activeAttemptId;
      const providerThreadId = queuedRun.providerThreadId;
      if (rootNodeId === null || attemptId === null || providerThreadId === null) {
        return yield* new OrchestratorDispatchError({
          commandId,
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing execution identity.`,
        });
      }

      const rootNode = projection.nodes.find((candidate) => candidate.id === rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
      const legacyQueuedTurnItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" &&
          candidate.runId === queuedRun.id &&
          candidate.messageId === queuedRun.userMessageId,
      );
      const storedProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      const storedCheckpointScope = projection.checkpointScopes.find(
        (scope) => scope.id === rootNode?.checkpointScopeId,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        queuedMessage === undefined ||
        storedProviderThread === undefined ||
        (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId,
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing projection state.`,
        });
      }
      // A scheduled delivery starts on the thread's current pick, so /goal must suit that provider.
      yield* ensureGoalCommandSupported(
        { commandId, type: "message.dispatch" },
        queuedMessage,
        queuedRun.providerInstanceId,
      );

      const now = yield* DateTime.now;
      const targetAdapter = yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const followsCurrent = followsCurrentConversation(queuedMessage);
      const freshContext = queuedRun.freshContext === true;
      // An automated fresh run is a side conversation, so it must not drop the fork's context.
      const supersededForkTransfer =
        freshContext && !isAutomatedMessage(queuedMessage)
          ? pendingForkTransferForThread(projection)
          : undefined;
      const activeProviderThread = dispatchProviderThread(projection, queuedMessage, freshContext);
      const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
      // A run queued before a fresh run started is bound to the conversation that run left behind.
      const followsLatestContext =
        !freshContext &&
        (followsCurrent || providerThreadPredatesBoundary(storedProviderThread, contextBoundary));
      const targetProviderThread = followsLatestContext
        ? activeProviderThread?.providerInstanceId === queuedRun.providerInstanceId &&
          !providerThreadPredatesBoundary(activeProviderThread, contextBoundary)
          ? activeProviderThread
          : rootProviderThreadsForProvider(projection, queuedRun.providerInstanceId)[0]
        : freshContext &&
            // The reserved row belongs to the instance the run queued on, which may have changed.
            (storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
              storedProviderThread.firstRunOrdinal !== null ||
              storedProviderThread.nativeThreadRef !== null)
          ? undefined
          : storedProviderThread;
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        id: idAllocator.derive.providerThread({
          driver: targetAdapter.driver,
          // The queue reserved `pending:<run>` for this run; another run may have taken it.
          nativeThreadId: freshContext
            ? `pending:${queuedRun.id}:fresh`
            : `pending:${queuedRun.id}`,
        }),
        driver: targetAdapter.driver,
        providerInstanceId: queuedRun.providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const selectionChanged = !modelSelectionsEqual(
        projection.thread.modelSelection,
        queuedRun.modelSelection,
      );
      // The picker may already have moved ahead of the native conversation.
      const switchFromActiveProvider =
        followsCurrent &&
        activeProviderThread !== undefined &&
        activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId;
      const switchPlan =
        selectionChanged || switchFromActiveProvider
          ? yield* providerSwitchService
              .plan({
                projection: switchFromActiveProvider
                  ? {
                      ...projection,
                      thread: {
                        ...projection.thread,
                        modelSelection: {
                          ...projection.thread.modelSelection,
                          instanceId: activeProviderThread.providerInstanceId,
                        },
                      },
                    }
                  : projection,
                targetModelSelection: queuedRun.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const releasableSessions = uniqueSessions([
        ...projection.providerSessions.filter(
          (session) =>
            switchPlan?.releaseProviderSessionIds.includes(session.id) &&
            session.status !== "stopped" &&
            session.status !== "error",
        ),
        ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
      ]);
      // A busy session left behind by a user's fresh run would wake on its background work and
      // take turns outside the new conversation, so it ends; its release reports that work.
      const endsBusySessions = freshContext && queuedMessage.scheduledTaskId === undefined;
      const busySessionIds = new Set<ProviderSessionId>();
      for (const session of endsBusySessions ? [] : releasableSessions) {
        if (yield* sessionHasBackgroundWork(session, projection.providerThreads)) {
          busySessionIds.add(session.id);
        }
      }
      // Nobody waits on a queued start to refuse it. A handoff runs in its own session, so a
      // busy one stays up; a restart resumes the busy session's native thread, so wait instead.
      // A fresh run resumes nothing, so it never waits.
      if (
        busySessionIds.size > 0 &&
        !freshContext &&
        switchPlan?.transition.type === "restart_and_resume"
      ) {
        yield* Effect.logInfo(
          "Holding the queue: the replaced provider session still runs background work",
          { threadId, runId: queuedRun.id, providerSessionIds: Array.from(busySessionIds) },
        );
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => ({
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
        );
        return;
      }
      const sessionsToDetach = releasableSessions.filter(
        (session) => !busySessionIds.has(session.id),
      );
      const canResumeAcrossInstances =
        !freshContext &&
        switchPlan?.instanceChanged === true &&
        switchPlan.transition.type === "restart_and_resume" &&
        activeProviderThread !== undefined &&
        activeProviderThread.nativeThreadRef !== null;
      const deliveryProviderThread = canResumeAcrossInstances
        ? {
            ...queuedProviderThread,
            status: activeProviderThread.status,
            nativeThreadRef: activeProviderThread.nativeThreadRef,
            nativeConversationHeadRef: activeProviderThread.nativeConversationHeadRef,
            nativeMetadata: activeProviderThread.nativeMetadata,
          }
        : queuedProviderThread;
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
      const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
      const targetLastCompletedRun = lastDeliveredRunForProviderThread(
        projection,
        queuedProviderThread.id,
      );
      const coveredRuns =
        freshContext ||
        canResumeAcrossInstances ||
        latestHandoffRun === undefined ||
        latestHandoffRun.providerInstanceId === queuedRun.providerInstanceId
          ? []
          : projection.runs.filter(
              (run) =>
                isHandoffSourceRun(run) &&
                run.ordinal >= contextBoundary &&
                run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      const needsFullContext = deliveryProviderThread.nativeThreadRef === null;
      const legacyImportItems =
        (projection.thread.historyOrigin === "v1_import" ||
          projection.thread.historyOrigin === "machine_handoff") &&
        contextBoundary === 0
          ? yield* readHandoffItems(threadId, [null])
          : [];
      const handoffStrategy = needsFullContext
        ? ("full_thread_summary" as const)
        : ("delta_since_target_last_seen" as const);
      const transferId =
        coveredRuns.length === 0
          ? null
          : yield* idAllocator.allocate
              .contextTransfer({
                sourceThreadId: threadId,
                targetThreadId: threadId,
                type: "provider_handoff",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      if (transferId !== null) {
        yield* commandPolicy.ensureContextHandoff({
          commandId,
          threadId,
          providerInstanceId: queuedRun.providerInstanceId,
          capabilities: targetCapabilities,
          strategy: needsFullContext ? "full_thread_summary" : "delta_context",
        });
      }
      const handoff =
        transferId === null || latestHandoffRun === undefined
          ? null
          : yield* contextHandoffService
              .prepareProviderHandoff({
                threadId,
                targetRunId: queuedRun.id,
                transferId,
                fromProviderThreadIds: Array.from(
                  new Set(
                    coveredRuns.flatMap((run) =>
                      run.providerThreadId === null ? [] : [run.providerThreadId],
                    ),
                  ),
                ),
                toProviderThreadId: queuedProviderThread.id,
                fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                toProviderInstanceId: queuedRun.providerInstanceId,
                coveredRunOrdinals: {
                  from: coveredRuns[0]!.ordinal,
                  to: coveredRuns.at(-1)!.ordinal,
                },
                runs: projection.runs,
                strategy: handoffStrategy,
                items: [
                  ...(needsFullContext && contextBoundary === 0
                    ? yield* readInheritedItems(projection.thread)
                    : []),
                  ...(needsFullContext && latestCompletedRun !== undefined
                    ? legacyImportItems
                    : []),
                  ...(yield* readHandoffItems(
                    threadId,
                    coveredRuns.map((run) => run.id),
                  )),
                ],
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      const legacyImportRecoveryHandoff =
        latestCompletedRun === undefined && needsFullContext && legacyImportItems.length > 0
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId,
                targetRunId: queuedRun.id,
                toProviderThreadId: queuedProviderThread.id,
                toProviderInstanceId: queuedRun.providerInstanceId,
                items: legacyImportItems,
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const activeHandoff = handoff ?? legacyImportRecoveryHandoff;
      const mapQueuedStartError = Effect.mapError(
        (cause: unknown) =>
          new OrchestratorDispatchError({
            commandId,
            commandType: "message.dispatch",
            cause,
          }),
      );
      const executionCwd =
        storedCheckpointScope !== undefined &&
        storedCheckpointScope.cwd === projection.thread.worktreePath
          ? storedCheckpointScope.cwd
          : yield* runtimePolicy
              .resolve({ thread: projection.thread, modelSelection: queuedRun.modelSelection })
              .pipe(
                Effect.map(
                  (resolvedRuntimePolicy) =>
                    resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
                ),
                mapQueuedStartError,
              );
      // The thread may have moved between worktree and checkout while this message waited.
      const reusableCheckpointScope =
        storedCheckpointScope?.cwd === executionCwd ? storedCheckpointScope : undefined;
      const checkpointScope =
        reusableCheckpointScope ??
        (yield* checkpointService
          .prepareRootRunScope({
            threadId,
            runId: queuedRun.id,
            rootNodeId: rootNode.id,
            providerThreadId: queuedProviderThread.id,
            cwd: executionCwd,
            createdAt: now,
          })
          .pipe(mapQueuedStartError));
      const providerSessionId =
        (!canResumeAcrossInstances &&
        queuedProviderThread.providerSessionId !== null &&
        !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
          ? queuedProviderThread.providerSessionId
          : null) ??
        (yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            providerSessionIdFor({
              adapter,
              providerInstanceId: queuedRun.providerInstanceId,
              threadId,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        ));
      const providerThread: OrchestrationV2ProviderThread = {
        ...deliveryProviderThread,
        providerSessionId,
        status: deliveryProviderThread.status === "error" ? "error" : "not_loaded",
        firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: appendContextHandoffId(
          appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
          legacyImportRecoveryHandoff?.id ?? null,
        ),
        updatedAt: now,
      };
      // Resume can clear the hold before the stopped run ends; its Stop marker still makes the drain explicit.
      const queueDelivery =
        endedRunId === undefined ||
        queuedRun.queueHeld === true ||
        (yield* projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
            turnItemRunIds: [endedRunId],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.length > 0),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          ))
          ? "explicit-queue"
          : "automatic-queue";
      const startingRun: OrchestrationV2Run = {
        ...queuedRun,
        providerThreadId: queuedProviderThread.id,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: activeHandoff?.id ?? null,
        ...wakeWorkStartedAt(
          projection,
          {
            createdBy: queuedMessage.createdBy,
            creationSource: queuedMessage.creationSource,
            senderThreadId: queuedMessage.senderThreadId,
            notification: queuedMessage.notification,
            delegatedCompletion: queuedMessage.delegatedCompletion,
            restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
          },
          queueDelivery,
        ),
      };
      const userTurnItem: OrchestrationV2TurnItem = {
        ...(legacyQueuedTurnItem ?? {
          id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
          threadId,
          runId: queuedRun.id,
          nodeId: rootNodeId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 100,
          status: "completed",
          title: null,
          type: "user_message",
          messageId: queuedMessage.id,
          text: queuedMessage.text,
          attachments: queuedMessage.attachments,
          ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
          createdBy: queuedMessage.createdBy,
          creationSource: queuedMessage.creationSource,
          ...(queuedMessage.triggerEventId === undefined
            ? {}
            : { triggerEventId: queuedMessage.triggerEventId }),
          ...(queuedMessage.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: queuedMessage.scheduledTaskId }),
          ...(queuedMessage.senderThreadId === undefined
            ? {}
            : { senderThreadId: queuedMessage.senderThreadId }),
          ...(queuedMessage.linkedSender === undefined
            ? {}
            : { linkedSender: queuedMessage.linkedSender }),
          ...(queuedMessage.idleCompaction === undefined
            ? {}
            : { idleCompaction: queuedMessage.idleCompaction }),
        }),
        ...(freshContext ? { freshContext: true } : {}),
        providerThreadId: queuedProviderThread.id,
        inputIntent: "queued_turn",
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(activeHandoff === null ? modelSwitchSince(projection, queuedRun.modelSelection) : {}),
      };
      const handoffTurnItem: OrchestrationV2TurnItem | null =
        activeHandoff === null
          ? null
          : {
              id: idAllocator.derive.runSignalTurnItem({
                runId: queuedRun.id,
                signal: `context-handoff:${activeHandoff.id}`,
              }),
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerThreadId: queuedProviderThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: ordinal * 100 - 1,
              status: "completed",
              title: handoff === null ? "Imported context" : "Provider handoff",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "handoff",
              contextHandoffId: activeHandoff.id,
              fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
              toProviderThreadId: activeHandoff.toProviderThreadId,
              fromProviderInstanceIds: Array.from(
                new Set(coveredRuns.map((run) => run.providerInstanceId)),
              ),
              toProviderInstanceId: queuedRun.providerInstanceId,
              fromModelSelections: Array.from(
                new Map(
                  coveredRuns.map((run) => [
                    `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
                    run.modelSelection,
                  ]),
                ).values(),
              ),
              toModel: queuedRun.modelSelection.model,
              strategy: activeHandoff.strategy,
              summary: activeHandoff.summaryText,
            };
      const executionIdentityEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> =
        reusableCheckpointScope === undefined ||
        storedProviderThread.id !== queuedProviderThread.id ||
        attempt.providerInstanceId !== queuedRun.providerInstanceId
          ? [
              {
                type: "checkpoint-scope.created",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...checkpointScope, providerThreadId: queuedProviderThread.id },
              },
              {
                type: "node.updated",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...rootNode,
                  providerThreadId: queuedProviderThread.id,
                  checkpointScopeId: checkpointScope.id,
                },
              },
              {
                type: "run-attempt.updated",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...attempt,
                  providerInstanceId: queuedRun.providerInstanceId,
                  providerThreadId: queuedProviderThread.id,
                },
              },
            ]
          : [];
      const detachReason = freshContext
        ? FRESH_CONTEXT_DETACH_REASON
        : "Provider or model selection changed.";
      yield* writeSystemEvents(
        [
          ...(selectionChanged
            ? [
                {
                  type:
                    queuedRun.providerInstanceId === projection.thread.providerInstanceId
                      ? ("thread.model-selection-updated" as const)
                      : ("thread.provider-switched" as const),
                  threadId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...projection.thread,
                    providerInstanceId: queuedRun.providerInstanceId,
                    modelSelection: queuedRun.modelSelection,
                    updatedAt: now,
                  },
                },
              ]
            : []),
          ...(handoff === null || transferId === null || latestHandoffRun === undefined
            ? []
            : [
                {
                  type: "context-transfer.created" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: transferId,
                    type: "provider_handoff" as const,
                    sourceThreadId: threadId,
                    targetThreadId: threadId,
                    sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
                    basePoint:
                      needsFullContext || targetLastCompletedRun === undefined
                        ? null
                        : contextSourcePointForRun(projection, targetLastCompletedRun),
                    sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
                    targetProviderInstanceId: queuedRun.providerInstanceId,
                    targetRunId: queuedRun.id,
                    status: "consumed" as const,
                    resolution: {
                      strategy: needsFullContext
                        ? ("portable_context" as const)
                        : ("delta_context" as const),
                      contextHandoffId: handoff.id,
                    },
                    createdBy: queuedMessage.createdBy,
                    error: null,
                    createdAt: now,
                    updatedAt: now,
                    consumedAt: now,
                  },
                },
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoff,
                },
              ]),
          ...(legacyImportRecoveryHandoff === null
            ? []
            : [
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: legacyImportRecoveryHandoff,
                },
              ]),
          ...(supersededForkTransfer === undefined
            ? []
            : [
                forkTransferSupersededEvent(
                  supersededForkTransfer,
                  queuedRun.id,
                  queuedRun.providerInstanceId,
                  now,
                ),
              ]),
          ...(handoffTurnItem === null
            ? []
            : [
                {
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoffTurnItem,
                },
              ]),
          ...sessionsToDetach.map((session) => ({
            type: "provider-session.detached" as const,
            threadId,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: {
              providerSessionId: session.id,
              detachedAt: now,
              reason: detachReason,
            },
          })),
          ...executionIdentityEvents,
          {
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: notificationTurnItem(
              userTurnItem,
              queuedMessage,
              yield* notificationTasks(threadId, queuedMessage, projection.subagents),
            ),
          },
          {
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: startingRun,
          },
        ],
        [
          ...sessionsToDetach.map((session) => ({
            id: `effect:${commandId}:provider-session.detach:${session.id}`,
            commandId,
            threadId,
            request: {
              type: "provider-session.detach" as const,
              providerSessionId: session.id,
              detail: detachReason,
              ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
                ? { handoffProviderThread: activeProviderThread, handoffRunId: queuedRun.id }
                : {}),
            },
          })),
          {
            // A restart can return this run to the queue after its previous start effect was cancelled.
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event({ threadId, commandId })}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
    },
    (effect, threadId, options?) =>
      effect.pipe(
        Effect.catch((cause) => failQueuedRunStart(threadId, cause, options?.queuedRunId)),
      ),
  );

  // A provider failure hold leaves buffered wakes unheld, so a second pass starts the first one.
  const startNextQueuedRun = (...args: Parameters<typeof startNextQueuedRunOnce>) =>
    startNextQueuedRunOnce(...args).pipe(
      Effect.flatMap((wakeLeftUnheld) =>
        wakeLeftUnheld === true ? startNextQueuedRunOnce(args[0]) : Effect.void,
      ),
    );

  const readContinuationStartRetry = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return;
    const delayMs = continuationStartRetryDelayMs(run, projection);
    if (delayMs !== undefined) return { run, delayMs };
  });

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  // Returns whether a retry is scheduled.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (yield* projectionStore.hasRunInterruptRequest(threadId, runId)) return false;
    const retry = yield* readContinuationStartRetry(threadId, runId);
    if (retry === undefined) return false;
    const { run, delayMs } = retry;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the crash budget forward unchanged.
    const previous =
      run.restartContinuationOfRunId === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* effectOutbox.get(
              `effect:restart-continuation:${run.restartContinuationOfRunId}`,
            ),
          )?.request;
    const processLossCount =
      previous?.type === "provider-runtime.continue" ? previous.processLossCount : undefined;
    yield* writeSystemEvents(
      [],
      [
        {
          id: `effect:restart-continuation:${run.id}`,
          commandId,
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            ...(processLossCount === undefined ? {} : { processLossCount }),
          },
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        },
      ],
    );
    return true;
  });

  /**
   * A restart continuation loads its provider thread before its turn starts, and the provider
   * can keep work running for that turn. This stops that work once a Stop or a failure ended the
   * run with no retry to come. A server shutdown leaves the run active, and the next start
   * continues it.
   */
  const endRestartLoad = Effect.fn("Orchestrator.endRestartLoad")(
    function* (threadId: ThreadId, runId: RunId) {
      const run = yield* projectionStore.getRun(threadId, runId);
      if (
        run?.restartContinuationOfRunId === undefined ||
        (run.status !== "interrupted" && run.status !== "failed")
      )
        return;
      const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      if (providerThread?.providerSessionId == null) return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      if (Option.isNone(session) || session.value.endRestartLoad === undefined) return;
      // A retry that ended before its start left the load with the run it retries.
      yield* (
        session.value.retryRestartLoad?.({
          providerThread,
          runId: run.restartContinuationOfRunId,
          retryRunId: runId,
        }) ?? Effect.void
      );
      yield* session.value.endRestartLoad({ providerThread, runId });
    },
    Effect.catchCause((cause) => Effect.logWarning("Failed to end a restart load", { cause })),
  );

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, so a later completed run releases those unless it was stopped.
  const releaseUnattendedHolds = Effect.fn("Orchestrator.releaseUnattendedHolds")(function* (
    threadId: ThreadId,
    completedRunId: RunId,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [completedRunId],
      },
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (
      latestExecutedRun(projection.runs)?.id !== completedRunId ||
      projection.turnItems.length > 0 ||
      worktreeSetupPending(projection)
    )
      return;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || isAutomatedMessage(message))
        .map((message) => message.id),
    );
    const now = yield* DateTime.now;
    const released = held.filter((run) => unattended.has(run.userMessageId));
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      })),
    );
  });

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed, and one Stop dropped cancelled. It runs next, in its place among waiting messages.
  // A run completes before its turn-end checkpoint capture. Steers and queued turns advance when
  // the capture commits and repeats the update, after the deliveries ahead of it on the lane.
  const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(false)
      : effectOutbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
          Effect.map(
            Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
          ),
          Effect.orElseSucceed(() => false),
        );

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest = latestStartedRun(runs);
      if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return;
      yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${latest.id}`);
    },
    (effect) => Effect.ignore(effect),
  );

  // A launch without a message prepares its worktree with no run to queue behind. A message
  // waits for it, outside the thread lock the bind needs, rather than start in the checkout.
  const awaitLaunchWorktree = Effect.fn("Orchestrator.awaitLaunchWorktree")(
    function* (threadId: ThreadId) {
      if (!(yield* worktreeSetupTracker.workspaceIsHeld(threadId))) return false;
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (runs.some(isActiveRun)) return false;
      if (thread.worktreePath !== null) return true;
      yield* worktreeSetupTracker.awaitWorkspaceRelease(threadId);
      return false;
    },
    (effect) => Effect.orElseSucceed(effect, () => false),
  );

  const ensureLaunchWorktree = Effect.fn("Orchestrator.ensureLaunchWorktree")(function* (
    command: Extract<DispatchCommand, { readonly type: "message.dispatch" }>,
  ) {
    const setupInProgress = yield* awaitLaunchWorktree(command.threadId);
    if (setupInProgress) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "This thread is still preparing its worktree. Wait for setup to finish, then send the message again.",
      });
    }
    const failure = yield* worktreeSetupTracker.workspaceFailure(command.threadId);
    if (failure === null) return;
    const { thread } = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.worktreePath !== null) return;
    return yield* new OrchestratorCommandRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `This thread's worktree could not be created, so it will not run in the project's own checkout. Launch a new thread to try again. ${failure}`,
    });
  });

  const isUnreadSteer = (item: OrchestrationV2TurnItem) =>
    item.type === "user_message" &&
    item.status === "pending" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    const unread = turnItems.filter(isUnreadSteer);
    if (unread.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
      messageIds: unread.flatMap((item) => (item.type === "user_message" ? [item.messageId] : [])),
    });
    const placed = [];
    for (const item of unread) {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      const message = projection.messages.find(
        (candidate) =>
          item.type === "user_message" &&
          candidate.id === item.messageId &&
          candidate.runId === item.runId,
      );
      if (
        run === undefined ||
        message === undefined ||
        isActiveRun(run) ||
        (yield* awaitsCheckpointCapture(run))
      ) {
        continue;
      }
      // Stop drops a steer it reached; say so, as the adapter does for steers it still held.
      if (yield* projectionStore.hasRunInterruptRequest(threadId, run.id)) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: run.id,
                signal: `unread-steer:${message.id}`,
              }),
              threadId,
              runId: run.id,
              nodeId: item.nodeId,
              providerThreadId: item.providerThreadId ?? null,
              providerTurnId: item.providerTurnId ?? null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: item.ordinal,
              type: "system_notice" as const,
              status: "completed" as const,
              title: "Steer delivery not confirmed",
              message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${message.text}"`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ]);
        continue;
      }
      // The message's first steer effect recorded which runs were queued before it was sent; a
      // queued message that was promoted also stays behind only the runs queued before its own.
      const firstSteer = Option.getOrUndefined(
        yield* effectOutbox.firstSteer(threadId, message.id),
      )?.request;
      const steer = firstSteer?.type === "provider-turn.steer" ? firstSteer : undefined;
      const afterRunOrdinal = Math.max(
        0,
        Math.min(
          steer?.steerFollowUpAfterRunOrdinal ??
            Math.max(...projection.runs.map((candidate) => candidate.ordinal)),
          ...projection.runs.flatMap((candidate) =>
            candidate.userMessageId === message.id ? [candidate.ordinal - 1] : [],
          ),
        ),
      );
      placed.push({ item, run, message, steer, afterRunOrdinal });
    }
    // Each requeue starts the queue once it commits, so earlier places go first.
    placed.sort(
      (left, right) =>
        left.afterRunOrdinal - right.afterRunOrdinal || left.item.ordinal - right.item.ordinal,
    );
    for (const { run, message, steer, afterRunOrdinal } of placed) {
      const followUp = {
        type: "message.dispatch",
        commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        steerFollowUpOfRunId: run.id,
        steerFollowUpAfterRunOrdinal: afterRunOrdinal,
        ...(message.followsThreadSelection === true
          ? {}
          : { modelSelection: steer?.modelSelection ?? run.modelSelection }),
        text: message.text,
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments,
        ...(message.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: message.delegatedCompletion }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.triggerEventId === undefined ? {} : { triggerEventId: message.triggerEventId }),
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      } as const;
      yield* dispatchWithReceiptEffect(followUp).pipe(
        // Older servers recorded planning failures permanently. Only a confirmed
        // rejection may switch IDs, and recovery must reuse the same retry ID.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () =>
            dispatchWithReceiptEffect({
              ...followUp,
              commandId: CommandId.make(`command:unread-steer-retry:${run.id}:${message.id}`),
            }),
        }),
        Effect.retry({ times: 1, while: (cause) => cause._tag === "OrchestratorProjectionError" }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to requeue an unread steer", {
            threadId,
            messageId: message.id,
            cause,
          }),
        ),
      );
    }
  });

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      const resumedThread = yield* Effect.gen(function* () {
        if (!(yield* projectionStore.canStartQueuedRun(threadId))) return false;
        yield* threadDispatch.withLock(threadId, startNextQueuedRun(threadId));
        return true;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to resume queued V2 run after recovery", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (resumedThread) {
        resumed += 1;
      }
    }
    return resumed;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:system:resume-queued-runs"),
          commandType: "message.dispatch",
          cause,
        }),
    ),
  );

  const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
    "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
  )(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.taskId],
    });
    const task = projection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    const state =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? "acknowledged"
        : "disposed";
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const {
      runs: [parentRun],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: task.runId === null ? [] : [task.runId],
    });
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    if (isUnobservedAcknowledgement(command)) {
      if (
        !isTerminalDelegatedTaskStatus(task.status) ||
        task.completionDelivery?.state !== "pending"
      )
        return;
      if (parentRun !== undefined && isLiveRun(parentRun)) return;
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "subagents", "messages", "providerTurns"],
        { messageRoles: ["user"] },
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun,
        task,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      if (plan.task.completionDelivery?.state === "pending" && plan.parentRun === undefined) {
        return;
      }
      if (plan.task.completionDelivery?.state !== "pending") {
        yield* emitEvent({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: plan.task,
        });
      }
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return plan.parentRun?.id;
    }
    // task_status and t3_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      task.completionDelivery?.state === state ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        task.completionDelivery?.state === "disposed")
    ) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: task,
      });
      return;
    }
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionDelivery: {
        state,
        observedByRunId:
          command.type === "delegated_task.completion-delivery.acknowledge"
            ? command.observedByRunId
            : null,
      },
      updatedAt: now,
    };
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: updatedTask,
    });

    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    const reconcileCohortOnResolution = Effect.fnUntraced(function* () {
      if (task.wakePolicy !== "cohort" || parentRun === undefined || task.runId === null) {
        return undefined;
      }
      const { subagents: cohortSubagents } = yield* loadProjectionForCommand(
        command,
        ["subagents"],
        { subagentRunIds: [task.runId] },
      );
      const projectedSubagents = cohortSubagents.map((candidate) =>
        candidate.id === updatedTask.id ? updatedTask : candidate,
      );
      const remainingPending = pendingCohortSiblings(
        projectedSubagents,
        parentRun.id,
        updatedTask.id,
      );
      if (remainingPending.length === 0) {
        if (cohort?.cohortPending === true && cohort.disposition === "open") {
          yield* emitEvent({
            type: "run.updated",
            threadId: command.parentThreadId,
            runId: parentRun.id,
            ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: { ...parentRun, delegatedCompletion: withCohortPending(cohort, false) },
          });
          return parentRun.id;
        }
        return undefined;
      }
      if (state !== "disposed" || cohortBlocked(projectedSubagents, parentRun, updatedTask.id)) {
        return undefined;
      }
      let deliveryMessages: ReadonlyArray<OrchestrationV2ThreadProjection["messages"][number]> = [];
      let deliveryRuns: ReadonlyArray<OrchestrationV2Run> = [parentRun];
      let extraSubagents: ReadonlyArray<OrchestrationV2Subagent> = [];
      if (delivery != null) {
        const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
          messageRoles: ["user"],
          messageIds: [delivery.messageId],
        });
        deliveryMessages = messages;
        const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
        const cohortIds = new Set(projectedSubagents.map((candidate) => candidate.id));
        const extraTaskIds = delivery.taskIds.filter((id) => !cohortIds.has(id));
        const loaded = yield* loadProjectionForCommand(
          command,
          extraTaskIds.length === 0 ? ["runs"] : ["runs", "subagents"],
          {
            runIds: deliveryRunId === null ? [] : [deliveryRunId],
            ...(extraTaskIds.length === 0 ? {} : { subagentIds: extraTaskIds }),
          },
        );
        deliveryRuns = [parentRun, ...loaded.runs];
        extraSubagents = loaded.subagents ?? [];
      }
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: {
          thread: projection.thread,
          runs: deliveryRuns,
          messages: deliveryMessages,
          subagents: [...projectedSubagents, ...extraSubagents],
        },
        parentRun,
        task,
        updatedTask,
        now,
      }).pipe(mapDispatchError(command));
      if (
        (plan.claimedSiblings?.length ?? 0) === 0 &&
        plan.parentRun === undefined &&
        plan.message === undefined
      ) {
        return undefined;
      }
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return plan.parentRun?.id;
    });
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined
    ) {
      return yield* reconcileCohortOnResolution();
    }
    if (!delivery.taskIds.includes(task.id)) {
      return yield* reconcileCohortOnResolution();
    }

    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    const clearDelivery =
      remainingTaskIds.length === 0 &&
      (deliveryRun === undefined || deliveryRun.status === "queued");
    // Clearing an unrelated delivery may uncover completed cohort siblings that are now releasable.
    let followUpCohortSiblings: ReadonlyArray<OrchestrationV2Subagent> = [];
    let followUpDelivery: OrchestrationV2DelegatedCompletionDelivery | null = null;
    let nextCohortPending = cohort.cohortPending === true;
    if (
      clearDelivery &&
      cohort.disposition === "open" &&
      cohort.cohortPending === true &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null
    ) {
      const { subagents: cohortSubagents } = yield* loadProjectionForCommand(
        command,
        ["subagents"],
        { subagentRunIds: [parentRun.id] },
      );
      const projectedSubagents = cohortSubagents.map((candidate) =>
        candidate.id === updatedTask.id ? updatedTask : candidate,
      );
      const waiting = pendingCohortSiblings(projectedSubagents, parentRun.id);
      if (waiting.length === 0) {
        nextCohortPending = false;
      } else if (!cohortBlocked(projectedSubagents, parentRun)) {
        followUpCohortSiblings = waiting;
        const messageId = yield* mapDispatchError(command)(
          idAllocator.allocate.message({
            threadId: parentRun.threadId,
            ordinal:
              (yield* mapDispatchError(command)(
                projectionStore.getMessageCount(parentRun.threadId),
              )) + 1,
          }),
        );
        followUpDelivery = {
          generation: cohort.nextGeneration,
          messageId,
          taskIds: waiting.map((sibling) => sibling.id),
        };
        nextCohortPending = false;
      }
    }
    const updatedCohort: OrchestrationV2DelegatedCompletionCohort = withCohortPending(
      {
        ...cohort,
        nextGeneration:
          followUpDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
        delivery: clearDelivery
          ? followUpDelivery
          : {
              ...delivery,
              taskIds: remainingTaskIds,
            },
      },
      nextCohortPending,
    );
    for (const sibling of followUpCohortSiblings) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(sibling.runId === null ? {} : { runId: sibling.runId }),
        nodeId: sibling.id,
        driver: sibling.driver,
        providerInstanceId: sibling.providerInstanceId,
        occurredAt: now,
        payload: {
          ...sibling,
          completionDelivery: { state: "claimed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: command.parentThreadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: updatedCohort,
      },
    });

    if (deliveryRun?.status === "queued") {
      if (remainingTaskIds.length === 0) {
        const rootNodeFilter = {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        };
        yield* emitQueuedRunCancellation({
          command,
          events,
          // Attempts have no id filter; a wake that never started has no attempt to cancel.
          projection:
            deliveryRun.activeAttemptId === null
              ? {
                  attempts: [],
                  ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                }
              : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return parentRun.id;
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* loadProjectionForCommand(
          command,
          ["subagents"],
          { subagentIds: remainingTaskIds },
        );
        yield* emitEvent({
          type: "message.updated",
          threadId: command.parentThreadId,
          runId: deliveryRun.id,
          ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
          providerInstanceId: deliveryRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...message,
            text: delegatedCompletionWakeDetail(remainingTaskIds, remainingTasks),
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery.generation,
              taskIds: remainingTaskIds,
            },
            updatedAt: now,
          },
        });
      }
    }
    return parentRun.id;
  });

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly parentRunId: RunId;
    readonly disposition: "stopped" | "disposed";
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
    // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
    readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
  }) {
    const parentRun = input.projection.runs.find((candidate) => candidate.id === input.parentRunId);
    if (parentRun === undefined) {
      return;
    }
    const cohort = parentRun.delegatedCompletion;
    const tasks = input.projection.subagents.filter(
      (candidate) => candidate.origin === "app_owned" && candidate.runId === input.parentRunId,
    );
    if (cohort === undefined && tasks.length === 0) {
      return;
    }
    const emitEvent = emit(input.events, input.command);
    const wakeTaskIds = input.interruptedWakeTaskIds;
    const keptTaskIds = new Set(
      wakeTaskIds !== undefined && cohort?.disposition === "open"
        ? tasks
            .filter(
              (task) =>
                !wakeTaskIds.includes(task.id) &&
                task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed",
            )
            .map((task) => task.id)
        : [],
    );
    const nextCohort =
      keptTaskIds.size > 0
        ? cohort!
        : ({
            disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
            nextGeneration: cohort?.nextGeneration ?? 1,
            delivery: null,
          } as const);
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...parentRun,
        delegatedCompletion: nextCohort,
      },
    });
    for (const task of tasks) {
      if (
        keptTaskIds.has(task.id) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...task,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
          },
          updatedAt: input.now,
        },
      });
    }
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery ?? null);
    if (
      keptTaskIds.size === 0 &&
      input.cancelQueuedDelivery !== false &&
      deliveryRun?.status === "queued"
    ) {
      yield* emitQueuedRunCancellation({
        command: input.command,
        events: input.events,
        projection: input.projection,
        run: deliveryRun,
        now: input.now,
      });
    }
  });

  const disposeAllDelegatedCompletionCohorts = (input: {
    readonly command: OrchestrationV2Command;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
  }) =>
    Effect.forEach(
      Array.from(
        new Set([
          ...input.projection.runs
            .filter((run) => run.delegatedCompletion !== undefined)
            .map((run) => run.id),
          ...input.projection.subagents
            .filter((task) => task.origin === "app_owned" && task.runId !== null)
            .map((task) => task.runId!),
        ]),
      ),
      (parentRunId) =>
        disposeDelegatedCompletionCohort({
          ...input,
          parentRunId,
          disposition: "disposed",
        }),
      { concurrency: 1, discard: true },
    );

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": command.threadId,
      "orchestration_v2.driver": command.modelSelection.instanceId,
    });

    // Tombstones reserve their ids too; recreating one would overwrite its history.
    const existing = yield* findThread(command.threadId);
    if (existing !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const thread: OrchestrationV2AppThread = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      id: command.threadId,
      projectId: command.projectId,
      title: command.title,
      ...(command.titleRenamed === true ? { titleRenamed: true } : {}),
      providerInstanceId: command.modelSelection.instanceId,
      modelSelection: command.modelSelection,
      runtimeMode: command.runtimeMode,
      interactionMode: command.interactionMode,
      branch: command.branch,
      worktreePath: command.worktreePath,
      activeProviderThreadId: null,
      pullRequests: [],
      ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
      // Only stamped work names a remote parent, so a client cannot claim one.
      ...(command.linkOrigin === undefined || command.delegatedFrom === undefined
        ? {}
        : { delegatedFrom: command.delegatedFrom }),
      ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: command.threadId,
        ...(command.workflowRun === undefined ? {} : { workflowStep: true }),
        ...(command.botSession === true ? { botSession: true } : {}),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedAt: null,
      snoozedEventListeners: [],
      lastVisitedAt: null,
      deletedAt: null,
    };

    yield* emitEvent({
      type: "thread.created",
      threadId: command.threadId,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
      payload: thread,
    });
    if (command.importedNativeThread !== undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.providerThread({
            driver: command.importedNativeThread.ref.driver,
            providerInstanceId: command.modelSelection.instanceId,
            nativeThreadId: command.importedNativeThread.ref.nativeId,
          }),
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: command.importedNativeThread.ref,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: command.importedNativeThread.metadata ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    const visitedAt = DateTime.make(command.visitedAt);
    if (Option.isNone(visitedAt)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
      });
    }
    const movesForward =
      thread.lastVisitedAt === null ||
      DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
    const occurredAt = yield* DateTime.now;
    // Opens are timed by the server clock so devices with skewed clocks agree.
    const opens = command.opened
      ? recordThreadOpen(
          thread.opens ?? null,
          DateTime.toEpochMillis(occurredAt),
          command.searchQuery,
        )
      : null;
    if (!movesForward && opens === null) return;
    // Viewing a thread changes read state only. Loading its transcript, bumping
    // updatedAt, or copying the thread into the event makes a read receipt scale with it.
    yield* emit(
      events,
      command,
    )({
      type: "thread.visit-recorded",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt,
      payload: {
        lastVisitedAt: movesForward ? visitedAt.value : thread.lastVisitedAt,
        ...(opens ? { opens } : {}),
      },
    });
  });

  // Recheck under the lock after reading the host. Record the watch first so wake events carry it.
  const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.pull-request-watch.sync" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const { others = [], wake, eventBusPublish, ...primary } = command;
      const hasWakeDelivery = wake !== undefined || (eventBusPublish?.length ?? 0) > 0;
      const entries = [
        { ...primary, includesRemarks: wake?.includesRemarks },
        ...others.map((other) => ({
          type: primary.type,
          commandId: primary.commandId,
          threadId: primary.threadId,
          ...other,
        })),
      ].map((entry) => {
        const key = normalizeThreadPullRequestKey(entry);
        const link = threadPullRequestsOf(thread).find(
          (candidate) =>
            candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
        );
        return { entry, key, link };
      });
      const inactive =
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        isProviderNativeSubagentThread(thread);
      // An idle thread dispatches immediately, bypassing queued-wake validation.
      const outdated = entries.map(
        ({ entry, link }) =>
          (wake?.notification.source.kind === "monitor" || (eventBusPublish?.length ?? 0) > 0) &&
          entry.watch !== null &&
          pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
      );
      if (
        entries.some(({ entry, link }) => link?.watch?.startedAt !== entry.startedAt) ||
        (hasWakeDelivery && inactive) ||
        // One wake cannot drop the news of just some of its pull requests; the sender splits it.
        (entries.length > 1 && outdated.some(Boolean))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The pull request watch ended or its thread settled while it was read.",
        });
      }
      for (const { entry } of entries) {
        const { includesRemarks: _, ...mutation } = entry;
        yield* dispatchThreadMutation(mutation, events, effects);
      }
      if (
        eventBusPublish !== undefined &&
        eventBusPublish.length > 0 &&
        !outdated[0] &&
        (yield* Ref.get(events)).length > 0
      ) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:pr-watch.event-bus.publish`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "pr-watch.event-bus.publish" as const,
              batches: eventBusPublish.map((batch) => ({
                ...batch,
                eventTypes: [...batch.eventTypes],
              })),
            },
          },
        ]);
      }
      if (wake === undefined || outdated[0]) return;
      const { sections, ...wakeMessage } = wake;
      const stamps = entries.map(({ entry, key }, index) => ({
        ...key,
        watchStartedAt: entry.startedAt,
        headSha: entry.includesRemarks === true ? null : (entry.watch?.headSha ?? null),
        ...(entry.watch === null ? { watchEnded: true } : {}),
        ...(entries.length > 1 && sections?.[index] !== undefined
          ? { section: sections[index] }
          : {}),
      }));
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wakeMessage.messageId,
          text: wakeMessage.text,
          notification: {
            ...wakeMessage.notification,
            source:
              wake.notification.source.kind === "monitor"
                ? {
                    kind: "monitor",
                    pullRequest: stamps[0]!,
                    ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
                  }
                : wake.notification.source,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  // Deleted after the share change commits: the files of waiting messages it dismissed or dropped.
  const releaseGuestAttachments = (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    before: OrchestrationV2AppThread["guestShare"],
    after: OrchestrationV2AppThread["guestShare"],
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) => {
    const attachmentIds = releasedGuestAttachmentIds(before ?? null, after ?? null);
    return attachmentIds.length === 0
      ? Effect.void
      : Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:guest-attachment.cleanup`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "attachment.cleanup", attachmentIds: [...attachmentIds] },
          } satisfies PendingOrchestrationEffectV2,
        ]);
  };

  const dispatchGuestShare = Effect.fn("orchestrationV2.dispatch.guestShare")(function* (
    command: GuestShareCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    const now = yield* DateTime.now;
    const decided =
      thread.deletedAt !== null
        ? Result.fail(`Thread ${command.threadId} is deleted.`)
        : decideGuestShareCommand({
            thread,
            command,
            now,
          });
    if (Result.isFailure(decided)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: decided.failure,
      });
    }
    if (decided.success === thread) return;
    yield* emit(
      events,
      command,
    )({
      type: "thread.guest-share-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: decided.success,
    });
    yield* releaseGuestAttachments(command, thread.guestShare, decided.success.guestShare, effects);
  });

  // Emitted before the message so the send and the status change commit together, and so
  // `dispatchMessage`, which reads pending events, keeps the updated share.
  const emitGuestMessageSent = Effect.fn("orchestrationV2.dispatch.guestMessageSent")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    guestMessageId: GuestMessageId,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const now = yield* DateTime.now;
    const decided = decideGuestMessageSend({ thread, guestMessageId, now });
    if (Result.isFailure(decided)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: decided.failure,
      });
    }
    yield* emit(
      events,
      command,
    )({
      type: "thread.guest-share-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: decided.success.thread,
    });
    return decided.success;
  });

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "thread.archive"
          | "thread.unarchive"
          | "thread.settle"
          | "thread.unsettle"
          | "thread.snooze"
          | "thread.unsnooze"
          | "thread.auto-settle.set"
          | "thread.pin"
          | "thread.unpin"
          | "thread.pin.reorder"
          | "thread.tag.set"
          | "thread.active.reorder"
          | "thread.mark-unread"
          | "thread.metadata.update"
          | "thread.pull-request.link"
          | "thread.pull-request.unlink"
          | "thread.pull-request-link.sync"
          | "thread.issue.link"
          | "thread.issue.unlink"
          | "thread.pull-request.watch"
          | "thread.pull-request-watch.sync"
          | "thread.pull-request-watch.checks-reopen"
          | "thread.pull-request.sync"
          | "thread.title.regeneration.complete"
          | "thread.runtime-mode.set"
          | "thread.interaction-mode.set"
          | "thread.model-selection.set"
          | "provider.switch";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const thread = yield* projectionStore.getThread(command.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProjectionError({
            threadId: command.threadId,
            cause,
          }),
      ),
    );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      (thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      });
    }
    // Child tasks report to their parent, which owns PR monitoring; child watches would cause unrelated wakes.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is a subagent; its parent thread watches pull requests.`,
      });
    }
    // Agent watches use the latest executed run to catch calls racing Stop; users can still watch.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      command.link?.source === "agent"
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const latest = latestExecutedRun(runs);
      if (latest !== null && (yield* stopReachedRun(command, command.threadId, latest.id))) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} was stopped.`,
        });
      }
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} worktree changed before the metadata update could be applied.`,
      });
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedBranch !== undefined &&
      command.expectedBranch !== thread.branch
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      });
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || records.runs.length > 0)
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is no longer empty.`,
        });
    }
    if (command.type === "thread.archive" && thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is already archived.`,
      });
    }
    if (command.type === "thread.archive") {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["subagents"])
        .pipe(mapDispatchError(command));
      if (hasRunningDelegatedTasks(records.subagents)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has running delegated tasks. Wait for them or cancel them before archiving.`,
        });
      }
    }
    if (command.type === "thread.unarchive" && thread.archivedAt === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not archived.`,
      });
    }
    if (
      (command.type === "thread.settle" ||
        command.type === "thread.unsettle" ||
        command.type === "thread.snooze" ||
        command.type === "thread.unsnooze" ||
        command.type === "thread.auto-settle.set" ||
        command.type === "thread.pin" ||
        command.type === "thread.unpin" ||
        command.type === "thread.pin.reorder" ||
        command.type === "thread.active.reorder" ||
        command.type === "thread.pull-request.sync") &&
      thread.archivedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is archived.`,
      });
    }
    // Reject reorder after unpin so a raced request cannot restore a cleared pin.
    if (command.type === "thread.pin.reorder" && thread.pinnedAt == null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not pinned and cannot be reordered.`,
      });
    }
    if (
      command.type === "thread.active.reorder" &&
      (thread.pinnedAt != null || thread.settledOverride === "settled")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active and cannot be reordered.`,
      });
    }
    if (command.type === "thread.pull-request.sync") {
      const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      const currentSequence = yield* eventSink.latestSequence({ threadId: command.threadId }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.workspaceRoot !== command.expected.workspaceRoot ||
        // A replacement rewrites pullRequests, which the expected fields do not capture.
        (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} changed before pull request discovery.`,
        });
      }
    }
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "providerThreads", "turnItems"],
        {
          turnItemTypes:
            command.expectedLatestRunId === undefined
              ? ["secret_request", "command_execution", "dynamic_tool", "subagent"]
              : [
                  "secret_request",
                  "email_request",
                  "command_execution",
                  "dynamic_tool",
                  "subagent",
                ],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      if (
        command.expectedLatestRunId !== undefined &&
        ((thread.awaitedEventListeners?.length ?? 0) > 0 ||
          (thread.awaitedEventListenerIds?.length ?? 0) > 0)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has automatic follow-up work.`,
        });
      }
      if (
        command.expectedLatestRunId !== undefined &&
        projection.runs.reduce<OrchestrationV2Run | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        )?.id !== command.expectedLatestRunId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread received another run before settlement.",
        });
      }
      const queuedMessages = yield* projectionStore
        .getMessagesById(
          command.threadId,
          projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        )
        .pipe(mapDispatchError(command));
      const automaticMessageIds = new Set(
        [...queuedMessages.values()]
          .filter(
            (message) =>
              message.role === "user" &&
              (message.createdBy !== "user" ||
                isAutomatedMessage(message) ||
                message.notification !== undefined ||
                message.delegatedCompletion !== undefined),
          )
          .map((message) => message.id),
      );
      const automaticQueuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && automaticMessageIds.has(run.userMessageId),
      );
      const runningRunExists = projection.runs.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      const queuedMessageExists = projection.runs.some(
        (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
      );
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const blockingRequestExists = pendingRequests.some(
        (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
      );
      const pendingInteractiveItemExists = projection.turnItems.some(
        (item) => item.type === "secret_request" || item.type === "email_request",
      );
      // Settling detaches the provider session, which ends the work running inside it. Hold for
      // the work auto-settle waits on. Delegated tasks run in their own thread and survive.
      const awaitedSessionWorkExists =
        !runningRunExists &&
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: projection.runs.findLast((run) => run.status !== "queued"),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
        );
      const blocker =
        blockingRequestExists || pendingInteractiveItemExists
          ? "is waiting on an approval or question. Answer it before settling."
          : runningRunExists
            ? "is still running. Stop it before settling."
            : queuedMessageExists
              ? "has a queued message. Send it or remove it from the queue before settling."
              : awaitedSessionWorkExists
                ? "is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle."
                : null;
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker}`,
        });
      }

      for (const request of pendingRequests) {
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            decision: "cancel",
          },
          events,
          effects,
        );
      }
      for (const run of automaticQueuedRuns) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: run.id,
          },
          events,
          "cohort",
        );
      }
    }

    const needsProviderState =
      command.type === "thread.runtime-mode.set" ||
      command.type === "thread.model-selection.set" ||
      command.type === "provider.switch" ||
      command.type === "thread.archive" ||
      command.type === "thread.settle" ||
      (command.type === "thread.metadata.update" &&
        command.worktreePath !== undefined &&
        command.worktreePath !== thread.worktreePath);
    const providerContext = needsProviderState
      ? yield* projectionStore
          .getThreadProviderContext(
            command.threadId,
            command.type === "thread.model-selection.set" || command.type === "provider.switch"
              ? command.modelSelection.instanceId
              : undefined,
          )
          .pipe(mapDispatchError(command))
      : null;
    const providerSwitchPlan =
      command.type === "thread.model-selection.set" || command.type === "provider.switch"
        ? yield* Effect.gen(function* () {
            yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: command.commandId,
                    providerInstanceId: command.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            const plan = yield* providerSwitchService
              .plan({
                projection: providerContext!,
                targetModelSelection: command.modelSelection,
              })
              .pipe(mapDispatchError(command));
            if (plan.instanceChanged || plan.releaseProviderSessionIds.length > 0) {
              const projection = yield* loadProjectionForCommand(command, ["runs"], {
                turnItemTypes: [],
              });
              if (projection.runs.some(isActiveRun)) {
                return yield* new OrchestratorProviderSelectionBusyError({
                  commandId: command.commandId,
                  threadId: command.threadId,
                });
              }
            }
            return plan;
          })
        : null;

    // Archive and settle stop idle background work; serialized commands prevent starts racing detach.
    // Settlement rejects active or blocked runs.
    const detachSessionIds = new Set(
      command.type === "thread.archive" || command.type === "thread.settle"
        ? (providerContext?.providerSessions ?? []).map((session) => session.id)
        : command.type === "thread.metadata.update" &&
            command.worktreePath !== undefined &&
            command.worktreePath !== thread.worktreePath
          ? (providerContext?.providerSessions ?? []).map((session) => session.id)
          : command.type === "thread.runtime-mode.set"
            ? (providerContext?.providerSessions ?? [])
                .filter(
                  (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
                )
                .map((session) => session.id)
            : (providerSwitchPlan?.releaseProviderSessionIds ?? []),
    );
    const liveSessions = (providerContext?.providerSessions ?? []).filter(
      (session) =>
        detachSessionIds.has(session.id) &&
        session.status !== "stopped" &&
        session.status !== "error",
    );
    if (
      command.type !== "thread.archive" &&
      command.type !== "thread.settle" &&
      liveSessions.length > 0
    ) {
      // The provider context holds only the active and target provider threads; a session kept
      // busy by an earlier queued hand-off owns neither, so probe every thread of this one.
      const { providerThreads } = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerThreads"], {
          omitSettledSubagentRecords: true,
        })
        .pipe(mapDispatchError(command));
      for (const session of liveSessions) {
        if (yield* sessionHasBackgroundWork(session, providerThreads)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
          });
        }
      }
    }

    const now = yield* DateTime.now;
    let restoredUnsettledAt: DateTime.Utc | null | undefined;
    if (command.type === "thread.unsettle" && command.restoreUnsettledAt !== undefined) {
      const parsed =
        command.restoreUnsettledAt === null
          ? Option.some(null)
          : DateTime.make(command.restoreUnsettledAt);
      if (Option.isNone(parsed)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} unsettle anchor ${command.restoreUnsettledAt} is not a valid time.`,
        });
      }
      restoredUnsettledAt = parsed.value;
    }
    let snoozedUntil: DateTime.Utc | null = null;
    // "Retry now" is the user's clock, so the server names the record and its time.
    let stallRetryNowRecovery: OrchestrationV2StallRecoveryUpdate | null = null;
    if (command.type === "thread.metadata.update" && command.stallRetryNow === true) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error", "run_interrupt_request"] },
      );
      const run = stalledRun(projection.runs, projection.turnItems);
      if (run === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread is no longer stalled, so there is no retry to hurry.",
        });
      }
      if (thread.archivedAt !== null || thread.settledOverride === "settled") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Unarchive or unsettle this thread before retrying it.",
        });
      }
      if (projection.runtimeRequests.some((request) => request.status === "pending")) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Answer the pending request before retrying this thread.",
        });
      }
      const previous = thread.stallRecovery;
      const nowMs = DateTime.toEpochMillis(now);
      const previousMs =
        previous?.runId === run.id ? Date.parse(previous.nextAttemptAt) : Number.NaN;
      // Keep the retry-now timestamp immediately due and distinct from any prior attempt time
      // so a same-millisecond retry still produces a fresh command id.
      const retryAtMs = previousMs === nowMs ? nowMs - 1 : nowMs;
      stallRetryNowRecovery = {
        runId: run.id,
        attempt: previous?.runId === run.id ? previous.attempt : 1,
        nextAttemptAt: DateTime.formatIso(DateTime.makeUnsafe(retryAtMs)),
      };
    }
    if (command.type === "thread.metadata.update" && command.stallRecovery != null) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error", "run_interrupt_request"] },
      );
      const stallRecovery = command.stallRecovery;
      const nextAttemptMs = Date.parse(stallRecovery.nextAttemptAt);
      const run = stalledRun(projection.runs, projection.turnItems);
      // Arming is only a schedule, so a pending question does not refuse it: the retry itself
      // waits, and a refusal would be receipted against the sweep's next identical command.
      // Archived or settled only pauses the retries. Refusing would be receipted under an id the
      // sweep derives again after the thread comes back, so the schedule lands either way.
      if (!Number.isFinite(nextAttemptMs) || run?.id !== stallRecovery.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The overloaded run changed before its retry could be configured.",
        });
      }
    }
    if (command.type === "thread.snooze") {
      const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      });
      const parsedSnoozedUntil = DateTime.make(command.snoozedUntil);
      if (
        Option.isNone(parsedSnoozedUntil) ||
        DateTime.toEpochMillis(parsedSnoozedUntil.value) <= DateTime.toEpochMillis(now)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future.`,
        });
      }
      if (
        projection.runtimeRequests.some(
          (request) => request.status === "pending" && request.kind !== "user_input",
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a pending approval and cannot be snoozed.`,
        });
      }
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })).messages;
      const automaticMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.notification !== undefined || message.delegatedCompletion !== undefined,
          )
          .map((message) => message.id),
      );
      const userRuns = queuedRuns.filter((run) => !automaticMessageIds.has(run.userMessageId));
      // User work waiting behind a usage limit cannot start until the reset or the user acts.
      const latest = latestExecutedRun(projection.runs);
      const limitRecords =
        userRuns.length === 0 || latest?.status !== "failed"
          ? null
          : yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
              turnItemTypes: ["error"],
              turnItemRunIds: [latest.id],
            });
      const heldBehindLimit =
        limitRecords !== null &&
        userRuns.every((run) =>
          usageLimitHoldsQueue({ ...limitRecords, runs: projection.runs }, run.providerInstanceId),
        );
      if (userRuns.length > 0 && !heldBehindLimit) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a queued run and cannot be snoozed.`,
        });
      }
      snoozedUntil = parsedSnoozedUntil.value;
    }
    let markUnreadVisitedAt: DateTime.Utc | null = null;
    if (command.type === "thread.mark-unread") {
      const shell = yield* projectionStore
        .getThreadShell(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const latestRunCompletedAt = shell?.latestRunCompletedAt ?? null;
      if (latestRunCompletedAt === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has no completed run to mark unread.`,
        });
      }
      markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.archive":
          return {
            ...thread,
            archivedAt: now,
            titleRegeneration: null,
            guestShare: null,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            updatedAt: now,
          };
        case "thread.unarchive":
          return { ...thread, archivedAt: null, updatedAt: now };
        case "thread.settle": {
          const wasPinned = thread.pinnedAt != null;
          const alreadySettled =
            thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
          return {
            ...thread,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            awaitedEventListeners: [],
            awaitedEventListenerIds: [],
            snoozedEventListeners: [],
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            unsettledAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            snoozedAt: null,
            updatedAt:
              alreadySettled &&
              thread.snoozedAt == null &&
              (thread.snoozedEventListeners?.length ?? 0) === 0
                ? thread.updatedAt
                : now,
          };
        }
        case "thread.unsettle": {
          const alreadyPinnedActive = thread.settledOverride === "active";
          return {
            ...thread,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: alreadyPinnedActive
              ? (thread.unsettledAt ?? null)
              : restoredUnsettledAt === undefined
                ? now
                : restoredUnsettledAt,
            updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
          };
        }
        case "thread.snooze": {
          // Re-snoozing acknowledges the latest wake even at the same time; commandId deduplicates retries.
          const nextFireAt = snoozedUntil !== null ? DateTime.formatIso(snoozedUntil) : null;
          const snoozeEventId =
            nextFireAt !== null
              ? timeSnoozeEventId(thread.id, nextFireAt, command.commandId)
              : null;
          const remaining = (thread.snoozedEventListeners ?? []).filter(
            (entry) => !isTimeSnoozeListenerId(entry.listenerId),
          );
          return {
            ...thread,
            snoozedAt: now,
            snoozedEventListeners:
              nextFireAt === null
                ? remaining
                : [
                    ...remaining,
                    {
                      listenerId: timeSnoozeListenerId(thread.id),
                      label: "Snooze",
                      sourceKind: "timer",
                      nextFireAt,
                      ...(snoozeEventId !== null ? { pairedEventId: snoozeEventId } : {}),
                    },
                  ],
            updatedAt: now,
          };
        }
        case "thread.unsnooze": {
          const currentSnoozed = thread.snoozedEventListeners ?? [];
          if (command.reason === "timer") {
            const activeTimeSnooze = currentSnoozed.find((entry) =>
              isTimeSnoozeListenerId(entry.listenerId),
            );
            if (command.expectedEventId !== undefined) {
              if (
                activeTimeSnooze === undefined ||
                (activeTimeSnooze.pairedEventId != null &&
                  activeTimeSnooze.pairedEventId !== command.expectedEventId)
              ) {
                return thread;
              }
            } else if (
              command.expectedSnoozedAt !== undefined &&
              (thread.snoozedAt == null ||
                DateTime.formatIso(thread.snoozedAt) !== command.expectedSnoozedAt)
            ) {
              return thread;
            }
            const remaining = currentSnoozed.filter(
              (entry) => !isTimeSnoozeListenerId(entry.listenerId),
            );
            const removed = remaining.length !== currentSnoozed.length;
            return {
              ...thread,
              snoozedAt: remaining.length === 0 ? null : thread.snoozedAt,
              snoozedEventListeners: remaining,
              lastSnoozeWakeAt: removed ? now : thread.lastSnoozeWakeAt,
              updatedAt: removed ? now : thread.updatedAt,
            };
          }
          const alreadyAwake = currentSnoozed.length === 0 && thread.snoozedAt == null;
          return {
            ...thread,
            snoozedAt: null,
            snoozedEventListeners: [],
            lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyAwake ? thread.updatedAt : now,
          };
        }
        case "thread.auto-settle.set": {
          const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
          return {
            ...thread,
            autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
            updatedAt: unchanged ? thread.updatedAt : now,
          };
        }
        case "thread.pin": {
          const alreadyPinned = thread.pinnedAt != null;
          const promotes =
            thread.settledOverride === "settled" || (thread.snoozedEventListeners?.length ?? 0) > 0;
          return {
            ...thread,
            pinnedAt: alreadyPinned ? thread.pinnedAt : now,
            ...(alreadyPinned || command.orderKey === undefined
              ? {}
              : { pinOrderKey: command.orderKey }),
            settledOverride:
              thread.settledOverride === "settled" ? "active" : thread.settledOverride,
            settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
            ...(thread.settledOverride === "settled" ? { unsettledAt: now } : {}),
            snoozedAt: null,
            snoozedEventListeners: [],
            lastSnoozeWakeAt:
              (thread.snoozedEventListeners?.length ?? 0) === 0 ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
          };
        }
        case "thread.unpin": {
          const alreadyUnpinned = thread.pinnedAt == null;
          return {
            ...thread,
            pinnedAt: null,
            pinOrderKey: null,
            updatedAt: alreadyUnpinned ? thread.updatedAt : now,
          };
        }
        case "thread.pin.reorder": {
          const keyUnchanged = thread.pinOrderKey === command.orderKey;
          return {
            ...thread,
            pinOrderKey: command.orderKey,
            updatedAt: keyUnchanged ? thread.updatedAt : now,
          };
        }
        case "thread.active.reorder": {
          return {
            ...thread,
            activeOrderKey: command.orderKey,
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.tag.set": {
          const current = thread.tags ?? [];
          return {
            ...thread,
            tags: command.tagged
              ? current.includes(command.tag)
                ? current
                : [...current, command.tag]
              : current.filter((tag) => tag !== command.tag),
          };
        }
        case "thread.mark-unread": {
          // Retire an expired time-snooze before rewinding the visit, preserving its settlement timer.
          const currentSnoozed = thread.snoozedEventListeners ?? [];
          const timeSnooze = currentSnoozed.find((entry) =>
            isTimeSnoozeListenerId(entry.listenerId),
          );
          const timeSnoozeMs =
            timeSnooze?.nextFireAt != null ? Date.parse(timeSnooze.nextFireAt) : Number.NaN;
          const snoozeExpired =
            timeSnooze?.nextFireAt != null &&
            !Number.isNaN(timeSnoozeMs) &&
            timeSnoozeMs <= DateTime.toEpochMillis(now);
          const remaining = snoozeExpired
            ? currentSnoozed.filter((entry) => !isTimeSnoozeListenerId(entry.listenerId))
            : currentSnoozed;
          return {
            ...thread,
            lastVisitedAt: markUnreadVisitedAt,
            ...(snoozeExpired && timeSnooze?.nextFireAt != null
              ? {
                  snoozedEventListeners: remaining,
                  snoozedAt: remaining.length === 0 ? null : thread.snoozedAt,
                  lastSnoozeWakeAt: DateTime.makeUnsafe(timeSnooze.nextFireAt),
                }
              : {}),
          };
        }
        case "thread.metadata.update": {
          const eventListenerWaitPatch = (() => {
            const wait = command.eventListenerWait;
            if (wait === undefined) return {};
            const mode = wait.awaitMode ?? (wait.awaited === true ? "working" : "none");
            const removeSet = new Set(wait.listenerIds);
            const entriesById = new Map(
              (wait.entries ?? []).map((entry) => [entry.listenerId, entry] as const),
            );
            const incomingEntries = wait.listenerIds.map(
              (listenerId) =>
                entriesById.get(listenerId) ?? {
                  listenerId,
                  label: "Awaiting event",
                },
            );
            const prevWorking = [
              ...(thread.awaitedEventListeners ?? []),
              ...(thread.awaitedEventListenerIds ?? [])
                .filter(
                  (id) =>
                    !(thread.awaitedEventListeners ?? []).some((entry) => entry.listenerId === id),
                )
                .map((listenerId) => ({ listenerId, label: "Awaiting event" })),
            ];
            const prevSnoozed = thread.snoozedEventListeners ?? [];
            const filteredWorking = prevWorking.filter((entry) => !removeSet.has(entry.listenerId));
            const filteredSnoozed = prevSnoozed.filter((entry) => !removeSet.has(entry.listenerId));
            const clearedLastSnooze = prevSnoozed.length > 0 && filteredSnoozed.length === 0;
            if (mode === "working") {
              const nextWorking = [...filteredWorking, ...incomingEntries];
              return {
                awaitedEventListeners: nextWorking,
                awaitedEventListenerIds: nextWorking.map((entry) => entry.listenerId),
                snoozedEventListeners: filteredSnoozed,
                ...(clearedLastSnooze ? { snoozedAt: null } : {}),
              };
            }
            if (mode === "snoozed") {
              const nextSnoozed = [...filteredSnoozed, ...incomingEntries];
              return {
                awaitedEventListeners: filteredWorking,
                awaitedEventListenerIds: filteredWorking.map((entry) => entry.listenerId),
                snoozedEventListeners: nextSnoozed,
                // Acknowledge any failure that triggered this event snooze so it stays snoozed until a fresh failure or wake.
                snoozedAt: now,
              };
            }
            return {
              awaitedEventListeners: filteredWorking,
              awaitedEventListenerIds: filteredWorking.map((entry) => entry.listenerId),
              snoozedEventListeners: filteredSnoozed,
              ...(clearedLastSnooze ? { snoozedAt: null } : {}),
            };
          })();
          return {
            ...thread,
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
            ...eventListenerWaitPatch,
            ...(command.stallRecovery === undefined
              ? {}
              : { stallRecovery: command.stallRecovery }),
            ...(stallRetryNowRecovery === null ? {} : { stallRecovery: stallRetryNowRecovery }),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            ...(command.baseBranch === undefined ? {} : { baseBranch: command.baseBranch }),
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            ...(command.regenerateTitle === true
              ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
              : command.regenerateTitle === false || command.title !== undefined
                ? { titleRegeneration: null }
                : {}),
            updatedAt: now,
          };
        }
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            const link = existing
              ? {
                  ...existing,
                  source: command.source,
                  url: canonicalizeGitCafePullRequestUrl(command.url),
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                }
              : {
                  ...key,
                  url: canonicalizeGitCafePullRequestUrl(command.url),
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                  source: command.source,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                };
            const branch = thread.branchPullRequest;
            const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
            // A link hides the branch pull request, so the first one keeps it: always when the
            // user links, and for one opened here when it is in another repository, such as a
            // tracked one.
            const keepsBranchPullRequest =
              command.source === "manual" ||
              (command.source === "created" &&
                branchKey !== null &&
                (branchKey.host !== key.host || branchKey.repository !== key.repository));
            pullRequests = [
              ...(keepsBranchPullRequest &&
              branch &&
              branchKey &&
              visibleThreadPullRequests(links).length === 0 &&
              !threadPullRequestKeysEqual(branchKey, key) &&
              !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
                ? [
                    {
                      ...branchKey,
                      url: canonicalizeGitCafePullRequestUrl(branch.url),
                      source: "manual" as const,
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                    },
                  ]
                : []),
              ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
              link,
            ];
          } else if (command.type === "thread.pull-request.unlink") {
            if (!existing) return thread;
            const belongsToStack =
              existing.source === "stack" ||
              existing.stack !== null ||
              links.some(
                (link) =>
                  link.host.toLowerCase() === key.host &&
                  link.repository.toLowerCase() === key.repository &&
                  link.stack?.layers.some((layer) => layer.number === key.number),
              );
            pullRequests = belongsToStack
              ? links.map((link) =>
                  link === existing
                    ? {
                        ...withPullRequestWatch(link, undefined),
                        source: "stack-dismissed" as const,
                      }
                    : link,
                )
              : links.filter((link) => link !== existing);
          } else {
            if (!existing) return thread;
            pullRequests = links.map((link) =>
              link === existing
                ? { ...link, snapshot: command.snapshot, stack: command.stack }
                : link,
            );
          }
          return {
            ...thread,
            pullRequests,
            linkedPullRequest:
              thread.linkedPullRequest &&
              pullRequests.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(
                    link,
                    legacyThreadPullRequestKey(thread.linkedPullRequest!),
                  ),
              )
                ? thread.linkedPullRequest
                : null,
            updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
          };
        }
        case "thread.issue.link":
        case "thread.issue.unlink": {
          const links = thread.issues ?? [];
          const existing = links.find((link) => threadIssueKeysEqual(link, command));
          if (command.type === "thread.issue.unlink") {
            if (!existing) return thread;
            return { ...thread, issues: links.filter((link) => link !== existing), updatedAt: now };
          }
          if (existing) return thread;
          return {
            ...thread,
            issues: [
              ...links,
              {
                tracker: command.tracker,
                host: command.host.trim().toLowerCase(),
                scope: command.scope.trim(),
                key: command.key.trim(),
                projectId: command.projectId,
                url: command.url,
                displayKey: command.displayKey,
                title: command.title,
                source: command.source,
                linkedAt: DateTime.formatIso(now),
              },
            ],
            updatedAt: now,
          };
        }
        case "thread.pull-request-watch.checks-reopen": {
          const linked = threadPullRequestsOf(thread);
          if (!linked.some((link) => link.watch?.checksPending !== undefined)) return thread;
          return {
            ...thread,
            pullRequests: linked.map((link) =>
              link.watch?.checksPending === undefined
                ? link
                : { ...link, watch: withoutChecksAnswer(link.watch) },
            ),
          };
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
          const links =
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.link !== undefined &&
            !linked.some(visible)
              ? [
                  ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
                  {
                    ...key,
                    url: canonicalizeGitCafePullRequestUrl(command.link.url),
                    ...((command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl) !==
                      undefined && {
                      repositoryWebUrl:
                        command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl,
                    }),
                    source: command.link.source,
                    linkedAt: startedAt,
                    snapshot: null,
                    stack: null,
                    ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
                  },
                ]
              : linked;
          const existing = links.find(visible);
          if (existing === undefined) return thread;
          const watch =
            command.type === "thread.pull-request-watch.sync"
              ? existing.watch?.startedAt === command.startedAt
                ? syncedPullRequestWatch(existing.watch, command)
                : existing.watch
              : !command.watching
                ? undefined
                : withUntil(
                    existing.watch ?? {
                      startedAt,
                      headSha: null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      conflicting: false,
                      // Watching again must not repeat check or conflict news the last watch told.
                      ...(existing.endedWatch && {
                        headSha: existing.endedWatch.headSha,
                        failedChecks: existing.endedWatch.failedChecks,
                        passed: existing.endedWatch.passed,
                        passedChecks: existing.endedWatch.passedChecks,
                        conflicting: existing.endedWatch.conflicting,
                        rebaseRequired: existing.endedWatch.rebaseRequired,
                      }),
                      awaitingBaseline: existing.endedWatch
                        ? existing.endedWatch.awaitingBaseline
                        : "all",
                      ...(existing.endedWatch?.owedChecks !== undefined && {
                        owedChecks: existing.endedWatch.owedChecks,
                      }),
                      ...(existing.endedWatch?.awaitingApproval !== undefined && {
                        awaitingApproval: existing.endedWatch.awaitingApproval,
                      }),
                      ...(existing.endedWatch?.approvalAnnounced !== undefined && {
                        approvalAnnounced: existing.endedWatch.approvalAnnounced,
                      }),
                      // CI pending with no failure yet at the start may fail before the first
                      // read. A caller's fresh read beats the link's last sync; a finished-checks
                      // answer kept from the last watch may be an older head's.
                      ...((command.type === "thread.pull-request.watch" &&
                      command.checksPending !== undefined
                        ? command.checksPending
                        : existing.snapshot?.checksState === "pending" ||
                          existing.endedWatch?.checksPending === true) && { checksPending: true }),
                      ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
                        checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
                      }),
                      remarksThrough: startedAt,
                      remarkIds: [],
                      wakes: 0,
                    },
                    command.until,
                  );
          if (watch === existing.watch && links === linked) return thread;
          const final =
            command.type === "thread.pull-request-watch.sync" && watch === undefined
              ? command.endedWatch
              : undefined;
          return {
            ...thread,
            pullRequests: links.map((link) =>
              link === existing
                ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
                : link,
            ),
            updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
          };
        }
        case "thread.pull-request.sync":
          return {
            ...thread,
            branchPullRequest: command.branchPullRequest,
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            updatedAt: thread.updatedAt,
          };
        case "thread.title.regeneration.complete":
          return thread.titleRegeneration?.requestId === command.requestId
            ? {
                ...thread,
                ...(command.title === undefined
                  ? {}
                  : { title: command.title, titleRenamed: false }),
                ...(command.outcome === undefined
                  ? {}
                  : {
                      lastTitleRegeneration: {
                        ...command.outcome,
                        requestId: command.requestId,
                        completedAt: now,
                      },
                    }),
                titleRegeneration: null,
                updatedAt: now,
              }
            : thread;
        case "thread.runtime-mode.set":
          return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
        case "thread.interaction-mode.set":
          return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
        case "thread.model-selection.set":
        case "provider.switch":
          return {
            ...thread,
            providerInstanceId: command.modelSelection.instanceId,
            modelSelection: command.modelSelection,
            updatedAt: now,
          };
      }
    })();
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      if (updatedThread === thread) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-synced",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: updatedThread,
      });
      return;
    }
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, normalizeThreadPullRequestKey(command)),
      );
      if (link === undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: link,
      });
      return;
    }
    const eventType = (() => {
      switch (command.type) {
        case "thread.archive":
          return "thread.archived" as const;
        case "thread.unarchive":
          return "thread.unarchived" as const;
        case "thread.settle":
          return "thread.settled" as const;
        case "thread.unsettle":
          return "thread.unsettled" as const;
        case "thread.snooze":
          return "thread.snoozed" as const;
        case "thread.unsnooze":
          return "thread.unsnoozed" as const;
        case "thread.auto-settle.set":
          return "thread.auto-settle-set" as const;
        case "thread.pin":
          return "thread.pinned" as const;
        case "thread.unpin":
          return "thread.unpinned" as const;
        case "thread.pin.reorder":
          return "thread.pin-reordered" as const;
        case "thread.active.reorder":
          return "thread.active-reordered" as const;
        case "thread.tag.set":
          return "thread.tags-updated" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
        case "thread.metadata.update":
        case "thread.title.regeneration.complete":
          return "thread.metadata-updated" as const;
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request.watch":
        case "thread.pull-request.sync":
          return "thread.pull-request-synced" as const;
        case "thread.issue.link":
        case "thread.issue.unlink":
          return "thread.issue-synced" as const;
        case "thread.runtime-mode.set":
          return "thread.runtime-mode-updated" as const;
        case "thread.interaction-mode.set":
          return "thread.interaction-mode-updated" as const;
        case "thread.model-selection.set":
          return thread.providerInstanceId === command.modelSelection.instanceId
            ? ("thread.model-selection-updated" as const)
            : ("thread.provider-switched" as const);
        case "provider.switch":
          return "thread.provider-switched" as const;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });
    // Stop retrying leaves the mark a Stop leaves, or the next sweep would arm the run again.
    if (command.type === "thread.metadata.update" && command.stallRecovery === null) {
      const projection = yield* loadProjectionForCommand(command, ["runs", "turnItems"], {
        turnItemTypes: ["error", "run_interrupt_request"],
      });
      // Mark the run the retries belong to, which the schedule alone may not name yet.
      const run = stalledRun(projection.runs, projection.turnItems);
      // A retry that already started is running work, which only a Stop ends. Accepting this
      // would stop nothing and let that retry stall again.
      if (run === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread is not stalled, so there are no retries to stop.",
        });
      }
      yield* markStoppedRun({ command, events, thread: updatedThread, run, now });
    }
    // Archiving ends the guest share, so its waiting files go too.
    yield* releaseGuestAttachments(command, thread.guestShare, updatedThread.guestShare, effects);

    // Schedule or cancel one-shot Event Bus time-snooze atomically with the domain commit.
    if (command.type === "thread.snooze" && snoozedUntil !== null) {
      const snoozedUntilIso = DateTime.formatIso(snoozedUntil);
      const snoozeEventId = timeSnoozeEventId(command.threadId, snoozedUntilIso, command.commandId);
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:thread.snooze.schedule`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "thread.snooze.schedule" as const,
            snoozedUntil: snoozedUntilIso,
            snoozedAt: DateTime.formatIso(now),
            eventId: snoozeEventId,
          },
        },
      ]);
    } else if (
      (command.type === "thread.unsnooze" &&
        (command.reason !== "timer" || updatedThread !== thread)) ||
      (command.type === "thread.pin" && (thread.snoozedEventListeners?.length ?? 0) > 0) ||
      (command.type === "thread.settle" && (thread.snoozedEventListeners?.length ?? 0) > 0) ||
      (command.type === "thread.archive" && (thread.snoozedEventListeners?.length ?? 0) > 0)
    ) {
      const cancelReason =
        command.type === "thread.unsnooze"
          ? command.reason
          : command.type === "thread.pin"
            ? ("pin" as const)
            : command.type === "thread.settle"
              ? ("settle" as const)
              : ("archive" as const);
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:thread.snooze.cancel`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "thread.snooze.cancel" as const,
            reason: cancelReason,
          },
        },
      ]);
    }

    // Drive Event Bus PR watch source/listener bindings directly from the domain commit so
    // MCP, Web, Mobile, and settling all share a single authoritative watch lifecycle.
    if (command.type === "thread.pull-request.watch" && updatedThread !== thread) {
      const prKey = normalizeThreadPullRequestKey(command);
      const updatedLink = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, prKey),
      );
      if (updatedLink !== undefined) {
        const previousLink = threadPullRequestsOf(thread).find((candidate) =>
          threadPullRequestKeysEqual(candidate, prKey),
        );
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:pr-watch.event-bus.sync`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "pr-watch.event-bus.sync" as const,
              host: updatedLink.host,
              repository: updatedLink.repository,
              number: updatedLink.number,
              url: updatedLink.url,
              watching: updatedLink.watch !== undefined,
              ...(updatedLink.watch?.startedAt !== undefined
                ? { watchStartedAt: updatedLink.watch.startedAt }
                : previousLink?.watch?.startedAt !== undefined
                  ? { watchStartedAt: previousLink.watch.startedAt }
                  : {}),
              ...(updatedLink.watch !== undefined
                ? {
                    until: updatedLink.watch.until ?? ("checks" as const),
                    ...(updatedLink.watch.checksPending !== undefined
                      ? { checksPending: updatedLink.watch.checksPending }
                      : {}),
                    runtimeMode: updatedThread.runtimeMode,
                    interactionMode: updatedThread.interactionMode,
                  }
                : {}),
            },
          },
        ]);
      }
    } else if (updatedThread.pullRequests !== thread.pullRequests) {
      const remaining = threadPullRequestsOf(updatedThread);
      const endedPrWatches = threadPullRequestsOf(thread).filter(
        (link) =>
          link.watch !== undefined &&
          !remaining.some(
            (next) => next.watch !== undefined && threadPullRequestKeysEqual(next, link),
          ),
      );
      if (endedPrWatches.length > 0) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          ...endedPrWatches.map((link, index) => ({
            id: `effect:${command.commandId}:pr-watch.event-bus.sync:${index}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "pr-watch.event-bus.sync" as const,
              host: link.host,
              repository: link.repository,
              number: link.number,
              url: link.url,
              watching: false,
              ...(link.watch?.startedAt !== undefined
                ? { watchStartedAt: link.watch.startedAt }
                : {}),
            },
          })),
        ]);
      }
    }

    if (
      command.type === "thread.model-selection.set" &&
      providerSwitchPlan !== null &&
      !providerSwitchPlan.instanceChanged &&
      providerSwitchPlan.releaseProviderSessionIds.length === 0
    ) {
      const { providerThread, providerTurn } = yield* projectionStore
        .getRunningTurnContext(command.threadId)
        .pipe(mapDispatchError(command));
      const providerSessionId = providerThread?.providerSessionId;
      if (providerThread !== undefined && providerTurn !== undefined && providerSessionId) {
        const session = yield* providerSessions.get(providerSessionId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (Option.isSome(session) && session.value.applyModelSelection !== undefined) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:provider-session.apply-model-selection`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.apply-model-selection",
                providerSessionId,
                providerThreadId: providerThread.id,
                modelSelection: command.modelSelection,
              },
            } satisfies PendingOrchestrationEffectV2,
          ]);
        }
      }
    }

    // Queued even while no session is live: it runs after any in-flight turn start publishes one.
    if (
      (command.type === "thread.metadata.update" ||
        command.type === "thread.title.regeneration.complete") &&
      updatedThread.title !== thread.title
    ) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.apply-thread-title`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-session.apply-thread-title", title: updatedThread.title },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }

    if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "regenerate",
        }),
      ]);
    }

    if (command.type === "thread.archive") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "messages"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      const emitEvent = emit(events, command);
      const activeRunIds = new Set(
        projection.runs
          .filter((run) => run.status === "queued" || run.status === "preparing")
          .map((run) => run.id),
      );
      const preparingRuns = projection.runs.filter((run) => run.status === "preparing");
      const preparationItems =
        preparingRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["turnItems"], {
              turnItemTypes: ["command_execution"],
              turnItemRunIds: preparingRuns.map((run) => run.id),
            })).turnItems;
      for (const run of projection.runs.filter((candidate) => activeRunIds.has(candidate.id))) {
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
        });
      }
      for (const run of preparingRuns) {
        const preparationItem = preparationItems.find(
          (item) =>
            item.runId === run.id &&
            item.type === "command_execution" &&
            item.input === WORKSPACE_PREPARATION_INPUT &&
            item.status === "running",
        );
        if (preparationItem === undefined) continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: preparationItem.nodeId ?? undefined,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "cancelled",
            title: "Workspace preparation cancelled",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      for (const attempt of projection.attempts.filter(
        (candidate) =>
          activeRunIds.has(candidate.runId) &&
          (candidate.status === "pending" || candidate.status === "running"),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === attempt.runId)!;
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: attempt.runId,
          nodeId: attempt.rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...attempt, status: "cancelled", completedAt: now },
        });
      }
      for (const node of projection.nodes.filter(
        (candidate) =>
          candidate.runId !== null &&
          activeRunIds.has(candidate.runId) &&
          ["pending", "running", "waiting"].includes(candidate.status),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === node.runId)!;
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: node.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...node, status: "cancelled", completedAt: now },
        });
      }
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      if (pendingRequests.length > 0) {
        const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
        const pendingRequestNodeIds = new Set(pendingRequests.map((request) => request.nodeId));
        const { turnItems: pendingRequestItems } = yield* loadProjectionForCommand(
          command,
          ["turnItems"],
          {
            turnItemTypes: ["approval_request", "user_input_request"],
            turnItemRequestIds: pendingRequests.map((request) => request.id),
          },
        );
        for (const request of pendingRequests) {
          yield* emitEvent({
            type: "runtime-request.updated",
            threadId: command.threadId,
            nodeId: request.nodeId,
            occurredAt: now,
            payload: {
              ...request,
              status: "cancelled",
              responseCapability: { type: "not_resumable", reason: "The thread was archived." },
              resolvedAt: now,
            },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            pendingRequestNodeIds.has(candidate.id) &&
            (candidate.runId === null || !activeRunIds.has(candidate.runId)) &&
            ["pending", "running", "waiting"].includes(candidate.status),
        )) {
          yield* emitEvent({
            type: "node.updated",
            threadId: command.threadId,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const item of pendingRequestItems) {
          if (
            (item.type !== "approval_request" && item.type !== "user_input_request") ||
            !pendingRequestIds.has(item.requestId) ||
            !["pending", "running", "waiting"].includes(item.status)
          ) {
            continue;
          }
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
          });
        }
      }
      yield* disposeAllDelegatedCompletionCohorts({
        command,
        events,
        projection: yield* getProjectionWithPendingEvents(command.threadId, events),
        now,
        cancelQueuedDelivery: false,
      });
    }
    if (command.type === "thread.archive" || command.type === "thread.settle") {
      yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
      yield* closePendingEmailRequests({ command, events, threadId: command.threadId, now });
    }

    if (liveSessions.length > 0) {
      yield* Effect.forEach(
        liveSessions,
        (session) =>
          Effect.gen(function* () {
            yield* emit(
              events,
              command,
            )({
              type: "provider-session.detached",
              threadId: command.threadId,
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              occurredAt: now,
              payload: {
                providerSessionId: session.id,
                detachedAt: now,
                reason:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : "Provider or model selection changed.",
              },
            });
            const pendingEffect = {
              id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId: session.id,
                detail:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : "Provider or model selection changed.",
                // Terminal detaches revoke MCP credentials; reattachments need other detach reasons to preserve them.
                ...(command.type === "thread.archive" ? { revokeMcpCredential: true } : {}),
              },
            } satisfies PendingOrchestrationEffectV2;
            yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
          }),
        { concurrency: 1, discard: true },
      );
    }

    if (command.type === "thread.archive") {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:terminal.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "terminal.cleanup" },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        },
      });
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-session.detach:${command.providerSessionId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-session.detach",
          providerSessionId: command.providerSessionId,
          ...(command.reason === undefined ? {} : { detail: command.reason }),
        },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    },
  );

  const dispatchThreadProjectAdoptFolder = Effect.fn(
    "orchestrationV2.dispatch.threadProjectAdoptFolder",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.project.adopt-folder" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} ${cause}`,
      });
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "runtimeRequests", "subagents"], {
        turnItemTypes: [],
        omitSettledSubagentRecords: true,
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    const movable = checkThreadMovable(projection);
    if (!movable.ok) {
      return yield* reject(
        movable.kind === "unfinished_work"
          ? "still has work in progress. Finish or stop it first."
          : movable.reason,
      );
    }
    const current = yield* projects.get(thread.projectId).pipe(mapDispatchError(command));
    const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
    if (Option.isNone(target) || target.value.deletedAt !== null) {
      return yield* reject(`cannot move to missing project ${command.projectId}.`);
    }
    // The thread always lands in the project root, so the move must not change its cwd.
    const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
    if (cwd !== target.value.workspaceRoot) {
      return yield* reject(`does not work in ${target.value.workspaceRoot}.`);
    }
    const now = yield* DateTime.now;
    const plan = yield* planThreadProjectMove({
      commandId: command.commandId,
      thread,
      targetProjectId: command.projectId,
      worktreePath: null,
      now,
      idAllocator,
    }).pipe(mapDispatchError(command));
    yield* Ref.update(events, (existing) => [...existing, ...plan.events]);
  });

  const dispatchThreadProjectMove = Effect.fn("orchestrationV2.dispatch.threadProjectMove")(
    function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.project.move" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      descendantIds: ReadonlyArray<ThreadId>,
    ) {
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const memberIds: ReadonlyArray<ThreadId> = [command.threadId, ...descendantIds];
      const currentDescendantIds = yield* ownedSameProjectDescendantIds(command.threadId);
      if (
        currentDescendantIds.length !== descendantIds.length ||
        currentDescendantIds.some((id, index) => id !== descendantIds[index])
      ) {
        return yield* reject("Thread family changed while moving. Try again.");
      }
      const projections = yield* Effect.forEach(memberIds, (memberId) =>
        projectionStore
          .getThreadRecords(
            memberId,
            ["runs", "runtimeRequests", "subagents", "providerSessions", "providerThreads"],
            { turnItemTypes: [], omitSettledSubagentRecords: true },
          )
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: memberId, cause }),
            ),
          ),
      );
      const rootProjection = projections[0]!;
      const rootThread = rootProjection.thread;
      if (!isListedThreadLineage(rootThread.lineage)) {
        return yield* reject("Only top-level threads can be moved to a project.");
      }
      if (
        command.expectedSourceProjectId !== undefined &&
        rootThread.projectId !== command.expectedSourceProjectId
      ) {
        return yield* reject("Thread moved concurrently. Try again.");
      }
      if (command.expectedMembers !== undefined) {
        const expectedById = new Map(
          command.expectedMembers.map((member) => [member.threadId, member.worktreePath]),
        );
        if (
          expectedById.size !== projections.length ||
          projections.some(
            (projection) =>
              !expectedById.has(projection.thread.id) ||
              expectedById.get(projection.thread.id) !== projection.thread.worktreePath,
          )
        ) {
          return yield* reject("Thread family changed while moving. Try again.");
        }
      }
      const current = yield* projects.get(rootThread.projectId).pipe(mapDispatchError(command));
      const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      if (Option.isNone(target) || target.value.deletedAt !== null) {
        return yield* reject(`Destination project ${command.projectId} was not found.`);
      }
      if (!command.targetIsScratch && target.value.archivedAt !== null) {
        return yield* reject("Cannot move a thread into an archived project.");
      }
      const sourceWorkspaceRoot = Option.getOrUndefined(current)?.workspaceRoot ?? null;
      const overrideByThreadId = new Map(
        (command.threadOverrides ?? []).map((entry) => [entry.threadId, entry]),
      );

      // Validate every family member before planning any events so a rejection never splits the family.
      const validatedMembers: Array<{
        readonly projection: (typeof projections)[number];
        readonly worktreePath: string | null;
        readonly worktreeRepositoryRoot: string | null | undefined;
        readonly branch: string | null | undefined;
        readonly baseBranch: string | null | undefined;
        readonly liveSessions: ReadonlyArray<OrchestrationV2ProviderSession>;
      }> = [];
      for (const projection of projections) {
        const member = projection.thread;
        const movable = checkThreadMovable(projection);
        if (!movable.ok) {
          return yield* reject(`"${member.title}" ${movable.reason}`);
        }
        const override = overrideByThreadId.get(member.id);
        const nextWorktreePath =
          override !== undefined
            ? override.worktreePath
            : command.targetIsScratch
              ? (member.worktreePath ?? sourceWorkspaceRoot)
              : null;
        const nextWorktreeRepositoryRoot =
          override !== undefined
            ? override.worktreeRepositoryRoot
            : command.targetIsScratch
              ? !command.sourceIsScratch && member.worktreePath !== null
                ? (member.worktreeRepositoryRoot ?? sourceWorkspaceRoot)
                : undefined
              : null;
        const nextBranch =
          override !== undefined
            ? override.branch
            : command.targetIsScratch
              ? undefined
              : (command.targetBranch ?? null);
        const nextBaseBranch =
          override !== undefined ? override.baseBranch : command.targetIsScratch ? undefined : null;
        const previousCwd = member.worktreePath ?? sourceWorkspaceRoot;
        const nextCwd = nextWorktreePath ?? target.value.workspaceRoot;
        const cwdChanged = previousCwd !== nextCwd;
        const liveSessions = cwdChanged
          ? projection.providerSessions.filter(
              (session) => session.status !== "stopped" && session.status !== "error",
            )
          : [];
        for (const session of liveSessions) {
          if (yield* sessionHasBackgroundWork(session, projection.providerThreads)) {
            return yield* reject(
              "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
            );
          }
        }
        validatedMembers.push({
          projection,
          worktreePath: nextWorktreePath,
          worktreeRepositoryRoot: nextWorktreeRepositoryRoot,
          branch: nextBranch,
          baseBranch: nextBaseBranch,
          liveSessions,
        });
      }

      const now = yield* DateTime.now;
      const plannedEvents: Array<OrchestrationV2DomainEvent> = [];
      const plannedEffects: Array<PendingOrchestrationEffectV2> = [];
      for (const validated of validatedMembers) {
        const member = validated.projection.thread;
        const memberCommandId =
          member.id === command.threadId
            ? command.commandId
            : CommandId.make(`${command.commandId}:member:${member.id}`);
        const plan = yield* planThreadProjectMove({
          commandId: memberCommandId,
          thread: member,
          targetProjectId: command.projectId,
          worktreePath: validated.worktreePath,
          worktreeRepositoryRoot: validated.worktreeRepositoryRoot,
          branch: validated.branch,
          baseBranch: validated.baseBranch,
          liveSessionsToDetach: validated.liveSessions,
          now,
          idAllocator,
        }).pipe(mapDispatchError(command));
        plannedEvents.push(...plan.events);
        plannedEffects.push(...plan.effects);
      }
      yield* Ref.update(events, (existing) => [...existing, ...plannedEvents]);
      if (plannedEffects.length > 0) {
        yield* Ref.update(effects, (existing) => [...existing, ...plannedEffects]);
      }
    },
  );

  const refuseAboveDispatchModeLimit = Effect.fn("orchestrationV2.dispatch.refuseAboveModeLimit")(
    function* (
      command: OrchestrationV2ServerCommand,
      threadId: ThreadId,
      modes: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) {
      const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
      const exceeded = limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
      if (limit === undefined || exceeded === undefined) return;
      const refusal = {
        threadId,
        mode: exceeded,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
      };
      if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
      return yield* new OrchestratorThreadAboveModeLimitError({
        commandId: command.commandId,
        ...refusal,
      });
    },
  );

  const refuseAboveRuntimeModeCeiling = Effect.fn(
    "orchestrationV2.dispatch.refuseAboveRuntimeModeCeiling",
  )(function* (
    command: OrchestrationV2ServerCommand,
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (runtimeModeCeiling === undefined) return;
    const runtimeModes = new Map<ThreadId, RuntimeMode>();
    for (const threadId of threadsStartingWork(events)) {
      const thread = yield* findThread(threadId);
      if (thread !== null) runtimeModes.set(threadId, thread.runtimeMode);
    }
    const refusal = runtimeModeCeilingRefusal(
      runtimeModeCeiling.maxRuntimeMode,
      events,
      runtimeModes,
    );
    if (refusal === undefined) return;
    return yield* new OrchestratorRuntimeModeAboveCeilingError({
      commandId: command.commandId,
      ...refusal,
      ...runtimeModeCeiling,
    });
  });

  const dispatchThreadFork = Effect.fn("orchestrationV2.dispatch.threadFork")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        ...(command.sourcePoint.type === "checkpoint" ? (["checkpoints"] as const) : []),
        "providerThreads",
        "providerTurns",
        "attempts",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // Read under the source's lock; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} was deleted.`,
      });
    }
    // The fork would copy no worktree path and run in the project checkout.
    if (
      command.sideChat === true &&
      orchestrationV2WorktreePending(sourceProjection.thread.worktreePath, sourceProjection.runs)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} has no worktree yet. Start the side chat once its worktree is set up.`,
      });
    }
    if ((yield* findThread(command.targetThreadId)) !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.targetThreadId,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);

    // A side chat may open during the parent's first turn; it starts from a digest instead.
    if (
      sourceRun === null &&
      !(command.sideChat === true && command.sourcePoint.type === "latest_stable")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for fork source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: forkableSourceRunStatusError(sourceRun),
      });
    }
    const sourceProviderThread =
      sourceRun === null ? undefined : providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: sourceProjection.thread.id,
        targetThreadId: command.targetThreadId,
        type: "fork",
      }),
    );
    const { targetThread, transfer } = yield* threadForkService
      .plan({
        sourceProjection,
        sourceRun,
        sourceProviderThread,
        sourceTokenUsage:
          sourceRun === null
            ? undefined
            : providerTurnForRun(sourceProjection, sourceRun)?.tokenUsage,
        canonicalSourcePoint:
          sourceRun === null
            ? { threadId: sourceProjection.thread.id }
            : contextSourcePointForRun(sourceProjection, sourceRun),
        transferId,
        targetThreadId: command.targetThreadId,
        ...(command.title === undefined ? {} : { title: command.title }),
        ...(command.sideChat ? { sideChat: true } : {}),
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));

    yield* emitEvent({
      type: "thread.created",
      threadId: command.targetThreadId,
      providerInstanceId: targetThread.providerInstanceId,
      occurredAt: now,
      payload: targetThread,
    });
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: transfer.sourceProviderInstanceId ?? targetThread.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const dispatchThreadMergeBack = Effect.fn("orchestrationV2.dispatch.threadMergeBack")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.merge_back" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        "checkpoints",
        "providerThreads",
        "providerTurns",
        "attempts",
        "contextTransfers",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // The source is unlocked; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    const targetProjection = yield* projectionStore
      .getThreadRecords(command.targetThreadId, ["runs", "contextTransfers"])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.targetThreadId,
              cause,
            }),
        ),
      );

    if (
      sourceProjection.thread.lineage.relationshipToParent !== "fork" ||
      sourceProjection.thread.lineage.parentThreadId !== command.targetThreadId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} is not a fork of ${command.targetThreadId}.`,
      });
    }
    // Queued runs cannot consume merge-back context. Refuse under the target's
    // command lock before a pending transfer can block its ordinary messages.
    if (targetProjection.runs.some((run) => isActiveRun(run) || run.status === "queued")) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Finish or stop the target thread's active work and clear its queue before merging back.",
      });
    }
    const otherPendingMergeBack = targetProjection.contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.targetThreadId === command.targetThreadId &&
        transfer.sourceThreadId !== command.sourceThreadId,
    );
    if (otherPendingMergeBack) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.targetThreadId} already has pending context from another side chat or fork. Send a message there first.`,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);
    if (sourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for merge-back source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun.status !== "completed" && sourceRun.status !== "waiting") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Merge-back source run ${sourceRun.id} is ${sourceRun.status}; only provider-finished runs are supported.`,
      });
    }

    const forkTransfer = sourceProjection.contextTransfers.findLast(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.sourceThreadId === command.targetThreadId &&
        transfer.targetThreadId === command.sourceThreadId,
    );
    if (forkTransfer === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No fork transfer exists between ${command.targetThreadId} and ${command.sourceThreadId}.`,
      });
    }

    const sourceProviderThread = providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: command.sourceThreadId,
        targetThreadId: command.targetThreadId,
        type: "merge_back",
      }),
    );
    const pendingMergeBackTransfersForPair = targetProjection.contextTransfers.filter(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.sourceThreadId === command.sourceThreadId &&
        transfer.targetThreadId === command.targetThreadId,
    );
    const transfer: OrchestrationV2ContextTransfer = {
      id: transferId,
      type: "merge_back",
      sourceThreadId: command.sourceThreadId,
      targetThreadId: command.targetThreadId,
      sourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
      basePoint: forkTransfer.sourcePoint,
      sourceProviderInstanceId: sourceRun.providerInstanceId,
      targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
      targetRunId: null,
      status: "pending",
      resolution: null,
      createdBy: command.createdBy,
      error:
        sourceProviderThread === undefined ? "Source merge-back run has no provider thread." : null,
      createdAt: now,
      updatedAt: now,
      consumedAt: null,
    };

    for (const pendingTransfer of pendingMergeBackTransfersForPair) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.targetThreadId,
        providerInstanceId: sourceRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...pendingTransfer,
          status: "superseded",
          error: `Superseded by merge-back transfer ${transferId}.`,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: sourceRun.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">,
  ) {
    if (
      expandAssistantCitationsForProvider(message.text).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
      });
    }
    if (isNativeMaintenanceCommand(message)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          message.text.trim().toLowerCase() === "/compact"
            ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
            : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    if (parseGoalCommand(message) !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
  });

  const dispatchSteerIntoRun = Effect.fn("Orchestrator.dispatchSteerIntoRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "messages"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "subagents"
      | "attempts"
      | "nodes"
      | "thread"
      | "turnItems"
    >;
    readonly modelSelection: ModelSelection;
    readonly targetRunId: OrchestrationV2Run["id"];
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
    readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
    readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
    readonly triggerEventId?: OrchestrationV2ConversationMessage["triggerEventId"];
    readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
    readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
    readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
    readonly idleCompaction?: OrchestrationV2ConversationMessage["idleCompaction"];
    readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly forceRestart: boolean;
  }) {
    const targetRun = input.projection.runs.find((candidate) => candidate.id === input.targetRunId);
    if (targetRun === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${input.targetRunId} was not found.`,
      });
    }
    yield* ensureSteeringMessage(input.command, input);
    // An explicit restart already gives up the turn, so only steering holds commands back.
    if (!input.forceRestart && isSlashCommand(input)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          "Commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    const targetMessage = input.projection.messages.find(
      (message) => message.id === targetRun.userMessageId,
    );
    if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          targetMessage.text.trim().toLowerCase() === "/compact"
            ? "Wait for context compaction to finish before steering the thread."
            : "Wait for sign-out to finish before steering the thread.",
      });
    }
    const rootNodeId = targetRun.rootNodeId;
    if (rootNodeId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} has no root node.`,
      });
    }
    if (targetRun.status !== "running") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is ${targetRun.status} and cannot be steered.`,
      });
    }
    // The run reads as running until its provider stops, but a steer accepted
    // after Stop never reaches the agent.
    if (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is stopping and cannot be steered.`,
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === targetRun.providerThreadId,
    );
    if (providerThread === undefined || providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider thread ${targetRun.providerThreadId} has no active provider session for steering.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const providerTurn = input.projection.providerTurns.find(
      (candidate) =>
        candidate.runAttemptId === targetRun.activeAttemptId && candidate.status === "running",
    );
    if (providerTurn === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `No running provider turn found for active run ${targetRun.id}.`,
      });
    }
    const sessionOption = yield* providerSessions.get(providerSessionId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: input.command.commandId,
            commandType: input.command.type,
            cause,
          }),
      ),
    );
    if (Option.isNone(sessionOption)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider session ${providerThread.providerSessionId} is not active.`,
      });
    }

    const session = sessionOption.value;
    const now = yield* DateTime.now;
    const emitEvent = emit(input.events, input.command);
    const selectionChanged = !modelSelectionsEqual(targetRun.modelSelection, input.modelSelection);
    const providerInstanceChanged =
      targetRun.providerInstanceId !== input.modelSelection.instanceId;
    const selectionTransition =
      selectionChanged && !providerInstanceChanged
        ? yield* providerAdapters.get(targetRun.providerInstanceId).pipe(
            Effect.flatMap((adapter) =>
              adapter.planSelectionTransition({
                current: targetRun.modelSelection,
                target: input.modelSelection,
                sessionCapabilities: session.providerSession.capabilities,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: input.command.commandId,
                  providerInstanceId: targetRun.providerInstanceId,
                  cause,
                }),
            ),
          )
        : null;
    if (selectionTransition?.type === "reject") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: selectionTransition.reason,
      });
    }
    const appendSteeringMessage = Effect.fn("Orchestrator.appendSteeringMessage")(
      function* (messageInput: {
        readonly runId: OrchestrationV2Run["id"];
        readonly nodeId: OrchestrationV2ExecutionNode["id"];
        readonly providerTurnId: typeof providerTurn.id | null;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly providerInstanceId: ProviderInstanceId;
        readonly modelSwitch?: OrchestrationV2ModelSwitch | undefined;
        readonly ordinal?: number;
      }) {
        const message: OrchestrationV2ConversationMessage = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: input.delegatedCompletion }),
          ...(input.notification === undefined ? {} : { notification: input.notification }),
          ...(input.triggerEventId === undefined ? {} : { triggerEventId: input.triggerEventId }),
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: input.messageId,
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          role: "user",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        };
        const turnItem: OrchestrationV2TurnItem = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.triggerEventId === undefined ? {} : { triggerEventId: input.triggerEventId }),
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: idAllocator.derive.userTurnItem({ messageId: input.messageId }),
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerThreadId: messageInput.providerThreadId,
          providerTurnId: messageInput.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: messageInput.ordinal ?? (yield* nextTurnItemOrdinal(input.projection)),
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: input.messageId,
          inputIntent:
            input.command.type === "queued-message.promote-to-steer"
              ? "promoted_queued_to_steer"
              : "steer",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          ...(messageInput.modelSwitch === undefined
            ? {}
            : { modelSwitch: messageInput.modelSwitch }),
        };
        yield* emitEvent({
          type: "message.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: message,
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: notificationTurnItem(
            turnItem,
            message,
            yield* notificationTasks(input.command.threadId, message, input.projection.subagents),
          ),
        });
      },
    );

    // A selection the provider applies on its next turn joins the running
    // turn as a steer and waits for the next turn. Restarting the turn for it
    // would end the turn's native subagents, which a steer must never do.
    const selectionMustApplyNow =
      selectionChanged &&
      (providerInstanceChanged || selectionTransition?.type !== "apply_on_next_turn");
    const attachmentsNeedRestart =
      input.attachments.length > 0 &&
      session.providerSession.capabilities.turns.activeSteeringAcceptsAttachments === false;
    const steeringPolicy = yield* mapDispatchError(input.command)(
      commandPolicy.decideSteeringExecution({
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        providerInstanceId: targetRun.providerInstanceId,
        capabilities: session.providerSession.capabilities,
        forceRestart: input.forceRestart || selectionMustApplyNow || attachmentsNeedRestart,
      }),
    );

    if (steeringPolicy === "active_steering") {
      const instanceChanged =
        input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
      // Only a user's steer carries the picker's selection; the adapter applies it to the live turn.
      const steerCarriesSelection =
        input.delegatedCompletion === undefined && input.notification === undefined;
      if (
        steerCarriesSelection &&
        (instanceChanged ||
          !modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection))
      ) {
        yield* emitEvent({
          type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...input.projection.thread,
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            updatedAt: now,
          },
        });
      }
      yield* appendSteeringMessage({
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerTurnId: providerTurn.id,
        providerThreadId: providerThread.id,
        providerInstanceId: targetRun.providerInstanceId,
      });
      yield* Ref.update(input.effects, (existing) => [
        ...existing,
        {
          id: `effect:${input.command.commandId}:provider-turn.steer:${providerTurn.id}`,
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: input.messageId,
            ...(steerCarriesSelection ? { modelSelection: input.modelSelection } : {}),
            steerFollowUpAfterRunOrdinal: Math.max(
              0,
              ...input.projection.runs.map((run) => run.ordinal),
            ),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
      return;
    }

    const currentAttempt = input.projection.attempts.find(
      (candidate) => candidate.id === targetRun.activeAttemptId,
    );
    const currentRootNode = input.projection.nodes.find((candidate) => candidate.id === rootNodeId);
    const attemptOrdinal =
      Math.max(
        0,
        ...input.projection.attempts
          .filter((candidate) => candidate.runId === targetRun.id)
          .map((candidate) => candidate.attemptOrdinal),
      ) + 1;
    const nextAttemptId = idAllocator.derive.runAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    let restartProviderThread = providerThread;
    let restartSessionTransition:
      | {
          readonly type: "replace";
          readonly replacementProviderSessionId: ProviderSessionId;
        }
      | { readonly type: "detach" }
      | null = null;
    let restartHandoff: OrchestrationV2ContextHandoff | null = null;
    let restartTransfer: OrchestrationV2ContextTransfer | null = null;
    const canResumeAcrossInstances =
      providerInstanceChanged &&
      providerThread.nativeThreadRef !== null &&
      (yield* providerSwitchService
        .plan({
          projection: {
            ...input.projection,
            thread: { ...input.projection.thread, modelSelection: targetRun.modelSelection },
          },
          targetModelSelection: input.modelSelection,
        })
        .pipe(mapDispatchError(input.command))).transition.type === "restart_and_resume";
    const requiresProviderThreadHandoff =
      (providerInstanceChanged && !canResumeAcrossInstances) ||
      selectionTransition?.type === "create_with_handoff";
    const requiresProviderSessionRestart =
      canResumeAcrossInstances || selectionTransition?.type === "restart_session";
    if (requiresProviderThreadHandoff) {
      const targetAdapter = yield* providerAdapters.get(input.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(input.command)(
        commandPolicy.ensureContextHandoff({
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          capabilities: targetCapabilities,
          strategy: "full_thread_summary",
        }),
      );
      const existingTargetProviderThread = rootProviderThreadsForProvider(
        input.projection,
        input.modelSelection.instanceId,
      ).find((candidate) => candidate.id !== providerThread.id);
      const targetProviderSessionId =
        existingTargetProviderThread?.providerSessionId ??
        (yield* mapDispatchError(input.command)(
          providerSessionIdFor({
            adapter: targetAdapter,
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
          }),
        ));
      const targetProviderThreadBase: OrchestrationV2ProviderThread =
        existingTargetProviderThread === undefined
          ? {
              id: idAllocator.derive.pendingProviderThread({
                driver: targetAdapter.driver,
                attemptId: nextAttemptId,
              }),
              driver: targetAdapter.driver,
              providerInstanceId: input.modelSelection.instanceId,
              providerSessionId: targetProviderSessionId,
              appThreadId: input.command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: targetRun.ordinal,
              lastRunOrdinal: targetRun.ordinal,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...existingTargetProviderThread,
              providerSessionId: targetProviderSessionId,
              lastRunOrdinal: targetRun.ordinal,
              updatedAt: now,
            };
      const transferId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: input.command.threadId,
          targetThreadId: input.command.threadId,
          type: "provider_handoff",
        }),
      );
      const contextBoundary = contextBoundaryOrdinal(input.projection);
      restartHandoff = yield* contextHandoffService
        .prepareProviderHandoff({
          threadId: input.command.threadId,
          targetRunId: targetRun.id,
          transferId,
          fromProviderThreadIds: [providerThread.id],
          toProviderThreadId: targetProviderThreadBase.id,
          fromProviderInstanceId: targetRun.providerInstanceId,
          toProviderInstanceId: input.modelSelection.instanceId,
          coveredRunOrdinals: { from: Math.max(1, contextBoundary), to: targetRun.ordinal },
          strategy: "full_thread_summary",
          items: yield* readHandoffItems(
            input.command.threadId,
            contextBoundary === 0
              ? undefined
              : input.projection.runs
                  .filter((run) => run.ordinal >= contextBoundary)
                  .map((run) => run.id),
          ),
          runs: input.projection.runs,
          createdAt: now,
        })
        .pipe(mapDispatchError(input.command));
      restartProviderThread = {
        ...targetProviderThreadBase,
        handoffIds: Array.from(
          new Set([...targetProviderThreadBase.handoffIds, restartHandoff.id]),
        ),
      };
      restartTransfer = {
        id: transferId,
        type: "provider_handoff",
        sourceThreadId: input.command.threadId,
        targetThreadId: input.command.threadId,
        sourcePoint: contextSourcePointForRun(input.projection, targetRun),
        basePoint: null,
        sourceProviderInstanceId: targetRun.providerInstanceId,
        targetProviderInstanceId: input.modelSelection.instanceId,
        targetRunId: targetRun.id,
        status: "consumed",
        resolution: {
          strategy: "portable_context",
          contextHandoffId: restartHandoff.id,
        },
        createdBy: input.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      restartSessionTransition = { type: "detach" };
    } else if (requiresProviderSessionRestart) {
      const nextProviderSessionId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.providerSession({
          providerInstanceId: input.modelSelection.instanceId,
          threadId: input.command.threadId,
        }),
      );
      restartProviderThread = {
        ...providerThread,
        providerInstanceId: input.modelSelection.instanceId,
        providerSessionId: nextProviderSessionId,
        status: "not_loaded",
        updatedAt: now,
      };
      restartSessionTransition = {
        type: "replace",
        replacementProviderSessionId: nextProviderSessionId,
      };
    }
    const resolvedRuntimePolicy = yield* runtimePolicy
      .resolve({ thread: input.projection.thread, modelSelection: input.modelSelection })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: input.command.threadId,
        runId: targetRun.id,
        rootNodeId: nextRootNodeId,
        providerThreadId: restartProviderThread.id,
        cwd:
          resolvedRuntimePolicy.cwd ??
          input.projection.thread.worktreePath ??
          session.providerSession.cwd,
        createdAt: now,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
    const restartedRun: OrchestrationV2Run = {
      ...targetRun,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      providerThreadId: restartProviderThread.id,
      rootNodeId: nextRootNodeId,
      activeAttemptId: nextAttemptId,
      userMessageId: input.messageId,
      status: "starting",
      contextHandoffId: restartHandoff?.id ?? targetRun.contextHandoffId,
    };
    const nextAttempt: OrchestrationV2RunAttempt = {
      id: nextAttemptId,
      runId: targetRun.id,
      attemptOrdinal,
      rootNodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      reason: "steering_restart",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const nextRootNode: OrchestrationV2ExecutionNode = {
      id: nextRootNodeId,
      threadId: input.command.threadId,
      runId: targetRun.id,
      parentNodeId: null,
      rootNodeId: nextRootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope.id,
      startedAt: null,
      completedAt: null,
    };
    if (currentAttempt !== undefined) {
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...currentAttempt, status: "superseded", completedAt: now },
      });
    }
    if (currentRootNode !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...currentRootNode, status: "interrupted", completedAt: now },
      });
    }
    if (selectionChanged) {
      yield* emitEvent({
        type: providerInstanceChanged
          ? "thread.provider-switched"
          : "thread.model-selection-updated",
        threadId: input.command.threadId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...input.projection.thread,
          providerInstanceId: input.modelSelection.instanceId,
          modelSelection: input.modelSelection,
          updatedAt: now,
        },
      });
    }
    if (requiresProviderThreadHandoff || requiresProviderSessionRestart) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: restartProviderThread.driver,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartProviderThread,
      });
    }
    if (restartHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartHandoff,
      });
    }
    if (restartTransfer !== null) {
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartTransfer,
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: restartedRun,
    });
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextAttempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextRootNode,
    });
    yield* emitEvent({
      type: "checkpoint-scope.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: checkpointScope,
    });
    // The restart replaces the run's input, so the wake it was running can no longer be
    // settled at its terminal. Its provider turn was running, so the wake already landed.
    yield* acceptDelegatedCompletionDelivery({
      command: input.command,
      events: input.events,
      projection: input.projection,
      messageId: targetRun.userMessageId,
      now,
    });
    const steeringOrdinal = yield* nextTurnItemOrdinal(input.projection);
    if (restartHandoff !== null) {
      const covered = restartHandoff.coveredRunOrdinals;
      const coveredRuns = input.projection.runs.filter(
        (run) => run.ordinal >= covered.from && run.ordinal <= covered.to,
      );
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.runSignalTurnItem({
            runId: targetRun.id,
            signal: `context-handoff:${restartHandoff.id}`,
          }),
          threadId: input.command.threadId,
          runId: targetRun.id,
          nodeId: nextRootNodeId,
          providerThreadId: restartProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: steeringOrdinal,
          status: "completed",
          title: "Provider handoff",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "handoff",
          contextHandoffId: restartHandoff.id,
          fromProviderThreadIds: restartHandoff.fromProviderThreadIds,
          toProviderThreadId: restartHandoff.toProviderThreadId,
          fromProviderInstanceIds: Array.from(
            new Set(coveredRuns.map((run) => run.providerInstanceId)),
          ),
          toProviderInstanceId: input.modelSelection.instanceId,
          fromModelSelections: Array.from(
            new Map(
              coveredRuns.map((run) => [
                `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
                run.modelSelection,
              ]),
            ).values(),
          ),
          toModel: input.modelSelection.model,
          strategy: restartHandoff.strategy,
          summary: restartHandoff.summaryText,
        },
      });
    }
    yield* appendSteeringMessage({
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerTurnId: null,
      providerThreadId: restartProviderThread.id,
      providerInstanceId: input.modelSelection.instanceId,
      // Measured on the pre-restart projection, so the rewritten run is not its own baseline.
      ...(restartHandoff === null ? modelSwitchSince(input.projection, input.modelSelection) : {}),
      ordinal: restartHandoff === null ? steeringOrdinal : steeringOrdinal + 1,
    });
    const interruptedAttemptId = targetRun.activeAttemptId;
    if (interruptedAttemptId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Active run ${targetRun.id} has no attempt to interrupt.`,
      });
    }
    yield* Ref.update(input.effects, (existing) => [
      ...existing,
      {
        id: `effect:${input.command.commandId}:provider-turn.restart:${providerTurn.id}`,
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        request: {
          type: "provider-turn.restart",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          interruptedAttemptId,
          runId: targetRun.id,
          ...(restartSessionTransition === null
            ? {}
            : { sessionTransition: restartSessionTransition }),
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & { readonly threadId: ThreadId },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    // A compacted thread reads every run, but attempts, nodes, messages, provider turns and prompts
    // only for its recent runs and the runs this command names. An idle compaction reads in full:
    // its busy check below looks for a delegated result's message under any old run.
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      command.idleCompaction === undefined
        ? {
            keepRunIds: [
              command.manualContinuationOfRunId,
              command.restartContinuationOfRunId,
              command.usageLimitContinuationOfRunId,
              command.stallContinuationOfRunId,
              command.steerFollowUpOfRunId,
              ...(command.dispatchMode.type === "steer_active" ||
              command.dispatchMode.type === "restart_active"
                ? [command.dispatchMode.targetRunId]
                : []),
            ].flatMap((runId) => (runId === undefined ? [] : [runId])),
            keepMessageId: command.messageId,
          }
        : undefined,
    );
    if (command.steerFollowUpOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
      if (
        source === undefined ||
        command.dispatchMode.type !== "queue_after_active" ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }
    if (yield* isStaleQuestionWake(projection, command.messageId, command.notification)) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }
    const activeProviderInstanceId = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    )?.providerInstanceId;
    // Another provider is handed what ran since it last saw the thread, which can be older than
    // the compaction, so a provider switch reads the whole history.
    if (
      activeProviderInstanceId !== undefined &&
      activeProviderInstanceId !==
        (command.modelSelection ?? projection.thread.modelSelection).instanceId
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      if (
        command.dispatchMode.type !== "start_immediately" ||
        source === undefined ||
        (source.status !== "interrupted" && source.status !== "failed") ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This thread can no longer be resumed from that run.",
        });
      }
    }
    if (command.stallContinuationOfRunId !== undefined) {
      const run = overloadedRun(projection.runs, projection.turnItems);
      const recovery = projection.thread.stallRecovery;
      const now = yield* DateTime.now;
      // A Stop mark on the run stops its retries for good; this read is scoped to that run.
      const stopped =
        run !== null &&
        (yield* stopReachedRun(command, command.threadId, command.stallContinuationOfRunId));
      const stalled = failedRunIsStalled(
        latestRootProviderFailure(run, projection.turnItems),
        stopped,
      );
      if (
        run?.id !== command.stallContinuationOfRunId ||
        !stalled ||
        recovery?.runId !== run.id ||
        projection.thread.deletedAt !== null ||
        projection.thread.providerInstanceId !== run.providerInstanceId
      ) {
        // A stale retry still gets its accepted receipt, and the schedule it cannot use stays.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: projection.thread,
        });
        return;
      }
      // These can all be undone: a question answered, a thread or its parent unarchived or
      // unsettled. A rejected command is receipted, so its id could never go out again; moving
      // the armed time makes the sweep name the same attempt's retry anew once the block lifts.
      if (
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        projection.thread.archivedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        (yield* delegatedParentAbandoned(command, projection.thread))
      ) {
        const armedMs = Date.parse(recovery.nextAttemptAt);
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            stallRecovery: {
              runId: run.id,
              attempt: recovery.attempt,
              nextAttemptAt: DateTime.formatIso(
                DateTime.makeUnsafe(Math.max(DateTime.toEpochMillis(now), armedMs + 1)),
              ),
            },
          },
        });
        return;
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
      if (
        !source ||
        !(
          isRestartContinuationSource(source, projection.providerTurns) ||
          continuationFailedBeforePrompt(source, projection.providerTurns)
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        projection.runs.some(
          (run) =>
            run.id !== source.id &&
            run.status !== "queued" &&
            !cancelledBeforeStart(run) &&
            runRanAfter(run, source),
        ) ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        // Preserve the current row so stale automatic deliveries receive an
        // accepted receipt without changing work or repeatedly retrying.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }

    // The service checked idleness before this command; a run or a delegated result that landed
    // since makes the thread busy, and that turn refreshes the cache anyway.
    if (
      command.idleCompaction === "beforeCacheExpires" &&
      (projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runs.some(
          (run) =>
            run.status === "queued" ||
            isActiveRun(run) ||
            (run.delegatedCompletion?.disposition === "open" &&
              (run.delegatedCompletion.cohortPending === true ||
                (run.delegatedCompletion.delivery !== null &&
                  !projection.messages.some(
                    (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
                  )))),
        ))
    ) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }

    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }

    if (projection.thread.lastVisitedAt === null && !isNativeMaintenanceCommand(command)) {
      const now = yield* DateTime.now;
      // Null keeps imported history read. The first fresh dispatch establishes
      // a read watermark so its completion can be unread on every client.
      // Offset it so a completion in the same millisecond is still unread.
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          lastVisitedAt: DateTime.subtract(now, { milliseconds: 1 }),
        },
      });
      projection = applyToProjection(projection, event);
    }

    // Ordinary steers follow their target. A delegated wake belongs to the task that
    // spawned the work, which delegatedTaskRuns traces through its delivery message.
    const taskSourceRunId =
      command.restartContinuationOfRunId ??
      command.stallContinuationOfRunId ??
      (command.delegatedCompletion === undefined ? command.steerFollowUpOfRunId : undefined);
    const continuedTaskId = projection.runs.find((run) =>
      taskSourceRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === taskSourceRunId,
    )?.delegatedTaskId;

    if (projection.thread.settledOverride !== null) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        settledOverride: null,
        settledAt: null,
        unsettledAt:
          projection.thread.settledOverride === "active"
            ? (projection.thread.unsettledAt ?? null)
            : now,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsettled",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    // Background wakes and delegated completions continue work the user already snoozed, so
    // only a message someone actually sent ends the snooze. A stall retry carries no
    // notification of its own; the system one is synthesized later.
    const automaticWake =
      command.notification !== undefined ||
      command.delegatedCompletion !== undefined ||
      command.stallContinuationOfRunId !== undefined ||
      command.creationSource === "server" ||
      command.triggerEventId !== undefined;
    if ((projection.thread.snoozedEventListeners?.length ?? 0) > 0 && !automaticWake) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        snoozedAt: null,
        snoozedEventListeners: [],
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsnoozed",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:thread.snooze.cancel`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "thread.snooze.cancel" as const,
            reason: "manual_message" as const,
          },
        },
      ]);
    }
    const userMessages = projection.messages.filter((message) => message.role === "user");
    // The recent runs of a compacted thread can hold only a `/compact` while an older prompt
    // exists, so when every loaded prompt is one, every user message is checked.
    const onlyMaintenanceHistory = [
      ...userMessages,
      ...projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item] : [])),
    ].every(isNativeMaintenanceCommand)
      ? projectionStore
          .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
          .pipe(
            // A thread this command creates has no stored messages yet.
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
            }),
            Effect.map(({ messages }) => [...messages, ...userMessages]),
            Effect.map((all) => all.length > 0 && all.every(isNativeMaintenanceCommand)),
            mapDispatchError(command),
          )
      : Effect.succeed(false);
    // A thread named before its first message (for example by an MCP launch that tracks an issue)
    // keeps that name instead of a title generated from a terse prompt such as "work on this".
    const seedsUntitledThread =
      command.titleSeed !== undefined &&
      (yield* projectionStore.getMessageCount(command.threadId).pipe(mapDispatchError(command))) ===
        0 &&
      !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed);
    if (
      !isNativeMaintenanceCommand(command) &&
      (seedsUntitledThread ||
        (command.createdBy === "user" &&
          // A draft opened by `/compact` is titled after it, so only a chosen title stays here.
          projection.thread.titleRenamed !== true &&
          (yield* onlyMaintenanceHistory)))
    ) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        title: command.titleSeed ?? projection.thread.title,
        titleRegeneration: { requestId: command.commandId, startedAt: now },
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "initial",
          messageId: command.messageId,
        }),
      ]);
      projection = applyToProjection(projection, event);
    }
    let modelSelection = command.modelSelection ?? projection.thread.modelSelection;
    // Native goal commands must not steer an existing turn.
    const parsedGoalCommand = parseGoalCommand(command);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    // A goal command keeps the run it was sent at; the goal handling below queues it.
    let dispatchMode =
      goalCommand === null
        ? resolveMessageDispatch(projection, command)
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const turn = latestProviderTurnForAttempt(
        projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
        target?.activeAttemptId,
      );
      // The client may still show a running turn while its completion is being
      // projected. Preserve the submission as a new turn when steering is too late.
      if (
        target !== undefined &&
        (target.status === "completed" ||
          (dispatchMode.type === "restart_active" && !isActiveRun(target)) ||
          ((target.status === "running" || target.status === "waiting") &&
            turn !== undefined &&
            (turn.status === "completed" ||
              (dispatchMode.type === "restart_active" &&
                turn.status !== "pending" &&
                turn.status !== "running"))))
      ) {
        dispatchMode = { type: "start_immediately" };
      }
    }
    // Stop leaves the run reading as running until its provider stops. A plain
    // send in that window queues behind the stopped queue instead of steering
    // text the agent never receives, and like any user send it releases the
    // hold; an explicit steer still fails below.
    if (
      command.deliveryIntent === "auto" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier until it has waited too long:
    // then no agent's auto send steers, so steady steers cannot keep the active run alive.
    if (
      command.deliveryIntent === "auto" &&
      command.createdBy === "agent" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      const pendingRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true,
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const queuedRuns = pendingRuns.filter((run) => run.explicitQueue !== true);
      if (
        pendingRuns.some(
          (run) =>
            run.steerWhenReadyRunId === undefined &&
            now - DateTime.toEpochMillis(run.requestedAt) >= QUEUED_TURN_STEER_WINDOW_MS,
        )
      ) {
        dispatchMode = { type: "queue_after_active" };
      } else if (queuedRuns.length > 0) {
        const queuedMessages = yield* projectionStore
          .getMessagesById(
            command.threadId,
            queuedRuns.map((run) => run.userMessageId),
          )
          .pipe(mapDispatchError(command));
        if (
          [...queuedMessages.values()].some((message) => {
            if (message.createdBy !== "agent") return false;
            if (command.linkedSender !== undefined) {
              return (
                message.linkedSender?.environmentId === command.linkedSender.environmentId &&
                message.linkedSender.threadId === command.linkedSender.threadId
              );
            }
            return (
              message.linkedSender === undefined &&
              message.senderThreadId === command.senderThreadId
            );
          })
        ) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // An explicit restart that Stop reached has only its start left, so it
    // queues behind the stopping run like any other start.
    if (
      dispatchMode.type === "restart_active" &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "start_immediately" };
    }
    const freshContext = command.freshContext === true;
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const continuationSourceRunId = (
      source: Pick<
        typeof command,
        | "restartContinuationOfRunId"
        | "usageLimitContinuationOfRunId"
        | "manualContinuationOfRunId"
        | "stallContinuationOfRunId"
      >,
    ): RunId | undefined =>
      source.restartContinuationOfRunId ??
      source.usageLimitContinuationOfRunId ??
      source.manualContinuationOfRunId ??
      source.stallContinuationOfRunId;
    const continuedRunId = continuationSourceRunId(command);
    const outputSchema =
      command.outputSchema ??
      (continuedRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === continuedRunId)?.outputSchema);
    const schemaProblem =
      command.outputSchema === undefined
        ? null
        : outputRequestProblem(command.outputSchema, command);
    if (schemaProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: schemaProblem,
      });
    }
    const output = outputSchema === undefined ? {} : { outputSchema };
    if (
      (freshContext || command.outputSchema !== undefined) &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    let queuedRunStop:
      | { readonly runId: RunId; readonly reason: string; readonly skipsHeldQueue?: true }
      | undefined;
    if (goalCommand !== null) {
      // A goal command never joins a running turn. One that starts or ends goal
      // work stops the run and goes first in the queue; the rest wait. A send
      // that asked to be queued (no delivery intent) only queues, and a run
      // that is only finishing or running background work is never stopped.
      const resolvedMode = dispatchMode;
      const target =
        resolvedMode.type === "steer_active" || resolvedMode.type === "restart_active"
          ? projection.runs.find((run) => run.id === resolvedMode.targetRunId)
          : resolvedMode.type === "queue_after_active" && command.deliveryIntent !== undefined
            ? projection.runs.findLast(isLiveRun)
            : undefined;
      if (target !== undefined) {
        const goal = projection.providerThreads.find(
          (candidate) => candidate.id === target.providerThreadId,
        )?.goal;
        const targetMessage = projection.messages.find(
          (message) => message.id === target.userMessageId,
        );
        if (
          isLiveRun(target) &&
          goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, target.id))
        ) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
    }
    if (
      command.notification !== undefined &&
      (command.createdBy !== "agent" ||
        (command.creationSource !== "server" && command.creationSource !== "provider") ||
        (dispatchMode.type !== "queue_after_active" &&
          !(
            command.restartContinuationOfRunId !== undefined &&
            dispatchMode.type === "start_immediately"
          )))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Notifications must be server- or provider-created queued messages.",
      });
    }
    let delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"] | undefined;
    if (command.delegatedCompletion !== undefined) {
      const requestedCompletion = command.delegatedCompletion;
      if (
        command.createdBy !== "agent" ||
        command.creationSource !== "server" ||
        dispatchMode.type !== "queue_after_active"
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery must be a server-created queued message.",
        });
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === requestedCompletion.parentRunId,
      );
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (
        parentRun?.delegatedCompletion?.disposition !== "open" ||
        delivery === null ||
        delivery === undefined ||
        delivery.generation !== requestedCompletion.generation ||
        delivery.messageId !== command.messageId ||
        (projection.messages.some((candidate) => candidate.id === command.messageId) &&
          command.steerFollowUpOfRunId === undefined &&
          !isUndeliveredMailboxSteer(projection, command.messageId))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery is no longer dispatchable.",
        });
      }
      delegatedCompletion = {
        parentRunId: requestedCompletion.parentRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      };
    }
    // A steer that switches provider needs a new turn. A provider that cannot restart its
    // turn for new input takes it after the turn, like a provider that cannot steer at all.
    // An explicit steer that Stop reached still fails below.
    if (dispatchMode.type === "steer_active" && command.modelSelection !== undefined) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        target !== undefined &&
        isActiveRun(target) &&
        target.providerInstanceId !== command.modelSelection.instanceId &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Before the provider session starts, the adapter's capabilities stand in for its own.
        const turns =
          providerTurnCapabilities(projection, target) ??
          (yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap((adapter) => adapter.getCapabilities()),
            mapDispatchError(command),
          )).turns;
        if (providerSwitchWaitsForTurn(turns)) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // A provider that can stop a turn but not restart it with new input runs a
    // restart as the next turn: first in the queue, with the running turn stopped.
    if (dispatchMode.type === "restart_active" && !isNativeMaintenanceCommand(command)) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.providerSessionId;
      const turns = projection.providerSessions.find((session) => session.id === providerSessionId)
        ?.capabilities.turns;
      const targetMessage = projection.messages.find(
        (message) => message.id === target?.userMessageId,
      );
      if (
        target?.status === "running" &&
        turns !== undefined &&
        turns.supportsInterrupt &&
        turns.supportsQueuedMessages &&
        !turns.supportsSteeringByInterruptRestart &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // The restart replaces the stopped turn, so an older held queue does not hold it.
        queuedRunStop = {
          runId: target.id,
          reason: "Stopped to send a new message",
          skipsHeldQueue: true,
        };
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // Steer mailbox deliveries, delegated task questions, and command notices
    // into an active goal under the thread lock: queued behind a long turn or a
    // goal run, they are never seen. Never interrupt/restart a turn for one.
    const noticeKind = command.notification?.source.kind;
    const commandNotice = noticeKind === "command" && command.creationSource === "server";
    if (
      !freshContext &&
      // A steer follow-up was declined by the active turn; steering it again loses it.
      command.steerFollowUpOfRunId === undefined &&
      // Steering refuses a command, so a notice that reads like one stays queued.
      !isSlashCommand(command) &&
      (delegatedCompletion !== undefined
        ? delegatedCompletion.taskIds.every(
            (id) =>
              projection.subagents.find((task) => task.id === id)?.completionWake === "always",
          )
        : noticeKind === "delegated_task" || commandNotice)
    ) {
      const active = projection.runs.find((run) => run.status === "running");
      const providerThread = projection.providerThreads.find(
        (row) => row.id === active?.providerThreadId,
      );
      const activeTurn = projection.providerTurns.find(
        (turn) => turn.runAttemptId === active?.activeAttemptId && turn.status === "running",
      );
      const activeMessage = projection.messages.find(
        (message) => message.id === active?.userMessageId,
      );
      if (
        active !== undefined &&
        activeTurn !== undefined &&
        providerThread?.providerSessionId != null &&
        (!commandNotice || providerThread.goal?.status === "active") &&
        (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage))
      ) {
        const session = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(session) &&
          session.value.providerSession.capabilities.turns.supportsActiveSteering &&
          session.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !== true &&
          !(yield* stopReachedRun(command, command.threadId, active.id))
        ) {
          dispatchMode = { type: "steer_active", targetRunId: active.id };
        }
      }
    }
    // Continuation prompts are provider input, not messages authored by the user.
    const notification: OrchestrationV2Notification | undefined =
      command.notification ??
      (command.manualContinuationOfRunId !== undefined
        ? {
            source: { kind: "system" },
            outcome: "updated",
            summary: "Resumed thread",
          }
        : command.usageLimitContinuationOfRunId !== undefined ||
            command.stallContinuationOfRunId !== undefined ||
            command.restartContinuationOfRunId !== undefined
          ? {
              source: { kind: "system" },
              outcome: "updated",
              summary: "T3 Code resumed",
              detail: command.text,
            }
          : undefined);
    const dispatchText =
      command.manualContinuationOfRunId !== undefined
        ? ""
        : delegatedCompletion === undefined
          ? command.text
          : delegatedCompletionWakeDetail(delegatedCompletion.taskIds, projection.subagents);
    const sourcePlanProjection =
      command.sourcePlanRef === undefined
        ? null
        : yield* getProjectionWithPendingEvents(command.sourcePlanRef.threadId, events);
    const sourcePlanArtifact =
      command.sourcePlanRef === undefined
        ? undefined
        : yield* projectionStore
            .getPlan(command.sourcePlanRef.threadId, command.sourcePlanRef.planId)
            .pipe(mapDispatchError(command));
    const sourcePlan = sourcePlanArtifact?.kind === "proposed_plan" ? sourcePlanArtifact : null;
    if (command.sourcePlanRef !== undefined && sourcePlan === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef.planId} does not exist on thread ${command.sourcePlanRef.threadId}.`,
      });
    }
    if (
      sourcePlanProjection !== null &&
      sourcePlanProjection.thread.projectId !== projection.thread.projectId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef?.planId} belongs to a different project.`,
      });
    }
    if (sourcePlan !== null && sourcePlan.status !== "active") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${sourcePlan.id} is not active.`,
      });
    }
    const completeSourcePlan = (occurredAt: DateTime.Utc) =>
      sourcePlan === null
        ? Effect.void
        : emit(
            events,
            command,
          )({
            type: "plan.updated",
            threadId: sourcePlan.threadId,
            ...(sourcePlan.runId === null ? {} : { runId: sourcePlan.runId }),
            nodeId: sourcePlan.nodeId,
            occurredAt,
            payload: { ...sourcePlan, status: "completed" },
          });

    let steerWhenReadyRunId: RunId | undefined;
    if (dispatchMode.type === "steer_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        (target?.status === "preparing" ||
          target?.status === "starting" ||
          (target?.status === "running" &&
            !projection.providerTurns.some(
              (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
            ))) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        const adapter = yield* providerAdapters
          .get(target.providerInstanceId)
          .pipe(mapDispatchError(command));
        const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
        yield* commandPolicy
          .decideSteeringExecution({
            commandId: command.commandId,
            threadId: command.threadId,
            providerInstanceId: target.providerInstanceId,
            capabilities,
          })
          .pipe(mapDispatchError(command));
        yield* ensureSteeringMessage(command, command);
        steerWhenReadyRunId = target.id;
        dispatchMode = { type: "queue_after_active" };
      }
    }
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection:
          delegatedCompletion === undefined && notification === undefined
            ? modelSelection
            : (projection.runs.find((run) => run.id === dispatchMode.targetRunId)?.modelSelection ??
              modelSelection),
        delegatedCompletion,
        ...(notification === undefined ? {} : { notification }),
        targetRunId: dispatchMode.targetRunId,
        messageId: command.messageId,
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        forceRestart: dispatchMode.type === "restart_active",
      });
      return;
    }

    const activeProviderThread = dispatchProviderThread(
      projection,
      { ...command, delegatedCompletion },
      freshContext,
    );
    const activeRun = projection.runs.find(isActiveRun);
    // Messages after failed or stopped worktree setup must wait for a worktree,
    // rather than start in the project checkout.
    const latestRun = latestExecutedRun(projection.runs);
    const worktreeMissingRun =
      activeRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
      latestRun.startedAt === null &&
      latestRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
        ? latestRun
        : undefined;
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const queueBehindRun = activeRun ?? worktreeMissingRun ?? steerFollowUpSource;
    const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
    const startsOrQueuesRun =
      dispatchMode.type === "defer_start" ||
      dispatchMode.type === "start_immediately" ||
      dispatchMode.type === "queue_after_active";
    const shouldQueue = queueBehindRun !== undefined && startsOrQueuesRun;
    // An explicit pick queued ahead reaches the thread only when its run starts. A goal or
    // restart command that stops the active run goes first, so nothing queued applies before it.
    // Buffered provider wakes drain output their own provider already produced.
    const incomingMessage = { ...command, delegatedCompletion };
    // A message that names no model runs on the thread's pick when it starts, not a copy from now.
    const followsThreadSelection =
      command.modelSelection === undefined &&
      (isAutomatedMessage(command) ||
        (shouldQueue &&
          !followsCurrentConversation(incomingMessage) &&
          !isBufferedProviderNotification(incomingMessage)));
    if (
      shouldQueue &&
      // A steer whose run ended keeps the thread's selection, as it did before it queued.
      queueBehindRun !== steerFollowUpSource &&
      steerWhenReadyRunId === undefined &&
      command.modelSelection === undefined &&
      queuedRunStop === undefined &&
      !followsCurrentConversation(incomingMessage) &&
      !isBufferedProviderNotification(incomingMessage)
    ) {
      const tail = queueTailModelSelection(projection);
      // A queued run can name an instance removed from settings since; it fails when it starts.
      modelSelection = (yield* providerAdapters.list()).includes(tail.instanceId)
        ? tail
        : projection.thread.modelSelection;
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    // Client messages resume held queues; server continuations and scheduled tasks do not.
    // Provider failure or usage limits re-hold the queue.
    const worktreeSetupUnresolved = worktreeSetupPending(projection);
    const sentByUserFromClient =
      command.steerFollowUpOfRunId === undefined &&
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      !isAutomatedMessage(command);
    const heldRunsToRelease =
      sentByUserFromClient && startsOrQueuesRun && !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    const releasedAt = yield* DateTime.now;
    for (const held of heldRunsToRelease) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: held.id,
        providerInstanceId: held.providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...held, queueHeld: false },
      });
    }
    if (shouldQueue) {
      if (pendingMergeBackTransfers.length > 0) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a pending merge-back transfer; queued merge-back consumption is not implemented yet.`,
        });
      }
      const queueProviderThread =
        activeProviderThread ??
        projection.providerThreads.find(
          (candidate) => candidate.id === queueBehindRun.providerThreadId,
        );
      if (queueProviderThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Active run ${queueBehindRun.id} has no provider thread for queued dispatch.`,
        });
      }
      const now = yield* DateTime.now;
      const ordinal = nextRunOrdinal(projection);
      const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
      const targetProviderThread = freshContext
        ? undefined
        : modelSelection.instanceId === queueProviderThread.providerInstanceId
          ? queueProviderThread
          : rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0];
      const queuedAdapter = yield* providerAdapters
        .get(modelSelection.instanceId)
        .pipe(mapDispatchError(command));
      const selectedProviderSession =
        targetProviderThread?.providerSessionId === null ||
        targetProviderThread?.providerSessionId === undefined
          ? undefined
          : projection.providerSessions.find(
              (candidate) => candidate.id === targetProviderThread.providerSessionId,
            );
      const queuedCapabilities =
        selectedProviderSession?.capabilities ??
        (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
      yield* mapDispatchError(command)(
        commandPolicy.ensureQueuedMessages({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities: queuedCapabilities,
        }),
      );
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        // Queue delivery can re-derive this reservation after an upgrade or downgrade.
        id: idAllocator.derive.providerThread({
          driver: queuedAdapter.driver,
          nativeThreadId: `pending:${runId}`,
        }),
        driver: queuedAdapter.driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: command.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const checkpointScope =
        queueBehindRun.status === "preparing" || worktreeMissingRun !== undefined
          ? null
          : yield* runtimePolicy.resolve({ thread: projection.thread, modelSelection }).pipe(
              Effect.flatMap((resolvedRuntimePolicy) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId: queuedProviderThread.id,
                  cwd:
                    resolvedRuntimePolicy.cwd ??
                    selectedProviderSession?.cwd ??
                    projection.thread.worktreePath ??
                    process.cwd(),
                  createdAt: now,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      const queueIsHeld = projection.runs.some(
        (candidate) => candidate.status === "queued" && candidate.queueHeld === true,
      );
      // Buffered wakes need a T3 run for output the CLI already started producing.
      // Stop still holds wakes that arrive before the active run settles.
      const wakeSkipsHold =
        !worktreeSetupUnresolved &&
        activeRun !== undefined &&
        queueIsHeld &&
        command.createdBy === "agent" &&
        command.creationSource === "provider" &&
        !(yield* stopReachedRun(command, command.threadId, activeRun.id));
      let steerFollowUpQueuePosition: number | undefined;
      if (command.steerFollowUpAfterRunOrdinal !== undefined) {
        const afterRunOrdinal = command.steerFollowUpAfterRunOrdinal;
        const steerOrdinal =
          projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === command.messageId,
          )?.ordinal ?? -1;
        // Earlier declined steers have newer runs but retain their original turn-item ordinals.
        const earlierSteerMessageIds = new Set(
          projection.turnItems.flatMap((item) =>
            item.type === "user_message" && item.ordinal < steerOrdinal ? [item.messageId] : [],
          ),
        );
        steerFollowUpQueuePosition =
          Math.max(
            0,
            ...projection.runs
              .filter(
                (candidate) =>
                  candidate.status === "queued" &&
                  (candidate.ordinal <= afterRunOrdinal ||
                    earlierSteerMessageIds.has(candidate.userMessageId)),
              )
              .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
          ) + 1;
      }
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: queuedProviderThread.id,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
        // A restart cancels its run; nobody knows whether the provider read the steer, so a person decides.
        ...(worktreeMissingRun !== undefined ||
        steerFollowUpSource?.status === "cancelled" ||
        (heldRunsToRelease.length === 0 &&
          queueIsHeld &&
          !wakeSkipsHold &&
          queuedRunStop?.skipsHeldQueue !== true)
          ? { queueHeld: true }
          : {}),
        queuePosition:
          queuedRunStop !== undefined
            ? 1
            : (steerFollowUpQueuePosition ??
              Math.max(
                0,
                ...projection.runs
                  .filter((candidate) => candidate.status === "queued")
                  .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
              ) + 1),
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(command.stallContinuationOfRunId === undefined
          ? {}
          : { stallContinuationOfRunId: command.stallContinuationOfRunId }),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const emitEvent = emit(events, command);
      if (targetProviderThread === undefined) {
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: queuedProviderThread,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      if (steerFollowUpQueuePosition !== undefined) {
        for (const queued of projection.runs) {
          if (
            queued.status !== "queued" ||
            (queued.queuePosition ?? queued.ordinal) < steerFollowUpQueuePosition
          )
            continue;
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: queued.id,
            providerInstanceId: queued.providerInstanceId,
            occurredAt: now,
            payload: {
              ...queued,
              ...(heldRunsToRelease.includes(queued) ? { queueHeld: false } : {}),
              queuePosition: (queued.queuePosition ?? queued.ordinal) + 1,
            },
          });
        }
      }
      yield* completeSourcePlan(now);
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      const existingItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === command.messageId,
      );
      if (existingItem?.type === "user_message") {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...existingItem,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      if (queuedRunStop !== undefined) {
        return yield* stopRunForQueuedCommand({
          command,
          events,
          effects,
          projection: yield* getProjectionWithPendingEvents(command.threadId, events),
          queuedRunId: runId,
          targetRunId: queuedRunStop.runId,
          reason: queuedRunStop.reason,
          now,
        });
      }
      return;
    }
    // An automated fresh run is a side conversation, so it must not drop the fork's context.
    const supersedesForkTransfer = freshContext && !isAutomatedMessage(command);
    const pendingForkTransfer = supersedesForkTransfer
      ? undefined
      : pendingForkTransferForThread(projection);
    const pendingMergeBackSourceThreadIds = new Set(
      pendingMergeBackTransfers.map((transfer) => transfer.sourceThreadId),
    );
    if (pendingMergeBackSourceThreadIds.size > 1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has pending merge-back transfers from multiple forks.`,
      });
    }
    const pendingMergeBackTransfer = latestContextTransfer(pendingMergeBackTransfers);
    const supersededMergeBackTransfers = pendingMergeBackTransfers.filter(
      (transfer) => transfer.id !== pendingMergeBackTransfer?.id,
    );
    const now = yield* DateTime.now;
    if (
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
      projection.thread.providerInstanceId !== modelSelection.instanceId
    ) {
      yield* emit(
        events,
        command,
      )({
        type:
          projection.thread.providerInstanceId === modelSelection.instanceId
            ? "thread.model-selection-updated"
            : "thread.provider-switched",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          updatedAt: now,
        },
      });
    }
    if (
      freshContext &&
      (pendingForkTransfer !== undefined || pendingMergeBackTransfer !== undefined)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          pendingMergeBackTransfer !== undefined
            ? "Send a message without /clear to apply the merged context first."
            : "A fresh session can't start while a fork or merge is still being applied.",
      });
    }
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
    const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
    const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
    const legacyImportItems =
      (projection.thread.historyOrigin === "v1_import" ||
        projection.thread.historyOrigin === "machine_handoff") &&
      contextBoundary === 0
        ? yield* readHandoffItems(command.threadId, [null])
        : [];
    const isProviderSwitch =
      activeProviderThread !== undefined &&
      activeProviderThread.providerInstanceId !== modelSelection.instanceId;
    // Account overlays share native history. Selection commands may already
    // have updated the app thread, so classify against the native thread's owner.
    const providerSwitchPlan = isProviderSwitch
      ? yield* providerSwitchService
          .plan({
            projection: {
              ...projection,
              thread: {
                ...projection.thread,
                modelSelection: {
                  ...projection.thread.modelSelection,
                  instanceId: activeProviderThread.providerInstanceId,
                },
              },
            },
            targetModelSelection: modelSelection,
          })
          .pipe(mapDispatchError(command))
      : null;
    const canResumeAcrossInstances =
      !freshContext &&
      isProviderSwitch &&
      activeProviderThread.nativeThreadRef !== null &&
      providerSwitchPlan?.transition.type === "restart_and_resume";
    const releasableSessions = uniqueSessions([
      ...projection.providerSessions.filter(
        (session) =>
          providerSwitchPlan?.releaseProviderSessionIds.includes(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      ),
      ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
    ]);
    const sessionsToDetach: Array<OrchestrationV2ProviderSession> = [];
    for (const detaching of releasableSessions) {
      if (yield* sessionHasBackgroundWork(detaching, projection.providerThreads)) {
        // An automated trigger has nobody to wait or press Stop; like a queued fresh start, leave it running.
        if (freshContext && isAutomatedMessage(command)) continue;
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: freshContext
            ? "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again."
            : "The previous provider is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again.",
        });
      }
      sessionsToDetach.push(detaching);
    }

    if (
      pendingForkTransfer === undefined &&
      pendingMergeBackTransfer === undefined &&
      (!isProviderSwitch || freshContext)
    ) {
      const reusableProviderThread = freshContext ? undefined : activeProviderThread;
      const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const providerSessionId =
        reusableProviderThread?.providerSessionId ??
        (yield* mapDispatchError(command)(
          providerSessionIdFor({
            adapter,
            providerInstanceId: modelSelection.instanceId,
            threadId: command.threadId,
          }),
        ));
      const providerThreadId =
        reusableProviderThread?.id ??
        idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId });
      const legacyImportHandoff = shouldPrepareLegacyImportHandoff({
        hasNativeHistory:
          activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null,
        historyOrigin: projection.thread.historyOrigin,
        hasCompletedRun: latestCompletedRun !== undefined,
        legacyImportItemCount: legacyImportItems.length,
      })
        ? yield* (
            projection.thread.historyOrigin === "machine_handoff"
              ? contextHandoffService.prepareProviderHandoff({
                  threadId: command.threadId,
                  targetRunId: runId,
                  transferId: null,
                  fromProviderThreadIds: [],
                  toProviderThreadId: providerThreadId,
                  fromProviderInstanceId: modelSelection.instanceId,
                  toProviderInstanceId: modelSelection.instanceId,
                  coveredRunOrdinals: { from: 1, to: 1 },
                  strategy: "full_thread_summary",
                  items: legacyImportItems,
                  createdAt: now,
                })
              : contextHandoffService.prepareLegacyImport({
                  threadId: command.threadId,
                  targetRunId: runId,
                  toProviderThreadId: providerThreadId,
                  toProviderInstanceId: modelSelection.instanceId,
                  items: legacyImportItems,
                  createdAt: now,
                })
          ).pipe(mapDispatchError(command))
        : null;
      const providerThread: OrchestrationV2ProviderThread =
        reusableProviderThread === undefined
          ? {
              id: providerThreadId,
              driver: adapter.driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              appThreadId: command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: ordinal,
              lastRunOrdinal: ordinal,
              handoffIds: legacyImportHandoff === null ? [] : [legacyImportHandoff.id],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...reusableProviderThread,
              providerSessionId,
              lastRunOrdinal: ordinal,
              handoffIds: appendContextHandoffId(
                reusableProviderThread.handoffIds,
                legacyImportHandoff?.id ?? null,
              ),
              updatedAt: now,
            };
      const checkpointScope =
        dispatchMode.type === "defer_start"
          ? null
          : yield* runtimePolicy
              .resolve({
                thread: projection.thread,
                modelSelection,
              })
              .pipe(
                mapDispatchError(command),
                Effect.flatMap((resolvedRuntimePolicy) =>
                  checkpointService.prepareRootRunScope({
                    threadId: command.threadId,
                    runId,
                    rootNodeId,
                    providerThreadId,
                    cwd:
                      resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
                    createdAt: now,
                  }),
                ),
                mapDispatchError(command),
              );
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
        queuePosition: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: legacyImportHandoff?.id ?? null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(command.stallContinuationOfRunId === undefined
          ? {}
          : { stallContinuationOfRunId: command.stallContinuationOfRunId }),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceCheckpointRef !== undefined
          ? { workspaceCheckpointRef: dispatchMode.workspaceCheckpointRef }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const turnItem: OrchestrationV2TurnItem = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: command.messageId,
        inputIntent: "turn_start",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        ...(freshContext ? { freshContext: true } : {}),
        ...(run.contextHandoffId === null ? modelSwitchSince(projection, modelSelection) : {}),
      };
      const preparationTurnItem: OrchestrationV2TurnItem | null =
        dispatchMode.type === "defer_start"
          ? {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: adapter.driver,
                nativeItemId: `workspace-preparation:${runId}`,
              }),
              threadId: command.threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turnItem.ordinal + 1,
              status: "running",
              title: WORKSPACE_PREPARATION_INPUT,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: WORKSPACE_PREPARATION_INPUT,
            }
          : null;
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerThread,
      });
      if (legacyImportHandoff !== null) {
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: legacyImportHandoff,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      yield* completeSourcePlan(now);
      const supersededForkTransfer = supersedesForkTransfer
        ? pendingForkTransferForThread(projection)
        : undefined;
      if (supersededForkTransfer !== undefined) {
        yield* emitEvent(
          forkTransferSupersededEvent(
            supersededForkTransfer,
            runId,
            modelSelection.instanceId,
            now,
          ),
        );
      }
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: notificationTurnItem(
          turnItem,
          message,
          yield* notificationTasks(command.threadId, message, projection.subagents),
        ),
      });
      if (preparationTurnItem !== null) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: preparationTurnItem,
        });
      }
      for (const session of sessionsToDetach) {
        if (session.id === providerSessionId) continue;
        yield* emitEvent({
          type: "provider-session.detached",
          threadId: command.threadId,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            providerSessionId: session.id,
            detachedAt: now,
            reason: FRESH_CONTEXT_DETACH_REASON,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.detach",
              providerSessionId: session.id,
              detail: FRESH_CONTEXT_DETACH_REASON,
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-turn.start:${runId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: { type: "provider-turn.start", runId },
      } satisfies PendingOrchestrationEffectV2;
      if (dispatchMode.type !== "defer_start") {
        yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
      }
      return;
    }
    const sourceProjection =
      pendingForkTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingForkTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingForkTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const sourceRun =
      pendingForkTransfer?.sourcePoint.runId === undefined || sourceProjection === null
        ? null
        : (sourceProjection.runs.find(
            (candidate) => candidate.id === pendingForkTransfer.sourcePoint.runId,
          ) ?? null);
    const sourceProviderThread =
      sourceProjection === null || sourceRun === null
        ? undefined
        : providerThreadForRun(sourceProjection, sourceRun);
    const sourceProviderTurnId =
      sourceProjection === null || sourceRun === null || sourceRun.activeAttemptId === null
        ? undefined
        : (latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceRun.activeAttemptId)
            ?.id ??
          sourceProjection.attempts.find((candidate) => candidate.id === sourceRun.activeAttemptId)
            ?.providerTurnId ??
          undefined);
    const sideChatFork =
      pendingForkTransfer !== undefined && projection.thread.lineage.sideChat === true;
    // Opened during the parent's first turn: the digest is the whole context.
    const sideChatWithoutSource =
      sideChatFork && pendingForkTransfer.sourcePoint.runId === undefined;
    if (pendingForkTransfer !== undefined) {
      if (!sideChatWithoutSource && (sourceRun === null || sourceProviderThread === undefined)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no resolvable source provider thread.`,
        });
      }
      if (pendingForkTransfer.sourceProviderInstanceId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no source provider.`,
        });
      }
    }

    const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const targetProviderThread =
      isProviderSwitch && !canResumeAcrossInstances
        ? rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0]
        : activeProviderThread;
    const providerSessionId =
      (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
        }),
      ));
    const existingProviderSession = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );
    const resolvedRuntimePolicy = yield* runtimePolicy
      .resolve({ thread: projection.thread, modelSelection })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

    const capabilities = yield* adapter.getCapabilities().pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const sourceRunsAfterFork =
      sourceProjection === null
        ? []
        : sourceProjection.runs.filter(
            (candidate) => sourceRun === null || candidate.ordinal > sourceRun.ordinal,
          );
    const forkExecution =
      pendingForkTransfer === undefined || sourceRun === null
        ? null
        : yield* mapDispatchError(command)(
            commandPolicy.decideForkExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: modelSelection.instanceId,
              capabilities,
              sameProvider:
                pendingForkTransfer.sourceProviderInstanceId === modelSelection.instanceId,
              hasStrongNativeSource: sourceProviderThread?.nativeThreadRef?.strength === "strong",
              hasNativeTurnBoundary:
                sourceProjection?.providerTurns.find((turn) => turn.id === sourceProviderTurnId)
                  ?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              fromSpecificTurn: sourceRun !== null,
              sourceBusy: sourceRunsAfterFork.some(isActiveRun),
            }),
          );
    const canResolveForkNatively = forkExecution === "native_fork";
    const requiresPortableFork = forkExecution === "portable_context";

    if (canResolveForkNatively) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureNativeFork({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          fromSpecificTurn: sourceRun !== null,
        }),
      );
    }

    const ensuredProviderThread: OrchestrationV2ProviderThread =
      targetProviderThread === undefined
        ? {
            id: idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId }),
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: command.threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: ordinal,
            lastRunOrdinal: ordinal,
            handoffIds: [],
            forkedFrom:
              canResolveForkNatively && sourceProviderThread !== undefined
                ? {
                    providerThreadId: sourceProviderThread.id,
                    ...(sourceProviderTurnId === undefined
                      ? {}
                      : { providerTurnId: sourceProviderTurnId }),
                  }
                : null,
            createdAt: now,
            updatedAt: now,
          }
        : {
            ...targetProviderThread,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            updatedAt: now,
          };
    const portableForkItems =
      !requiresPortableFork || sourceProjection === null || sourceRun === null
        ? []
        : yield* readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
    const portableForkHandoff =
      !requiresPortableFork ||
      pendingForkTransfer === undefined ||
      sourceProjection === null ||
      sourceRun === null
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              sourceThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              fromProviderThreadIds:
                sourceProviderThread === undefined ? [] : [sourceProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, portableForkItems),
              strategy: "full_thread_summary",
              items: portableForkItems,
              runs: sourceProjection.runs,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    // Without a source run the digest covers the parent's whole history: inherited fork rows
    // first, so the cap truncates them first, then imported and run items.
    const sideChatParentRunIds = [
      // Queued messages have not reached the main thread yet.
      ...sourceRunsAfterFork.filter((run) => run.status !== "queued").map((run) => run.id),
      ...(sourceRun === null &&
      (sourceProjection?.thread.historyOrigin === "v1_import" ||
        sourceProjection?.thread.historyOrigin === "machine_handoff")
        ? [null]
        : []),
    ];
    const sideChatParentItems =
      !sideChatFork || sourceProjection === null
        ? []
        : [
            ...(sideChatWithoutSource ? yield* readInheritedItems(sourceProjection.thread) : []),
            ...(sideChatParentRunIds.length === 0
              ? []
              : visibleConversationItems(
                  sourceProjection,
                  yield* readHandoffItems(sourceProjection.thread.id, sideChatParentRunIds),
                )),
          ];
    // The framing note goes in even when the parent has no activity after the fork point.
    const sideChatContextHandoff =
      !sideChatFork || pendingForkTransfer === undefined || sourceProjection === null
        ? null
        : yield* contextHandoffService
            .prepareSideChatContext({
              threadId: command.threadId,
              parentThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId:
                pendingForkTransfer.sourceProviderInstanceId ?? modelSelection.instanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, sideChatParentItems),
              parentItems: sideChatParentItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    const requiresFullProviderSwitchContext =
      isProviderSwitch && pendingMergeBackTransfer !== undefined;
    const targetLastCompletedRun =
      targetProviderThread === undefined
        ? undefined
        : lastDeliveredRunForProviderThread(projection, targetProviderThread.id);
    const providerSwitchCoveredRuns =
      !isProviderSwitch || canResumeAcrossInstances || latestHandoffRun === undefined
        ? []
        : projection.runs.filter(
            (run) =>
              isHandoffSourceRun(run) &&
              run.ordinal >= contextBoundary &&
              run.ordinal >
                (requiresFullProviderSwitchContext ? 0 : (targetLastCompletedRun?.ordinal ?? 0)) &&
              run.ordinal <= latestHandoffRun.ordinal,
          );
    const providerSwitchNeedsFullContext =
      targetProviderThread === undefined ||
      targetProviderThread.nativeThreadRef === null ||
      requiresFullProviderSwitchContext;
    const providerSwitchItems =
      providerSwitchCoveredRuns.length === 0
        ? []
        : [
            ...(providerSwitchNeedsFullContext && contextBoundary === 0
              ? yield* readInheritedItems(projection.thread)
              : []),
            ...(latestCompletedRun !== undefined && providerSwitchNeedsFullContext
              ? legacyImportItems
              : []),
            ...(yield* readHandoffItems(
              command.threadId,
              providerSwitchCoveredRuns.map((run) => run.id),
            )),
          ];
    const providerSwitchTransferId =
      providerSwitchCoveredRuns.length === 0 || latestHandoffRun === undefined
        ? null
        : yield* mapDispatchError(command)(
            idAllocator.allocate.contextTransfer({
              sourceThreadId: command.threadId,
              targetThreadId: command.threadId,
              type: "provider_handoff",
            }),
          );
    if (providerSwitchTransferId !== null) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: providerSwitchNeedsFullContext ? "full_thread_summary" : "delta_context",
        }),
      );
    }
    const providerSwitchHandoff =
      providerSwitchTransferId === null || latestHandoffRun === undefined
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              targetRunId: runId,
              transferId: providerSwitchTransferId,
              fromProviderThreadIds: Array.from(
                new Set(
                  providerSwitchCoveredRuns.flatMap((run) =>
                    run.providerThreadId === null ? [] : [run.providerThreadId],
                  ),
                ),
              ),
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: latestHandoffRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: {
                from: providerSwitchCoveredRuns[0]!.ordinal,
                to: providerSwitchCoveredRuns.at(-1)!.ordinal,
              },
              strategy: providerSwitchNeedsFullContext
                ? "full_thread_summary"
                : "delta_since_target_last_seen",
              items: providerSwitchItems,
              runs: projection.runs,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const legacyImportRecoveryHandoff =
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      ensuredProviderThread.nativeThreadRef === null &&
      latestCompletedRun === undefined &&
      legacyImportItems.length > 0
        ? yield* (
            projection.thread.historyOrigin === "machine_handoff"
              ? contextHandoffService.prepareProviderHandoff({
                  threadId: command.threadId,
                  targetRunId: runId,
                  transferId: null,
                  fromProviderThreadIds: [],
                  toProviderThreadId: ensuredProviderThread.id,
                  fromProviderInstanceId: modelSelection.instanceId,
                  toProviderInstanceId: modelSelection.instanceId,
                  coveredRunOrdinals: { from: 1, to: 1 },
                  strategy: "full_thread_summary",
                  items: legacyImportItems,
                  createdAt: now,
                })
              : contextHandoffService.prepareLegacyImport({
                  threadId: command.threadId,
                  targetRunId: runId,
                  toProviderThreadId: ensuredProviderThread.id,
                  toProviderInstanceId: modelSelection.instanceId,
                  items: legacyImportItems,
                  createdAt: now,
                })
          ).pipe(mapDispatchError(command))
        : null;
    const providerThread: OrchestrationV2ProviderThread = {
      ...ensuredProviderThread,
      status: ensuredProviderThread.status === "error" ? "error" : "active",
      firstRunOrdinal: ensuredProviderThread.firstRunOrdinal ?? ordinal,
      lastRunOrdinal: ordinal,
      handoffIds: [
        ...ensuredProviderThread.handoffIds,
        ...[
          portableForkHandoff,
          sideChatContextHandoff,
          providerSwitchHandoff,
          legacyImportRecoveryHandoff,
        ].flatMap((handoff) => (handoff === null ? [] : [handoff.id])),
      ],
      updatedAt: now,
    };

    const emitEvent = emit(events, command);
    const mergeBackSourceProjection =
      pendingMergeBackTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingMergeBackTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingMergeBackTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const mergeBackSourceRun =
      pendingMergeBackTransfer?.sourcePoint.runId === undefined ||
      mergeBackSourceProjection === null
        ? null
        : (mergeBackSourceProjection.runs.find(
            (candidate) => candidate.id === pendingMergeBackTransfer.sourcePoint.runId,
          ) ?? null);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source run.`,
      });
    }
    const mergeBackSourceProviderThread =
      mergeBackSourceProjection === null || mergeBackSourceRun === null
        ? undefined
        : providerThreadForRun(mergeBackSourceProjection, mergeBackSourceRun);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceProviderThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source provider thread.`,
      });
    }
    if (pendingMergeBackTransfer !== undefined) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: "fork_delta_context",
        }),
      );
    }
    const mergeBackDeltaItems =
      mergeBackSourceProjection === null || mergeBackSourceRun === null
        ? []
        : visibleConversationItems(
            mergeBackSourceProjection,
            yield* readHandoffItems(
              mergeBackSourceProjection.thread.id,
              mergeBackSourceProjection.runs
                .filter((run) => run.ordinal <= mergeBackSourceRun.ordinal)
                .map((run) => run.id),
            ),
          );
    const mergeBackHandoff =
      pendingMergeBackTransfer === undefined ||
      mergeBackSourceProjection === null ||
      mergeBackSourceRun === null ||
      mergeBackSourceProviderThread === undefined
        ? null
        : yield* contextHandoffService
            .prepareForkDelta({
              sourceThreadId: pendingMergeBackTransfer.sourceThreadId,
              targetThreadId: command.threadId,
              targetRunId: runId,
              transferId: pendingMergeBackTransfer.id,
              fromProviderThreadIds: [mergeBackSourceProviderThread.id],
              toProviderThreadId: providerThread.id,
              fromProviderInstanceId: mergeBackSourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(
                mergeBackSourceProjection,
                mergeBackDeltaItems,
              ),
              deltaItems: mergeBackDeltaItems,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const checkpointScope =
      dispatchMode.type === "defer_start"
        ? null
        : yield* checkpointService
            .prepareRootRunScope({
              threadId: command.threadId,
              runId,
              rootNodeId,
              providerThreadId: providerThread.id,
              cwd:
                resolvedRuntimePolicy.cwd ??
                existingProviderSession?.cwd ??
                projection.thread.worktreePath ??
                process.cwd(),
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: command.threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: providerThread.id,
      userMessageId: command.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
      queuePosition: null,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId:
        portableForkHandoff?.id ??
        providerSwitchHandoff?.id ??
        mergeBackHandoff?.id ??
        legacyImportRecoveryHandoff?.id ??
        null,
      ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
      ...(command.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
      ...(command.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
      ...(command.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
      ...(command.stallContinuationOfRunId === undefined
        ? {}
        : { stallContinuationOfRunId: command.stallContinuationOfRunId }),
      ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
        ? { workspacePreparation: dispatchMode.workspaceStrategy }
        : {}),
      ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceCheckpointRef !== undefined
        ? { workspaceCheckpointRef: dispatchMode.workspaceCheckpointRef }
        : {}),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...wakeWorkStartedAt(projection, command),
      ...output,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const rootNode: OrchestrationV2ExecutionNode = {
      id: rootNodeId,
      threadId: command.threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope?.id ?? null,
      startedAt: null,
      completedAt: null,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: command.messageId,
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
      ...(notification === undefined ? {} : { notification }),
    };
    const turnItem: OrchestrationV2TurnItem = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.triggerEventId === undefined ? {} : { triggerEventId: command.triggerEventId }),
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal * 100,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: command.messageId,
      inputIntent: "turn_start",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      ...(run.contextHandoffId === null
        ? modelSwitchSince(
            projection,
            modelSelection,
            // Side chats do not show the parent's runs.
            sideChatFork ? undefined : sourceRun?.modelSelection,
          )
        : {}),
    };
    const preparationTurnItem: OrchestrationV2TurnItem | null =
      dispatchMode.type === "defer_start"
        ? {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: adapter.driver,
              nativeItemId: `workspace-preparation:${runId}`,
            }),
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: turnItem.ordinal + 1,
            status: "running",
            title: WORKSPACE_PREPARATION_INPUT,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution",
            input: WORKSPACE_PREPARATION_INPUT,
          }
        : null;
    // A side chat's "Context from" divider already marks its copied context.
    const activeHandoff =
      (sideChatFork ? null : portableForkHandoff) ?? mergeBackHandoff ?? providerSwitchHandoff;
    const handoffSourceRuns =
      portableForkHandoff !== null
        ? sourceRun === null
          ? []
          : [sourceRun]
        : providerSwitchHandoff === null
          ? mergeBackSourceRun === null
            ? []
            : [mergeBackSourceRun]
          : providerSwitchCoveredRuns;
    const handoffFromModelSelections = Array.from(
      new Map(
        handoffSourceRuns.map((run) => [
          `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
          run.modelSelection,
        ]),
      ).values(),
    );
    const handoffTurnItem: OrchestrationV2TurnItem | null =
      activeHandoff === null
        ? null
        : {
            id: idAllocator.derive.runSignalTurnItem({
              runId,
              signal: `context-handoff:${activeHandoff.id}`,
            }),
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 - 1,
            status: "completed",
            title:
              portableForkHandoff !== null
                ? "Fork context"
                : providerSwitchHandoff !== null
                  ? "Provider handoff"
                  : "Merge-back context",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "handoff",
            contextHandoffId: activeHandoff.id,
            fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
            toProviderThreadId: activeHandoff.toProviderThreadId,
            fromProviderInstanceIds: Array.from(
              new Set(handoffSourceRuns.map((run) => run.providerInstanceId)),
            ),
            toProviderInstanceId: modelSelection.instanceId,
            fromModelSelections: handoffFromModelSelections,
            toModel: modelSelection.model,
            strategy: activeHandoff.strategy,
            summary: activeHandoff.summaryText,
          };
    const nativeForkResolution: OrchestrationV2ContextTransferResolution | null =
      !canResolveForkNatively || providerThread.nativeThreadRef === null
        ? null
        : {
            strategy: "native_fork",
            providerThreadRef: providerThread.nativeThreadRef,
          };
    const portableForkContext =
      portableForkHandoff ?? (sideChatWithoutSource ? sideChatContextHandoff : null);
    const portableForkResolution: OrchestrationV2ContextTransferResolution | null =
      pendingForkTransfer === undefined || portableForkContext === null
        ? null
        : {
            strategy: "portable_context",
            contextHandoffId: portableForkContext.id,
          };
    const mergeBackResolution: OrchestrationV2ContextTransferResolution | null =
      pendingMergeBackTransfer === undefined || mergeBackHandoff === null
        ? null
        : {
            strategy: "fork_delta_context",
            contextHandoffId: mergeBackHandoff.id,
          };

    if (pendingForkTransfer !== undefined && canResolveForkNatively) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "pending",
          resolution: null,
          error: null,
          updatedAt: now,
        },
      });
    }
    if (pendingForkTransfer !== undefined && portableForkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "resolved_portable",
          resolution: portableForkResolution,
          error: null,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: providerThread,
    });
    if (portableForkHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: portableForkHandoff,
      });
    }
    if (sideChatContextHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: sideChatContextHandoff,
      });
    }
    if (legacyImportRecoveryHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: legacyImportRecoveryHandoff,
      });
    }
    if (
      providerSwitchTransferId !== null &&
      providerSwitchHandoff !== null &&
      latestHandoffRun !== undefined
    ) {
      const transfer: OrchestrationV2ContextTransfer = {
        id: providerSwitchTransferId,
        type: "provider_handoff",
        sourceThreadId: command.threadId,
        targetThreadId: command.threadId,
        sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
        basePoint:
          requiresFullProviderSwitchContext || targetLastCompletedRun === undefined
            ? null
            : contextSourcePointForRun(projection, targetLastCompletedRun),
        sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
        targetProviderInstanceId: modelSelection.instanceId,
        targetRunId: runId,
        status: "consumed",
        resolution: {
          strategy:
            providerSwitchHandoff.strategy === "full_thread_summary"
              ? "portable_context"
              : "delta_context",
          contextHandoffId: providerSwitchHandoff.id,
        },
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: transfer,
      });
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerSwitchHandoff,
      });
    }
    if (mergeBackHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: mergeBackHandoff,
      });
    }
    for (const supersededTransfer of supersededMergeBackTransfers) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...supersededTransfer,
          status: "superseded",
          error:
            pendingMergeBackTransfer === undefined
              ? "Superseded while consuming merge-back transfer."
              : `Superseded by merge-back transfer ${pendingMergeBackTransfer.id}.`,
          updatedAt: now,
        },
      });
    }
    if (pendingMergeBackTransfer !== undefined && mergeBackResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingMergeBackTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: mergeBackResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "run.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: run,
    });
    yield* completeSourcePlan(now);
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: attempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: rootNode,
    });
    if (checkpointScope !== null) {
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
    }
    if (handoffTurnItem !== null) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: handoffTurnItem,
      });
    }
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: message,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: notificationTurnItem(
        turnItem,
        message,
        yield* notificationTasks(command.threadId, message, projection.subagents),
      ),
    });
    if (preparationTurnItem !== null) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: preparationTurnItem,
      });
    }
    const forkResolution = nativeForkResolution ?? portableForkResolution;
    if (pendingForkTransfer !== undefined && forkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: forkResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }

    const detachDetail = canResumeAcrossInstances
      ? "Provider account changed; continuing the native thread."
      : "Provider or model selection changed.";
    for (const session of sessionsToDetach) {
      yield* emitEvent({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          reason: detachDetail,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-session.detach",
            providerSessionId: session.id,
            detail: detachDetail,
            ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
              ? { handoffProviderThread: activeProviderThread, handoffRunId: runId }
              : {}),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    const pendingEffect = {
      id: `effect:${command.commandId}:provider-turn.start:${runId}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "provider-turn.start", runId },
    } satisfies PendingOrchestrationEffectV2;
    if (dispatchMode.type !== "defer_start") {
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    }
  });

  // A native background subagent keeps working, and delegating, after the latest run settles.
  const backgroundSubagentOutlivesRun = (run: OrchestrationV2Run) =>
    projectionStore.getThreadShell(run.threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.archivedAt === null &&
          shell.activeRunId === null &&
          shell.latestRunId === run.id &&
          hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, run.providerInstanceId),
      ),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
      ),
    );

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (
        parentRun === undefined ||
        !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        });
      }

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      let pendingForkTransfer: OrchestrationV2ContextTransfer | null = null;
      if (command.forkFromTaskId !== undefined) {
        const { subagents } = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["subagents"], {
            subagentIds: [command.forkFromTaskId],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
            ),
          );
        const sourceTask = subagents.find(
          (candidate) =>
            candidate.id === command.forkFromTaskId && candidate.origin === "app_owned",
        );
        if (sourceTask === undefined || sourceTask.childThreadId === null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              sourceTask?.remoteChild !== undefined
                ? `Cannot fork from remote delegated task ${command.forkFromTaskId}.`
                : `Delegated task ${command.forkFromTaskId} was not found on thread ${command.parentThreadId}.`,
          });
        }
        if (sourceTask.status === "pending" || sourceTask.status === "running") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Delegated task ${command.forkFromTaskId} is still running; wait for it to settle before forking.`,
          });
        }
        const sourceProjection = yield* projectionStore
          .getThreadRecords(sourceTask.childThreadId, [
            "runs",
            "providerThreads",
            "providerTurns",
            "attempts",
            "subagents",
          ])
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceTask.childThreadId!, cause }),
            ),
          );
        yield* refuseAboveDispatchModeLimit(
          command,
          sourceProjection.thread.id,
          sourceProjection.thread,
        );
        if (sourceProjection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Fork source task ${command.forkFromTaskId}'s thread was deleted.`,
          });
        }
        if (
          sourceProjection.runs.some((run) => isActiveRun(run) || run.status === "queued") ||
          sourceProjection.subagents.some(
            (subagent) => subagent.status === "pending" || subagent.status === "running",
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Delegated task ${command.forkFromTaskId} still has active work; wait for it to settle before forking.`,
          });
        }
        const sourceRun =
          latestStableRun(sourceProjection) ??
          sourceProjection.runs
            .filter((run) => isForkableSourceRunStatus(run.status) && run.status !== "waiting")
            .toSorted((left, right) => right.ordinal - left.ordinal)[0] ??
          null;
        const sourceProviderThread =
          sourceRun === null ? undefined : providerThreadForRun(sourceProjection, sourceRun);
        if (sourceRun === null || sourceProviderThread === undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Delegated task ${command.forkFromTaskId} has no completed run to fork from.`,
          });
        }
        const forkTransferId = yield* mapDispatchError(command)(
          idAllocator.allocate.contextTransfer({
            sourceThreadId: sourceProjection.thread.id,
            targetThreadId: childThreadId,
            type: "fork",
          }),
        );
        pendingForkTransfer = {
          id: forkTransferId,
          type: "fork",
          sourceThreadId: sourceProjection.thread.id,
          targetThreadId: childThreadId,
          sourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
          basePoint: null,
          sourceProviderInstanceId: sourceRun.providerInstanceId,
          sourceTokenUsage:
            sourceRun.status === "completed" &&
            sourceProviderThread.nativeThreadRef?.strength === "strong"
              ? providerTurnForRun(sourceProjection, sourceRun)?.tokenUsage
              : undefined,
          targetProviderInstanceId: null,
          targetRunId: null,
          status: "pending",
          resolution: null,
          createdBy: command.createdBy,
          error:
            sourceProviderThread.nativeThreadRef?.strength === "strong"
              ? null
              : "Source provider thread does not expose a strong native thread ref.",
          createdAt: now,
          updatedAt: now,
          consumedAt: null,
        };
      }
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const childThread: OrchestrationV2AppThread = {
        ...makeSubagentChildThread({
          parentThread: parentProjection.thread,
          childThreadId,
          parentNodeId: taskNodeId,
          activeProviderThreadId: null,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          title: taskTitle,
          now,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        }),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
      };
      const task: OrchestrationV2Subagent = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        ...(command.wakePolicy === undefined ? {} : { wakePolicy: command.wakePolicy }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      };
      const emitEvent = emit(events, command);

      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: childThread,
      });
      if (pendingForkTransfer !== null) {
        yield* emitEvent({
          type: "context-transfer.created",
          threadId: childThreadId,
          providerInstanceId:
            pendingForkTransfer.sourceProviderInstanceId ?? command.modelSelection.instanceId,
          occurredAt: now,
          payload: pendingForkTransfer,
        });
      }
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: task,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskTurnItem,
      });

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        text: command.task,
        attachments: [],
        modelSelection: command.modelSelection,
        dispatchMode:
          command.workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : {
                type: "defer_start",
                workspaceStrategy: command.workspaceStrategy,
                ...(command.workspaceCheckpointRef === undefined
                  ? {}
                  : { workspaceCheckpointRef: command.workspaceCheckpointRef }),
              },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(childMessageCommand, events, effects);

      const childProjection = yield* getProjectionWithPendingEvents(childThreadId, events);
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated child thread ${childThreadId} did not create a run.`,
        });
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  const recordSubagentFollowup = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (!mayStartSubagentFollowup(command)) return;
    const pending = yield* Ref.get(events);
    const message = pending
      .flatMap((event) =>
        event.type === "message.updated" && event.payload.id === command.messageId
          ? [event.payload]
          : [],
      )
      .at(-1);
    if (message?.runId == null) return;
    // Only new attempts can own tasks; steers join an existing snapshot that cannot settle newly bound tasks.
    const startsAttempt = pending.some(
      (event) =>
        (event.type === "run.created" && event.payload.id === message.runId) ||
        (event.type === "run-attempt.created" && event.payload.runId === message.runId),
    );
    if (!startsAttempt) return;
    const child = yield* projectionStore.getThread(command.threadId);
    const parentThreadId = child.lineage.parentThreadId;
    // Any thread's send, a sibling's included, is work the parent waits on; a run the child
    // queues for itself continues its current task instead.
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      (command.notification === undefined &&
        command.createdBy !== "user" &&
        command.usageLimitContinuationOfRunId === undefined &&
        command.usageLimitContinuationOfRunId === undefined &&
        command.stallContinuationOfRunId === undefined &&
        command.senderThreadId === child.id)
    )
      return;
    const run =
      pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === message.runId
            ? [event.payload]
            : [],
        )
        .at(-1) ??
      (yield* projectionStore.getThreadRecords(command.threadId, ["runs"])).runs.find(
        (row) => row.id === message.runId,
      );
    if (run === undefined || run.delegatedTaskId !== undefined) return;
    // A wake continues the follow-up whose run started the held work, else the latest, while it
    // is open, as it continues the original task.
    const latestFollowupId =
      command.notification === undefined
        ? undefined
        : yield* Effect.gen(function* () {
            const records = yield* projectionStore
              .getThreadRecords(command.threadId, ["runs", "providerThreads"])
              .pipe(mapDispatchError(command));
            const workRunIds = new Set(
              records.providerThreads.flatMap((thread) =>
                (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
                  task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                    ? [task.runId]
                    : [],
                ),
              ),
            );
            const followups = records.runs
              .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
              .toSorted((a, b) => b.ordinal - a.ordinal);
            return (followups.find((row) => workRunIds.has(row.id)) ?? followups[0])
              ?.delegatedTaskId;
          });
    const parent = yield* projectionStore
      .getThreadRecords(parentThreadId, ["runs", "subagents"], {
        // Every run followUpOwnerRun can pick, so a long parent's history stays unread.
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        subagentIds: [
          ...(child.forkedFrom?.type === "node" ? [child.forkedFrom.nodeId] : []),
          ...(latestFollowupId === undefined ? [] : [latestFollowupId]),
        ],
      })
      .pipe(mapDispatchError(command));
    const original = parent.subagents.find(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.id === (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined),
    );
    if (original === undefined || original.result === null) return;
    const openFollowup = parent.subagents.find(
      (task) =>
        task.id === latestFollowupId &&
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.cancelledRunId === undefined &&
        task.result === null,
    );
    if (openFollowup !== undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: child.id,
        runId: run.id,
        occurredAt: message.createdAt,
        payload: { ...run, delegatedTaskId: openFollowup.id },
      });
      return;
    }
    const owner = followUpOwnerRun(parent.runs);
    if (owner === null || owner.rootNodeId === null) return;
    const ownerRecords = yield* projectionStore
      .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
      .pipe(mapDispatchError(command));
    const now = message.createdAt;
    const adapter = yield* providerAdapters.get(run.providerInstanceId);
    const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const { failure: _prevFailure, wakePolicy: _prevWakePolicy, ...baseOriginal } = original;
    const task: OrchestrationV2Subagent = {
      ...baseOriginal,
      createdBy: command.createdBy,
      driver: adapter.driver,
      id: taskId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId: run.providerThreadId,
      model: run.modelSelection.model,
      modelSelection: run.modelSelection,
      prompt: command.text,
      title: child.title,
      completionWake: "always",
      completionDelivery: { state: "pending", observedByRunId: null },
      status: run.status === "queued" ? (run.queueHeld === true ? "idle" : "pending") : "running",
      progress: undefined,
      cancelledRunId: undefined,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: taskId,
      threadId: parentThreadId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      rootNodeId: owner.rootNodeId,
      kind: "subagent",
      status: task.status,
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      providerThreadId: owner.providerThreadId,
      providerTurnId: providerTurnForRun(ownerRecords, owner)?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(parent),
      status: task.status,
      title: child.title,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: taskId,
      origin: "app_owned",
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: child.id,
      prompt: command.text,
      result: null,
    };
    const emitEvent = emit(events, command);
    // Stop disposed the results owed at the time; a follow-up started after it is owed a wake again.
    // Re-read the owner so a terminal update since `parent` was read is kept.
    const currentOwner =
      owner.delegatedCompletion?.disposition === "stopped"
        ? (yield* projectionStore
            .getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] })
            .pipe(mapDispatchError(command))).runs[0]
        : undefined;
    if (currentOwner?.delegatedCompletion?.disposition === "stopped") {
      yield* emitEvent({
        type: "run.updated",
        threadId: parentThreadId,
        runId: currentOwner.id,
        nodeId: owner.rootNodeId,
        providerInstanceId: currentOwner.providerInstanceId,
        occurredAt: now,
        payload: {
          ...currentOwner,
          delegatedCompletion: {
            ...currentOwner.delegatedCompletion,
            disposition: "open",
            reopenedAfterStop: true,
          },
        },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, delegatedTaskId: taskId },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: node,
    });
    yield* emitEvent({
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: task,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: turnItem,
    });
  });

  /**
   * Records a task that runs in a linked environment on its parent: the
   * task, its node and its turn item, as a local delegation does, but no child
   * thread here. The parent's own checks are the local request's.
   */
  const dispatchRemoteDelegatedTaskRequest = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskRequest",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.request" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["runs", "providerTurns", "attempts", "subagents"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const parentRun = parentProjection.runs.find(
      (candidate) => candidate.id === command.parentRunId,
    );
    // A follow-up to a finished task there binds as one to a child here does.
    const followsUp = parentProjection.subagents.some(
      (task) =>
        task.result !== null &&
        task.remoteChild?.environmentId === command.remoteChild.environmentId &&
        task.remoteChild.threadId === command.remoteChild.threadId,
    );
    if (
      parentRun === undefined ||
      (followsUp
        ? parentRun.id !== followUpOwnerRun(parentProjection.runs)?.id
        : !isActiveRun(parentRun)) ||
      parentRun.rootNodeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is not active.`,
      });
    }
    if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is stopping.`,
      });
    }
    const now = yield* DateTime.now;
    const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
      commandId: command.commandId,
    });
    const taskTitle = subagentThreadTitle({
      parentTitle: parentProjection.thread.title,
      prompt: command.task,
      ...(command.title === undefined ? {} : { title: command.title }),
      ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
    });
    const common = {
      threadId: command.parentThreadId,
      runId: parentRun.id,
      nodeId: taskNodeId,
      driver: command.driver,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
    };
    const status = command.queued === true ? "pending" : "running";
    const emitEvent = emit(events, command);
    yield* emitEvent({
      ...common,
      type: "node.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({
      ...common,
      type: "subagent.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: command.remoteChild,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        ...(command.wakePolicy === undefined ? {} : { wakePolicy: command.wakePolicy }),
        status,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...common,
      type: "turn-item.updated",
      payload: {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: providerTurnForRun(parentProjection, parentRun)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status,
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId: null,
        remoteChild: command.remoteChild,
        prompt: command.task,
        result: null,
      },
    });
  });

  /**
   * Completes a task that ran in a linked environment: the parent half of
   * `finalizeAppOwnedSubagent`, with the result its thread there ended with.
   * It runs under the parent's lock, so it never interleaves with a wake
   * policy change or a delivery on the same task.
   */
  const dispatchRemoteDelegatedTaskComplete = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskComplete",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery;
    // the task's own node and turn item are all it updates besides.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
        {
          turnItemTypes: ["subagent"],
          messageRoles: ["user"],
          omitSettledSubagents: { except: [command.taskId] },
          nodeIds: [command.taskId],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      });
    }
    if (
      command.stoppedThere === "stopped" &&
      (command.stopCount ?? 0) !== (task.remoteChild?.stopCount ?? 0)
    )
      return undefined;
    const remoteChild =
      command.stoppedThere === undefined
        ? task.remoteChild
        : { ...task.remoteChild!, stoppedThere: true };
    // The first result stands; a repeated follower report records nothing, which
    // the dispatcher refuses. A stop there after the result is still recorded, but
    // a run that ended by itself does not settle a stop the task here still owes.
    if (task.result !== null) {
      // A Stop or cancel here that lost the race to the result still owes its stop.
      if (command.stoppedThere === undefined) {
        yield* emitRemoteStopOwed(events, command, task, task.remoteChild!);
        return undefined;
      }
      const owesStop =
        task.status === "cancelled" ||
        task.status === "interrupted" ||
        task.remoteChild?.stoppedThere === false;
      if (
        task.remoteChild?.stoppedThere === true ||
        (owesStop && command.stoppedThere !== "stopped")
      )
        return undefined;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...task, remoteChild, updatedAt: now },
      });
      return undefined;
    }
    const now = yield* DateTime.now;
    const { failure: _prevFailure, ...baseTask } = task;
    const updatedTask: OrchestrationV2Subagent = {
      ...baseTask,
      remoteChild,
      status: command.status,
      result: command.result,
      ...(command.status === "failed" && command.failure !== undefined
        ? { failure: command.failure }
        : {}),
      ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
      completedAt: now,
      updatedAt: now,
    };
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const plan = yield* planDelegatedCompletionDelivery({
      parentProjection,
      parentRun,
      task,
      updatedTask,
      now,
    }).pipe(mapDispatchError(command));
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: plan.task,
    });
    for (const event of delegatedCompletionPlanEvents(
      command.parentThreadId,
      plan,
      parentProjection.thread.providerInstanceId,
      now,
    )) {
      yield* emitEvent(event);
    }
    const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...node, status: command.status, completedAt: now },
      });
    }
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (item !== undefined) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...item,
          status: command.status,
          result: command.result,
          completedAt: now,
          updatedAt: now,
        } as OrchestrationV2TurnItem,
      });
    }
    return plan.parentRun?.id;
  });

  /** Runs a pending remote task: the queued run there that carries it started. */
  const dispatchRemoteDelegatedTaskStart = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStart",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.start" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents", "nodes", "turnItems"], {
        subagentIds: [command.taskId],
        nodeIds: [command.taskId],
        turnItemNodeIds: [command.taskId],
        turnItemTypes: ["subagent"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.status === "pending" &&
        candidate.result === null,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a pending remote task of thread ${command.parentThreadId}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: { ...task, status: "running", updatedAt: now },
    });
    const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...node, status: "running" },
      });
    }
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (item !== undefined) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: { ...item, status: "running", updatedAt: now } as OrchestrationV2TurnItem,
      });
    }
  });

  /**
   * Owes a stop to the thread there of a remote task that already has its
   * result. Only `remoteChild.stoppedThere` changes, so the result and its
   * delivery stand; the follower sends the stop and clears it.
   */
  const dispatchRemoteDelegatedTaskStop = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStop",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.result !== null,
    );
    if (task?.remoteChild === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a finished remote task of thread ${command.parentThreadId}.`,
      });
    }
    yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
  });

  const emitRemoteStopOwed = Effect.fn("orchestrationV2.dispatch.remoteStopOwed")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" | "delegated_task.remote.stop" }
    >,
    task: OrchestrationV2Subagent,
    remoteChild: OrchestrationV2RemoteTaskChild,
  ) {
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: {
        ...task,
        remoteChild: {
          ...remoteChild,
          stoppedThere: false,
          stopCount: (remoteChild.stopCount ?? 0) + 1,
        },
        updatedAt: now,
      },
    });
  });

  // After blocking waits time out, enable later completions to wake the parent.
  // Hold the parent dispatch lock shared with finalization to serialize full-row writes.
  const dispatchDelegatedTaskWakePolicy = Effect.fn(
    "orchestrationV2.dispatch.delegatedTaskWakePolicy",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["subagents", "runs", "messages", "providerTurns"],
        {
          omitSettledSubagents: { except: [command.taskId] },
        },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.parentThreadId,
              cause,
            }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    if (task.completionWake === command.completionWake) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} already wakes the parent with completionWake ${command.completionWake}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionWake: command.completionWake,
      updatedAt: now,
    };
    // Finalization already offered for ended parent runs; another offer would duplicate the wake.
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const completionPlan =
      command.completionWake === "always" &&
      isTerminalDelegatedTaskStatus(task.status) &&
      parentRun !== undefined &&
      hasLiveRun({ runs: [parentRun] })
        ? yield* planDelegatedCompletionDelivery({
            parentProjection,
            parentRun,
            task: updatedTask,
            updatedTask,
            now,
          })
        : undefined;
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: completionPlan?.task ?? updatedTask,
    });
    if (completionPlan === undefined) {
      return;
    }
    for (const event of delegatedCompletionPlanEvents(
      command.parentThreadId,
      completionPlan,
      parentProjection.thread.providerInstanceId,
      now,
    )) {
      yield* emitEvent(event);
    }
    return completionPlan.parentRun?.id;
  });

  const dispatchCreatedThreadRecord = Effect.fn("orchestrationV2.dispatch.createdThreadRecord")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.created.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getThreadRecords(
          command.parentThreadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: [], messageRoles: ["user"] },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const targetProjection = yield* projectionStore
        .getThreadRecords(
          command.targetThreadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: [], messageRoles: ["user"] },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.targetThreadId,
                cause,
              }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentRun === undefined ||
        parentNode === undefined ||
        parentNode.runId !== command.parentRunId ||
        parentRun.rootNodeId !== command.parentNodeId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not the root of run ${command.parentRunId}.`,
        });
      }
      if (parentProjection.thread.projectId !== targetProjection.thread.projectId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target thread ${command.targetThreadId} belongs to another project.`,
        });
      }
      if (
        command.targetRunId !== null &&
        !targetProjection.runs.some((candidate) => candidate.id === command.targetRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target run ${command.targetRunId} does not belong to thread ${command.targetThreadId}.`,
        });
      }

      const now = yield* DateTime.now;
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.createdThreadTurnItem({ commandId: command.commandId }),
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "completed",
        title: targetProjection.thread.title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "thread_created",
        targetThreadId: command.targetThreadId,
        targetRunId: command.targetRunId,
        targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
        targetModel: targetProjection.thread.modelSelection.model,
      };

      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      // Only a new card needs its run's current root. A steer restarts the run
      // under a new root, and the card asked before it must still close.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a secret request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Secret request ${command.turnItemId} belongs to another run.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const unchanged =
        existing !== undefined &&
        (existing.secretStatus !== "pending" || command.secretStatus === "pending");
      const pending = command.secretStatus === "pending";
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.secretStatus === "saved"
                ? "completed"
                : "cancelled",
            title: command.label,
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "secret_request",
            label: command.label,
            reason: command.reason,
            ...(command.url === undefined ? {} : { url: command.url }),
            ...(command.placeholder === undefined ? {} : { placeholder: command.placeholder }),
            ...(command.delivery === undefined ? {} : { delivery: command.delivery }),
            ...(command.fields === undefined ? {} : { fields: command.fields }),
            secretStatus: command.secretStatus,
          };
      if (
        !unchanged &&
        command.secretStatus === "saved" &&
        (projection.thread.snoozedEventListeners?.length ?? 0) > 0
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            snoozedAt: null,
            snoozedEventListeners: [],
            updatedAt: now,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:thread.snooze.cancel`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "thread.snooze.cancel" as const, reason: "manual_message" as const },
          },
        ]);
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  const dispatchEmailRequestRecord = Effect.fn("orchestrationV2.dispatch.emailRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "email_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "email_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      // Only a new card needs its run's current root and a live run. An answer
      // may land long after a steer restarted the run or the run ended.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (
        existing === undefined &&
        (!isActiveRun(run) || (yield* stopReachedRun(command, command.threadId, run.id)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not active.`,
        });
      }
      if (existing !== undefined && existing.type !== "email_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not an email request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Email request ${command.turnItemId} belongs to another run.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const pending = command.emailStatus === "pending";
      const existingDraftRevision = existing?.draftRevision ?? 1;
      const existingAgentSeenRevision = existing?.agentSeenRevision ?? existingDraftRevision;
      if (
        command.expectedEmailStatus !== undefined &&
        (existing === undefined || existing.emailStatus !== command.expectedEmailStatus)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `email_request_status_mismatch:${existing?.emailStatus ?? "missing"}`,
        });
      }
      if (
        command.expectedDraftRevision !== undefined &&
        (existing === undefined || existingDraftRevision !== command.expectedDraftRevision)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `email_request_revision_mismatch:${existingDraftRevision}`,
        });
      }
      if (existing?.deliveryAttemptId !== command.expectedDeliveryAttemptId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "email_request_delivery_attempt_mismatch",
        });
      }
      const candidateDraftRevision = command.draftRevision ?? existingDraftRevision;
      const candidateAgentSeenRevision = command.agentSeenRevision ?? existingAgentSeenRevision;
      const pendingRevisionAdvances =
        existing !== undefined &&
        existing.emailStatus === "pending" &&
        pending &&
        candidateDraftRevision >= existingDraftRevision &&
        candidateAgentSeenRevision >= existingAgentSeenRevision &&
        (candidateDraftRevision > existingDraftRevision ||
          candidateAgentSeenRevision > existingAgentSeenRevision);
      const unchanged =
        existing !== undefined &&
        !pendingRevisionAdvances &&
        existing.deliveryAttemptId === command.deliveryAttemptId &&
        !emailRecordReplaces(existing.emailStatus, command.emailStatus);
      const nextInitialDraft = existing?.initialDraft ?? command.initialDraft ?? existing?.draft;
      const nextLastAgentDraft =
        command.lastAgentDraft ?? existing?.lastAgentDraft ?? nextInitialDraft;
      const nextDraftRevision = pendingRevisionAdvances
        ? candidateDraftRevision
        : Math.max(candidateDraftRevision, existingDraftRevision);
      const nextAgentSeenRevision = pendingRevisionAdvances
        ? candidateAgentSeenRevision
        : Math.max(candidateAgentSeenRevision, existingAgentSeenRevision);
      const nextLastEditedBy = command.lastEditedBy ?? existing?.lastEditedBy;
      const nextDraft =
        pendingRevisionAdvances && candidateDraftRevision === existingDraftRevision
          ? existing.draft
          : command.draft;
      const retainByStorageId = new Map<
        string,
        NonNullable<(typeof nextDraft)["attachments"]>[number]
      >();
      if (pending) {
        for (const list of [
          existing?.retainedAttachments,
          existing?.draft.attachments,
          nextDraft.attachments,
        ]) {
          if (!list) continue;
          for (const att of list) {
            const storageId =
              att.source.kind === "uploaded"
                ? att.source.attachmentId
                : att.source.stagedAttachmentId;
            if (storageId === undefined || storageId.startsWith("pending-")) continue;
            retainByStorageId.set(storageId, att);
          }
        }
      }
      const nextRetainedAttachments = pending
        ? Array.from(retainByStorageId.values())
        : command.emailStatus === "cancelled"
          ? (existing?.retainedAttachments ?? [])
          : [];
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.emailStatus === "sent"
                ? "completed"
                : "cancelled",
            title: nextDraft.subject || "Email",
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "email_request",
            accounts: command.accounts,
            draft: nextDraft,
            ...(nextInitialDraft === undefined ? {} : { initialDraft: nextInitialDraft }),
            ...(nextLastAgentDraft === undefined ? {} : { lastAgentDraft: nextLastAgentDraft }),
            ...(nextRetainedAttachments.length > 0
              ? { retainedAttachments: nextRetainedAttachments }
              : {}),
            draftRevision: nextDraftRevision,
            agentSeenRevision: nextAgentSeenRevision,
            ...(nextLastEditedBy === undefined ? {} : { lastEditedBy: nextLastEditedBy }),
            emailStatus: command.emailStatus,
            ...(command.deliveryAttemptId === undefined
              ? {}
              : { deliveryAttemptId: command.deliveryAttemptId }),
            ...(command.rejectedRecipients === undefined
              ? {}
              : { rejectedRecipients: command.rejectedRecipients }),
            ...(command.edited === undefined ? {} : { edited: command.edited }),
          };
      if (
        !unchanged &&
        command.emailStatus === "sent" &&
        (projection.thread.snoozedEventListeners?.length ?? 0) > 0
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            snoozedAt: null,
            snoozedEventListeners: [],
            updatedAt: now,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:thread.snooze.cancel`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "thread.snooze.cancel" as const, reason: "manual_message" as const },
          },
        ]);
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
      // The agent drafted without waiting, so the answer reaches it as a
      // notification: it starts a turn, or follows the one running. Only the
      // answer that closes the card wakes it, and never a closed thread.
      if (
        command.wake === undefined ||
        unchanged ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        return;
      }
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: command.wake.messageId,
          text: command.wake.text,
          notification: command.wake.notification,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /** Records or updates the card for a feedback report the user asked the agent to send. */
  const dispatchFeedbackRequestRecord = Effect.fn("orchestrationV2.dispatch.feedbackRequestRecord")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "feedback_request.record" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(
          command.threadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: ["feedback_request"], messageRoles: [] },
        )
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const fail = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (
        existing !== undefined &&
        (existing.type !== "feedback_request" || existing.runId !== command.runId)
      ) {
        return yield* fail(
          `Turn item ${command.turnItemId} is not a feedback report of run ${command.runId}.`,
        );
      }
      // A decided card stays decided, so a late close cannot reopen or relabel it.
      if (existing !== undefined && existing.feedbackStatus !== "pending") return;
      if (existing !== undefined && command.feedbackStatus === "pending") return;
      if (run === undefined) return yield* fail(`Run ${command.runId} does not exist.`);
      // Only a new card must sit on the run's current root. A steering restart can replace the
      // root before the user answers, and the answer must still close the card.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* fail(`Node ${command.nodeId} is not the root of run ${command.runId}.`);
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const pending = command.feedbackStatus === "pending";
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        ...(nodeId === null ? {} : { nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: command.turnItemId,
          threadId: command.threadId,
          runId: command.runId,
          nodeId,
          providerThreadId: existing?.providerThreadId ?? run.providerThreadId,
          providerTurnId:
            existing === undefined
              ? (providerTurnForRun(projection, run)?.id ?? null)
              : existing.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
          status: pending
            ? "waiting"
            : command.feedbackStatus === "sent"
              ? "completed"
              : "cancelled",
          title: "Feedback for the T3 team",
          startedAt: existing?.startedAt ?? now,
          completedAt: pending ? null : now,
          updatedAt: now,
          type: "feedback_request",
          preview: command.preview,
          // An answered card keeps only what was sent, so its answer drops the unsent text.
          ...(command.conversationTrace === undefined
            ? {}
            : { conversationTrace: command.conversationTrace }),
          feedbackStatus: command.feedbackStatus,
        },
      });
    },
  );

  /**
   * Records or updates the card for a link an agent asked the user to make.
   * The pairing code goes straight to the link and never through orchestration.
   */
  const dispatchLinkRequestRecord = Effect.fn("orchestrationV2.dispatch.linkRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "link_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "link_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a link request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Link request ${command.turnItemId} belongs to another run.`,
        });
      }
      // Only a new card needs its run's current root and a live run. An answer
      // may land long after a steer restarted the run or the run ended, and the
      // link it reports is already made.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (
        existing === undefined &&
        (!isActiveRun(run) || (yield* stopReachedRun(command, command.threadId, run.id)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not active.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      // A request is answered once, and a retry finds its card as it was
      // asked: either one records the card unchanged.
      const unchanged =
        existing !== undefined &&
        (existing.linkStatus !== "pending" || command.linkStatus === "pending");
      const pending = command.linkStatus === "pending";
      const {
        type: _type,
        commandId: _commandId,
        turnItemId: _turnItemId,
        answeringTurnItemIds,
        wake,
        ...fields
      } = command;
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            ...fields,
            id: command.turnItemId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  nodeId: existing.nodeId,
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.linkStatus === "linked"
                ? "completed"
                : command.linkStatus === "failed"
                  ? "failed"
                  : "cancelled",
            title: command.label ?? command.url ?? "Link an environment",
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "link_request",
          };
      if (
        !unchanged &&
        command.linkStatus === "linked" &&
        (projection.thread.snoozedEventListeners?.length ?? 0) > 0
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            snoozedAt: null,
            snoozedEventListeners: [],
            updatedAt: now,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:thread.snooze.cancel`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "thread.snooze.cancel" as const, reason: "manual_message" as const },
          },
        ]);
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
      // The link answers the older cards that asked for the same machine and
      // access. They end without waking anyone: the agent hears this link.
      // A card still being answered stays open for its own answer to end.
      if (!unchanged && command.linkStatus === "linked") {
        for (const item of projection.turnItems) {
          if (
            item.type !== "link_request" ||
            item.linkStatus !== "pending" ||
            item.ordinal >= turnItem.ordinal ||
            answeringTurnItemIds?.includes(item.id) === true ||
            !askedForLinkedMachine(item, command)
          ) {
            continue;
          }
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: {
              ...item,
              status: "cancelled",
              linkStatus: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
      // The agent asked without waiting, so the answer reaches it as a
      // notification: it starts a turn, or follows the one running. Only the
      // answer that closes the card wakes it, and never a closed thread.
      if (
        wake === undefined ||
        unchanged ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        return;
      }
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wake.messageId,
          text: wake.text,
          notification: { ...wake.notification, sourceRunId: run.id },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /**
   * Closes the link cards still waiting for the user. Their agent stopped
   * waiting long ago, so nobody is woken: stopping, settling or archiving the
   * thread means the user is done with it.
   */
  const closePendingLinkRequests = Effect.fn("orchestrationV2.closePendingLinkRequests")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly threadId: ThreadId;
      readonly now: DateTime.Utc;
    }) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["link_request"],
          turnItemStatuses: ["waiting"],
          messageRoles: [],
        })
        .pipe(mapDispatchError(input.command));
      for (const item of turnItems) {
        if (item.type !== "link_request" || item.linkStatus !== "pending") continue;
        yield* emit(
          input.events,
          input.command,
        )({
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            linkStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  /**
   * Closes email draft cards still waiting for the user when the thread is
   * settled or archived. Stopping a run leaves open drafts alive so the user
   * can finish typing or discard them explicitly.
   */
  const closePendingEmailRequests = Effect.fn("orchestrationV2.closePendingEmailRequests")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly threadId: ThreadId;
      readonly now: DateTime.Utc;
    }) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["email_request"],
          turnItemStatuses: ["waiting"],
          messageRoles: [],
        })
        .pipe(mapDispatchError(input.command));
      for (const item of turnItems) {
        if (
          item.type !== "email_request" ||
          item.emailStatus !== "pending" ||
          item.deliveryAttemptId !== undefined
        )
          continue;
        yield* emit(
          input.events,
          input.command,
        )({
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            emailStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  const dispatchRuntimeRequestRespond = Effect.fn("Orchestrator.dispatchRuntimeRequestRespond")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const context = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const runtimeRequest = context.request;
      if (runtimeRequest === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} was not found.`,
        });
      }
      if (runtimeRequest.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} is ${runtimeRequest.status}.`,
        });
      }
      if (runtimeRequest.responseCapability.type === "not_resumable") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: runtimeRequest.responseCapability.reason,
        });
      }
      if (
        command.feedback !== undefined &&
        (runtimeRequest.responseCapability.type !== "live" ||
          !runtimeRequest.responseCapability.supportsFeedback ||
          runtimeRequest.kind === "user_input" ||
          command.decision !== "decline" ||
          !command.feedback.trim())
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Feedback requires a live approval that supports it and a decline decision.",
        });
      }
      const providerSessionId =
        runtimeRequest.responseCapability.type === "live"
          ? runtimeRequest.responseCapability.providerSessionId
          : null;
      const providerSession = context.session;
      if (providerSessionId !== null && providerSession === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${providerSessionId} was not found.`,
        });
      }
      let answers = command.answers;
      if (runtimeRequest.kind === "user_input" && answers !== undefined) {
        const decoded = yield* decodeUserInputAnswers(answers).pipe(mapDispatchError(command));
        answers = Object.fromEntries(
          Object.entries(decoded).map(([questionId, answer]) => [
            questionId,
            typeof answer === "object" && "answers" in answer ? answer.answers : answer,
          ]),
        );
      }

      const approvalTurnItem = context.item;
      // Adapters forward answer keys verbatim, so a key that names no question is lost silently.
      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        answers !== undefined
      ) {
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        const unknownKey = Object.keys(answers).find((key) => !questionIds.has(key));
        if (unknownKey !== undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `No question has the id "${unknownKey}". Key each answer by a question id.`,
          });
        }
      }
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      const replies: string[] = [];
      if (
        runtimeRequest.responseCapability.type === "message" &&
        resolvedNodeStatus !== "cancelled"
      ) {
        if (approvalTurnItem?.type !== "user_input_request") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The question for this request was not found.",
          });
        }
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider for this project is disabled.",
          });
        }
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        if (
          !Object.entries(answers ?? {}).every(
            ([questionId, answer]) =>
              questionIds.has(questionId) || isMessageQuestionAnswer(answer),
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Answer each question before sending.",
          });
        }
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          const answered = isMessageQuestionAnswer(answer);
          // Clients send "" for a skipped optional question, such as an attachment-only answer.
          if (!answered && question.required === false) continue;
          if (!answered) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Answer each question before sending.",
            });
          }
          const text = typeof answer === "string" ? answer : answer.join(", ");
          replies.push(`${question.question}\n${text.trim()}`);
        }
        if (replies.length === 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Enter an answer before sending.",
          });
        }
      }

      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        resolvedNodeStatus === "completed"
      ) {
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          if (!isMessageQuestionAnswer(answer)) continue;
          const text = typeof answer === "string" ? answer : answer.join(", ");
          replies.push(`${question.question}\n${text.trim()}`);
        }
      }

      const now = yield* DateTime.now;
      const resolvedRequest = {
        ...runtimeRequest,
        status: "resolved" as const,
        resolvedAt: now,
        ...(command.decision === undefined ? {} : { decision: command.decision }),
        ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
        ...(answers === undefined ? {} : { answers }),
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      // A live answer already reached the agent; clients fold its record into the question card.
      // Without a stamped responder the answer stays only on the question, not as anyone's message.
      const userReply =
        command.feedback !== undefined
          ? {
              messageId: MessageId.make(`approval-feedback:${command.requestId}`),
              text: command.feedback,
              createdBy: "user" as const,
              creationSource: "server" as const,
            }
          : runtimeRequest.responseCapability.type === "live" &&
              replies.length > 0 &&
              command.createdBy !== undefined
            ? {
                messageId: MessageId.make(`async-answer:${command.requestId}`),
                text: replies.join("\n\n"),
                createdBy: command.createdBy,
                creationSource: command.creationSource ?? "server",
              }
            : undefined;
      if (userReply !== undefined) {
        const { messageId } = userReply;
        // Record the reply for every client without dispatching a prompt to the parent agent.
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            role: "user",
            text: userReply.text,
            attachments: [],
            streaming: false,
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: idAllocator.derive.userTurnItem({ messageId }),
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            providerThreadId:
              context.item?.providerThreadId ?? requestNode?.providerThreadId ?? null,
            providerTurnId: runtimeRequest.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: yield* projectionStore
              .getNextTurnItemOrdinal(command.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                ),
              ),
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: userReply.text,
            attachments: [],
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
          },
        });
      }
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
        nodeId: runtimeRequest.nodeId,
        ...(providerSession === undefined
          ? {}
          : {
              driver: providerSession.driver,
              providerInstanceId: providerSession.providerInstanceId,
            }),
        occurredAt: now,
        payload: resolvedRequest,
      });
      if (requestNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
          nodeId: requestNode.id,
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...requestNode,
            status: resolvedNodeStatus,
            completedAt: now,
          },
        });
      }

      if (approvalTurnItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
          ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...approvalTurnItem,
            ...(approvalTurnItem.type === "user_input_request" && answers !== undefined
              ? {
                  questionAnswer: {
                    requestId: command.requestId,
                    answers,
                    attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
                    questionTextById: Object.fromEntries(
                      approvalTurnItem.questions.map((question) => [
                        question.id,
                        question.question,
                      ]),
                    ),
                  },
                }
              : {}),
            status: resolvedNodeStatus,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      if (runtimeRequest.responseCapability.type === "message") {
        if (resolvedNodeStatus === "cancelled") return;
        let dispatchMode: Extract<
          OrchestrationV2Command,
          { type: "message.dispatch" }
        >["dispatchMode"] = {
          type: "queue_after_active",
        };
        const {
          run: activeRun,
          providerThread: activeProviderThread,
          providerTurn: activeProviderTurn,
        } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
          const activeSession = yield* providerSessions
            .get(activeProviderThread.providerSessionId)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
          if (
            Option.isSome(activeSession) &&
            activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
          ) {
            dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
          }
        }
        const answer = {
          type: "message.dispatch" as const,
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: MessageId.make(`async-answer:${command.requestId}`),
          text: replies.join("\n\n"),
          attachments: [],
          createdBy: "user" as const,
          creationSource: "server" as const,
          dispatchMode,
        };
        yield* dispatchMessage(answer, events, effects);
        return yield* recordSubagentFollowup(answer, events).pipe(mapDispatchError(answer));
      }
      if (providerSessionId === null) return;
      if (runtimeRequest.kind === "user_input" && resolvedNodeStatus === "completed") {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if ((thread.snoozedEventListeners?.length ?? 0) > 0) {
          yield* emitEvent({
            type: "thread.unsnoozed",
            threadId: command.threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: { ...thread, snoozedAt: null, snoozedEventListeners: [], updatedAt: now },
          });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:thread.snooze.cancel`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: { type: "thread.snooze.cancel" as const, reason: "manual_message" as const },
            },
          ]);
        }
      }
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "runtime-request.respond",
            providerSessionId,
            requestId: command.requestId,
            ...(command.decision === undefined ? {} : { decision: command.decision }),
            ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
            ...(answers === undefined ? {} : { answers }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  /**
   * Respond resolves the request before delivery, and a failed delivery cannot
   * tell whether the provider is still waiting, so the answer stays recorded and
   * the timeline shows the failure instead of a run spinning with no question.
   */
  const dispatchRuntimeRequestDeliveryFail = Effect.fn(
    "Orchestrator.dispatchRuntimeRequestDeliveryFail",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "runtime-request.delivery.fail" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    if (thread.deletedAt !== null) return;
    const node = (yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(mapDispatchError(command))).node;
    if (node === undefined) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`turn-item:runtime-request-delivery-failure:${command.requestId}`),
        threadId: command.threadId,
        runId: node.runId,
        nodeId: node.id,
        providerThreadId: node.providerThreadId,
        providerTurnId: node.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread }),
        status: "failed",
        title: "Answer delivery not confirmed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          class: "transport_error",
          message: RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
          code: null,
          retryable: null,
        },
      },
    });
  });

  const dispatchThreadUserInputDismiss = Effect.fn("Orchestrator.dispatchThreadUserInputDismiss")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (request === undefined || request.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question has already been answered.",
        });
      }
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question needs an answer. Answer it or stop the turn.",
        });
      }
      yield* dispatchRuntimeRequestRespond(
        {
          type: "runtime-request.respond",
          commandId: command.commandId,
          threadId: command.threadId,
          requestId: command.requestId,
          decision: "cancel",
        },
        events,
        effects,
      );
    },
  );

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "attempts",
        "messages",
        "providerThreads",
        "providerTurns",
        "providerSessions",
        "turnItems",
        "runtimeRequests",
        "subagents",
      ],
      // User messages measure a restart's model switch. Steering reads root and live nodes only.
      { turnItemTypes: ["user_message"], messageRoles: ["user"], omitSettledLeafNodes: true },
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active.`,
      });
    }
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.queuedRunId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.queuedRunId} is not queued.`,
      });
    }
    const queuedRootNode =
      queuedRun.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
    const queuedAttempt =
      queuedRun.activeAttemptId === null
        ? undefined
        : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (
      queuedRootNode === undefined ||
      queuedAttempt === undefined ||
      queuedMessage === undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} is missing message or execution state.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be promoted to Steer.",
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // A scheduled delivery steers on the thread's current pick, so /goal must suit that provider.
    const modelSelection = queuedRunModelSelection(projection, queuedRun);
    const parsedGoalCommand = parseGoalCommand(queuedMessage);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      targetMessage !== undefined &&
      isCompactionCommandMessage(targetMessage)
    ) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Skipped compaction to send a queued message",
        now,
      });
    }
    // Skipping compaction starts the message as its own turn; steering would join the current one.
    if (queuedRun.freshContext === true) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that starts a fresh session can't steer the current turn.",
      });
    }
    // Steering joins a turn that was not asked for this message's result, so it would be lost.
    if (queuedRun.outputSchema !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that asks for a result can't steer the current turn.",
      });
    }
    // A steered command replaces the turn's task, so promoting one only moves it first.
    if (goalCommand !== null || isSlashCommand(queuedMessage)) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const goal = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.goal;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        isLiveRun(target) &&
        goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Stopped to apply /goal",
        now,
      });
    }
    if (
      (target?.status === "preparing" ||
        target?.status === "starting" ||
        (target?.status === "running" &&
          !projection.providerTurns.some(
            (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
          ))) &&
      !(yield* stopReachedRun(command, command.threadId, target.id))
    ) {
      yield* ensureSteeringMessage(command, queuedMessage);
      const adapter = yield* providerAdapters
        .get(target.providerInstanceId)
        .pipe(mapDispatchError(command));
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      yield* commandPolicy
        .decideSteeringExecution({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: target.providerInstanceId,
          capabilities,
        })
        .pipe(mapDispatchError(command));
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, steerWhenReadyRunId: target.id },
      });
      return;
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRun,
        status: "cancelled",
        queuePosition: null,
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedAttempt,
        status: "cancelled",
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRootNode,
        status: "cancelled",
        completedAt: now,
      },
    });

    yield* dispatchSteerIntoRun({
      command,
      events,
      effects,
      projection,
      modelSelection,
      targetRunId: command.targetRunId,
      messageId: queuedMessage.id,
      text: queuedMessage.text,
      attachments: queuedMessage.attachments,
      ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
      createdBy: queuedMessage.createdBy,
      creationSource: queuedMessage.creationSource,
      ...(queuedMessage.triggerEventId === undefined
        ? {}
        : { triggerEventId: queuedMessage.triggerEventId }),
      ...(queuedMessage.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: queuedMessage.scheduledTaskId }),
      ...(queuedMessage.senderThreadId === undefined
        ? {}
        : { senderThreadId: queuedMessage.senderThreadId }),
      ...(queuedMessage.linkedSender === undefined
        ? {}
        : { linkedSender: queuedMessage.linkedSender }),
      ...(queuedMessage.idleCompaction === undefined
        ? {}
        : { idleCompaction: queuedMessage.idleCompaction }),
      forceRestart: false,
    });
  });

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      messageRoles: ["user"],
    });
    const queuedRuns = queuedRunsInDeliveryOrder(projection);
    const moving = queuedRuns.find((run) => run.id === command.runId);
    if (moving === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const movingMessage = projection.messages.find(
      (candidate) => candidate.id === moving.userMessageId,
    );
    if (
      movingMessage?.delegatedCompletion !== undefined ||
      movingMessage?.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be reordered.",
      });
    }
    const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
    if (
      command.beforeRunId !== null &&
      automaticRuns.some((run) => run.id === command.beforeRunId)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Queued messages cannot be reordered ahead of automatic completion delivery.",
      });
    }
    const reorderableRuns = queuedRuns.filter((run) => !isAutomaticCompletionRun(projection, run));
    const withoutMoving = reorderableRuns.filter((run) => run.id !== command.runId);
    const beforeIndex =
      command.beforeRunId === null
        ? withoutMoving.length
        : withoutMoving.findIndex((run) => run.id === command.beforeRunId);
    if (beforeIndex === -1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queue target ${command.beforeRunId} is not queued.`,
      });
    }
    const reordered = [
      ...automaticRuns,
      ...withoutMoving.slice(0, beforeIndex),
      moving,
      ...withoutMoving.slice(beforeIndex),
    ];
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* Effect.forEach(
      reordered,
      (run, index) =>
        Effect.gen(function* () {
          const queuePosition = index + 1;
          if (run.queuePosition === queuePosition) {
            return;
          }
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...run,
              queuePosition,
            },
          });
        }),
      { concurrency: 1 },
    );
  });

  const dispatchQueuedRunCancel = Effect.fn("Orchestrator.dispatchQueuedRunCancel")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // Settling disposes a cancelled wake's whole cohort, so a sibling's late result cannot unsettle it.
    disposes: "wake" | "cohort" = "wake",
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "messages", "nodes", "attempts", "subagents", "turnItems"],
      // Cancelling reads the queued run's own message and root node, never a settled leaf.
      {
        turnItemTypes: [],
        messageRoles: ["user"],
        messageRunIds: [command.runId],
        omitSettledLeafNodes: true,
      },
    );
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    const now = yield* DateTime.now;
    if (queuedMessage?.delegatedCompletion !== undefined) {
      yield* disposeDelegatedCompletionCohort({
        command,
        events,
        projection,
        parentRunId: queuedMessage.delegatedCompletion.parentRunId,
        disposition: "disposed",
        now,
        cancelQueuedDelivery: false,
        ...(disposes === "wake"
          ? { interruptedWakeTaskIds: queuedMessage.delegatedCompletion.taskIds }
          : {}),
      });
    }
    yield* emitQueuedRunCancellation({ command, events, projection, run: queuedRun, now });
    const emitEvent = emit(events, command);
    const guest = queuedMessage?.context?.guest;
    if (guest !== undefined) {
      const thread = guestShareAfterCancelledSend(projection.thread, guest, now);
      if (thread !== projection.thread) {
        yield* emitEvent({
          type: "thread.guest-share-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
      }
    }
  });

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"])
      .pipe(mapDispatchError(command));
    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run?.outputSchema === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not asked for a result.`,
      });
    }
    // The service picks the active run, but the run can end before this command is its turn. A
    // turn that completed without its result still owes it, and a later turn may give it.
    const owes = run.status === "completed" && run.output === undefined;
    if (!isActiveRun(run) && !owes) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is ${run.status} and takes no result.`,
      });
    }
    // A stopped run stays active until its provider settles; what it submits then is not kept.
    if (yield* stopReachedRun(command, command.threadId, run.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was stopped and takes no result.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "run.output-submitted",
      threadId: command.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        runId: run.id,
        output: { value: command.value, submittedAt: DateTime.formatIso(now) },
      },
    });
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.text.trim().length === 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.runId} cannot be edited to an empty message.`,
      });
    }
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages", "turnItems"], {
      turnItemTypes: ["user_message"],
      messageRoles: ["user"],
    });
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (queuedMessage === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} has no user message.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be edited.",
      });
    }
    // The agent text and the shown text of a guest message must stay the guest's words.
    if (queuedMessage.context?.guest !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A guest's message cannot be edited. Cancel it instead.",
      });
    }
    yield* ensureGoalCommandSupported(
      command,
      { text: command.text, attachments: command.attachments ?? queuedMessage.attachments },
      queuedRunModelSelection(projection, queuedRun).instanceId,
    );
    const editProblem =
      queuedRun.outputSchema === undefined
        ? null
        : outputRequestProblem(queuedRun.outputSchema, {
            text: command.text,
            attachments: command.attachments ?? queuedMessage.attachments,
          });
    if (editProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: editProblem,
      });
    }
    const queuedTurnItem = projection.turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === queuedMessage.id,
    );

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const editedAttachments =
      command.attachments === undefined ? {} : { attachments: command.attachments };
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: withoutGuestAttribution({
        ...queuedMessage,
        text: command.text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
        updatedAt: now,
      }),
    });
    if (queuedTurnItem !== undefined && queuedTurnItem.type === "user_message") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: withoutGuestAttribution({
          ...queuedTurnItem,
          text: command.text,
          ...editedAttachments,
          ...(command.context ? { context: command.context } : {}),
          updatedAt: now,
        }),
      });
    }
    // A command cannot steer, so an edit into one keeps it queued where it is.
    if (
      queuedRun.steerWhenReadyRunId !== undefined &&
      isSlashCommand({
        text: command.text,
        attachments: command.attachments ?? queuedMessage.attachments,
      })
    ) {
      const { steerWhenReadyRunId: _, ...queued } = queuedRun;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: queued,
      });
    }
    // Thread deletion only cleans files the thread still references.
    const keptAttachmentIds = new Set(
      (command.attachments ?? queuedMessage.attachments).map((attachment) => attachment.id),
    );
    const droppedAttachmentIds = queuedMessage.attachments
      .map((attachment) => attachment.id)
      .filter((id) => !keptAttachmentIds.has(id));
    if (droppedAttachmentIds.length > 0) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:attachment.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "attachment.cleanup",
            attachmentIds: droppedAttachmentIds,
            skipReferenced: true,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2Command,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  const preparedRunState = (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "prepared-run.release"
          | "prepared-run.progress"
          | "prepared-run.fail"
          | "prepared-run.retry";
      }
    >,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
    >,
  ) => {
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run?.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const preparationItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
        candidate.runId === command.runId &&
        candidate.type === "command_execution" &&
        candidate.input === WORKSPACE_PREPARATION_INPUT,
    );
    if (
      run?.status !== (command.type === "prepared-run.retry" ? "failed" : "preparing") ||
      attempt === undefined ||
      rootNode === undefined ||
      providerThread === undefined ||
      preparationItem === undefined
    ) {
      return null;
    }
    return { run, attempt, rootNode, providerThread, preparationItem } as const;
  };

  const dispatchPreparedRunProgress = Effect.fn("Orchestrator.dispatchPreparedRunProgress")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.progress" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          title: command.phase === "worktree" ? "Preparing worktree" : "Starting setup script",
          updatedAt: now,
        },
      });
    },
  );

  const dispatchPreparedRunRelease = Effect.fn("Orchestrator.dispatchPreparedRunRelease")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.release" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      const resolvedRuntimePolicy = yield* runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: state.run.modelSelection })
        .pipe(mapDispatchError(command));
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: command.threadId,
          runId: state.run.id,
          rootNodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          cwd: resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
          createdAt: now,
        })
        .pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.rootNode, checkpointScopeId: checkpointScope.id },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          status: "completed",
          title: "Workspace ready",
          output: "Workspace preparation completed.",
          exitCode: 0,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.run, status: "starting" },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-turn.start:${state.run.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-turn.start", runId: state.run.id },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchPreparedRunFail = Effect.fn("Orchestrator.dispatchPreparedRunFail")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.fail" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
    );
    const state = preparedRunState(command, projection);
    if (state === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not awaiting workspace preparation.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.attempt, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.rootNode, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...state.preparationItem,
        status: "failed",
        title: "Workspace preparation failed",
        output: command.failure.message,
        exitCode: 1,
        completedAt: now,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: state.providerThread.driver,
          nativeItemId: `workspace-preparation-failure:${state.run.id}`,
        }),
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerThreadId: state.providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "failed",
        title: "Workspace preparation failed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          ...command.failure,
          code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
        },
      },
    });
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.run, status: "failed", completedAt: now },
    });
  });

  const dispatchPreparedRunRetry = Effect.fn("Orchestrator.dispatchPreparedRunRetry")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      { turnItemTypes: ["command_execution", "error"], turnItemRunId: command.runId },
    );
    const state = preparedRunState(command, projection);
    const failureItem = projection.turnItems.find(
      (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        candidate.type === "error" &&
        candidate.status === "failed" &&
        candidate.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
    );
    if (
      state === null ||
      state.run.workspacePreparation === undefined ||
      failureItem === undefined ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} has no failed workspace preparation to retry.`,
      });
    }
    if (projection.runs.some((run) => run.id !== state.run.id && isActiveRun(run))) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Another run is active on this thread.",
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const scope = {
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
    };
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: { ...failureItem, status: "cancelled", updatedAt: now },
    });
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...withoutPreparationResult(state.preparationItem),
        status: "running",
        title: WORKSPACE_PREPARATION_INPUT,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...scope,
      type: "run-attempt.updated",
      payload: { ...state.attempt, status: "pending", completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, status: "pending", completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "run.updated",
      payload: { ...state.run, status: "preparing", completedAt: null },
    });
    // Messages held when this preparation failed follow the run again. A hold
    // from a later run (a stop, say) is not this failure's to release.
    const failureOwnsQueue = latestExecutedRun(projection.runs)?.id === state.run.id;
    for (const run of projection.runs) {
      if (!failureOwnsQueue || run.status !== "queued" || run.queueHeld !== true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      });
    }
  });

  // Ends each native subagent's record, its own thread's runless root turns, and the
  // subagents it started there, which a provider can record on that thread rather than its parent's.
  const endNativeSubagentTrees = Effect.fn("Orchestrator.endNativeSubagentTrees")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.background-work.settle" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly dying: ReadonlyArray<DyingNativeSubagent>;
      readonly childThreadIds: Set<ThreadId>;
      readonly now: DateTime.Utc;
    }) {
      const allocateEventId = () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        });
      const dying = [...input.dying];
      const { childThreadIds } = input;
      for (const { projection, subagent } of dying) {
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.subagentId,
          status: "interrupted",
          now: input.now,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...ended]);
        const childThreadId = subagent.childThreadId;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          childThreadIds.has(childThreadId)
        ) {
          continue;
        }
        childThreadIds.add(childThreadId);
        const child = yield* projectionStore
          .getThreadRecords(childThreadId, ["nodes", "providerTurns", "subagents", "turnItems"], {
            // Runless items are the subagent's; any run there is the user's own.
            turnItemRunIds: [null],
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            mapDispatchError(input.command),
          );
        if (child === null) continue;
        const childEnded = yield* endRunlessRootTurns({
          threadId: childThreadId,
          providerInstanceId: subagent.providerInstanceId,
          projection: child,
          status: "interrupted",
          now: input.now,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...childEnded]);
        for (const nested of child.turnItems) {
          if (nested.type === "subagent") dying.push({ projection: child, subagent: nested });
        }
        for (const nested of child.subagents) {
          if (nested.origin === "provider_native" && nested.runId === null) {
            dying.push({ projection: child, subagent: nativeSubagentRef(nested) });
          }
        }
      }
    },
  );

  const settleBackgroundWork = Effect.fn("Orchestrator.settleBackgroundWork")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "nodes" | "subagents" | "turnItems" | "providerThreads"
    >;
    readonly stoppedProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
    readonly throughRunOrdinal: number;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const runOrdinals = new Map(input.projection.runs.map((run) => [run.id, run.ordinal]));
    const childThreadIds = new Set<ThreadId>();
    const liveness = new Map<string, boolean>();
    const hasLiveSession = Effect.fn("Orchestrator.hasLiveSession")(function* (
      providerThreadId: OrchestrationV2ProviderThread["id"],
    ) {
      const known = liveness.get(providerThreadId);
      if (known !== undefined) return known;
      const sessionId = input.projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      )?.providerSessionId;
      const live =
        sessionId !== null &&
        sessionId !== undefined &&
        Option.isSome(
          yield* providerSessions.get(sessionId).pipe(Effect.orElseSucceed(() => Option.none())),
        );
      liveness.set(providerThreadId, live);
      return live;
    });
    const stillReportsBackgroundWork = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
    ) {
      if (providerThread.providerSessionId == null) return false;
      const session = yield* providerSessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(session) || session.value.hasPendingBackgroundWorkForThread === undefined) {
        return false;
      }
      return yield* session.value
        .hasPendingBackgroundWorkForThread(providerThread)
        // A failed probe cannot confirm that the work ended.
        .pipe(Effect.catchCause(() => Effect.succeed(true)));
    });
    for (const item of pendingBackgroundTurnItems({
      turnItems: input.projection.turnItems,
      runs: input.projection.runs,
    })) {
      const itemRunOrdinal = item.runId === null ? undefined : runOrdinals.get(item.runId);
      if (itemRunOrdinal !== undefined && itemRunOrdinal > input.throughRunOrdinal) continue;
      const providerThreadId = item.providerThreadId ?? null;
      if (
        providerThreadId !== null &&
        providerThreadId !== input.stoppedProviderThreadId &&
        (yield* hasLiveSession(providerThreadId))
      ) {
        continue;
      }
      const run = input.projection.runs.find((candidate) => candidate.id === item.runId);
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
        occurredAt: input.now,
        payload: {
          ...item,
          status: "interrupted",
          completedAt: input.now,
          updatedAt: input.now,
        },
      });
      if (item.type !== "subagent") continue;
      // A native subagent died with the process too.
      yield* endNativeSubagentTrees({
        command: input.command,
        events: input.events,
        dying: [{ projection: input.projection, subagent: item }],
        childThreadIds,
        now: input.now,
      });
    }
    for (const providerThread of input.projection.providerThreads) {
      if ((providerThread.pendingBackgroundTasks?.length ?? 0) === 0) continue;
      if (providerThread.id === input.stoppedProviderThreadId) {
        // A refused newer start can take ownership and reject the stopped
        // turn's roster clear. Reconcile it without hiding surviving work.
        if (yield* stillReportsBackgroundWork(providerThread)) continue;
      } else if (yield* hasLiveSession(providerThread.id)) {
        continue;
      }
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...providerThread,
          status:
            providerThread.status === "active" &&
            providerThread.lastRunOrdinal !== null &&
            providerThread.lastRunOrdinal <= input.throughRunOrdinal
              ? "idle"
              : providerThread.status,
          pendingBackgroundTasks: [],
          updatedAt: input.now,
        },
      });
    }
  });

  const runInterruptReason = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    runId: RunId,
  ) {
    const isRequest = (
      item: OrchestrationV2TurnItem,
    ): item is Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }> =>
      item.runId === runId && item.type === "run_interrupt_request";
    const pending = (yield* Ref.get(events))
      .flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []))
      .findLast(isRequest);
    if (pending !== undefined) return pending.message;
    const { turnItems } = yield* projectionStore
      .getThreadRecords(command.threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [runId],
      })
      .pipe(mapDispatchError(command));
    return turnItems.find(isRequest)?.message;
  });

  // A successful Stop may have no terminal event to ingest: the session or
  // native turn already died, or its final write failed when storage filled.
  const settleInterruptedRun = Effect.fn("Orchestrator.settleInterruptedRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "runtimeRequests"
      | "messages"
      | "turnItems"
      | "providerThreads"
    >;
    readonly providerTurn: OrchestrationV2ProviderTurn;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly now: DateTime.Utc;
  }) {
    const attempt = input.projection.attempts.find(
      (candidate) => candidate.id === input.providerTurn.runAttemptId,
    );
    const run = input.projection.runs.find((candidate) => candidate.id === attempt?.runId);
    const rootNode = input.projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    if (
      attempt === undefined ||
      run === undefined ||
      rootNode === undefined ||
      run.activeAttemptId !== attempt.id ||
      run.status !== "running" ||
      attempt.status === "pending"
    )
      return;
    const emitEvent = emit(input.events, input.command);
    const base = {
      threadId: input.command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: input.now,
    };
    if (input.providerTurn.status === "running") {
      yield* emitEvent({
        ...base,
        type: "provider-turn.updated",
        payload: {
          ...input.providerTurn,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    // An attempt that already ended keeps its status; only its run was left running.
    if (attempt.status === "running") {
      yield* emitEvent({
        ...base,
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === input.providerTurn.providerThreadId,
    );
    if (providerThread?.status === "active" && providerThread.lastRunOrdinal === run.ordinal) {
      yield* emitEvent({
        ...base,
        type: "provider-thread.updated",
        payload: { ...providerThread, status: "idle", updatedAt: input.now },
      });
    }
    for (const message of input.projection.messages) {
      if (message.runId !== run.id || !message.streaming) continue;
      yield* emitEvent({
        ...base,
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        type: "message.updated",
        payload: { ...message, streaming: false, updatedAt: input.now },
      });
    }
    const delegatedNodeIds = new Set(
      input.projection.subagents
        .filter((subagent) => subagent.origin === "app_owned")
        .map((subagent) => subagent.id),
    );
    // Callers load only tool and message items; the request cards close with the requests below.
    const requestCards = yield* projectionStore
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemTypes: ["approval_request", "user_input_request"],
        turnItemRunIds: [run.id],
        turnItemStatuses: ["waiting"],
      })
      .pipe(mapDispatchError(input.command));
    const cascaded = yield* RunExecutionService.cascadeTerminalizeRunOwnedSubagents({
      run,
      status: "interrupted",
      completedAt: input.now,
      allocateEventId: () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        }),
      open: {
        subagents: new Map(
          input.projection.subagents
            .filter((task) => task.runId === run.id && task.origin !== "app_owned")
            .map((task) => [task.id, task]),
        ),
        nodes: new Map(
          input.projection.nodes
            .filter((node) => node.runId === run.id && !delegatedNodeIds.has(node.id))
            .map((node) => [node.id, node]),
        ),
        turnItems: new Map(),
        childTurnItems: new Map(
          [
            ...input.projection.turnItems.filter(
              (item) =>
                item.runId === run.id &&
                (item.type === "assistant_message" || item.type === "reasoning"),
            ),
            ...requestCards.turnItems,
          ].map((item) => [item.id, item]),
        ),
        linkedChildThreadIds: new Set([run.threadId]),
      },
    }).pipe(mapDispatchError(input.command));
    yield* Ref.update(input.events, (events) => [...events, ...cascaded]);
    for (const request of input.projection.runtimeRequests) {
      if (
        request.status !== "pending" ||
        !input.projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id)
      )
        continue;
      yield* emitEvent({
        ...base,
        nodeId: request.nodeId,
        type: "runtime-request.updated",
        payload: {
          ...request,
          status: "cancelled",
          resolvedAt: input.now,
          responseCapability: { type: "not_resumable", reason: "The run was interrupted." },
        },
      });
    }
    if (providerThread !== undefined) {
      yield* emitEvent({
        ...base,
        type: "turn-item.updated",
        payload: makeInterruptResultTurnItem({
          idAllocator,
          run,
          rootNode,
          providerThread,
          reason:
            (input.command.type === "thread.background-work.settle"
              ? input.command.reason
              : undefined) ?? (yield* runInterruptReason(input.command, input.events, run.id)),
          completedAt: input.now,
        }),
      });
    }
    const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } = run;
    yield* emitEvent({
      ...base,
      type: "run.updated",
      payload: {
        ...runWithoutDelegatedCompletion,
        status: "interrupted",
        completedAt: input.now,
      },
    });
    const scopeId = rootNode.checkpointScopeId;
    if (scopeId !== null) {
      yield* Ref.update(input.effects, (effects) => [
        ...effects,
        {
          id: `effect:checkpoint.capture:${run.id}`,
          commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
          threadId: input.command.threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    // A provider that never sent a terminal event may never answer its steers either.
    // Retire them with the interrupted run so its checkpoint and the next send can start.
    return {
      effectTypes: ["provider-turn.steer"],
      reason: `Run ${run.id} was interrupted during steer delivery.`,
    } as const;
  });

  /** Late tool calls and restart continuations must not outlive Stop. */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  /** Mirrors the stall sweep's exclusion: a subagent of a settled, archived or deleted parent. */
  const delegatedParentAbandoned = (
    command: OrchestrationV2ServerCommand,
    thread: Pick<OrchestrationV2AppThread, "lineage">,
  ) => {
    const parentThreadId = thread.lineage.parentThreadId;
    if (thread.lineage.relationshipToParent !== "subagent" || parentThreadId === null) {
      return Effect.succeed(false);
    }
    return projectionStore.getThread(parentThreadId).pipe(
      Effect.map(
        (parent) =>
          parent.settledOverride === "settled" ||
          parent.archivedAt !== null ||
          parent.deletedAt !== null,
      ),
      mapDispatchError(command),
    );
  };

  const markStoppedRun = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "thread.metadata.update" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null || run.providerThreadId === null) return;
    const pendingItems = (yield* Ref.get(events)).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    if (
      pendingItems.some((item) => item.runId === run.id && item.type === "run_interrupt_request") ||
      (yield* stopReachedRun(command, thread.id, run.id))
    ) {
      return;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
        threadId: thread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread, turnItems: pendingItems }),
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message:
          (command.type === "thread.metadata.update" ? undefined : command.reason) ??
          RunExecutionService.USER_STOP_REASON,
      },
    });
  });

  const holdStoppedThread = Effect.fn("Orchestrator.holdStoppedThread")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
    readonly cohortRunIds: ReadonlyArray<RunId>;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const { runs, subagents } = input.projection;
    let { thread } = input.projection;
    const hadAwaitedOrSnoozed =
      (thread.awaitedEventListeners?.length ?? 0) > 0 ||
      (thread.awaitedEventListenerIds?.length ?? 0) > 0 ||
      (thread.snoozedEventListeners?.length ?? 0) > 0;
    if (hadAwaitedOrSnoozed) {
      thread = {
        ...thread,
        awaitedEventListeners: [],
        awaitedEventListenerIds: [],
        snoozedEventListeners: [],
        updatedAt: input.now,
      };
    }
    // A Stop ends the overload retry too; the mark it leaves on the run is what says so.
    const queuedRuns = runs.filter((run) => run.status === "queued");
    const queuedMessages =
      queuedRuns.length === 0
        ? []
        : (yield* projectionStore
            .getThreadRecords(thread.id, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: thread.id, cause }),
              ),
            )).messages;
    const bufferedMessageIds = new Set(
      queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
    );
    for (const run of runs) {
      // A resumed queue can have a lower ordinal than a pending continuation source.
      // Stop must reach those sources even when interrupting the resumed run succeeds.
      if (
        (run.status === "cancelled" ||
          (run.status === "failed" && run.restartContinuationOfRunId !== undefined)) &&
        (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))
      ) {
        yield* markStoppedRun({ ...input, thread, run });
      }
      if (run.status !== "queued") continue;
      if (bufferedMessageIds.has(run.userMessageId)) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: input.command.commandId,
            threadId: thread.id,
            runId: run.id,
          },
          input.events,
        );
        continue;
      }
      if (run.queueHeld === true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
        payload: { ...run, queueHeld: true },
      });
    }
    const pullRequests = thread.pullRequests ?? [];
    const hadPullRequestWatch = pullRequests.some((link) => link.watch !== undefined);
    if (hadPullRequestWatch) {
      thread = {
        ...thread,
        pullRequests: pullRequests.map((link) => withPullRequestWatch(link, undefined)),
      };
      yield* emitEvent({
        type: "thread.pull-request-synced",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: input.now,
        payload: thread,
      });
    }
    const hadThreadWatches = (thread.threadWatches?.length ?? 0) > 0;
    if (hadThreadWatches) {
      thread = { ...thread, threadWatches: [] };
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    if (
      hadAwaitedOrSnoozed ||
      hadPullRequestWatch ||
      hadThreadWatches ||
      (yield* Ref.get(input.events)).length > 0
    ) {
      yield* emitEvent({
        type: "thread.stopped",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    const cohortRunIds = new Set(input.cohortRunIds);
    for (const run of runs) {
      if (
        run.delegatedCompletion?.delivery != null ||
        run.delegatedCompletion?.cohortPending === true
      ) {
        cohortRunIds.add(run.id);
      }
    }
    for (const task of subagents) {
      const delivery = task.completionDelivery?.state;
      if (
        task.origin === "app_owned" &&
        task.runId !== null &&
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed"
      ) {
        cohortRunIds.add(task.runId);
      }
    }
    // Each disposal reads the events the ones before it wrote.
    for (const parentRunId of cohortRunIds) {
      yield* disposeDelegatedCompletionCohort({
        command: input.command,
        events: input.events,
        projection: yield* getProjectionWithPendingEvents(thread.id, input.events),
        parentRunId,
        disposition: "stopped",
        now: input.now,
      });
    }
    yield* closePendingLinkRequests({ ...input, threadId: thread.id });
  });

  const dispatchInterruptUnresponsive = Effect.fn("Orchestrator.dispatchInterruptUnresponsive")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.interrupt.unresponsive" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { providerTurn } = yield* projectionStore
        .getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        })
        .pipe(mapDispatchError(command));
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const run = runs.find(
        (candidate) =>
          providerTurn !== undefined && candidate.activeAttemptId === providerTurn.runAttemptId,
      );
      // A settled run still counts: Stop may have targeted its background work.
      if (run === undefined) return;
      const { turnItems } = yield* projectionStore
        .getThreadRecords(command.threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
          turnItemRunIds: [run.id],
        })
        .pipe(mapDispatchError(command));
      // A provider that stopped late already wrote the result; it needs no Force stop.
      if (turnItems.some((item) => item.type === "run_interrupt_result")) return;
      const request = turnItems.find((item) => item.type === "run_interrupt_request");
      if (request?.type !== "run_interrupt_request" || request.unresponsiveAt !== undefined) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...request, unresponsiveAt: now, updatedAt: now },
      });
    },
  );

  const dispatchBackgroundWorkSettle = Effect.fn("Orchestrator.dispatchBackgroundWorkSettle")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.background-work.settle" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const [projection, stopped] = yield* Effect.all([
        projectionStore.getThreadRecords(
          command.threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "subagents",
            "runtimeRequests",
            "turnItems",
            "providerThreads",
          ],
          {
            turnItemTypes: [
              "command_execution",
              "dynamic_tool",
              "subagent",
              "assistant_message",
              "reasoning",
            ],
            turnItemStatuses: ["pending", "running", "waiting"],
          },
        ),
        projectionStore.getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        }),
      ]).pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
      if (command.subagent !== undefined) {
        const outcome = command.subagent.outcome;
        const subagent = projection.subagents.find((task) => task.id === command.subagent?.id);
        if (
          subagent?.origin !== "provider_native" ||
          !["pending", "running", "waiting"].includes(subagent.status) ||
          (subagent.startedAt !== null &&
            DateTime.toEpochMillis(subagent.startedAt) >
              DateTime.toEpochMillis(command.subagent.stoppedAt))
        )
          return;
        const now = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({
            threadId: command.threadId,
            commandId: command.commandId,
          });
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.id,
          result: outcome.result,
          status: outcome.status,
          completedAt: outcome.completedAt,
          now,
          emitted: yield* Ref.get(events),
          allocateEventId,
        }).pipe(mapDispatchError(command));
        yield* Ref.update(events, (current) => [...current, ...ended]);
        if (subagent.childThreadId !== null) {
          const child = yield* projectionStore
            .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
              turnItemRunIds: [null],
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              mapDispatchError(command),
            );
          if (child !== null) {
            const childEnded = yield* endRunlessRootTurns({
              threadId: subagent.childThreadId,
              providerInstanceId: subagent.providerInstanceId,
              projection: child,
              status: outcome.status,
              completedAt: outcome.completedAt,
              now,
              emitted: yield* Ref.get(events),
              allocateEventId,
            }).pipe(mapDispatchError(command));
            yield* Ref.update(events, (current) => [...current, ...childEnded]);
          }
        }
        return;
      }
      const stoppedRunId = projection.attempts.find(
        (attempt) => attempt.id === stopped.providerTurn?.runAttemptId,
      )?.runId;
      const stoppedRun = projection.runs.find((run) => run.id === stoppedRunId);
      if (
        stoppedRun === undefined ||
        (["preparing", "starting", "running"].includes(stoppedRun.status) &&
          stoppedRun.activeAttemptId !== stopped.providerTurn?.runAttemptId)
      )
        return;
      const now = yield* DateTime.now;
      let cancellation;
      if (stopped.providerTurn !== undefined && stoppedRun.status === "running") {
        const output = yield* projectionStore
          .getThreadRecords(command.threadId, ["messages"], {
            messageRunIds: [stoppedRun.id],
            messageRoles: ["assistant"],
          })
          .pipe(mapDispatchError(command));
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, messages: output.messages },
          providerTurn: stopped.providerTurn,
          events,
          effects,
          now,
        });
      }
      // A new turn may have started since Stop; its work is not this Stop's.
      if (
        projection.runs.some(
          (run) =>
            run.id !== stoppedRun.id &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return;
      }
      yield* settleBackgroundWork({
        command,
        events,
        projection,
        stoppedProviderThreadId: command.providerThreadId,
        throughRunOrdinal: stoppedRun.ordinal,
        now,
      });
      return cancellation;
    },
  );

  const dispatchSubagentStop = Effect.fn("Orchestrator.dispatchSubagentStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, [
      "runs",
      "subagents",
      "providerThreads",
      "providerTurns",
    ]);
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const subagent = projection.subagents.find((candidate) => candidate.id === command.subagentId);
    // User Stop cancels app-owned tasks with no bound child run unless they are the child's
    // original task, regardless of other child work. Bound runs keep their settlement path
    // because results may still arrive; the client's next child stop interrupts the run.
    // Rewrite ended tasks so clients with stale copies see them end.
    if (
      subagent?.origin === "app_owned" &&
      subagent.childThreadId !== null &&
      subagent.runId === command.runId
    ) {
      const childThreadId = subagent.childThreadId;
      const child = yield* projectionStore.getThreadRecords(childThreadId, ["runs"]).pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
      const active = isOrchestrationV2WorkActive(subagent.status);
      if (
        active &&
        child !== null &&
        ((child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === subagent.id) ||
          child.runs.some((run) => run.delegatedTaskId === subagent.id))
      )
        return;
      const records = yield* loadProjectionForCommand(command, ["nodes", "turnItems"], {
        turnItemTypes: ["subagent"],
        turnItemRunIds: [subagent.runId],
        omitSettledLeafNodes: true,
      });
      const now = yield* DateTime.now;
      return yield* writeAppOwnedTask({
        command,
        events,
        task: active ? cancelledAppOwnedTask(subagent, now) : subagent,
        nodes: records.nodes,
        turnItems: records.turnItems,
        now,
      });
    }
    if (
      subagent === undefined ||
      subagent.runId !== command.runId ||
      subagent.origin !== "provider_native" ||
      subagent.driver !== "claudeAgent" ||
      subagent.nativeTaskRef?.strength !== "strong" ||
      subagent.nativeTaskRef.nativeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent cannot be stopped on this run.",
      });
    }
    if (!["pending", "running", "waiting"].includes(subagent.status)) return;
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const providerTurn = projection.providerTurns.findLast(
      (candidate) => candidate.providerThreadId === providerThread?.id,
    );
    if (
      providerThread?.providerSessionId == null ||
      providerTurn === undefined ||
      providerThread.driver !== subagent.driver ||
      providerThread.providerInstanceId !== subagent.providerInstanceId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent has no owning provider session.",
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const nativeTaskId = subagent.nativeTaskRef.nativeId;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: subagent.id,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
      payload: { ...subagent, updatedAt: now },
    });
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:subagent.stop:${subagent.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          subagent: { id: subagent.id, nativeTaskId },
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
    return;
  });

  const dispatchRunInterrupt = Effect.fn("Orchestrator.dispatchRunInterrupt")(function* (
    command: RunInterruptCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "providerThreads",
        "providerTurns",
        "messages",
        "attempts",
        "turnItems",
        "subagents",
        "runtimeRequests",
      ],
      // Thread-wide, like the Waiting strip: a settled thread's background
      // work can belong to an earlier run than the one Stop targets.
      {
        turnItemTypes: [
          "command_execution",
          "dynamic_tool",
          "subagent",
          "assistant_message",
          "reasoning",
        ],
        turnItemStatuses: ["pending", "running", "waiting"],
        // Stop reads root nodes and ends open ones; a settled leaf has nothing left to end.
        omitSettledLeafNodes: true,
      },
    );
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const rootNode =
      run?.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread =
      run?.providerThreadId === null
        ? undefined
        : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
    const hasBackgroundWork =
      run?.id === projection.runs.findLast((candidate) => candidate.status !== "queued")?.id &&
      derivePendingBackgroundWork({
        latestRun: run,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0;
    // A failed start has no provider turn. Background work still belongs
    // to the provider thread, so Stop reaches its latest accepted turn.
    const providerTurn =
      projection.providerTurns.findLast(
        (candidate) =>
          candidate.runAttemptId === run?.activeAttemptId &&
          (run?.status === "running" || candidate.status === "running" || hasBackgroundWork),
      ) ??
      (hasBackgroundWork
        ? projection.providerTurns.findLast(
            (candidate) => candidate.providerThreadId === run?.providerThreadId,
          )
        : undefined);
    if (run === undefined || rootNode === undefined || providerThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const now = yield* DateTime.now;
    const completionMessage = projection.messages.find(
      (candidate) => candidate.id === run.userMessageId,
    );
    const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
    const stopRemainingWork = () =>
      command.holdQueue === true
        ? holdStoppedThread({
            command,
            events,
            projection,
            cohortRunIds: [completionCohortRunId],
            now,
          })
        : Effect.gen(function* () {
            for (const parentRunId of new Set([completionCohortRunId, run.id])) {
              yield* disposeDelegatedCompletionCohort({
                command,
                events,
                projection: yield* getProjectionWithPendingEvents(command.threadId, events),
                parentRunId,
                disposition: "stopped",
                now,
                ...(parentRunId !== run.id && completionMessage?.delegatedCompletion !== undefined
                  ? { interruptedWakeTaskIds: completionMessage.delegatedCompletion.taskIds }
                  : {}),
              });
            }
          });

    const emitEvent = emit(events, command);
    const interruptRequestItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.runSignalTurnItem({
        runId: run.id,
        signal: "interrupt-request",
      }),
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(projection),
      status: "completed",
      title: "Interrupt requested",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "run_interrupt_request",
      message: command.reason ?? RunExecutionService.USER_STOP_REASON,
    };

    const otherProviderInterrupts: Array<PendingOrchestrationEffectV2> = [];
    if (hasBackgroundWork || command.holdQueue === true) {
      const runOrdinals = new Map(
        projection.runs.map((candidate) => [candidate.id, candidate.ordinal]),
      );
      const runOrdinalOf = (item: (typeof projection.turnItems)[number]) =>
        item.runId === null ? -1 : (runOrdinals.get(item.runId) ?? -1);
      // Interrupt each provider thread at its latest pending turn so settlement covers all its work.
      // Use the item's provider turn: native subagent items name the child thread but the parent turn,
      // and interrupting the parent turn reaches the subagent.
      const latestTurnByProviderThread = new Map<
        OrchestrationV2ProviderThread["id"],
        { readonly turn: (typeof projection.providerTurns)[number]; readonly runOrdinal: number }
      >();
      for (const item of pendingBackgroundTurnItems({
        turnItems: projection.turnItems,
        runs: projection.runs,
      })) {
        const turn = projection.providerTurns.find(
          (candidate) => candidate.id === item.providerTurnId,
        );
        if (turn === undefined || turn.providerThreadId === providerThread.id) continue;
        const runOrdinal = runOrdinalOf(item);
        const latest = latestTurnByProviderThread.get(turn.providerThreadId);
        if (latest === undefined || runOrdinal > latest.runOrdinal) {
          latestTurnByProviderThread.set(turn.providerThreadId, { turn, runOrdinal });
        }
      }
      for (const { turn } of latestTurnByProviderThread.values()) {
        const owner = projection.providerThreads.find(
          (candidate) => candidate.id === turn.providerThreadId,
        );
        if (owner === undefined || owner.providerSessionId === null) continue;
        const ownerSession = yield* providerSessions
          .get(owner.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(ownerSession)) continue;
        otherProviderInterrupts.push({
          id: `effect:${command.commandId}:provider-turn.interrupt:${turn.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: owner.providerSessionId,
            providerThreadId: owner.id,
            providerTurnId: turn.id,
          },
        });
      }
    }

    if (
      providerTurn === undefined &&
      (run.status === "preparing" || run.status === "starting" || run.status === "running")
    ) {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (attempt === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no active attempt to interrupt.`,
        });
      }
      const interruptResultItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({
          runId: run.id,
          signal: "interrupt-result",
        }),
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: interruptRequestItem.id,
        ordinal: interruptRequestItem.ordinal + 1,
        status: "interrupted",
        title: "Interrupted",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_result",
        message: "Run interrupted before provider start",
      };
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptResultItem,
      });
      const preparationItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
          candidate.runId === run.id &&
          candidate.type === "command_execution" &&
          candidate.input === WORKSPACE_PREPARATION_INPUT &&
          candidate.status === "running",
      );
      if (preparationItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "interrupted",
            title: "Workspace preparation interrupted",
            output: command.reason ?? "Interrupted before provider start",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...attempt, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...rootNode, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "interrupted", completedAt: now },
      });
      // Stop cancels a pending restart, so it must end the turn that restart could not stop.
      const supersededTurn = projection.providerTurns.findLast(
        (candidate) =>
          candidate.status === "running" &&
          projection.attempts.some(
            (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
          ),
      );
      const supersededOwner =
        supersededTurn === undefined
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === supersededTurn.providerThreadId,
            );
      if (
        supersededTurn !== undefined &&
        supersededOwner !== undefined &&
        supersededOwner.providerSessionId !== null &&
        Option.isSome(
          yield* providerSessions
            .get(supersededOwner.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        )
      ) {
        const id = `effect:${command.commandId}:provider-turn.interrupt:${supersededTurn.id}`;
        if (!otherProviderInterrupts.some((effect) => effect.id === id)) {
          otherProviderInterrupts.push({
            id,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: supersededOwner.providerSessionId,
              providerThreadId: supersededOwner.id,
              providerTurnId: supersededTurn.id,
            },
          });
        }
      }
      yield* stopRemainingWork();
      const scopeId = rootNode.checkpointScopeId;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        ...otherProviderInterrupts,
        ...(scopeId === null
          ? []
          : [
              {
                id: `effect:checkpoint.capture:${run.id}`,
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId: command.threadId,
                request: { type: "checkpoint.capture", runId: run.id, scopeId },
              } satisfies PendingOrchestrationEffectV2,
            ]),
      ]);
      return {
        effectTypes: ["provider-turn.start", "provider-turn.restart"],
        reason: `Run ${run.id} was interrupted before its provider turn started.`,
      } satisfies {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
    }

    if (providerTurn === undefined) {
      // Force stop picked this run before it settled; one that ended meanwhile has nothing to stop.
      if (
        command.allowAlreadySettled === true &&
        !hasBackgroundWork &&
        !isActiveRun(run) &&
        run.status !== "queued"
      ) {
        return;
      }
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const sessionOption =
      providerThread.providerSessionId === null
        ? Option.none()
        : yield* providerSessions.get(providerThread.providerSessionId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: command.commandId,
                  providerInstanceId: run.providerInstanceId,
                  cause,
                }),
            ),
          );
    if (Option.isNone(sessionOption)) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* stopRemainingWork();
      const cancellation = yield* settleInterruptedRun({
        command,
        projection,
        providerTurn,
        events,
        effects,
        now,
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection,
        stoppedProviderThreadId: providerThread.id,
        throughRunOrdinal: run.ordinal,
        now,
      });
      yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
      return cancellation;
    }
    if (providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Provider thread ${providerThread.id} has no active provider session.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    yield* mapDispatchError(command)(
      commandPolicy.ensureInterrupt({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: run.providerInstanceId,
        capabilities: sessionOption.value.providerSession.capabilities,
      }),
    );

    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: interruptRequestItem,
    });
    yield* stopRemainingWork();
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:provider-turn.interrupt:${providerTurn.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
        },
      } satisfies PendingOrchestrationEffectV2,
      ...otherProviderInterrupts,
    ]);
    return undefined;
  });

  /** Writes a parent's app-owned task, and sets its node and turn items to the task's status. */
  const writeAppOwnedTask = Effect.fn("Orchestrator.writeAppOwnedTask")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "subagent.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly task: OrchestrationV2Subagent;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly now: DateTime.Utc;
  }) {
    const { command, task, now } = input;
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.threadId,
      nodeId: task.id,
      occurredAt: now,
      payload: task,
    });
    const node = input.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined)
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        nodeId: node.id,
        occurredAt: now,
        payload: { ...node, status: task.status, completedAt: task.completedAt },
      });
    for (const item of input.turnItems) {
      if (item.type !== "subagent" || item.subagentId !== task.id) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        nodeId: task.id,
        occurredAt: now,
        payload: { ...item, status: task.status, completedAt: task.completedAt, updatedAt: now },
      });
    }
  });

  const cancelIdleOrphans = Effect.fn("Orchestrator.cancelIdleOrphans")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents" | "turnItems">;
    }) {
      const { command, events, projection } = input;
      const pending = yield* Ref.get(events);
      const children = new Map<
        ThreadId,
        ProjectionRecords<"runs" | "providerThreads" | "runtimeRequests" | "turnItems"> | null
      >();
      const idleChildren = new Map<ThreadId, boolean>();
      let nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
      for (const recorded of projection.subagents) {
        const updated = pending.findLast(
          (event) => event.type === "subagent.updated" && event.payload.id === recorded.id,
        );
        const task = updated?.type === "subagent.updated" ? updated.payload : recorded;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        const childThreadId = task.childThreadId;
        const child = children.has(childThreadId)
          ? (children.get(childThreadId) ?? null)
          : yield* projectionStore
              .getThreadRecords(
                childThreadId,
                ["runs", "providerThreads", "runtimeRequests", "turnItems"],
                {
                  turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              )
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                }),
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
                ),
              );
        children.set(childThreadId, child);
        if (child === null) continue;
        if (
          child.thread.lineage.parentThreadId !== command.threadId ||
          child.thread.lineage.relationshipToParent !== "subagent" ||
          (child.thread.forkedFrom?.type === "node" &&
            child.thread.forkedFrom.nodeId === task.id) ||
          child.runs.some((run) => run.delegatedTaskId === task.id)
        )
          continue;
        const idle =
          idleChildren.get(task.childThreadId) ??
          (!child.runs.some((run) => run.status === "queued" || isActiveRun(run)) &&
            !child.providerThreads.some(
              (thread) =>
                thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
            ) &&
            !child.runtimeRequests.some((request) => request.status === "pending") &&
            child.turnItems.length === 0 &&
            Option.isNone(yield* Effect.findFirst(child.runs, awaitsRestartContinuation)));
        idleChildren.set(task.childThreadId, idle);
        if (!idle) continue;
        // Stop can cancel an idle orphan without guessing which completed run owned its result.
        const now = yield* DateTime.now;
        nodes ??= (yield* projectionStore.getThreadRecords(command.threadId, ["nodes"])).nodes;
        yield* writeAppOwnedTask({
          command,
          events,
          task: cancelledAppOwnedTask(task, now),
          nodes,
          turnItems: projection.turnItems,
          now,
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isOrchestratorProjectionError(cause)
            ? cause
            : new OrchestratorProjectionError({ threadId: input.command.threadId, cause }),
        ),
      ),
  );

  /** Puts a queued command first and, given a target, stops the run in its way. */
  const stopRunForQueuedCommand = Effect.fn("Orchestrator.stopRunForQueuedCommand")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;
      readonly queuedRunId: RunId;
      readonly targetRunId: RunId | undefined;
      readonly reason: string;
      readonly now: DateTime.Utc;
    }) {
      const { command, events, effects, projection, now, targetRunId } = input;
      const others = queuedRunsInDeliveryOrder(projection).filter(
        (run) => run.id !== input.queuedRunId && !isAutomaticCompletionRun(projection, run),
      );
      for (const [index, run] of others.entries()) {
        const queuePosition = index + 2;
        if (run.queuePosition === queuePosition) continue;
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queuePosition },
        });
      }
      if (targetRunId === undefined) return undefined;
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: targetRunId,
            reason: input.reason,
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      // The queued command then waits for the turn to end.
      if (Exit.isFailure(interrupted)) {
        yield* Effect.logWarning("queued command could not stop the running turn", {
          threadId: command.threadId,
          runId: targetRunId,
          cause: interrupted.cause,
        });
        return undefined;
      }
      const written = yield* Ref.get(interruptEvents);
      const enqueued = yield* Ref.get(interruptEffects);
      yield* Ref.update(events, (existing) => [...existing, ...written]);
      yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
      // Like Stop: a run stopped before its provider started also abandons that start.
      return interrupted.value;
    },
  );

  const dispatchThreadStop = Effect.fn("Orchestrator.dispatchThreadStop")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "providerThreads", "turnItems", "subagents"], {
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (projection.thread.deletedAt !== null) return undefined;
    // Queued after the interrupt, since a thread's effects run in order.
    const stopDelegatedTasks =
      command.stopDelegatedTasks === false ||
      !projection.subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          (task.childThreadId !== null || task.remoteChild !== undefined),
      )
        ? Effect.void
        : Ref.update(effects, (existing) => [...existing, delegatedTasksStopEffect(command)]);
    const latestRun = projection.runs.findLast((run) => run.status !== "queued");
    const target =
      projection.runs.findLast(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      ) ??
      (derivePendingBackgroundWork({
        latestRun,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0
        ? latestRun
        : undefined);
    if (target !== undefined) {
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: target.id,
            holdQueue: true,
            ...(command.reason === undefined ? {} : { reason: command.reason }),
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      if (Exit.isSuccess(interrupted)) {
        const written = yield* Ref.get(interruptEvents);
        const enqueued = yield* Ref.get(interruptEffects);
        yield* Ref.update(events, (existing) => [...existing, ...written]);
        yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
        yield* cancelIdleOrphans({ command, events, projection });
        yield* stopDelegatedTasks;
        return interrupted.value;
      }
      yield* Effect.logWarning("thread.stop could not interrupt the running turn", {
        threadId: command.threadId,
        runId: target.id,
        cause: interrupted.cause,
      });
    }
    const now = yield* DateTime.now;
    // Record that Stop reached the turn it could not interrupt and the thread's last executed
    // run, so a late tool call from their agent starts nothing.
    const executed = latestExecutedRun(projection.runs);
    const reached = new Map<RunId, OrchestrationV2Run>();
    if (target !== undefined) reached.set(target.id, target);
    if (executed !== null && !hasLiveRun({ runs: [executed] })) reached.set(executed.id, executed);
    for (const run of reached.values()) {
      yield* markStoppedRun({ command, events, thread: projection.thread, run, now });
    }
    // Record and item are written together, so an active record without a live item lost its end.
    const staleNative = (target === undefined ? projection.subagents : []).filter(
      (subagent) =>
        subagent.origin === "provider_native" &&
        subagent.runId !== null &&
        isOrchestrationV2WorkActive(subagent.status) &&
        !projection.turnItems.some(
          (item) => item.type === "subagent" && item.subagentId === subagent.id,
        ),
    );
    if (staleNative.length > 0) {
      const { nodes } = yield* projectionStore
        .getThreadRecords(command.threadId, ["nodes"])
        .pipe(mapDispatchError(command));
      const threadProjection = {
        nodes,
        subagents: projection.subagents,
        turnItems: projection.turnItems,
      };
      yield* endNativeSubagentTrees({
        command,
        events,
        dying: staleNative.map((subagent) => ({
          projection: threadProjection,
          subagent: nativeSubagentRef(subagent),
        })),
        childThreadIds: new Set(),
        now,
      });
    }
    yield* holdStoppedThread({ command, events, projection, cohortRunIds: [], now });
    yield* cancelIdleOrphans({ command, events, projection });
    yield* stopDelegatedTasks;
    return undefined;
  });

  const dispatchCheckpointRollback = Effect.fn("Orchestrator.dispatchCheckpointRollback")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "checkpoint.rollback" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["providerThreads", "checkpoints", "checkpointScopes", "runs", "providerTurns", "attempts"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      if (projection.thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is deleted.`,
        });
      }
      if (projection.thread.archivedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is archived.`,
        });
      }
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "No active provider thread exists for rollback.",
        });
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no provider session.`,
        });
      }

      const modelSelection = projection.thread.modelSelection;
      const capabilities = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(command)(
        commandPolicy.ensureRollback({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
        }),
      );

      const targetCheckpoint = projection.checkpoints.find(
        (candidate) => candidate.id === command.checkpointId,
      );
      if (targetCheckpoint === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} was not found.`,
        });
      }
      const worktreePath = projection.thread.worktreePath;
      const taskFolder =
        command.restoreFiles === false || worktreePath === null
          ? null
          : yield* taskFolderStore.findContaining(worktreePath).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      // A task folder's linked project folder has no snapshot; its repositories can still restore.
      const restoresRepositories =
        taskFolder !== null &&
        !taskFolder.projectIsWorktree &&
        projection.checkpointScopes.some(
          (scope) =>
            typeof scope.repositoryPath === "string" &&
            repositoryRewindCheckpoint(
              projection.checkpoints.filter((candidate) => candidate.scopeId === scope.id),
              targetCheckpoint.appRunOrdinal ?? 0,
            ) !== null,
        );
      // Missing or failed snapshots otherwise support conversation rewind only.
      if (
        targetCheckpoint.status !== "ready" &&
        !(targetCheckpoint.status === "error" && command.restoreFiles === false) &&
        !(
          targetCheckpoint.status === "missing" &&
          (command.restoreFiles === false || restoresRepositories)
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} is ${targetCheckpoint.status} and cannot be restored.`,
        });
      }
      const targetScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === targetCheckpoint.scopeId,
      );
      if (targetScope === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint scope ${targetCheckpoint.scopeId} was not found.`,
        });
      }
      if (targetScope.id !== command.scopeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to scope ${targetScope.id}, not ${command.scopeId}.`,
        });
      }
      // A repository's checkpoints follow the thread's; they are not a place to rewind to.
      if (typeof targetScope.repositoryPath === "string") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to a tracked repository; roll back to the thread's own checkpoint instead.`,
        });
      }
      if (command.restoreFiles !== false) {
        const isolated = yield* isCheckpointRestoreIsolated(
          projection.thread,
          targetScope,
          taskFolder,
          {
            projects,
            path,
            fileSystem,
            projections: projectionStore,
          },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (!isolated)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: SHARED_WORKSPACE_RESTORE_MESSAGE,
          });
      }

      const targetOrdinal = targetCheckpoint.appRunOrdinal ?? 0;
      if (targetOrdinal > 0) {
        const targetRun = projection.runs.find((run) => run.ordinal === targetOrdinal);
        const targetProviderTurn =
          targetRun === undefined ? undefined : providerTurnForRun(projection, targetRun);
        if (
          targetRun === undefined ||
          targetRun.status === "rolled_back" ||
          targetProviderTurn === undefined
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back to checkpoint ${targetCheckpoint.id}: its provider turn is unavailable.`,
          });
        }
        if (targetProviderTurn.providerThreadId !== providerThread.id) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back provider thread ${providerThread.id} to checkpoint ${targetCheckpoint.id}: target provider turn ${targetProviderTurn.id} belongs to provider thread ${targetProviderTurn.providerThreadId}.`,
          });
        }
      }

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          rollbackRequestId: command.commandId,
          rollbackFailure: null,
          rollbackUnrestored: null,
          updatedAt: now,
        },
      });
      yield* emit(
        events,
        command,
      )({
        type: "checkpoint.rollback-requested",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          scopeId: targetScope.id,
          checkpointId: targetCheckpoint.id,
          requestedAt: now,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-thread.rollback:${providerThread.id}:${targetCheckpoint.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-thread.rollback",
            ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
            providerThreadId: providerThread.id,
            checkpointId: targetCheckpoint.id,
            scopeId: targetScope.id,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchCheckpointRollbackFail = Effect.fn("Orchestrator.dispatchCheckpointRollbackFail")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "checkpoint.rollback.fail" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      if (thread.rollbackRequestId !== command.requestId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Rollback ${command.requestId} is no longer the thread's current rollback.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          rollbackFailure: { requestId: command.requestId, message: command.message },
          updatedAt: now,
        },
      });
    },
  );

  /**
   * Thread lineage and fork origin are immutable, so this
   * is safe to read without holding either thread's dispatch lock.
   */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(`effect:restart-continuation:${run.id}`)
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  const childAwaitsFollowUp = (
    child: Pick<DelegatedChildControls, "turnItems">,
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) => {
    // A background task can settle before the terminal reaction has queued an unread steer.
    // The same snapshot must show either the pending steer or its follow-up run.
    if (child.turnItems.some((item) => item.runId === resultRun.id && isUnreadSteer(item))) {
      return Effect.succeed(true);
    }
    return Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));
  };

  const claimCohortDelivery = Effect.fnUntraced(function* (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "messages" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run;
    readonly cohort: OrchestrationV2DelegatedCompletionCohort | undefined;
    readonly claimedSiblings: ReadonlyArray<OrchestrationV2Subagent>;
    readonly claimedTaskIds: ReadonlyArray<NodeId>;
    readonly keepCohortPending: boolean;
    readonly markCohortPendingOnRunningWake: boolean;
    readonly now: DateTime.Utc;
  }) {
    const delivery = input.cohort?.delivery ?? null;
    const deliveryRun = completionDeliveryRun(input.parentProjection, delivery);
    if (delivery !== null) {
      if (deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery.messageId) {
        const taskIds = Array.from(new Set([...delivery.taskIds, ...input.claimedTaskIds]));
        const message = completionDeliveryMessage(input.parentProjection, delivery);
        return {
          deferredToRunningWake: false as const,
          claimedSiblings: input.claimedSiblings,
          parentRun: {
            ...input.parentRun,
            delegatedCompletion: withCohortPending(
              { ...input.cohort!, delivery: { ...delivery, taskIds } },
              input.keepCohortPending,
            ),
          },
          message:
            message === undefined
              ? undefined
              : {
                  ...message,
                  text: delegatedCompletionWakeDetail(taskIds, input.parentProjection.subagents),
                  delegatedCompletion: {
                    parentRunId: input.parentRun.id,
                    generation: delivery.generation,
                    taskIds,
                  },
                  updatedAt: input.now,
                },
          offer: false,
        };
      }
      if (deliveryRun !== undefined) {
        return {
          deferredToRunningWake: true as const,
          claimedSiblings: [] as ReadonlyArray<OrchestrationV2Subagent>,
          parentRun:
            input.markCohortPendingOnRunningWake && input.cohort?.cohortPending !== true
              ? {
                  ...input.parentRun,
                  delegatedCompletion: withCohortPending(input.cohort!, true),
                }
              : undefined,
          message: undefined,
          offer: false,
        };
      }
      const taskIds = Array.from(new Set([...delivery.taskIds, ...input.claimedTaskIds]));
      return {
        deferredToRunningWake: false as const,
        claimedSiblings: input.claimedSiblings,
        parentRun: {
          ...input.parentRun,
          delegatedCompletion: withCohortPending(
            { ...input.cohort!, delivery: { ...delivery, taskIds } },
            input.keepCohortPending,
          ),
        },
        message: undefined,
        offer: true,
      };
    }
    const generation = input.cohort?.nextGeneration ?? 1;
    const messageId = yield* mapDelegatedCompletionError(
      idAllocator.allocate.message({
        threadId: input.parentRun.threadId,
        ordinal:
          (yield* mapDelegatedCompletionError(
            projectionStore.getMessageCount(input.parentRun.threadId),
          )) + 1,
      }),
    );
    return {
      deferredToRunningWake: false as const,
      claimedSiblings: input.claimedSiblings,
      parentRun: {
        ...input.parentRun,
        delegatedCompletion: withCohortPending(
          {
            ...input.cohort,
            disposition: "open" as const,
            nextGeneration: generation + 1,
            delivery: {
              generation,
              messageId,
              taskIds: Array.from(new Set(input.claimedTaskIds)),
            },
          },
          input.keepCohortPending,
        ),
      },
      message: undefined,
      offer: true,
    };
  });

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "messages" | "runs" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) {
    const taskDelivery = input.updatedTask.completionDelivery;
    const cohort = input.parentRun?.delegatedCompletion;
    const projectedSubagents = input.parentProjection.subagents.map((candidate) =>
      candidate.id === input.updatedTask.id ? input.updatedTask : candidate,
    );
    if (
      taskDelivery?.state === "acknowledged" ||
      taskDelivery?.state === "delivered" ||
      taskDelivery?.state === "disposed"
    ) {
      if (
        taskDelivery.state === "disposed" &&
        input.updatedTask.wakePolicy === "cohort" &&
        input.parentRun !== undefined &&
        input.parentProjection.thread.archivedAt === null &&
        input.parentProjection.thread.deletedAt === null &&
        (cohort === undefined || cohort.disposition === "open") &&
        !cohortBlocked(projectedSubagents, input.parentRun, input.updatedTask.id)
      ) {
        const waitingSiblings = pendingCohortSiblings(
          projectedSubagents,
          input.parentRun.id,
          input.updatedTask.id,
        );
        if (waitingSiblings.length > 0) {
          const claimed = yield* claimCohortDelivery({
            parentProjection: { ...input.parentProjection, subagents: projectedSubagents },
            parentRun: input.parentRun,
            cohort,
            claimedSiblings: waitingSiblings.map((sibling) => ({
              ...sibling,
              completionDelivery: { state: "claimed" as const, observedByRunId: null },
              updatedAt: input.now,
            })),
            claimedTaskIds: waitingSiblings.map((sibling) => sibling.id),
            keepCohortPending: false,
            markCohortPendingOnRunningWake: true,
            now: input.now,
          });
          return { task: input.updatedTask, ...claimed };
        }
      }
      if (
        taskDelivery.state === "disposed" &&
        input.updatedTask.wakePolicy === "cohort" &&
        input.parentRun !== undefined &&
        cohort?.cohortPending === true &&
        cohort.disposition === "open" &&
        pendingCohortSiblings(projectedSubagents, input.parentRun.id, input.updatedTask.id)
          .length === 0
      ) {
        return {
          task: input.updatedTask,
          claimedSiblings: [] as ReadonlyArray<OrchestrationV2Subagent>,
          parentRun: {
            ...input.parentRun,
            delegatedCompletion: withCohortPending(cohort, false),
          },
          message: undefined,
          offer: false,
        };
      }
      return {
        task: input.updatedTask,
        claimedSiblings: [] as ReadonlyArray<OrchestrationV2Subagent>,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    if (
      input.parentRun === undefined ||
      input.parentProjection.thread.archivedAt !== null ||
      input.parentProjection.thread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: { state: "disposed" as const, observedByRunId: null },
        },
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    const parentIsLive = hasLiveRun({ runs: [input.parentRun] });
    // settled_only relies on a blocking wait that ends with the spawning turn; later results need another delivery path.
    if ((input.task.completionWake ?? "settled_only") === "settled_only" && parentIsLive) {
      return {
        task: input.updatedTask,
        claimedSiblings: [] as ReadonlyArray<OrchestrationV2Subagent>,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }

    const isCohortBlocked = cohortBlocked(
      projectedSubagents,
      input.parentRun,
      input.updatedTask.id,
    );
    // Cohort wake policy holds completion wakes while the spawning turn or any cohort sibling is active.
    if (input.updatedTask.wakePolicy === "cohort" && isCohortBlocked) {
      const nextCohort = withCohortPending(
        cohort ?? { disposition: "open" as const, nextGeneration: 1, delivery: null },
        true,
      );
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: { state: "pending" as const, observedByRunId: null },
        },
        claimedSiblings: [] as ReadonlyArray<OrchestrationV2Subagent>,
        parentRun:
          cohort?.cohortPending === true
            ? undefined
            : { ...input.parentRun, delegatedCompletion: nextCohort },
        message: undefined,
        offer: false,
      };
    }

    const pendingSiblings = isCohortBlocked
      ? []
      : pendingCohortSiblings(projectedSubagents, input.parentRun.id, input.updatedTask.id);
    const claimed = yield* claimCohortDelivery({
      parentProjection: { ...input.parentProjection, subagents: projectedSubagents },
      parentRun: input.parentRun,
      cohort,
      claimedSiblings: pendingSiblings.map((sibling) => ({
        ...sibling,
        completionDelivery: { state: "claimed" as const, observedByRunId: null },
        updatedAt: input.now,
      })),
      claimedTaskIds: [...pendingSiblings.map((sibling) => sibling.id), input.task.id],
      keepCohortPending: isCohortBlocked && cohort?.cohortPending === true,
      markCohortPendingOnRunningWake: input.updatedTask.wakePolicy === "cohort",
      now: input.now,
    });
    return {
      task: {
        ...input.updatedTask,
        completionDelivery: {
          state: claimed.deferredToRunningWake ? ("pending" as const) : ("claimed" as const),
          observedByRunId: null,
        },
      },
      claimedSiblings: claimed.claimedSiblings,
      parentRun: claimed.parentRun,
      message: claimed.message,
      offer: claimed.offer,
    };
  });

  // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
  // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
            taskId,
          ]);
          // Unawaited background tasks still allow a result but die with the process; the idle
          // timer keeps their process pinned.
          if (
            progress.state !== "result_available" ||
            stalledRun(child.runs, child.turnItems) !== null ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // Shared processes unload their threads themselves; only a per-thread process lingers.
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            // A native subagent that Claude resumed for its own finished background task is in
            // no roster; closing now kills it mid-turn. The idle timer releases the process later.
            if (yield* sessionHasBackgroundWork(session, child.providerThreads)) continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason: "Delegated task finished.",
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads", "turnItems"],
      {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
        turnItemTypes: ["user_message", "error", "run_interrupt_request"],
      },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (childThreadId: ThreadId, taskIds: ReadonlyArray<NodeId>) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      const controls: DelegatedChildControls = yield* withHeldMessages(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      );
      const progress = delegatedTaskProgress(controls);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* withHeldMessages(yield* readAllDelegatedChildControls(childThreadId));
        return { controls: all, progress: delegatedTaskProgress(all) };
      }
      return { controls, progress };
    },
  );

  /**
   * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
   * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
   */
  const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: {
        readonly settledContinuationOf?: RunId;
        readonly syncRunId?: RunId;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const childRun =
        taskRuns.length === 0
          ? options.task.id === forkedFrom.nodeId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(taskRuns);
      if (childRun === undefined) return;
      let outcome = runOutcome(childRun);
      // A stalled child's failure is not the task's answer: its retry still owes one.
      if (stalledRun(childControls.runs, childControls.turnItems)?.id === childRun.id) return;
      let terminalStatus = delegatedTaskTerminalStatus(outcome);
      if (terminalStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        const task = options.task;
        const status: OrchestrationV2Subagent["status"] =
          childRun.status === "queued"
            ? childRun.queueHeld === true
              ? "idle"
              : "pending"
            : childRun.status === "waiting"
              ? "waiting"
              : "running";
        if (task.result !== null || task.status === status) return;
        const parent = yield* projectionStore.getThreadRecords(
          childControls.thread.lineage.parentThreadId,
          ["nodes", "turnItems"],
          { nodeIds: [task.id], turnItemNodeIds: [task.id], turnItemTypes: ["subagent"] },
        );
        const now = yield* DateTime.now;
        const scope = {
          threadId: parent.thread.id,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
        };
        const node = parent.nodes.find((row) => row.id === task.id);
        const item = parent.turnItems.find(
          (row) => row.type === "subagent" && row.subagentId === task.id,
        );
        yield* writeSystemEvents([
          {
            ...scope,
            type: "subagent.updated",
            payload: { ...task, status, completedAt: null, updatedAt: now },
          },
          ...(node === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "node.updated" as const,
                  payload: { ...node, status, completedAt: null },
                },
              ]),
          ...(item === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: { ...item, status, completedAt: null, updatedAt: now },
                },
              ]),
        ]);
        return;
      }
      // A follow-up ends with the work it awaits, as the original task does. A cancelled task
      // does not wait for the background work its cancel is stopping.
      if (
        delegatedTaskAwaitsWork(
          taskRuns,
          options.task.cancelledRunId === undefined
            ? childControls
            : { subagents: childControls.subagents, providerThreads: [] },
        )
      )
        return;
      if (
        yield* childAwaitsFollowUp(
          childControls,
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
        )
      ) {
        return;
      }

      // A run queued behind the report can end the task without saying anything.
      const reportFrom = { ...childRun, status: outcome };
      let reportRuns = delegatedTaskReportRuns(childControls, reportFrom);
      if (!reportRunsRead(childControls, reportFrom, reportRuns)) {
        reportRuns = delegatedTaskReportRuns(
          yield* readAllDelegatedChildControls(childThreadId),
          reportFrom,
        );
      }
      const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems", "providerTurns", "attempts"],
        {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
          providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
            (run) => run.activeAttemptId ?? [],
          ),
          attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
        },
      );
      // A steered run's attempt can point at a provider turn that another attempt started.
      const attemptTurnId = childResult.attempts[0]?.providerTurnId;
      const steeredTurns =
        attemptTurnId == null ||
        childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
          ? []
          : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
              providerTurnIds: [attemptTurnId],
            })).providerTurns;
      const childProjection = {
        ...childControls,
        runs: reportRuns,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
        providerTurns: [...childResult.providerTurns, ...steeredTurns],
        attempts: childResult.attempts,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      // The task's node and turn item share its id.
      const parentTask = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "nodes", "turnItems"],
        {
          subagentIds: [options.task.id],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (task === undefined) {
        return;
      }
      // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
      // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
      // provider turn and interrupted nothing.
      const cancelled = task.cancelledRunId === childRun.id;
      const stopped =
        task.completionDelivery?.state === "disposed" &&
        childResult.turnItems.some(
          (item) =>
            item.runId === childRun.id &&
            item.type === "run_interrupt_request" &&
            item.providerTurnId !== null,
        );
      if ((cancelled || stopped) && terminalStatus === "completed")
        outcome = terminalStatus = "interrupted";
      // Every result the child sent is among its own transfers, far fewer than the parent's.
      const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
        "contextTransfers",
      ]);
      const existingResultTransfer = childTransfers.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      // Overlapping follow-ups can settle from one merged wake run, so another task's result from
      // that run does not settle an open follow-up.
      if (
        existingResultTransfer !== undefined &&
        (task.id === forkedFrom.nodeId || task.completedAt !== null)
      ) {
        return;
      }

      const now = yield* DateTime.now;
      const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        parentThreadId,
        task,
      );
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const { failure: _prevFailure, ...baseTask } = task;
      const updatedTask: OrchestrationV2Subagent = {
        ...baseTask,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        result: result.text,
        ...(terminalStatus === "failed" && result.failure !== null
          ? { failure: result.failure }
          : {}),
        completedAt: now,
        updatedAt: now,
        // The cancelling parent gets no wake, and the task records the run it settled from.
        ...(cancelled
          ? {
              cancelledRunId: childRun.id,
              completionDelivery: { state: "disposed" as const, observedByRunId: null },
            }
          : {}),
      };
      const completionPlan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        task,
        updatedTask,
        now,
      });
      const resultTransferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      const completionEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...delegatedCompletionPlanEvents(
          parentThreadId,
          completionPlan,
          parentProjection.thread.providerInstanceId,
          now,
        ),
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: result.text,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          type: "context-transfer.created",
          threadId: parentThreadId,
          ...(parentRun === undefined ? {} : { runId: parentRun.id }),
          providerInstanceId: childRun.providerInstanceId,
          occurredAt: now,
          payload: resultTransfer,
        },
      ];
      yield* writeSystemEvents(completionEvents, [], { updateDelegatedCompletionOnly: true });
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
      }
    },
  );

  // A waiting run has ended its turn, so its task waits only on the work it left.
  const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
    delegatedTaskProgress({
      ...child,
      runs: child.runs.map((run) =>
        run.status === "waiting" ? { ...run, status: "completed" as const } : run,
      ),
    });

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const forkedFrom = child.thread.forkedFrom;
    if (
      child.thread.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    )
      return;
    // Each task of this child names it, so the parent's other tasks stay unread.
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const resultSent = child.contextTransfers.some(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === childThreadId &&
        transfer.targetThreadId === parentThreadId,
    );
    const openTasks = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === childThreadId &&
        !(task.result !== null && resultSent),
    );
    const { controls: childControls, progress } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map((task) => task.id),
    );
    // An overloaded child is retried rather than failed, and a Stop leaves it an ordinary
    // failure, so only `stalledRun` decides whether its retry still owes an answer.
    if (stalledRun(childControls.runs, childControls.turnItems) !== null) return;
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    for (const task of openTasks) {
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = task.cancelledRunId !== undefined;
      if (
        task.id === forkedFrom.nodeId &&
        (cancelled ? cancelAwaitsWork : progress.state !== "result_available")
      )
        continue;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        task,
        ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultTask?.cancelledRunId !== undefined && resultTask.cancelledRunId === resultRun?.id;
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsFollowUp(
        childControls,
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(childThreadId, [
      "runtimeRequests",
    ]);
    const pendingQuestions = runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind === "user_input" &&
        request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"]);
    const resultRunIds = new Set<RunId>();
    let run: OrchestrationV2Run | undefined = resultRun;
    while (run !== undefined && !resultRunIds.has(run.id)) {
      resultRunIds.add(run.id);
      const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
      run =
        previousRunId === undefined
          ? undefined
          : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
            (yield* projectionStore.getRun(childThreadId, previousRunId)));
    }
    for (const request of pendingQuestions) {
      if (
        nodes.some(
          (node) =>
            node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
        )
      ) {
        yield* dispatchWithReceipt({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
          threadId: childThreadId,
          requestId: request.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to dismiss task question", {
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
    }
  });

  /** Writes settled task states and, when no wake is outstanding, reserves one for tasks still pending. */
  const settleDelegatedCompletionTasks = Effect.fn("Orchestrator.settleDelegatedCompletionTasks")(
    function* (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
      readonly parentRun: OrchestrationV2Run;
      readonly cohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]>;
      readonly nextTaskStates: ReadonlyMap<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >;
      readonly now: DateTime.Utc;
      readonly leadingEvents?: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
    }) {
      const { projection, parentRun, cohort, now } = input;
      const threadId = projection.thread.id;
      const nextTaskStates = new Map(input.nextTaskStates);
      const pendingTaskIds = projection.subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            task.runId === parentRun.id &&
            isTerminalDelegatedTaskStatus(task.status) &&
            (task.completionDelivery?.state === "pending" ||
              nextTaskStates.get(task.id)?.state === "pending"),
        )
        .map((task) => task.id);
      const canReserveFollowUp =
        cohort.delivery == null &&
        cohort.disposition === "open" &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null &&
        pendingTaskIds.length > 0;
      const nextDelivery = canReserveFollowUp
        ? {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(
                    projectionStore.getMessageCount(projection.thread.id),
                  )) + 1,
              }),
            ),
            taskIds: pendingTaskIds,
          }
        : null;
      if (nextDelivery !== null) {
        for (const taskId of pendingTaskIds) {
          nextTaskStates.set(taskId, {
            state: "claimed",
            observedByRunId: null,
          });
        }
      }
      const updatedParentRun: OrchestrationV2Run = {
        ...parentRun,
        delegatedCompletion: {
          ...cohort,
          nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
          delivery: nextDelivery ?? cohort.delivery,
        },
      };
      const taskEvents = projection.subagents.flatMap((task) => {
        const completionDelivery = nextTaskStates.get(task.id);
        if (completionDelivery === undefined) {
          return [];
        }
        return [
          {
            type: "subagent.updated" as const,
            threadId,
            ...(task.runId === null ? {} : { runId: task.runId }),
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: {
              ...task,
              completionDelivery,
              updatedAt: now,
            },
          },
        ];
      });
      yield* writeSystemEvents([
        ...(input.leadingEvents ?? []),
        ...taskEvents,
        {
          type: "run.updated",
          threadId,
          runId: updatedParentRun.id,
          ...(updatedParentRun.rootNodeId === null ? {} : { nodeId: updatedParentRun.rootNodeId }),
          providerInstanceId: updatedParentRun.providerInstanceId,
          occurredAt: now,
          payload: updatedParentRun,
        },
      ]);
      if (nextDelivery !== null) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
    },
  );

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (
    threadId: ThreadId,
    runId: RunId,
    preloadedMessage?: OrchestrationV2ConversationMessage | null,
  ) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message =
      preloadedMessage !== undefined
        ? (preloadedMessage ?? undefined)
        : yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    const deliveryMessage =
      deliveryRun === undefined
        ? undefined
        : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
    const messageOwnership = deliveryMessage?.delegatedCompletion;
    if (deliveryRun === undefined || messageOwnership === undefined) {
      return;
    }
    const parentRun = projection.runs.find(
      (candidate) => candidate.id === messageOwnership.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined ||
      delivery.messageId !== deliveryRun.userMessageId ||
      delivery.generation !== messageOwnership.generation
    ) {
      return;
    }

    const now = yield* DateTime.now;
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        task.runId !== parentRun.id ||
        !delivery.taskIds.includes(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      nextTaskStates.set(task.id, {
        state: deliveryRun.status === "cancelled" ? "pending" : "delivered",
        observedByRunId: null,
      });
    }
    const pendingTasks = projection.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.runId === parentRun.id &&
        isTerminalDelegatedTaskStatus(task.status) &&
        (task.completionDelivery?.state === "pending" ||
          nextTaskStates.get(task.id)?.state === "pending"),
    );
    const cohortIsBlocked = cohortBlocked(projection.subagents, parentRun);
    const pendingTaskIds = pendingTasks
      .filter((task) => !cohortIsBlocked || task.wakePolicy !== "cohort")
      .map((task) => task.id);
    const canContinueCohort =
      cohort.disposition === "open" &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null;
    const stillHasPendingCohort =
      canContinueCohort &&
      cohortIsBlocked &&
      pendingTasks.some((task) => task.wakePolicy === "cohort");
    const canReserveFollowUp = canContinueCohort && pendingTaskIds.length > 0;
    const nextDelivery = canReserveFollowUp
      ? {
          generation: cohort.nextGeneration,
          messageId: yield* mapDelegatedCompletionError(
            idAllocator.allocate.message({
              threadId,
              ordinal:
                (yield* mapDelegatedCompletionError(
                  projectionStore.getMessageCount(projection.thread.id),
                )) + 1,
            }),
          ),
          taskIds: pendingTaskIds,
        }
      : null;
    if (nextDelivery !== null) {
      for (const taskId of pendingTaskIds) {
        nextTaskStates.set(taskId, {
          state: "claimed",
          observedByRunId: null,
        });
      }
    }
    const updatedParentRun: OrchestrationV2Run = {
      ...parentRun,
      delegatedCompletion: withCohortPending(
        {
          ...cohort,
          nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
          delivery: nextDelivery,
        },
        stillHasPendingCohort,
      ),
    };
    const taskEvents = projection.subagents.flatMap((task) => {
      const completionDelivery = nextTaskStates.get(task.id);
      if (completionDelivery === undefined) {
        return [];
      }
      return [
        {
          type: "subagent.updated" as const,
          threadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: {
            ...task,
            completionDelivery,
            updatedAt: now,
          },
        },
      ];
    });
    yield* writeSystemEvents(
      [
        ...taskEvents,
        {
          type: "run.updated",
          threadId,
          runId: updatedParentRun.id,
          ...(updatedParentRun.rootNodeId === null ? {} : { nodeId: updatedParentRun.rootNodeId }),
          providerInstanceId: updatedParentRun.providerInstanceId,
          occurredAt: now,
          payload: updatedParentRun,
        },
      ],
      [],
      { updateDelegatedCompletionOnly: true },
    );
    if (nextDelivery !== null) {
      yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
    }
  });

  /**
   * A provider can queue a steered wake and drop it unread after its tasks were accepted
   * (Claude when its process exits). Those tasks go back to pending so another wake delivers them.
   * Stop drops queued wakes on purpose and starts nothing new, as for unread user steers.
   */
  const reopenUnreadDelegatedSteers = Effect.fn("Orchestrator.reopenUnreadDelegatedSteers")(
    function* (threadId: ThreadId, runId: RunId) {
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
      });
      const delegated = messages.filter(
        (message) => message.delegatedCompletion !== undefined && message.role === "user",
      );
      if (delegated.length === 0) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending", "cancelled"],
        turnItemRunIds: [runId],
      });
      const unread = delegated.flatMap((message) => {
        const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
        const item = turnItems.find((candidate) => candidate.id === itemId);
        const ownership = message.delegatedCompletion;
        return item === undefined || ownership === undefined ? [] : [{ message, item, ownership }];
      });
      if (unread.length === 0 || (yield* projectionStore.hasRunInterruptRequest(threadId, runId)))
        return;
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          { runIds: [parentRunId], subagentRunIds: [parentRunId] },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        const cohort = parentRun?.delegatedCompletion;
        if (parentRun === undefined || cohort === undefined || cohort.disposition !== "open") {
          continue;
        }
        const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
        // An unaccepted wake is still the cohort's delivery and is offered again as it is.
        if (ofParent.some(({ message }) => cohort.delivery?.messageId === message.id)) {
          yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
        }
        const accepted = ofParent.filter(
          ({ message }) => cohort.delivery?.messageId !== message.id,
        );
        if (accepted.length === 0) continue;
        const taskIds = new Set(accepted.flatMap(({ ownership }) => ownership.taskIds));
        const nextTaskStates = new Map(
          projection.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                taskIds.has(task.id) &&
                task.completionDelivery?.state === "delivered",
            )
            .map((task) => [task.id, { state: "pending" as const, observedByRunId: null }]),
        );
        const now = yield* DateTime.now;
        // Interrupted marks a dropped wake as handed to a new one, so it is reopened only once.
        // It commits with the tasks' reset, so neither can land without the other.
        const markers = accepted.map(({ item }) => ({
          type: "turn-item.updated" as const,
          threadId,
          runId,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: parentRun.providerInstanceId,
          occurredAt: now,
          payload: { ...item, status: "interrupted" as const, completedAt: now, updatedAt: now },
        }));
        if (nextTaskStates.size === 0) {
          yield* writeSystemEvents(markers);
          continue;
        }
        yield* settleDelegatedCompletionTasks({
          projection,
          parentRun,
          cohort,
          nextTaskStates,
          now,
          leadingEvents: markers,
        });
      }
    },
  );

  /** Releases pending `wakePolicy: "cohort"` tasks once their spawning run ends and no cohort sibling remains active. */
  const releasePendingCohortDeliveries = Effect.fn("Orchestrator.releasePendingCohortDeliveries")(
    function* (threadId: ThreadId, parentRunId: RunId) {
      const {
        thread,
        runs: [parentRun],
      } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const cohort = parentRun?.delegatedCompletion;
      if (
        parentRun === undefined ||
        cohort === undefined ||
        cohort.cohortPending !== true ||
        cohort.disposition !== "open" ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        delegatedTaskTerminalStatus(parentRun.status) === null
      ) {
        return;
      }
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [parentRunId],
      });
      if (cohortBlocked(subagents, parentRun)) {
        return;
      }
      const waiting = pendingCohortSiblings(subagents, parentRun.id);
      const now = yield* DateTime.now;
      if (waiting.length === 0) {
        yield* writeSystemEvents(
          [
            {
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
              providerInstanceId: parentRun.providerInstanceId,
              occurredAt: now,
              payload: { ...parentRun, delegatedCompletion: withCohortPending(cohort, false) },
            },
          ],
          [],
          { updateDelegatedCompletionOnly: true },
        );
        return;
      }
      let deliveryMessages: ReadonlyArray<OrchestrationV2ThreadProjection["messages"][number]> = [];
      let deliveryRuns: ReadonlyArray<OrchestrationV2Run> = [parentRun];
      if (cohort.delivery !== null) {
        const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
          messageIds: [cohort.delivery.messageId],
        });
        deliveryMessages = messages;
        const deliveryRunId =
          completionDeliveryMessage({ messages }, cohort.delivery)?.runId ?? null;
        if (deliveryRunId !== null) {
          const loaded = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runIds: [deliveryRunId],
          });
          deliveryRuns = [parentRun, ...loaded.runs];
        }
      }
      const claimed = yield* claimCohortDelivery({
        parentProjection: { runs: deliveryRuns, messages: deliveryMessages, subagents },
        parentRun,
        cohort,
        claimedSiblings: waiting.map((sibling) => ({
          ...sibling,
          completionDelivery: { state: "claimed" as const, observedByRunId: null },
          updatedAt: now,
        })),
        claimedTaskIds: waiting.map((sibling) => sibling.id),
        keepCohortPending: false,
        markCohortPendingOnRunningWake: false,
        now,
      });
      if (claimed.deferredToRunningWake) return;
      yield* writeSystemEvents(
        delegatedCompletionPlanEvents(threadId, claimed, thread.providerInstanceId, now),
        [],
        { updateDelegatedCompletionOnly: true },
      );
      if (claimed.offer) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
    },
  );

  // The acceptance touches one wake, its parent run and that run's unsettled tasks; the
  // bulk of a long dispatcher thread stays unread. The reads are separate statements, not
  // one transaction: writers to the parent's runs and subagents hold the thread dispatch
  // or subagent-parent lock this command already runs under.
  const readNotificationAcceptance = Effect.fn("Orchestrator.readNotificationAcceptance")(
    function* (threadId: ThreadId, messageId: OrchestrationV2ConversationMessage["id"]) {
      const thread = yield* projectionStore.getThread(threadId);
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
        messageRoles: ["user"],
      });
      const message = messages.find((row) => row.id === messageId);
      if (message?.delegatedCompletion === undefined) {
        return { thread, runs: [], messages: [], subagents: [] };
      }
      const ownership = message.delegatedCompletion;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [ownership.parentRunId],
      });
      const parentRun = runs.find((run) => run.id === ownership.parentRunId);
      if (parentRun === undefined) {
        return { thread, runs: [], messages: [message], subagents: [] };
      }
      // No capture hold: a held run reads `waiting`, which is no more live than `completed`,
      // and the sink keeps only delegatedCompletion from the acceptance's run update.
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [parentRun.id],
        omitSettledSubagents: true,
      });
      return { thread, runs: [parentRun], messages: [message], subagents };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* readNotificationAcceptance(command.threadId, command.messageId);
    const now = yield* DateTime.now;
    // A wake whose run ended before this acceptance landed, still unread, stays undelivered
    // so it is offered again; that run's end already passed the reopen of accepted wakes.
    const hostRunId = projection.messages[0]?.runId ?? null;
    const readHost = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const hostEnded =
      hostRunId !== null &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["runs"], { runIds: [hostRunId] }),
      )).runs.some(
        (run) => run.id === hostRunId && delegatedTaskTerminalStatus(run.status) !== null,
      );
    const unreadAfterEnd =
      hostEnded &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["turnItems"], {
          turnItemRunIds: [hostRunId],
          turnItemTypes: ["notification"],
          turnItemStatuses: ["pending", "cancelled"],
        }),
      )).turnItems.some(
        (item) => item.id === idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      );
    const parentRunId = unreadAfterEnd
      ? undefined
      : yield* acceptDelegatedCompletionDelivery({
          command,
          events,
          projection,
          messageId: command.messageId,
          now,
        });
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
    return parentRunId;
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: DispatchCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly threadIds?: ReadonlyArray<ThreadId>;
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
      readonly requireNoLimitRecoveryBlockers?: boolean;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly threadIds?: ReadonlyArray<ThreadId>;
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    let requireNoLimitRecoveryBlockers = false;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.machine-import": {
        yield* dispatchThreadCreate({ ...command, type: "thread.create" }, events);
        const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
        const now = yield* DateTime.now;
        const emitEvent = emit(events, command);
        yield* emitEvent({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: { ...projection.thread, historyOrigin: "machine_handoff" },
        });
        for (const [ordinal, message] of command.context.entries()) {
          const messageId = MessageId.make(`machine:${command.commandId}:${ordinal}`);
          // Preserve verified provenance from newer snapshots; older snapshots without createdBy
          // have unknown authorship and must not be treated as verified human prompts.
          const importedCreatedBy =
            message.role === "user" ? (message.createdBy ?? "system") : "agent";
          const importedCreationSource =
            message.role === "user" ? (message.creationSource ?? "server") : "server";
          const verifiedHuman = message.role === "user" && message.createdBy === "user";
          yield* emitEvent({
            type: "message.updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId: command.threadId,
              runId: null,
              nodeId: null,
              createdBy: importedCreatedBy,
              creationSource: importedCreationSource,
              role: message.role,
              text: message.text,
              ...(verifiedHuman ? { humanAuthored: true as const } : {}),
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          });
          const base = {
            id: TurnItemId.make(`machine:${command.commandId}:${ordinal}`),
            threadId: command.threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId,
            text: message.text,
          };
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            occurredAt: now,
            payload:
              message.role === "user"
                ? {
                    ...base,
                    type: "user_message",
                    createdBy: importedCreatedBy,
                    creationSource: importedCreationSource,
                    inputIntent: "turn_start",
                    attachments: [],
                  }
                : { ...base, type: "assistant_message", streaming: false },
          });
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          (thread.awaitedEventListeners?.length ?? 0) > 0 ||
          (thread.awaitedEventListenerIds?.length ?? 0) > 0 ||
          (thread.snoozedEventListeners?.length ?? 0) > 0 ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
        const endedAt = latestExecutedRun(runs)?.completedAt;
        if (
          endedAt != null &&
          runs.some((run) => run.status === "queued") &&
          Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
            QUEUED_TURN_START_GRACE_MS
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run that may still start.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(
              deletion.threadId,
              [
                "runs",
                "attempts",
                "nodes",
                "providerTurns",
                "runtimeRequests",
                "subagents",
                "providerSessions",
              ],
              // The plan cancels only active runs' work, so pending runtime requests are enough.
              { runtimeRequestStatuses: ["pending"] },
            )
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // Checked under the thread lock: a message sent since the client looked keeps the thread.
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each side chat's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(sideChatIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // A continuation would hold off the purge, and a late title would bring text back.
          // A start still opening its session would attach it after the detach above ran.
          cancelUnsettledEffects: {
            threadIds: [command.threadId, ...sideChatIds],
            effectTypes: [
              "provider-runtime.continue",
              "thread-title.generate",
              "provider-turn.start",
              "provider-turn.restart",
              "provider-thread.rollback",
            ],
            reason: "Thread deleted.",
          },
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of sideChatIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          // Archive refuses a side chat still waiting on delegated tasks, so it stays active.
          if (command.type === "thread.archive") {
            const { subagents } = yield* projectionStore
              .getThreadRecords(threadId, ["subagents"])
              .pipe(mapDispatchError(command));
            if (hasRunningDelegatedTasks(subagents)) continue;
          }
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
          );
        }
        break;
      }
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) yield* refuseNativeSubagentMessage(command);
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "thread.guest-share.open":
      case "thread.guest-share.redeem":
      case "thread.guest-share.close":
      case "thread.guest-message.submit":
      case "thread.guest-message.dismiss":
        yield* dispatchGuestShare(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "thread.project.move":
        yield* dispatchThreadProjectMove(command, events, effects, sideChatIds);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        const guestSend =
          command.guestMessageId === undefined
            ? undefined
            : yield* emitGuestMessageSent(command, command.guestMessageId, thread, events);
        const dispatched =
          guestSend === undefined
            ? withoutGuestAttribution(command)
            : {
                ...command,
                text: guestSend.text,
                context: { version: 1 as const, records: [], guest: guestSend.guest },
              };
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        if (
          dispatched.usageLimitContinuationOfRunId !== undefined &&
          (yield* Ref.get(events)).some((event) => event.type === "run.created")
        ) {
          requireNoLimitRecoveryBlockers = true;
        }
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "turnItems", "providerSessions", "messages"],
          { turnItemTypes: ["error"], messageRoles: ["user"] },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun =
          selectedRunId === undefined
            ? undefined
            : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        if (
          usageLimitHoldsQueue(
            projection,
            nextRun === undefined
              ? projection.thread.providerInstanceId
              : queuedRunModelSelection(projection, nextRun).instanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        if (worktreeSetupPending(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        // A turn-end capture can defer the start; the selected message stays next in line.
        const messageOrder =
          selectedRun === undefined
            ? []
            : [
                selectedRun,
                ...queuedRunsInDeliveryOrder(projection).filter(
                  (run) => run.id !== selectedRun.id && !isAutomaticCompletionRun(projection, run),
                ),
              ];
        for (const run of queued) {
          const position = messageOrder.indexOf(run);
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...run,
              queueHeld: false,
              ...(position === -1 ? {} : { queuePosition: position + 1 }),
            },
          });
        }
        if (queued.length === 0) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
        }
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        cancelUnsettledEffects = yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "delegated_task.remote.complete":
        updateDelegatedCompletionOnlyRunId = yield* dispatchRemoteDelegatedTaskComplete(
          command,
          events,
        );
        break;
      case "delegated_task.remote.start":
        yield* dispatchRemoteDelegatedTaskStart(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events, effects);
        break;
      case "email_request.record":
        yield* dispatchEmailRequestRecord(command, events, effects);
        break;
      case "feedback_request.record":
        yield* dispatchFeedbackRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
      ...(requireNoLimitRecoveryBlockers ? { requireNoLimitRecoveryBlockers: true } : {}),
    };
  });

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
  ) {
    if (receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
    }
    const dispatchThreadId = commandThreadId(command);
    // Receipts only prove execution for the thread they were recorded against.
    if (receipt.threadId !== dispatchThreadId) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: receipt.threadId,
        commandThreadId: dispatchThreadId,
      });
    }
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /** `sideChatIds` are the live side chats a delete, archive, or unarchive cascades to, read under their locks. */
  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: DispatchCommand,
    sideChatIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
    options?: { readonly requireNoLimitRecoveryBlockers?: boolean },
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    // Invalidate before planning: a turn may start while this command holds the lock.
    if (
      command.type === "message.dispatch" ||
      command.type === "queued-message.promote-to-steer" ||
      command.type === "thread.delete"
    ) {
      checkedSteers.delete(command.threadId);
    }
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork and merge-back sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits behind it.
    // A restart continuation resumes the ended run, so it must not be overtaken by the queue.
    // A steer follow-up takes its place first and starts the queue after it commits. A send that
    // beats the run-end reaction places the ended run's unread steers before it starts anything.
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
    }

    const plan = yield* dispatchOnce(command, sideChatIds).pipe(
      Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          isUnobservedAcknowledgement(command) ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          command.type === "thread.interrupt.unresponsive" ||
          command.type === "thread.stop" ||
          (command.type === "run.interrupt" && command.allowAlreadySettled === true) ||
          command.type === "subagent.stop" ||
          // Closing a share again, or after it ended, is not an error.
          command.type === "thread.guest-share.close" ||
          command.type === "queued-run.reorder" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Refusals depend on modes the user can change; a recorded rejection would block the retry.
          if (
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorRuntimeModeAboveCeilingError"
          ) {
            return yield* cause;
          }
          // Resolving a turn's policy refuses the same way, from inside the decision.
          const ceiling = runtimePolicyCeilingCause(cause);
          if (ceiling !== undefined) {
            const { threadId, runtimeMode, maxRuntimeMode, organization } = ceiling;
            return yield* new OrchestratorRuntimeModeAboveCeilingError({
              commandId: command.commandId,
              threadId,
              refused: "turn",
              runtimeMode,
              maxRuntimeMode,
              organization,
            });
          }
          // The steer was already accepted. Its pending message drives recovery until
          // a follow-up commits, so a failed plan must not consume its command ID.
          if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
            return yield* cause;
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error: cause instanceof Error ? cause.message : String(cause),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          if (
            command.type === "queued-run.edit" &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }),
      ),
    );

    if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since.
      const { resultSequence, inserted } = yield* Effect.gen(function* () {
        const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
        const inserted = yield* commandReceipts.insertIfAbsent({
          commandId: command.commandId,
          threadId: commandThreadId(command),
          commandType: command.type,
          acceptedAt: yield* DateTime.now,
          resultSequence: sequence,
          status: "accepted",
          error: null,
        });
        return { resultSequence: sequence, inserted };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      if (!inserted) {
        const receipt = yield* mapDispatchError(command)(
          commandReceipts.getByCommandId(command.commandId),
        );
        if (Option.isNone(receipt)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Conflicting receipt is not a thread command receipt.",
          });
        }
        return yield* replayCommandReceipt(command, receipt.value);
      }
      return {
        sequence: resultSequence,
        storedEvents: [],
      } satisfies OrchestratorV2DispatchResult;
    }
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const requireNoLimitRecoveryBlockers =
      options?.requireNoLimitRecoveryBlockers === true ||
      plan.requireNoLimitRecoveryBlockers === true;
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: command.type,
        acceptedAt,
        events:
          cancelledTask === undefined
            ? plan.events
            : [
                ...plan.events,
                yield* makeSystemEvent({
                  type: "subagent.updated",
                  threadId: cancelledTask.threadId,
                  nodeId: cancelledTask.id,
                  occurredAt: cancelledTask.updatedAt,
                  payload: cancelledTask,
                }).pipe(mapDispatchError(command)),
              ],
        effects: plan.effects,
        ...(plan.cancelUnsettledEffects === undefined
          ? {}
          : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
        ...(requireNoLimitRecoveryBlockers ? { requireNoLimitRecoveryBlockers: true } : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

    if (committed.receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: committed.receipt.error ?? "Previously rejected.",
      });
    }
    // A concurrent command with this id for another thread can commit first,
    // under that thread's lock; its receipt is not this command's result.
    if (committed.receipt.threadId !== commandThreadId(command)) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: committed.receipt.threadId,
        commandThreadId: commandThreadId(command),
      });
    }
    // No run update follows a Stop that reaches a failed restart continuation before its retry.
    if (command.type === "thread.stop" || command.type === "run.interrupt") {
      for (const { event } of committed.storedEvents) {
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.runId !== null
        ) {
          // The provider answers outside the thread lock.
          yield* threadReactions.run(
            event.threadId,
            endRestartLoad(event.threadId, event.payload.runId),
          );
        }
      }
    }
    if (
      command.type === "queue.resume" ||
      command.type === "queued-run.start" ||
      (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: command.type !== "thread.runtime-mode.set",
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      command.type === "delegated_task.wake-policy" ||
      command.type === "delegated_task.remote.complete" ||
      command.type === "delegated_task.completion-delivery.dispose" ||
      isUnobservedAcknowledgement(command) ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }

    if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(committed.committed || committed.deferred === true ? {} : { replayed: true as const }),
    } satisfies OrchestratorV2DispatchResult;
  }, withCommandMetrics);

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  // dispatchWithReceiptEffect owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: DispatchCommand) {
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    if (
      command.type === "message.dispatch" &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active")
    ) {
      yield* ensureLaunchWorktree(command);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock =
        source === null ||
        target !== null ||
        (command.sideChat === true && source.lineage.sideChat === true);
      return yield* skipsSourceLock
        ? dispatch
        : threadDispatch.withLock(command.sourceThreadId, dispatch);
    }
    if (command.type === "thread.project.move") {
      return yield* threadDispatch.withLock(
        command.threadId,
        ownedSameProjectDescendantIds(command.threadId).pipe(
          Effect.flatMap((descendantIds) =>
            descendantIds.reduceRight(
              (locked, descendantId) => threadDispatch.withLock(descendantId, locked),
              dispatchWithReceiptEffect(command, descendantIds),
            ),
          ),
        ),
      );
    }
    if (
      command.type === "thread.delete" ||
      command.type === "thread.archive" ||
      command.type === "thread.unarchive"
    ) {
      const cascade = threadDispatch.withLock(
        command.threadId,
        liveSideChatIds(command.threadId).pipe(
          Effect.flatMap((sideChatIds) =>
            sideChatIds.reduce(
              (locked, sideChatId) => threadDispatch.withLock(sideChatId, locked),
              dispatchWithReceiptEffect(command, sideChatIds),
            ),
          ),
        ),
      );
      return yield* command.type === "thread.delete"
        ? threadDispatch.withDeletionLock(cascade)
        : cascade;
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch")
      return yield* messageIntake.withLock(
        message.threadId,
        mayStartSubagentFollowup(message)
          ? withSubagentParentLock(message.threadId, dispatch)
          : dispatch,
      );
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  // The committed child state is the recovery record (recoverDelegatedTasks).
  // Waiting on a busy parent must not block the child's next reaction or steer.
  const parentUpdates = yield* KeyedLock.makeRunner<ThreadId>();
  const parentTaskSyncRetries = yield* FiberSet.make();
  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // A failed attempt may have committed the result before offering its wake.
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });
  // The thread that sent a steer was told "steered" and moved on, so it hears when the run ended
  // without confirming it read the steer. Ids derive from the message, so a repeated reaction
  // sends one notice.
  const notifyDroppedSteerSenders = Effect.fn("Orchestrator.notifyDroppedSteerSenders")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["cancelled"],
      turnItemRunIds: [runId],
    });
    const dropped = turnItems.flatMap((item) =>
      item.type === "user_message" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
        ? [item.messageId]
        : [],
    );
    if (dropped.length === 0) return;
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: dropped,
    });
    for (const message of messages) {
      const senderThreadId = message.senderThreadId;
      if (senderThreadId === undefined || senderThreadId === threadId) continue;
      const sender = yield* projectionStore.getThreadShell(senderThreadId);
      if (sender === null || sender.archivedAt !== null) continue;
      const key = `${threadId}:${message.id}`;
      yield* dispatchWithReceipt({
        type: "message.dispatch",
        commandId: CommandId.make(`server:dropped-steer:${key}`),
        threadId: senderThreadId,
        messageId: MessageId.make(`message:dropped-steer:${key}`),
        text: `Your steer to thread ${threadId} may not have been delivered: Stop ended its turn before the agent confirmed reading it, though the agent may already have acted on it. Read that thread with t3_thread_read before you send it again with t3_thread_send: "${message.text}"`,
        notification: {
          source: { kind: "system" },
          outcome: "unknown",
          summary: "Steer delivery not confirmed",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }
  });
  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated task update for its parent", {
          ...context,
          cause,
        }).pipe(
          Effect.andThen(
            syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
              Effect.retry({ schedule: parentTaskSyncRetry }),
              Effect.delay("1 second"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to update a delegated task for its parent", {
                  ...context,
                  cause,
                }),
              ),
              FiberSet.run(parentTaskSyncRetries),
            ),
          ),
        ),
      ),
    );
  });
  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      const terminal = delegatedTaskTerminalStatus(run.status) !== null;
      if (terminal) checkedSteers.delete(threadId);
      if (terminal && !(yield* awaitsCheckpointCapture(run))) {
        if (run.restartContinuationOfRunId !== undefined) {
          // Before the parent hears of the failure: a pending continuation keeps the task open.
          const retries =
            run.status === "failed" &&
            (yield* threadDispatch
              .withLock(threadId, retryContinuationStart(threadId, run.id))
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to schedule a restart continuation retry", {
                    threadId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              ));
          // The retry takes over what the run's load kept running.
          if (!retries) yield* endRestartLoad(threadId, run.id);
        }
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            // One PK-indexed lookup reads both delivery ownership and cohortPending (even when
            // CheckpointCaptureService / RunExecutionService omit delegatedCompletion on run.updated).
            const terminalDelegation = yield* projectionStore
              .getRunTerminalDelegation(threadId, run.id)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to inspect terminal run delegation state", {
                    threadId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(null)),
                ),
              );
            if (terminalDelegation?.message?.delegatedCompletion !== undefined) {
              yield* finalizeDelegatedCompletionDelivery(
                threadId,
                run.id,
                terminalDelegation.message,
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to settle a delegated completion delivery", {
                    threadId,
                    runId: run.id,
                    cause,
                  }),
                ),
              );
            }
            if (
              terminalDelegation?.cohortPending === true ||
              (terminalDelegation === null &&
                run.delegatedCompletion?.cohortPending === true &&
                run.delegatedCompletion.disposition === "open")
            ) {
              yield* releasePendingCohortDeliveries(threadId, run.id).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to release pending cohort deliveries", {
                    threadId,
                    runId: run.id,
                    cause,
                  }),
                ),
              );
            }
            yield* reopenUnreadDelegatedSteers(threadId, run.id).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to reopen unread delegated steers", {
                  threadId,
                  runId: run.id,
                  cause,
                }),
              ),
            );
          }),
        );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? releaseUnattendedHolds(threadId, run.id)
              : Effect.void
            ).pipe(
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                startNextQueuedRun(threadId, {
                  endedRunId: run.id,
                  ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
        // Outside this thread's lock: the notice takes the sender's.
        yield* notifyDroppedSteerSenders(threadId, run.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to tell a sender its steer was dropped", { threadId, cause }),
          ),
        );
      }
      yield* parentUpdates.run(threadId, updateDelegatedParentTask(threadId, run.id));
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId: stored.event.threadId,
            sequence: stored.sequence,
            cause,
          }),
        ),
      ),
  );

  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const run = stored.event.payload;
        // Stop holds a queued run, delegated or not, which can leave the parent's task settled.
        const held = run.status === "queued" && run.queueHeld === true;
        if (String(stored.commandId).startsWith("command:runtime-reconcile:")) return held;
        return (
          held ||
          (run.delegatedTaskId !== undefined &&
            (run.status === "queued" || run.status === "starting" || run.status === "waiting")) ||
          run.status === "completed" ||
          run.status === "interrupted" ||
          run.status === "failed" ||
          run.status === "cancelled" ||
          run.status === "rolled_back"
        );
      }),
      Stream.runForEach((stored) =>
        threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
      ),
      Effect.forkScoped,
    );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running" &&
          checkedSteers.get(stored.event.threadId) !== stored.event.payload.runAttemptId,
      ),
      Stream.runForEach(
        Effect.fn("Orchestrator.deliverDeferredSteers")(
          function* (stored) {
            if (stored.event.type !== "provider-turn.updated") return;
            const threadId = stored.event.threadId;
            const turn = stored.event.payload;
            // An earlier check may have finished while this update waited for the lock.
            if (checkedSteers.get(threadId) === turn.runAttemptId) return;
            // A thread with no projection, like a nested subagent's, has no queued messages.
            const projection = yield* projectionStore
              .getThreadRecords(threadId, ["runs"], { runStatuses: ["queued", "running"] })
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
                }),
              );
            const run = projection.runs.find(
              (candidate) =>
                candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
            );
            if (run === undefined) return;
            const pending = projection.runs
              .filter(
                (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
              )
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              );
            if (pending.length === 0 && turn.runAttemptId !== null)
              checkedSteers.set(threadId, turn.runAttemptId);
            for (const queued of pending) {
              yield* dispatchWithReceiptEffect({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(
                  `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
                ),
                threadId,
                queuedRunId: queued.id,
                targetRunId: run.id,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to deliver a deferred steer", {
                    threadId,
                    runId: queued.id,
                    cause,
                  }),
                ),
              );
            }
          },
          (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to deliver deferred steering", { cause }),
          ),
          (effect, stored) => threadReactions.run(stored.event.threadId, effect),
        ),
      ),
      Effect.forkScoped,
    );

  // A child whose run ends while its background tasks or its own subagents still run has no
  // result yet. When that work settles there is no run update to finalize it, so these events
  // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
  const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();
  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "subagent.updated")
      return !isOrchestrationV2WorkActive(event.payload.status);
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
    if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
    else holdingTaskIdsByProviderThread.delete(event.payload.id);
    return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
  };
  yield* Stream.merge(
    eventSink.stream({
      afterSequence: terminalEventsAfterSequence,
      eventType: "provider-thread.updated",
    }),
    eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "subagent.updated" }),
  ).pipe(
    Stream.filter(settlesChildWork),
    Stream.runForEach(({ event: { threadId } }) =>
      // Let the child's terminal reaction requeue unread steers before reporting its result.
      threadReactions.run(
        threadId,
        parentUpdates.run(threadId, updateDelegatedParentTask(threadId)),
      ),
    ),
    Effect.forkScoped,
  );

  // Stop retrying writes a mark but no run update, so no other subscriber finalizes the child.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "turn-item.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "turn-item.updated" &&
          stored.event.payload.type === "run_interrupt_request" &&
          stored.event.payload.providerTurnId === null,
      ),
      Stream.runForEach((stored) =>
        threadReactions.run(
          stored.event.threadId,
          updateDelegatedParentTask(stored.event.threadId),
        ),
      ),
      Effect.forkScoped,
    );

  const recoverDelegatedTasks = Effect.gen(function* () {
    // Settle unread steers first. Stop can discard one without another run update to notify the parent.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to requeue an unread steer during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            Effect.gen(function* () {
              const thread = yield* projectionStore.getThreadShell(threadId);
              const parentThreadId = thread?.lineage.parentThreadId;
              if (parentThreadId === undefined || parentThreadId === null) return;
              yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover terminal app-owned subagent", {
                  childThreadId: threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
          cause,
        }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  // Only the current delivery's run can settle its cohort; revisiting historical delivery runs repeatedly reloads the thread.
                  const openDeliveryMessageIds = new Set(
                    projection.runs.flatMap((run) =>
                      run.delegatedCompletion?.delivery == null
                        ? []
                        : [run.delegatedCompletion.delivery.messageId],
                    ),
                  );
                  const terminalDeliveryRunIds = projection.runs
                    .filter(
                      (run) =>
                        delegatedTaskTerminalStatus(run.status) !== null &&
                        openDeliveryMessageIds.has(run.userMessageId),
                    )
                    .map((run) => run.id);
                  for (const runId of terminalDeliveryRunIds) {
                    yield* finalizeDelegatedCompletionDelivery(threadId, runId);
                  }
                  const refreshed =
                    terminalDeliveryRunIds.length === 0
                      ? projection
                      : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  for (const run of refreshed.runs) {
                    if (
                      run.delegatedCompletion?.cohortPending === true &&
                      run.delegatedCompletion.disposition === "open" &&
                      delegatedTaskTerminalStatus(run.status) !== null
                    ) {
                      yield* releasePendingCohortDeliveries(threadId, run.id);
                    }
                    if (
                      run.delegatedCompletion?.delivery !== null &&
                      run.delegatedCompletion !== undefined
                    ) {
                      yield* offerDelegatedCompletionDelivery(threadId, run.id);
                    }
                  }
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover delegated completion delivery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
  });

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      const child = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "turnItems"],
        {
          messageRoles: ["user"],
          turnItemTypes: ["user_message", "error", "run_interrupt_request"],
        },
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        // A stalled run is still working: its retry is the task's answer, not this failure.
        if (stalledRun(child.runs, child.turnItems)?.id === run.id) return true;
        return yield* childAwaitsFollowUp(child, runs, run);
      }
      const progress = delegatedTaskProgress(child);
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsFollowUp(child, child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const { message, cohortPending } = yield* projectionStore.getRunTerminalDelegation(
              threadId,
              completedRunId,
            );
            if (message?.delegatedCompletion !== undefined) {
              // A prior attempt may have committed the next generation before offering its wake.
              yield* offerDelegatedCompletionDelivery(
                threadId,
                message.delegatedCompletion.parentRunId,
              );
              yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId, message);
            }
            if (cohortPending) {
              yield* releasePendingCohortDeliveries(threadId, completedRunId);
            }
          }),
        );
      }
      const sourceRunId = options?.sourceRunId;
      if (sourceRunId !== undefined) {
        // A continuation that made no run leaves no retry to take over its source's restart load.
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [sourceRunId],
          includeRestartContinuations: true,
        });
        if (!runs.some((run) => run.restartContinuationOfRunId === sourceRunId)) {
          yield* endRestartLoad(threadId, sourceRunId);
        }
      }
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
    "Orchestrator.cancelDelegatedTask",
  )(function* (input) {
    const { command } = input;
    return yield* threadDispatch.withLock(
      input.parentThreadId,
      Effect.gen(function* () {
        const { subagents } = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
          .pipe(mapDispatchError(command));
        const task = subagents.find(
          (candidate) =>
            candidate.id === input.taskId &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === command.threadId &&
            isOrchestrationV2WorkActive(candidate.status),
        );
        const child = yield* projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads", "turnItems"],
            { messageRoles: ["user"], turnItemTypes: ["error", "run_interrupt_request"] },
          )
          .pipe(mapDispatchError(command));
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const unsettled =
          followUpRun === undefined
            ? child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              progressAfterTurn(child).state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              stalledRun(child.runs, child.turnItems)?.id === followUpRun.id ||
              delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child);
        yield* threadDispatch.withLock(
          command.threadId,
          Effect.gen(function* () {
            // Hold intake closed until descendants stop and this thread's Stop commits.
            yield* input.stopDescendants((command) =>
              commandThreadId(command) === input.command.threadId
                ? dispatchWithReceiptEffect(command)
                : dispatchWithReceipt(command),
            );
            const child = yield* projectionStore
              .getThreadRecords(
                command.threadId,
                ["runs", "messages", "subagents", "providerThreads", "turnItems"],
                { messageRoles: ["user"], turnItemTypes: ["error", "run_interrupt_request"] },
              )
              .pipe(mapDispatchError(command));
            const followUpRun = child.runs
              .filter((run) => run.delegatedTaskId === input.taskId)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const monitorRunIds = new Set(
              child.messages
                .filter((message) => message.notification?.source.kind === "monitor")
                .map((message) => message.runId),
            );
            const activeRun = child.runs
              .filter((run) => isLiveRun(run) && !monitorRunIds.has(run.id))
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const stalled = stalledRun(child.runs, child.turnItems);
            const stalledOriginalRun =
              followUpRun === undefined &&
              child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              stalled !== null &&
              stalled.delegatedTaskId === undefined
                ? stalled
                : undefined;
            const cancelledRun =
              followUpRun ?? activeRun ?? stalledOriginalRun ?? progressAfterTurn(child).resultRun;
            const now = yield* DateTime.now;
            const cancelledTask =
              task !== undefined && unsettled && cancelledRun !== undefined
                ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                : undefined;
            // The marker, Stop receipt and interrupt outbox commit together under both locks.
            yield* dispatchWithReceiptEffect(command, [], cancelledTask);
          }),
        );
        yield* finalizeAppOwnedSubagent(command.threadId).pipe(mapDispatchError(command));
      }),
    );
  });

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore);
    }),
    dispatch: dispatchWithReceipt,
    autoArmStallRecovery: Effect.fn("OrchestratorV2.autoArmStallRecovery")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // A Stop, a new message or an earlier arm can commit after the sweep reads its candidate.
          if (thread.stallRecovery?.runId === input.stallRecovery.runId) return;
          const command = { type: "thread.metadata.update", ...input } as const;
          // A Stop that reached the run before its overload landed had nothing to disarm, and its
          // mark is what keeps the next sweep away, so there is nothing to write.
          if (yield* stopReachedRun(command, input.threadId, input.stallRecovery.runId)) return;
          yield* dispatchWithReceiptEffect(command);
        }),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(function (projectId) {
      return projectionStore
        .listActiveThreads(projectId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    findGuestShareThreadId: Effect.fn("OrchestratorV2.findGuestShareThreadId")(function (shareId) {
      return projectionStore
        .findGuestShareThreadId(shareId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listPreviousAgents: Effect.fn("OrchestratorV2.listPreviousAgents")(function (input) {
      return projectionStore.listPreviousAgents(input).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(Effect.map((latest) => eventSink.stream({ afterSequence: latest }))),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | TaskFolderStore.TaskFolderStore
  | ThreadForkServiceV2
  | WorktreeSetupTracker.WorktreeSetupTracker
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
