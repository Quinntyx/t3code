// @effect-diagnostics nodeBuiltinImport:off -- The fixture is a real Streamable HTTP MCP endpoint.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";
import { expect, it } from "@effect/vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as Effect from "effect/Effect";

import { connectRemote } from "./RemoteMcpConnection.ts";

/**
 * A stateful MCP endpoint that wants an API key header. `restart` forgets every session, as a
 * server process that was redeployed does, so the next request with an old session gets 404;
 * `goDown` also refuses new sessions, as a host that went offline does. It also takes a bearer
 * token, and `rotate` makes it accept only a new one, as an expired access token is refused.
 */
const startEndpoint = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly url: string;
        readonly keysSeen: Array<string | undefined>;
        readonly restart: () => void;
        readonly goDown: () => void;
        readonly rotate: (token: string) => void;
        readonly requireScope: (scope: string) => void;
        readonly server: NodeHttp.Server;
      }>((resolve) => {
        const sessions = new Map<string, StreamableHTTPServerTransport>();
        const keysSeen: Array<string | undefined> = [];
        let down = false;
        let bearer = "t1";
        let scopeNeeded: string | undefined;
        const server = NodeHttp.createServer((req, res) => {
          const key = req.headers["x-api-key"];
          keysSeen.push(typeof key === "string" ? key : undefined);
          // A wrong key is refused plainly, as by an endpoint that takes only keys.
          if (typeof key === "string" && key !== "k") {
            res.writeHead(401);
            return res.end();
          }
          if (key !== "k" && req.headers.authorization !== `Bearer ${bearer}`) {
            res.writeHead(401, {
              "www-authenticate": 'Bearer resource_metadata="https://auth.example/meta"',
            });
            return res.end();
          }
          if (scopeNeeded !== undefined && key !== "k") {
            res.writeHead(403, {
              "www-authenticate": `Bearer error="insufficient_scope", scope="${scopeNeeded}"`,
            });
            return res.end();
          }
          const session = req.headers["mcp-session-id"];
          if (typeof session === "string") {
            const transport = sessions.get(session);
            if (transport === undefined) {
              res.writeHead(404);
              return res.end();
            }
            return void transport.handleRequest(req, res);
          }
          if (down) {
            res.writeHead(503);
            return res.end();
          }
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => NodeCrypto.randomUUID(),
            onsessioninitialized: (id) => void sessions.set(id, transport),
          });
          const mcp = new McpServer({ name: "fixture", version: "1" });
          mcp.registerTool("echo", { description: "Echoes." }, () => ({
            content: [{ type: "text", text: "echoed" }],
          }));
          void mcp.connect(transport).then(() => transport.handleRequest(req, res));
        });
        server.listen(0, "127.0.0.1", () => {
          const port = (server.address() as NodeNet.AddressInfo).port;
          resolve({
            url: `http://127.0.0.1:${port}/mcp`,
            keysSeen,
            restart: () => sessions.clear(),
            requireScope: (scope) => {
              scopeNeeded = scope;
            },
            rotate: (token) => {
              bearer = token;
            },
            goDown: () => {
              down = true;
              sessions.clear();
            },
            server,
          });
        });
      }),
  ),
  ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
);

