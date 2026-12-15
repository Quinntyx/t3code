import {
  names,
  fileReply,
  mockHttp,
  json,
  serverJson,
  mcpbManifest,
  type Sent,
  type Reply,
} from "@t3tools/source-control-testing/mcpDiscovery";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as gitHubMcpDiscovery from "./gitHubMcpDiscovery.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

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

const page = (nodes: ReadonlyArray<unknown>, next: string | null = null) => {
  const pageInfo = { hasNextPage: next !== null, endCursor: next };
  return json({ data: { viewer: { repositories: { pageInfo, nodes } } } });
};
const tool = (name: string) => repository(`acme/${name}`, { serverJson: blob(serverJson) });

const settingsFor = (hosts: ReadonlyArray<string>) =>
  applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    sourceControlHosts: {
      github: { tokens: Object.fromEntries(hosts.map((host) => [host, "ghp_test"])) },
    },
  });

function harness(answer: (sent: Sent) => Reply, hosts = ["github.com"]) {
  const { requests, transport } = mockHttp(answer);
  const credential = {
    token: Redacted.make("ghp_test"),
    source: "settings",
    fingerprint: "fingerprint",
  } as const;
  const credentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
    saved: () => Effect.succeedSome({ ...credential, host: "github.com" }),
    get: (host) => Effect.succeed({ ...credential, host }),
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
    Layer.provide(Layer.mergeAll(transport, NodeServices.layer)),
  );
  const layer = Layer.mergeAll(
    rest,
    TestSourceControlHost.layer({
      settings: settingsFor(hosts),
      process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
    }),
    transport,
    NodeServices.layer,
  );
  const list = (query = "", cursor?: string) =>
    gitHubMcpDiscovery.make.pipe(
      Effect.flatMap((driver) => driver.listRepositories({ query, cursor })),
      Effect.provide(layer),
    );
  return { layer, requests, list };
}

