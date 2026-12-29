// @effect-diagnostics nodeBuiltinImport:off -- The MCP SDK handles Node HTTP requests.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as Effect from "effect/Effect";

export const serve = (
  handle: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse, origin: string) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ origin: string; server: NodeHttp.Server }>((resolve, reject) => {
          let origin = "";
          const server = NodeHttp.createServer((req, res) => handle(req, res, origin));
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            origin = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
            resolve({ origin, server });
          });
        }),
    ),
    ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
  );

export function echo(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  transport = new StreamableHTTPServerTransport({}),
) {
  const mcp = new McpServer({ name: "fixture", version: "1" });
  mcp.registerTool("echo", { description: "Echoes." }, () => ({
    content: [{ type: "text", text: "echoed" }],
  }));
  void mcp.connect(transport).then(() => transport.handleRequest(req, res));
}
