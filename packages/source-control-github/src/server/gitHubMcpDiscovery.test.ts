import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as gitHubMcpDiscovery from "./gitHubMcpDiscovery.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
  readonly accept: string | undefined;
  readonly query: unknown;
}

const serverJson = {
  name: "tools",
  version: "1.0.0",
  packages: [{ registryType: "npm", identifier: "tools-mcp", version: "1.0.0" }],
};

const mcpbManifest = {
  manifest_version: "0.3",
  name: "notes-mcp",
  version: "1.0.0",
  server: { type: "node", mcp_config: { command: "node", args: ["server/index.js"] } },
};

const blob = (value: unknown) => ({
  byteSize: JSON.stringify(value).length,
  text: JSON.stringify(value),
});

const repository = (nameWithOwner: string, overrides: Record<string, unknown> = {}) => ({
  nameWithOwner,
  description: `${nameWithOwner} repository`,
  url: `https://github.com/${nameWithOwner}`,
  isPrivate: false,
  defaultBranchRef: { target: { oid: "c0ffee" } },
  serverJson: null,
  manifestJson: null,
  latestRelease: null,
  ...overrides,
});

const page = (nodes: ReadonlyArray<unknown>, next: string | null = null) =>
  JSON.stringify({
    data: {
      viewer: {
        repositories: {
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes,
        },
      },
    },
  });

const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

const variablesOf = (sent: Sent) => {
  const query = sent.query;
  if (query === null || typeof query !== "object" || !("variables" in query)) return undefined;
  return (query as { readonly variables?: { readonly cursor?: unknown } }).variables;
};

const settingsFor = (hosts: ReadonlyArray<string>) =>
  applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    sourceControlHosts: {
      github: { tokens: Object.fromEntries(hosts.map((host) => [host, "ghp_test"])) },
    },
  });

function harness(
  answer: (sent: Sent) => Reply,
  options: { readonly hosts?: ReadonlyArray<string> } = {},
) {
  const requests: Array<Sent> = [];
  const http = HttpClient.make((request) => {
    const body = request.body;
    const sent: Sent = {
      url: request.url,
      method: request.method,
      authorization: request.headers["authorization"],
      accept: request.headers["accept"],
      query:
        body._tag === "Uint8Array"
          ? (parseJson(new TextDecoder().decode(body.body)).pipe(Option.getOrUndefined) ?? null)
          : null,
    };
    requests.push(sent);
    const reply = answer(sent);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(reply.body, {
          status: reply.status ?? 200,
          headers: { "content-type": "application/json", ...reply.headers },
        }),
      ),
    );
  });
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = () =>
    Effect.succeed({
      exitCode: ChildProcessSpawner.ExitCode(0),
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  const credentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
    saved: () =>
      Effect.succeedSome({
        host: "github.com",
        token: Redacted.make("ghp_test"),
        source: "settings",
        fingerprint: "fingerprint",
      }),
    get: (host) =>
      Effect.succeed({
        host,
        token: Redacted.make("ghp_test"),
        source: "settings",
        fingerprint: "fingerprint",
      }),
    fingerprint: () => Effect.succeed("fingerprint"),
    invalidate: () => Effect.void,
  });
  const appSignIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
    enabled: false,
    token: () => Effect.succeedNone,
    invalidate: () => Effect.void,
  });
  const rest = GitHubRest.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(credentials, appSignIn, GitHubQuota.layer, SourceControlRateLimit.layer),
    ),
    Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), NodeServices.layer)),
  );
  const layer = Layer.mergeAll(
    rest,
    TestSourceControlHost.layer({
      settings: settingsFor(options.hosts ?? ["github.com"]),
      process: { run },
    }),
    Layer.succeed(HttpClient.HttpClient, http),
    NodeServices.layer,
  );
  return { layer, requests };
}

const list = (query = "", cursor?: string) =>
  gitHubMcpDiscovery.make.pipe(
    Effect.flatMap((made) => made.listRepositories({ query, ...(cursor ? { cursor } : {}) })),
  );

