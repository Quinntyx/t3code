// @effect-diagnostics nodeBuiltinImport:off -- Confined handle-bound reads require O_NOFOLLOW file descriptors, kernel fd verification, and bounded range I/O.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EmailRequestError,
  OrchestratorMcpFailure,
  type OrchestrationV2EmailAttachment,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpEmailAttachmentInput,
  type ThreadId,
} from "@t3tools/contracts";
import { isInlineImageMimeType } from "@t3tools/shared/emailText";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  attachmentFileExtension,
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  SCRATCH_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as Mailer from "./Mailer.ts";
import type * as MailInbox from "./MailInbox.ts";
import {
  detectRasterImageMime,
  MAX_MCP_EMAIL_IMAGE_BYTES,
  validateRasterImage,
  type SupportedMcpImageMimeType,
} from "./remoteEmailImages.ts";

/** Generates a deterministic, collision-free, ASCII-safe Content-ID for an inline attachment ID. */
function formatInlineCid(id: string): string {
  const digest = NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 24);
  return `img-${digest}@t3code.inline`;
}

/**
 * Trims an incomplete trailing multi-byte UTF-8 sequence when reading a non-final byte slice
 * so chunked text reads never split characters across boundaries and degrade to base64.
 */
export function trimIncompleteTrailingUtf8(bytes: Uint8Array): number {
  const len = bytes.byteLength;
  if (len === 0) return 0;
  let leadIndex = len - 1;
  let continuations = 0;
  while (leadIndex > 0 && continuations < 3 && (bytes[leadIndex]! & 0xc0) === 0x80) {
    leadIndex -= 1;
    continuations += 1;
  }
  const lead = bytes[leadIndex]!;
  let expectedLen = 0;
  if (lead <= 0x7f) {
    return len;
  }
  if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLen = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLen = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLen = 4;
  } else {
    return len;
  }
  return leadIndex + expectedLen > len ? leadIndex : len;
}

function rasterExtensionForMime(mimeType: string): string | null {
  switch (mimeType.split(";")[0]?.trim().toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return null;
  }
}

const CONFINED_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0) |
  (typeof NodeFS.constants.O_NONBLOCK === "number" ? NodeFS.constants.O_NONBLOCK : 0);

function isNodePathInside(candidate: string, root: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return (
    rel !== "" && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel)
  );
}

/**
 * Opens `targetPath` confined within `allowedRoot`, verifying every ancestor component is a real
 * directory (no symlink traversal), opening with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, checking
 * `fstat().isFile()` and `(dev, ino)` identity, and on Linux confirming `/proc/self/fd/<fd>` still
 * resolves inside the canonical `allowedRoot`.
 */
async function openConfinedFileHandle(
  allowedRoot: string,
  targetPath: string,
  isLinux: boolean,
): Promise<NodeFSP.FileHandle> {
  const canonicalRoot = await NodeFSP.realpath(allowedRoot);
  const resolvedTarget = NodePath.resolve(targetPath);
  if (!isNodePathInside(resolvedTarget, canonicalRoot)) {
    throw new Error("Target path escapes the allowed directory.");
  }
  const relParts = NodePath.relative(canonicalRoot, resolvedTarget).split(NodePath.sep);
  let cursor = canonicalRoot;
  for (let idx = 0; idx < relParts.length - 1; idx += 1) {
    cursor = NodePath.join(cursor, relParts[idx]!);
    const dirStat = await NodeFSP.lstat(cursor);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error("Refusing to traverse symbolic link or non-directory ancestor.");
    }
  }
  const preStat = await NodeFSP.lstat(resolvedTarget);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new Error("Target is not a regular file.");
  }
  const handle = await NodeFSP.open(resolvedTarget, CONFINED_OPEN_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Target is not a regular file.");
    }
    if (stat.dev !== preStat.dev || stat.ino !== preStat.ino) {
      throw new Error("Target file changed during confined open.");
    }
    if (isLinux) {
      const openedPath = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
      if (openedPath.endsWith(" (deleted)") || !isNodePathInside(openedPath, canonicalRoot)) {
        throw new Error("Opened file descriptor resolved outside the allowed directory.");
      }
    } else {
      const postReal = await NodeFSP.realpath(resolvedTarget);
      const postStat = await NodeFSP.lstat(postReal);
      if (
        !isNodePathInside(postReal, canonicalRoot) ||
        postStat.dev !== stat.dev ||
        postStat.ino !== stat.ino
      ) {
        throw new Error("Opened file descriptor failed post-open confinement verification.");
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readFromHandle(
  handle: NodeFSP.FileHandle,
  start: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);
  const buf = Buffer.allocUnsafe(length);
  let readTotal = 0;
  while (readTotal < length) {
    const { bytesRead } = await handle.read(buf, readTotal, length - readTotal, start + readTotal);
    if (bytesRead <= 0) break;
    readTotal += bytesRead;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, readTotal);
}

/**
 * Reads up to 12 magic bytes from a confined file handle to sniff supported raster image types
 * without loading large files into memory or following symlinks.
 */
async function sniffConfinedRasterMime(
  allowedRoot: string,
  filePath: string,
  maxBytes: number,
  isLinux: boolean,
): Promise<SupportedMcpImageMimeType | null> {
  const handle = await openConfinedFileHandle(allowedRoot, filePath, isLinux);
  try {
    const stat = await handle.stat();
    if (stat.size < 1 || stat.size > maxBytes) {
      throw new Error(`File size (${stat.size} bytes) is out of bounds.`);
    }
    if (stat.size < 12) return null;
    const head = await readFromHandle(handle, 0, 12);
    return detectRasterImageMime(head);
  } finally {
    await handle.close();
  }
}

/**
 * Opens a validated path confined inside `allowedRoot`, checks size bounds on the open handle,
 * and reads the full bounded file contents from that exact descriptor.
 */
async function readConfinedFileBytes(
  allowedRoot: string,
  filePath: string,
  maxBytes: number,
  isLinux: boolean,
): Promise<Uint8Array> {
  const handle = await openConfinedFileHandle(allowedRoot, filePath, isLinux);
  try {
    const stat = await handle.stat();
    if (stat.size < 1 || stat.size > maxBytes) {
      throw new Error(`File size (${stat.size} bytes) is out of bounds.`);
    }
    return await readFromHandle(handle, 0, stat.size);
  } finally {
    await handle.close();
  }
}

interface ConfinedRangeReadResult {
  readonly totalBytes: number;
  readonly slice: Uint8Array;
  readonly fullImageMime: SupportedMcpImageMimeType | null;
}

/**
 * Opens a confined file handle once, checks `offset` against `fstat().size`, and reads only the
 * requested byte range (or the full structurally valid ≤4 MiB raster image at offset 0 when
 * `includeImage` is enabled).
 */
async function readConfinedFileRange(
  allowedRoot: string,
  filePath: string,
  options: {
    readonly offset: number;
    readonly maxBytes: number;
    readonly includeImage: boolean;
  },
  isLinux: boolean,
): Promise<ConfinedRangeReadResult | { readonly outOfBounds: true; readonly totalBytes: number }> {
  const handle = await openConfinedFileHandle(allowedRoot, filePath, isLinux);
  try {
    const stat = await handle.stat();
    const totalBytes = stat.size;
    if (options.offset < 0 || options.offset > totalBytes) {
      return { outOfBounds: true, totalBytes };
    }
    if (totalBytes === 0 || options.offset === totalBytes) {
      return { totalBytes, slice: new Uint8Array(0), fullImageMime: null };
    }

    if (
      options.includeImage &&
      options.offset === 0 &&
      totalBytes >= 14 &&
      totalBytes <= MAX_MCP_EMAIL_IMAGE_BYTES
    ) {
      const head = await readFromHandle(handle, 0, 12);
      if (detectRasterImageMime(head) !== null) {
        const rest = await readFromHandle(handle, 12, totalBytes - 12);
        const full = new Uint8Array(head.byteLength + rest.byteLength);
        full.set(head, 0);
        full.set(rest, head.byteLength);
        const validated = validateRasterImage(full);
        if (validated !== null) {
          return { totalBytes, slice: full, fullImageMime: validated };
        }
        // Truncated/malformed raster file: fall back to a bounded chunk instead of a broken vision block.
        return {
          totalBytes,
          slice: full.subarray(0, Math.min(full.byteLength, options.maxBytes)),
          fullImageMime: null,
        };
      }
    }

    const toRead = Math.min(totalBytes - options.offset, options.maxBytes);
    const slice = await readFromHandle(handle, options.offset, toRead);
    return { totalBytes, slice, fullImageMime: null };
  } finally {
    await handle.close();
  }
}

const MAX_EMAIL_ATTACHMENTS = 20;
const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const inferMimeType = (filename: string): string => {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return MIME_BY_EXT[filename.slice(dot).toLowerCase()] ?? "application/octet-stream";
};

const mcpFailure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const isPathInside = (pathMod: Path.Path, candidate: string, parent: string): boolean => {
  const rel = pathMod.relative(pathMod.resolve(parent), pathMod.resolve(candidate));
  return (
    rel === "" || (rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel))
  );
};

