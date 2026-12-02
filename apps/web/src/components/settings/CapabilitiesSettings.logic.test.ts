import {
  EnvironmentId,
  type McpCatalogItem,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultToolName,
  groupInstalledServers,
  mergeCatalogItems,
  newServerId,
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
  ])("reads $text as $kind", ({ text, kind }) => {
    const read = readCustomServer(text);
    expect(read.kind).toBe(kind);
    if (read.kind === "error") expect(read.message.length).toBeGreaterThan(0);
  });

  it("names a URL server after its host", () => {
    const read = readCustomServer("https://mcp.acme.dev/sse");
    expect(read.kind).toBe("url");
    if (read.kind !== "url") return;
    expect(read.document).toEqual({
      name: "mcp.acme.dev",
      remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/sse" }],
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
