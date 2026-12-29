// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a real HTTP authorization server and MCP endpoint.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeStreamConsumers from "node:stream/consumers";
import { expect, it } from "@effect/vitest";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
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
import { echo, serve } from "./fixtures/remoteEndpoint.ts";

const CALLBACK = "http://127.0.0.1:33418/callback";
const grantName = registeredMcpOAuthSecretName("notes");
const callback = (state: string | null) => `${CALLBACK}?code=approved&state=${state}`;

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

const startFixture = Effect.gen(function* () {
  const tokens = {
    registrations: 0,
    metadataHold: undefined as { reached: () => void; release: Promise<void> } | undefined,
    accepted: "good-token",
    next: "fresh-token",
    /** Another origin the metadata can name for the token endpoint, as a changed discovery would. */
    endpoint: undefined as string | undefined,
    refreshes: 0,
  };

  const { origin } = yield* serve(async (req, res, origin) => {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/metadata-named-only-by-the-challenge") {
      const hold = tokens.metadataHold;
      hold?.reached();
      if (hold) await hold.release;
      return json({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/as`] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server/as") {
      return json({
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
      const body = await NodeStreamConsumers.text(req);
      const asked = (JSON.parse(body) as { grant_types?: Array<string> }).grant_types;
      if (asked?.includes("refresh_token")) {
        return json({ error: "invalid_client_metadata" }, 400);
      }
      tokens.registrations += 1;
      return json({ client_id: "t3-client", redirect_uris: [CALLBACK] }, 201);
    }
    if (url.pathname === "/as/token") {
      const form = new URLSearchParams(await NodeStreamConsumers.text(req));
      if (form.get("grant_type") === "refresh_token") {
        tokens.refreshes += 1;
        return form.get("refresh_token") === "refresh-1"
          ? json({ access_token: tokens.next, token_type: "Bearer" })
          : json({ error: "invalid_grant" }, 400);
      }
      return form.get("code") === "approved" && form.get("code_verifier")
        ? json({
            access_token: "good-token",
            refresh_token: "refresh-1",
            token_type: "Bearer",
          })
        : json({ error: "invalid_grant" }, 400);
    }
    if (url.pathname === "/mcp") {
      if (req.headers.authorization !== `Bearer ${tokens.accepted}`) {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${origin}/metadata-named-only-by-the-challenge"`,
        });
        res.end();
        return;
      }
      return echo(req, res);
    }
    res.writeHead(404);
    res.end();
  });
  const auth = yield* McpRemoteAuth.McpRemoteAuth;
  const url = `${origin}/mcp`;
  const listTools = Effect.gen(function* () {
    const connection = yield* connectRemote({
      url,
      headers: {},
      signIn: yield* auth.connection("notes", url),
      onNotification: () => Effect.void,
    });
    return (yield* connection.listTools).map((tool) => tool.name);
  }).pipe(Effect.scoped);
  const challenge = Effect.flip(listTools);
  const start = auth.start("notes", url).pipe(Effect.map((link) => new URL(link)));
  const signIn = Effect.gen(function* () {
    yield* challenge;
    yield* auth.complete("notes", url, callback((yield* start).searchParams.get("state")));
  });
  return { origin, url, auth, tokens, listTools, challenge, start, signIn };
});