it.live(
  "sends the server's key to its endpoint and opens a new session when the old one is gone",
  () =>
    Effect.gen(function* () {
      const endpoint = yield* startEndpoint;
      const connection = yield* connectRemote({
        url: endpoint.url,
        headers: { "x-api-key": "k" },
        signIn: { accessToken: () => undefined, refresh: async () => {}, refused: () => {} },
        onNotification: () => Effect.void,
      });
      const [echo] = yield* connection.listTools;
      expect(echo?.name).toBe("echo");
      expect(endpoint.keysSeen.every((key) => key === "k")).toBe(true);

      endpoint.restart();
      const result = yield* connection.callTool("echo", {});
      expect(result.content).toEqual([{ type: "text", text: "echoed" }]);

      // With no session to replace the lost one, the connection ends instead of staying listed.
      endpoint.goDown();
      yield* Effect.flip(connection.callTool("echo", {}));
      expect((yield* connection.ended).needsSignIn).toBe(false);

      // A key the user set that the server refuses is reported as the key, not as a sign-in.
      endpoint.restart();
      const refused = yield* Effect.flip(
        connectRemote({
          url: endpoint.url,
          headers: { "x-api-key": "wrong" },
          keyed: true,
          signIn: { accessToken: () => undefined, refresh: async () => {}, refused: () => {} },
          onNotification: () => Effect.void,
        }),
      );
      expect(refused).toMatchObject({
        needsSignIn: false,
        message: expect.stringContaining("key"),
      });
      // A keyed request answered with a sign-in challenge still asks to sign in.
      const challenged = yield* Effect.flip(
        connectRemote({
          url: endpoint.url,
          headers: { Authorization: "Bearer stale" },
          keyed: true,
          signIn: { accessToken: () => undefined, refresh: async () => {}, refused: () => {} },
          onNotification: () => Effect.void,
        }),
      );
      expect(challenged.needsSignIn).toBe(true);
    }).pipe(Effect.scoped),
);

it.live("renews a refused sign-in once for every request waiting on it", () =>
  Effect.gen(function* () {
    const endpoint = yield* startEndpoint;
    let token = "t1";
    let refreshes = 0;
    const required: Array<string> = [];
    const challenges: Array<string | undefined> = [];
    const refused = (challenge: { readonly scope?: string | undefined }) => {
      if (challenge.scope !== undefined) required.push(challenge.scope);
    };
    const connection = yield* connectRemote({
      url: endpoint.url,
      headers: {},
      signIn: {
        accessToken: () => token,
        refresh: async () => {
          refreshes += 1;
          token = "t2";
        },
        // The refused request's challenge is kept for the next sign-in.
        refused: (challenge) => {
          challenges.push(challenge.resourceMetadataUrl?.href);
          refused(challenge);
        },
      },
      onNotification: () => Effect.void,
    });
    endpoint.rotate("t2");
    const results = yield* Effect.all(
      [connection.callTool("echo", {}), connection.callTool("echo", {})],
      { concurrency: "unbounded" },
    );
    expect(results.map((result) => result.content)).toEqual([
      [{ type: "text", text: "echoed" }],
      [{ type: "text", text: "echoed" }],
    ]);
    expect(refreshes).toBe(1);
    expect(challenges).toContain("https://auth.example/meta");

    // A renewed token the server still refuses ends the connection asking to sign in.
    const stale = yield* connectRemote({
      url: endpoint.url,
      headers: {},
      signIn: { accessToken: () => "t2", refresh: async () => {}, refused: () => {} },
      onNotification: () => Effect.void,
    });
    endpoint.rotate("t3");
    yield* Effect.flip(stale.callTool("echo", {}));
    expect((yield* stale.ended).needsSignIn).toBe(true);
    endpoint.rotate("t2");

    // A scope the sign-in lacks is kept for the next sign-in, which the connection now asks for.
    endpoint.requireScope("notes:write");
    yield* Effect.flip(connection.callTool("echo", {}));
    expect(required).toEqual(["notes:write"]);
    expect((yield* connection.ended).needsSignIn).toBe(true);

    // Refused while connecting, as after the server raised its scope while T3 was off, it is the same.
    const rejected = yield* Effect.flip(
      connectRemote({
        url: endpoint.url,
        headers: {},
        signIn: { accessToken: () => token, refresh: async () => {}, refused },
        onNotification: () => Effect.void,
      }),
    );
    expect(rejected.needsSignIn).toBe(true);

    // An endpoint key with too little scope, before any sign-in, is kept for the first one.
    const keyed = yield* Effect.flip(
      connectRemote({
        url: endpoint.url,
        headers: { authorization: `Bearer ${token}` },
        signIn: { accessToken: () => undefined, refresh: async () => {}, refused },
        onNotification: () => Effect.void,
      }),
    );
    expect(keyed.needsSignIn).toBe(true);
  }).pipe(Effect.scoped),
);
