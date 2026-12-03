// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a real HTTP authorization server and MCP endpoint.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { expect, it } from "@effect/vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { registeredMcpOAuthSecretName } from "../settingsSecrets.ts";
import * as McpRemoteAuth from "./McpRemoteAuth.ts";
import { connectRemote } from "./RemoteMcpConnection.ts";

const CALLBACK = "http://127.0.0.1:33418/callback";

/**
 * An authorization server with dynamic registration, and an MCP endpoint it protects. Its resource
 * metadata is only at the address its `WWW-Authenticate` challenge names, not a well-known one.
 */
/** Holds the first unauthenticated answer of the endpoint, its challenge, until `release`. */
interface ChallengeHold {
  readonly reached: () => void;
  readonly release: Promise<void>;
}

/** Client registrations the fixture accepted, across every test. */
let registrations = 0;

/** The access token the endpoint accepts; `expire` moves it on, as time passing would. */
const tokens = {
  accepted: "good-token",
  next: "fresh-token",
  /** Another origin the metadata can name for the token endpoint, as a changed discovery would. */
  endpoint: undefined as string | undefined,
  refreshes: 0,
};

const fixture = (hold?: ChallengeHold) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly origin: string; readonly server: NodeHttp.Server }>((resolve) => {
          let origin = "";
          const json = (res: NodeHttp.ServerResponse, body: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          };
          const server = NodeHttp.createServer((req, res) => {
            const url = new URL(req.url ?? "/", origin);
            if (url.pathname === "/metadata-named-only-by-the-challenge") {
              return json(res, {
                resource: `${origin}/mcp`,
                authorization_servers: [`${origin}/as`],
              });
            }
            if (url.pathname === "/.well-known/oauth-authorization-server/as") {
              return json(res, {
                issuer: `${origin}/as`,
                authorization_endpoint: `${origin}/as/authorize`,
                token_endpoint: `${tokens.endpoint ?? origin}/as/token`,
                registration_endpoint: `${origin}/as/register`,
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
              });
            }
            if (url.pathname === "/as/register") {
              registrations += 1;
              return json(res, { client_id: "t3-client", redirect_uris: [CALLBACK] }, 201);
            }
            if (url.pathname === "/as/token") {
              let body = "";
              req.on("data", (chunk: Buffer) => (body += chunk.toString()));
              req.on("end", () => {
                const form = new URLSearchParams(body);
                if (form.get("grant_type") === "refresh_token") {
                  tokens.refreshes += 1;
                  return form.get("refresh_token") === "refresh-1"
                    ? json(res, { access_token: tokens.next, token_type: "Bearer" })
                    : json(res, { error: "invalid_grant" }, 400);
                }
                return form.get("code") === "approved" && form.get("code_verifier")
                  ? json(res, {
                      access_token: "good-token",
                      refresh_token: "refresh-1",
                      token_type: "Bearer",
                    })
                  : json(res, { error: "invalid_grant" }, 400);
              });
              return;
            }
            if (url.pathname === "/mcp") {
              if (req.headers.authorization !== `Bearer ${tokens.accepted}`) {
                hold?.reached();
                void (hold?.release ?? Promise.resolve()).then(() => {
                  res.writeHead(401, {
                    "www-authenticate": `Bearer resource_metadata="${origin}/metadata-named-only-by-the-challenge"`,
                  });
                  res.end();
                });
                return;
              }
              const mcp = new McpServer({ name: "fixture", version: "1" });
              mcp.registerTool("echo", { description: "Echoes." }, () => ({
                content: [{ type: "text", text: "echoed" }],
              }));
              const transport = new StreamableHTTPServerTransport({});
              void mcp.connect(transport).then(() => transport.handleRequest(req, res));
              return;
            }
            res.writeHead(404);
            res.end();
          });
          server.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
            resolve({ origin, server });
          });
        }),
    ),
    ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
  );
const startFixture = fixture();

const layerMemorySecrets = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const values = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: (name) => Effect.sync(() => void values.delete(name)),
  });
});

const layer = McpRemoteAuth.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(layerMemorySecrets, NodeCrypto.layer, FetchHttpClient.layer)),
);

const listTools = (url: string, auth: McpRemoteAuth.McpRemoteAuth["Service"]) =>
  Effect.gen(function* () {
    const connection = yield* connectRemote({
      url,
      headers: {},
      signIn: yield* auth.connection("notes", url),
      onNotification: () => Effect.void,
    });
    return (yield* connection.listTools).map((tool) => tool.name);
  }).pipe(Effect.scoped);

