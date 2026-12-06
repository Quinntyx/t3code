// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a real HTTP authorization server and MCP endpoint.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { expect, it } from "@effect/vitest";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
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

/** While set, the resource metadata answers only once `release` resolves; `reached` says it waits. */
let metadataHold: { readonly reached: () => void; readonly release: Promise<void> } | undefined;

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

/**
 * An authorization server with dynamic registration, and an MCP endpoint it protects. Its resource
 * metadata is only at the address its `WWW-Authenticate` challenge names, not a well-known one.
 */
const fixture = () =>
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
              const hold = metadataHold;
              hold?.reached();
              void (hold?.release ?? Promise.resolve()).then(() =>
                json(res, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/as`] }),
              );
              return;
            }
            if (url.pathname === "/.well-known/oauth-authorization-server/as") {
              return json(res, {
                issuer: `${origin}/as`,
                authorization_endpoint: `${origin}/as/authorize`,
                token_endpoint: `${tokens.endpoint ?? origin}/as/token`,
                registration_endpoint: `${origin}/as/register`,
                response_types_supported: ["code"],
                // It refuses a client asking for a grant it does not list, as some servers do.
                grant_types_supported: ["authorization_code"],
                code_challenge_methods_supported: ["S256"],
              });
            }
            if (url.pathname === "/as/register") {
              let body = "";
              req.on("data", (chunk: Buffer) => (body += chunk.toString()));
              req.on("end", () => {
                const asked = (JSON.parse(body) as { grant_types?: Array<string> }).grant_types;
                if (asked?.includes("refresh_token")) {
                  return json(res, { error: "invalid_client_metadata" }, 400);
                }
                registrations += 1;
                json(res, { client_id: "t3-client", redirect_uris: [CALLBACK] }, 201);
              });
              return;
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
                res.writeHead(401, {
                  "www-authenticate": `Bearer resource_metadata="${origin}/metadata-named-only-by-the-challenge"`,
                });
                res.end();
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

/** Signs `notes` in to `url`, from the challenge a refused connection recorded. */
const signIn = (url: string, auth: McpRemoteAuth.McpRemoteAuth["Service"]) =>
  Effect.gen(function* () {
    yield* Effect.flip(listTools(url, auth));
    const state = new URL(yield* auth.start("notes", url)).searchParams.get("state");
    yield* auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`);
  });

it.live("signs a remote server in with a pasted callback and connects with its token", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;

    // The resource metadata is only where the refused request's challenge pointed.
    const refused = yield* Effect.flip(listTools(url, auth));
    expect(refused.needsSignIn).toBe(true);

    const approval = new URL(yield* auth.start("notes", url));
    // A sign-in started from another browser and declined there leaves this one open.
    const other = new URL(yield* auth.start("notes", url)).searchParams.get("state");
    const declined = yield* Effect.flip(
      auth.complete("notes", url, `${CALLBACK}?error=access_denied&state=${other}`),
    );
    expect(declined.message).toContain("not approved");
    expect(approval.origin + approval.pathname).toBe(`${origin}/as/authorize`);
    expect(approval.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(approval.searchParams.get("resource")).toBe(url);
    const state = approval.searchParams.get("state") ?? "";

    // Completed after the server's address changed, it says so, and the sign-in stays open.
    const moved = yield* Effect.flip(
      auth.complete("notes", `${origin}/other`, `${CALLBACK}?code=approved&state=${state}`),
    );
    expect(moved.message).toContain("address changed");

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
    expect(elsewhere.accessToken()).toBeUndefined();

    yield* auth.forget("notes");
    expect(yield* auth.signedIn("notes")).toBe(false);
    expect((yield* Effect.flip(listTools(url, auth))).needsSignIn).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "renews at the token endpoint found at sign-in, registering nothing, whatever discovery says later",
  () =>
    Effect.gen(function* () {
      const { origin } = yield* startFixture;
      const url = `${origin}/mcp`;
      const auth = yield* McpRemoteAuth.McpRemoteAuth;
      yield* signIn(url, auth);
      const registered = registrations;
      const refreshes = tokens.refreshes;

      // Discovery now names another token endpoint; the refresh token still goes where it was issued.
      tokens.endpoint = origin.replace("127.0.0.1", "localhost");
      tokens.accepted = tokens.next;
      expect(yield* listTools(url, auth)).toEqual(["echo"]);
      expect(tokens.refreshes).toBe(refreshes + 1);
      expect(registrations).toBe(registered);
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

it.live("asks again at the next sign-in for a scope a request was refused for", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    yield* signIn(url, auth);
    const connection = yield* auth.connection("notes", url);
    connection.refused({ scope: "notes:write" });
    const approval = new URL(yield* auth.start("notes", url));
    expect(approval.searchParams.get("scope")).toContain("notes:write");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("never renews over a sign-in made for another endpoint meanwhile", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* signIn(url, auth);
    const connection = yield* auth.connection("notes", url);

    // The endpoint moved and was signed in to there while this connection was still running.
    const moved = JSON.stringify({ resource: `${origin}/moved`, tokens: { access_token: "b" } });
    yield* secrets.set(registeredMcpOAuthSecretName("notes"), new TextEncoder().encode(moved));
    const failed = yield* Effect.flip(
      Effect.tryPromise({ try: () => connection.refresh(), catch: (cause) => ({ cause }) }),
    );
    expect(failed.cause).toBeInstanceOf(UnauthorizedError);
    const kept = yield* secrets.get(registeredMcpOAuthSecretName("notes"));
    expect(Option.map(kept, (bytes) => new TextDecoder().decode(bytes))).toEqual(
      Option.some(moved),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("voids a sign-in in progress when the server is signed out", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    yield* Effect.flip(listTools(url, auth));
    const state = new URL(yield* auth.start("notes", url)).searchParams.get("state");
    yield* auth.forget("notes");
    const error = yield* Effect.flip(
      auth.complete("notes", url, `${CALLBACK}?code=approved&state=${state}`),
    );
    expect(error.message).toContain("Start it again");
    expect(yield* auth.signedIn("notes")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks a connection it cannot renew to sign in, registering no client", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    // Tokens the server no longer accepts, and no refresh token to renew them with.
    yield* secrets.set(
      registeredMcpOAuthSecretName("notes"),
      new TextEncoder().encode(
        JSON.stringify({
          resource: url,
          authorizationServer: `${origin}/as`,
          client: { client_id: "t3-client" },
          tokens: { access_token: "revoked", token_type: "Bearer" },
        }),
      ),
    );
    const before = registrations;
    expect((yield* Effect.flip(listTools(url, auth))).needsSignIn).toBe(true);
    expect(registrations).toBe(before);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("voids a sign-in whose start was still discovering at sign-out", () =>
  Effect.gen(function* () {
    const { origin } = yield* startFixture;
    const url = `${origin}/mcp`;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    yield* Effect.flip(listTools(url, auth));
    const reached = yield* Deferred.make<void>();
    let release = () => {};
    metadataHold = {
      reached: () => Deferred.doneUnsafe(reached, Effect.void),
      release: new Promise<void>((done) => (release = done)),
    };
    const starting = yield* auth.start("notes", url).pipe(Effect.flip, Effect.forkScoped);
    yield* Deferred.await(reached);
    yield* auth.forget("notes");
    release();
    expect((yield* Fiber.join(starting)).message).toContain("signed out meanwhile");
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Effect.sync(() => void (metadataHold = undefined))),
    Effect.provide(layer),
  ),
);
