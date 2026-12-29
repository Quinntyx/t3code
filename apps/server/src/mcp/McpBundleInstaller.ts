// @effect-diagnostics nodeBuiltinImport:off -- Effect has no incremental digest for a bundle's SHA-256.
import { McpCatalogError } from "@t3tools/contracts";
import { readMcpBytes } from "@t3tools/source-control-core/server/mcpDownload";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import { openZipArchive } from "../zipArchive.ts";

export const MAX_MCPB_BYTES = 100 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const STAGING_PREFIX = ".staging-";

const failure = (reason: "unsupported" | "install-failed", message: string) =>
  new McpCatalogError({ reason, message });

const safeEntryPath = Effect.fn("McpBundleInstaller.safeEntryPath")(function* (
  entryName: string,
  isDirectory: boolean,
) {
  if (entryName.includes("\0")) {
    return yield* failure("unsupported", "The archive contains an invalid path.");
  }
  // A zip built on Windows separates with backslashes; treat them as separators so `..` shows.
  const normalized = entryName.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/u.test(normalized)) {
    return yield* failure("unsupported", "The archive contains an absolute path.");
  }
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    return yield* failure("unsupported", "The archive contains a path outside its bundle.");
  }
  if (segments.length === 0) {
    // Archives created with `zip -r bundle.mcpb .` include a benign root `./` directory entry.
    if (isDirectory) return null;
    return yield* failure("unsupported", "The archive contains a path outside its bundle.");
  }
  return segments.join("/");
});

const extractArchiveInto = Effect.fn("McpBundleInstaller.extractArchive")(function* (input: {
  readonly archivePath: string;
  readonly stagingDir: string;
  readonly bytes: Uint8Array;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { fs, path } = input;
      yield* fs.writeFile(input.archivePath, input.bytes);
      const archive = yield* openZipArchive(input.archivePath, (detail: string) =>
        failure("unsupported", detail),
      );
      const root = path.resolve(input.stagingDir);
      let remaining = MAX_UNCOMPRESSED_BYTES;
      let entries = 0;
      for (;;) {
        const entry = yield* archive.next;
        if (entry === null) break;
        entries += 1;
        if (entries > MAX_ENTRIES) {
          return yield* failure("unsupported", "The archive holds more than 10,000 entries.");
        }
        const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000) {
          return yield* failure(
            "unsupported",
            "The archive contains a link or device file instead of a plain file.",
          );
        }
        const trailingSlash = entry.fileName.endsWith("/") || entry.fileName.endsWith("\\");
        const isDirectory = kind === 0o040000 || trailingSlash;
        const relative = yield* safeEntryPath(entry.fileName, isDirectory);
        if (relative === null) continue;
        const target = path.resolve(path.join(root, relative));
        if (!target.startsWith(`${root}${path.sep}`)) {
          return yield* failure("unsupported", "The archive contains a path outside its bundle.");
        }
        if (isDirectory) {
          yield* fs.makeDirectory(target, { recursive: true });
          continue;
        }
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        const bytes = yield* Effect.scoped(
          archive.streamEntry(entry).pipe(
            Effect.flatMap((stream) =>
              readMcpBytes(
                Stream.fromAsyncIterable(stream, () =>
                  failure("unsupported", "An archive member could not be read."),
                ),
                Math.min(remaining, MAX_ENTRY_BYTES),
              ),
            ),
          ),
        );
        if (bytes === undefined)
          return yield* failure("unsupported", "The archive expands past its size limit.");
        remaining -= bytes.byteLength;
        yield* fs.writeFile(target, bytes, { mode: 0o644 });
        const mode = (entry.externalFileAttributes >>> 16) & 0o777;
        yield* fs.chmod(target, (mode & 0o111) !== 0 ? 0o755 : 0o644);
      }
    }),
  );
});

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const readManifestJson = (file: string, fs: FileSystem.FileSystem) =>
  fs.readFileString(file).pipe(
    Effect.mapError(() => failure("unsupported", "The bundle has no readable manifest.json.")),
    Effect.flatMap((text) => {
      const parsed = decodeJson(text);
      return Option.isSome(parsed)
        ? Effect.succeed(parsed.value)
        : failure("unsupported", "The bundle's manifest.json is not valid JSON.");
    }),
  );

