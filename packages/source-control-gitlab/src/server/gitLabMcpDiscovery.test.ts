import {
  names,
  fileReply,
  mockHttp,
  json,
  serverJson,
  mcpbManifest,
  type Sent,
  type Reply,
  first,
  last,
  published,
  checkPages,
} from "@t3tools/source-control-testing/mcpDiscovery";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as gitLabMcpDiscovery from "./gitLabMcpDiscovery.ts";

const project = (path: string, overrides: Record<string, unknown> = {}) => ({
  path_with_namespace: path,
  description: `${path} repository`,
  default_branch: "main",
  visibility: "private",
  web_url: `https://gitlab.com/${path}`,
  ...overrides,
});

const projects = [
  project("group/bundle"),
  project("group/web"),
  project("group/empty", { default_branch: null }),
  project("group/manifest"),
  project("group/release"),
];

const COMMITS: Readonly<Record<string, string>> = {
  "group/bundle": "b0b0b0",
  "group/manifest": "c0c0c0",
  "group/release": "d0d0d0",
};
const commitOf = (path: string) => COMMITS[path] ?? `${path.replace(/\W/gu, "")}sha`;

/** A root file, read at the head commit the listing records. */
const at = (path: string, file: string) =>
  `projects/${encodeURIComponent(path)}/repository/files/${file}/raw?ref=${commitOf(path)}`;

const head = (path: string) => `projects/${encodeURIComponent(path)}/repository/branches/main`;

const publishedProjects = ["group/bundle", "group/manifest", "group/release"];

const release = {
  tag_name: "v1.0.0",
  assets: {
    links: [
      {
        name: "notes.mcpb",
        url: "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb",
      },
      { name: "notes.zip", url: "https://example.com/notes.zip" },
      // Titled for people; its address names the bundle.
      {
        name: "Download for macOS",
        url: "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes-macos.mcpb",
      },
    ],
  },
};

const apiPath = (sent: Sent) => new URL(sent.url).href.split("/api/v4/")[1] ?? "";

const answers = new Map<string, Reply>([
  ["projects/group%2Fbundle", json(projects[0])],
  [at("group/bundle", "server.json"), json(serverJson)],
  [at("group/manifest", "manifest.json"), json(mcpbManifest)],
  [at("group/web", "manifest.json"), json({ manifest_version: 3, name: "Web", version: "1" })],
  ["projects/group%2Frelease/releases?per_page=1", json([release])],
]);
for (const path of [...Object.keys(COMMITS), "group/web", ...published]) {
  answers.set(head(path), json({ commit: { id: commitOf(path) } }));
}
for (const path of published) answers.set(at(path, "server.json"), json(serverJson));

function restAnswer(sent: Sent): Reply {
  const path = apiPath(sent);
  if (path.startsWith("projects?membership=true")) return json(projects);
  if (path.endsWith("/releases?per_page=1") && !answers.has(path)) return json([]);
  return answers.get(path) ?? { status: 404, body: "" };
}

const authStatus = (hosts: ReadonlyArray<string>) =>
  hosts
    .map(
      (host) =>
        `${host}\n  ✓ Logged in to ${host} as alice (/home/alice/.config/glab-cli/config.yml)`,
    )
    .join("\n");

function harness(answer: (sent: Sent) => Reply, hosts = ["gitlab.com"]) {
  const { requests, transport } = mockHttp(answer);
  const output = (text: string) => Effect.succeed(TestSourceControlHost.processOutput(text));
  const execute: GitLabCli.GitLabCli["Service"]["execute"] = ({ args, callerNamedHost }) =>
    output(
      args.includes("--show-token")
        ? `${authStatus([callerNamedHost ?? "gitlab.com"])}\n  Token found: glpat_test`
        : authStatus(hosts),
    );
  const layer = Layer.mergeAll(
    Layer.mock(GitLabCli.GitLabCli)({ execute }),
    TestSourceControlHost.layer({
      settings: DEFAULT_SERVER_SETTINGS,
      process: { run: () => output(authStatus(hosts)) },
    }),
    transport,
    NodeServices.layer,
  );
  const list = (query = "") =>
    gitLabMcpDiscovery.make.pipe(
      Effect.flatMap((driver) => driver.listRepositories({ query })),
      Effect.provide(layer),
    );
  return { layer, requests, list };
}

