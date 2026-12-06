import {
  EnvironmentId,
  type McpCatalogItem,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultToolName,
  groupInstalledServers,
  machineOf,
  mergeCatalogItems,
  newServerId,
  optionProblemOn,
  readCustomServer,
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

const remote = (unsupported?: string) => ({
  artifact: { kind: "registry" as const, version: "1.0.0" },
  key: "remote acme",
  variant: { kind: "remote" as const, index: 0 },
  kind: "remote" as const,
  label: "https://mcp.acme.dev",
  fields: [],
  ...(unsupported === undefined ? {} : { unsupported }),
});

const catalogItem = (name: string, registry: "official" | "github"): McpCatalogItem => ({
  listing: { kind: "registry", registry, name },
  name,
  displayName: name,
  options: [remote()],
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
  ])("shows a server both registries list alike once", ({ lists, expected }) => {
    const merged = mergeCatalogItems(lists);
    expect(merged.map(({ item }) => item.name)).toEqual(expected);
    if (merged.length === 3) {
      // The row stands for both registries' listings, so an install from either counts.
      expect(merged[1]?.listings).toEqual([
        expect.objectContaining({ registry: "github" }),
        expect.objectContaining({ registry: "official" }),
      ]);
    }
  });

  it("shows both listings of a name when they offer different things", () => {
    const merged = mergeCatalogItems([
      [{ ...catalogItem("a", "github"), options: [remote("This remote uses sse.")] }],
      [catalogItem("a", "official")],
    ]);
    expect(merged.map(({ item }) => item.listing)).toEqual([
      expect.objectContaining({ registry: "github" }),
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

describe("optionProblemOn", () => {
  const bundle = {
    artifact: { kind: "release" as const, tag: "v1", assetNames: ["tool-win32-x64.mcpb"] as const },
    key: "bundle release",
    kind: "bundle" as const,
    label: "v1",
    files: ["tool-win32-x64.mcpb"],
  };

  it.each([
    { os: "windows" as const, arch: "x64" as const, runs: true },
    { os: "linux" as const, arch: "x64" as const, runs: false },
    // An environment that does not report its platform is judged when it installs.
    { os: "unknown" as const, arch: "other" as const, runs: true },
  ])("judges a Windows bundle on $os $arch", ({ os, arch, runs }) => {
    const problem = optionProblemOn(bundle, machineOf({ os, arch, machine: undefined }));
    expect(problem === undefined).toBe(runs);
  });
});
