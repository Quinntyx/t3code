import { describe, expect, it } from "@effect/vitest";
import { McpCatalogError, SourceControlProviderKind, type McpVariantRef } from "@t3tools/contracts";
import type {
  SourceControlMcpDiscovery,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlDrivers from "../sourceControl/builtInDrivers.ts";
import * as ExternalMcpServers from "./ExternalMcpServers.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";
import * as McpCatalogService from "./McpCatalogService.ts";

const listing = { kind: "registry", registry: "official", name: "io.acme/notes" } as const;
const artifact = (version: string) => ({ kind: "registry", version }) as const;
const NPM = { kind: "package", index: 1 } as const;
const REMOTE = { kind: "remote", index: 0 } as const;
const stdio = { type: "stdio" };
const token = { name: "NOTES_TOKEN", isSecret: true, isRequired: true };
const region = { name: "NOTES_REGION", isRequired: true };
const remote = {
  type: "streamable-http",
  url: "https://mcp.acme.dev/mcp",
  headers: [{ name: "X-Api-Key", isSecret: true, isRequired: true }],
};
const npm = { registryType: "npm", identifier: "@acme/notes", version: "1.2.0", transport: stdio };
const notes = {
  name: listing.name,
  title: "Acme Notes",
  version: npm.version,
  packages: [
    { registryType: "nuget", identifier: "Acme.Notes", transport: stdio },
    {
      ...npm,
      environmentVariables: [
        { ...token, default: "published-token" },
        region,
        { name: "NOTES_LIMIT", format: "number" },
      ],
    },
  ],
  remotes: [remote],
};
const notesNext = {
  ...notes,
  version: "2.0.0",
  packages: [
    {
      ...npm,
      version: "2.0.0",
      environmentVariables: [token, region, { name: "NOTES_SPACE", isRequired: true }],
    },
    { registryType: "pypi", identifier: "acme-notes", version: "2.0.0", transport: stdio },
  ],
  remotes: [{ ...remote, url: "https://mcp.acme.dev/v2/mcp" }],
};
const tenant = (version: string, team: string) => ({
  name: "io.acme/tenant",
  version,
  remotes: [
    {
      ...remote,
      url: "https://mcp.acme.dev/{tenant}/mcp",
      variables: { tenant: { default: team } },
    },
  ],
});
const cases = [
  ["linux", "x64", "linux-x64"],
  ["darwin", "arm64", "darwin-arm64"],
  ["win32", "x64", "win-x64"],
  ["darwin", "x64", "mac-x64"],
  ["linux", "arm", "linux-armv7"],
  ["linux", "ia32", "linux-x86"],
  ["linux", "arm64", undefined],
] as const;
const bundleUrl = (suffix: string) => `https://downloads.acme.dev/native-${suffix}.mcpb`;
const bundled = {
  name: "io.acme/native",
  version: "1.0.0",
  packages: cases.flatMap(([, , suffix]) =>
    suffix ? [{ registryType: "mcpb", identifier: bundleUrl(suffix), transport: stdio }] : [],
  ),
};
const registry = [notes, notesNext, tenant("1.0.0", "team-a"), tenant("1.1.0", "team-b"), bundled];
const github = SourceControlProviderKind.make("github");
const repoListing = {
  kind: "repository",
  provider: github,
  host: "github.com",
  repository: "me/tool",
} as const;
const manifest = {
  manifest_version: "0.3",
  name: "tool",
  version: "1.0.0",
  server: { mcp_config: { command: "node" } },
};
const repo = {
  ...repoListing,
  url: "https://github.com/me/tool",
  isPrivate: true,
  commit: "aaaa",
  manifest,
};

const setup = Effect.fn("test.catalog")(function* (
  platform: NodeJS.Platform = "linux",
  arch: NodeJS.Architecture = "x64",
) {
  const requested: string[] = [];
  const released: string[] = [];
  const fixture: { repo?: SourceControlMcpRepository; linuxOnly?: boolean } = {};
  const discovery: SourceControlMcpDiscovery = {
    listRepositories: () =>
      fixture.repo
        ? Effect.succeed({ repositories: [fixture.repo], unavailable: [], nextCursor: null })
        : Effect.fail(new McpCatalogError({ reason: "unavailable", message: "gh is signed out." })),
    readRepository: () => Effect.succeed(fixture.repo),
    readRootFile: () => Effect.die("unused"),
    download: () => Effect.succeed(new Uint8Array()),
  };
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url);
      const url = decodeURIComponent(request.url);
      const server = registry.findLast(
        (row) =>
          url.endsWith(`${row.name}/versions/${row.version}`) ||
          url.endsWith(`${row.name}/versions/latest`),
      );
      const body = server
        ? { server }
        : { servers: [{ server: notes }], metadata: { nextCursor: "page-2" } };
      return HttpClientResponse.fromWeb(
        request,
        url.endsWith(".mcpb") ? new Response("bundle bytes") : Response.json(body),
      );
    }),
  );
  const release = (id: string) =>
    Effect.sync(() => {
      released.push(id);
    });
  const layer = McpCatalogService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        ServerSettings.ServerSettingsService.layerTest(),
        Layer.succeed(SourceControlDrivers.SourceControlDrivers, [
          {
            driver: {
              kind: github,
              definition: undefined as never,
            },
            instance: { mcpDiscovery: discovery } as never,
          },
        ]),

        Layer.mock(McpBundleInstaller.McpBundleInstaller)({
          install: () =>
            Effect.succeed({
              bundleDir: "/bundles/digest",
              created: true,
              manifest: {
                ...manifest,
                ...(fixture.linuxOnly ? { compatibility: { platforms: ["linux"] } } : {}),
              },
            }),
          release,
        }),
        Layer.mock(ExternalMcpServers.ExternalMcpServers)({
          release,
          restart: () => Effect.void,
          signOut: () => Effect.void,
        }),
      ),
    ),
  );
  const ctx = yield* Layer.build(layer).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, arch),
  );
  const settings = Context.get(ctx, ServerSettings.ServerSettingsService);
  const servers = settings.getSettings.pipe(Effect.map((s) => s.registeredMcpServers));
  return {
    ...Context.get(ctx, McpCatalogService.McpCatalogService),
    settings,
    servers,
    requested,
    released,
    fixture,
  };
});
const registrySource = (
  { name, version }: { name: string; version: string },
  variant: McpVariantRef,
) =>
  ({
    kind: "listing",
    listing: { ...listing, name },
    artifact: artifact(version),
    variant,
  }) as const;
