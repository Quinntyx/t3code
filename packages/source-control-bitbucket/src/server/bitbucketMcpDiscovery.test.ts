import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { providerAuth } from "@t3tools/source-control-core/server/discovery";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketMcpDiscovery from "./bitbucketMcpDiscovery.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const apiBase = "https://api.bitbucket.org/2.0";

const repository = (fullName: string, description: string, isPrivate = false) => ({
  full_name: fullName,
  description,
  is_private: isPrivate,
  mainbranch: { name: "main" },
  links: { html: { href: `https://bitbucket.org/${fullName}` } },
});

const answers = (): Map<string, string> =>
  new Map([
    [
      "/user/workspaces?pagelen=50&page=1",
      encodeJson({ values: [{ workspace: { slug: "acme" } }] }),
    ],
    [
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=1",
      encodeJson({
        values: [
          repository("acme/toolkit", "Deploy toolkit"),
          repository("acme/handbook", "Handbook", true),
          repository("acme/release-bot", "Ships bundles"),
          repository("acme/plain", "Nothing published"),
        ],
      }),
    ],
    ["/repositories/acme/toolkit/src/toolkitsha/server.json", encodeJson({ name: "toolkit" })],
    [
      "/repositories/acme/toolkit/refs/branches/main",
      encodeJson({ target: { hash: "toolkitsha" } }),
    ],
    ["/repositories/acme/toolkit/downloads?pagelen=25", encodeJson({ values: [] })],
    [
      "/repositories/acme/handbook/src/handbooksha/manifest.json",
      encodeJson({ server: { mcp_config: {} } }),
    ],
    [
      "/repositories/acme/handbook/refs/branches/main",
      encodeJson({ target: { hash: "handbooksha" } }),
    ],
    ["/repositories/acme/handbook/downloads?pagelen=25", encodeJson({ values: [] })],
    ["/repositories/acme/release-bot/src/botsha/server.json", "not json"],
    [
      "/repositories/acme/release-bot/downloads?pagelen=25",
      encodeJson({
        values: [
          {
            name: "release-bot.mcpb",
            links: { self: { href: "https://bb.test/release-bot.mcpb" } },
          },
          { name: "README.md" },
        ],
      }),
    ],
    [
      "/repositories/acme/release-bot/refs/branches/main",
      encodeJson({ target: { hash: "botsha" } }),
    ],
    ["/repositories/acme/plain/refs/branches/main", encodeJson({ target: { hash: "plainsha" } })],
    ["/repositories/acme/plain/src/plainsha/server.json", "not json"],
    ["/repositories/acme/plain/downloads?pagelen=25", encodeJson({ values: [] })],
  ]);

const notFound = () =>
  new BitbucketApi.BitbucketResponseError({
    operation: "request",
    status: 404,
    responseBodyLength: 0,
  });

/** The requests an MCP-qualifying repository answers. */
const qualifying = (fullName: string): ReadonlyArray<readonly [string, string]> => {
  const sha = `${fullName.replace(/\W/gu, "")}sha`;
  return [
    [`/repositories/${fullName}/refs/branches/main`, encodeJson({ target: { hash: sha } })],
    [`/repositories/${fullName}/src/${sha}/server.json`, encodeJson({ name: fullName })],
    [`/repositories/${fullName}/downloads?pagelen=25`, encodeJson({ values: [] })],
  ];
};