const expandHomePath = (pathMod: Path.Path, rawPath: string): string => {
  const home = NodeOS.homedir();
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return pathMod.join(home, rawPath.slice(2));
  return rawPath;
};

export const ownedDraftAttachmentId = (att: OrchestrationV2EmailAttachment): string | null => {
  if (att.source.kind === "uploaded") {
    return att.source.attachmentId.startsWith("pending-") ? null : att.source.attachmentId;
  }
  if (att.source.kind === "host_file" || att.source.kind === "inbox_part") {
    return att.source.stagedAttachmentId ?? null;
  }
  return null;
};

export const cardOwnedAttachments = (
  item: EmailRequestItem,
): ReadonlyArray<OrchestrationV2EmailAttachment> => [
  ...(item.draft.attachments ?? []),
  ...(item.initialDraft?.attachments ?? []),
  ...(item.lastAgentDraft?.attachments ?? []),
];

export const validateAttachmentTotals = <E>(
  attachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
  onError: (detail: string) => E,
): Effect.Effect<void, E> => {
  if (attachments.length > MAX_EMAIL_ATTACHMENTS) {
    return Effect.fail(onError(`At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed.`));
  }
  let totalBytes = 0;
  for (const item of attachments) {
    if (!Number.isFinite(item.sizeBytes) || item.sizeBytes < 1) {
      return Effect.fail(onError(`Attachment "${item.filename}" is empty.`));
    }
    if (item.sizeBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      return Effect.fail(onError(`Attachment "${item.filename}" exceeds 25 MiB.`));
    }
    totalBytes += item.sizeBytes;
  }
  if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
    return Effect.fail(onError("Total attachment size exceeds 25 MiB."));
  }
  return Effect.void;
};

export interface EmailAttachmentOpsDeps {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly inbox: Option.Option<MailInbox.MailInbox["Service"]>;
  readonly serverConfig: Option.Option<ServerConfig.ServerConfig["Service"]>;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly pathService: Option.Option<Path.Path>;
  readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly isLinux: boolean;
}

/**
 * Encapsulates host-file workspace confinement, staging, client upload claiming,
 * send-time attachment resolution, and terminal blob reclamation for email drafts.
 */
