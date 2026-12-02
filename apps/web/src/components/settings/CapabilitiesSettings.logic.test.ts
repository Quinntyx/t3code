import {
  EnvironmentId,
  SourceControlProviderKind,
  type McpCatalogItem,
  type McpCatalogRef,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultToolName,
  groupInstalledServers,
  mergeCatalogItems,
  newServerId,
  readCustomServer,
  sameListing,
  validateEntry,
} from "./CapabilitiesSettings.logic";

const entry = (
  id: string,
  overrides: Partial<RegisteredMcpServerEntry> = {},
): RegisteredMcpServerEntry => ({
  id,
  name: id,
  toolName: id.replaceAll("-", "_"),
  enabled: true,
  source: { kind: "server.json", document: { name: `io.acme/${id}` } },
  config: {},
  ...overrides,
});

const catalogItem = (name: string, registry: "official" | "github"): McpCatalogItem => ({
  ref: { kind: "registry", registry, name, version: "1.0.0" },
  name,
  displayName: name,
});

describe("newServerId", () => {
  it.each([
    { name: "io.github.acme/team-notes", expected: "team-notes-x1y2z3" },
    { name: "io.acme/Notes Server", expected: "notes-server-x1y2z3" },
    { name: "a".repeat(60), expected: `${"a".repeat(40)}-x1y2z3` },
    // Cut where a separator falls at the limit, the suffix still joins with one dash.
    {
      name: "acme/kubernetes-cluster-management-assistant-for-teams",
      expected: "kubernetes-cluster-management-assistant-x1y2z3",
    },
  ])("makes $name into $expected", ({ name, expected }) => {
    expect(newServerId(name, () => "x1y2z3")).toBe(expected);
  });

  it("generates a different id for the same server", () => {
    expect(newServerId("io.acme/notes")).not.toBe(newServerId("io.acme/notes"));
  });
});

describe("readCustomServer", () => {
  it.each([
    {
      text: JSON.stringify({
        name: "io.acme/notes",
        remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp" }],
      }),
      kind: "document",
    },
    {
      text: JSON.stringify({
        manifest_version: "0.3",
        name: "notes",
        server: { mcp_config: { command: "node" } },
      }),
      kind: "document",
    },
    { text: "https://mcp.acme.dev/sse", kind: "url" },
    { text: "http://localhost:8080/mcp", kind: "url" },
    { text: "", kind: "error" },
    { text: "not json", kind: "error" },
    { text: "https://", kind: "error" },
    { text: JSON.stringify({ packages: "nope" }), kind: "error" },
    {
      // Only the directory can download and unpack a bundle.
      text: JSON.stringify({
        name: "io.acme/native",
        packages: [
          {
            registryType: "mcpb",
            identifier: "https://a.dev/n.mcpb",
            transport: { type: "stdio" },
          },
        ],
      }),
      kind: "error",
    },
  ])("reads $text as $kind", ({ text, kind }) => {
    const read = readCustomServer(text);
    expect(read.kind).toBe(kind);
    if (read.kind === "error") expect(read.message.length).toBeGreaterThan(0);
  });

  it("names a URL server after its host and offers it an optional key", () => {
    const read = readCustomServer("https://mcp.acme.dev/sse");
    expect(read.kind).toBe("url");
    if (read.kind !== "url") return;
    expect(read.document).toEqual({
      name: "mcp.acme.dev",
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/sse",
          headers: [{ name: "Authorization", isSecret: true }],
        },
      ],
    });
  });
});