const makeApi = (
  lookup: (path: string) => string | BitbucketApi.BitbucketApiError | undefined,
  authHeader: Redacted.Redacted<string> | undefined = Redacted.make("Bearer bb-token"),
) =>
  BitbucketApi.BitbucketApi.of({
    probeAuth: Effect.succeed(providerAuth({ status: "authenticated", host: "api.bitbucket.org" })),
    request: (input) => {
      const path = input.url.replace(apiBase, "");
      const found = lookup(path);
      return typeof found === "string"
        ? Effect.succeed({ body: found, truncated: false })
        : Effect.fail(found ?? notFound());
    },
    listPullRequests: () => Effect.die(new Error("The discovery module lists no pull requests.")),
    getPullRequest: () => Effect.die(new Error("The discovery module reads no pull request.")),
    getRepositoryCloneUrls: () =>
      Effect.die(new Error("The discovery module resolves no clone url.")),
    createRepository: () => Effect.die(new Error("The discovery module creates no repository.")),
    createPullRequest: () => Effect.die(new Error("The discovery module opens no pull request.")),
    getDefaultBranch: () => Effect.die(new Error("The discovery module reads no default branch.")),
    checkoutPullRequest: () => Effect.die(new Error("The discovery module checks out nothing.")),
    httpAuthHeader: Effect.succeed(authHeader),
  });

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
}

const makeFetch =
  (requests: Array<Sent>) =>
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
    });
    return new Response(new Uint8Array([7, 8, 9]));
  };

const makeTransport = (requests: Array<Sent>) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.Fetch, makeFetch(requests) as typeof globalThis.fetch),
  );

const makeDiscovery = (api: BitbucketApi.BitbucketApi["Service"], requests: Array<Sent> = []) =>
  BitbucketMcpDiscovery.make.pipe(
    Effect.provideService(BitbucketApi.BitbucketApi, api),
    Effect.provide(makeTransport(requests)),
  );

it.effect(
  "lists only repositories that carry a root server.json, an MCPB manifest, or .mcpb downloads",
  () =>
    Effect.gen(function* () {
      const fixture = answers();
      const discovery = yield* makeDiscovery(makeApi((path) => fixture.get(path)));
      const page = yield* discovery.listRepositories({ query: "" });

      assert.deepStrictEqual(
        page.repositories.map((item) => [item.repository, item.commit, item.isPrivate]),
        [
          ["acme/toolkit", "toolkitsha", false],
          ["acme/handbook", "handbooksha", true],
          ["acme/release-bot", "botsha", false],
        ],
      );
      assert.deepStrictEqual(page.repositories[2]?.release, {
        tag: "downloads",
        assetNames: ["release-bot.mcpb"],
      });
      assert.deepStrictEqual(page.unavailable, []);
      assert.strictEqual(page.nextCursor, null);
    }),
);

it.effect("filters the page by a case-insensitive repository or description match", () =>
  Effect.gen(function* () {
    const fixture = answers();
    const discovery = yield* makeDiscovery(makeApi((path) => fixture.get(path)));
    const page = yield* discovery.listRepositories({ query: "DEPLOY" });

    assert.deepStrictEqual(
      page.repositories.map((item) => item.repository),
      ["acme/toolkit"],
    );
  }),
);

it.effect("finds a repository whose only match is on a later page", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=1",
      encodeJson({
        values: Array.from({ length: 50 }, (_, index) =>
          repository(`acme/filler${index}`, "Filler"),
        ),
      }),
    );
    fixture.set(
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=2",
      encodeJson({ values: [repository("acme/needle", "Needle server")] }),
    );
    for (const [path, body] of qualifying("acme/needle")) fixture.set(path, body);
    const paths: Array<string> = [];
    const discovery = yield* makeDiscovery(
      makeApi((path) => {
        paths.push(path);
        return fixture.get(path);
      }),
    );
    const page = yield* discovery.listRepositories({ query: "needle" });

    assert.deepStrictEqual(
      page.repositories.map((item) => item.repository),
      ["acme/needle"],
    );
    assert.strictEqual(page.nextCursor, null);
    assert.deepStrictEqual(
      paths.filter((path) => path.endsWith("page=2")),
      ["/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=2"],
    );
  }),
);

