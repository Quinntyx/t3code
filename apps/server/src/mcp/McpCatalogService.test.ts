import { describe, expect, it } from "@effect/vitest";
import {
  McpCatalogError,
  SourceControlProviderKind,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import type { SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { listMcpVariants } from "@t3tools/shared/mcpRegistration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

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
  packages: ["linux-x64", "darwin-arm64", "win-x64", "mac-x64"].map((platform) => ({
    registryType: "mcpb",
    identifier: `https://downloads.acme.dev/native-${platform}.mcpb`,
    transport: { type: "stdio" },
  })),
};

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
              : request.url.endsWith("/2.0.0")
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
  readRootFile: () => Effect.die("unused"),
  download: () => Effect.die("unused"),
};

/** What removal asked the runtime and the installer to let go of. */
const released = { servers: [] as Array<string>, bundles: [] as Array<string> };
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
        }),
      ),
    ),
  );

const ref = { kind: "registry", registry: "official", name: notes.name, version: "1.2.0" } as const;
/** The variants of `notes` the dialog would send, by their keys. */
const NPM = "package npm @acme/notes";
const REMOTE = listMcpVariants(notes).find((variant) => variant.kind === "remote")!.key;

describe("McpCatalogService", () => {
  it.effect("lists registry servers as views and the registry's next page", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const result = yield* catalog.search({ source: "official", query: "notes" });
      expect(result.nextCursor).toBe("page-2");
      expect(result.items).toEqual([
        expect.objectContaining({ ref, name: notes.name, displayName: "Acme Notes" }),
      ]);
      // Every variant is listed, so the index the dialog sends means the same here; no value is.
      const variants = result.items[0]?.variants ?? [];
      expect(variants.map((variant) => [variant.kind, variant.index, variant.unsupported])).toEqual(
        [
          ["package", 0, "Packages from nuget are not supported. Supported: npm, pypi, oci."],
          ["package", 1, undefined],
          ["remote", 0, undefined],
        ],
      );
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
        source: { kind: "listing", ref, variant: NPM },
        // A number field given text, and a key the server never declared, are both dropped.
        config: { NOTES_LIMIT: "ten", UNDECLARED: "x" },
      });
      // The token has a published default; the region has none, so the server stays off.
      expect(result).toEqual({ id: "notes-a1b2c3", enabled: false, missing: ["NOTES_REGION"] });
      expect(requested.at(-1)).toContain("/io.acme%2Fnotes/versions/1.2.0");
      const saved = (yield* settings.getSettings).registeredMcpServers[0];
      expect(saved).toMatchObject({
        id: "notes-a1b2c3",
        enabled: false,
        config: {},
        name: "Acme Notes",
        metadata: { origin: ref, version: "1.2.0" },
        source: { kind: "server.json", document: notes, variant: { kind: "package", index: 1 } },
      });

      // A retry after a lost answer is the same install, answered again.
      const retried = yield* catalog.install({
        id: "notes-a1b2c3",
        toolName: "notes",
        source: { kind: "listing", ref, variant: NPM },
        config: {},
      });
      expect(retried).toEqual(result);
      const other = yield* Effect.flip(
        catalog.install({
          id: "notes-a1b2c3",
          toolName: "notes",
          source: { kind: "listing", ref: { ...ref, version: "2.0.0" } },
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
        source: { kind: "listing", ref, variant: NPM },
        config: { NOTES_TOKEN: "mine", NOTES_REGION: "eu", NOTES_LIMIT: 5 },
      });
      const installed = yield* saved("notes-a1b2c3");
      const next = { ...ref, version: "2.0.0" };
      const result = yield* catalog.update({ id: "notes-a1b2c3", ref: next });
      // The new required setting keeps it off until it is set, as an install would.
      expect(result).toEqual({ id: "notes-a1b2c3", enabled: false, missing: ["NOTES_SPACE"] });
      const updated = yield* saved("notes-a1b2c3");
      expect(updated).toMatchObject({
        toolName: "team_notes",
        metadata: { origin: next, version: "2.0.0", variant: installed?.metadata?.variant },
        // The npm package it ran, not the pypi package now listed where npm was.
        source: { document: notesNext, variant: { kind: "package", index: 0 } },
      });
      expect(updated?.config).toEqual({ NOTES_TOKEN: "mine", NOTES_REGION: "eu" });
      expect(yield* catalog.update({ id: "notes-a1b2c3", ref: next })).toEqual(result);

      // The new version moved its endpoint; an update never switches the address a key goes to.
      yield* catalog.install({
        id: "notes-remote",
        toolName: "notes_remote",
        source: { kind: "listing", ref, variant: REMOTE },
        config: { "X-Api-Key": "key" },
      });
      const moved = yield* Effect.flip(catalog.update({ id: "notes-remote", ref: next }));
      expect(moved.message).toContain("no longer offers");
      expect((yield* saved("notes-remote"))?.metadata?.version).toBe("1.2.0");

      const other = yield* Effect.flip(
        catalog.update({ id: "notes-a1b2c3", ref: { ...next, name: "io.acme/other" } }),
      );
      expect(other.reason).toBe("invalid-input");
      // A registry that withdrew 2.0.0 and lists 1.2.0 again does not move the server back.
      const older = yield* Effect.flip(catalog.update({ id: "notes-a1b2c3", ref }));
      expect(older.message).toContain("not newer");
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

  it.effect("removes a server, stopping it before deleting the bundle it installed", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const settings = yield* ServerSettings.ServerSettingsService;
      released.servers.length = 0;
      released.bundles.length = 0;
      const listing = {
        kind: "listing",
        ref: { kind: "registry", registry: "official", name: bundled.name, version: "1.0.0" },
        variant: "bundle",
      } as const;
      yield* catalog.install({ id: "native-a", toolName: "native_a", source: listing, config: {} });
      yield* catalog.install({ id: "native-b", toolName: "native_b", source: listing, config: {} });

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
    // The linux bundle is for x64, so an arm64 machine gets none rather than the wrong binary.
    { platform: "linux", arch: "arm64", downloads: undefined },
  ] as const)(
    "installs the $platform $arch bundle of a per-platform listing",
    ({ platform, arch, downloads }) =>
      Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const install = catalog.install({
          id: `native-${platform}`,
          toolName: `native_${platform}`,
          source: {
            kind: "listing",
            ref: { kind: "registry", registry: "official", name: bundled.name, version: "1.0.0" },
            variant: "bundle",
          },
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
            source: {
              kind: "listing",
              ref: { kind: "registry", registry: "official", name: bundled.name, version: "1.0.0" },
              variant: "bundle",
            },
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
        catalog.install({ id, toolName, source: { kind: "listing", ref }, config: {} }),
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
    "offers a repository's bundle when its server.json has nothing T3 can run, described by the bundle alone",
    () =>
      Effect.gen(function* () {
        const catalog = yield* McpCatalogService.McpCatalogService;
        const result = yield* catalog.search({ source: "linked", query: "" });
        expect(result.items.map((item) => item.ref)).toEqual([
          expect.objectContaining({
            artifact: { kind: "release-asset", tag: "v1", assetNames: ["tool.mcpb"] },
          }),
        ]);
        expect(result.items[0]?.variants).toBeUndefined();
        expect(result.items[0]?.version).toBe("v1");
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
