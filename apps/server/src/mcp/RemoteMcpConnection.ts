import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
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
 * `fetch` that adds the server's own headers, such as an API key, only to requests for the MCP
 * endpoint itself. The SDK also fetches sign-in metadata and tokens, which may be elsewhere.
 */
const endpointFetch =
  (endpoint: URL, headers: Readonly<Record<string, string>>): FetchLike =>
  (url, init) => {
    const target = new URL(url);
    const merged = new Headers(init?.headers);
    const scoped =
      Object.keys(headers).length > 0 &&
      target.origin === endpoint.origin &&
      target.pathname === endpoint.pathname;
    if (scoped) {
      for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    }
    // A redirect would carry the headers to wherever it points, so a request with them gets none.
    // @effect-diagnostics-next-line globalFetch:off -- The SDK takes a fetch function; this only scopes headers.
    return fetch(url, { ...init, headers: merged, ...(scoped ? { redirect: "error" } : {}) });
  };

/** The server no longer knows the session, as after a restart; a new one may succeed. */
const isLostSession = (cause: unknown) =>
  cause instanceof StreamableHTTPError && cause.code === 404;

/**
 * A Streamable HTTP connection to a remote MCP server, shaped like the stdio one: list tools,
 * call a tool, and learn when it ended. A request that finds its session gone opens a new one
 * and is tried once more; a failed retry, or a refused sign-in, ends the connection.
 */
export const connectRemote = Effect.fn("RemoteMcpConnection.connect")(function* (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authProvider: OAuthClientProvider | undefined;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}) {
  const ended = yield* Deferred.make<RemoteMcpError>();
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const endpoint = new URL(input.url);

  // Every client this connection creates, still connecting or not, closes with its scope; one that
  // finishes connecting after the scope closed is closed at once instead of left running.
  const clients = new Set<Client>();
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      await Promise.allSettled([...clients].map((client) => client.close()));
    }),
  );
  const discard = (client: Client) => {
    clients.delete(client);
    void client.close().catch(() => undefined);
  };

  const open = async () => {
    const client = new Client({ name: "t3-code", version: "1" }, { capabilities: {} });
    client.fallbackNotificationHandler = async (notification) => {
      await run(input.onNotification(notification.method, notification.params));
    };
    clients.add(client);
    try {
      await client.connect(
        new StreamableHTTPClientTransport(endpoint, {
          ...(input.authProvider === undefined ? {} : { authProvider: input.authProvider }),
          fetch: endpointFetch(endpoint, input.headers),
        }),
      );
    } catch (cause) {
      discard(client);
      throw cause;
    }
    if (closed) {
      discard(client);
      throw new Error("The connection was stopped.");
    }
    return client;
  };

  let current = yield* Effect.tryPromise({ try: open, catch: remoteError });
  const watchClose = (client: Client) => {
    // Only the client in use ends the connection; one replaced after a lost session does not.
    client.onclose = () => {
      if (client !== current) return;
      Deferred.doneUnsafe(
        ended,
        Effect.succeed(
          new RemoteMcpError({ message: "The connection closed.", needsSignIn: false }),
        ),
      );
    };
  };
  watchClose(current);

  // Requests that find the same session gone share one new session rather than opening several.
  let reopening: Promise<Client> | undefined;
  const replace = (stale: Client) => {
    if (stale !== current) return Promise.resolve(current);
    reopening ??= open()
      .then((fresh) => {
        current = fresh;
        watchClose(fresh);
        discard(stale);
        return fresh;
      })
      .finally(() => {
        reopening = undefined;
      });
    return reopening;
  };

  const settle = <A>(request: (client: Client) => Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        const client = current;
        try {
          return await request(client);
        } catch (cause) {
          if (!isLostSession(cause)) throw cause;
          return await request(await replace(client));
        }
      },
      catch: (cause) => ({ cause, error: remoteError(cause) }),
    }).pipe(
      Effect.tapError(({ cause, error }) =>
        error.needsSignIn || isLostSession(cause) ? Deferred.succeed(ended, error) : Effect.void,
      ),
      Effect.mapError(({ error }) => error),
    );

  const listTools = Effect.gen(function* () {
    const collected: Array<McpSchema.Tool> = [];
    let cursor: string | undefined;
    do {
      const page = yield* settle((client) =>
        client.listTools(cursor === undefined ? {} : { cursor }),
      );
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
    settle((client) => client.callTool({ name, arguments: { ...args } })).pipe(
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