describe("GitLab MCP discovery", () => {
  it.effect("keeps only projects carrying a server.json, MCPB manifest, or .mcpb link", () => {
    const { list, requests } = harness(restAnswer);

    return Effect.gen(function* () {
      const result = yield* list();

      expect(names(result)).toEqual(publishedProjects);
      expect(result.repositories.map((repo) => repo.commit)).toEqual([
        "b0b0b0",
        "c0c0c0",
        "d0d0d0",
      ]);
      expect(result.repositories[0]).toMatchObject({
        host: "gitlab.com",
        url: "https://gitlab.com/group/bundle",
        description: "group/bundle repository",
        isPrivate: true,
        serverJson,
      });
      expect(result.repositories[2]?.release).toEqual({
        tag: "v1.0.0",
        assetNames: ["notes.mcpb", "notes-macos.mcpb"],
      });
      expect(result.unavailable).toEqual([]);
      expect(result.nextCursor).toBeNull();
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((sent) => sent.authorization === "Bearer glpat_test")).toBe(true);
      const filtered = yield* list("manifest");
      expect(names(filtered)).toEqual(["group/manifest"]);
    });
  });

  it.effect("reads one project as a listing describes it", () => {
    const { layer } = harness(restAnswer);

    return Effect.gen(function* () {
      const made = yield* gitLabMcpDiscovery.make;
      expect(
        yield* made.readRepository({ host: "gitlab.com", repository: "group/bundle" }),
      ).toMatchObject({ repository: "group/bundle", commit: "b0b0b0", serverJson });
      expect(
        yield* made.readRepository({ host: "gitlab.com", repository: "group/gone" }),
      ).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("resumes at both scan limits and discards failed hosts' partial pages", () => {
    let fail = false;
    const { layer, requests } = harness((sent) => {
      const path = apiPath(sent);
      if (path.startsWith("projects?membership=true")) {
        if (path.includes("page=2"))
          return fail ? { status: 503, body: "" } : json([project(last)]);
        return json(first.map((name) => project(name)));
      }
      return restAnswer(sent);
    });
    return Effect.gen(function* () {
      const driver = yield* gitLabMcpDiscovery.make;
      yield* checkPages(
        driver,
        () => requests.filter((sent) => sent.url.includes("/repository/branches/")).length,
      );
      expect(requests.filter((sent) => sent.url.includes("page=2"))).toHaveLength(2);
      fail = true;
      const partial = yield* driver.listRepositories({ query: "gen19" });
      expect(partial.repositories).toEqual([]);
      expect(partial.unavailable).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });
  it.effect("reports one unreachable host without failing the others", () => {
    const { list } = harness(
      (sent) =>
        sent.url.startsWith("https://git.example.com/")
          ? { status: 500, body: "" }
          : restAnswer(sent),
      ["gitlab.com", "git.example.com"],
    );

    return Effect.gen(function* () {
      const result = yield* list();
      expect(names(result)).toEqual(publishedProjects);
      expect(result.unavailable.map((entry) => entry.host)).toEqual(["git.example.com"]);
    });
  });

  const releaseApi = "https://gitlab.com/api/v4/projects/group%2Frelease/releases/v1.0.0";
  // The upload URL returns a sign-in page. Authenticated downloads use the API path instead.
  const link = {
    name: "notes.mcpb",
    url: "https://gitlab.com/-/project/7/uploads/abc/notes.mcpb",
    direct_asset_url: "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/bin/notes.mcpb",
  };
  it.effect.each([
    {
      repository: "group/release",
      artifact: { kind: "release-asset", tag: "v1.0.0", assetName: "notes.mcpb" },
      urls: [releaseApi, `${releaseApi}/downloads/bin/notes.mcpb`],
    },
    {
      repository: "group/bundle",
      artifact: { kind: "archive", commit: "b0b0b0" },
      urls: ["https://gitlab.com/api/v4/projects/group%2Fbundle/repository/archive.zip?sha=b0b0b0"],
    },
  ] as const)("downloads $artifact.kind through the API", ({ repository, artifact, urls }) => {
    const { layer, requests } = harness(({ url }) =>
      url === releaseApi ? json({ assets: { links: [link] } }) : fileReply(artifact),
    );
    return Effect.gen(function* () {
      const driver = yield* gitLabMcpDiscovery.make;
      const bytes = yield* driver.download({
        host: "gitlab.com",
        repository,
        artifact,
        maxBytes: 1_000_000,
      });
      expect(new TextDecoder().decode(bytes)).toBe("file-bytes");
      expect(requests.map((r) => r.url)).toEqual(urls);
      expect(requests.at(-1)?.authorization).toBe("Bearer glpat_test");
    }).pipe(Effect.provide(layer));
  });
});