const findManifest = Effect.fn("McpBundleInstaller.findManifest")(function* (
  stagingDir: string,
  fs: FileSystem.FileSystem,
  path: Path.Path,
) {
  const direct = path.join(stagingDir, "manifest.json");
  if (yield* fs.exists(direct).pipe(Effect.orElseSucceed(() => false))) {
    return { manifest: yield* readManifestJson(direct, fs), rootDir: stagingDir };
  }
  const children = (yield* fs
    .readDirectory(stagingDir)
    .pipe(Effect.mapError(() => failure("unsupported", "The bundle could not be read.")))).filter(
    (name) => name !== "__MACOSX" && name !== ".DS_Store",
  );
  const only = children[0];
  if (children.length !== 1 || only === undefined) {
    return yield* failure("unsupported", "The bundle has no manifest.json at its root.");
  }
  const nested = path.join(stagingDir, only, "manifest.json");
  if (!(yield* fs.exists(nested).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* failure("unsupported", "The bundle has no manifest.json at its root.");
  }
  // Publishing the wrapper's contents, not the wrapper, keeps the bundle root where tools expect it.
  return { manifest: yield* readManifestJson(nested, fs), rootDir: path.join(stagingDir, only) };
});

export interface Bundle {
  readonly bytes: Uint8Array;
  readonly sha256?: string | undefined;
}

export interface InstalledBundle {
  readonly bundleDir: string;
  readonly manifest: unknown;
  /** False when the directory was already there, so another registration may use it. */
  readonly created: boolean;
}

/** Address bundles by digest so an update can unpack beside the running version. */
export class McpBundleInstaller extends Context.Service<
  McpBundleInstaller,
  {
    readonly install: (input: Bundle) => Effect.Effect<InstalledBundle, McpCatalogError>;
    /** Deletes a directory `install` made; any other path is left alone. */
    readonly release: (bundleDir: string) => Effect.Effect<void>;
  }
>()("t3/mcp/McpBundleInstaller") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve((yield* ServerConfig.ServerConfig).stateDir, "mcp-bundles");
  yield* fs.makeDirectory(root, { recursive: true }).pipe(Effect.orDie);
  // An install interrupted mid-unpack leaves its staging directory, which nothing else names.
  for (const name of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
    if (name.startsWith(STAGING_PREFIX)) {
      yield* fs.remove(path.join(root, name), { recursive: true }).pipe(Effect.ignore);
    }
  }

  const install = Effect.fn("McpBundleInstaller.install")(function* (input: Bundle) {
    const digest = NodeCrypto.createHash("sha256").update(input.bytes).digest("hex");
    if (input.sha256 !== undefined && digest !== input.sha256.trim().toLowerCase()) {
      return yield* failure("unsupported", "The bundle does not match its published SHA-256.");
    }
    const bundleDir = path.join(root, digest);
    if (yield* fs.exists(bundleDir).pipe(Effect.orElseSucceed(() => false))) {
      return {
        bundleDir,
        manifest: yield* readManifestJson(path.join(bundleDir, "manifest.json"), fs),
        created: false,
      };
    }
    const staging = yield* fs
      .makeTempDirectory({ directory: root, prefix: STAGING_PREFIX })
      .pipe(
        Effect.mapError(() => failure("install-failed", "Could not prepare the bundle folder.")),
      );
    return yield* Effect.gen(function* () {
      const unpacked = path.join(staging, "files");
      yield* extractArchiveInto({
        archivePath: path.join(staging, "bundle.zip"),
        stagingDir: unpacked,
        bytes: input.bytes,
        fs,
        path,
      });
      const { manifest, rootDir } = yield* findManifest(unpacked, fs, path);
      // A repository's source can carry a manifest whose entry point only a build produces.
      const entryPoint = (manifest as { server?: { entry_point?: unknown } } | null)?.server
        ?.entry_point;
      if (typeof entryPoint === "string") {
        const entry = path.resolve(rootDir, entryPoint);
        const inside = entry.startsWith(rootDir + path.sep);
        if (!inside || !(yield* fs.exists(entry).pipe(Effect.orElseSucceed(() => false)))) {
          return yield* failure(
            "unsupported",
            "The bundle lacks the file its manifest runs. A repository may need building first.",
          );
        }
      }
      yield* fs
        .rename(rootDir, bundleDir)
        .pipe(
          Effect.mapError(() => failure("install-failed", "Could not move the bundle into place.")),
        );
      return { bundleDir, manifest, created: true };
    }).pipe(
      Effect.mapError((error) =>
        isMcpCatalogError(error)
          ? error
          : failure("install-failed", "The bundle could not be unpacked."),
      ),
      Effect.ensuring(fs.remove(staging, { recursive: true }).pipe(Effect.ignore)),
    );
  });

  return McpBundleInstaller.of({
    install,
    release: Effect.fn("McpBundleInstaller.release")(function* (bundleDir) {
      if (path.dirname(bundleDir) !== root || path.basename(bundleDir).startsWith(".")) return;
      yield* fs.remove(bundleDir, { recursive: true }).pipe(Effect.ignore);
    }),
  });
});

const isMcpCatalogError = Schema.is(McpCatalogError);

export const layer = Layer.effect(McpBundleInstaller, make);
