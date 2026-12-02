import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { HttpClient, HttpClientResponse } from "effect/http";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as gitLabMcpDiscovery from "./gitLabMcpDiscovery.ts";

interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly privateToken: string | undefined;
  readonly authorization: string | undefined;
}

const serverJson = {
  name: "tools",
  description: "Tools over MCP",
  version: "1.0.0",
  packages: [{ registryType: "npm", identifier: "tools-mcp", version: "1.0.0" }],
};

const mcpbManifest = {
  manifest_version: "0.3",
  name: "notes-mcp",
  version: "1.0.0",
  server: { type: "node", mcp_config: { command: "node", args: ["server/index.js"] } },
};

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

const at = (path: string, file: string) =>
  `projects/${encodeURIComponent(path)}/repository/files/${file}/raw?ref=main`;

const head = (path: string) => `projects/${encodeURIComponent(path)}/repository/branches/main`;

const json = (value: unknown): Reply => ({ body: JSON.stringify(value) });

const release = {
  tag_name: "v1.0.0",
  assets: {
    links: [
      {
        name: "notes.mcpb",
        url: "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb",
      },
      { name: "notes.zip", url: "https://example.com/notes.zip" },
    ],
  },
};

/** Answers every endpoint the page reads, keyed by the API path below `/api/v4/`. */
function restAnswer(sent: Sent): Reply {
  const path = sent.url.replace(/^https:\/\/[^/]+\/api\/v4\//u, "");
  if (path.startsWith("projects?membership=true")) return json(projects);
  if (path === at("group/bundle", "server.json")) return json(serverJson);
  if (path === head("group/bundle")) return json({ commit: { id: "b0b0b0" } });
  if (path === at("group/manifest", "manifest.json")) return json(mcpbManifest);
  if (path === head("group/manifest")) return json({ commit: { id: "c0c0c0" } });
  if (path === `projects/${encodeURIComponent("group/release")}/releases?per_page=1`) {
    return json([release]);
  }
  if (path === head("group/release")) return json({ commit: { id: "d0d0d0" } });
  if (path === at("group/web", "manifest.json")) {
    return json({ manifest_version: 3, name: "Web", version: "1" });
  }
  if (path === `projects/${encodeURIComponent("group/web")}/releases?per_page=1`) return json([]);
  return { status: 404, body: "" };
}

const apiPath = (sent: Sent) => sent.url.replace(/^https:\/\/[^/]+\/api\/v4\//u, "");

/** Every request a qualifying project answers, keyed by the path below `/api/v4/`. */
function qualifyingAnswers(paths: ReadonlyArray<string>): Map<string, Reply> {
  const answers = new Map<string, Reply>();
  for (const path of paths) {
    answers.set(at(path, "server.json"), json(serverJson));
    answers.set(head(path), json({ commit: { id: `${path.replace(/\W/gu, "")}sha` } }));
    answers.set(`projects/${encodeURIComponent(path)}/releases?per_page=1`, json([]));
  }
  return answers;
}

const authStatus = (hosts: ReadonlyArray<string>) =>
  hosts
    .map(
      (host) =>
        `${host}\n  ✓ Logged in to ${host} as alice (/home/alice/.config/glab-cli/config.yml)`,
    )
    .join("\n");

function harness(
  answer: (sent: Sent) => Reply,
  options: { readonly hosts?: ReadonlyArray<string> } = {},
) {
  const hosts = options.hosts ?? ["gitlab.com"];
  const requests: Array<Sent> = [];
  const http = HttpClient.make((request) => {
    const sent: Sent = {
      url: request.url,
      method: request.method,
      privateToken: request.headers["private-token"],
      authorization: request.headers["authorization"],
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
  const execute: GitLabCli.GitLabCli["Service"]["execute"] = (input) =>
    Effect.succeed(
      TestSourceControlHost.processOutput(
        `${input.args.includes("--show-token") ? `${authStatus([input.callerNamedHost ?? "gitlab.com"])}\n  Token found: glpat_test` : authStatus(hosts)}`,
      ),
    );
  const layer = Layer.mergeAll(
    Layer.mock(GitLabCli.GitLabCli)({ execute }),
    TestSourceControlHost.layer({
      settings: DEFAULT_SERVER_SETTINGS,
      process: {
        run: () => Effect.succeed(TestSourceControlHost.processOutput(authStatus(hosts))),
      },
    }),
    Layer.succeed(HttpClient.HttpClient, http),
    NodeServices.layer,
  );
  return { layer, requests };
}

const list = (query = "", cursor?: string) =>
  gitLabMcpDiscovery.make.pipe(
    Effect.flatMap((made) => made.listRepositories({ query, ...(cursor ? { cursor } : {}) })),
  );

const decrypt = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("GitLab MCP discovery", () => {
  it.effect("keeps only projects carrying a server.json, MCPB manifest, or .mcpb link", () => {
    const { layer, requests } = harness(restAnswer);

    return Effect.gen(function* () {
      const result = yield* list().pipe(Effect.provide(layer));

      expect(result.repositories.map((repository) => repository.repository)).toEqual([
        "group/bundle",
        "group/manifest",
        "group/release",
      ]);
      expect(result.repositories.map((repository) => repository.commit)).toEqual([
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
        assetNames: ["notes.mcpb"],
      });
      expect(result.unavailable).toEqual([]);
      expect(result.nextCursor).toBeNull();
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((sent) => sent.privateToken === "glpat_test")).toBe(true);
      expect(requests.some((sent) => sent.url.includes("group%2Fweb/repository/branches"))).toBe(
        false,
      );
      const filtered = yield* list("manifest").pipe(Effect.provide(layer));
      expect(filtered.repositories.map((repository) => repository.repository)).toEqual([
        "group/manifest",
      ]);
    });
  });

  it.effect("finds a project whose only match is on a later page", () => {
    const generated = qualifyingAnswers(["group/needle"]);
    const { layer, requests } = harness((sent) => {
      const path = apiPath(sent);
      if (path.startsWith("projects?membership=true")) {
        return json(
          path.includes("page=2")
            ? [project("group/needle")]
            : Array.from({ length: 50 }, (_, index) => project(`group/filler${index}`)),
        );
      }
      return generated.get(path) ?? restAnswer(sent);
    });

    return Effect.gen(function* () {
      const result = yield* list("needle").pipe(Effect.provide(layer));
      expect(result.repositories.map((repository) => repository.repository)).toEqual([
        "group/needle",
      ]);
      expect(result.nextCursor).toBeNull();
      expect(requests.filter((sent) => sent.url.includes("page=2"))).toHaveLength(1);
    });
  });

  it.effect("resumes after the project where the page limit stopped it", () => {
    const generated = Array.from({ length: 21 }, (_, index) => `group/gen${index}`);
    const answers = qualifyingAnswers([...generated, "group/last"]);
    const firstPage = [
      ...generated.map((path) => project(path)),
      ...Array.from({ length: 29 }, (_, index) => project(`group/plain${index}`)),
    ];
    const { layer, requests } = harness((sent) => {
      const path = apiPath(sent);
      if (path.startsWith("projects?membership=true")) {
        return json(path.includes("page=2") ? [project("group/last")] : firstPage);
      }
      return answers.get(path) ?? restAnswer(sent);
    });

    return Effect.gen(function* () {
      const initial = yield* list().pipe(Effect.provide(layer));
      expect(initial.repositories).toHaveLength(20);
      expect(initial.repositories.at(-1)?.repository).toBe("group/gen19");
      expect(initial.nextCursor).not.toBeNull();

      const continued = yield* list("", initial.nextCursor ?? "").pipe(Effect.provide(layer));
      expect(continued.repositories.map((repository) => repository.repository)).toEqual([
        "group/gen20",
      ]);
      expect(continued.nextCursor).not.toBeNull();

      const last = yield* list("", continued.nextCursor ?? "").pipe(Effect.provide(layer));
      expect(last.repositories.map((repository) => repository.repository)).toEqual(["group/last"]);
      expect(last.nextCursor).toBeNull();
      expect(requests.filter((sent) => sent.url.includes("page=2"))).toHaveLength(1);
    });
  });

  it.effect("reports one unreachable host without failing the others", () => {
    const hosts = ["gitlab.com", "git.example.com"];
    const { layer } = harness(
      (sent) =>
        sent.url.startsWith("https://git.example.com/")
          ? { status: 500, body: "" }
          : restAnswer(sent),
      { hosts },
    );

    return Effect.gen(function* () {
      const result = yield* list().pipe(Effect.provide(layer));
      expect(result.repositories.map((repository) => repository.repository)).toEqual([
        "group/bundle",
        "group/manifest",
        "group/release",
      ]);
      expect(result.unavailable.map((entry) => entry.host)).toEqual(["git.example.com"]);
    });
  });

  it.effect("downloads a release asset from the host the link names", () => {
    const { layer, requests } = harness((sent) => {
      if (sent.url === "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb") {
        return { body: "mcpb-bytes", headers: { "content-type": "application/octet-stream" } };
      }
      const path = sent.url.replace(/^https:\/\/[^/]+\/api\/v4\//u, "");
      if (path === `projects/${encodeURIComponent("group/release")}/releases/v1.0.0`) {
        return json({ assets: { links: [release.assets.links[0]] } });
      }
      return restAnswer(sent);
    });

    return Effect.gen(function* () {
      const bytes = yield* gitLabMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "gitlab.com",
            repository: "group/release",
            artifact: { kind: "release-asset", tag: "v1.0.0", assetName: "notes.mcpb" },
            maxBytes: 1_000_000,
          }),
        ),
        Effect.provide(layer),
      );
      expect(decrypt(bytes)).toBe("mcpb-bytes");
      expect(requests.map((sent) => sent.url)).toEqual([
        "https://gitlab.com/api/v4/projects/group%2Frelease/releases/v1.0.0",
        "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb",
      ]);
      expect(requests[1]?.privateToken).toBe("glpat_test");
    });
  });

  it.effect("keeps the private token on the forge's own origin", () => {
    const releaseWith =
      (href: string) =>
      (sent: Sent): Reply => {
        const path = apiPath(sent);
        if (path === `projects/${encodeURIComponent("group/release")}/releases/v1.0.0`) {
          return json({ assets: { links: [{ name: "notes.mcpb", url: href }] } });
        }
        if (sent.url === href) {
          return { body: "mcpb-bytes", headers: { "content-type": "application/octet-stream" } };
        }
        return restAnswer(sent);
      };
    const elsewhere = harness(releaseWith("https://cdn.example.com/notes.mcpb"));
    const plainHttp = harness(releaseWith("http://gitlab.com/group/release/notes.mcpb"));
    const artifact = {
      kind: "release-asset",
      tag: "v1.0.0",
      assetName: "notes.mcpb",
    } as const;
    const download = (layer: ReturnType<typeof harness>["layer"]) =>
      gitLabMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "gitlab.com",
            repository: "group/release",
            artifact,
            maxBytes: 1_000_000,
          }),
        ),
        Effect.provide(layer),
      );

    return Effect.gen(function* () {
      const bytes = yield* download(elsewhere.layer);
      expect(decrypt(bytes)).toBe("mcpb-bytes");
      expect(elsewhere.requests.map((sent) => sent.privateToken)).toEqual([
        "glpat_test",
        undefined,
      ]);

      const refused = yield* Effect.result(download(plainHttp.layer));
      expect(Result.isFailure(refused) ? refused.failure.reason : undefined).toBe("unavailable");
      expect(Result.isFailure(refused) ? refused.failure.message : "").toMatch(/non-HTTPS/u);
      expect(plainHttp.requests).toHaveLength(1);
    });
  });

  it.effect("downloads an archive at the commit the listing recorded", () => {
    const { layer, requests } = harness((sent) =>
      sent.url.endsWith("/repository/archive.zip?sha=b0b0b0")
        ? { body: "zip-bytes", headers: { "content-type": "application/zip" } }
        : restAnswer(sent),
    );

    return Effect.gen(function* () {
      const bytes = yield* gitLabMcpDiscovery.make.pipe(
        Effect.flatMap((made) =>
          made.download({
            host: "gitlab.com",
            repository: "group/bundle",
            artifact: { kind: "archive", commit: "b0b0b0" },
            maxBytes: 1_000_000,
          }),
        ),
        Effect.provide(layer),
      );
      expect(decrypt(bytes)).toBe("zip-bytes");
      expect(requests.map((sent) => sent.url)).toEqual([
        "https://gitlab.com/api/v4/projects/group%2Fbundle/repository/archive.zip?sha=b0b0b0",
      ]);
      expect(requests[0]?.authorization).toBeUndefined();
    });
  });

  it.effect("stops at the inspection budget and resumes after the last inspected project", () => {
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      project(index === 24 ? "group/stop" : index === 25 ? "group/next" : `group/plain${index}`),
    );
    const answers = qualifyingAnswers(["group/stop", "group/next"]);
    const { layer, requests } = harness((sent) => {
      const path = apiPath(sent);
      if (path.startsWith("projects?membership=true")) return json(firstPage);
      return answers.get(path) ?? restAnswer(sent);
    });
    const inspectedOf = (sent: Sent) => sent.url.includes("/repository/files/server.json/raw");

    return Effect.gen(function* () {
      const initial = yield* list().pipe(Effect.provide(layer));
      expect(initial.repositories.map((repository) => repository.repository)).toEqual([
        "group/stop",
      ]);
      expect(initial.nextCursor).not.toBeNull();
      expect(requests.filter(inspectedOf)).toHaveLength(25);

      const continued = yield* list("", initial.nextCursor ?? "").pipe(Effect.provide(layer));
      expect(continued.repositories.map((repository) => repository.repository)).toEqual([
        "group/next",
      ]);
    });
  });

  it.effect("downloads a url artifact with the token only on the forge's own origin", () => {
    const { layer, requests } = harness(() => ({
      body: "mcpb-bytes",
      headers: { "content-type": "application/octet-stream" },
    }));

    return Effect.gen(function* () {
      const made = yield* gitLabMcpDiscovery.make.pipe(Effect.provide(layer));
      for (const url of [
        "https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb",
        "https://cdn.example.com/notes.mcpb",
      ]) {
        const bytes = yield* made.download({
          host: "gitlab.com",
          repository: "group/release",
          artifact: { kind: "url", url },
          maxBytes: 1_000_000,
        });
        expect(decrypt(bytes)).toBe("mcpb-bytes");
      }
      expect(requests.map((sent) => [sent.url, sent.privateToken])).toEqual([
        ["https://gitlab.com/group/release/-/releases/v1.0.0/downloads/notes.mcpb", "glpat_test"],
        ["https://cdn.example.com/notes.mcpb", undefined],
      ]);
    });
  });
});