export function makeEmailAttachmentOps(deps: EmailAttachmentOpsDeps) {
  const { random, inbox, serverConfig, fileSystem, pathService, serverSettings, isLinux } = deps;

  const isBlockedCredentialPath = Effect.fn("EmailAttachments.isBlockedCredentialPath")(function* (
    realPath: string,
    fs: FileSystem.FileSystem,
    pathMod: Path.Path,
  ) {
    const home = NodeOS.homedir();
    const blockedDirs = [
      pathMod.join(home, ".config", "aerc"),
      "/etc/aerc",
      pathMod.join(home, ".ssh"),
      pathMod.join(home, ".gnupg"),
      pathMod.join(home, ".aws"),
      ...(Option.isSome(serverConfig) ? [serverConfig.value.baseDir] : []),
    ];
    for (const dir of blockedDirs) {
      const dirReal = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      if (isPathInside(pathMod, realPath, dir) || isPathInside(pathMod, realPath, dirReal)) {
        return true;
      }
    }
    if (Option.isSome(serverSettings)) {
      const settings = yield* serverSettings.value.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (settings !== null) {
        const configuredFiles = [settings.emailAccountsFile, settings.emailNotmuchConfigFile]
          .filter((file): file is string => typeof file === "string" && file.trim().length > 0)
          .map((file) => pathMod.resolve(expandHomePath(pathMod, file.trim())));
        for (const configured of configuredFiles) {
          const configuredReal = yield* fs
            .realPath(configured)
            .pipe(Effect.orElseSucceed(() => configured));
          if (realPath === configured || realPath === configuredReal) return true;
        }
      }
    }
    const base = pathMod.basename(realPath).toLowerCase();
    return (
      base === "accounts.conf" ||
      base === ".env" ||
      base.startsWith(".env.") ||
      base === ".netrc" ||
      base === ".authinfo" ||
      base === ".authinfo.gpg" ||
      base === "id_rsa" ||
      base === "id_ed25519" ||
      base === "id_ecdsa" ||
      base === "id_dsa"
    );
  });

  const validateHostFileInWorkspace = Effect.fn("EmailAttachments.validateHostFileInWorkspace")(
    function* <E>(
      inputPath: string,
      workspaceCwd: string | null,
      fs: FileSystem.FileSystem,
      pathMod: Path.Path,
      onDenied: (detail: string) => E,
      onInvalid: (detail: string) => E,
    ) {
      if (workspaceCwd === null) {
        return yield* Effect.fail(
          onDenied(`Host file attachment "${inputPath}" requires an active thread workspace.`),
        );
      }
      const workspaceRealRoot = yield* fs
        .realPath(workspaceCwd)
        .pipe(Effect.orElseSucceed(() => pathMod.resolve(workspaceCwd)));
      const resolvedPath = pathMod.isAbsolute(inputPath)
        ? pathMod.normalize(inputPath)
        : pathMod.resolve(workspaceRealRoot, inputPath);
      const realPath = yield* fs
        .realPath(resolvedPath)
        .pipe(Effect.mapError(() => onInvalid(`Attachment file not found: "${inputPath}".`)));
      if (!isPathInside(pathMod, realPath, workspaceRealRoot)) {
        return yield* Effect.fail(
          onDenied(`Refusing to attach host file "${inputPath}" outside the thread workspace.`),
        );
      }
      if (yield* isBlockedCredentialPath(realPath, fs, pathMod)) {
        return yield* Effect.fail(
          onDenied(`Refusing to attach sensitive host file "${inputPath}".`),
        );
      }
      const stat = yield* fs
        .stat(realPath)
        .pipe(Effect.mapError(() => onInvalid(`Attachment file not found: "${inputPath}".`)));
      if (stat.type !== "File") {
        return yield* Effect.fail(onInvalid(`Attachment path is not a file: "${inputPath}".`));
      }
      const statBytes = Number(stat.size);
      if (!Number.isFinite(statBytes) || statBytes < 1) {
        return yield* Effect.fail(onInvalid(`Attachment "${inputPath}" is empty.`));
      }
      if (statBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
        return yield* Effect.fail(
          onInvalid(`Attachment "${inputPath}" exceeds the 25 MiB email attachment limit.`),
        );
      }
      return { workspaceRealRoot, realPath, statBytes };
    },
  );

  const isAttachmentOwnedByThread = (threadId: ThreadId, attachmentId: string): boolean => {
    const segment = parseThreadSegmentFromAttachmentId(attachmentId);
    return segment !== null && segment === toSafeThreadAttachmentSegment(threadId);
  };

  const cleanupStagedFiles = (paths: ReadonlyArray<string>) =>
    Option.isNone(fileSystem) || paths.length === 0
      ? Effect.void
      : Effect.forEach(paths, (targetPath) =>
          fileSystem.value.remove(targetPath).pipe(Effect.ignore),
        ).pipe(Effect.asVoid);

  const reclaimRemovedDraftAttachments = Effect.fnUntraced(function* (
    threadId: ThreadId,
    previousAttachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
    retainedAttachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
  ) {
    if (
      previousAttachments.length === 0 ||
      Option.isNone(serverConfig) ||
      Option.isNone(fileSystem)
    ) {
      return;
    }
    const retainedOwnedIds = new Set<string>();
    for (const att of retainedAttachments) {
      const id = ownedDraftAttachmentId(att);
      if (id !== null && isAttachmentOwnedByThread(threadId, id)) retainedOwnedIds.add(id);
    }
    const seenReclaimIds = new Set<string>();
    const pathsToRemove: Array<string> = [];
    for (const att of previousAttachments) {
      const id = ownedDraftAttachmentId(att);
      if (
        id === null ||
        !isAttachmentOwnedByThread(threadId, id) ||
        retainedOwnedIds.has(id) ||
        seenReclaimIds.has(id)
      ) {
        continue;
      }
      seenReclaimIds.add(id);
      const filePath = resolveAttachmentPathById({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachmentId: id,
      });
      if (filePath !== null) {
        pathsToRemove.push(filePath);
      }
    }
    yield* cleanupStagedFiles(pathsToRemove);
  });

  /**
   * Validates all agent attachments and enforces count + aggregate size limits BEFORE writing any
   * staged copies to thread storage, cleaning up any partial writes if staging fails.
   */
  const resolveAgentAttachments = Effect.fn("EmailAttachments.resolveAgentAttachments")(function* (
    threadId: ThreadId,
    existingAttachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
    inputs: ReadonlyArray<OrchestratorMcpEmailAttachmentInput>,
    workspaceCwd: string | null,
  ) {
    if (inputs.length === 0) {
      return {
        attachments: [] as Array<OrchestrationV2EmailAttachment>,
        stagedPaths: [] as Array<string>,
      };
    }
    if (existingAttachments.length + inputs.length > MAX_EMAIL_ATTACHMENTS) {
      return yield* mcpFailure(
        "invalid_request",
        `At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed.`,
      );
    }
    let runningBytes = existingAttachments.reduce((sum, item) => sum + item.sizeBytes, 0);
    const usedIds = new Set(existingAttachments.map((item) => item.id));
    type PreparedAttachment =
      | {
          readonly kind: "host_file";
          readonly id: string;
          readonly filename: string;
          readonly mimeType: string;
          readonly realPath: string;
          readonly bytes: Uint8Array;
          readonly inline: boolean;
        }
      | {
          readonly kind: "inbox_part";
          readonly id: string;
          readonly filename: string;
          readonly mimeType: string;
          readonly account: string;
          readonly messageId: string;
          readonly part: number;
          readonly bytes: Uint8Array;
          readonly inline: boolean;
        };
    const prepared: Array<PreparedAttachment> = [];

    for (const input of inputs) {
      const requestedId = input.id;
      const attId = requestedId ?? (yield* random.uuidV4());
      if (usedIds.has(attId)) {
        return yield* mcpFailure("invalid_request", `Duplicate attachment ID "${attId}".`);
      }
      usedIds.add(attId);
      const inline = input.inline === true;

      if ("path" in input) {
        if (Option.isNone(fileSystem) || Option.isNone(pathService)) {
          return yield* mcpFailure("orchestration_error", "Host filesystem access is unavailable.");
        }
        const fs = fileSystem.value;
        const pathMod = pathService.value;
        const { workspaceRealRoot, realPath } = yield* validateHostFileInWorkspace(
          input.path,
          workspaceCwd,
          fs,
          pathMod,
          (detail) => mcpFailure("capability_denied", detail),
          (detail) => mcpFailure("invalid_request", detail),
        );
        const bytes = yield* Effect.tryPromise({
          try: () =>
            readConfinedFileBytes(workspaceRealRoot, realPath, MAX_EMAIL_ATTACHMENT_BYTES, isLinux),
          catch: () => mcpFailure("invalid_request", `Could not read attachment "${input.path}".`),
        });
        if (bytes.byteLength < 1 || bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* mcpFailure(
            "invalid_request",
            `Attachment "${input.path}" size is out of bounds (1 B to 25 MiB).`,
          );
        }
        if (runningBytes + bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* mcpFailure("invalid_request", "Total attachment size exceeds 25 MiB.");
        }
        runningBytes += bytes.byteLength;
        const filename = input.filename ?? pathMod.basename(realPath);
        const detectedImageMime = inline
          ? validateRasterImage(bytes)
          : detectRasterImageMime(bytes);
        if (inline && detectedImageMime === null) {
          return yield* mcpFailure(
            "invalid_request",
            `Inline attachment "${filename}" must be a valid PNG, JPEG, GIF, or WebP image.`,
          );
        }
        prepared.push({
          kind: "host_file",
          id: attId,
          filename,
          mimeType: detectedImageMime ?? inferMimeType(filename),
          realPath,
          bytes,
          inline,
        });
      } else {
        if (Option.isNone(inbox)) {
          return yield* mcpFailure(
            "capability_denied",
            "Native inbox access is unavailable; cannot attach inbox MIME parts.",
          );
        }
        const extracted = yield* inbox.value
          .attachmentBytes({
            account: input.inboxMessage.account,
            messageId: input.inboxMessage.messageId,
            part: input.part,
            maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
          })
          .pipe(Effect.mapError((error) => mcpFailure("invalid_request", error.message)));
        if (
          extracted.bytes.byteLength < 1 ||
          extracted.bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES
        ) {
          return yield* mcpFailure(
            "invalid_request",
            `Inbox attachment part ${input.part} size is out of bounds (1 B to 25 MiB).`,
          );
        }
        if (runningBytes + extracted.bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* mcpFailure("invalid_request", "Total attachment size exceeds 25 MiB.");
        }
        runningBytes += extracted.bytes.byteLength;
        const filename = input.filename ?? extracted.filename ?? `attachment-${input.part}`;
        const detectedImageMime = inline
          ? validateRasterImage(extracted.bytes)
          : detectRasterImageMime(extracted.bytes);
        if (inline && detectedImageMime === null) {
          return yield* mcpFailure(
            "invalid_request",
            `Inline inbox attachment "${filename}" must be a valid PNG, JPEG, GIF, or WebP image.`,
          );
        }
        prepared.push({
          kind: "inbox_part",
          id: attId,
          filename,
          mimeType: detectedImageMime ?? (extracted.contentType || inferMimeType(filename)),
          account: input.inboxMessage.account,
          messageId: input.inboxMessage.messageId,
          part: input.part,
          bytes: extracted.bytes,
          inline,
        });
      }
    }

    const attachments: Array<OrchestrationV2EmailAttachment> = [];
    const stagedPaths: Array<string> = [];
    const stageBytes = Effect.fn("stageBytes")(function* (
      filename: string,
      mimeType: string,
      bytes: Uint8Array,
    ) {
      if (Option.isNone(serverConfig) || Option.isNone(fileSystem)) {
        return undefined;
      }
      const detectedImageMime = detectRasterImageMime(bytes);
      const storageExt =
        (detectedImageMime ? rasterExtensionForMime(detectedImageMime) : null) ??
        attachmentFileExtension(filename);
      const candidateId = createAttachmentId(threadId, storageExt);
      if (candidateId === null) return undefined;
      const targetPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachment: {
          type: "file",
          id: candidateId,
          name: filename,
          mimeType: detectedImageMime ?? mimeType,
          sizeBytes: bytes.byteLength,
        },
      });
      if (targetPath === null) return undefined;
      yield* fileSystem.value
        .makeDirectory(serverConfig.value.attachmentsDir, { recursive: true })
        .pipe(
          Effect.mapError(() =>
            mcpFailure("orchestration_error", "Could not prepare attachment storage."),
          ),
        );
      yield* fileSystem.value
        .writeFile(targetPath, bytes)
        .pipe(
          Effect.mapError(() =>
            mcpFailure("orchestration_error", `Could not stage attachment "${filename}".`),
          ),
        );
      stagedPaths.push(targetPath);
      return candidateId;
    });

    const stageAll = Effect.gen(function* () {
      for (const item of prepared) {
        const stagedAttachmentId = yield* stageBytes(item.filename, item.mimeType, item.bytes);
        const inlineMeta = item.inline
          ? { disposition: "inline" as const, contentId: formatInlineCid(item.id) }
          : {};
        if (item.kind === "inbox_part") {
          attachments.push({
            id: item.id,
            filename: item.filename,
            mimeType: item.mimeType,
            sizeBytes: item.bytes.byteLength,
            ...inlineMeta,
            source: {
              kind: "inbox_part" as const,
              account: item.account,
              messageId: item.messageId,
              part: item.part,
              ...(stagedAttachmentId !== undefined ? { stagedAttachmentId } : {}),
            },
          });
        } else {
          attachments.push({
            id: item.id,
            filename: item.filename,
            mimeType: item.mimeType,
            sizeBytes: item.bytes.byteLength,
            ...inlineMeta,
            source: {
              kind: "host_file" as const,
              path: item.realPath,
              ...(stagedAttachmentId !== undefined ? { stagedAttachmentId } : {}),
            },
          });
        }
      }
    }).pipe(Effect.tapError(() => cleanupStagedFiles(stagedPaths)));

    yield* stageAll;
    return { attachments, stagedPaths };
  });

  const normalizeClientAttachments = Effect.fn("EmailAttachments.normalizeClientAttachments")(
    function* (
      threadId: ThreadId,
      existing: ReadonlyArray<OrchestrationV2EmailAttachment>,
      incoming: ReadonlyArray<OrchestrationV2EmailAttachment>,
      workspaceCwd: string | null = null,
    ) {
      if (incoming.length > MAX_EMAIL_ATTACHMENTS) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed.`,
        });
      }
      if (incoming.length === 0) {
        return {
          attachments: [] as Array<OrchestrationV2EmailAttachment>,
          claimedPaths: [] as Array<string>,
        };
      }
      const existingById = new Map<string, OrchestrationV2EmailAttachment>();
      const existingHostByPath = new Map<string, OrchestrationV2EmailAttachment>();
      const existingInboxByKey = new Map<string, OrchestrationV2EmailAttachment>();
      const existingUploadedByAttachmentId = new Map<string, OrchestrationV2EmailAttachment>();
      for (const att of existing) {
        if (!existingById.has(att.id)) {
          existingById.set(att.id, att);
        }
        if (att.source.kind === "host_file") {
          if (!existingHostByPath.has(att.source.path)) {
            existingHostByPath.set(att.source.path, att);
          }
        } else if (att.source.kind === "inbox_part") {
          const inboxKey = `${att.source.account}\0${att.source.messageId}\0${att.source.part}`;
          if (!existingInboxByKey.has(inboxKey)) {
            existingInboxByKey.set(inboxKey, att);
          }
        } else if (att.source.kind === "uploaded") {
          if (!existingUploadedByAttachmentId.has(att.source.attachmentId)) {
            existingUploadedByAttachmentId.set(att.source.attachmentId, att);
          }
        }
      }
      const threadSegment = toSafeThreadAttachmentSegment(threadId);
      const normalized: Array<OrchestrationV2EmailAttachment> = [];
      const seenAttachmentIds = new Set<string>();
      const seenContentIds = new Set<string>();
      const pushUnique = (resolved: OrchestrationV2EmailAttachment) => {
        if (seenAttachmentIds.has(resolved.id)) {
          return new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Duplicate attachment ID "${resolved.id}".`,
          });
        }
        if (resolved.contentId !== undefined && seenContentIds.has(resolved.contentId)) {
          return new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Duplicate inline content ID "${resolved.contentId}".`,
          });
        }
        seenAttachmentIds.add(resolved.id);
        if (resolved.contentId !== undefined) seenContentIds.add(resolved.contentId);
        normalized.push(resolved);
        return null;
      };
      const pendingClaims: Array<{
        readonly filename: string;
        readonly currentPath: string;
        readonly finalPath: string;
      }> = [];
      const sniffInlineRasterMime = (
        target: { readonly allowedRoot: string; readonly filePath: string },
        filename: string,
      ) =>
        Effect.tryPromise({
          try: () =>
            sniffConfinedRasterMime(
              target.allowedRoot,
              target.filePath,
              MAX_EMAIL_ATTACHMENT_BYTES,
              isLinux,
            ),
          catch: (cause) =>
            new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Uploaded attachment "${filename}" could not be read.`,
              cause,
            }),
        });
      const withClientDisposition = Effect.fn("emailAttachments.withClientDisposition")(function* (
        base: OrchestrationV2EmailAttachment,
        requested: OrchestrationV2EmailAttachment,
        verify?: {
          readonly confined?: { readonly allowedRoot: string; readonly filePath: string };
          readonly bytes?: Uint8Array;
        },
      ) {
        if (requested.disposition === "inline") {
          let effectiveMime = base.mimeType;
          if (verify?.bytes !== undefined) {
            const detected = validateRasterImage(verify.bytes);
            if (detected === null) {
              return yield* new EmailRequestError({
                reason: "invalid_attachment",
                detail: `Only PNG, JPEG, GIF, and WebP images can be embedded inline ("${base.filename}").`,
              });
            }
            effectiveMime = detected;
          } else if (verify?.confined !== undefined && base.disposition !== "inline") {
            const detected = yield* sniffInlineRasterMime(verify.confined, base.filename);
            if (detected === null) {
              return yield* new EmailRequestError({
                reason: "invalid_attachment",
                detail: `Only PNG, JPEG, GIF, and WebP images can be embedded inline ("${base.filename}").`,
              });
            }
            effectiveMime = detected;
          } else if (!isInlineImageMimeType(effectiveMime)) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Only PNG, JPEG, GIF, and WebP images can be embedded inline ("${base.filename}").`,
            });
          }
          return {
            ...base,
            mimeType: effectiveMime,
            disposition: "inline" as const,
            contentId: formatInlineCid(base.id),
          };
        }
        if (requested.disposition === "attachment" || base.disposition === "inline") {
          const { disposition: _disp, contentId: _cid, ...rest } = base;
          return rest;
        }
        const { contentId: _cid, ...rest } = base;
        return rest;
      });
      for (const att of incoming) {
        if (att.source.kind === "host_file") {
          const byId = existingById.get(att.id);
          const trusted =
            byId !== undefined &&
            byId.source.kind === "host_file" &&
            byId.source.path === att.source.path
              ? byId
              : existingHostByPath.get(att.source.path);
          if (trusted === undefined) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Unrecognized host attachment "${att.filename}".`,
            });
          }
          let verifyHost:
            | { readonly confined?: { readonly allowedRoot: string; readonly filePath: string } }
            | undefined;
          if (att.disposition === "inline" && trusted.disposition !== "inline") {
            if (
              trusted.source.kind === "host_file" &&
              trusted.source.stagedAttachmentId !== undefined &&
              isAttachmentOwnedByThread(threadId, trusted.source.stagedAttachmentId) &&
              Option.isSome(serverConfig)
            ) {
              const stagedPath = resolveAttachmentPathById({
                attachmentsDir: serverConfig.value.attachmentsDir,
                attachmentId: trusted.source.stagedAttachmentId,
              });
              if (stagedPath !== null) {
                verifyHost = {
                  confined: {
                    allowedRoot: serverConfig.value.attachmentsDir,
                    filePath: stagedPath,
                  },
                };
              }
            }
            if (
              verifyHost === undefined &&
              trusted.source.kind === "host_file" &&
              Option.isSome(fileSystem) &&
              Option.isSome(pathService)
            ) {
              const validated = yield* validateHostFileInWorkspace(
                trusted.source.path,
                workspaceCwd,
                fileSystem.value,
                pathService.value,
                (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
                (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
              );
              verifyHost = {
                confined: {
                  allowedRoot: validated.workspaceRealRoot,
                  filePath: validated.realPath,
                },
              };
            }
          }
          const dupErr = pushUnique(yield* withClientDisposition(trusted, att, verifyHost));
          if (dupErr !== null) return yield* dupErr;
          continue;
        }
        if (att.source.kind === "inbox_part") {
          const key = `${att.source.account}\0${att.source.messageId}\0${att.source.part}`;
          const byId = existingById.get(att.id);
          const trusted =
            byId !== undefined &&
            byId.source.kind === "inbox_part" &&
            `${byId.source.account}\0${byId.source.messageId}\0${byId.source.part}` === key
              ? byId
              : existingInboxByKey.get(key);
          if (trusted !== undefined) {
            const stagedPath =
              trusted.source.kind === "inbox_part" &&
              trusted.source.stagedAttachmentId !== undefined &&
              isAttachmentOwnedByThread(threadId, trusted.source.stagedAttachmentId) &&
              Option.isSome(serverConfig)
                ? resolveAttachmentPathById({
                    attachmentsDir: serverConfig.value.attachmentsDir,
                    attachmentId: trusted.source.stagedAttachmentId,
                  })
                : null;
            let verifyInbox:
              | {
                  readonly confined?: { readonly allowedRoot: string; readonly filePath: string };
                  readonly bytes?: Uint8Array;
                }
              | undefined =
              stagedPath !== null && Option.isSome(serverConfig)
                ? {
                    confined: {
                      allowedRoot: serverConfig.value.attachmentsDir,
                      filePath: stagedPath,
                    },
                  }
                : undefined;
            if (
              verifyInbox === undefined &&
              att.disposition === "inline" &&
              trusted.disposition !== "inline" &&
              Option.isSome(inbox)
            ) {
              const extractedExisting = yield* inbox.value
                .attachmentBytes({
                  account: att.source.account,
                  messageId: att.source.messageId,
                  part: att.source.part,
                  maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new EmailRequestError({
                        reason: "invalid_attachment",
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
              verifyInbox = { bytes: extractedExisting.bytes };
            }
            const dupErr = pushUnique(yield* withClientDisposition(trusted, att, verifyInbox));
            if (dupErr !== null) return yield* dupErr;
            continue;
          }
          if (Option.isNone(inbox)) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: "Inbox access is unavailable for this attachment.",
            });
          }
          const extracted = yield* inbox.value
            .attachmentBytes({
              account: att.source.account,
              messageId: att.source.messageId,
              part: att.source.part,
              maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new EmailRequestError({
                    reason: "invalid_attachment",
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
          // Construct an explicit allowlisted source object (never spreading untrusted client
          // payload fields such as `stagedAttachmentId`).
          const cleanInboxBase: OrchestrationV2EmailAttachment = {
            id: att.id,
            filename: att.filename || extracted.filename || `attachment-${att.source.part}`,
            mimeType: extracted.contentType || att.mimeType,
            sizeBytes: extracted.bytes.byteLength,
            source: {
              kind: "inbox_part",
              account: att.source.account,
              messageId: att.source.messageId,
              part: att.source.part,
            },
          };
          const dupErr = pushUnique(
            yield* withClientDisposition(cleanInboxBase, att, { bytes: extracted.bytes }),
          );
          if (dupErr !== null) return yield* dupErr;
          continue;
        }
        if (Option.isNone(serverConfig) || Option.isNone(fileSystem)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Attachment storage is unavailable on this server.",
          });
        }
        const segment = parseThreadSegmentFromAttachmentId(att.source.attachmentId);
        if (segment !== null && segment === threadSegment) {
          const trustedUpload = existingUploadedByAttachmentId.get(att.source.attachmentId);
          if (trustedUpload === undefined) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Uploaded attachment "${att.filename}" does not belong to this draft.`,
            });
          }
          const existingPath = resolveAttachmentPathById({
            attachmentsDir: serverConfig.value.attachmentsDir,
            attachmentId: att.source.attachmentId,
          });
          if (!existingPath) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Uploaded attachment "${att.filename}" is no longer available.`,
            });
          }
          const stat = yield* fileSystem.value.stat(existingPath).pipe(
            Effect.mapError(
              (cause) =>
                new EmailRequestError({
                  reason: "invalid_attachment",
                  detail: `Uploaded attachment "${att.filename}" could not be read.`,
                  cause,
                }),
            ),
          );
          const dupErr = pushUnique(
            yield* withClientDisposition(
              {
                ...trustedUpload,
                sizeBytes: Number(stat.size),
              },
              att,
              {
                confined: {
                  allowedRoot: serverConfig.value.attachmentsDir,
                  filePath: existingPath,
                },
              },
            ),
          );
          if (dupErr !== null) return yield* dupErr;
          continue;
        }
        if (
          segment === PENDING_ATTACHMENT_THREAD_SEGMENT ||
          segment === SCRATCH_ATTACHMENT_THREAD_SEGMENT
        ) {
          const plan = planAttachmentClaim({
            attachmentsDir: serverConfig.value.attachmentsDir,
            threadId,
            attachmentId: att.source.attachmentId,
          });
          if (!plan.ok) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: plan.reason,
            });
          }
          const stat = yield* fileSystem.value.stat(plan.currentPath).pipe(
            Effect.mapError(
              (cause) =>
                new EmailRequestError({
                  reason: "invalid_attachment",
                  detail: `Uploaded attachment "${att.filename}" could not be found.`,
                  cause,
                }),
            ),
          );
          const measuredBytes = Number(stat.size);
          if (!Number.isFinite(measuredBytes) || measuredBytes < 1) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Uploaded attachment "${att.filename}" is empty.`,
            });
          }
          if (measuredBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Uploaded attachment "${att.filename}" exceeds 25 MiB.`,
            });
          }
          const claimedBase: OrchestrationV2EmailAttachment = {
            id: att.id,
            filename: att.filename,
            mimeType: att.mimeType,
            sizeBytes: measuredBytes,
            source: { kind: "uploaded", attachmentId: plan.finalId },
          };
          const dupErr = pushUnique(
            yield* withClientDisposition(claimedBase, att, {
              confined: {
                allowedRoot: serverConfig.value.attachmentsDir,
                filePath: plan.currentPath,
              },
            }),
          );
          if (dupErr !== null) return yield* dupErr;
          pendingClaims.push({
            filename: att.filename,
            currentPath: plan.currentPath,
            finalPath: plan.finalPath,
          });
          continue;
        }
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `Attachment "${att.filename}" does not belong to this thread.`,
        });
      }
      yield* validateAttachmentTotals(
        normalized,
        (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
      );
      const copiedPaths: Array<string> = [];
      if (pendingClaims.length > 0 && Option.isSome(fileSystem)) {
        const fs = fileSystem.value;
        yield* Effect.gen(function* () {
          for (const claim of pendingClaims) {
            yield* Effect.uninterruptible(
              fs.copyFile(claim.currentPath, claim.finalPath).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    copiedPaths.push(claim.finalPath);
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new EmailRequestError({
                      reason: "invalid_attachment",
                      detail: `Could not claim attachment "${claim.filename}".`,
                      cause,
                    }),
                ),
              ),
            );
          }
        }).pipe(Effect.tapError(() => cleanupStagedFiles(copiedPaths)));
      }
      return { attachments: normalized, claimedPaths: copiedPaths };
    },
  );

  const resolveAttachmentDiskTarget = Effect.fn("EmailAttachments.resolveAttachmentDiskTarget")(
    function* (
      threadId: ThreadId,
      att: OrchestrationV2EmailAttachment,
      workspaceCwd: string | null,
    ): Effect.fn.Return<
      { readonly allowedRoot: string; readonly filePath: string } | null,
      EmailRequestError
    > {
      if (att.source.kind === "uploaded") {
        if (Option.isNone(serverConfig) || Option.isNone(fileSystem)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Attachment storage is unavailable.",
          });
        }
        if (!isAttachmentOwnedByThread(threadId, att.source.attachmentId)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Attachment "${att.filename}" does not belong to this thread.`,
          });
        }
        const filePath = resolveAttachmentPathById({
          attachmentsDir: serverConfig.value.attachmentsDir,
          attachmentId: att.source.attachmentId,
        });
        if (!filePath) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Attachment "${att.filename}" could not be found.`,
          });
        }
        return { allowedRoot: serverConfig.value.attachmentsDir, filePath };
      }
      if (att.source.kind === "host_file") {
        if (Option.isNone(fileSystem)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Host filesystem access is unavailable.",
          });
        }
        if (att.source.stagedAttachmentId !== undefined && Option.isSome(serverConfig)) {
          if (!isAttachmentOwnedByThread(threadId, att.source.stagedAttachmentId)) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Staged attachment "${att.filename}" does not belong to this thread.`,
            });
          }
          const stagedPath = resolveAttachmentPathById({
            attachmentsDir: serverConfig.value.attachmentsDir,
            attachmentId: att.source.stagedAttachmentId,
          });
          if (!stagedPath) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Staged attachment "${att.filename}" could not be found.`,
            });
          }
          return { allowedRoot: serverConfig.value.attachmentsDir, filePath: stagedPath };
        }
        if (Option.isNone(pathService)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Host filesystem access is unavailable.",
          });
        }
        const validated = yield* validateHostFileInWorkspace(
          att.source.path,
          workspaceCwd,
          fileSystem.value,
          pathService.value,
          (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
          (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
        );
        return { allowedRoot: validated.workspaceRealRoot, filePath: validated.realPath };
      }
      if (
        att.source.stagedAttachmentId !== undefined &&
        Option.isSome(serverConfig) &&
        Option.isSome(fileSystem)
      ) {
        if (!isAttachmentOwnedByThread(threadId, att.source.stagedAttachmentId)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Staged attachment "${att.filename}" does not belong to this thread.`,
          });
        }
        const stagedPath = resolveAttachmentPathById({
          attachmentsDir: serverConfig.value.attachmentsDir,
          attachmentId: att.source.stagedAttachmentId,
        });
        if (stagedPath !== null) {
          const exists = yield* fileSystem.value
            .exists(stagedPath)
            .pipe(Effect.orElseSucceed(() => false));
          if (exists) {
            return { allowedRoot: serverConfig.value.attachmentsDir, filePath: stagedPath };
          }
        }
      }
      return null;
    },
  );

  const readAttachmentBytes = Effect.fn("EmailAttachments.readAttachmentBytes")(function* (
    threadId: ThreadId,
    att: OrchestrationV2EmailAttachment,
    workspaceCwd: string | null,
  ) {
    const diskTarget = yield* resolveAttachmentDiskTarget(threadId, att, workspaceCwd);
    if (diskTarget !== null) {
      const content = yield* Effect.tryPromise({
        try: () =>
          readConfinedFileBytes(
            diskTarget.allowedRoot,
            diskTarget.filePath,
            MAX_EMAIL_ATTACHMENT_BYTES,
            isLinux,
          ),
        catch: (cause) =>
          new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Could not read attachment "${att.filename}".`,
            cause,
          }),
      });
      return { contentType: att.mimeType, content };
    }
    if (att.source.kind !== "inbox_part" || Option.isNone(inbox)) {
      return yield* new EmailRequestError({
        reason: "invalid_attachment",
        detail: "Inbox access is unavailable for this attachment.",
      });
    }
    const extracted = yield* inbox.value
      .attachmentBytes({
        account: att.source.account,
        messageId: att.source.messageId,
        part: att.source.part,
        maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new EmailRequestError({
              reason: "invalid_attachment",
              detail: cause.message,
              cause,
            }),
        ),
      );
    return {
      contentType: att.mimeType || extracted.contentType,
      content: extracted.bytes,
    };
  });

  const readAttachmentRange = Effect.fn("EmailAttachments.readAttachmentRange")(function* (
    threadId: ThreadId,
    att: OrchestrationV2EmailAttachment,
    workspaceCwd: string | null,
    options: {
      readonly offset: number;
      readonly maxBytes: number;
      readonly includeImage: boolean;
    },
  ) {
    const diskTarget = yield* resolveAttachmentDiskTarget(threadId, att, workspaceCwd);
    if (diskTarget !== null) {
      const range = yield* Effect.tryPromise({
        try: () =>
          readConfinedFileRange(diskTarget.allowedRoot, diskTarget.filePath, options, isLinux),
        catch: (cause) =>
          new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Could not read attachment "${att.filename}".`,
            cause,
          }),
      });
      if ("outOfBounds" in range) {
        return {
          outOfBounds: true as const,
          totalBytes: range.totalBytes,
          contentType: att.mimeType,
        };
      }
      return {
        outOfBounds: false as const,
        contentType: range.fullImageMime ?? att.mimeType,
        totalBytes: range.totalBytes,
        slice: range.slice,
        fullImageMime: range.fullImageMime,
      };
    }
    const { contentType, content } = yield* readAttachmentBytes(threadId, att, workspaceCwd);
    const totalBytes = content.byteLength;
    if (options.offset < 0 || options.offset > totalBytes) {
      return { outOfBounds: true as const, totalBytes, contentType };
    }
    const detected =
      options.includeImage && options.offset === 0 && totalBytes <= MAX_MCP_EMAIL_IMAGE_BYTES
        ? validateRasterImage(content)
        : null;
    if (detected !== null) {
      return {
        outOfBounds: false as const,
        contentType: detected,
        totalBytes,
        slice: content,
        fullImageMime: detected,
      };
    }
    return {
      outOfBounds: false as const,
      contentType,
      totalBytes,
      slice: content.subarray(
        options.offset,
        Math.min(totalBytes, options.offset + options.maxBytes),
      ),
      fullImageMime: null,
    };
  });

  const resolveAttachmentsForSend = Effect.fn("EmailAttachments.resolveAttachmentsForSend")(
    function* (
      threadId: ThreadId,
      attachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
      workspaceCwd: string | null,
    ) {
      if (attachments.length === 0) return [];
      if (attachments.length > MAX_EMAIL_ATTACHMENTS) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed.`,
        });
      }
      const resolved: Array<Mailer.ResolvedEmailAttachment> = [];
      let totalBytes = 0;
      for (const att of attachments) {
        const { contentType, content } = yield* readAttachmentBytes(threadId, att, workspaceCwd);
        if (content.byteLength < 1) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Attachment "${att.filename}" is empty.`,
          });
        }
        if (content.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Attachment "${att.filename}" exceeds 25 MiB.`,
          });
        }
        totalBytes += content.byteLength;
        if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Total attachment size exceeds 25 MiB.",
          });
        }
        resolved.push({
          id: att.id,
          filename: att.filename,
          contentType,
          content,
          ...(att.disposition === undefined ? {} : { disposition: att.disposition }),
          ...(att.disposition === "inline"
            ? { cid: att.contentId ?? formatInlineCid(att.id) }
            : {}),
        });
      }
      return resolved;
    },
  );

  return {
    cleanupStagedFiles,
    reclaimRemovedDraftAttachments,
    resolveAgentAttachments,
    normalizeClientAttachments,
    readAttachmentBytes,
    readAttachmentRange,
    resolveAttachmentsForSend,
  };
}
