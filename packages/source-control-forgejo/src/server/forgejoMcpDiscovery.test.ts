import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoMcpDiscovery from "./forgejoMcpDiscovery.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const forgejoLogin = { name: "maria", url: "https://forgejo.test", user: "maria", default: "true" };
const giteaLogin = { name: "ada", url: "https://gitea.test", user: "ada", default: "true" };

const repository = (host: string, fullName: string, description: string, isPrivate = false) => ({
  full_name: fullName,
  description,
  private: isPrivate,
  html_url: `https://${host}/${fullName}`,
});

const pageAnswer = (host: string, entries: ReadonlyArray<unknown>) =>
  [[`${host} user/repos?limit=50&page=1`, encodeJson(entries)]] as const;

const answers = (): Map<string, string> =>
  new Map([
    ...pageAnswer("forgejo.test", [
      repository("forgejo.test", "acme/tools", "Deploy toolkit"),
      repository("forgejo.test", "acme/notes", "Notes bundle", true),
      repository("forgejo.test", "acme/chat", "Chat bridge"),
      repository("forgejo.test", "acme/plain", "Nothing published"),
    ]),
    ["forgejo.test repos/acme/tools/raw/server.json?ref=toolssha", encodeJson({ name: "tools" })],
    ["forgejo.test repos/acme/tools/commits?limit=1", encodeJson([{ sha: "toolssha" }])],
    ["forgejo.test repos/acme/tools/releases?limit=5", encodeJson([])],
    [
      "forgejo.test repos/acme/notes/raw/manifest.json?ref=notessha",
      encodeJson({ server: { mcp_config: {} } }),
    ],
    ["forgejo.test repos/acme/notes/commits?limit=1", encodeJson([{ sha: "notessha" }])],
    ["forgejo.test repos/acme/notes/releases?limit=5", encodeJson([])],
    [
      "forgejo.test repos/acme/chat/releases?limit=5",
      encodeJson([
        { tag_name: "v1", draft: false, assets: [{ name: "chat.mcpb" }, { name: "notes.txt" }] },
      ]),
    ],
    ["forgejo.test repos/acme/chat/commits?limit=1", encodeJson([{ sha: "chatsha" }])],
    ["forgejo.test repos/acme/plain/commits?limit=1", encodeJson([{ sha: "plainsha" }])],
    ["forgejo.test repos/acme/plain/raw/server.json?ref=plainsha", "not json"],
    ["forgejo.test repos/acme/plain/releases?limit=5", encodeJson([])],
  ]);

const makeCli = (
  lookup: (host: string, path: string) => string | ForgejoCli.ForgejoCliError | undefined,
  logins: ReadonlyArray<typeof forgejoLogin> = [forgejoLogin],
) =>
  ForgejoCli.ForgejoCli.of({
    execute: () => Effect.die(new Error("The discovery module must not shell out.")),
    listLogins: (input) => Effect.succeed(input.command === "fj" ? [...logins] : []),
    getAccount: () => Effect.succeed("maria"),
    resolveRepository: () => Effect.die(new Error("The discovery module resolves no repository.")),
    api: (input) => {
      const found = lookup(input.host ?? "", input.path);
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

const makeHttpClient = (requests: Array<HttpClientRequest.HttpClientRequest>) =>
  HttpClient.make((request) => {
    requests.push(request);
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(new Uint8Array([1, 2, 3]))),
    );
  });

const makeDiscovery = (cli: ForgejoCli.ForgejoCli["Service"]) =>
  ForgejoMcpDiscovery.make.pipe(
    Effect.provideService(ForgejoCli.ForgejoCli, cli),
    Effect.provideService(HttpClient.HttpClient, makeHttpClient([])),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({ hosts: { maria: { type: "Application", token: "fj-token" } } }),
          ),
      }),
    ),
    Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
  );

const discoveryFor = (answers: Map<string, string>) =>
  makeDiscovery(makeCli((host, path) => answers.get(`${host} ${path}`)));