it.effect("resumes after the repository where the page limit stopped it", () =>
  Effect.gen(function* () {
    const generated = Array.from({ length: 21 }, (_, index) => `acme/gen${index}`);
    const fixture = answers();
    fixture.set(
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=1",
      encodeJson({
        values: [
          ...generated.map((path) => repository(path, "Bundle")),
          ...Array.from({ length: 29 }, (_, index) =>
            repository(`acme/plain${index}`, "Nothing published"),
          ),
        ],
      }),
    );
    fixture.set(
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=2",
      encodeJson({ values: [repository("acme/last", "Later bundle")] }),
    );
    for (const [path, body] of [...generated, "acme/last"].flatMap(qualifying)) {
      fixture.set(path, body);
    }
    const discovery = yield* makeDiscovery(makeApi((path) => fixture.get(path)));

    const initial = yield* discovery.listRepositories({ query: "" });
    assert.strictEqual(initial.repositories.length, 20);
    assert.strictEqual(initial.repositories[19]?.repository, "acme/gen19");
    assert.isNotNull(initial.nextCursor);

    const continued = yield* discovery.listRepositories({
      query: "",
      cursor: initial.nextCursor ?? "",
    });
    assert.deepStrictEqual(
      continued.repositories.map((item) => item.repository),
      ["acme/gen20"],
    );
    assert.isNotNull(continued.nextCursor);

    const last = yield* discovery.listRepositories({
      query: "",
      cursor: continued.nextCursor ?? "",
    });
    assert.deepStrictEqual(
      last.repositories.map((item) => item.repository),
      ["acme/last"],
    );
    assert.strictEqual(last.nextCursor, null);
  }),
);

it.effect("asks for a sign-in instead of listing repositories without a credential", () =>
  Effect.gen(function* () {
    const api = BitbucketApi.BitbucketApi.of({
      ...makeApi(() => undefined),
      probeAuth: Effect.succeed(
        providerAuth({ status: "unauthenticated", detail: "No credential." }),
      ),
    });
    const discovery = yield* makeDiscovery(api);
    const page = yield* discovery.listRepositories({ query: "" });

    assert.deepStrictEqual(page.repositories, []);
    assert.deepStrictEqual(page.nextCursor, null);
    assert.match(page.unavailable[0]?.message ?? "", /Sign in to Bitbucket/u);
    assert.strictEqual(page.unavailable[0]?.host, "bitbucket.org");
  }),
);

it.effect("reads one repository as a listing describes it", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set("/repositories/acme/toolkit", encodeJson(repository("acme/toolkit", "Toolkit")));
    const discovery = yield* makeDiscovery(makeApi((path) => fixture.get(path)));
    const found = yield* discovery.readRepository({
      host: "bitbucket.org",
      repository: "acme/toolkit",
    });
    assert.strictEqual(found?.commit, "toolkitsha");
    assert.deepStrictEqual(found?.serverJson, { name: "toolkit" });
    assert.strictEqual(
      yield* discovery.readRepository({ host: "bitbucket.org", repository: "acme/gone" }),
      undefined,
    );
  }),
);

it.effect("reads a root file at the requested commit", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      "/repositories/acme/toolkit/src/toolkitsha/server.json",
      encodeJson({ name: "toolkit", repository: {} }),
    );
    const discovery = yield* makeDiscovery(makeApi((path) => fixture.get(path)));
    const document = yield* discovery.readRootFile({
      host: "api.bitbucket.org",
      repository: "acme/toolkit",
      commit: "toolkitsha",
      path: "server.json",
    });

    assert.deepStrictEqual(document, { name: "toolkit", repository: {} });
  }),
);

it.effect("reports a missing root file as not-found", () =>
  Effect.gen(function* () {
    const discovery = yield* makeDiscovery(makeApi(() => undefined));
    const result = yield* Effect.result(
      discovery.readRootFile({
        host: "api.bitbucket.org",
        repository: "acme/toolkit",
        commit: "toolkitsha",
        path: "server.json",
      }),
    );

    assert.strictEqual(Result.isFailure(result), true);
    assert.strictEqual(Result.isFailure(result) ? result.failure.reason : undefined, "not-found");
  }),
);

