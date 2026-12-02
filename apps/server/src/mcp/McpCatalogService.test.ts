import { describe, expect, it } from "@effect/vitest";
import {
  McpCatalogError,
  SourceControlProviderKind,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import type { SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";
import * as McpCatalogService from "./McpCatalogService.ts";

const notes = {
  name: "io.acme/notes",
  title: "Acme Notes",
  version: "1.2.0",
  packages: [
    {
      registryType: "npm",
      identifier: "@acme/notes",
      version: "1.2.0",
      transport: { type: "stdio" },
      environmentVariables: [
        { name: "NOTES_TOKEN", isSecret: true, isRequired: true },
        { name: "NOTES_LIMIT", format: "number" },
      ],
    },
  ],
  remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp" }],
};

const requested: Array<string> = [];

const layerHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url);
      const body = request.url.includes("/versions/")
        ? { server: notes }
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

const layerCatalog = (existing: ReadonlyArray<RegisteredMcpServerEntry> = []) =>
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
            instance: { mcpDiscovery: failingDiscovery } as never,
          },
        ]),
        Layer.succeed(
          McpBundleInstaller.McpBundleInstaller,
          McpBundleInstaller.McpBundleInstaller.of({
            root: "/bundles",
            install: () => Effect.die("unused"),
            discard: () => Effect.void,
          }),
        ),
      ),
    ),
  );

const ref = { kind: "registry", registry: "official", name: notes.name, version: "1.2.0" } as const;

describe("McpCatalogService", () => {
  it.effect("lists registry servers with their document and the registry's next page", () =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const result = yield* catalog.search({ source: "official", query: "notes" });
      expect(result.nextCursor).toBe("page-2");
      expect(result.items).toEqual([
        expect.objectContaining({ ref, name: notes.name, displayName: "Acme Notes" }),
      ]);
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
        ref,
        variant: { kind: "package", index: 0 },
        // A number field given text, and a key the server never declared, are both dropped.
        config: { NOTES_LIMIT: "ten", UNDECLARED: "x" },
      });
      // The required token is missing, so the server is saved switched off.
      expect(result).toEqual({ id: "notes-a1b2c3", enabled: false, missing: ["NOTES_TOKEN"] });
      expect(requested.at(-1)).toContain("/io.acme%2Fnotes/versions/1.2.0");
      const saved = (yield* settings.getSettings).registeredMcpServers[0];
      expect(saved).toMatchObject({
        id: "notes-a1b2c3",
        enabled: false,
        config: {},
        name: "Acme Notes",
        metadata: { origin: ref },
        source: { kind: "server.json", document: { remotes: [] } },
      });
    }).pipe(Effect.provide(layerCatalog())),
  );

  it.effect.each([
    { label: "an id that is already installed", id: "taken", toolName: "fresh" },
    { label: "a tool prefix that is already used", id: "fresh", toolName: "taken" },
  ])("refuses $label", ({ id, toolName }) =>
    Effect.gen(function* () {
      const catalog = yield* McpCatalogService.McpCatalogService;
      const error = yield* Effect.flip(catalog.install({ id, toolName, ref, config: {} }));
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
});
