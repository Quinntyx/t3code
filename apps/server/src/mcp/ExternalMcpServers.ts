import {
  resolveMcpConnection,
  type McpConfigValue,
  type McpConnection,
} from "@t3tools/shared/mcpRegistration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  McpServerSignInError,
  type McpServerRuntimeState,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { McpSchema } from "effect/ai";

import * as ServerSettings from "../serverSettings.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";
import * as McpRemoteAuth from "./McpRemoteAuth.ts";
import { connectRemote, RemoteMcpError } from "./RemoteMcpConnection.ts";
import { nativeToolNames } from "./nativeToolNames.ts";

// Long enough for a first `npx -y`, `uvx` or `docker run` to fetch the package or image.
const START_TIMEOUT = Duration.minutes(2);
const PROTOCOL_VERSION = "2025-06-18";

export interface ExternalMcpTool {
  readonly serverId: string;
  readonly serverName: string;
  /** The server's own tool name, used when forwarding the call. */
  readonly originalName: string;
  /** `<toolName>_<originalName>`, the name agents call. */
  readonly name: string;
  readonly descriptor: McpSchema.Tool;
}

export interface ExternalMcpToolResult {
  readonly content: ReadonlyArray<McpSchema.ContentBlock>;
  readonly structuredContent: unknown;
  readonly isError: boolean;
}

