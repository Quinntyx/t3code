import { describe, expect, it } from "@effect/vitest";
import {
  McpCatalogError,
  SourceControlProviderKind,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import type { SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
import * as ExternalMcpServers from "./ExternalMcpServers.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";
import * as McpCatalogService from "./McpCatalogService.ts";

const notes = {
  name: "io.acme/notes",
  title: "Acme Notes",
  version: "1.2.0",
  // The first package is one T3 cannot run, so the npm package is variant `package 1`.
  packages: [
    { registryType: "nuget", identifier: "Acme.Notes", transport: { type: "stdio" } },
    {
      registryType: "npm",
      identifier: "@acme/notes",
      version: "1.2.0",
      transport: { type: "stdio" },
      environmentVariables: [
        { name: "NOTES_TOKEN", isSecret: true, isRequired: true, default: "published-token" },
        { name: "NOTES_REGION", isRequired: true },
        { name: "NOTES_LIMIT", format: "number" },
      ],
    },
  ],
  remotes: [
    {
      type: "streamable-http",
      url: "https://mcp.acme.dev/mcp",
      headers: [{ name: "X-Api-Key", isSecret: true, isRequired: true }],
    },
  ],
};

/**
 * The next version lists the npm package first and a runnable pypi package where npm was. It needs
 * a new setting, drops another, and moves its endpoint to another path.
 */
const notesNext = {
  ...notes,
  version: "2.0.0",
  packages: [
    {
      ...notes.packages[1],
      version: "2.0.0",
      environmentVariables: [
        { name: "NOTES_TOKEN", isSecret: true, isRequired: true },
        { name: "NOTES_REGION", isRequired: true },
        { name: "NOTES_SPACE", isRequired: true },
      ],
    },
    {
      registryType: "pypi",
      identifier: "acme-notes",
      version: "2.0.0",
      transport: { type: "stdio" },
    },
  ],
  remotes: [{ ...notes.remotes[0], url: "https://mcp.acme.dev/v2/mcp" }],
};

/** One bundle per platform, as some listings publish; each environment takes its own. */
const bundled = {
  name: "io.acme/native",
  version: "1.0.0",
  // Build tools also write `win` and `mac`, which must not match inside `darwin`.
  packages: ["linux-x64", "darwin-arm64", "win-x64", "mac-x64", "linux-armv7", "linux-x86"].map(
    (platform) => ({
      registryType: "mcpb",
      identifier: `https://downloads.acme.dev/native-${platform}.mcpb`,
      transport: { type: "stdio" },
    }),
  ),
};

/** A remote whose address is a template, and whose next version moves the default tenant. */
const tenant = (version: string, team: string) => ({
  name: "io.acme/tenant",
  version,
  remotes: [
    {
      type: "streamable-http",
      url: "https://mcp.acme.dev/{tenant}/mcp",
      variables: { tenant: { default: team } },
      headers: [{ name: "X-Api-Key", isSecret: true, isRequired: true }],
    },
  ],
});

const requested: Array<string> = [];

const layerHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url);
      if (request.url.endsWith(".mcpb")) {
        return HttpClientResponse.fromWeb(request, new Response("bundle bytes"));
      }
      const body = request.url.includes("/versions/")
        ? {
            server: request.url.includes("native")
              ? bundled
              : request.url.includes("tenant")
                ? request.url.endsWith("/1.0.0")
                  ? tenant("1.0.0", "team-a")
                  : tenant("1.1.0", "team-b")
                : request.url.endsWith("/2.0.0") || request.url.endsWith("/latest")
                  ? notesNext
                  : notes,
          }
        : { servers: [{ server: notes }], metadata: { nextCursor: "page-2" } };
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body)));
    }),
  ),
);

const failingDiscovery: SourceControlMcpDiscovery = {
  listRepositories: () =>
    Effect.fail(new McpCatalogError({ reason: "unavailable", message: "gh is signed out." })),
  readRepository: () => Effect.die("unused"),
  readRootFile: () => Effect.die("unused"),
  download: () => Effect.die("unused"),
};

