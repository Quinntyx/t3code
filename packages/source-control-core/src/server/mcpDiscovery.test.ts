import { describe, expect, it } from "@effect/vitest";

import { isMcpbManifest, MAX_ROOT_FILE_BYTES, parseRootJson } from "./mcpDiscovery.ts";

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
