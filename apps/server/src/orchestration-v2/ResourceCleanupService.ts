import {
  type EventListenerId,
  type EventSourceId,
  type ProviderInteractionMode,
  pullRequestWatchListenerId,
  pullRequestWatchSourceId,
  type PullRequestWatchUntil,
  type RuntimeMode,
  StreamEventId,
  ThreadId,
} from "@t3tools/contracts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { parseAttachmentFileExtension, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as EventBusService from "../bots/EventBusService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { proceduralPromptDirForThread } from "./ProceduralPromptOverflow.ts";

const PullRequestWatchRuntimeStateSchema = Schema.fromJsonString(
  Schema.Struct({
    watchStartedAt: Schema.String,
  }),
);
const decodePullRequestWatchRuntimeState = Schema.decodeOption(PullRequestWatchRuntimeStateSchema);
const encodePullRequestWatchRuntimeState = Schema.encodeOption(PullRequestWatchRuntimeStateSchema);

/**
 * Retire a pull-request watch binding without dropping buffered or in-flight terminal wakes.
 * Shared across PullRequestWatchReactor and ResourceCleanupService outbox handlers.
 */
export const retirePullRequestWatchBinding = Effect.fn(
  "ResourceCleanupService.retirePullRequestWatchBinding",
)(function* (
  eventBus: EventBusService.EventBusService["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly sourceId: EventSourceId;
    readonly listenerId: EventListenerId;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
  },
) {
  const existingListener = yield* eventBus
    .getListener(input.listenerId)
    .pipe(Effect.orElseSucceed(() => null));
  const hasPendingEvents = yield* eventBus
    .hasPendingEventsForSource(input.sourceId)
    .pipe(Effect.orElseSucceed(() => false));
  const preserveListener =
    existingListener !== null &&
    ((existingListener.bufferedCount ?? 0) > 0 ||
      (!existingListener.enabled && existingListener.pauseBehavior === "buffer") ||
      hasPendingEvents);
  if (preserveListener) {
    yield* eventBus
      .upsertListener(
        {
          id: existingListener.id,
          name: existingListener.name,
          enabled: existingListener.enabled,
          once: true,
          awaitMode: "none",
          blocking: existingListener.blocking,
          pauseBehavior: existingListener.pauseBehavior,
          debounceMs: existingListener.debounceMs ?? null,
          maxWaitMs: existingListener.maxWaitMs ?? null,
          owner: existingListener.owner,
          scope: existingListener.scope,
          sourceEnvironmentId: existingListener.sourceEnvironmentId ?? null,
          sourceId: existingListener.sourceId,
          eventTypePattern: existingListener.eventTypePattern,
          minUrgency: existingListener.minUrgency,
          filters: existingListener.filters,
          action: existingListener.action,
          runtimeModeCeiling: existingListener.runtimeModeCeiling,
          interactionModeCeiling: existingListener.interactionModeCeiling,
        },
        { systemKind: "pull_request_watch", authority: { kind: "system" } },
      )
      .pipe(Effect.ignore);
    yield* eventBus
      .syncSystemSource({
        id: input.sourceId,
        name: `PR #${input.number} (${input.repository})`,
        icon: "git-pull-request",
        enabled: false,
        scope: { kind: "thread", threadId: input.threadId },
        config: {
          kind: "pull_request",
          host: input.host,
          repository: input.repository,
          number: input.number,
          url: input.url,
        },
        defaultUrgency: 3,
        nextFireAt: null,
      })
      .pipe(Effect.ignore);
    return;
  }
  yield* eventBus
    .deleteListener({ listenerId: input.listenerId }, { authority: { kind: "system" } })
    .pipe(Effect.ignore);
  yield* eventBus
    .deleteSource({ sourceId: input.sourceId }, { authority: { kind: "system" } })
    .pipe(Effect.ignore);
});

/**
 * Single authoritative Event Bus binding helper for thread-attached PR watches.
 * Canonicalizes `checksPending !== false` and preserves user-adjusted listener knobs across re-syncs.
 */
