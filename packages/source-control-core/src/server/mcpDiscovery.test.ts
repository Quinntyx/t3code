import { describe, expect, it } from "@effect/vitest";

import {
  isMcpbManifest,
  isRepositoryAddress,
  MAX_ROOT_FILE_BYTES,
  parseRootJson,
} from "./mcpDiscovery.ts";

describe("parseRootJson", () => {
  it.each([
    { label: "an absent file", text: undefined, parsed: undefined },
    {
      label: "a file over the cap",
      text: `"${"x".repeat(MAX_ROOT_FILE_BYTES)}"`,
      parsed: undefined,
    },
    { label: "text that is not JSON", text: "{ name: notes", parsed: undefined },
    { label: "a JSON array", text: '[{"name":"notes"}]', parsed: undefined },
    { label: "a JSON object", text: '{"name":"notes"}', parsed: { name: "notes" } },
  ])("reads $label", ({ text, parsed }) => {
    expect(parseRootJson(text)).toEqual(parsed);
  });
});

describe("isMcpbManifest", () => {
  it.each([
    { label: "an MCPB manifest", value: { server: { mcp_config: { command: "node" } } }, is: true },
    { label: "a Chrome extension manifest", value: { manifest_version: 3, name: "x" }, is: false },
    {
      label: "a manifest whose mcp_config is not an object",
      value: { server: { mcp_config: "x" } },
      is: false,
    },
  ])("tells $label", ({ value, is }) => {
    expect(isMcpbManifest(value)).toBe(is);
  });
});

describe("isRepositoryAddress", () => {
  const forge = "https://git.example.com";
  it.each([
    { url: "https://git.example.com/acme/notes/releases/download/v1/n.mcpb", own: true },
    { url: "https://git.example.com/api/v1/repos/acme/notes/releases/1/assets/2", own: true },
    {
      url: "https://git.example.com/api/v4/projects/acme%2Fnotes/repository/archive.zip",
      own: true,
    },
    { url: "https://git.example.com/acme/notes-private/archive/main.zip", own: false },
    { url: "https://git.example.com/acme/other/releases/download/v1/n.mcpb", own: false },
    { url: "https://cdn.example.com/acme/notes/n.mcpb", own: false },
  ])("tells whether $url is the repository's own", ({ url, own }) => {
    expect(isRepositoryAddress(new URL(url), forge, "acme/notes")).toBe(own);
  });
});
