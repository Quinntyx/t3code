import { describe, expect, it } from "@effect/vitest";
import {
  SourceControlProviderKind,
  type McpInstallOption,
  type RegisteredMcpServerMetadata,
} from "@t3tools/contracts";

import { optionsFor, updateOf } from "./mcpListing.ts";

const listing = {
  kind: "repository",
  provider: SourceControlProviderKind.make("github"),
  host: "github.com",
  repository: "me/tool",
} as const;

const installed = (
  artifact: NonNullable<RegisteredMcpServerMetadata["artifact"]>,
  version: string,
  key: string | undefined,
): RegisteredMcpServerMetadata => ({
  listing,
  artifact,
  version,
  ...(key === undefined ? {} : { key }),
});

const npm = (commit: string, version: string): McpInstallOption => ({
  artifact: { kind: "file", commit },
  key: "package npm @me/tool",
  variant: { kind: "package", index: 0 },
  kind: "package",
  label: "npm @me/tool",
  version,
});

const release = (tag: string, files: ReadonlyArray<string>): McpInstallOption => ({
  artifact: { kind: "release", tag, assetNames: files as readonly [string, ...string[]] },
  key: "bundle release",
  kind: "bundle",
  label: tag,
  version: tag,
  files,
});

describe("updateOf", () => {
  const fromFile = installed({ kind: "file", commit: "a" }, "1.0.0", "package npm @me/tool");

  it.each([
    {
      label: "a server.json at a new commit that kept its version",
      metadata: fromFile,
      options: [npm("b", "1.0.0")],
      expected: undefined,
    },
    {
      label: "a server.json whose version moved up",
      metadata: fromFile,
      options: [npm("b", "1.1.0")],
      expected: { version: "1.1.0", continues: npm("b", "1.1.0") },
    },
    {
      label: "an install that recorded no key",
      metadata: installed({ kind: "file", commit: "a" }, "1.0.0", undefined),
      options: [npm("b", "2.0.0")],
      expected: undefined,
    },
    {
      label: "a later release with no bundle for this machine",
      metadata: installed(
        { kind: "release", tag: "v1.0.0", assetNames: ["tool-linux-x64.mcpb"] },
        "v1.0.0",
        "bundle release",
      ),
      options: optionsFor([release("v1.1.0", ["tool-darwin-arm64.mcpb"])], "linux", "x64"),
      expected: undefined,
    },
  ])(
    "finds no update, or the one that continues, for $label",
    ({ metadata, options, expected }) => {
      expect(updateOf(metadata, options)).toEqual(expected);
    },
  );
});