export const syncPullRequestWatchBinding = Effect.fn(
  "ResourceCleanupService.syncPullRequestWatchBinding",
)(function* (
  eventBus: EventBusService.EventBusService["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly sourceId: EventSourceId;
    readonly listenerId: EventListenerId;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
    readonly until?: PullRequestWatchUntil | undefined;
    readonly checksPending?: boolean | undefined;
    readonly watchStartedAt?: string | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
) {
  const until = input.until ?? "checks";
  const awaitMode = until === "merged" || input.checksPending !== false ? "working" : "none";
  yield* eventBus.syncSystemSource({
    id: input.sourceId,
    name: `PR #${input.number} (${input.repository})`,
    icon: "git-pull-request",
    enabled: true,
    scope: { kind: "thread", threadId: input.threadId },
    config: {
      kind: "pull_request",
      host: input.host,
      repository: input.repository,
      number: input.number,
      url: input.url,
      until,
    },
    defaultUrgency: 3,
    nextFireAt: null,
  });
  if (input.watchStartedAt !== undefined) {
    const encodedState = encodePullRequestWatchRuntimeState({
      watchStartedAt: input.watchStartedAt,
    });
    if (Option.isSome(encodedState)) {
      yield* eventBus.setSourceRuntimeState(input.sourceId, encodedState.value).pipe(Effect.ignore);
    }
  }
  const existingListener = yield* eventBus
    .getListener(input.listenerId)
    .pipe(Effect.orElseSucceed(() => null));
  yield* eventBus.upsertListener(
    {
      id: input.listenerId,
      name: `PR #${input.number}`,
      enabled: existingListener?.enabled ?? true,
      once: false,
      awaitMode,
      blocking: existingListener?.blocking ?? false,
      ...(existingListener?.pauseBehavior !== undefined
        ? { pauseBehavior: existingListener.pauseBehavior }
        : {}),
      ...(existingListener?.debounceMs !== undefined
        ? { debounceMs: existingListener.debounceMs }
        : {}),
      ...(existingListener?.maxWaitMs !== undefined
        ? { maxWaitMs: existingListener.maxWaitMs }
        : {}),
      owner: { kind: "thread", threadId: input.threadId },
      scope: { kind: "thread", threadId: input.threadId },
      sourceId: input.sourceId,
      eventTypePattern: "pr.*",
      filters:
        input.watchStartedAt !== undefined
          ? [{ fieldPath: "watchStartedAt", equals: input.watchStartedAt }]
          : [],
      action: { kind: "thread_wake", threadId: input.threadId },
      ...(input.runtimeMode !== undefined ? { runtimeModeCeiling: input.runtimeMode } : {}),
      ...(input.interactionMode !== undefined
        ? { interactionModeCeiling: input.interactionMode }
        : {}),
    },
    { systemKind: "pull_request_watch", authority: { kind: "system" } },
  );
});

export class ResourceCleanupError extends Schema.TaggedError<ResourceCleanupError>()(
  "ResourceCleanupError",
  {
    operation: Schema.Literals([
      "terminal",
      "preview",
      "device",
      "attachment",
      "thread-events",
      "pr-watch-publish",
      "pr-watch-sync",
      "thread-snooze",
    ]),
    threadId: Schema.optional(Schema.String),
    attachmentId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export interface PullRequestWatchSyncInput {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly watching: boolean;
  readonly watchStartedAt?: string | undefined;
  readonly until?: PullRequestWatchUntil | undefined;
  readonly checksPending?: boolean | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

export class ResourceCleanupService extends Context.Reference<{
  readonly cleanupThreadEvents: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly scheduleThreadSnooze: (
    threadId: ThreadId,
    snoozedUntil: string,
    snoozedAt?: string | undefined,
    eventId?: StreamEventId | undefined,
  ) => Effect.Effect<void, ResourceCleanupError>;
  readonly cancelThreadSnooze: (
    threadId: ThreadId,
    reason: "user" | "timer" | "manual_message" | "pin" | "settle" | "archive" | "lifecycle",
  ) => Effect.Effect<void, ResourceCleanupError>;
  readonly syncPullRequestWatch: (
    threadId: ThreadId,
    input: PullRequestWatchSyncInput,
  ) => Effect.Effect<void, ResourceCleanupError>;
  readonly publishPullRequestEvents: (
    threadId: ThreadId,
    batches: ReadonlyArray<{
      readonly batchKey: string;
      readonly sourceId: EventSourceId;
      readonly eventTypes: ReadonlyArray<string>;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly url: string;
      readonly wakeText: string;
      readonly wakeSummary: string;
      readonly watchEnded: boolean;
      readonly watchStartedAt?: string | undefined;
      readonly outcome?: string | undefined;
    }>,
  ) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  /** Releases the thread's device claims, as `device_close` does; the devices stay booted. */
  readonly cleanupDevices: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupAttachments: (
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, ResourceCleanupError>;
}>("t3/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    cleanupThreadEvents: () => Effect.void,
    scheduleThreadSnooze: () => Effect.void,
    cancelThreadSnooze: () => Effect.void,
    syncPullRequestWatch: () => Effect.void,
    publishPullRequestEvents: () => Effect.void,
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupDevices: () => Effect.void,
    cleanupAttachments: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const previews = yield* PreviewManager.PreviewManager;
    const devices = yield* DeviceService.DeviceService;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const eventBus = yield* EventBusService.EventBusService;
    return {
      cleanupThreadEvents: Effect.fn("ResourceCleanupService.cleanupThreadEvents")(function (
        threadId: ThreadId,
      ) {
        const promptDir = proceduralPromptDirForThread(config.attachmentsDir, threadId, path);
        return eventBus.onThreadLifecycle(threadId, "deleted").pipe(
          Effect.andThen(
            fileSystem.remove(promptDir, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
          Effect.mapError(
            (cause) => new ResourceCleanupError({ operation: "thread-events", threadId, cause }),
          ),
        );
      }),
      scheduleThreadSnooze: Effect.fn("ResourceCleanupService.scheduleThreadSnooze")(function (
        threadId: ThreadId,
        snoozedUntil: string,
        snoozedAt?: string | undefined,
        eventId?: StreamEventId | undefined,
      ) {
        return eventBus
          .snoozeThreadUntil(threadId, snoozedUntil, snoozedAt, eventId)
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "thread-snooze", threadId, cause }),
            ),
          );
      }),
      cancelThreadSnooze: Effect.fn("ResourceCleanupService.cancelThreadSnooze")(function (
        threadId: ThreadId,
        reason: "user" | "timer" | "manual_message" | "pin" | "settle" | "archive" | "lifecycle",
      ) {
        return eventBus
          .cancelThreadSnooze(threadId, reason)
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "thread-snooze", threadId, cause }),
            ),
          );
      }),
      syncPullRequestWatch: Effect.fn("ResourceCleanupService.syncPullRequestWatch")(function* (
        threadId: ThreadId,
        input: PullRequestWatchSyncInput,
      ) {
        const prKey = threadPullRequestKeyOf({
          host: input.host,
          repository: input.repository,
          number: input.number,
        });
        const sourceId = pullRequestWatchSourceId(threadId, prKey);
        const listenerId = pullRequestWatchListenerId(threadId, prKey);
        const rawRuntimeState = yield* eventBus
          .getSourceRuntimeState(sourceId)
          .pipe(Effect.orElseSucceed(() => null));
        const storedStateOpt =
          rawRuntimeState !== null
            ? decodePullRequestWatchRuntimeState(rawRuntimeState)
            : Option.none();
        const storedWatchStartedAt = Option.isSome(storedStateOpt)
          ? storedStateOpt.value.watchStartedAt
          : null;

        if (!input.watching) {
          // Fence delayed unwatch/settle effects against a newer watch registration.
          if (
            input.watchStartedAt !== undefined &&
            storedWatchStartedAt !== null &&
            storedWatchStartedAt > input.watchStartedAt
          ) {
            return;
          }
          yield* retirePullRequestWatchBinding(eventBus, {
            threadId,
            sourceId,
            listenerId,
            host: input.host,
            repository: input.repository,
            number: input.number,
            url: input.url,
          });
          return;
        }

        // Ignore stale watch-start outbox replays if a newer registration already owns this PR.
        if (
          input.watchStartedAt !== undefined &&
          storedWatchStartedAt !== null &&
          storedWatchStartedAt > input.watchStartedAt
        ) {
          return;
        }
        yield* syncPullRequestWatchBinding(eventBus, {
          threadId,
          sourceId,
          listenerId,
          host: input.host,
          repository: input.repository,
          number: input.number,
          url: input.url,
          until: input.until,
          checksPending: input.checksPending,
          watchStartedAt: input.watchStartedAt,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
        }).pipe(
          Effect.mapError(
            (cause) => new ResourceCleanupError({ operation: "pr-watch-sync", threadId, cause }),
          ),
        );
      }),
      publishPullRequestEvents: Effect.fn("ResourceCleanupService.publishPullRequestEvents")(
        function (threadId, batches) {
          const priority: ReadonlyArray<string> = [
            "pr.merged",
            "pr.closed",
            "pr.conflict",
            "pr.checks_failed",
            "pr.review_received",
            "pr.comment_received",
            "pr.checks_passed",
            "pr.updated",
          ];
          return Effect.forEach(
            batches,
            (batch) =>
              Effect.gen(function* () {
                // Fence delayed outbox publication against a newer re-armed watch generation so
                // an ended checks-only watch can never wake or retire a subsequent watch-until-merged.
                if (batch.watchStartedAt !== undefined) {
                  const rawState = yield* eventBus
                    .getSourceRuntimeState(batch.sourceId)
                    .pipe(Effect.orElseSucceed(() => null));
                  const stateOpt =
                    rawState !== null
                      ? decodePullRequestWatchRuntimeState(rawState)
                      : Option.none();
                  if (
                    Option.isSome(stateOpt) &&
                    stateOpt.value.watchStartedAt !== batch.watchStartedAt
                  ) {
                    return;
                  }
                }
                const orderedTypes =
                  batch.eventTypes.length > 0
                    ? [...new Set(batch.eventTypes)].toSorted((a, b) => {
                        const ai = priority.indexOf(a);
                        const bi = priority.indexOf(b);
                        return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
                      })
                    : ["pr.updated"];
                yield* eventBus.emitBatch(
                  orderedTypes.map((eventType) => {
                    const highUrgency =
                      eventType === "pr.checks_failed" ||
                      eventType === "pr.conflict" ||
                      eventType === "pr.review_received";
                    return {
                      sourceId: batch.sourceId,
                      eventType,
                      scope: { kind: "thread" as const, threadId },
                      urgency: (highUrgency ? 4 : 3) as 3 | 4,
                      title: batch.wakeSummary,
                      payload: {
                        host: batch.host,
                        repository: batch.repository,
                        number: batch.number,
                        url: batch.url,
                        changes: orderedTypes,
                        summary: batch.wakeSummary,
                        message: batch.wakeText,
                        watchEnded: batch.watchEnded,
                        ...(batch.outcome !== undefined ? { outcome: batch.outcome } : {}),
                        ...(batch.watchStartedAt !== undefined
                          ? { watchStartedAt: batch.watchStartedAt }
                          : {}),
                      },
                    };
                  }),
                  {
                    authority: { kind: "system" },
                    eventIds: orderedTypes.map((eventType, index) =>
                      StreamEventId.make(`evt:pr:${batch.batchKey}:${index}:${eventType}`),
                    ),
                  },
                );
                if (!batch.watchEnded) return;
                // Re-check generation after emitBatch before retiring the source/listener.
                if (batch.watchStartedAt !== undefined) {
                  const postState = yield* eventBus
                    .getSourceRuntimeState(batch.sourceId)
                    .pipe(Effect.orElseSucceed(() => null));
                  const postStateOpt =
                    postState !== null
                      ? decodePullRequestWatchRuntimeState(postState)
                      : Option.none();
                  if (
                    Option.isSome(postStateOpt) &&
                    postStateOpt.value.watchStartedAt !== batch.watchStartedAt
                  ) {
                    return;
                  }
                }
                const prKey = threadPullRequestKeyOf({
                  host: batch.host,
                  repository: batch.repository,
                  number: batch.number,
                });
                const listenerId = pullRequestWatchListenerId(threadId, prKey);
                yield* retirePullRequestWatchBinding(eventBus, {
                  threadId,
                  sourceId: batch.sourceId,
                  listenerId,
                  host: batch.host,
                  repository: batch.repository,
                  number: batch.number,
                  url: batch.url,
                });
              }),
            { discard: true },
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ResourceCleanupError({ operation: "pr-watch-publish", threadId, cause }),
            ),
          );
        },
      ),
      cleanupTerminals: Effect.fn("ResourceCleanupService.cleanupTerminals")(function (
        threadId: string,
      ) {
        return terminals
          .close({ threadId, deleteHistory: true })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "terminal", threadId, cause }),
            ),
          );
      }),
      cleanupPreviews: Effect.fn("ResourceCleanupService.cleanupPreviews")(function (
        threadId: string,
      ) {
        return previews
          .close({ threadId: ThreadId.make(threadId) })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "preview", threadId, cause }),
            ),
          );
      }),
      cleanupDevices: Effect.fn("ResourceCleanupService.cleanupDevices")(function* (
        threadId: ThreadId,
      ) {
        // One close per session, so a reconnecting host does not keep the other hosts' claims.
        const sessions = yield* devices.sessionsForThread(threadId);
        const [, failures] = yield* Effect.partition(
          sessions,
          (session) =>
            devices.close({ threadId, hostId: session.hostId, deviceId: session.deviceId }),
          { concurrency: 1 },
        );
        const [failure] = failures;
        if (failure !== undefined)
          return yield* new ResourceCleanupError({ operation: "device", threadId, cause: failure });
      }),
      cleanupAttachments: Effect.fn("ResourceCleanupService.cleanupAttachments")(function (
        attachmentIds: ReadonlyArray<string>,
      ) {
        return Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const extension = parseAttachmentFileExtension(attachmentId);
            const path =
              resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId,
              }) ??
              (extension
                ? resolveAttachmentRelativePath({
                    attachmentsDir: config.attachmentsDir,
                    relativePath: `${attachmentId}.${extension}`,
                  })
                : null);
            return path === null
              ? Effect.void
              : fileSystem.remove(path, { force: true }).pipe(
                  Effect.andThen(fileSystem.remove(`${path}.txt`, { force: true })),
                  Effect.mapError(
                    (cause) =>
                      new ResourceCleanupError({ operation: "attachment", attachmentId, cause }),
                  ),
                );
          },
          { discard: true, concurrency: 4 },
        );
      }),
    };
  }),
);
