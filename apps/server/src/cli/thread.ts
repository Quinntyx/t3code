import {
  followRunContinuations,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { mcpToolSession, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

/** Fallback check interval if the event stream drops or is unavailable. */
const WAIT_POLL_MS = 2_000;
/** Safety-net recheck interval while at least one SSE stream is healthy. */
const WAIT_STREAM_SAFETY_POLL_MS = 30_000;
/** Upper bound for waiting on `notifications/events/active` before the first read. */
const WAIT_STREAM_READY_TIMEOUT_MS = 5_000;
const WAKE_GRACE_MS = 10_000;
const WAKE_POLL_MS = 500;
const TERMINAL_RUN_STATUSES = new Set<OrchestratorMcpThreadRun["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const READ_PAGE_LIMIT = 100;
const READ_ITEM_MAX_CHARS = 20_000;
const TITLE_MAX_CHARS = 80;

export class ThreadServerNotRunningError extends Schema.TaggedError<ThreadServerNotRunningError>()(
  "ThreadServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running T3 Code server uses ${this.baseDir}. Start T3 Code, then retry.`;
  }
}

export class ThreadServerUnreachableError extends Schema.TaggedError<ThreadServerUnreachableError>()(
  "ThreadServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not reach the T3 Code server at ${this.origin}.${reason}`;
  }
}

export class ThreadToolFailedError extends Schema.TaggedError<ThreadToolFailedError>()(
  "ThreadToolFailedError",
  { tool: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** The server answered that it has no such tool: it predates the tool, or hides it from this session. */
class ThreadToolMissingError extends Schema.TaggedError<ThreadToolMissingError>()(
  "ThreadToolMissingError",
  { tool: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `This T3 Code server has no ${this.tool} tool. Update T3 Code, then retry.`;
  }
}

export class ThreadUsageError extends Schema.TaggedError<ThreadUsageError>()("ThreadUsageError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export class ThreadProjectNotFoundError extends Schema.TaggedError<ThreadProjectNotFoundError>()(
  "ThreadProjectNotFoundError",
  { identifier: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No T3 Code project matches '${this.identifier}'. Pass a project id or a path inside a project.`;
  }
}

/** Exit code 2 lets a script tell "needs a human" apart from a failed run. */
export class ThreadNeedsInputError extends Schema.TaggedError<ThreadNeedsInputError>()(
  "ThreadNeedsInputError",
  { threadId: ThreadId },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    return `Thread ${this.threadId} is waiting for an answer. Open it in T3 Code to respond.`;
  }
}

export class ThreadRunEndedError extends Schema.TaggedError<ThreadRunEndedError>()(
  "ThreadRunEndedError",
  { threadId: ThreadId, status: Schema.String, error: Schema.optional(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.error === undefined ? "." : `: ${this.error}`;
    return `Thread ${this.threadId} stopped with status ${this.status}${reason}`;
  }
}

const ThreadCliError = Schema.Union([
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadToolFailedError,
  ThreadToolMissingError,
  ThreadUsageError,
  ThreadProjectNotFoundError,
  ThreadNeedsInputError,
  ThreadRunEndedError,
]);
const isThreadCliError = Schema.is(ThreadCliError);

/**
 * These errors are expected outcomes for a script, so they print as one line
 * on stderr instead of the runtime's logged stack trace.
 */
export const reportThreadErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isThreadCliError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const decodeFailureText = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorMcpFailure));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const printJson = (value: unknown) => Console.log(encodeJson(value));

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});

const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);

const ProjectListResult = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({ id: ProjectId, title: Schema.String, workspaceRoot: Schema.String }),
  ),
  nextCursor: Schema.NullOr(Schema.Int),
});

const ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runId: Schema.NullOr(RunId),
});

const toolFailureDetail = (result: typeof ToolResult.Type) => {
  const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
  return Option.match(decodeFailureText(text), {
    onNone: () => text || "The tool call failed.",
    onSome: (failure) => failure.message,
  });
};

/** JSON-RPC's invalid params: the arguments failed the tool's schema. */
const INVALID_PARAMS = -32602;
const rpcErrorDetail = (error: { readonly code: number; readonly message: string }) => {
  const message = error.message.replaceAll(/\s*\n\s*/g, " ");
  return error.code === INVALID_PARAMS
    ? `The server refused the arguments: ${message}`
    : `The server refused the request: ${message}`;
};

const makeThreadTools = (session: McpToolSession, origin: string) => {
  const unexpected = (tool: string) =>
    new ThreadToolFailedError({
      tool,
      detail: `The server sent an unexpected ${tool} result. Update the t3 CLI to match the server.`,
    });
  return {
    call: Effect.fn("cli.thread.callTool")(function* <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Readonly<Record<string, unknown>>,
      schema: S,
    ): Effect.fn.Return<
      S["Type"],
      ThreadServerUnreachableError | ThreadToolFailedError | ThreadToolMissingError
    > {
      const raw = yield* session.call(tool, args).pipe(
        Effect.mapError((cause) =>
          cause.rpcError === undefined
            ? new ThreadServerUnreachableError({ origin, cause })
            : // Effect's MCP server words an unknown or hidden tool exactly this way.
              cause.rpcError.code === -32602 &&
                cause.rpcError.message === `Tool '${tool}' not found`
              ? new ThreadToolMissingError({ tool })
              : new ThreadToolFailedError({ tool, detail: rpcErrorDetail(cause.rpcError) }),
        ),
      );
      const result = yield* decodeToolResult(raw).pipe(Effect.mapError(() => unexpected(tool)));
      if (result.isError === true) {
        return yield* new ThreadToolFailedError({ tool, detail: toolFailureDetail(result) });
      }
      return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
        Effect.mapError(() => unexpected(tool)),
      );
    }),
    ...(session.streamEvents === undefined
      ? {}
      : {
          streamEvents: session.streamEvents,
        }),
  };
};
export type ThreadTools = ReturnType<typeof makeThreadTools>;

/**
 * Signs in as a short-lived MCP client of the running server, the same way an
 * outside agent does, and revokes that session when the command ends.
 */
export const withThreadTools = Effect.fn("cli.thread.withThreadTools")(function* <A, E, R>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly json: boolean;
    readonly clientLabel?: string;
  },
  run: (tools: ThreadTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    const origin = runtimeState.value.origin;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueMcpClientSession({
        label: flags.clientLabel ?? "t3 thread cli",
        // The CLI runs as the machine's owner. New threads still start at
        // the project's default mode, never at this ceiling by default.
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const session = yield* mcpToolSession({
      endpoint: new URL("/mcp", origin).href,
      authorization: `Bearer ${issued.token}`,
      clientName: "t3-thread-cli",
    }).pipe(Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })));
    return yield* run(makeThreadTools(session, origin));
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const readMessageArgument = Effect.fn("cli.thread.readMessage")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : argument;
  if (text.trim().length === 0) {
    return yield* new ThreadUsageError({ detail: "The message is empty." });
  }
  return text;
});

const listAllProjects = Effect.fn("cli.thread.listAllProjects")(function* (tools: ThreadTools) {
  const projects: Array<(typeof ProjectListResult.Type)["projects"][number]> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: typeof ProjectListResult.Type = yield* tools.call(
      "t3_project_list",
      { cursor, limit: 100 },
      ProjectListResult,
    );
    projects.push(...page.projects);
    cursor = page.nextCursor;
  }
  return projects;
});

/** The checkouts of the git repository at `directory`, or none outside a repository. */
const listGitCheckouts = Effect.fn("cli.thread.listGitCheckouts")(function* (directory: string) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const list = (args: ReadonlyArray<string>) =>
    processRunner
      .run({ command: "git", args: ["worktree", "list", "--porcelain", ...args], cwd: directory })
      .pipe(
        Effect.option,
        Effect.map((result) =>
          Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
        ),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  const stdout = (yield* list(["-z"])) ?? (yield* list([]))?.replaceAll("\n", "\0") ?? "";
  return stdout.split("\0\0").flatMap((record) => {
    const [first = "", ...attributes] = record.split("\0");
    return first.startsWith("worktree ") && !attributes.includes("bare")
      ? [first.slice("worktree ".length)]
      : [];
  });
});

/**
 * A project id, or a path inside a project's folder (deepest project wins).
 * A path inside a git worktree resolves as the same path in the repository's
 * other checkouts.
 */
export const resolveProject = Effect.fn("cli.thread.resolveProject")(function* (
  tools: ThreadTools,
  identifier: string,
) {
  const projects = yield* listAllProjects(tools);
  const byId = projects.find((project) => project.id === identifier);
  if (byId !== undefined) return byId;

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // Stored roots keep the path the project was added with, which may pass
  // through a symlink (macOS /tmp), so both sides compare as real paths.
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const target = yield* realPath(
    path.resolve(yield* HostProcess.WorkingDirectory, yield* expandHomePath(identifier)),
  );
  const roots = yield* Effect.forEach(projects, (project) =>
    Effect.map(realPath(project.workspaceRoot), (root) => ({ project, root })),
  );
  const contains = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const deepestContaining = (candidate: string) =>
    roots
      .filter(({ root }) => contains(root, candidate))
      .toSorted((left, right) => right.root.length - left.root.length)[0]?.project;

  const containing = deepestContaining(target);
  if (containing !== undefined) return containing;
  const targetInfo = yield* fileSystem.stat(target).pipe(Effect.option);
  const gitDirectory =
    Option.isSome(targetInfo) && targetInfo.value.type === "File" ? path.dirname(target) : target;
  const listed = yield* listGitCheckouts(gitDirectory).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, realPath)),
    Effect.provide(ProcessRunner.layer),
  );
  const ownCheckout = listed
    .filter((checkout) => contains(checkout, target))
    .toSorted((left, right) => right.length - left.length)[0];
  if (ownCheckout === undefined) {
    return yield* new ThreadProjectNotFoundError({ identifier });
  }
  const relative = path.relative(ownCheckout, target);
  const matches = new Map<ProjectId, (typeof projects)[number]>();
  for (const checkout of listed) {
    if (checkout === ownCheckout) continue;
    const project = deepestContaining(path.join(checkout, relative));
    if (project !== undefined) matches.set(project.id, project);
  }
  const [match, ...others] = matches.values();
  if (match === undefined) {
    return yield* new ThreadProjectNotFoundError({ identifier });
  }
  if (others.length > 0) {
    const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' is in a git worktree shared by several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  }
  return match;
});

/** Every item on a timeline view, oldest first. */
const readTimeline = Effect.fn("cli.thread.readTimeline")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: "messages" | "activity",
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let afterPosition: number | undefined;
  let page: OrchestratorMcpThreadReadResult;
  do {
    page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        view,
        limit: READ_PAGE_LIMIT,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        ...(afterPosition === undefined ? {} : { afterPosition }),
      },
      OrchestratorMcpThreadReadResult,
    );
    items.push(...page.items);
    afterPosition = page.nextPosition ?? undefined;
  } while (page.hasMore && afterPosition !== undefined);
  return { thread: page.thread, items };
});

/**
 * The latest `count` user and assistant messages, oldest first. Positions
 * count every timeline item, so the read starts near the end and widens
 * backward only while tool and plan items leave too few messages.
 */
export const readLatestMessages = Effect.fn("cli.thread.readLatestMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  count: number,
) {
  let { thread } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1 },
    OrchestratorMcpThreadReadResult,
  );
  let messages: Array<OrchestratorMcpThreadTimelineItem> = [];
  // The newest window has no upper bound, so items added since the first
  // read are still shown.
  let before: number | undefined;
  let start = thread.itemCount;
  let span = Math.max(count, READ_PAGE_LIMIT);
  do {
    const end = before;
    start = Math.max(0, start - span);
    const window: Array<OrchestratorMcpThreadTimelineItem> = [];
    let afterPosition = start - 1;
    let page: OrchestratorMcpThreadReadResult;
    do {
      page = yield* tools.call(
        "t3_thread_read",
        {
          threadId,
          view: "messages",
          limit: READ_PAGE_LIMIT,
          maxCharsPerItem: READ_ITEM_MAX_CHARS,
          runLimit: 1,
          ...(afterPosition < 0 ? {} : { afterPosition }),
        },
        OrchestratorMcpThreadReadResult,
      );
      window.push(
        ...page.items.filter(
          (item) =>
            (item.type === "user_message" || item.type === "assistant_message") &&
            (end === undefined || item.position < end),
        ),
      );
      afterPosition = page.nextPosition ?? Number.POSITIVE_INFINITY;
    } while (page.hasMore && afterPosition < (end ?? Number.POSITIVE_INFINITY) - 1);
    // Only the first read carries pull request previews; later pages omit them.
    thread = Object.assign({}, thread, page.thread);
    // A window can hold the whole --messages count, too many to spread as arguments.
    messages = window.concat(messages);
    before = start;
    span *= 2;
  } while (messages.length < count && start > 0);
  return { thread, messages: messages.slice(Math.max(0, messages.length - count)) };
});

/** Item text past the read's per-item cap. */
const readFullText = Effect.fn("cli.thread.readFullText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  item: OrchestratorMcpThreadTimelineItem,
) {
  let text = item.text ?? "";
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  while (nextTextOffset !== null) {
    const page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        itemId: item.itemId,
        textOffset: nextTextOffset,
        runLimit: 1,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
      },
      OrchestratorMcpThreadReadResult,
    );
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) break;
    text += chunk.text ?? "";
    nextTextOffset = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
  }
  return text;
});

/** The run's last assistant message, or its last error when it did not complete. */
const runResultText = Effect.fn("cli.thread.runResultText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  type: "assistant_message" | "error",
) {
  const { items } = yield* readTimeline(
    tools,
    threadId,
    type === "assistant_message" ? "messages" : "activity",
  );
  const item = items.findLast((candidate) => candidate.runId === runId && candidate.type === type);
  return item === undefined ? null : yield* readFullText(tools, threadId, item);
});

/** The latest run's last error once it ended without completing, else null. */
export const latestRunError = Effect.fn("cli.thread.latestRunError")(function* (
  tools: ThreadTools,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
) {
  const { status, latestRunId } = thread;
  if (latestRunId === null || status === "idle" || status === "completed") return null;
  if (!TERMINAL_RUN_STATUSES.has(status)) return null;
  return yield* runResultText(tools, thread.threadId, latestRunId, "error");
});

type WaitOutcome =
  | {
      readonly type: "ended";
      readonly runId: RunId | null;
      readonly status: OrchestratorMcpThreadStatus;
      readonly output?: Schema.Json;
    }
  | { readonly type: "needs_input" };

/**
 * Whether the thread has nothing left to do: no active run and no delegated
 * or background work. Only then is the work a later wait settles on this
 * send's own.
 */
const threadIsIdle = Effect.fn("cli.thread.threadIsIdle")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const { thread, recentRuns } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1, includeSettlement: true },
    OrchestratorMcpThreadReadResult,
  );
  if (thread.activeRunId !== null || thread.delegatedWorkSettled === false) return false;
  const latest = recentRuns[0];
  return latest === undefined || TERMINAL_RUN_STATUSES.has(latest.status);
});

/**
 * The runs after `runId`, and whether one holds a message someone sent.
 * Background work wakes a run with a notification, never a user message, so
 * such a run is another request and its reply is not this one's.
 */
const runsAfter = Effect.fn("cli.thread.runsAfter")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  knownRecentRuns?: ReadonlyArray<OrchestratorMcpThreadRun>,
) {
  const recentRuns =
    knownRecentRuns ??
    (yield* tools.call(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 50 },
      OrchestratorMcpThreadReadResult,
    )).recentRuns;
  const own = recentRuns.find((run) => run.runId === runId);
  if (own === undefined) return { later: [], sent: true };
  const later = recentRuns.filter((run) => run.ordinal > own.ordinal);
  if (later.length === 0) return { later, sent: false };
  const { items } = yield* readTimeline(tools, threadId, "messages");
  const sent = items.some(
    (item) => item.type === "user_message" && later.some((run) => run.runId === item.runId),
  );
  return { later, sent };
});

/**
 * Waits for this run via MCP event streams and `t3_thread_read`, following
 * restart continuations. With `followWakes`, also follows background-work wakes
 * until another user message is sent or work settles.
 */
export const waitForRun = Effect.fn("cli.thread.waitForRun")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  followWakes = false,
) {
  const readState = () =>
    tools.call(
      "t3_thread_read",
      {
        threadId,
        limit: 1,
        runLimit: 50,
        settlementRunId: runId,
        ...(followWakes ? { includeSettlement: true } : {}),
      },
      OrchestratorMcpThreadReadResult,
    );

  // Subscribe to SEP-3415 milestone streams when supported so wakes happen immediately
  // without polling; fall back cleanly to WAIT_POLL_MS if streams close or aren't mocked.
  const wakes = yield* Queue.unbounded<void>();
  const streamReady = yield* Deferred.make<void>();
  const streamFibers: Array<Fiber.Fiber<void, never>> = [];
  let activeStreams = 0;
  if (tools.streamEvents !== undefined) {
    const subscriptions = [
      {
        name: "thread.run_settled" as const,
        args: { threadIds: [threadId], includeSubagentChildren: true },
      },
      { name: "thread.needs_input" as const, args: { threadIds: [threadId] } },
    ] as const;
    activeStreams = subscriptions.length;
    for (const sub of subscriptions) {
      const fiber = yield* Stream.runForEach(tools.streamEvents(sub.name, sub.args), (payload) => {
        if (typeof payload === "object" && payload !== null && "method" in payload) {
          if (payload.method === "notifications/events/heartbeat") return Effect.void;
          if (payload.method === "notifications/events/active") {
            return Deferred.succeed(streamReady, undefined).pipe(Effect.asVoid);
          }
        }
        return Deferred.succeed(streamReady, undefined).pipe(
          Effect.andThen(Queue.offer(wakes, undefined)),
          Effect.asVoid,
        );
      }).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            activeStreams = Math.max(0, activeStreams - 1);
          }).pipe(
            Effect.andThen(Deferred.succeed(streamReady, undefined)),
            Effect.andThen(Queue.offer(wakes, undefined)),
            Effect.asVoid,
          ),
        ),
        Effect.forkChild,
      );
      streamFibers.push(fiber);
    }
  } else {
    yield* Deferred.succeed(streamReady, undefined);
  }
  const waitForNextSignal = Effect.suspend(() =>
    Queue.take(wakes).pipe(
      Effect.timeoutOrElse({
        duration: activeStreams > 0 ? WAIT_STREAM_SAFETY_POLL_MS : WAIT_POLL_MS,
        orElse: () => Effect.void,
      }),
    ),
  );

  return yield* Effect.ensuring(
    Effect.gen(function* () {
      yield* Deferred.await(streamReady).pipe(
        Effect.timeoutOrElse({
          duration: WAIT_STREAM_READY_TIMEOUT_MS,
          orElse: () => Effect.void,
        }),
      );
      const ownRun = Effect.gen(function* () {
        while (true) {
          const { thread, recentRuns } = yield* readState();
          const start = recentRuns.find((run) => run.runId === runId);
          if (start !== undefined) {
            const chain = followRunContinuations(recentRuns, start);
            const current = chain.at(-1) ?? start;
            const output = chain.findLast((run) => run.output !== undefined)?.output;
            if (TERMINAL_RUN_STATUSES.has(current.status) && current.continuationPending !== true) {
              return {
                type: "ended",
                runId: current.runId,
                status: current.status,
                ...(output === undefined ? {} : { output }),
              } satisfies WaitOutcome;
            }
          } else if (thread.activeRunId === null && thread.pendingRequestCount === 0) {
            return yield* new ThreadToolFailedError({
              tool: "t3_thread_read",
              detail: `Run ${runId} was not found on thread ${threadId}.`,
            });
          }
          if (thread.pendingRequestCount > 0) {
            return { type: "needs_input" } satisfies WaitOutcome;
          }
          yield* waitForNextSignal;
        }
      });

      const outcome = yield* ownRun;
      if (!followWakes || outcome.type !== "ended" || outcome.status !== "completed")
        return outcome;
      const finalRunId = outcome.runId ?? runId;
      // A provider records the run that background work wakes only after that
      // work has ended, so the thread briefly looks settled in between.
      const wakeRunRecorded = Effect.gen(function* () {
        for (let waited = 0; waited < WAKE_GRACE_MS; waited += WAKE_POLL_MS) {
          yield* Effect.sleep(WAKE_POLL_MS);
          const after = yield* runsAfter(tools, threadId, finalRunId);
          if (after.sent) return false;
          if (after.later.length > 0) return true;
        }
        return false;
      });

      let workOutlivedRun = false;
      while (true) {
        const { thread, recentRuns } = yield* readState();
        const start = recentRuns.find((run) => run.runId === runId);
        const chainOutput =
          start === undefined
            ? undefined
            : followRunContinuations(recentRuns, start).findLast((run) => run.output !== undefined)
                ?.output;
        const settled = chainOutput === undefined ? outcome : { ...outcome, output: chainOutput };
        const after = yield* runsAfter(tools, threadId, finalRunId, recentRuns);
        if (after.sent) return settled;

        const isSettled = thread.delegatedWorkSettled !== false && thread.activeRunId === null;
        if (isSettled) {
          const result = thread.settledResultRun;
          if (result !== undefined && after.later.some((run) => run.runId === result.runId)) {
            return {
              type: "ended",
              runId: result.runId,
              status: result.status,
              ...(settled.output === undefined ? {} : { output: settled.output }),
            } satisfies WaitOutcome;
          }
          if (!workOutlivedRun) return settled;
          if (after.later.some((run) => !TERMINAL_RUN_STATUSES.has(run.status))) {
            yield* waitForNextSignal;
            continue;
          }
          if (after.later.length === 0 && (yield* wakeRunRecorded)) continue;
          return settled;
        }
        workOutlivedRun = true;
        if (thread.pendingRequestCount > 0) return { type: "needs_input" } satisfies WaitOutcome;
        yield* waitForNextSignal;
      }
    }),
    Effect.forEach(streamFibers, Fiber.interrupt, { discard: true }),
  );
});

/**
 * With --json the result always reaches stdout, so a script keeps the thread
 * id even when the run fails.
 */
const finishRun = Effect.fn("cli.thread.finishRun")(function* (
  tools: ThreadTools,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly json: boolean;
    readonly followWakes: boolean;
  },
) {
  const outcome = yield* waitForRun(tools, input.threadId, input.runId, input.followWakes);
  const runId = outcome.type === "ended" ? (outcome.runId ?? input.runId) : input.runId;
  const status = outcome.type === "ended" ? outcome.status : "waiting";
  const reply =
    status === "completed"
      ? yield* runResultText(tools, input.threadId, runId, "assistant_message")
      : null;
  const error =
    status === "completed" || status === "waiting"
      ? null
      : yield* runResultText(tools, input.threadId, runId, "error");
  if (input.json) {
    const output = outcome.type === "ended" ? outcome.output : undefined;
    yield* printJson({
      threadId: input.threadId,
      runId,
      status,
      reply,
      error,
      ...(output === undefined ? {} : { output }),
    });
  } else if (reply !== null) {
    yield* Console.log(reply);
  }
  if (outcome.type === "needs_input") {
    return yield* new ThreadNeedsInputError({ threadId: input.threadId });
  }
  if (status !== "completed") {
    return yield* new ThreadRunEndedError({
      threadId: input.threadId,
      status,
      ...(error === null ? {} : { error }),
    });
  }
});

export const titleFromMessage = (message: string) => {
  const firstLine = message.trim().split("\n")[0]?.trim() ?? "";
  if (firstLine.length <= TITLE_MAX_CHARS) return firstLine;
  let end = TITLE_MAX_CHARS - 1;
  const previous = firstLine.charCodeAt(end - 1);
  const next = firstLine.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${firstLine.slice(0, end).trimEnd()}…`;
};

const launchWorkspaceStrategy = (input: {
  readonly worktree: Option.Option<string>;
  readonly branch: Option.Option<string>;
}) =>
  Option.match(input.worktree, {
    onNone: () =>
      Option.isSome(input.branch)
        ? Effect.fail(new ThreadUsageError({ detail: "--branch needs --worktree <base-ref>." }))
        : Effect.void,
    onSome: (baseRef) =>
      Effect.succeed({
        type: "worktree" as const,
        baseRef,
        ...Option.match(input.branch, { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
      }),
  });

/**
 * Options are model specific, so they need an explicit model. `true` and
 * `false` become booleans because boolean options such as fastMode only match
 * a boolean.
 */
export const launchModelSelection = Effect.fn("cli.thread.launchModelSelection")(function* (input: {
  readonly provider: Option.Option<string>;
  readonly model: Option.Option<string>;
  readonly option: ReadonlyArray<string>;
}) {
  if (Option.isSome(input.provider) !== Option.isSome(input.model)) {
    return yield* new ThreadUsageError({ detail: "--provider and --model go together." });
  }
  if (Option.isNone(input.provider) || Option.isNone(input.model)) {
    if (input.option.length > 0) {
      return yield* new ThreadUsageError({ detail: "--option needs --provider and --model." });
    }
    return undefined;
  }
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const entry of input.option) {
    const separator = entry.indexOf("=");
    const id = separator < 0 ? "" : entry.slice(0, separator).trim();
    const value = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (id.length === 0 || value.length === 0) {
      return yield* new ThreadUsageError({ detail: `--option '${entry}' is not id=value.` });
    }
    if (options.some((option) => option.id === id)) {
      return yield* new ThreadUsageError({ detail: `--option ${id} is given more than once.` });
    }
    options.push({ id, value: value === "true" ? true : value === "false" ? false : value });
  }
  return {
    instanceId: input.provider.value,
    model: input.model.value,
    ...(options.length === 0 ? {} : { options }),
  };
});

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);
const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription(
    "Wait for the agent to finish and print its reply. Exits 1 if the run fails and 2 if it waits for an answer.",
  ),
  Flag.withDefault(false),
);
const outputSchemaFlag = Flag.String("output-schema").pipe(
  Flag.withDescription(
    "File holding a JSON Schema. The agent must return data matching it; --wait --json prints it as `output`.",
  ),
  Flag.optional,
);
const decodeOutputSchema = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const readOutputSchema = Effect.fn("cli.thread.readOutputSchema")(function* (
  path: Option.Option<string>,
) {
  if (Option.isNone(path)) return {};
  const fileSystem = yield* FileSystem.FileSystem;
  const usage = () =>
    new ThreadUsageError({ detail: `${path.value} does not hold a JSON Schema object.` });
  const text = yield* fileSystem.readFileString(path.value).pipe(Effect.mapError(usage));
  return { outputSchema: yield* decodeOutputSchema(text).pipe(Effect.mapError(usage)) };
});
const messageArgument = Argument.String("message").pipe(
  Argument.withDescription("Message for the agent, or - to read it from stdin."),
);
const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));

const decodeThreadIdValue = Schema.decodeUnknownEffect(ThreadId);
const decodeTitle = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeThreadId = (value: string) =>
  decodeThreadIdValue(value.trim()).pipe(
    Effect.mapError(() => new ThreadUsageError({ detail: `'${value}' is not a thread id.` })),
  );

const threadListCommand = Command.make("list", {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List a project's threads, newest first."),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.thread.list")(function* (tools) {
        const project = yield* resolveProject(tools, flags.project);
        const threads: Array<OrchestratorMcpThreadListItem> = [];
        let cursor: number | null = 0;
        while (cursor !== null) {
          const page: OrchestratorMcpThreadListResult = yield* tools.call(
            "t3_thread_list",
            { projectId: project.id, includeSubagents: true, limit: 100, cursor },
            OrchestratorMcpThreadListResult,
          );
          threads.push(
            ...page.threads.filter((thread) => thread.relationshipToParent !== "subagent"),
          );
          cursor = page.nextCursor;
        }
        if (flags.json) {
          return yield* printJson(threads);
        }
        for (const thread of threads) {
          yield* Console.log(`${thread.threadId}  ${thread.status.padEnd(11)}  ${thread.title}`);
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadStartCommand = Command.make("start", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or a path inside the project, such as ."),
  ),
  message: messageArgument,
  title: Flag.String("title").pipe(
    Flag.withDescription("Thread title. Defaults to the message's first line."),
    Flag.optional,
  ),
  generateTitle: Flag.Boolean("generate-title").pipe(
    Flag.withDescription(
      "Generate the thread's title from the message. Until it's ready, the thread shows --title or the first line.",
    ),
    Flag.withDefault(false),
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription("Provider instance id. Pass with --model."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: Flag.String("option").pipe(
    Flag.withDescription(
      "Model option as id=value, such as effort=high. Repeat for more. Needs --provider and --model.",
    ),
    Flag.atLeast(0),
  ),
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription(
      "Run in a new git worktree based on this branch, tag, or commit, instead of the project folder.",
    ),
    Flag.optional,
  ),
  branch: Flag.String("branch").pipe(
    Flag.withDescription("Branch name for the new worktree."),
    Flag.optional,
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      const workspaceStrategy = yield* launchWorkspaceStrategy(flags);
      const modelSelection = yield* launchModelSelection(flags);
      const title = yield* decodeTitle(
        Option.getOrElse(flags.title, () => titleFromMessage(message)),
      ).pipe(Effect.mapError(() => new ThreadUsageError({ detail: "The title is empty." })));
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.start")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const launched = yield* tools.call(
            "t3_thread_launch",
            {
              projectId: project.id,
              title,
              ...(flags.generateTitle ? { generateTitle: true } : {}),
              message,
              ...output,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(modelSelection === undefined ? {} : { modelSelection }),
            },
            ThreadLaunchResult,
          );
          if (flags.wait && launched.runId !== null) {
            if (!flags.json) yield* Console.error(`Thread ${launched.threadId}`);
            return yield* finishRun(tools, {
              threadId: launched.threadId,
              runId: launched.runId,
              json: flags.json,
              followWakes: true,
            });
          }
          yield* flags.json ? printJson(launched) : Console.log(launched.threadId);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadSendCommand = Command.make("send", {
  ...projectLocationFlags,
  thread: threadArgument,
  message: messageArgument,
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread gets it as its next turn; nothing is interrupted.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.send")(function* (tools) {
          // Work already running when this is sent is not this message's to wait for.
          const followWakes = flags.wait ? yield* threadIsIdle(tools, threadId) : false;
          const sent = yield* tools.call(
            "t3_thread_send",
            { threadId, message, mode: "queue", ...output },
            OrchestratorMcpThreadSendResult,
          );
          if (flags.wait) {
            return yield* finishRun(tools, {
              threadId,
              runId: sent.runId,
              json: flags.json,
              followWakes,
            });
          }
          yield* flags.json
            ? printJson(sent)
            : Console.log(sent.delivery === "queued" ? "Queued." : "Sent.");
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadShowCommand = Command.make("show", {
  ...projectLocationFlags,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.show")(function* (tools) {
          const { thread, messages: latest } = yield* readLatestMessages(
            tools,
            threadId,
            flags.messages,
          );
          const messages = yield* Effect.forEach(latest, (item) =>
            readFullText(tools, threadId, item).pipe(
              Effect.map((text) => ({
                role:
                  item.type === "assistant_message"
                    ? "assistant"
                    : item.createdBy === "system"
                      ? "system"
                      : "user",
                runId: item.runId,
                text,
              })),
            ),
          );
          const error = yield* latestRunError(tools, thread);
          if (flags.json) {
            return yield* printJson({ thread, messages, error });
          }
          yield* Console.log(thread.title);
          yield* Console.log(
            [thread.threadId, thread.status, `${thread.providerInstanceId}/${thread.model}`].join(
              "  ",
            ),
          );
          if (thread.worktreePath !== null) {
            yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
          }
          if (thread.pendingRequestCount > 0) {
            yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
          }
          if (error !== null) {
            yield* Console.log(`Error: ${error}`);
          }
          for (const entry of messages) {
            yield* Console.log(`\n[${entry.role}]\n${entry.text}`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadListCommand,
    threadStartCommand,
    threadSendCommand,
    threadShowCommand,
  ]),
);