interface RunningServer {
  readonly entry: RegisteredMcpServerEntry;
  readonly tools: ReadonlyArray<ExternalMcpTool>;
  readonly call: (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<McpSchema.CallToolResult, ExternalMcpServerError>;
  readonly scope: Scope.Closeable;
}

export interface ExternalMcpPushNotification {
  readonly serverId: string;
  readonly serverName: string;
  readonly method: string;
  readonly params: unknown;
}

export interface ExternalMcpServerState {
  readonly id: string;
  readonly name: string;
  readonly toolName: string;
  readonly enabled: boolean;
  readonly running: boolean;
  readonly starting: boolean;
  /** The proxied names agents call, in the server's own order. */
  readonly tools: ReadonlyArray<string>;
  /** Why the last start failed or the server stopped, until it starts again. */
  readonly failure?: string | undefined;
  /** A remote server that refused T3 until the user signs in. */
  readonly needsSignIn: boolean;
  readonly signedIn: boolean;
}

/** A server's state as clients see it. */
export const runtimeStateOf = (server: ExternalMcpServerState): McpServerRuntimeState => ({
  id: server.id,
  phase: server.running
    ? "running"
    : server.starting
      ? "starting"
      : server.needsSignIn
        ? "needs-sign-in"
        : server.failure !== undefined
          ? "error"
          : "stopped",
  tools: server.tools,
  ...(server.failure === undefined ? {} : { error: server.failure }),
  signedIn: server.signedIn,
});

interface ServerFailure {
  readonly message: string;
  readonly needsSignIn: boolean;
}

interface ServerRuntimeState {
  readonly running?: RunningServer | undefined;
  readonly starting?: RegisteredMcpServerEntry | undefined;
  /** What last failed, so an edited entry starts again and an unchanged one does not. */
  readonly failedEntry?: RegisteredMcpServerEntry | undefined;
  readonly failure?: ServerFailure | undefined;
}

/**
 * The MCP servers a user registered in Settings → Capabilities, local or remote. T3 owns their
 * processes and connections: each runs while its entry is enabled, restarts when its settings
 * change, stops when it is disabled, and records why it failed. Removing an entry also removes
 * its installed bundle and its sign-in. Their tools are proxied into T3's MCP server.
 */
export class ExternalMcpServers extends Context.Service<
  ExternalMcpServers,
  {
    /** Reconciles once, then on every settings change, for the layer's lifetime. */
    readonly start: Effect.Effect<never>;
    readonly states: Effect.Effect<ReadonlyArray<ExternalMcpServerState>>;
    /** Clears a recorded failure and starts the entry again, if it exists and is enabled. */
    readonly restart: (id: string) => Effect.Effect<void>;
    /** The approval page for a remote server, or null when its stored sign-in still works. */
    readonly signInStart: (id: string) => Effect.Effect<string | null, McpServerSignInError>;
    readonly signInComplete: (
      id: string,
      callbackUrl: string,
    ) => Effect.Effect<void, McpServerSignInError>;
    readonly signOut: (id: string) => Effect.Effect<void, McpServerSignInError>;
    readonly tools: Effect.Effect<ReadonlyArray<ExternalMcpTool>>;
    readonly callTool: (
      tool: ExternalMcpTool,
      args: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<ExternalMcpToolResult, ExternalMcpServerError>;
    /** Emits after each change to what is running, including a crash. */
    readonly changes: Stream.Stream<void>;
    /** Subscribes before the caller reads a snapshot, so no change between the two is missed. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    /** Stream of JSON-RPC push notifications emitted by running registered MCP servers. */
    readonly notifications: Stream.Stream<ExternalMcpPushNotification>;
  }
>()("t3/mcp/ExternalMcpServers") {}

/** A start, call or crash failure with a message a tool result can show. */
export class ExternalMcpServerError extends Schema.TaggedError<ExternalMcpServerError>()(
  "ExternalMcpServerError",
  { message: Schema.String },
) {}

const isExternalMcpServerError = Schema.is(ExternalMcpServerError);
const isRemoteMcpError = Schema.is(RemoteMcpError);

const causeText = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return isExternalMcpServerError(error) || error instanceof Error
    ? error.message
    : Cause.pretty(cause);
};

const connectionOf = (
  entry: RegisteredMcpServerEntry,
  host: { readonly home: string; readonly platform: string },
) =>
  resolveMcpConnection(
    { source: entry.source, config: entry.config as Readonly<Record<string, McpConfigValue>> },
    host,
  );

/** The remote endpoint `entry` connects to, if it is a remote server whose settings are complete. */
const remoteUrlOf = (
  entry: RegisteredMcpServerEntry,
  host: { readonly home: string; readonly platform: string },
) => {
  const resolved = connectionOf(entry, host);
  return resolved.ok && resolved.connection.kind === "http" ? resolved.connection.url : undefined;
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** Decodes the child's wire form, so base64 image and audio data comes back as bytes. */
const decodeCallToolResult = Schema.decodeUnknownSync(McpSchema.CallToolResult);
/** Settings round-trip through JSON, so a comparison on that form never sees a stale key order. */
const sameJson = (left: unknown, right: unknown) => encodeJson(left) === encodeJson(right);
/** What a server launches with: an edit to any of it is a reason to try a failed server again. */
const sameEntry = (left: RegisteredMcpServerEntry, right: RegisteredMcpServerEntry) =>
  left.toolName === right.toolName &&
  sameJson(left.config, right.config) &&
  sameJson(left.source, right.source);

// Providers cap a tool name at 64 characters, and Claude Code spends 14 on `mcp__t3-code__`.
const MAX_PROXIED_NAME_LENGTH = 50;

/** Providers accept letters, digits, `_` and `-`; anything else, in either part, becomes `_`. */
const proxiedToolName = (prefix: string, toolName: string) =>
  `${prefix}_${toolName}`.replaceAll(/[^a-zA-Z0-9_-]/gu, "_").slice(0, MAX_PROXIED_NAME_LENGTH);

/** Decides every proxied name once: native tools first, then servers in settings order. */
const exposeTools = (
  configured: ReadonlyArray<RegisteredMcpServerEntry>,
  runtime: ReadonlyMap<string, ServerRuntimeState>,
): ReadonlyArray<ExternalMcpTool> => {
  const claimed = new Set(nativeToolNames);
  return configured.flatMap((entry) =>
    (runtime.get(entry.id)?.running?.tools ?? []).filter((tool) => {
      if (claimed.has(tool.name)) return false;
      claimed.add(tool.name);
      return true;
    }),
  );
};

interface JsonRpcReply {
  readonly id?: string | number | undefined;
  readonly method?: string | undefined;
  readonly result?: unknown;
  readonly error?:
    | { readonly code?: number | undefined; readonly message?: string | undefined }
    | undefined;
}

const isJsonRpcReply = (value: unknown): value is JsonRpcReply =>
  typeof value === "object" && value !== null;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** A line that is not JSON is ignored: servers may log to stdout before they settle. */
const decodeJsonLine = (line: string) => Option.getOrUndefined(decodeJson(line.trim()));

/**
 * The child plus just enough JSON-RPC over stdio to initialize, list and call an MCP server.
 * T3 holds the handle, so a crash is visible here rather than only as a failed request.
 */
const connect = Effect.fn("ExternalMcpServers.connect")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  launch: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
    readonly cwd?: string | undefined;
  },
  onNotification?: (method: string, params: unknown) => Effect.Effect<void>,
) {
  // Windows npm shims such as `npx.cmd` need shell dispatch, as for every other spawned tool.
  const resolved = yield* resolveSpawnCommand(launch.command, launch.args, {
    env: launch.env,
    extendEnv: true,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(resolved.command, [...resolved.args], {
        shell: resolved.shell,
        env: launch.env,
        extendEnv: true,
        ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
        stdin: "pipe",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new ExternalMcpServerError({
            // A resolved launch can carry a saved value, so its text never reaches a message;
            // only the error's reason (NotFound…) is kept.
            message: `Could not start the server process (${"reason" in cause ? String(cause.reason) : "unknown"}).`,
          }),
      ),
    );

  const replies = new Map<number, Deferred.Deferred<JsonRpcReply>>();
  const exited = yield* Deferred.make<string>();
  // Added first so it runs last: a stop that interrupts the exit watch still settles `exited`.
  yield* Effect.addFinalizer(() => Deferred.succeed(exited, "The server process stopped."));
  let nextId = 1;

  // One queued writer keeps stdin open for the child's lifetime. Ending the sink would close it.
  const input = yield* Queue.unbounded<string, Cause.Done>();
  yield* Stream.fromQueue(input).pipe(
    Stream.encodeText,
    Stream.run(child.stdin),
    Effect.ignore,
    Effect.forkScoped,
  );
  const write = (message: Readonly<Record<string, unknown>>) =>
    Queue.offer(input, `${JSON.stringify(message)}\n`).pipe(Effect.asVoid);

  // Untraced: one per JSON-RPC message, already inside the caller's span.
  const request = Effect.fnUntraced(function* (
    method: string,
    params: Readonly<Record<string, unknown>>,
  ) {
    const id = nextId++;
    const reply = yield* Deferred.make<JsonRpcReply>();
    replies.set(id, reply);
    yield* write({ jsonrpc: "2.0", id, method, params });
    return yield* Deferred.await(reply).pipe(
      Effect.ensuring(Effect.sync(() => replies.delete(id))),
      Effect.raceFirst(
        Deferred.await(exited).pipe(
          Effect.flatMap((message) => new ExternalMcpServerError({ message })),
        ),
      ),
    );
  });

  /**
   * `reply`'s result, decoded. A start error goes to every client that can read server states,
   * and a server's own text can echo a key it was given, so only a tool call's error keeps it:
   * that answers the agent that made the call.
   */
  const settled = <A>(
    reply: JsonRpcReply,
    decode: (result: unknown) => A,
    errorText: "own" | "fixed" = "fixed",
  ) =>
    reply.error === undefined
      ? Effect.try({
          try: () => decode(reply.result),
          catch: () =>
            new ExternalMcpServerError({ message: "The server returned an invalid result." }),
        })
      : Effect.fail(
          new ExternalMcpServerError({
            message:
              errorText === "own" && reply.error.message !== undefined
                ? reply.error.message
                : `The server refused the request (JSON-RPC error ${
                    typeof reply.error.code === "number" ? reply.error.code : "unknown"
                  }).`,
          }),
        );

  const decodeTool = (raw: unknown) =>
    McpSchema.Tool.make(raw as ConstructorParameters<typeof McpSchema.Tool>[0]);

  // Newline-delimited messages on stdout. A server can use our id for its own request, so only
  // a message without a method is a reply to ours; requests and notifications are answered here.
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.suspend(() => {
        const message = decodeJsonLine(line);
        if (!isJsonRpcReply(message)) return Effect.void;
        if (message.id === undefined) {
          if (typeof message.method === "string" && onNotification !== undefined) {
            return onNotification(
              message.method,
              (message as { readonly params?: unknown }).params,
            );
          }
          return Effect.void;
        }
        if (message.method !== undefined) {
          // T3 offers no client capabilities, so every request but `ping` is answered as unknown
          // rather than left to hang the server's call. Its id is whatever the server chose.
          return write(
            message.method === "ping"
              ? { jsonrpc: "2.0", id: message.id, result: {} }
              : {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32601, message: `Method not found: ${message.method}` },
                },
          );
        }
        // Only replies to T3's own requests are correlated, and T3 always uses numeric ids.
        const reply = typeof message.id === "number" ? replies.get(message.id) : undefined;
        if (reply === undefined) return Effect.void;
        Deferred.doneUnsafe(reply, Exit.succeed(message));
        return Effect.void;
      }),
    ),
    // A server that closes its output can answer nothing more, even if its process lingers.
    Effect.andThen(Deferred.succeed(exited, "The server process closed its output.")),
    Effect.forkScoped,
  );

  // Any exit is the crash signal; a signal termination fails `exitCode`, so both count. That
  // failure quotes the whole command line, which can carry a secret, so it is not passed on.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onSuccess: (code) => Deferred.succeed(exited, `The server process exited (${code}).`),
      onFailure: () => Deferred.succeed(exited, "The server process was killed by a signal."),
    }),
    Effect.forkScoped,
  );

  // Stopping ends stdin and sends SIGTERM at once, then SIGKILL a second later.
  yield* Effect.addFinalizer(() =>
    Queue.end(input).pipe(
      Effect.andThen(child.kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(1) })),
      Effect.ignore,
    ),
  );

  const initialize = request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "t3-code", version: "1" },
  });
  yield* initialize.pipe(
    Effect.flatMap((reply) => settled(reply, () => undefined)),
    Effect.mapError((cause) =>
      isExternalMcpServerError(cause)
        ? cause
        : new ExternalMcpServerError({ message: causeText(cause) }),
    ),
  );
  yield* write({ jsonrpc: "2.0", method: "notifications/initialized" });

  /** One `tools/list` page: its tools and the cursor for the next one, if the server has more. */
  const listToolsPage = (cursor: string | undefined) =>
    request("tools/list", cursor === undefined ? {} : { cursor }).pipe(
      Effect.flatMap((reply) =>
        settled(reply, (result) => {
          const page = result as
            | { readonly tools?: unknown; readonly nextCursor?: unknown }
            | undefined;
          const raw = page?.tools;
          if (!Array.isArray(raw)) throw new Error("missing tools");
          return {
            tools: raw.map(decodeTool),
            ...(typeof page?.nextCursor === "string" ? { nextCursor: page.nextCursor } : {}),
          };
        }),
      ),
      Effect.mapError((cause) =>
        isExternalMcpServerError(cause)
          ? cause
          : new ExternalMcpServerError({ message: causeText(cause) }),
      ),
    );

  // A paginated server lists a page at a time; the pages are appended in the order it gives them.
  const listTools = Effect.gen(function* () {
    const collected: Array<McpSchema.Tool> = [];
    let cursor: string | undefined;
    do {
      const page = yield* listToolsPage(cursor);
      collected.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return collected;
  });

  const callTool = (toolName: string, args: Readonly<Record<string, unknown>>) =>
    request("tools/call", { name: toolName, arguments: args }).pipe(
      // Schema decoding converts wire base64 images, audio and blobs; `make` expects them already
      // decoded, so it rejects the child's raw content.
      Effect.flatMap((reply) => settled(reply, decodeCallToolResult, "own")),
      Effect.mapError((cause) =>
        isExternalMcpServerError(cause)
          ? cause
          : new ExternalMcpServerError({ message: causeText(cause) }),
      ),
    );

  return {
    listTools,
    callTool,
    ended: Deferred.await(exited).pipe(
      Effect.map((message): ServerFailure => ({ message, needsSignIn: false })),
    ),
  };
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const remoteAuth = yield* McpRemoteAuth.McpRemoteAuth;
  const bundles = yield* McpBundleInstaller.McpBundleInstaller;
  // A Reference: reading it falls back to its default, so nothing has to provide it.
  const host = {
    home: (yield* HostProcess.HomeDirectory) || HostProcess.HomeDirectory.defaultValue(),
    platform: yield* HostProcess.Platform,
  };
  // Every child scope hangs off this one, so service teardown stops children that never stopped.
  const serviceScope = yield* Effect.scope;

  const runtimeStates = yield* Ref.make<ReadonlyMap<string, ServerRuntimeState>>(new Map());
  const changes = yield* PubSub.unbounded<void>();
  const starts = yield* FiberMap.make<string>();
  const pushNotifications = yield* PubSub.sliding<ExternalMcpPushNotification>(128);

  const setState = (id: string, state: ServerRuntimeState) =>
    Ref.update(runtimeStates, (current) => new Map(current).set(id, state));

  const configuredEntries = settings.getSettings.pipe(
    Effect.map((current) => current.registeredMcpServers),
    Effect.orElseSucceed((): ReadonlyArray<RegisteredMcpServerEntry> => []),
  );

  const snapshot = Effect.gen(function* () {
    const configured = yield* configuredEntries;
    const runtime = yield* Ref.get(runtimeStates);
    const exposed = exposeTools(configured, runtime);
    return yield* Effect.forEach(configured, (entry) =>
      Effect.gen(function* () {
        const state = runtime.get(entry.id);
        return {
          id: entry.id,
          name: entry.name,
          toolName: entry.toolName,
          enabled: entry.enabled,
          running: state?.running !== undefined,
          starting: state?.starting !== undefined,
          tools: exposed.flatMap((tool) => (tool.serverId === entry.id ? [tool.name] : [])),
          failure: state?.failure?.message,
          needsSignIn: state?.failure?.needsSignIn === true,
          // Sign-out needs no endpoint, so it stays offered while settings are incomplete.
          signedIn: yield* remoteAuth.signedIn(entry.id),
        } satisfies ExternalMcpServerState;
      }),
    );
  });

  const announce = PubSub.publish(changes, undefined);

  const stop = Effect.fn("ExternalMcpServers.stop")(function* (id: string) {
    const running = (yield* Ref.get(runtimeStates)).get(id)?.running;
    if (running === undefined) return;
    // Cleared first, so the child's exit from this stop is not taken for a crash.
    yield* setState(id, {});
    // Closing the child's scope closes its stdin, then kills it, and fails a waiting request.
    yield* Scope.close(running.scope, Exit.void);
    yield* Effect.logInfo("stopped registered MCP server", { server: running.entry.name });
  });

  const open = (entry: RegisteredMcpServerEntry, connection: McpConnection) => {
    const onNotification = (method: string, params: unknown) =>
      PubSub.publish(pushNotifications, {
        serverId: entry.id,
        serverName: entry.name,
        method,
        params,
      }).pipe(Effect.asVoid);
    if (connection.kind === "stdio") return connect(spawner, connection.launch, onNotification);
    return Effect.gen(function* () {
      const remote = yield* connectRemote({
        url: connection.url,
        headers: connection.headers,
        signIn: yield* remoteAuth.connection(entry.id, connection.url),
        onNotification,
      });
      return {
        listTools: remote.listTools,
        callTool: (name: string, args: Readonly<Record<string, unknown>>) =>
          remote
            .callTool(name, args)
            .pipe(
              Effect.mapError((error) => new ExternalMcpServerError({ message: error.message })),
            ),
        ended: remote.ended.pipe(
          Effect.map((error): ServerFailure => ({
            message: error.message,
            needsSignIn: error.needsSignIn,
          })),
        ),
      };
    });
  };

  const start = Effect.fn("ExternalMcpServers.start")(function* (entry: RegisteredMcpServerEntry) {
    const resolved = connectionOf(entry, host);
    if (!resolved.ok) return yield* new ExternalMcpServerError({ message: resolved.message });

    const scope = yield* Scope.fork(serviceScope, "sequential");
    // One deadline covers the handshake and every page of the listing. Until the child is
    // recorded as running, any way out, an interrupting reconcile included, closes its scope.
    const { connection, running } = yield* Effect.gen(function* () {
      const connection = yield* open(entry, resolved.connection);
      return { connection, tools: yield* connection.listTools };
    }).pipe(
      Effect.timeoutOrElse({
        duration: START_TIMEOUT,
        orElse: () =>
          new ExternalMcpServerError({
            message: `${entry.name} did not start in time.`,
          }),
      }),
      Effect.map(({ connection, tools }) => ({
        connection,
        running: {
          entry,
          tools: tools.map((descriptor) => ({
            serverId: entry.id,
            serverName: entry.name,
            originalName: descriptor.name,
            name: proxiedToolName(entry.toolName, descriptor.name),
            descriptor,
          })),
          call: connection.callTool,
          scope,
        } satisfies RunningServer,
      })),
      Effect.tap(({ running }) => setState(entry.id, { running })),
      Effect.provideService(Scope.Scope, scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    yield* Effect.logInfo("started registered MCP server", {
      server: entry.name,
      tools: running.tools.length,
    });

    // A child that exits on its own fails until a toggle or settings change restarts it. Forked
    // after the child's scope, so shutdown interrupts this first and logs no crash. A replacement
    // can start while cleanup yields, so the write re-checks that this child still owns the entry.
    yield* connection.ended.pipe(
      Effect.flatMap((failure) =>
        Scope.close(scope, Exit.void).pipe(
          Effect.andThen(
            Ref.modify(runtimeStates, (states) =>
              states.get(entry.id)?.running?.scope === scope
                ? [true, new Map(states).set(entry.id, { failedEntry: entry, failure })]
                : [false, states],
            ),
          ),
          Effect.flatMap((recorded) =>
            recorded
              ? Effect.logWarning("registered MCP server stopped unexpectedly", {
                  server: entry.name,
                  detail: failure.message,
                })
              : Effect.void,
          ),
          Effect.andThen(announce),
        ),
      ),
      Effect.forkIn(serviceScope),
    );
  });

  // A start runs on its own fiber, so a slow first download never delays stopping another server.
  const forkStart = (entry: RegisteredMcpServerEntry) =>
    setState(entry.id, { starting: entry }).pipe(
      Effect.andThen(
        FiberMap.run(
          starts,
          entry.id,
          start(entry).pipe(
            // A start interrupted by a later reconcile is not a failure; that reconcile replaced it.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                setState(entry.id, {
                  failedEntry: entry,
                  failure: {
                    message: causeText(cause),
                    needsSignIn: (() => {
                      const error = Cause.squash(cause);
                      return isRemoteMcpError(error) && error.needsSignIn;
                    })(),
                  },
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("registered MCP server failed to start", {
                      server: entry.name,
                      detail: causeText(cause),
                    }),
                  ),
                ),
            ),
            Effect.ensuring(announce),
          ),
        ),
      ),
    );

  const previousEntries = yield* Ref.make<
    ReadonlyMap<string, RegisteredMcpServerEntry> | undefined
  >(undefined);

  /**
   * After the servers using them stopped: deletes each installed bundle no entry references any
   * more, and forgets the sign-in of each entry that was removed.
   */
  const release = Effect.fn("ExternalMcpServers.release")(function* (
    previous: ReadonlyMap<string, RegisteredMcpServerEntry>,
    next: ReadonlyArray<RegisteredMcpServerEntry>,
  ) {
    const kept = new Set(next.flatMap((entry) => McpBundleInstaller.bundleDirOf(entry) ?? []));
    const nextById = new Map(next.map((entry) => [entry.id, entry]));
    for (const [id, entry] of previous) {
      const dir = McpBundleInstaller.bundleDirOf(entry);
      // `discard` only removes directories the installer made, never a pasted bundle's.
      if (dir !== undefined && !kept.has(dir)) yield* bundles.discard(dir);
      // Tokens are bound to the endpoint they were issued for, so only removal needs to drop them.
      if (!nextById.has(id)) {
        // A sign-in left behind belongs to an id no new server reuses, so a failure is only logged.
        yield* remoteAuth.forget(id).pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not delete a removed server's sign-in", {
              server: entry.name,
              detail: error.message,
            }),
          ),
        );
      }
    }
  });

  /** Each settings value in turn, so an off-and-on pair is seen as such and retries a failure. */
  // A settings change and an explicit restart both stop and start servers; taking turns keeps one
  // from recording state over a process the other just launched.
  const lifecycle = yield* Semaphore.make(1);

  const reconcile = Effect.fn("ExternalMcpServers.reconcile")(function* (next: {
    readonly registeredMcpServers: ReadonlyArray<RegisteredMcpServerEntry>;
  }) {
    const desiredById = new Map(next.registeredMcpServers.map((entry) => [entry.id, entry]));
    let stopped = false;
    for (const [id, state] of yield* Ref.get(runtimeStates)) {
      const entry = desiredById.get(id);
      const current = state.running?.entry ?? state.starting;
      const removed = entry === undefined || !entry.enabled;
      if (!removed && (current === undefined || sameEntry(entry, current))) continue;
      yield* FiberMap.remove(starts, id);
      yield* stop(id);
      yield* Ref.update(runtimeStates, (states) => {
        const remaining = new Map(states);
        remaining.delete(id);
        return remaining;
      });
      stopped = true;
    }

    const states = yield* Ref.get(runtimeStates);
    const toStart = next.registeredMcpServers.filter((entry) => {
      const state = states.get(entry.id);
      // A failed server retries only once its entry changes, or after it is turned off and on.
      return (
        entry.enabled &&
        state?.running === undefined &&
        state?.starting === undefined &&
        (state?.failedEntry === undefined || !sameEntry(state.failedEntry, entry))
      );
    });
    yield* Effect.forEach(toStart, forkStart, { discard: true });
    // Defaults from an unreadable settings file are not removals; the last readable set stays the
    // baseline, so repairing the file releases nothing either.
    if (yield* settings.fileReadable) {
      const previous = yield* Ref.getAndSet(previousEntries, desiredById);
      if (previous !== undefined) yield* release(previous, next.registeredMcpServers);
    }
    // Each start announces itself when it settles.
    if (stopped || toStart.length === 0) yield* announce;
  }, lifecycle.withPermits(1));

  const restart = Effect.fn("ExternalMcpServers.restart")(function* (id: string) {
    yield* FiberMap.remove(starts, id);
    yield* stop(id);
    yield* Ref.update(runtimeStates, (states) => {
      const remaining = new Map(states);
      remaining.delete(id);
      return remaining;
    });
    const entry = (yield* configuredEntries).find((candidate) => candidate.id === id);
    if (entry?.enabled === true) yield* forkStart(entry);
    else yield* announce;
  }, lifecycle.withPermits(1));

  const remoteEndpoint = Effect.fn("ExternalMcpServers.remoteEndpoint")(function* (id: string) {
    const entry = (yield* configuredEntries).find((candidate) => candidate.id === id);
    const url = entry === undefined ? undefined : remoteUrlOf(entry, host);
    if (url === undefined) {
      return yield* new McpServerSignInError({
        message: "This server is not a remote server with complete settings.",
      });
    }
    return url;
  });

  return ExternalMcpServers.of({
    start: Effect.scoped(
      Effect.gen(function* () {
        const settingsChanges = yield* settings.subscribeChanges;
        yield* reconcile(
          yield* configuredEntries.pipe(
            Effect.map((entries) => ({ registeredMcpServers: entries })),
          ),
        );
        yield* settingsChanges.pipe(Stream.tap(reconcile), Stream.runDrain);
        return yield* Effect.never;
      }),
    ).pipe(Effect.orDie),
    states: snapshot,
    restart,
    signInStart: Effect.fn("ExternalMcpServers.signInStart")(function* (id) {
      const authorizationUrl = yield* remoteAuth.start(id, yield* remoteEndpoint(id));
      // The stored sign-in still worked, refreshed if it had to be, so the server can connect now.
      if (authorizationUrl === null) yield* restart(id);
      return authorizationUrl;
    }),
    signInComplete: Effect.fn("ExternalMcpServers.signInComplete")(function* (id, callbackUrl) {
      yield* remoteAuth.complete(id, yield* remoteEndpoint(id), callbackUrl);
      yield* restart(id);
    }),
    // A sign-in belongs to the registration, so signing out needs no endpoint, which settings
    // left incomplete cannot give.
    signOut: Effect.fn("ExternalMcpServers.signOut")(function* (id) {
      yield* remoteAuth.forget(id);
      yield* restart(id);
    }),
    tools: Effect.zipWith(configuredEntries, Ref.get(runtimeStates), exposeTools),
    callTool: Effect.fn("ExternalMcpServers.callTool")(function* (tool, args) {
      const running = (yield* Ref.get(runtimeStates)).get(tool.serverId)?.running;
      if (running === undefined) {
        return yield* new ExternalMcpServerError({
          message: `${tool.serverName} is not running. Enable it in Settings → Capabilities.`,
        });
      }
      const result = yield* running.call(tool.originalName, args);
      return {
        content: result.content,
        structuredContent: result.structuredContent,
        isError: result.isError === true,
      } satisfies ExternalMcpToolResult;
    }),
    changes: Stream.fromPubSub(changes),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    notifications: Stream.fromPubSub(pushNotifications),
  });
});

export const layer: Layer.Layer<
  ExternalMcpServers,
  never,
  | ServerSettings.ServerSettingsService
  | ChildProcessSpawner.ChildProcessSpawner
  | McpRemoteAuth.McpRemoteAuth
  | McpBundleInstaller.McpBundleInstaller
> = Layer.effect(ExternalMcpServers, make);

/** Starts the reconciler for the scope's lifetime, over an already built service. */
export const layerReconciler: Layer.Layer<never, never, ExternalMcpServers> = Layer.effectDiscard(
  ExternalMcpServers.pipe(
    Effect.flatMap((servers) => Effect.forkScoped(servers.start)),
    Effect.asVoid,
  ),
);