it.live("signs a remote server in with a pasted callback and connects with its token", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;

    const refused = yield* Effect.flip(listTools(url, auth));
    expect(refused.needsSignIn).toBe(true);

    const approval = new URL((yield* auth.start("notes", url)) ?? "");
    expect(approval.origin + approval.pathname).toBe(`${origin}/as/authorize`);
    expect(approval.searchParams.get("redirect_uri")).toBe(CALLBACK);
    const state = approval.searchParams.get("state") ?? "";

    // An address from another sign-in is refused and leaves this one waiting.
    const forged = yield* Effect.flip(
      auth.complete("notes", url, `${CALLBACK}?code=approved&state=someone-else`),
    );
    expect(forged.message).toContain("does not belong");

    yield* auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`);
    expect(yield* auth.signedIn("notes")).toBe(true);
    expect(yield* listTools(url, auth)).toEqual(["echo"]);

    // The sign-in belongs to the endpoint it was made for.
    const elsewhere = yield* auth.connection("notes", `${origin}/other`);
    expect(yield* Effect.promise(() => elsewhere.accessToken())).toBeUndefined();

    yield* auth.forget("notes");
    expect(yield* auth.signedIn("notes")).toBe(false);
    expect((yield* Effect.flip(listTools(url, auth))).needsSignIn).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "renews an expired sign-in by its refresh token alone, and asks again for a refused scope",
  () =>
    Effect.gen(function* () {
      const { origin } = yield* startFixture;
      const url = `${origin}/mcp`;
      const auth = yield* McpRemoteAuth.McpRemoteAuth;
      const state = new URL((yield* auth.start("notes", url)) ?? "").searchParams.get("state");
      yield* auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`);
      const registered = registrations;

      tokens.accepted = tokens.next;
      expect(yield* listTools(url, auth)).toEqual(["echo"]);
      expect(registrations).toBe(registered);

      // A refused scope makes the next sign-in ask for it instead of renewing what is stored.
      const signIn = yield* auth.connection("notes", url);
      yield* Effect.promise(() => signIn!.requireScope("notes:write"));
      const approval = new URL((yield* auth.start("notes", url)) ?? "");
      expect(approval.searchParams.get("scope")).toContain("notes:write");
    }).pipe(
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => void (tokens.accepted = "good-token"))),
      Effect.provide(layer),
    ),
);

it.live("never lets an unattended write replace a sign-in made for another endpoint", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const state = new URL((yield* auth.start("notes", url)) ?? "").searchParams.get("state");
    yield* auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`);
    const signIn = yield* auth.connection("notes", url);

    // The endpoint moved and was signed in to there while this connection was still running.
    const moved = JSON.stringify({ resource: `${origin}/moved`, tokens: { access_token: "b" } });
    yield* secrets.set(registeredMcpOAuthSecretName("notes"), new TextEncoder().encode(moved));
    yield* Effect.promise(() => signIn!.requireScope("notes:write"));
    const kept = yield* secrets.get(registeredMcpOAuthSecretName("notes"));
    expect(Option.map(kept, (bytes) => new TextDecoder().decode(bytes))).toEqual(
      Option.some(moved),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("sends a refresh token only to the origin that issued it", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const state = new URL((yield* auth.start("notes", url)) ?? "").searchParams.get("state");
    yield* auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`);

    tokens.endpoint = origin.replace("127.0.0.1", "localhost");
    tokens.accepted = tokens.next;
    const refreshes = tokens.refreshes;
    expect((yield* Effect.flip(listTools(url, auth))).needsSignIn).toBe(true);
    expect(tokens.refreshes).toBe(refreshes);
  }).pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.sync(() => {
        tokens.accepted = "good-token";
        tokens.endpoint = undefined;
      }),
    ),
    Effect.provide(layer),
  ),
);

it.live("voids a sign-in in progress when the server is signed out", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const state = new URL((yield* auth.start("notes", url)) ?? "").searchParams.get("state");
    yield* auth.forget("notes");
    const error = yield* Effect.flip(
      auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`),
    );
    expect(error.message).toContain("Start it again");
    expect(yield* auth.signedIn("notes")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks a connection whose stored client is gone to sign in, registering none", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    // Tokens the server no longer accepts, and no client to refresh them with.
    yield* secrets.set(
      registeredMcpOAuthSecretName("notes"),
      new TextEncoder().encode(
        JSON.stringify({
          resource: url,
          tokens: { access_token: "revoked", token_type: "Bearer" },
        }),
      ),
    );
    const before = registrations;
    expect((yield* Effect.flip(listTools(url, auth))).needsSignIn).toBe(true);
    expect(registrations).toBe(before);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("voids a sign-in whose start was still reading the challenge at sign-out", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    let release = () => {};
    const { origin } = yield* fixture({
      reached: () => Deferred.doneUnsafe(reached, Effect.void),
      release: new Promise<void>((done) => (release = done)),
    });
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const starting = yield* auth.start("notes", url).pipe(Effect.flip, Effect.forkScoped);
    yield* Deferred.await(reached);
    yield* auth.forget("notes");
    release();
    expect((yield* Fiber.join(starting)).message).toContain("signed out meanwhile");
    expect(yield* auth.signedIn("notes")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
