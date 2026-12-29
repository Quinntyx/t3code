import * as NodeAssert from "node:assert/strict";
import type {
  SourceControlMcpArtifact,
  SourceControlMcpDiscovery,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";

export const names = (page: { readonly repositories: readonly SourceControlMcpRepository[] }) =>
  page.repositories.map((r) => r.repository);

// The first call hits the 20-result limit. The next spends its 25 inspections on
// entries 20–44. Entry 45 and the second API page must both survive the resume.
export const first = Array.from({ length: 50 }, (_, i) => `acme/gen${i}`);
export const last = "acme/needle";
export const published = [...first.slice(0, 21), first[44]!, first[45]!, last];

export const checkPages = Effect.fn("TestMcpDiscovery.checkPages")(function* (
  driver: SourceControlMcpDiscovery,
  inspections: () => number,
) {
  const list = (cursor?: string, query = "") => driver.listRepositories({ query, cursor });
  const initial = yield* list();
  NodeAssert.deepEqual(names(initial), first.slice(0, 20));
  NodeAssert.ok(initial.nextCursor);
  const before = inspections();
  const continued = yield* list(initial.nextCursor);
  NodeAssert.equal(inspections() - before, 25);
  NodeAssert.deepEqual(names(continued), [first[20], first[44]]);
  NodeAssert.ok(continued.nextCursor);
  const end = yield* list(continued.nextCursor);
  NodeAssert.deepEqual(names(end), [first[45], last]);
  NodeAssert.equal(end.nextCursor, null);
  const filtered = yield* list(undefined, "NEEDLE");
  NodeAssert.deepEqual(names(filtered), [last]);
  NodeAssert.equal(filtered.nextCursor, null);
});

export type Download = readonly [url: string, authorization: string | null];
export const transport = (requests: Download[]) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
      requests.push([String(input), new Headers(init?.headers).get("authorization")]);
      return new Response(new Uint8Array([1, 2, 3]));
    }),
  );

export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Exercise the same listing through both the CLI and REST adapters.
export const examples = ["tools", "notes", "chat", "plain"];
export const sampleRepositories = <T>(
  row: (fullName: string, description: string, isPrivate: boolean) => T,
) =>
  examples.map((name) =>
    row(`acme/${name}`, name === "tools" ? "Deploy toolkit" : name, name === "notes"),
  );
export const checkListing = Effect.fn("TestMcpDiscovery.checkListing")(function* (
  driver: SourceControlMcpDiscovery,
  host: string,
  tag: string,
) {
  const page = yield* driver.listRepositories({ query: "" });
  NodeAssert.deepEqual(
    page.repositories.map((r) => [r.repository, r.commit, r.isPrivate]),
    [
      ["acme/tools", "toolssha", false],
      ["acme/notes", "notessha", true],
      ["acme/chat", "chatsha", false],
    ],
  );
  NodeAssert.deepEqual(page.repositories[2]?.release, { tag, assetNames: ["chat.mcpb"] });
  NodeAssert.deepEqual(page.unavailable, []);
  NodeAssert.equal(page.nextCursor, null);
  const filtered = yield* driver.listRepositories({ query: "DEPLOY" });
  NodeAssert.deepEqual(names(filtered), ["acme/tools"]);
  const found = yield* driver.readRepository({ host, repository: "acme/tools" });
  NodeAssert.equal(found?.commit, "toolssha");
  NodeAssert.deepEqual(found?.serverJson, { name: "tools" });
  NodeAssert.equal(yield* driver.readRepository({ host, repository: "acme/gone" }), undefined);
});

export const checkDownloads = Effect.fn("TestMcpDiscovery.checkDownloads")(function* (
  driver: SourceControlMcpDiscovery,
  host: string,
  repository: string,
  artifacts: readonly SourceControlMcpArtifact[],
) {
  const requests: Download[] = [];
  for (const artifact of artifacts) {
    const bytes = yield* driver
      .download({ host, repository, artifact, maxBytes: 1024 })
      .pipe(Effect.provide(transport(requests)));
    NodeAssert.deepEqual([...bytes], [1, 2, 3]);
  }
  return requests;
});

export const json = (value: unknown): Reply => ({ body: JSON.stringify(value) });

export const fileReply = (artifact: SourceControlMcpArtifact): Reply => ({
  body: "file-bytes",
  headers: {
    "content-type": artifact.kind === "archive" ? "application/zip" : "application/octet-stream",
  },
});

export interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}

export interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
  readonly accept: string | undefined;
  readonly variables: Record<string, unknown> | undefined;
}

export const serverJson = {
  name: "tools",
  description: "Tools over MCP",
  version: "1.0.0",
  packages: [{ registryType: "npm", identifier: "tools-mcp", version: "1.0.0" }],
};

export const mcpbManifest = {
  manifest_version: "0.3",
  name: "notes-mcp",
  version: "1.0.0",
  server: { type: "node", mcp_config: { command: "node", args: ["server/index.js"] } },
};

const parseQuery = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      variables: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

export function mockHttp(answer: (sent: Sent) => Reply) {
  const requests: Sent[] = [];
  const transport = Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const body = init?.body;
      const text = body instanceof Uint8Array ? new TextDecoder().decode(body) : body;
      const sent: Sent = {
        url: String(input),
        method: init?.method ?? "GET",
        authorization: headers["authorization"],
        accept: headers["accept"],
        variables: typeof text === "string" ? parseQuery(text).variables : undefined,
      };
      requests.push(sent);
      const reply = answer(sent);
      return new Response(reply.body, {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json", ...reply.headers },
      });
    }),
  );
  return { requests, transport };
}
