import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  extractWWWAuthenticateParams,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  credentialedFetch,
  RefusedRequest,
} from "@t3tools/source-control-core/server/credentialedFetch";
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

/** The server refused a key the user set as one of its headers, which no sign-in replaces. */
class KeyRefused extends Schema.TaggedError<KeyRefused>()("KeyRefused", {}) {}
const isKeyRefused = Schema.is(KeyRefused);

/**
 * A failure in fixed words by kind. Transport errors can quote a response body that echoes what
 * was sent, such as a key, so their text never reaches settings, the UI or logs. Only a tool
 * call's protocol error keeps the server's text, which answers the agent that made the call.
 */
const remoteError = (cause: unknown, errorText: "own" | "fixed" = "fixed") => {
  const unauthorized =
    cause instanceof UnauthorizedError ||
    (cause instanceof StreamableHTTPError && cause.code === 401);
  return new RemoteMcpError({
    message: unauthorized
      ? "The server needs you to sign in."
      : isKeyRefused(cause)
        ? "The server refused the key set for it. Check its settings."
        : cause instanceof StreamableHTTPError && cause.code !== undefined && cause.code > 0
          ? `The server answered HTTP ${cause.code}.`
          : cause instanceof McpError
            ? errorText === "own"
              ? cause.message
              : `The server refused the request (MCP error ${cause.code}).`
            : cause instanceof RefusedRequest
              ? cause.message
              : "The server could not be reached.",
    needsSignIn: unauthorized,
  });
};

/** A stored OAuth sign-in a connection sends, and renews when the server refuses it. */
export interface RemoteSignIn {
  readonly accessToken: () => string | undefined;
  /** Renews the access token; fails with `UnauthorizedError` when only signing in again would. */
  readonly refresh: () => Promise<void>;
  /** Notes what a refused request's challenge asked for, for the next sign-in. */
  readonly refused: (challenge: {
    readonly resourceMetadataUrl?: URL | undefined;
    readonly scope?: string | undefined;
  }) => void;
}

/** The server no longer knows the session, as after a restart; a new one may succeed. */
const isLostSession = (cause: unknown) =>
  cause instanceof StreamableHTTPError && cause.code === 404;

const signInAgain = new RemoteMcpError({
  message: "The server needs you to sign in.",
  needsSignIn: true,
});
const scopeError = new RemoteMcpError({
  message: "The server needs more access. Sign in again to grant it.",
  needsSignIn: true,
});

/**
 * A Streamable HTTP connection to a remote MCP server, shaped like the stdio one: list tools,
 * call a tool, and learn when it ended. A request that finds its session gone opens a new one, and
 * one the server refuses renews the sign-in; either is shared by every request waiting on it and
 * the request is tried once more. A failed retry, or a sign-in that cannot renew, ends it.
 */
