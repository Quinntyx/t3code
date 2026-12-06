import { describe, expect, it } from "@effect/vitest";
import {
  SourceControlProviderKind,
  type McpInstallOption,
  type RegisteredMcpServerMetadata,
} from "@t3tools/contracts";

import { updateOf } from "./mcpListing.ts";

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
  variant: { kind: "package", index: 0 },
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
      label: "a later version that runs another package, which is only reported",
      metadata: fromFile,
      options: [{ ...npm("b", "1.1.0"), key: "package npm @me/other" }],
      expected: { version: "1.1.0" },
    },
    {
      label: "an older release bundle where the server.json dropped its package",
      metadata: installed({ kind: "file", commit: "a" }, "2.0.0", "package npm @me/tool"),
      options: [release("v1.0.0", ["tool-linux-x64.mcpb"])],
      expected: undefined,
    },
    {
      label: "two later options running the same package, of which the installed entry continues",
      metadata: fromFile,
      options: [
        { ...npm("b", "1.1.0"), variant: { kind: "package", index: 1 } as const },
        npm("b", "1.1.0"),
      ],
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
      options: [release("v1.1.0", ["tool-darwin-arm64.mcpb"])],
      expected: undefined,
    },
  ])(
    "finds no update, or the one that continues, for $label",
    ({ metadata, options, expected }) => {
      expect(updateOf(metadata, options, "linux", "x64")).toEqual(expected);
    },
  );
});