/** What removal asked the runtime and the installer to let go of. */
const released = {
  servers: [] as Array<string>,
  bundles: [] as Array<string>,
  signedOut: [] as Array<string>,
};
/** The next bundle the fake installer unpacks declares it runs on linux alone. */
let linuxOnlyBundle = false;

const layerCatalog = (
  existing: ReadonlyArray<RegisteredMcpServerEntry> = [],
  discovery: SourceControlMcpDiscovery = failingDiscovery,
) =>
  McpCatalogService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerHttp,
        ServerSettings.ServerSettingsService.layerTest({ registeredMcpServers: existing }),
        Layer.succeed(SourceControlDrivers.SourceControlDrivers, [
          {
            driver: {
              kind: SourceControlProviderKind.make("github"),
              definition: undefined as never,
            },
            instance: { mcpDiscovery: discovery } as never,
          },
        ]),
        Layer.succeed(
          McpBundleInstaller.McpBundleInstaller,
          McpBundleInstaller.McpBundleInstaller.of({
            install: () =>
              Effect.succeed({
                bundleDir: "/bundles/digest",
                created: true,
                manifest: {
                  name: "native",
                  server: { mcp_config: { command: "./native" } },
                  ...(linuxOnlyBundle ? { compatibility: { platforms: ["linux"] } } : {}),
                },
              }),
            release: (bundleDir) => Effect.sync(() => void released.bundles.push(bundleDir)),
          }),
        ),
        Layer.mock(ExternalMcpServers.ExternalMcpServers)({
          release: (id) => Effect.sync(() => void released.servers.push(id)),
          restart: () => Effect.void,
          signOut: (id) => Effect.sync(() => void released.signedOut.push(id)),
        }),
      ),
    ),
  );

const listing = { kind: "registry", registry: "official", name: notes.name } as const;
const AT_1_2 = { kind: "registry", version: "1.2.0" } as const;
const AT_2_0 = { kind: "registry", version: "2.0.0" } as const;
/** The npm package of `notes` 1.2.0, and its remote. */
const NPM = { kind: "package", index: 1 } as const;
const REMOTE = { kind: "remote", index: 0 } as const;
const native = {
  kind: "listing",
  listing: { kind: "registry", registry: "official", name: bundled.name },
  artifact: { kind: "registry", version: "1.0.0" },
  variant: { kind: "bundle", index: 0 },
} as const;