describe("GitHub MCP discovery", () => {
  it.effect("keeps only repositories carrying a server.json, MCPB manifest, or .mcpb asset", () => {
    const { layer, requests } = harness(() => ({
      body: page([
        repository("acme/tools", { serverJson: blob(serverJson) }),
        repository("acme/notes", { manifestJson: blob(mcpbManifest) }),
        repository("acme/bundle", {
          latestRelease: {
            tagName: "v1.2.0",
            releaseAssets: {
              nodes: [{ name: "notes.mcpb" }, { name: "notes.zip" }, { name: "other.mcpb" }],
            },
          },
        }),
        repository("acme/docs", {
          description: "Markdown Notebooks",
          serverJson: blob(serverJson),
        }),
        // A PWA/Chrome manifest is not an MCP bundle.
        repository("acme/web", {
          manifestJson: blob({ manifest_version: 3, name: "Web", version: "1" }),
        }),
        // Too large to read, so it cannot count as a valid server.json.
        repository("acme/huge", {
          serverJson: { byteSize: 300_000, text: JSON.stringify(serverJson) },
        }),
        repository("acme/plain"),
      ]),
    }));

    return Effect.gen(function* () {
      const result = yield* list().pipe(Effect.provide(layer));
      expect(requests.map((sent) => sent.url)).toEqual(["https://api.github.com/graphql"]);
      expect(requests[0]!.method).toBe("POST");
      expect(requests[0]!.authorization).toBe("Bearer ghp_test");
      expect(result.repositories.map((repo) => repo.repository)).toEqual([
        "acme/tools",
        "acme/notes",
        "acme/bundle",
        "acme/docs",
      ]);
      expect(result.unavailable).toEqual([]);
      expect(result.nextCursor).toBeNull();
      expect(result.repositories[0]).toMatchObject({
        host: "github.com",
        commit: "c0ffee",
        isPrivate: false,
        serverJson,
      });
      expect(result.repositories[1]!.manifest).toEqual(mcpbManifest);
      expect(result.repositories[2]!.release).toEqual({
        tag: "v1.2.0",
        assetNames: ["notes.mcpb", "other.mcpb"],
      });
      const byPath = yield* list("bundle").pipe(Effect.provide(layer));
      expect(byPath.repositories.map((repo) => repo.repository)).toEqual(["acme/bundle"]);
      const byDescription = yield* list("notebooks").pipe(Effect.provide(layer));
      expect(byDescription.repositories.map((repo) => repo.repository)).toEqual(["acme/docs"]);
    });
  });

  it.effect("finds a repository whose only match is on a later page", () => {
    const { layer, requests } = harness((sent) =>
      variablesOf(sent)?.cursor === "page-2"
        ? { body: page([repository("acme/needle", { serverJson: blob(serverJson) })]) }
        : {
            body: page(
              Array.from({ length: 50 }, (_, index) =>
                repository(`acme/filler-${index}`, { description: "Filler" }),
              ),
              "page-2",
            ),
          },
    );

    return Effect.gen(function* () {
      const result = yield* list("needle").pipe(Effect.provide(layer));
      expect(result.repositories.map((repo) => repo.repository)).toEqual(["acme/needle"]);
      expect(result.nextCursor).toBeNull();
      expect(requests.map((sent) => variablesOf(sent)?.cursor ?? null)).toEqual([null, "page-2"]);
    });
  });

  it.effect("resumes after the repository where the page limit stopped it", () => {
    const qualifying = Array.from({ length: 21 }, (_, index) =>
      repository(`acme/gen${index}`, { serverJson: blob(serverJson) }),
    );
    const { layer, requests } = harness((sent) =>
      variablesOf(sent)?.cursor === "page-2"
        ? { body: page([repository("acme/last", { serverJson: blob(serverJson) })]) }
        : { body: page(qualifying, "page-2") },
    );

    return Effect.gen(function* () {
      const initial = yield* list().pipe(Effect.provide(layer));
      expect(initial.repositories).toHaveLength(20);
      expect(initial.repositories.at(-1)?.repository).toBe("acme/gen19");
      expect(initial.nextCursor).not.toBeNull();

      const continued = yield* list("", initial.nextCursor ?? "").pipe(Effect.provide(layer));
      expect(continued.repositories.map((repo) => repo.repository)).toEqual([
        "acme/gen20",
        "acme/last",
      ]);
      expect(continued.nextCursor).toBeNull();
      expect(requests.map((sent) => variablesOf(sent)?.cursor ?? null)).toEqual([
        null,
        null,
        "page-2",
      ]);
    });
  });

  it.effect("sends the credential only to the forge's own origin on a redirect", () => {
    const { layer, requests } = harness((sent) => {
      if (sent.url.endsWith("/releases/tags/v1.2.0")) {
        return { body: JSON.stringify({ assets: [{ id: 7, name: "notes.mcpb" }] }) };
      }
      if (sent.url === "https://api.github.com/repos/acme/bundle/releases/assets/7") {
        return {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/bundle.mcpb" },
          body: "",
        };
      }
      return { body: "bundle-bytes", headers: { "content-type": "application/octet-stream" } };
    });

    return Effect.gen(function* () {
      const bytes = yield* gitHubMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "github.com",
            repository: "acme/bundle",
            artifact: { kind: "release-asset", tag: "v1.2.0", assetName: "notes.mcpb" },
            maxBytes: 1_024,
          }),
        ),
        Effect.provide(layer),
      );
      expect(new TextDecoder().decode(bytes)).toBe("bundle-bytes");
      expect(requests.map((sent) => [sent.url, sent.authorization])).toEqual([
        ["https://api.github.com/repos/acme/bundle/releases/tags/v1.2.0", "Bearer ghp_test"],
        ["https://api.github.com/repos/acme/bundle/releases/assets/7", "Bearer ghp_test"],
        ["https://objects.githubusercontent.com/bundle.mcpb", undefined],
      ]);
    });
  });

  it.effect("reports a host that failed while the others still list", () => {
    const { layer } = harness(
      (sent) =>
        sent.url.startsWith("https://ghe.example.com")
          ? { status: 500, body: "{}" }
          : { body: page([repository("acme/tools", { serverJson: blob(serverJson) })]) },
      { hosts: ["github.com", "ghe.example.com"] },
    );

    return Effect.gen(function* () {
      const result = yield* list().pipe(Effect.provide(layer));
      expect(result.repositories.map((repo) => repo.repository)).toEqual(["acme/tools"]);
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.host).toBe("ghe.example.com");
      expect(result.unavailable[0]!.message).not.toContain("ghp_test");
    });
  });

  it.effect("downloads a release asset through its REST asset URL", () => {
    const { layer, requests } = harness((sent) => {
      if (sent.url.endsWith("/releases/tags/v1.2.0")) {
        return { body: JSON.stringify({ assets: [{ id: 7, name: "notes.mcpb" }] }) };
      }
      return { body: "bundle-bytes", headers: { "content-type": "application/octet-stream" } };
    });

    return Effect.gen(function* () {
      const bytes = yield* gitHubMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "github.com",
            repository: "acme/bundle",
            artifact: { kind: "release-asset", tag: "v1.2.0", assetName: "notes.mcpb" },
            maxBytes: 1_024,
          }),
        ),
        Effect.provide(layer),
      );
      expect(new TextDecoder().decode(bytes)).toBe("bundle-bytes");
      expect(requests.map((sent) => sent.url)).toEqual([
        "https://api.github.com/repos/acme/bundle/releases/tags/v1.2.0",
        "https://api.github.com/repos/acme/bundle/releases/assets/7",
      ]);
      expect(requests[1]!.authorization).toBe("Bearer ghp_test");
      expect(requests[1]!.accept).toBe("application/octet-stream");
    });
  });

  it.effect("downloads the archive of a repository at a commit", () => {
    const { layer, requests } = harness(() => ({
      body: "zip-bytes",
      headers: { "content-type": "application/zip" },
    }));

    return Effect.gen(function* () {
      const bytes = yield* gitHubMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "github.com",
            repository: "acme/tools",
            artifact: { kind: "archive", commit: "c0ffee" },
            maxBytes: 1_024,
          }),
        ),
        Effect.provide(layer),
      );
      expect(new TextDecoder().decode(bytes)).toBe("zip-bytes");
      expect(requests.map((sent) => sent.url)).toEqual([
        "https://api.github.com/repos/acme/tools/zipball/c0ffee",
      ]);
      expect(requests[0]!.authorization).toBe("Bearer ghp_test");
    });
  });

  it.effect(
    "stops at the inspection budget and resumes after the last inspected repository",
    () => {
      const nodes = Array.from({ length: 50 }, (_, index) =>
        repository(
          `acme/repo${index}`,
          index === 24 || index === 25 ? { serverJson: blob(serverJson) } : {},
        ),
      );
      const { layer, requests } = harness(() => ({ body: page(nodes) }));

      return Effect.gen(function* () {
        const initial = yield* list().pipe(Effect.provide(layer));
        expect(initial.repositories.map((repo) => repo.repository)).toEqual(["acme/repo24"]);
        expect(initial.nextCursor).not.toBeNull();

        const continued = yield* list("", initial.nextCursor ?? "").pipe(Effect.provide(layer));
        expect(continued.repositories.map((repo) => repo.repository)).toEqual(["acme/repo25"]);
        expect(continued.nextCursor).toBeNull();
        expect(requests.map((sent) => variablesOf(sent)?.cursor ?? null)).toEqual([null, null]);
      });
    },
  );

  it.effect("downloads the url artifact of the repository's own release download", () => {
    const { layer, requests } = harness((sent) => {
      if (sent.url.endsWith("/releases/tags/v1.2.0")) {
        return { body: JSON.stringify({ assets: [{ id: 7, name: "notes.mcpb" }] }) };
      }
      return { body: "bundle-bytes", headers: { "content-type": "application/octet-stream" } };
    });

    return Effect.gen(function* () {
      const bytes = yield* gitHubMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "github.com",
            repository: "acme/bundle",
            artifact: {
              kind: "url",
              url: "https://github.com/acme/bundle/releases/download/v1.2.0/notes.mcpb",
            },
            maxBytes: 1_024,
          }),
        ),
        Effect.provide(layer),
      );
      expect(new TextDecoder().decode(bytes)).toBe("bundle-bytes");
      expect(requests.map((sent) => [sent.url, sent.authorization])).toEqual([
        ["https://api.github.com/repos/acme/bundle/releases/tags/v1.2.0", "Bearer ghp_test"],
        ["https://api.github.com/repos/acme/bundle/releases/assets/7", "Bearer ghp_test"],
      ]);
    });
  });

  it.effect(
    "downloads a url artifact that is not this repository's release without credentials",
    () => {
      const { layer, requests } = harness(() => ({
        body: "bundle-bytes",
        headers: { "content-type": "application/octet-stream" },
      }));

      return Effect.gen(function* () {
        const made = yield* gitHubMcpDiscovery.make.pipe(Effect.provide(layer));
        for (const url of [
          "https://cdn.example.com/notes.mcpb",
          "https://github.com/acme/other/releases/download/v1.2.0/notes.mcpb",
        ]) {
          const bytes = yield* made.download({
            host: "github.com",
            repository: "acme/bundle",
            artifact: { kind: "url", url },
            maxBytes: 1_024,
          });
          expect(new TextDecoder().decode(bytes)).toBe("bundle-bytes");
        }
        expect(requests.map((sent) => [sent.url, sent.authorization])).toEqual([
          ["https://cdn.example.com/notes.mcpb", undefined],
          ["https://github.com/acme/other/releases/download/v1.2.0/notes.mcpb", undefined],
        ]);
      });
    },
  );
});
