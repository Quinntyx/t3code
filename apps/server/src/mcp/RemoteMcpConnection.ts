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

export class RemoteMcpError extends Schema.TaggedError<RemoteMcpError>()("RemoteMcpError", {
  message: Schema.String,
  needsSignIn: Schema.Boolean,
}) {}

const decodeCallToolResult = Schema.decodeUnknownSync(McpSchema.CallToolResult);

/** The server refused a key the user set as one of its headers, which no sign-in replaces. */
class KeyRefused extends Schema.TaggedError<KeyRefused>()("KeyRefused", {}) {}
const isKeyRefused = Schema.is(KeyRefused);

/** Transport errors may echo keys. Only tool protocol errors may reach the calling agent. */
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

/** Concurrent requests share session recovery and token renewal. Each retries at most once. */
export const connectRemote = Effect.fn("RemoteMcpConnection.connect")(function* (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly keyed?: boolean | undefined;
  readonly signIn: RemoteSignIn;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}) {
  const ended = yield* Deferred.make<RemoteMcpError>();
  const end = (error: RemoteMcpError) => Deferred.doneUnsafe(ended, Effect.succeed(error));
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const endpoint = new URL(input.url);
  const { signIn } = input;
  // Only a new sign-in can add a missing scope.
  let scopeRequired = false;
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
  // Handle refusals below the SDK to cover its background notification stream too.
  let refreshing: Promise<void> | undefined;
  const fetch: typeof bound = async (url, init) => {
    const sent = signIn.accessToken();
    let response = await bound(url, init);
    if (response.status === 401) {
      const challenge = extractWWWAuthenticateParams(response);
      // An endpoint that takes either a key or a sign-in can still advertise the latter.
      if (input.keyed && sent === undefined && challenge.resourceMetadataUrl === undefined) {
        await response.body?.cancel();
        const refused = new KeyRefused({});
        end(remoteError(refused));
        throw refused;
      }
      signIn.refused(challenge);
      await response.body?.cancel();
      try {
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
      // A second refusal after renewal requires a new sign-in.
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

  // Close even clients that finish connecting after their scope ends.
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
    client.fallbackNotificationHandler = ({ method, params }) =>
      run(input.onNotification(method, params));
    clients.add(client);
    try {
      await client.connect(new StreamableHTTPClientTransport(endpoint, { fetch }));
      if (closed) throw new Error("The connection was stopped.");
      return client;
    } catch (cause) {
      discard(client);
      throw cause;
    }
  };

  const failureOf = (cause: unknown, errorText: "own" | "fixed" = "fixed") =>
    scopeRequired ? scopeError : remoteError(cause, errorText);

  const watchClose = (client: Client) => {
    // Only the client in use ends the connection; one replaced after a lost session does not.
    client.onclose = () => {
      if (client !== current) return;
      end(new RemoteMcpError({ message: "The connection closed.", needsSignIn: false }));
    };
    return client;
  };
  let current = watchClose(
    yield* Effect.tryPromise({ try: open, catch: (cause) => failureOf(cause) }),
  );

  let reopening: Promise<Client> | undefined;
  const reopen = async (stale: Client) => {
    try {
      current = watchClose(await open());
      discard(stale);
      return current;
    } catch (cause) {
      end(failureOf(cause));
      throw cause;
    } finally {
      reopening = undefined;
    }
  };

  // A failed recovery must not leave the server listed as running.
  const settle = <A>(
    request: (client: Client) => Promise<A>,
    errorText: "own" | "fixed" = "fixed",
  ) =>
    Effect.tryPromise({
      try: async () => {
        const client = current;
        try {
          return await request(client);
        } catch (cause) {
          if (!isLostSession(cause)) throw cause;
          if (client === current) await (reopening ??= reopen(client));
          return request(current);
        }
      },
      catch: (cause) => {
        // Users see fixed words even when the agent can read its tool's protocol error.
        const error = failureOf(cause);
        if (isLostSession(cause) || error.needsSignIn) end(error);
        return errorText === "fixed" ? error : failureOf(cause, errorText);
      },
    });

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
      cursor = page.nextCursor;
      if (cursor === undefined || seen.has(cursor)) break;
      seen.add(cursor);
    } while (true);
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