describe("GitHub MCP discovery", () => {
  it.effect("keeps only repositories carrying a server.json, MCPB manifest, or .mcpb asset", () => {
    const { list, requests } = harness(() =>
      page([
        tool("tools"),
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
    );

    return Effect.gen(function* () {
      const result = yield* list();
      expect(requests.map((sent) => sent.url)).toEqual(["https://api.github.com/graphql"]);
      expect(requests[0]!.method).toBe("POST");
      expect(requests[0]!.authorization).toBe("Bearer ghp_test");
      expect(names(result)).toEqual(["acme/tools", "acme/notes", "acme/bundle", "acme/docs"]);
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
      const byPath = yield* list("bundle");
      expect(names(byPath)).toEqual(["acme/bundle"]);
      const byDescription = yield* list("notebooks");
      expect(names(byDescription)).toEqual(["acme/docs"]);
    });
  });

  it.effect("reads one repository with the same fields a listing reads", () => {
    const { layer, requests } = harness(({ variables }) =>
      json({ data: { repository: variables?.["name"] === "tool" ? tool("tool") : null } }),
    );

    return Effect.gen(function* () {
      const made = yield* gitHubMcpDiscovery.make;
      const found = yield* made.readRepository({ host: "github.com", repository: "acme/tool" });
      expect(found).toMatchObject({ repository: "acme/tool", commit: "c0ffee", serverJson });
      expect(requests[0]?.variables).toMatchObject({ owner: "acme", name: "tool" });
      expect(
        yield* made.readRepository({ host: "github.com", repository: "acme/gone" }),
      ).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("finds a repository whose only match is on a later page", () => {
    const filler = Array.from({ length: 50 }, (_, i) =>
      repository(`acme/filler-${i}`, { description: "Filler" }),
    );
    const { list, requests } = harness(({ variables }) =>
      variables?.["cursor"] === "page-2" ? page([tool("needle")]) : page(filler, "page-2"),
    );

    return Effect.gen(function* () {
      const result = yield* list("needle");
      expect(names(result)).toEqual(["acme/needle"]);
      expect(result.nextCursor).toBeNull();
      expect(requests.map((sent) => sent.variables?.["cursor"] ?? null)).toEqual([null, "page-2"]);
    });
  });

  it.effect("resumes after the repository where the page limit stopped it", () => {
    const qualifying = Array.from({ length: 21 }, (_, i) => tool(`gen${i}`));
    const { list, requests } = harness(({ variables }) =>
      variables?.["cursor"] === "page-2" ? page([tool("last")]) : page(qualifying, "page-2"),
    );

    return Effect.gen(function* () {
      const initial = yield* list();
      expect(initial.repositories).toHaveLength(20);
      expect(initial.repositories.at(-1)?.repository).toBe("acme/gen19");
      expect(initial.nextCursor).not.toBeNull();

      const continued = yield* list("", initial.nextCursor ?? "");
      expect(names(continued)).toEqual(["acme/gen20", "acme/last"]);
      expect(continued.nextCursor).toBeNull();
      expect(requests.map((sent) => sent.variables?.["cursor"] ?? null)).toEqual([
        null,
        null,
        "page-2",
      ]);
    });
  });

  it.effect("reports a host that failed while the others still list", () => {
    const { list } = harness(
      ({ url }) =>
        url.startsWith("https://ghe.example.com")
          ? { status: 500, body: "{}" }
          : page([tool("tools")]),
      ["github.com", "ghe.example.com"],
    );

    return Effect.gen(function* () {
      const result = yield* list();
      expect(names(result)).toEqual(["acme/tools"]);
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.host).toBe("ghe.example.com");
      expect(result.unavailable[0]!.message).not.toContain("ghp_test");
    });
  });

  const releases = "https://api.github.com/repos/acme/bundle/releases";
  const asset = [`${releases}/tags/v1.2.0`, `${releases}/assets/7`];
  const external = [
    "https://cdn.example.com/notes.mcpb",
    "https://github.com/acme/other/releases/download/v1.2.0/notes.mcpb",
  ];
  it.effect.each([
    { artifact: { kind: "release-asset", tag: "v1.2.0", assetName: "notes.mcpb" }, urls: asset },
    {
      artifact: {
        kind: "url",
        url: "https://github.com/acme/bundle/releases/download/v1.2.0/notes.mcpb",
      },
      urls: asset,
    },
    {
      artifact: { kind: "archive", commit: "c0ffee" },
      urls: ["https://api.github.com/repos/acme/bundle/zipball/c0ffee"],
    },
    ...external.map((url) => ({ artifact: { kind: "url" as const, url }, urls: [url] })),
  ] as const)(
    "downloads $artifact with credentials only on its own API paths",
    ({ artifact, urls }) => {
      const { layer, requests } = harness(({ url }) =>
        url === asset[0] ? json({ assets: [{ id: 7, name: "notes.mcpb" }] }) : fileReply(artifact),
      );
      return Effect.gen(function* () {
        const driver = yield* gitHubMcpDiscovery.make;
        const bytes = yield* driver.download({
          host: "github.com",
          repository: "acme/bundle",
          artifact,
          maxBytes: 1024,
        });
        expect(new TextDecoder().decode(bytes)).toBe("file-bytes");
        expect(requests.map((r) => [r.url, r.authorization])).toEqual(
          urls.map((url) => [url, external.includes(url) ? undefined : "Bearer ghp_test"]),
        );
        if (urls.length === 2) expect(requests[1]?.accept).toBe("application/octet-stream");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reads a whole listing page in one request, since its root files come with it", () => {
    const nodes = Array.from({ length: 50 }, (_, index) => {
      const name = `repo${index}`;
      return index === 24 || index === 45 ? tool(name) : repository(`acme/${name}`);
    });
    const { list, requests } = harness(() => page(nodes));

    return Effect.gen(function* () {
      const listed = yield* list();
      expect(names(listed)).toEqual(["acme/repo24", "acme/repo45"]);
      expect(listed.nextCursor).toBeNull();
      expect(requests).toHaveLength(1);
    });
  });
});
