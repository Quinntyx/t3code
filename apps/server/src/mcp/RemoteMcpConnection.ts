import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { McpSchema } from "effect/ai";
import * as Schema from "effect/Schema";

/** A remote server's failure, flagged when signing in again would fix it. */
export class RemoteMcpError extends Schema.TaggedError<RemoteMcpError>()("RemoteMcpError", {
  message: Schema.String,
  needsSignIn: Schema.Boolean,
}) {}

const decodeCallToolResult = Schema.decodeUnknownSync(McpSchema.CallToolResult);

/**
 * A failure in fixed words by kind. Transport errors can quote a response body that echoes what
 * was sent, such as a key, so their text never reaches settings, the UI or logs.
 */
const remoteError = (cause: unknown) => {
  const unauthorized =
    cause instanceof UnauthorizedError ||
    (cause instanceof StreamableHTTPError && (cause.code === 401 || cause.code === 403));
  return new RemoteMcpError({
    message: unauthorized
      ? "The server needs you to sign in."
      : cause instanceof StreamableHTTPError && cause.code !== undefined && cause.code > 0
        ? `The server answered HTTP ${cause.code}.`
        : cause instanceof McpError
          ? `The server refused the request (MCP error ${cause.code}).`
          : "The server could not be reached.",
    needsSignIn: unauthorized,
  });
};

/**
 * A Streamable HTTP connection to a remote MCP server, shaped like the stdio one: list tools,
 * call a tool, and learn when it ended. `headers` go only to the endpoint, never to sign-in
 * discovery, which the SDK runs through `authProvider`.
 */
export const connectRemote = Effect.fn("RemoteMcpConnection.connect")(function* (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authProvider: OAuthClientProvider | undefined;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}) {
  const ended = yield* Deferred.make<RemoteMcpError>();
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    ...(input.authProvider === undefined ? {} : { authProvider: input.authProvider }),
    requestInit: { headers: { ...input.headers } },
  });
  const client = new Client({ name: "t3-code", version: "1" }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification) => {
    await run(input.onNotification(notification.method, notification.params));
  };
  client.onclose = () =>
    Deferred.doneUnsafe(
      ended,
      Effect.succeed(new RemoteMcpError({ message: "The connection closed.", needsSignIn: false })),
    );
  yield* Effect.addFinalizer(() => Effect.promise(() => client.close()).pipe(Effect.ignore));
  yield* Effect.tryPromise({ try: () => client.connect(transport), catch: remoteError });

  /** Ends the connection when a call shows the sign-in no longer works. */
  const settle = <A>(promise: () => Promise<A>) =>
    Effect.tryPromise({ try: promise, catch: remoteError }).pipe(
      Effect.tapError((error) =>
        error.needsSignIn ? Deferred.succeed(ended, error) : Effect.void,
      ),
    );

  const listTools = Effect.gen(function* () {
    const collected: Array<McpSchema.Tool> = [];
    let cursor: string | undefined;
    do {
      const page = yield* settle(() => client.listTools(cursor === undefined ? {} : { cursor }));
      collected.push(
        ...page.tools.map((tool) =>
          McpSchema.Tool.make(tool as ConstructorParameters<typeof McpSchema.Tool>[0]),
        ),
      );
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return collected;
  });

  const callTool = (name: string, args: Readonly<Record<string, unknown>>) =>
    settle(() => client.callTool({ name, arguments: { ...args } })).pipe(
      Effect.flatMap((result) =>
        Effect.try({
          try: () => decodeCallToolResult(result),
          catch: () =>
            new RemoteMcpError({
              message: "The server returned an invalid result.",
              needsSignIn: false,
            }),
        }),
      ),
    );

  return { listTools, callTool, ended: Deferred.await(ended) };
});