describe("mergeCatalogItems", () => {
  it.each([
    { lists: [[], []], expected: [] },
    { lists: [[catalogItem("a", "github")], [catalogItem("b", "official")]], expected: ["a", "b"] },
    {
      lists: [
        [catalogItem("a", "github"), catalogItem("b", "github")],
        [catalogItem("b", "official"), catalogItem("c", "official")],
      ],
      expected: ["a", "b", "c"],
    },
  ])("keeps the first listing of each name", ({ lists, expected }) => {
    const merged = mergeCatalogItems(lists);
    expect(merged.map((item) => item.name)).toEqual(expected);
    if (merged.length === 3) expect(merged[1]?.ref).toMatchObject({ registry: "github" });
  });

  it("keeps a listing T3 can install over an earlier one it cannot", () => {
    const remote = (unsupported?: string) => ({
      kind: "remote" as const,
      index: 0,
      label: "https://mcp.acme.dev",
      fields: [],
      ...(unsupported === undefined ? {} : { unsupported }),
    });
    const merged = mergeCatalogItems([
      [{ ...catalogItem("a", "github"), variants: [remote("This remote uses sse.")] }],
      [{ ...catalogItem("a", "official"), variants: [remote()] }],
    ]);
    expect(merged.map((item) => item.ref)).toEqual([
      expect.objectContaining({ registry: "official" }),
    ]);
  });
});

describe("groupInstalledServers", () => {
  it.each([
    { perEnvironment: [], expected: [] },
    {
      perEnvironment: [
        { environmentId: EnvironmentId.make("one"), entries: [entry("notes"), entry("docs")] },
        { environmentId: EnvironmentId.make("two"), entries: [entry("notes")] },
      ],
      expected: [
        { id: "notes", environments: ["one", "two"] },
        { id: "docs", environments: ["one"] },
      ],
    },
    {
      perEnvironment: [
        { environmentId: EnvironmentId.make("one"), entries: [entry("notes", { name: "Notes" })] },
        { environmentId: EnvironmentId.make("two"), entries: [entry("notes")] },
      ],
      expected: [{ id: "notes", environments: ["one", "two"] }],
    },
  ])("groups $expected across environments", ({ perEnvironment, expected }) => {
    const rows = groupInstalledServers(perEnvironment);
    expect(
      rows.map((row) => ({
        id: row.id,
        environments: row.environments.map((member) => member.environmentId),
      })),
    ).toEqual(expected);
  });
});

describe("sameListing", () => {
  const registry = (registry: "official" | "github", version: string): McpCatalogRef => ({
    kind: "registry",
    registry,
    name: "io.acme/notes",
    version,
  });
  const repository = (host: string, commit: string, assetName = "notes.mcpb"): McpCatalogRef => ({
    kind: "repository",
    provider: SourceControlProviderKind.make("github"),
    host,
    repository: "acme/notes",
    commit,
    artifact: { kind: "release-asset", tag: "v1", assetNames: [assetName] },
  });

  it.each([
    { origin: registry("github", "1.0.0"), ref: registry("github", "2.0.0"), same: true },
    { origin: registry("github", "1.0.0"), ref: registry("official", "1.0.0"), same: false },
    {
      origin: repository("github.com", "abc123", "notes.mcpb"),
      ref: repository("github.com", "def456", "notes-linux-x64.mcpb"),
      same: true,
    },
    {
      origin: repository("github.com", "abc123"),
      ref: repository("gitlab.com", "abc123"),
      same: false,
    },
    { origin: undefined, ref: registry("github", "1.0.0"), same: false },
    { origin: registry("github", "1.0.0"), ref: repository("github.com", "abc123"), same: false },
    { origin: repository("github.com", "abc123"), ref: registry("github", "1.0.0"), same: false },
  ])("compares an origin with another listing", ({ origin, ref, same }) => {
    expect(sameListing(origin, ref)).toBe(same);
  });
});

describe("defaultToolName", () => {
  it.each([
    { name: "io.github.acme/team-notes", expected: "team_notes" },
    { name: "io.acme/Notes", expected: "notes" },
    { name: "io.acme/1notes", expected: "mcp" },
  ])("slugs $name to $expected", ({ name, expected }) => {
    expect(defaultToolName(name)).toBe(expected);
  });
});

describe("validateEntry", () => {
  it.each([
    { toolName: "Notes", others: [], invalid: true },
    { toolName: "notes", others: [entry("other", { toolName: "notes" })], invalid: true },
    { toolName: "notes", others: [entry("other")], invalid: false },
  ])("checks {toolName}", ({ toolName, others, invalid }) => {
    expect(validateEntry(entry("notes", { toolName }), others) === null).toBe(!invalid);
  });
});
