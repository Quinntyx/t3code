import * as pages from "@t3tools/source-control-testing/mcpDiscovery";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoMcpDiscovery from "./forgejoMcpDiscovery.ts";

const { encodeJson } = pages;

const forgejoLogin = { name: "maria", url: "https://forgejo.test", user: "maria", default: "true" };
const giteaLogin = { name: "ada", url: "https://gitea.test", user: "ada", default: "true" };

const repository = (host: string, fullName: string, description: string, isPrivate = false) => ({
  full_name: fullName,
  description,
  private: isPrivate,
  html_url: `https://${host}/${fullName}`,
});

const firstPage = (host: string) => `${host} user/repos?limit=50&page=1`;

const answers = () => {
  const rows = pages.sampleRepositories((...args) => repository("forgejo.test", ...args));
  const fixture = new Map<string, string>([
    [firstPage("forgejo.test"), encodeJson(rows)],
    ["forgejo.test repos/acme/tools", encodeJson(rows[0])],
    ["forgejo.test repos/acme/tools/raw/server.json?ref=toolssha", encodeJson({ name: "tools" })],
    [
      "forgejo.test repos/acme/notes/raw/manifest.json?ref=notessha",
      encodeJson({ server: { mcp_config: {} } }),
    ],
    [
      "forgejo.test repos/acme/chat/releases?limit=5",
      encodeJson([
        { tag_name: "v1", draft: false, assets: [{ name: "chat.mcpb" }, { name: "notes.txt" }] },
      ]),
    ],
    ["forgejo.test repos/acme/plain/raw/server.json?ref=plainsha", "not json"],
  ]);
  for (const name of pages.examples)
    fixture.set(
      `forgejo.test repos/acme/${name}/commits?limit=1`,
      encodeJson([{ sha: `${name}sha` }]),
    );
  return fixture;
};

const discovery = (
  fixture: ReadonlyMap<string, string | ForgejoCli.ForgejoCliError> = answers(),
  logins = [forgejoLogin],
) => {
  const paths: string[] = [];
  const cli = Layer.mock(ForgejoCli.ForgejoCli)({
    listLogins: (input) => Effect.succeed(input.command === "fj" ? [...logins] : []),
    token: () => Effect.succeed("fj-token"),
    api: (input) => {
      paths.push(input.path);
      const found = fixture.get(`${input.host} ${input.path}`);
      return typeof found === "string"
        ? Effect.succeed(TestSourceControlHost.processOutput(found))
        : Effect.fail(
            found ??
              new ForgejoCli.ForgejoCliError({
                command: "tea",
                cwd: input.cwd,
                reason: "not-found",
                detail: `Unexpected request ${input.path}`,
              }),
          );
    },
  });

  const driver = ForgejoMcpDiscovery.make.pipe(
    Effect.provide([cli, pages.transport([])]),
    Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
  );
  return { driver, paths };
};

const publish = (
  fixture: Map<string, string | ForgejoCli.ForgejoCliError>,
  host: string,
  path: string,
) => {
  const sha = `${path.replace(/\W/gu, "")}sha`;
  const base = `${host} repos/${path}`;
  fixture.set(`${base}/commits?limit=1`, encodeJson([{ sha }]));
  fixture.set(`${base}/raw/server.json?ref=${sha}`, encodeJson({ name: path }));
  fixture.set(`${base}/releases?limit=5`, encodeJson([]));
};

it.effect("lists, filters and reads published servers, manifests and bundles", () =>
  Effect.gen(function* () {
    yield* pages.checkListing(yield* discovery().driver, "forgejo.test", "v1");
  }),
);

it.effect("reports a host it cannot read and still lists the other hosts' repositories", () =>
  Effect.gen(function* () {
    const fixture = new Map<string, string | ForgejoCli.ForgejoCliError>();
    fixture.set(
      firstPage("gitea.test"),
      encodeJson([repository("gitea.test", "ada/relay", "Relay server")]),
    );
    publish(fixture, "gitea.test", "ada/relay");
    fixture.set(
      firstPage("forgejo.test"),
      new ForgejoCli.ForgejoCliError({
        command: "fj",
        cwd: "/home/ada",
        reason: "missing-cli",
        detail: "fj is not installed",
      }),
    );
    const driver = yield* discovery(fixture, [forgejoLogin, giteaLogin]).driver;
    const page = yield* driver.listRepositories({ query: "" });

    assert.deepStrictEqual(
      page.unavailable.map((entry) => entry.host),
      ["forgejo.test"],
    );
    assert.match(page.unavailable[0]?.message ?? "", /Forgejo CLI/u);
    assert.deepStrictEqual(pages.names(page), ["ada/relay"]);
  }),
);

it.effect("reads a root file at the requested commit", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      "forgejo.test repos/acme/tools/raw/server.json?ref=toolssha",
      encodeJson({ name: "tools", repository: {} }),
    );
    const { driver, paths } = discovery(fixture);
    const document = yield* (yield* driver).readRootFile({
      host: "forgejo.test",
      repository: "acme/tools",
      commit: "toolssha",
      path: "server.json",
    });

    assert.deepStrictEqual(document, { name: "tools", repository: {} });
    assert.deepStrictEqual(paths, ["repos/acme/tools/raw/server.json?ref=toolssha"]);
  }),
);

it.effect("resumes at both scan limits and finds matches on later pages", () =>
  Effect.gen(function* () {
    const fixture = answers();
    const host = "forgejo.test";
    const row = (name: string) => repository(host, name, "Bundle");
    fixture.set(`${host} user/repos?limit=50&page=1`, encodeJson(pages.first.map(row)));
    fixture.set(`${host} user/repos?limit=50&page=2`, encodeJson([row(pages.last)]));
    for (const name of pages.published) publish(fixture, host, name);
    const { driver, paths } = discovery(fixture);
    yield* pages.checkPages(
      yield* driver,
      () => paths.filter((path) => path.endsWith("/commits?limit=1")).length,
    );
  }),
);

it.effect("downloads commit archives and same-origin bundles with the CLI token", () =>
  Effect.gen(function* () {
    const driver = yield* discovery(new Map()).driver;
    const url = "https://forgejo.test/acme/tools/releases/download/v1/chat.mcpb";
    const requests = yield* pages.checkDownloads(driver, "forgejo.test", "acme/tools", [
      { kind: "archive", commit: "abc123" },
      { kind: "url", url },
    ]);
    assert.deepStrictEqual(requests, [
      ["https://forgejo.test/api/v1/repos/acme/tools/archive/abc123.zip", "token fj-token"],
      [url, "token fj-token"],
    ]);
  }),
);