const packageInstall = {
  id: "notes-a1b2c3",
  toolName: "notes",
  source: registrySource(notes, NPM),
  config: {},
};
const nativeSource = registrySource(bundled, { kind: "bundle", index: 0 });
const nativeInstall = (id: string) => ({ id, toolName: id, source: nativeSource, config: {} });
const pasted = (id: string, document: unknown) =>
  ({ id, toolName: id, source: { kind: "document", document }, config: {} }) as const;
const linked = { source: "linked", query: "" } as const;

describe("McpCatalogService", () => {
  it.effect("lists redacted versions and installs the selected variant idempotently", () =>
    Effect.gen(function* () {
      const { search, install, requested, servers } = yield* setup();
      const page = yield* search({ source: "official", query: "notes" });
      expect(page.nextCursor).toBe("page-2");
      expect(requested.at(-1)).toContain("search=notes");
      expect(page.items).toMatchObject([{ listing, name: notes.name, displayName: notes.title }]);
      const { id, source } = packageInstall;
      expect(page.items[0]?.options.map((o) => [o.variant, o.artifact, o.unsupported])).toEqual([
        [
          { kind: "package", index: 0 },
          source.artifact,
          "Packages from nuget are not supported. Supported: npm, pypi, oci.",
        ],
        [NPM, source.artifact, undefined],
        [REMOTE, source.artifact, undefined],
      ]);
      expect(JSON.stringify(page)).not.toContain("published-token");
      const result = yield* install({
        ...packageInstall,
        config: { NOTES_LIMIT: "ten", UNDECLARED: "x" },
      });
      expect(result).toEqual({ id, enabled: true, missing: ["NOTES_REGION"] });
      expect(requested.at(-1)).toContain("/io.acme%2Fnotes/versions/1.2.0");
      const [stored] = yield* servers;
      expect(stored?.config).toEqual({});
      expect(stored).toMatchObject({
        id,
        enabled: true,
        name: notes.title,
        metadata: {
          listing,
          artifact: source.artifact,
          version: notes.version,
          key: "package npm @acme/notes",
        },
        source: { kind: "server.json", document: notes, variant: NPM },
      });
      expect(yield* install(packageInstall)).toEqual(result);
      for (const change of [
        { toolName: "fresh", source: { ...source, variant: REMOTE } },
        { id: "fresh" },
        { source: { ...source, artifact: artifact(notesNext.version) } },
      ]) {
        const error = yield* Effect.flip(install({ ...packageInstall, ...change }));
        expect(error.reason).toBe("conflict");
      }
    }),
  );
  it.effect(
    "tracks a package across reordering, not downgrades or legacy installs without a key",
    () =>
      Effect.gen(function* () {
        const { install, updates, update, servers, settings } = yield* setup();
        const { id, source } = packageInstall;
        const config = { NOTES_TOKEN: "mine", NOTES_REGION: "eu" };
        yield* install({
          ...packageInstall,
          toolName: "team_notes",
          config: { ...config, NOTES_LIMIT: 5 },
        });
        const version = notesNext.version;
        const next = {
          artifact: artifact(version),
          variant: { kind: "package", index: 0 },
        } as const;
        expect(yield* updates).toMatchObject([{ id, version, continues: next }]);
        const result = yield* update({ id, ...next });
        expect(result).toEqual({ id, enabled: true, missing: ["NOTES_SPACE"] });
        const [saved] = yield* servers;
        expect(saved).toMatchObject({
          toolName: "team_notes",
          metadata: { listing, artifact: next.artifact, version },
          source: { document: notesNext, variant: next.variant },
        });
        expect(saved?.config).toEqual(config);
        expect(yield* update({ id, ...next })).toEqual(result);
        const older = yield* Effect.flip(update({ id, artifact: source.artifact, variant: NPM }));
        expect(older.message).toContain("not newer");
        yield* settings.updateRegisteredMcpServers(() =>
          Effect.succeed([
            { ...saved!, metadata: { listing, artifact: source.artifact, version: notes.version } },
          ]),
        );
        expect(yield* updates).toEqual([]);
      }),
  );
  it.effect.each([
    { before: notes, after: notesNext },
    { before: tenant("1.0.0", "team-a"), after: tenant("1.1.0", "team-b") },
  ])("keeps keys at the original path and tenant of $before.name", ({ before, after }) =>
    Effect.gen(function* () {
      const { install, update, updates, servers } = yield* setup();
      const id = "remote",
        version = after.version;
      const config = { "X-Api-Key": "mine" };
      const source = registrySource(before, REMOTE);
      yield* install({ id, toolName: id, source, config });
      expect(yield* updates).toEqual([{ id, version }]);
      const moved = yield* Effect.flip(
        update({ id, artifact: artifact(version), variant: REMOTE }),
      );
      expect(moved.reason).toBe("unsupported");
      expect((yield* servers)[0]?.config).toEqual(config);
    }),
  );
  it.effect(
    "pins a pasted document without a listing and requires a directory for a manifest",
    () =>
      Effect.gen(function* () {
        const { install, servers } = yield* setup();
        const input = { ...pasted("pasted", notes), config: { NOTES_REGION: "eu" } };
        const result = yield* install(input);
        expect(result).toEqual({ id: input.id, enabled: true, missing: [] });
        expect(yield* install(input)).toEqual(result);
        const [saved] = yield* servers;
        expect(saved?.source).toEqual({ kind: "server.json", document: notes, variant: NPM });
        expect(saved?.metadata).toBeUndefined();
        const unplaced = yield* Effect.flip(install(pasted("local", manifest)));
        expect(unplaced.reason).toBe("invalid-input");
      }),
  );
  it.effect("reuses installed bundles and stops the last server before releasing its files", () =>
    Effect.gen(function* () {
      const { install, update, remove, requested, released, servers } = yield* setup();
      const first = yield* install(nativeInstall("first"));
      const downloads = requested.length;
      const { artifact: bundle, variant } = nativeSource;
      expect(yield* update({ id: first.id, artifact: bundle, variant })).toEqual(first);
      expect(requested).toHaveLength(downloads);
      yield* install(nativeInstall("second"));
      yield* remove(first.id);
      expect(released).toEqual([first.id]);
      yield* remove("second");
      expect(released).toEqual([first.id, "second", "/bundles/digest"]);
      expect(yield* servers).toEqual([]);
      yield* remove("second");
    }),
  );
  it.effect.each(cases.map(([platform, arch, suffix]) => ({ platform, arch, suffix })))(
    "selects the $platform $arch bundle and checks its manifest",
    ({ platform, arch, suffix }) =>
      Effect.gen(function* () {
        const { install, requested, fixture } = yield* setup(platform, arch);
        const attempt = install(nativeInstall("native"));
        if (!suffix) {
          expect((yield* Effect.flip(attempt)).message).toContain(
            `no bundle for ${platform} ${arch}`,
          );
          return;
        }
        yield* attempt;
        expect(requested.at(-1)).toBe(bundleUrl(suffix));
        if (platform === "darwin") {
          fixture.linuxOnly = true;
          const error = yield* Effect.flip(install(nativeInstall("restricted")));
          expect(error.message).toContain("does not run on darwin");
        }
      }),
  );
  it.effect("follows source commits even when a new release becomes available", () =>
    Effect.gen(function* () {
      const { install, updates, search, fixture } = yield* setup();
      fixture.repo = repo;
      const id = "tool";
      yield* install({
        id,
        toolName: id,
        config: {},
        source: {
          kind: "listing",
          listing: repoListing,
          artifact: { kind: "archive", commit: repo.commit },
        },
      });
      expect(yield* updates).toEqual([]);
      const commit = "bbbb";
      const next = { kind: "archive", commit };
      fixture.repo = { ...repo, commit };
      yield* TestClock.adjust("6 minutes");
      expect(yield* updates).toMatchObject([
        { id, version: "1.0.0 (bbbb)", continues: { artifact: next } },
      ]);
      const release = { tag: "v1.1.0", assetNames: ["tool-darwin-arm64.mcpb"] };
      fixture.repo = { ...repo, commit, release };
      yield* TestClock.adjust("6 minutes");
      const [item] = (yield* search(linked)).items;
      const option = item?.options.find((o) => o.label === release.tag);
      expect(option?.files).toEqual(release.assetNames);
      expect(option?.unsupported).toBeUndefined();
      expect((yield* updates)[0]?.continues?.artifact).toEqual(next);
    }),
  );
  it.effect("reports a failed forge", () =>
    Effect.gen(function* () {
      const { search } = yield* setup();
      expect(yield* search(linked)).toEqual({
        items: [],
        nextCursor: null,
        unavailable: [{ provider: github, host: "github", message: "gh is signed out." }],
      });
    }),
  );
  it.effect("offers a repository's server.json, release and source side by side", () =>
    Effect.gen(function* () {
      const { search, fixture } = yield* setup();
      const release = { tag: "v1", assetNames: ["tool.mcpb"] };
      const serverJson = {
        name: repo.repository,
        remotes: [{ type: "sse", url: "https://x.dev" }],
      };
      fixture.repo = {
        ...repo,
        manifest: { ...manifest, server: { mcp_config: {} }, version: undefined },
        serverJson,
        release,
      };
      const { items } = yield* search(linked);
      expect(items.map((item) => item.listing)).toEqual([repoListing]);
      const options = items[0]?.options ?? [];
      const { commit } = repo;
      expect(options.map((o) => [o.kind, o.artifact, o.version])).toEqual([
        ["remote", { kind: "file", commit }, undefined],
        ["bundle", { kind: "release", ...release }, release.tag],
        ["bundle", { kind: "archive", commit }, commit],
      ]);
      expect(options[1]?.fields).toBeUndefined();
    }),
  );
});
