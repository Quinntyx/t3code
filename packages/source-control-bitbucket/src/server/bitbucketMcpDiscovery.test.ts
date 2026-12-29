import * as pages from "@t3tools/source-control-testing/mcpDiscovery";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketMcpDiscovery from "./bitbucketMcpDiscovery.ts";

const { encodeJson } = pages;

const apiBase = "https://api.bitbucket.org/2.0";

const repository = (fullName: string, description: string, isPrivate = false) => ({
  full_name: fullName,
  description,
  is_private: isPrivate,
  mainbranch: { name: "main" },
  links: { html: { href: `https://bitbucket.org/${fullName}` } },
});

const key = "/repositories/acme?role=member&sort=-updated_on&pagelen=50&page=";
const answers = () => {
  const rows = pages.sampleRepositories(repository);
  const fixture = new Map([
    [
      "/user/workspaces?pagelen=50&page=1",
      encodeJson({ values: [{ workspace: { slug: "acme" } }] }),
    ],
    [key + 1, encodeJson({ values: rows })],
    ["/repositories/acme/tools", encodeJson(rows[0])],
    ["/repositories/acme/tools/src/toolssha/server.json", encodeJson({ name: "tools" })],
    [
      "/repositories/acme/notes/src/notessha/manifest.json",
      encodeJson({ server: { mcp_config: {} } }),
    ],
    ["/repositories/acme/plain/src/plainsha/server.json", "not json"],
    ["/repositories/acme/chat/src/chatsha/server.json", "not json"],
    [
      "/repositories/acme/chat/downloads?pagelen=25",
      encodeJson({ values: [{ name: "chat.mcpb" }, { name: "README.md" }] }),
    ],
  ]);
  for (const name of pages.examples)
    fixture.set(
      `/repositories/acme/${name}/refs/branches/main`,
      encodeJson({ target: { hash: `${name}sha` } }),
    );
  return fixture;
};

const notFound = () =>
  new BitbucketApi.BitbucketResponseError({
    operation: "request",
    status: 404,
    responseBodyLength: 0,
  });

const discovery = (fixture = answers(), signedIn = true) => {
  const paths: string[] = [];
  const api = Layer.mock(BitbucketApi.BitbucketApi)({
    probeAuth: Effect.succeed(
      providerAuth(
        signedIn
          ? { status: "authenticated", host: "api.bitbucket.org" }
          : { status: "unauthenticated", detail: "No credential." },
      ),
    ),
    request: ({ url }) => {
      const path = url.replace(apiBase, "");
      paths.push(path);
      const body = fixture.get(path);
      return body === undefined
        ? Effect.fail(notFound())
        : Effect.succeed({ body, truncated: false });
    },
    httpAuthHeader: Effect.succeed(Redacted.make("Bearer bb-token")),
  });
  const driver = BitbucketMcpDiscovery.make.pipe(Effect.provide([api, pages.transport([])]));
  return { driver, paths };
};

it.effect("lists, filters and reads published servers, manifests and bundles", () =>
  Effect.gen(function* () {
    yield* pages.checkListing(yield* discovery().driver, "bitbucket.org", "downloads");
  }),
);

it.effect("resumes at both scan limits and retries a failed workspace page", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      key + 1,
      encodeJson({ values: pages.first.map((name) => repository(name, "Bundle")) }),
    );
    fixture.set(key + 2, encodeJson({ values: [repository(pages.last, "Bundle")] }));
    for (const name of pages.published) {
      const base = `/repositories/${name}`;
      const sha = `${name.replace(/\W/gu, "")}sha`;
      fixture.set(`${base}/refs/branches/main`, encodeJson({ target: { hash: sha } }));
      fixture.set(`${base}/src/${sha}/server.json`, encodeJson({ name }));
      fixture.set(`${base}/downloads?pagelen=25`, encodeJson({ values: [] }));
    }
    const test = discovery(fixture);
    const driver = yield* test.driver;
    yield* pages.checkPages(
      driver,
      () => test.paths.filter((path) => path.endsWith("/refs/branches/main")).length,
    );
    fixture.delete(key + 2);
    const partial = yield* driver.listRepositories({ query: "gen19" });
    assert.strictEqual(partial.repositories[0]?.repository, "acme/gen19");
    assert.lengthOf(partial.unavailable, 1);
    fixture.set(key + 2, encodeJson({ values: [] }));
    const retry = yield* driver.listRepositories({
      query: "gen19",
      cursor: partial.nextCursor ?? "",
    });
    assert.deepStrictEqual(retry.repositories, []);
    assert.isNull(retry.nextCursor);
  }),
);
it.effect("asks for a sign-in instead of listing repositories without a credential", () =>
  Effect.gen(function* () {
    const driver = yield* discovery(new Map(), false).driver;
    const page = yield* driver.listRepositories({ query: "" });

    assert.deepStrictEqual(page.repositories, []);
    assert.deepStrictEqual(page.nextCursor, null);
    assert.match(page.unavailable[0]?.message ?? "", /Sign in to Bitbucket/u);
    assert.strictEqual(page.unavailable[0]?.host, "bitbucket.org");
  }),
);

it.effect("reads a root file at the requested commit and distinguishes missing files", () =>
  Effect.gen(function* () {
    const driver = yield* discovery().driver;
    const input = {
      host: "api.bitbucket.org",
      repository: "acme/tools",
      path: "server.json",
    } as const;
    assert.deepStrictEqual(yield* driver.readRootFile({ ...input, commit: "toolssha" }), {
      name: "tools",
    });
    const result = yield* Effect.result(driver.readRootFile({ ...input, commit: "missing" }));
    assert.strictEqual(result._tag === "Failure" && result.failure.reason, "not-found");
  }),
);

it.effect("keeps the token on the archive origin and off external download URLs", () =>
  Effect.gen(function* () {
    const name = "release-bot.mcpb";
    const href = `https://bb.test/signed/${name}`;
    const fixture = new Map([
      [
        "/repositories/acme/release-bot/downloads?pagelen=50",
        encodeJson({ values: [{ name, links: { self: { href } } }] }),
      ],
    ]);
    const driver = yield* discovery(fixture).driver;
    const repository = "acme/release-bot";
    const requests = yield* pages.checkDownloads(driver, "api.bitbucket.org", repository, [
      { kind: "archive", commit: "abc123" },
      { kind: "release-asset", tag: "downloads", assetName: name },
      { kind: "url", url: `https://bitbucket.org/${repository}/downloads/${name}` },
    ]);
    assert.deepStrictEqual(requests, [
      [`https://bitbucket.org/${repository}/get/abc123.zip`, "Bearer bb-token"],
      [href, null],
      [href, null],
    ]);
  }),
);
