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

const catalogItem = (
  name: string,
  registry: "official" | "github",
  unsupported?: string,
): McpCatalogItem => ({
  listing: { kind: "registry", registry, name },
  name,
  displayName: name,
  options: [
    {
      artifact: { kind: "registry", version: "1.0.0" },
      key: "remote acme",
      variant: { kind: "remote", index: 0 },
      kind: "remote",
      label: "https://mcp.acme.dev",
      fields: [],
      ...(unsupported === undefined ? {} : { unsupported }),
    },
  ],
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
  const github = catalogItem("b", "github");
  const official = catalogItem("b", "official");
  const listings = [github.listing, official.listing];

  it.each([
    { lists: [[], []], expected: [] },
    { lists: [[catalogItem("a", "github")], [official]], expected: ["a", "b"] },
    {
      lists: [
        [catalogItem("a", "github"), github],
        [official, catalogItem("c", "official")],
      ],
      expected: ["a", "b", "c"],
    },
  ])("shows a server both registries list alike once", ({ lists, expected }) => {
    const merged = mergeCatalogItems(lists);
    expect(merged.map(({ item }) => item.name)).toEqual(expected);
    if (expected.length === 3) expect(merged[1]?.listings).toEqual(listings);
  });

  it("shows both listings of a name when they offer different things", () => {
    const alternate = catalogItem("b", "github", "This remote uses sse.");
    const merged = mergeCatalogItems([[alternate], [official]]);
    expect(merged.map(({ item }) => item.listing)).toEqual(listings);
  });
});

describe("groupInstalledServers", () => {
  const installed = (id: string, ...entries: RegisteredMcpServerEntry[]) => ({
    environmentId: EnvironmentId.make(id),
    entries,
  });
  const notes = entry("notes");
  const both = { id: notes.id, environments: ["one", "two"] };
  it.each([
    { perEnvironment: [], expected: [] },
    {
      perEnvironment: [installed("one", notes, entry("docs")), installed("two", notes)],
      expected: [both, { id: "docs", environments: ["one"] }],
    },
    {
      perEnvironment: [installed("one", { ...notes, name: "Notes" }), installed("two", notes)],
      expected: [both],
    },
  ])("groups $expected across environments", ({ perEnvironment, expected }) => {
    const rows = groupInstalledServers(perEnvironment);
    expect(
      rows.map(({ id, environments }) => ({
        id,
        environments: environments.map((member) => member.environmentId),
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
