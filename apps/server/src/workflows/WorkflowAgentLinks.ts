// Agent steps in a linked environment: the same three operations, as that environment's T3 tools.
import {
  type EnvironmentId,
  EventPeerPullResult,
  followRunContinuations,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  type RunId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  type AgentResult,
  type AgentTurn,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  type WorkflowAgents,
} from "./WorkflowAgents.ts";

// A run acts for whoever owns this environment, not for an agent with modes of its own, so the
// only ceiling on what it starts there is the access the link was paired with.
const LIMITS = { runtimeMode: "full-access", interactionMode: "default" } as const;

// Poll interval between fallback event_pull checks when SSE stream is unavailable.
const POLL_INTERVAL = Duration.seconds(2);
const STREAM_SAFETY_POLL_INTERVAL = Duration.seconds(30);
const STREAM_READY_TIMEOUT = Duration.seconds(5);
const MAX_EVENT_PULL_PAGES = 5;

/** The link is gone or the thread is: asking again cannot help. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found" ||
  error.code === "invalid_request";

// The other machine asleep or a dropped route is worth a few more tries before the run pauses.
const retried = { schedule: Schedule.exponential("2 seconds"), times: 5 };

type Service = WorkflowAgents["Service"];

export const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;

  const call = <S extends Schema.Decoder<unknown>>(
    environment: string,
    tool: string,
    success: S,
    args: Record<string, unknown>,
  ) =>
    peers
      .call({
        environmentId: environment as EnvironmentId,
        tool,
        arguments: args,
        limits: LIMITS,
        success,
      })
      .pipe(
        Effect.retry({ ...retried, while: (error) => !isFinal(error) }),
        Effect.mapError(
          (error) =>
            new WorkflowAgentError({
              reason: `Environment ${environment} refused ${tool}: ${error.message}`,
            }),
        ),
      );

  const listed = Effect.fn("WorkflowAgentLinks.listed")(function* (
    environment: string,
    path: string,
  ) {
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: Schema.Schema.Type<typeof ProjectToolkit.tools.t3_project_list.successSchema> =
        yield* call(
          environment,
          "t3_project_list",
          ProjectToolkit.tools.t3_project_list.successSchema,
          { cursor, limit: 100 },
        );
      const found = page.projects.find((project) => project.workspaceRoot === path);
      if (found !== undefined) return found.id;
      cursor = page.nextCursor;
    }
    return undefined;
  });

  /**
   * The project at a folder there. A machine made for one run has the folder and no project yet,
   * so a folder that is not one is registered. Two steps may do that at once; the one that is
   * refused finds the other's.
   */
  const projectAt = Effect.fn("WorkflowAgentLinks.projectAt")(function* (
    environment: string,
    path: string,
  ) {
    const known = yield* listed(environment, path);
    if (known !== undefined) return known;
    const title = path.split("/").findLast((part) => part.length > 0) ?? path;
    const created = yield* call(
      environment,
      "t3_project_create",
      ProjectToolkit.tools.t3_project_create.successSchema,
      { title, workspaceRoot: path },
    ).pipe(Effect.result);
    if (Result.isSuccess(created)) return created.success.id;
    return (yield* listed(environment, path)) ?? (yield* created.failure);
  });

  /** The whole text of the run's last assistant message. */
  const reply = Effect.fn("WorkflowAgentLinks.reply")(function* (
    turn: AgentTurn,
    environment: string,
  ) {
    let last: OrchestratorMcpThreadReadResult["items"][number] | undefined;
    let afterPosition: number | undefined;
    while (true) {
      const read = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId: turn.threadId,
        view: "messages",
        limit: 100,
        ...(afterPosition === undefined ? {} : { afterPosition }),
      });
      last =
        read.items.findLast(
          (item) => item.type === "assistant_message" && item.runId === turn.turnId,
        ) ?? last;
      if (!read.hasMore || read.nextPosition === null) break;
      afterPosition = read.nextPosition;
    }
    if (last === undefined) return "";
    let text = last.text ?? "";
    let textOffset = last.textTruncated ? (last.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId: turn.threadId,
        itemId: last.itemId,
        textOffset,
        maxCharsPerItem: 50_000,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return text;
  });

  const start = Effect.fn("WorkflowAgentLinks.start")(function* (
    input: Parameters<Service["start"]>[0],
    environment: string,
    requestId: string,
    here: EnvironmentId,
  ) {
    if (!(yield* links.enabled)) {
      return yield* new WorkflowAgentError({
        reason:
          "Linked environments is off on this machine, so an agent step cannot run in another one. Turn it on in Settings → Labs.",
      });
    }
    const outputSchema =
      input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };
    if (input.thread !== undefined) {
      if (input.launch !== undefined) return yield* launchOnContinue;
      const sent = yield* call(environment, "t3_thread_send", OrchestratorMcpThreadSendResult, {
        threadId: input.thread,
        message: input.prompt,
        mode: "queue",
        ...outputSchema,
        clientRequestId: requestId,
      });
      return { threadId: sent.threadId, turnId: sent.runId, environment };
    }
    if (input.project === undefined) {
      return yield* new WorkflowAgentError({
        reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
      });
    }
    const projectId = isProjectPath(input.project)
      ? yield* projectAt(environment, input.project)
      : input.project;
    const launched = yield* call(
      environment,
      "t3_thread_launch",
      ProjectToolkit.tools.t3_thread_launch.successSchema,
      {
        projectId,
        title: input.title,
        ...(input.model === undefined ? {} : { modelSelection: input.model }),
        ...(input.launch?.runtimeMode === undefined
          ? {}
          : { runtimeMode: input.launch.runtimeMode }),
        ...(input.launch?.interactionMode === undefined
          ? {}
          : { interactionMode: input.launch.interactionMode }),
        ...(input.launch?.workspace === undefined
          ? {}
          : { workspaceStrategy: input.launch.workspace }),
        message: input.prompt,
        ...outputSchema,
        clientRequestId: requestId,
        // The thread there says which run it is a step of, and where that run lives.
        workflowRun: { environmentId: here, ...input.origin },
      },
    );
    if (launched.runId === null) {
      return yield* new WorkflowAgentError({
        reason: `Thread ${launched.threadId} in ${environment} started without a turn for its first message.`,
      });
    }
    return { threadId: launched.threadId, turnId: launched.runId, environment };
  });

  const result = Effect.fn("WorkflowAgentLinks.result")(function* (
    turn: AgentTurn,
    environment: string,
    options?: { readonly quiet?: Duration.Duration | undefined },
  ): Effect.fn.Return<AgentResult, WorkflowAgentError> {
    const ended = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
    let afterSeq = 0;
    let expectedLogId: string | undefined;

    const pullThreadEvents = Effect.fn("WorkflowAgentLinks.pullThreadEvents")(function* () {
      const collected: Array<EventPeerPullResult["events"][number]> = [];
      for (let page = 0; page < MAX_EVENT_PULL_PAGES; page++) {
        const pulled = yield* peers
          .call({
            environmentId: environment as EnvironmentId,
            tool: "event_pull",
            arguments: {
              scope: { kind: "thread", threadId: turn.threadId },
              afterSeq,
              ...(expectedLogId === undefined ? {} : { expectedLogId }),
              limit: 50,
            },
            limits: LIMITS,
            success: EventPeerPullResult,
          })
          .pipe(Effect.option);
        if (Option.isNone(pulled)) break;
        const pageData = pulled.value;
        expectedLogId = pageData.logId;
        if (pageData.logReset) {
          afterSeq = pageData.latestSeq;
        } else if (pageData.latestSeq > afterSeq) {
          afterSeq = pageData.latestSeq;
        }
        for (const evt of pageData.events) {
          collected.push(evt);
          if ((evt.seq ?? 0) > afterSeq) afterSeq = evt.seq ?? 0;
        }
        if (!pageData.hasMore || pageData.events.length === 0) break;
      }
      return collected;
    });

    const readRuns = () =>
      call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId: turn.threadId,
        limit: 1,
        runLimit: 50,
        settlementRunId: turn.turnId as RunId,
      });

    /** The result a later turn submits, or nothing once the thread has been quiet. */
    const owed = Effect.fn("WorkflowAgentLinks.owed")(function* (quiet: Duration.Duration) {
      let left = Duration.toMillis(quiet);
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let counted = turn.turnId;
      while (true) {
        const read = yield* readRuns();
        const startIdx = read.recentRuns.findIndex((run) => run.runId === turn.turnId);
        const start = startIdx === -1 ? undefined : read.recentRuns[startIdx];
        const earlierRunIds = new Set<string>();
        if (start !== undefined) {
          const chain = followRunContinuations(read.recentRuns, start);
          const submitted = chain.findLast((run) => run.output !== undefined)?.output;
          if (submitted !== undefined) return Option.some(submitted);
          for (let i = 0; i < read.recentRuns.length; i++) {
            const candidate = read.recentRuns[i]!;
            if (
              (typeof start.ordinal === "number" &&
                typeof candidate.ordinal === "number" &&
                candidate.ordinal < start.ordinal) ||
              (typeof start.ordinal !== "number" && i > startIdx)
            ) {
              earlierRunIds.add(candidate.runId);
            }
          }
        }
        const events = yield* pullThreadEvents();
        const submittedEvt = events.find((evt) => {
          if (evt.eventType !== "thread.output_submitted" || evt.payload.output === undefined) {
            return false;
          }
          const evtRunId = typeof evt.payload.runId === "string" ? evt.payload.runId : undefined;
          return evtRunId === undefined || !earlierRunIds.has(evtRunId);
        });
        if (submittedEvt !== undefined) {
          return Option.some(submittedEvt.payload.output as Schema.Json);
        }
        const latest = read.recentRuns[0];
        if (latest !== undefined && latest.runId !== counted) {
          if (ended.has(latest.status)) counted = latest.runId;
          left = Duration.toMillis(quiet);
        }
        if (left <= 0) return Option.none<Schema.Json>();
        const step = Math.min(left, Duration.toMillis(POLL_INTERVAL));
        yield* Effect.sleep(Duration.millis(step));
        left -= step;
      }
    });

    // Subscribe to SEP-3415 thread.run_settled events when the peer client supports streaming
    // so remote workflow runs wake immediately without 2s polling; fall back cleanly to event_pull.
    const wakes = yield* Queue.unbounded<void>();
    const streamReady = yield* Deferred.make<void>();
    let streamEnded = peers.streamEvents === undefined;
    if (streamEnded) {
      yield* Deferred.succeed(streamReady, undefined);
    }
    const streamFiber =
      peers.streamEvents === undefined
        ? null
        : yield* Stream.runForEach(
            peers.streamEvents({
              environmentId: environment as EnvironmentId,
              name: "thread.run_settled",
              arguments: { threadIds: [turn.threadId], includeSubagentChildren: true },
              limits: LIMITS,
            }),
            (frame) => {
              if (typeof frame === "string" && frame.includes('"notifications/events/heartbeat"')) {
                return Effect.void;
              }
              if (typeof frame === "string" && frame.includes('"notifications/events/active"')) {
                return Deferred.succeed(streamReady, undefined).pipe(Effect.asVoid);
              }
              return Deferred.succeed(streamReady, undefined).pipe(
                Effect.andThen(Queue.offer(wakes, undefined)),
                Effect.asVoid,
              );
            },
          ).pipe(
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                streamEnded = true;
              }).pipe(
                Effect.andThen(Deferred.succeed(streamReady, undefined)),
                Effect.andThen(Queue.offer(wakes, undefined)),
                Effect.asVoid,
              ),
            ),
            Effect.forkChild,
          );

    return yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* Deferred.await(streamReady).pipe(
          Effect.timeoutOrElse({
            duration: STREAM_READY_TIMEOUT,
            orElse: () => Effect.void,
          }),
        );
        // Seed the event_pull cursor so fallback pulls and `owed()` only observe subsequent events.
        yield* pullThreadEvents();

        while (true) {
          const read = yield* readRuns();
          const start = read.recentRuns.find((run) => run.runId === turn.turnId);
          if (start === undefined) {
            return yield* new WorkflowAgentError({
              reason: `Thread ${turn.threadId} in ${environment} no longer lists turn ${turn.turnId}.`,
            });
          }
          const chain = followRunContinuations(read.recentRuns, start);
          const effective = chain.at(-1) ?? start;
          const status = effective.status;
          if (effective.continuationPending !== true) {
            if (status === "completed") {
              const submitted = chain.findLast((run) => run.output !== undefined)?.output;
              const output =
                submitted !== undefined || options?.quiet === undefined
                  ? Option.fromUndefinedOr(submitted)
                  : yield* owed(options.quiet);
              return {
                ending: "completed" as const,
                detail: "",
                reply: yield* reply({ ...turn, turnId: effective.runId }, environment),
                ...(Option.isNone(output) ? {} : { output: output.value }),
              } satisfies AgentResult;
            }
            if (
              status === "failed" ||
              status === "interrupted" ||
              status === "cancelled" ||
              status === "rolled_back"
            ) {
              const ending: AgentResult["ending"] = status === "failed" ? "failed" : "stopped";
              return {
                ending,
                detail: status,
                reply: "",
              } satisfies AgentResult;
            }
          }
          if (!streamEnded) {
            yield* Queue.take(wakes).pipe(
              Effect.timeoutOrElse({
                duration: STREAM_SAFETY_POLL_INTERVAL,
                orElse: () => Effect.void,
              }),
            );
            continue;
          }
          const events = yield* pullThreadEvents();
          const hasLifecycleUpdate = events.some(
            (evt) =>
              evt.eventType === "thread.completed" ||
              evt.eventType === "thread.failed" ||
              evt.eventType === "thread.interrupted" ||
              evt.eventType === "thread.output_submitted" ||
              evt.eventType === "thread.deleted",
          );
          if (!hasLifecycleUpdate) {
            yield* Effect.sleep(POLL_INTERVAL);
          }
        }
      }),
      streamFiber === null ? Effect.void : Fiber.interrupt(streamFiber),
    );
  });

  const interrupt = (threadId: string, environment: string, runId?: string) =>
    Effect.map(
      call(environment, "t3_thread_interrupt", OrchestratorMcpThreadInterruptResult, {
        threadId,
        ...(runId === undefined ? {} : { runId }),
        reason: "Its workflow run was cancelled",
      }),
      (stopped): "stopped" | "ended" =>
        stopped.status === "interrupt_requested" ? "stopped" : "ended",
    );

  return { start, result, interrupt };
});
