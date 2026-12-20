// @effect-diagnostics nodeBuiltinImport:off -- The fixture needs its SHA-256 digest.
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeCrypto from "node:crypto";
import JSZip from "jszip";

import * as ServerConfig from "../config.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";

interface ZipEntryInput {
  readonly name: string;
  readonly content?: string;
  readonly mode?: number;
}

const zipBuffer = (entries: ReadonlyArray<ZipEntryInput>) =>
  Effect.promise(() => {
    const zip = new JSZip();
    for (const { name, content, mode } of entries) {
      zip.file(name, content ?? "", { unixPermissions: mode ?? 0o100644, createFolders: false });
    }
    return zip.generateAsync({ type: "uint8array", platform: "UNIX" });
  });

const manifest = JSON.stringify({
  manifest_version: "0.3",
  name: "acme-tools",
  server: {
    type: "node",
    entry_point: "server.js",
    mcp_config: { command: "node", args: ["server.js"] },
  },
});

const layerInstaller = () =>
  McpBundleInstaller.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcpb-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const bundleRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-bundles");
});

describe("McpBundleInstaller", () => {
  it.live("unpacks a bundle wrapped in one folder into the server's own directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bundles = yield* McpBundleInstaller.McpBundleInstaller;
      const bytes = yield* zipBuffer([
        { name: "acme/manifest.json", content: manifest },
        { name: "acme/server.js", content: "start()", mode: 0o104755 },
      ]);
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const installed = yield* bundles.install({ bytes, sha256 });

      // Named by its digest, so installing the same bundle again finds it in place.
      expect(installed.bundleDir).toBe(path.join(yield* bundleRoot, sha256));
      expect(installed.manifest).toMatchObject({ name: "acme-tools" });
      // setuid never survives; the execute bit does.
      expect((yield* fs.stat(path.join(installed.bundleDir, "server.js"))).mode & 0o7777).toBe(
        0o755,
      );
      // Nothing but the installed directory is left in the root.
      expect(yield* fs.readDirectory(yield* bundleRoot)).toEqual([sha256]);
      expect(yield* bundles.install({ bytes })).toEqual({ ...installed, created: false });
    }).pipe(Effect.provide(layerInstaller())),
  );

  it.live.each([
    { label: "a member that climbs out", entries: [{ name: "../escape.js" }], message: "archive" },
    { label: "an absolute member", entries: [{ name: "/etc/escape.js" }], message: "archive" },
    {
      label: "a symbolic link",
      entries: [
        { name: "manifest.json", content: manifest },
        { name: "link", content: "/etc", mode: 0o120777 },
      ],
      message: "link",
    },
    {
      label: "an archive without a manifest",
      entries: [{ name: "server.js" }],
      message: "manifest.json",
    },
    {
      label: "source whose entry point only a build produces",
      entries: [{ name: "manifest.json", content: manifest }],
      message: "building",
    },
  ])("refuses $label and leaves nothing behind", ({ entries, message }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bundles = yield* McpBundleInstaller.McpBundleInstaller;
      const error = yield* Effect.flip(bundles.install({ bytes: yield* zipBuffer(entries) }));
      expect(error.message).toContain(message);
      expect(yield* fs.readDirectory(yield* bundleRoot)).toEqual([]);
    }).pipe(Effect.provide(layerInstaller())),
  );

  it.live("refuses bytes that do not match the published SHA-256", () =>
    Effect.gen(function* () {
      const bundles = yield* McpBundleInstaller.McpBundleInstaller;
      const bytes = yield* zipBuffer([{ name: "manifest.json", content: manifest }]);
      const error = yield* Effect.flip(bundles.install({ bytes, sha256: "00".repeat(32) }));
      expect(error.message).toContain("SHA-256");
    }).pipe(Effect.provide(layerInstaller())),
  );

  it.live("clears interrupted staging at startup and releases only its own folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const root = path.join(config.stateDir, "mcp-bundles");
      for (const name of ["installed", ".staging-abc"]) {
        yield* fs.makeDirectory(path.join(root, name), { recursive: true });
      }
      const outside = path.join(config.stateDir, "pasted-bundle");
      yield* fs.makeDirectory(outside, { recursive: true });

      yield* Effect.gen(function* () {
        const bundles = yield* McpBundleInstaller.McpBundleInstaller;
        expect(yield* fs.readDirectory(root)).toEqual(["installed"]);
        yield* bundles.release(outside);
        yield* bundles.release(root);
        expect(yield* fs.exists(outside)).toBe(true);
        expect(yield* fs.readDirectory(root)).toEqual(["installed"]);
        yield* bundles.release(path.join(root, "installed"));
        expect(yield* fs.readDirectory(root)).toEqual([]);
      }).pipe(Effect.provide(McpBundleInstaller.layer));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcpb-sweep-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