it.live("signs a remote server in with a pasted callback and connects with its token", () =>
  Effect.gen(function* () {
    const { url, origin, auth, start, listTools, challenge } = yield* startFixture;

    // The resource metadata is only where the refused request's challenge pointed.
    expect((yield* challenge).needsSignIn).toBe(true);

    const approval = yield* start;
    // A sign-in started from another browser and declined there leaves this one open.
    const other = (yield* start).searchParams.get("state");
    const declined = yield* Effect.flip(
      auth.complete("notes", url, `${CALLBACK}?error=access_denied&state=${other}`),
    );
    expect(declined.message).toContain("not approved");
    expect(approval.origin + approval.pathname).toBe(`${origin}/as/authorize`);
    expect(approval.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(approval.searchParams.get("resource")).toBe(url);
    const state = approval.searchParams.get("state") ?? "";

    // Completed after the server's address changed, it says so, and the sign-in stays open.
    const moved = yield* Effect.flip(auth.complete("notes", `${origin}/other`, callback(state)));
    expect(moved.message).toContain("address changed");

    // An address from another sign-in is refused and leaves this one waiting.
    const forged = yield* Effect.flip(auth.complete("notes", url, callback("someone-else")));
    expect(forged.message).toContain("does not belong");

    yield* auth.complete("notes", url, callback(state));
    expect(yield* auth.signedIn("notes")).toBe(true);
    expect(yield* listTools).toEqual(["echo"]);

    // The sign-in belongs to the endpoint it was made for.
    const elsewhere = yield* auth.connection("notes", `${origin}/other`);
    expect(elsewhere.accessToken()).toBeUndefined();

    yield* auth.forget("notes");
    expect(yield* auth.signedIn("notes")).toBe(false);
    expect((yield* challenge).needsSignIn).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "renews at the token endpoint found at sign-in, registering nothing, whatever discovery says later",
  () =>
    Effect.gen(function* () {
      const { origin, tokens, signIn, listTools } = yield* startFixture;
      yield* signIn;
      const registered = tokens.registrations;
      const refreshes = tokens.refreshes;

      // Discovery now names another token endpoint; the refresh token still goes where it was issued.
      tokens.endpoint = origin.replace("127.0.0.1", "localhost");
      tokens.accepted = tokens.next;
      expect(yield* listTools).toEqual(["echo"]);
      expect(tokens.refreshes).toBe(refreshes + 1);
      expect(tokens.registrations).toBe(registered);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks again at the next sign-in for a scope a request was refused for", () =>
  Effect.gen(function* () {
    const { url, auth, start, signIn } = yield* startFixture;
    yield* signIn;
    const connection = yield* auth.connection("notes", url);
    connection.refused({ scope: "notes:write" });
    const approval = yield* start;
    expect(approval.searchParams.get("scope")).toContain("notes:write");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("never renews over a sign-in made for another endpoint meanwhile", () =>
  Effect.gen(function* () {
    const { url, origin, auth, signIn } = yield* startFixture;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* signIn;
    const connection = yield* auth.connection("notes", url);

    // The endpoint moved and was signed in to there while this connection was still running.
    const moved = JSON.stringify({ resource: `${origin}/moved`, tokens: { access_token: "b" } });
    yield* secrets.set(grantName, new TextEncoder().encode(moved));
    const failed = yield* Effect.flip(
      Effect.tryPromise({ try: () => connection.refresh(), catch: (cause) => ({ cause }) }),
    );
    expect(failed.cause).toBeInstanceOf(UnauthorizedError);
    const kept = yield* secrets.get(grantName);
    expect(kept).toEqual(Option.some(new TextEncoder().encode(moved)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("voids a sign-in in progress when the server is signed out", () =>
  Effect.gen(function* () {
    const { url, auth, start, challenge } = yield* startFixture;
    yield* challenge;
    const state = (yield* start).searchParams.get("state");
    yield* auth.forget("notes");
    const error = yield* Effect.flip(auth.complete("notes", url, callback(state)));
    expect(error.message).toContain("Start it again");
    expect(yield* auth.signedIn("notes")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks a connection it cannot renew to sign in, registering no client", () =>
  Effect.gen(function* () {
    const { url, origin, tokens, challenge } = yield* startFixture;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    // Tokens the server no longer accepts, and no refresh token to renew them with.
    const revoked = JSON.stringify({
      resource: url,
      authorizationServer: `${origin}/as`,
      client: { client_id: "t3-client" },
      tokens: { access_token: "revoked", token_type: "Bearer" },
    });
    yield* secrets.set(grantName, new TextEncoder().encode(revoked));
    const before = tokens.registrations;
    expect((yield* challenge).needsSignIn).toBe(true);
    expect(tokens.registrations).toBe(before);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("voids a sign-in whose start was still discovering at sign-out", () =>
  Effect.gen(function* () {
    const { auth, tokens, start, challenge } = yield* startFixture;
    yield* challenge;
    const reached = yield* Deferred.make<void>();
    let release = () => {};
    tokens.metadataHold = {
      reached: () => Deferred.doneUnsafe(reached, Effect.void),
      release: new Promise<void>((done) => (release = done)),
    };
    const starting = yield* start.pipe(Effect.flip, Effect.forkScoped);
    yield* Deferred.await(reached);
    yield* auth.forget("notes");
    release();
    expect((yield* Fiber.join(starting)).message).toContain("signed out meanwhile");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