it.effect("downloads a .mcpb download with the API credential", () =>
  Effect.gen(function* () {
    const requests: Array<Sent> = [];
    const fixture = answers();
    fixture.set(
      "/repositories/acme/release-bot/downloads?pagelen=50",
      encodeJson({
        values: [
          {
            name: "release-bot.mcpb",
            links: { self: { href: "https://bb.test/release-bot.mcpb" } },
          },
        ],
      }),
    );
    const discovery = yield* makeDiscovery(
      makeApi((path) => fixture.get(path)),
      requests,
    );
    const bytes = yield* discovery
      .download({
        host: "api.bitbucket.org",
        repository: "acme/release-bot",
        artifact: { kind: "release-asset", tag: "downloads", assetName: "release-bot.mcpb" },
        maxBytes: 1024,
      })
      .pipe(Effect.provide(makeTransport(requests)));

    assert.deepStrictEqual([...bytes], [7, 8, 9]);
    assert.deepStrictEqual(
      requests.map((request) => [request.url, request.headers["authorization"]]),
      [["https://bb.test/release-bot.mcpb", undefined]],
    );
  }),
);

it.effect("downloads a commit archive from the web origin", () =>
  Effect.gen(function* () {
    const requests: Array<Sent> = [];
    const discovery = yield* makeDiscovery(
      makeApi(() => undefined),
      requests,
    );
    yield* discovery
      .download({
        host: "api.bitbucket.org",
        repository: "acme/toolkit",
        artifact: { kind: "archive", commit: "abc123" },
        maxBytes: 1024,
      })
      .pipe(Effect.provide(makeTransport(requests)));

    assert.deepStrictEqual(
      requests.map((request) => [request.url, request.headers["authorization"]]),
      [["https://bitbucket.org/acme/toolkit/get/abc123.zip", "Bearer bb-token"]],
    );
  }),
);

it.effect("stops at the inspection budget and resumes after the last inspected repository", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=1",
      encodeJson({
        values: Array.from({ length: 50 }, (_, index) =>
          repository(
            index === 24 ? "acme/stop" : index === 25 ? "acme/next" : `acme/plain${index}`,
            "Nothing published",
          ),
        ),
      }),
    );
    for (const [path, body] of ["acme/stop", "acme/next"].flatMap(qualifying)) {
      fixture.set(path, body);
    }
    const paths: Array<string> = [];
    const discovery = yield* makeDiscovery(
      makeApi((path) => {
        paths.push(path);
        return fixture.get(path);
      }),
    );
    const inspectedOf = (path: string) => path.endsWith("/refs/branches/main");

    const initial = yield* discovery.listRepositories({ query: "" });
    assert.deepStrictEqual(
      initial.repositories.map((item) => item.repository),
      ["acme/stop"],
    );
    assert.isNotNull(initial.nextCursor);
    assert.strictEqual(paths.filter(inspectedOf).length, 25);

    const continued = yield* discovery.listRepositories({
      query: "",
      cursor: initial.nextCursor ?? "",
    });
    assert.deepStrictEqual(
      continued.repositories.map((item) => item.repository),
      ["acme/next"],
    );
  }),
);

it.effect("downloads a url artifact of the repository's own download through the API", () =>
  Effect.gen(function* () {
    const requests: Array<Sent> = [];
    const fixture = answers();
    fixture.set(
      "/repositories/acme/release-bot/downloads?pagelen=50",
      encodeJson({
        values: [
          {
            name: "release-bot.mcpb",
            links: { self: { href: "https://bb.test/signed/release-bot.mcpb" } },
          },
        ],
      }),
    );
    const discovery = yield* makeDiscovery(
      makeApi((path) => fixture.get(path)),
      requests,
    );
    const bytes = yield* discovery
      .download({
        host: "api.bitbucket.org",
        repository: "acme/release-bot",
        artifact: {
          kind: "url",
          url: "https://bitbucket.org/acme/release-bot/downloads/release-bot.mcpb",
        },
        maxBytes: 1024,
      })
      .pipe(Effect.provide(makeTransport(requests)));
    assert.deepStrictEqual([...bytes], [7, 8, 9]);
    assert.deepStrictEqual(
      requests.map((request) => [request.url, request.headers["authorization"]]),
      [["https://bb.test/signed/release-bot.mcpb", undefined]],
    );
  }),
);