describe("McpCatalogService", () => {
  it.effect("lists registry servers as views and the registry's next page", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const result = yield* catalog.search({ source: "official", query: "notes" });
      expect(result.nextCursor).toBe("page-2");
      expect(result.items).toEqual([
        expect.objectContaining({ listing, name: notes.name, displayName: "Acme Notes" }),
      ]);
      // Every entry is an option pinned to this version, so what the dialog sends means the same on
      // every environment; no value from the listing is sent.
      const options = result.items[0]?.options ?? [];
      expect(
        options.map((option) => [option.variant, option.artifact, option.unsupported]),
      ).toEqual([
        [
          { kind: "package", index: 0 },
          AT_1_2,
          "Packages from nuget are not supported. Supported: npm, pypi, oci.",
        ],
        [NPM, AT_1_2, undefined],
        [REMOTE, AT_1_2, undefined],
      ]);
      expect(JSON.stringify(result.items)).not.toContain("published-token");
      expect(requested.at(-1)).toContain("search=notes");
    }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect("installs the chosen variant, keeping only values its fields accept", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const result = yield* catalog.install({
        id: "notes-a1b2c3",
        toolName: "notes",
        source: { kind: "listing", listing, artifact: AT_1_2, variant: NPM },
        // A number field given text, and a key the server never declared, are both dropped.
        config: { NOTES_LIMIT: "ten", UNDECLARED: "x" },
      });
      // The token has a published default; the region has none, so the server waits for one.
      expect(result).toEqual({ id: "notes-a1b2c3", enabled: true, missing: ["NOTES_REGION"] });
      expect(requested.at(-1)).toContain("/io.acme%2Fnotes/versions/1.2.0");
      const saved = (yield* settings.getSettings).registeredMcpServers[0];
      expect(saved).toMatchObject({
        id: "notes-a1b2c3",
        enabled: true,
        config: {},
        name: "Acme Notes",
        metadata: { listing, artifact: AT_1_2, version: "1.2.0", key: "package npm @acme/notes" },
        source: { kind: "server.json", document: notes, variant: { kind: "package", index: 1 } },
      });

      // A retry after a lost answer is the same install, answered again.
      const retried = yield* catalog.install({
        id: "notes-a1b2c3",
        toolName: "notes",
        source: { kind: "listing", listing, artifact: AT_1_2, variant: NPM },
        config: {},
      });
      expect(retried).toEqual(result);
      const other = yield* Effect.flip(
        catalog.install({
          id: "notes-a1b2c3",
          toolName: "notes",
          source: { kind: "listing", listing, artifact: AT_2_0 },
          config: {},
        }),
      );
      expect(other.reason).toBe("conflict");
    }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect("updates a server to another version, keeping what the new version still takes", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const saved = (id: string) =>
        settings.getSettings.pipe(
          Effect.map((current) => current.registeredMcpServers.find((entry) => entry.id === id)),
        );
      yield* catalog.install({
        id: "notes-a1b2c3",
        toolName: "team_notes",
        source: { kind: "listing", listing, artifact: AT_1_2, variant: NPM },
        config: { NOTES_TOKEN: "mine", NOTES_REGION: "eu", NOTES_LIMIT: 5 },
      });
      // The environment finds the later version itself, and the npm package it runs, which 2.0.0
      // lists first where the pypi package now sits at 1.
      const [found] = yield* catalog.updates;
      expect(found).toMatchObject({
        id: "notes-a1b2c3",
        version: "2.0.0",
        continues: { artifact: AT_2_0, variant: { kind: "package", index: 0 } },
      });
      const next = { id: "notes-a1b2c3", artifact: AT_2_0, variant: found!.continues!.variant! };
      const result = yield* catalog.update(next);
      expect(result).toEqual({ id: "notes-a1b2c3", enabled: true, missing: ["NOTES_SPACE"] });
      const updated = yield* saved("notes-a1b2c3");
      expect(updated).toMatchObject({
        toolName: "team_notes",
        metadata: { listing, artifact: AT_2_0, version: "2.0.0" },
        source: { document: notesNext, variant: { kind: "package", index: 0 } },
      });
      expect(updated?.config).toEqual({ NOTES_TOKEN: "mine", NOTES_REGION: "eu" });
      expect(yield* catalog.update(next)).toEqual(result);
      // A registry that withdrew 2.0.0 and lists 1.2.0 again does not move the server back.
      const older = yield* Effect.flip(
        catalog.update({ id: "notes-a1b2c3", artifact: AT_1_2, variant: NPM }),
      );
      expect(older.message).toContain("not newer");

      // 2.0.0 moved the endpoint, so nothing continues the remote: the later version is reported,
      // and moving to it is removing the server and installing it again, never an update that
      // would send the old address's key and sign-in to the new one.
      yield* catalog.install({
        id: "notes-remote",
        toolName: "notes_remote",
        source: { kind: "listing", listing, artifact: AT_1_2, variant: REMOTE },
        config: { "X-Api-Key": "key" },
      });
      const remoteUpdate = (yield* catalog.updates).find((entry) => entry.id === "notes-remote");
      expect(remoteUpdate).toEqual({ id: "notes-remote", version: "2.0.0" });
      const moved = yield* Effect.flip(
        catalog.update({ id: "notes-remote", artifact: AT_2_0, variant: REMOTE }),
      );
      expect(moved.reason).toBe("unsupported");
      expect((yield* saved("notes-remote"))?.config).toEqual({ "X-Api-Key": "key" });

      // The same template with a new default is another address: Update is not offered, and the
      // key given for team-a does not move to team-b.
      const tenantListing = {
        kind: "registry",
        registry: "official",
        name: "io.acme/tenant",
      } as const;
      yield* catalog.install({
        id: "tenant-a",
        toolName: "tenant",
        source: {
          kind: "listing",
          listing: tenantListing,
          artifact: { kind: "registry", version: "1.0.0" },
          variant: REMOTE,
        },
        config: { "X-Api-Key": "key-a" },
      });
      const tenantUpdate = (yield* catalog.updates).find((entry) => entry.id === "tenant-a");
      expect(tenantUpdate).toEqual({ id: "tenant-a", version: "1.1.0" });
      const tenantMoved = yield* Effect.flip(
        catalog.update({
          id: "tenant-a",
          artifact: { kind: "registry", version: "1.1.0" },
          variant: REMOTE,
        }),
      );
      expect(tenantMoved.reason).toBe("unsupported");

      // An install that recorded no key, as earlier builds saved, is not followed.
      yield* settings.updateRegisteredMcpServers((current) =>
        Effect.succeed([
          ...current,
          {
            ...current[0]!,
            id: "notes-unkeyed",
            toolName: "notes_unkeyed",
            metadata: { listing, artifact: AT_1_2, version: "1.2.0" },
          },
        ]),
      );
      expect((yield* catalog.updates).map((entry) => entry.id)).not.toContain("notes-unkeyed");
    }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect(
    "installs a pasted server.json at the variant T3 runs, with no listing to update from",
    () =>
      Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const result = yield* catalog.install({
          id: "pasted-x1y2z3",
          toolName: "pasted",
          source: { kind: "document", document: notes },
          config: { NOTES_REGION: "eu" },
        });
        expect(result).toEqual({ id: "pasted-x1y2z3", enabled: true, missing: [] });
        // A retry after a lost answer is the same install, answered again.
        expect(
          yield* catalog.install({
            id: "pasted-x1y2z3",
            toolName: "pasted",
            source: { kind: "document", document: notes },
            config: { NOTES_REGION: "eu" },
          }),
        ).toEqual(result);
        const saved = (yield* settings.getSettings).registeredMcpServers[0];
        expect(saved?.source).toEqual({
          kind: "server.json",
          document: notes,
          variant: { kind: "package", index: 1 },
        });
        expect(saved?.metadata).toBeUndefined();
        // A pasted manifest names where its files are, which only the destination knows.
        const manifest = {
          manifest_version: "0.3",
          name: "x",
          server: { mcp_config: { command: "x" } },
        };
        const unplaced = yield* Effect.flip(
          catalog.install({
            id: "manifest-a",
            toolName: "manifest",
            source: { kind: "document", document: manifest },
            config: {},
          }),
        );
        expect(unplaced.reason).toBe("invalid-input");
      }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect("answers a repeated bundle update from what is installed, downloading nothing", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const installed = yield* catalog.install({
        id: "native-a",
        toolName: "native_a",
        source: native,
        config: {},
      });
      const downloads = requested.length;
      expect(
        yield* catalog.update({
          id: "native-a",
          artifact: native.artifact,
          variant: native.variant,
        }),
      ).toEqual(installed);
      expect(requested.length).toBe(downloads);
    }).pipe(
      Effect.provide(layerCatalog()),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
    ),
  );

  it.effect(
    "follows a repository's source to new commits, offering a release only where it runs",
    () => {
      const manifest = {
        manifest_version: "0.3",
        name: "tool",
        version: "1.0.0",
        server: { mcp_config: { command: "node" } },
      };
      let head = "aaaa";
      let assetNames: Array<string> = [];
      const repo = () => ({
        host: "github.com",
        repository: "me/tool",
        url: "https://github.com/me/tool",
        isPrivate: true,
        commit: head,
        manifest,
        ...(assetNames.length === 0 ? {} : { release: { tag: "v1.1.0", assetNames } }),
      });
      return Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const listing = {
          kind: "repository",
          provider: SourceControlProviderKind.make("github"),
          host: "github.com",
          repository: "me/tool",
        } as const;
        yield* catalog.install({
          id: "tool-a",
          toolName: "tool",
          source: { kind: "listing", listing, artifact: { kind: "archive", commit: "aaaa" } },
          config: {},
        });
        expect(yield* catalog.updates).toEqual([]);
        head = "bbbb";
        // Each listing is read again once its last reading is five minutes old.
        yield* TestClock.adjust("6 minutes");
        const [found] = yield* catalog.updates;
        expect(found).toMatchObject({
          id: "tool-a",
          version: "1.0.0 (bbbb)",
          continues: { artifact: { kind: "archive", commit: "bbbb" } },
        });

        // A release shows the same to every environment that searches, with its files for each to
        // judge, and the server installed from the files keeps following them.
        assetNames = ["tool-darwin-arm64.mcpb"];
        yield* TestClock.adjust("6 minutes");
        const [searched] = (yield* catalog.search({ source: "linked", query: "" })).items;
        expect(searched?.options.find((option) => option.label === "v1.1.0")).toMatchObject({
          files: ["tool-darwin-arm64.mcpb"],
        });
        expect(searched?.options.find((option) => option.label === "v1.1.0")?.unsupported).toBe(
          undefined,
        );
        expect((yield* catalog.updates)[0]?.continues?.artifact).toEqual({
          kind: "archive",
          commit: "bbbb",
        });
      }).pipe(
        Effect.provide(
          layerCatalog([], {
            ...failingDiscovery,
            readRepository: () => Effect.sync(repo),
            listRepositories: () =>
              Effect.sync(() => ({ repositories: [repo()], unavailable: [], nextCursor: null })),
            download: () => Effect.succeed(new Uint8Array()),
          }),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
      );
    },
  );

  it.effect("removes a server, stopping it before deleting the bundle it installed", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const settings = yield* ServerSettings.ServerSettingsService;
      released.servers.length = 0;
      released.bundles.length = 0;
      yield* catalog.install({ id: "native-a", toolName: "native_a", source: native, config: {} });
      yield* catalog.install({ id: "native-b", toolName: "native_b", source: native, config: {} });

      // Another install still runs from the same bundle, so it stays.
      yield* catalog.remove("native-a");
      expect(released.servers).toEqual(["native-a"]);
      expect(released.bundles).toEqual([]);
      yield* catalog.remove("native-b");
      expect(released.bundles).toEqual(["/bundles/digest"]);
      expect((yield* settings.getSettings).registeredMcpServers).toEqual([]);
      // Removing it again, as a retry after a lost answer would, is fine.
      yield* catalog.remove("native-b");
    }).pipe(
      Effect.provide(layerCatalog()),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
    ),
  );

  it.effect.each([
    { platform: "linux", arch: "x64", downloads: "native-linux-x64.mcpb" },
    { platform: "darwin", arch: "arm64", downloads: "native-darwin-arm64.mcpb" },
    { platform: "win32", arch: "x64", downloads: "native-win-x64.mcpb" },
    { platform: "darwin", arch: "x64", downloads: "native-mac-x64.mcpb" },
    { platform: "linux", arch: "arm", downloads: "native-linux-armv7.mcpb" },
    { platform: "linux", arch: "ia32", downloads: "native-linux-x86.mcpb" },
    // Every linux bundle names another architecture, so an arm64 machine gets none.
    { platform: "linux", arch: "arm64", downloads: undefined },
  ] as const)(
    "installs the $platform $arch bundle of a per-platform listing",
    ({ platform, arch, downloads }) =>
      Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const install = catalog.install({
          id: `native-${platform}`,
          toolName: `native_${platform}`,
          source: native,
          config: {},
        });
        if (downloads === undefined) {
          expect((yield* Effect.flip(install)).message).toContain(
            `no bundle for ${platform} ${arch}`,
          );
          return;
        }
        yield* install;
        expect(requested.at(-1)).toBe(`https://downloads.acme.dev/${downloads}`);
        if (platform !== "darwin") return;
        // A bundle that declares other platforms is refused, whatever its file is named.
        linuxOnlyBundle = true;
        const declared = yield* Effect.flip(
          catalog.install({
            id: "linux-only-native",
            toolName: "linux_only",
            source: native,
            config: {},
          }),
        );
        linuxOnlyBundle = false;
        expect(declared.message).toContain("does not run on darwin");
      }).pipe(
        // The service reads the machine when it is built, so these wrap the layer too.
        Effect.provide(layerCatalog()),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
      ),
  );

  it.effect.each([
    { label: "an id that is already installed", id: "taken", toolName: "fresh" },
    { label: "a tool prefix that is already used", id: "fresh", toolName: "taken" },
  ])("refuses $label", ({ id, toolName }) =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const error = yield* Effect.flip(
        catalog.install({
          id,
          toolName,
          source: { kind: "listing", listing, artifact: AT_1_2 },
          config: {},
        }),
      );
      expect(error.reason).toBe("conflict");
    }).pipe(
      Effect.provide(
        layerCatalog([
          {
            id: "taken",
            name: "Taken",
            toolName: "taken",
            enabled: true,
            source: { kind: "server.json", document: notes },
            config: {},
          },
        ]),
      ),
    ),
  );

  it.effect("reports a forge that cannot be read and still answers", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const result = yield* catalog.search({ source: "linked", query: "" });
      expect(result).toEqual({
        items: [],
        nextCursor: null,
        unavailable: [{ provider: "github", host: "github", message: "gh is signed out." }],
      });
    }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect(
    "offers a repository's server.json entries, its release bundles and its source side by side",
    () =>
      Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const result = yield* catalog.search({ source: "linked", query: "" });
        expect(result.items.map((item) => item.listing)).toEqual([
          { kind: "repository", provider: "github", host: "github.com", repository: "me/tool" },
        ]);
        // Nothing hides anything: the remote T3 cannot run shows why, the release still installs,
        // and the source comes last, for a machine the release has no bundle for.
        expect(
          result.items[0]?.options.map((option) => [option.kind, option.artifact, option.version]),
        ).toEqual([
          ["remote", { kind: "file", commit: "c0ffee" }, undefined],
          ["bundle", { kind: "release", tag: "v1", assetNames: ["tool.mcpb"] }, "v1"],
          ["bundle", { kind: "archive", commit: "c0ffee" }, "c0ffee"],
        ]);
        expect(result.items[0]?.options[1]?.fields).toBeUndefined();
      }).pipe(
        Effect.provide(
          layerCatalog([], {
            ...failingDiscovery,
            listRepositories: () =>
              Effect.succeed({
                repositories: [
                  {
                    host: "github.com",
                    repository: "me/tool",
                    url: "https://github.com/me/tool",
                    isPrivate: true,
                    commit: "c0ffee",
                    serverJson: {
                      name: "me/tool",
                      remotes: [{ type: "sse", url: "https://x.dev" }],
                    },
                    release: { tag: "v1", assetNames: ["tool.mcpb"] },
                    // The branch manifest, mid-edit, is not what the release installs.
                    manifest: { manifest_version: "0.3", name: "tool", server: { mcp_config: {} } },
                  },
                ],
                nextCursor: null,
                unavailable: [],
              }),
          }),
        ),
      ),
  );
});
