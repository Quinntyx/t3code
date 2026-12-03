// @effect-diagnostics nodeBuiltinImport:off -- Fixtures are hashed and deflated with the same primitives a real archive uses.
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpBundleInstaller from "./McpBundleInstaller.ts";

interface ZipEntryInput {
  readonly name: string;
  readonly content?: string;
  readonly mode?: number;
}

/** A stored-only zip, so the test controls entry names and Unix modes exactly. */
const zipBuffer = (entries: ReadonlyArray<ZipEntryInput>): Uint8Array => {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.content ?? "", "utf8");
    const crc = NodeZlib.crc32(data);
    const mode = entry.mode ?? 0o100644;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.byteLength + name.byteLength + data.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

const manifest = JSON.stringify({
  manifest_version: "0.3",
  name: "acme-tools",
  server: {
    type: "node",
    entry_point: "server.js",
    mcp_config: { command: "node", args: ["server.js"] },
  },
});

const layerInstaller = (registeredBundleDirs: (root: string) => ReadonlyArray<string> = () => []) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const root = path.join(config.stateDir, "mcp-bundles");
      return McpBundleInstaller.layer.pipe(
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            registeredMcpServers: registeredBundleDirs(root).map((bundleDir, index) => ({
              id: `kept-${index}`,
              name: "Kept",
              toolName: `kept${index}`,
              enabled: false,
              source: { kind: "mcpb" as const, manifest: {}, bundleDir },
              config: {},
            })),
          }),
        ),
      );
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcpb-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

describe("McpBundleInstaller", () => {
  it.live("unpacks a bundle wrapped in one folder into the server's own directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bundles = yield* McpBundleInstaller.McpBundleInstaller;
      const bytes = zipBuffer([
        { name: "acme/manifest.json", content: manifest },
        { name: "acme/server.js", content: "start()", mode: 0o104755 },
      ]);
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const installed = yield* bundles.install({ id: "acme-1a2b3c", bytes, sha256 });

      expect(path.dirname(installed.bundleDir)).toBe(bundles.root);
      expect(path.basename(installed.bundleDir)).toMatch(/^acme-1a2b3c-[0-9a-f]{8}$/u);
      expect(installed.manifest).toMatchObject({ name: "acme-tools" });
      // setuid never survives; the execute bit does.
      expect((yield* fs.stat(path.join(installed.bundleDir, "server.js"))).mode & 0o7777).toBe(
        0o755,
      );
      // Nothing but the installed directory is left in the root.
      expect(yield* fs.readDirectory(bundles.root)).toEqual([path.basename(installed.bundleDir)]);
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
      const error = yield* Effect.flip(bundles.install({ id: "bad", bytes: zipBuffer(entries) }));
      expect(error.message).toContain(message);
      expect(yield* fs.readDirectory(bundles.root)).toEqual([]);
    }).pipe(Effect.provide(layerInstaller())),
  );

  it.live("refuses bytes that do not match the published SHA-256", () =>
    Effect.gen(function* () {
      const bundles = yield* McpBundleInstaller.McpBundleInstaller;
      const bytes = zipBuffer([{ name: "manifest.json", content: manifest }]);
      const error = yield* Effect.flip(
        bundles.install({ id: "acme", bytes, sha256: "00".repeat(32) }),
      );
      expect(error.message).toContain("SHA-256");
    }).pipe(Effect.provide(layerInstaller())),
  );

  it.live("removes at startup what no registration names, and discards only its own folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const root = path.join(config.stateDir, "mcp-bundles");
      for (const name of ["kept", "orphan", ".staging-abc"]) {
        yield* fs.makeDirectory(path.join(root, name), { recursive: true });
      }
      const outside = path.join(config.stateDir, "pasted-bundle");
      yield* fs.makeDirectory(outside, { recursive: true });

      yield* Effect.gen(function* () {
        const bundles = yield* McpBundleInstaller.McpBundleInstaller;
        expect(yield* fs.readDirectory(root)).toEqual(["kept"]);
        yield* bundles.discard(outside);
        expect(yield* fs.exists(outside)).toBe(true);
        // Spellings that resolve to the root or above it name nothing the installer made.
        yield* bundles.discard(`${root}/..`);
        yield* bundles.discard(`${root}/kept/..`);
        expect(yield* fs.readDirectory(root)).toEqual(["kept"]);
        yield* bundles.discard(path.join(root, "kept"));
        expect(yield* fs.readDirectory(root)).toEqual([]);
      }).pipe(
        Effect.provide(
          McpBundleInstaller.layer.pipe(
            Layer.provide(
              ServerSettings.ServerSettingsService.layerTest({
                registeredMcpServers: [
                  {
                    id: "kept",
                    name: "Kept",
                    toolName: "kept",
                    enabled: false,
                    source: { kind: "mcpb", manifest: {}, bundleDir: path.join(root, "kept") },
                    config: {},
                  },
                ],
              }),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcpb-sweep-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

it.live("removes nothing at startup while the settings file cannot be read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const root = path.join(config.stateDir, "mcp-bundles");
    yield* fs.makeDirectory(path.join(root, "installed"), { recursive: true });
    // An unreadable file answers defaults, which name no servers.
    const unreadableSettings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
        ...settings,
        fileReadable: Effect.succeed(false),
      })),
    ).pipe(Layer.provide(ServerSettings.ServerSettingsService.layerTest()));
    yield* McpBundleInstaller.McpBundleInstaller.pipe(
      Effect.provide(McpBundleInstaller.layer.pipe(Layer.provide(unreadableSettings))),
    );
    expect(yield* fs.readDirectory(root)).toEqual(["installed"]);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcpb-unreadable-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