export const connectRemote = Effect.fn("RemoteMcpConnection.connect")(function* (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The headers carry a key the user set. */
  readonly keyed?: boolean | undefined;
  readonly signIn: RemoteSignIn;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}) {
  const ended = yield* Deferred.make<RemoteMcpError>();
  const end = (error: RemoteMcpError) => Deferred.doneUnsafe(ended, Effect.succeed(error));
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const endpoint = new URL(input.url);
  const { signIn } = input;
  // Set once the server refuses a request for a scope this sign-in lacks; only signing in again,
  // asking for that scope, can help, so the connection ends asking for it.
  let scopeRequired = false;
  // The server's own headers, such as an API key, and the sign-in go to the endpoint alone.
  const bound = credentialedFetch({
    origin: endpoint.origin,
    pathname: endpoint.pathname,
    headers: async () => {
      const token = signIn.accessToken();
      return token === undefined
        ? input.headers
        : { ...input.headers, authorization: `Bearer ${token}` };
    },
  });
  // Renewal and refusals are handled here, beneath the SDK, so every request it makes is covered,
  // the background notification stream included. Requests refused together share one renewal.
  let refreshing: Promise<void> | undefined;
  const fetch: typeof bound = async (url, init) => {
    const sent = signIn.accessToken();
    let response = await bound(url, init);
    // A key refused with no sign-in offered is the key's problem; a challenge that names sign-in
    // metadata still asks for one, as from an endpoint that takes either.
    if (
      response.status === 401 &&
      input.keyed === true &&
      sent === undefined &&
      extractWWWAuthenticateParams(response).resourceMetadataUrl === undefined
    ) {
      await response.body?.cancel();
      const refused = new KeyRefused({});
      end(remoteError(refused));
      throw refused;
    }
    if (response.status === 401) {
      signIn.refused(extractWWWAuthenticateParams(response));
      await response.body?.cancel();
      try {
        // A request sent before a renewal finished just goes again with the renewed token.
        if (signIn.accessToken() === sent) {
          refreshing ??= signIn.refresh().finally(() => {
            refreshing = undefined;
          });
          await refreshing;
        }
      } catch (cause) {
        if (cause instanceof UnauthorizedError) end(signInAgain);
        throw cause;
      }
      response = await bound(url, init);
      // Refused again with a renewed token: only signing in again can help, whichever request
      // it was, so the connection ends rather than staying listed as running.
      if (response.status === 401) end(signInAgain);
    }
    // Seen on any request, the background stream included, so it ends the connection at once.
    if (response.status === 403) {
      const { error, scope, resourceMetadataUrl } = extractWWWAuthenticateParams(response);
      if (error === "insufficient_scope") {
        scopeRequired = true;
        signIn.refused({ scope, resourceMetadataUrl });
        end(scopeError);
      }
    }
    return response;
  };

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
      await client.connect(new StreamableHTTPClientTransport(endpoint, { fetch }));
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

  /** A failure as clients see it: a refused scope, wherever it happened, asks to sign in again. */
  const failureOf = (cause: unknown, errorText: "own" | "fixed" = "fixed") =>
    scopeRequired ? scopeError : remoteError(cause, errorText);

  let current = yield* Effect.tryPromise({ try: open, catch: (cause) => failureOf(cause) });
  const watchClose = (client: Client) => {
    // Only the client in use ends the connection; one replaced after a lost session does not.
    client.onclose = () => {
      if (client !== current) return;
      end(new RemoteMcpError({ message: "The connection closed.", needsSignIn: false }));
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

  // A request whose session is gone, or a new session that could not be opened, leaves nothing
  // to send to: the connection ends rather than staying listed as running.
  const settle = <A>(
    request: (client: Client) => Promise<A>,
    errorText: "own" | "fixed" = "fixed",
  ) =>
    Effect.tryPromise({
      try: async () => {
        const client = current;
        try {
          return { value: await request(client) } as const;
        } catch (cause) {
          if (!isLostSession(cause)) throw cause;
          const fresh = await replace(client).catch((reopen: unknown) => {
            throw { reopen };
          });
          return { value: await request(fresh) } as const;
        }
      },
      catch: (thrown) => {
        const reopened = typeof thrown === "object" && thrown !== null && "reopen" in thrown;
        const cause = reopened ? thrown.reopen : thrown;
        return { ends: reopened || isLostSession(cause), cause };
      },
    }).pipe(
      Effect.map(({ value }) => value),
      Effect.tapError(({ ends, cause }) => {
        // What ends the connection is shown to clients, so it is always in fixed words.
        const error = failureOf(cause);
        return ends || error.needsSignIn ? Deferred.succeed(ended, error) : Effect.void;
      }),
      Effect.mapError(({ cause }) => failureOf(cause, errorText)),
    );

  const listTools = Effect.gen(function* () {
    const collected: Array<McpSchema.Tool> = [];
    const seen = new Set<string>();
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
      // A server that hands back a cursor it gave before would page forever.
      cursor =
        page.nextCursor !== undefined && seen.has(page.nextCursor) ? undefined : page.nextCursor;
      if (cursor !== undefined) seen.add(cursor);
    } while (cursor !== undefined);
    return collected;
  });

  const callTool = (name: string, args: Readonly<Record<string, unknown>>) =>
    settle((client) => client.callTool({ name, arguments: { ...args } }), "own").pipe(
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
