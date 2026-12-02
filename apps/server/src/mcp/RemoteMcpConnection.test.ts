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
 * `goDown` also refuses new sessions, as a host that went offline does.
 */
const startEndpoint = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly url: string;
        readonly keysSeen: Array<string | undefined>;
        readonly restart: () => void;
        readonly goDown: () => void;
        readonly server: NodeHttp.Server;
      }>((resolve) => {
        const sessions = new Map<string, StreamableHTTPServerTransport>();
        const keysSeen: Array<string | undefined> = [];
        let down = false;
        const server = NodeHttp.createServer((req, res) => {
          const key = req.headers["x-api-key"];
          keysSeen.push(typeof key === "string" ? key : undefined);
          if (key !== "k") {
            res.writeHead(401);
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
        authProvider: undefined,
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
    }).pipe(Effect.scoped),
);