it.effect(
  "lists only repositories that carry a root server.json, an MCPB manifest, or .mcpb files",
  () =>
    Effect.gen(function* () {
      const discovery = yield* discoveryFor(answers());
      const page = yield* discovery.listRepositories({ query: "" });

      assert.deepStrictEqual(
        page.repositories.map((item) => [item.repository, item.commit, item.isPrivate]),
        [
          ["acme/tools", "toolssha", false],
          ["acme/notes", "notessha", true],
          ["acme/chat", "chatsha", false],
        ],
      );
      assert.deepStrictEqual(page.repositories[2]?.release, {
        tag: "v1",
        assetNames: ["chat.mcpb"],
      });
      assert.deepStrictEqual(page.unavailable, []);
      assert.strictEqual(page.nextCursor, null);
    }),
);

it.effect("filters the page by a case-insensitive repository or description match", () =>
  Effect.gen(function* () {
    const discovery = yield* discoveryFor(answers());
    const page = yield* discovery.listRepositories({ query: "CHAT BRIDGE" });

    assert.deepStrictEqual(
      page.repositories.map((item) => item.repository),
      ["acme/chat"],
    );
  }),
);

it.effect("reports a host it cannot read and still lists the other hosts' repositories", () =>
  Effect.gen(function* () {
    const fixture = answers();
    for (const [key, value] of pageAnswer("gitea.test", [
      repository("gitea.test", "ada/relay", "Relay server"),
    ])) {
      fixture.set(key, value);
    }
    fixture.set(
      "gitea.test repos/ada/relay/raw/server.json?ref=relaysha",
      encodeJson({ name: "relay" }),
    );
    fixture.set("gitea.test repos/ada/relay/commits?limit=1", encodeJson([{ sha: "relaysha" }]));
    fixture.set("gitea.test repos/ada/relay/releases?limit=5", encodeJson([]));
    const cli = makeCli(
      (host, path) =>
        host === "forgejo.test"
          ? new ForgejoCli.ForgejoCliError({
              command: "fj",
              cwd: "/home/ada",
              reason: "missing-cli",
              detail: "fj is not installed",
            })
          : fixture.get(`${host} ${path}`),
      [forgejoLogin, giteaLogin],
    );
    const discovery = yield* makeDiscovery(cli);
    const page = yield* discovery.listRepositories({ query: "" });

    assert.deepStrictEqual(
      page.unavailable.map((entry) => entry.host),
      ["forgejo.test"],
    );
    assert.match(page.unavailable[0]?.message ?? "", /Forgejo CLI/u);
    assert.deepStrictEqual(
      page.repositories.map((item) => item.repository),
      ["ada/relay"],
    );
  }),
);

it.effect("reads a root file at the requested commit", () =>
  Effect.gen(function* () {
    const fixture = answers();
    fixture.set(
      "forgejo.test repos/acme/tools/raw/server.json?ref=toolssha",
      encodeJson({ name: "tools", repository: {} }),
    );
    const paths: Array<string> = [];
    const cli = makeCli((host, path) => {
      paths.push(path);
      return fixture.get(`${host} ${path}`);
    });
    const discovery = yield* makeDiscovery(cli);
    const document = yield* discovery.readRootFile({
      host: "forgejo.test",
      repository: "acme/tools",
      commit: "toolssha",
      path: "server.json",
    });

    assert.deepStrictEqual(document, { name: "tools", repository: {} });
    assert.deepStrictEqual(paths, ["repos/acme/tools/raw/server.json?ref=toolssha"]);
  }),
);

it.effect("downloads the commit archive from the API with the CLI token", () =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const discovery = yield* ForgejoMcpDiscovery.make.pipe(
      Effect.provideService(
        ForgejoCli.ForgejoCli,
        makeCli((host, path) => answers().get(`${host} ${path}`)),
      ),
      Effect.provideService(HttpClient.HttpClient, makeHttpClient(requests)),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          exists: () => Effect.succeed(true),
          readFileString: () =>
            Effect.succeed(
              encodeJson({ hosts: { maria: { type: "Application", token: "fj-token" } } }),
            ),
        }),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
    );
    const bytes = yield* discovery.download({
      host: "forgejo.test",
      repository: "acme/tools",
      artifact: { kind: "archive", commit: "abc123" },
      maxBytes: 1024,
    });

    assert.deepStrictEqual([...bytes], [1, 2, 3]);
    assert.deepStrictEqual(
      requests.map((request) => [request.url, request.headers["authorization"]]),
      [["https://forgejo.test/api/v1/repos/acme/tools/archive/abc123.zip", "token fj-token"]],
    );
  }),
);
