// @effect-diagnostics nodeBuiltinImport:off -- Bounded regular-file reads require O_NOFOLLOW file descriptors and range I/O.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import {
  EmailRequestError,
  OrchestratorMcpFailure,
  type OrchestrationV2EmailAttachment,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpEmailAttachmentInput,
  type ThreadId,
} from "@t3tools/contracts";
import { emailAttachmentHeader, isInlineImageMimeType } from "@t3tools/shared/emailText";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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
  validateRasterImageBytes,
  visionImageMime,
  MAX_MCP_EMAIL_IMAGE_BYTES,
  type SupportedMcpImageMimeType,
} from "./emailVision.ts";

/** Generates a collision-free, ASCII-safe Content-ID scoped to both logical and staged identity. */
function formatInlineCid(id: string, uniqueScope?: string): string {
  const material = uniqueScope ? `${id}\0${uniqueScope}` : id;
  const digest = NodeCrypto.createHash("sha256").update(material).digest("hex").slice(0, 24);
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

const REGULAR_FILE_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0) |
  (typeof NodeFS.constants.O_NONBLOCK === "number" ? NodeFS.constants.O_NONBLOCK : 0);

/** Opens a validated file path without following a final symlink and confirms it is a regular file. */
async function openRegularFile(filePath: string): Promise<NodeFSP.FileHandle> {
  const handle = await NodeFSP.open(filePath, REGULAR_FILE_OPEN_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Target is not a regular file.");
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

/** Reads a regular file within size bounds and validates it as a structurally complete raster image. */
async function validateRegularFileInlineRasterMime(
  filePath: string,
  maxBytes: number,
): Promise<SupportedMcpImageMimeType | null> {
  const bytes = await readRegularFileBytes(filePath, maxBytes);
  return validateRasterImageBytes(bytes, maxBytes);
}

/** Opens a regular file, enforces size bounds on the handle, and reads its bytes. */
async function readRegularFileBytes(
  filePath: string,
  maxBytes: number,
  expected?: { readonly dev: bigint; readonly ino: bigint },
): Promise<Uint8Array> {
  const handle = await openRegularFile(filePath);
  try {
    if (expected) {
      const opened = await handle.stat({ bigint: true });
      if (
        opened.dev !== expected.dev ||
        opened.ino !== expected.ino ||
        (await NodeFSP.realpath(filePath)) !== filePath
      ) {
        throw new Error("Workspace file changed during attachment validation.");
      }
    }
    const stat = await handle.stat();
    if (stat.size < 1 || stat.size > maxBytes) {
      throw new Error(`File size (${stat.size} bytes) is out of bounds.`);
    }
    return await readFromHandle(handle, 0, stat.size);
  } finally {
    await handle.close();
  }
}

interface RegularFileRangeReadResult {
  readonly contentVersion: string;
  readonly totalBytes: number;
  readonly slice: Uint8Array;
  readonly fullImageMime: SupportedMcpImageMimeType | null;
}

/**
 * Opens a regular file once, checks `offset` against `fstat().size`, and reads only the requested
 * byte range (or the full ≤4 MiB raster image at offset 0 when `includeImage` is enabled).
 */
async function readRegularFileRange(
  filePath: string,
  options: {
    readonly offset: number;
    readonly maxBytes: number;
    readonly includeImage: boolean;
  },
): Promise<
  RegularFileRangeReadResult | { readonly outOfBounds: true; readonly totalBytes: number }
> {
  const handle = await openRegularFile(filePath);
  try {
    const stat = await handle.stat();
    const totalBytes = stat.size;
    // Pin continuations to the opened file without rereading the entire attachment per chunk.
    const contentVersion = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([filePath, stat.dev, stat.ino, stat.ctimeMs, totalBytes]))
      .digest("base64url");
    if (options.offset < 0 || options.offset > totalBytes) {
      return { outOfBounds: true, totalBytes };
    }
    if (totalBytes === 0 || options.offset === totalBytes) {
      return { contentVersion, totalBytes, slice: new Uint8Array(0), fullImageMime: null };
    }

    if (
      options.includeImage &&
      options.offset === 0 &&
      totalBytes >= 12 &&
      totalBytes <= MAX_MCP_EMAIL_IMAGE_BYTES
    ) {
      const head = await readFromHandle(handle, 0, 12);
      const detected = detectRasterImageMime(head);
      if (detected !== null) {
        const rest = await readFromHandle(handle, 12, totalBytes - 12);
        const full = new Uint8Array(head.byteLength + rest.byteLength);
        full.set(head, 0);
        full.set(rest, head.byteLength);
        if (visionImageMime(full) !== null)
          return { contentVersion, totalBytes, slice: full, fullImageMime: detected };
      }
    }

    const toRead = Math.min(totalBytes - options.offset, options.maxBytes);
    const slice = await readFromHandle(handle, options.offset, toRead);
    return { contentVersion, totalBytes, slice, fullImageMime: null };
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

const isEmailRequestError = Schema.is(EmailRequestError);

const ownedDraftAttachmentId = (att: OrchestrationV2EmailAttachment): string | null => {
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
  ...(item.retainedAttachments ?? []),
];

export const validateAttachmentTotals = <E>(
  attachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
  onError: (detail: string) => E,
  existing: ReadonlyArray<OrchestrationV2EmailAttachment> = [],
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
  // Reserve four full batches for conflict recovery. Never evict versions or block restoring them.
  const owned = new Map<string, number>();
  for (const att of existing) {
    const id = ownedDraftAttachmentId(att);
    if (id !== null) owned.set(id, att.sizeBytes);
  }
  const previousCount = owned.size;
  for (const att of attachments) {
    const id = ownedDraftAttachmentId(att);
    if (id !== null) owned.set(id, att.sizeBytes);
  }
  if (
    owned.size > previousCount &&
    (owned.size > MAX_EMAIL_ATTACHMENTS * 4 ||
      Array.from(owned.values()).reduce((sum, bytes) => sum + bytes, 0) >
        MAX_EMAIL_ATTACHMENT_BYTES * 4)
  ) {
    return Effect.fail(
      onError("Draft recovery storage is full. Start a new draft to add more attachments."),
    );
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
}

/**
 * Encapsulates host-file workspace confinement, staging, client upload claiming,
 * send-time attachment resolution, and terminal blob reclamation for email drafts.
 */
export function makeEmailAttachmentOps(deps: EmailAttachmentOpsDeps) {
  const { random, inbox, serverConfig, fileSystem, pathService, serverSettings } = deps;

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
      if (settings === null) return true;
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
      if (Option.isNone(stat.ino))
        return yield* Effect.fail(onDenied("Cannot verify attachment file identity."));
      return { realPath, dev: stat.dev, ino: stat.ino.value };
    },
  );

  const isAttachmentOwnedByThread = (threadId: ThreadId, attachmentId: string): boolean => {
    const segment = parseThreadSegmentFromAttachmentId(attachmentId);
    return segment !== null && segment === toSafeThreadAttachmentSegment(threadId);
  };

  const cleanupStagedFiles = (paths: ReadonlyArray<string>, owner?: EmailRequestItem) => {
    if (Option.isNone(fileSystem) || paths.length === 0) return Effect.void;
    const unclaimed = new Set(paths);
    if (owner) {
      if (Option.isNone(serverConfig)) return Effect.void;
      for (const attachment of cardOwnedAttachments(owner)) {
        const attachmentId = ownedDraftAttachmentId(attachment);
        if (!attachmentId) continue;
        const path = resolveAttachmentPathById({
          attachmentsDir: serverConfig.value.attachmentsDir,
          attachmentId,
        });
        if (path) unclaimed.delete(path);
      }
    }
    return Effect.forEach(unclaimed, (path) => fileSystem.value.remove(path).pipe(Effect.ignore), {
      discard: true,
    });
  };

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
        const verified = yield* validateHostFileInWorkspace(
          input.path,
          workspaceCwd,
          fs,
          pathMod,
          (detail) => mcpFailure("capability_denied", detail),
          (detail) => mcpFailure("invalid_request", detail),
        );
        const { realPath } = verified;
        const bytes = yield* Effect.tryPromise({
          try: () => readRegularFileBytes(realPath, MAX_EMAIL_ATTACHMENT_BYTES, verified),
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
        const filename =
          emailAttachmentHeader(input.filename ?? pathMod.basename(realPath)) || "attachment";
        const detectedImageMime = inline
          ? validateRasterImageBytes(bytes, MAX_EMAIL_ATTACHMENT_BYTES)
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
        const filename =
          emailAttachmentHeader(input.filename ?? extracted.filename ?? "") ||
          `attachment-${input.part}`;
        const detectedImageMime = inline
          ? validateRasterImageBytes(extracted.bytes, MAX_EMAIL_ATTACHMENT_BYTES)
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
          mimeType:
            detectedImageMime ??
            (emailAttachmentHeader(extracted.contentType) || inferMimeType(filename)),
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
        return yield* mcpFailure("orchestration_error", "Attachment storage is unavailable.");
      }
      const detectedImageMime = detectRasterImageMime(bytes);
      const rawExt =
        (detectedImageMime ? rasterExtensionForMime(detectedImageMime) : null) ??
        attachmentFileExtension(filename);
      const normalizedExt = rawExt.replace(/^\.+/, "").toLowerCase() || "bin";
      const candidateId = createAttachmentId(threadId, normalizedExt);
      if (candidateId === null)
        return yield* mcpFailure("invalid_request", "Invalid attachment ID.");
      const targetPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachment: {
          type: "file",
          id: candidateId,
          name: `staged.${normalizedExt}`,
          mimeType: detectedImageMime ?? mimeType,
          sizeBytes: bytes.byteLength,
        },
      });
      if (targetPath === null)
        return yield* mcpFailure("invalid_request", "Invalid attachment path.");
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
          ? {
              disposition: "inline" as const,
              contentId: formatInlineCid(item.id, stagedAttachmentId),
            }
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
              stagedAttachmentId,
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
              stagedAttachmentId,
            },
          });
        }
      }
    }).pipe(Effect.tapError(() => cleanupStagedFiles(stagedPaths)));

    yield* stageAll;
    return { attachments, stagedPaths };
  });

  const resolveAttachmentDiskPath = Effect.fn("EmailAttachments.resolveAttachmentDiskPath")(
    function* (threadId: ThreadId, att: OrchestrationV2EmailAttachment) {
      const id = ownedDraftAttachmentId(att);
      const filePath =
        id !== null && isAttachmentOwnedByThread(threadId, id) && Option.isSome(serverConfig)
          ? resolveAttachmentPathById({
              attachmentsDir: serverConfig.value.attachmentsDir,
              attachmentId: id,
            })
          : null;
      if (filePath === null) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `No staged copy of "${att.filename}" is available. Remove and reattach it.`,
        });
      }
      return filePath;
    },
  );

  const normalizeClientAttachments = Effect.fn("EmailAttachments.normalizeClientAttachments")(
    function* (
      threadId: ThreadId,
      existing: ReadonlyArray<OrchestrationV2EmailAttachment>,
      incoming: ReadonlyArray<OrchestrationV2EmailAttachment>,
      mode: "save" | "send" | "discard",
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
      const trustedVersion = (requested: OrchestrationV2EmailAttachment) => {
        const source = requested.source;
        const storageId = ownedDraftAttachmentId(requested);
        let match: OrchestrationV2EmailAttachment | undefined;
        for (const candidate of existing) {
          const other = candidate.source;
          if (candidate.id !== requested.id || source.kind !== other.kind) continue;
          if (
            source.kind === "host_file" &&
            other.kind === "host_file" &&
            source.path !== other.path
          )
            continue;
          if (
            source.kind === "inbox_part" &&
            other.kind === "inbox_part" &&
            (source.account !== other.account ||
              source.messageId !== other.messageId ||
              source.part !== other.part)
          )
            continue;
          const id = ownedDraftAttachmentId(candidate);
          if (storageId !== null && id !== storageId) continue;
          if (match && ownedDraftAttachmentId(match) !== id) {
            return new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Ambiguous attachment version for "${requested.filename}".`,
            });
          }
          match ??= candidate;
        }
        return match;
      };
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
      const newInboxParts: Array<OrchestratorMcpEmailAttachmentInput> = [];
      const pendingClaims: Array<{
        readonly filename: string;
        readonly currentPath: string;
        readonly finalPath: string;
      }> = [];
      const validateInlineRasterMime = (filePath: string, filename: string) =>
        Effect.tryPromise({
          try: () => validateRegularFileInlineRasterMime(filePath, MAX_EMAIL_ATTACHMENT_BYTES),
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
        filePath: string,
      ) {
        if (requested.disposition === "inline") {
          let effectiveMime = base.mimeType;
          if (base.disposition !== "inline") {
            const detected = yield* validateInlineRasterMime(filePath, base.filename);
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
            contentId:
              base.contentId ?? formatInlineCid(base.id, ownedDraftAttachmentId(base) ?? undefined),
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
        const trusted = trustedVersion(att);
        if (isEmailRequestError(trusted)) return yield* trusted;
        if (att.source.kind !== "uploaded") {
          if (trusted !== undefined) {
            const path = yield* resolveAttachmentDiskPath(threadId, trusted);
            const dupErr = pushUnique(yield* withClientDisposition(trusted, att, path));
            if (dupErr !== null) return yield* dupErr;
            continue;
          }
          // Only an edit may import new mailbox bytes. Send must use a snapshot already on the card.
          if (
            att.source.kind !== "inbox_part" ||
            mode === "send" ||
            existing.some((other) => other.id === att.id)
          ) {
            return yield* new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Unrecognized attachment version for "${att.filename}".`,
            });
          }
          newInboxParts.push({
            id: att.id,
            inboxMessage: { account: att.source.account, messageId: att.source.messageId },
            part: att.source.part,
            filename: att.filename,
            inline: att.disposition === "inline",
          });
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
          const trustedUpload = trusted;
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
              existingPath,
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
            yield* withClientDisposition(claimedBase, att, plan.currentPath),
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
      const copiedPaths: Array<string> = [];
      if (newInboxParts.length > 0) {
        const staged = yield* resolveAgentAttachments(
          threadId,
          normalized,
          newInboxParts,
          null,
        ).pipe(
          Effect.mapError(
            (error) =>
              new EmailRequestError({ reason: "invalid_attachment", detail: error.message }),
          ),
        );
        copiedPaths.push(...staged.stagedPaths);
        const order = new Map(incoming.map((item, index) => [item.id, index]));
        normalized.push(...staged.attachments);
        normalized.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      }
      yield* validateAttachmentTotals(
        normalized,
        (detail) => new EmailRequestError({ reason: "invalid_attachment", detail }),
        existing,
      ).pipe(Effect.tapError(() => cleanupStagedFiles(copiedPaths)));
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

  const readAttachmentBytes = Effect.fn("EmailAttachments.readAttachmentBytes")(function* (
    threadId: ThreadId,
    att: OrchestrationV2EmailAttachment,
  ) {
    const diskPath = yield* resolveAttachmentDiskPath(threadId, att);
    const content = yield* Effect.tryPromise({
      try: () => readRegularFileBytes(diskPath, MAX_EMAIL_ATTACHMENT_BYTES),
      catch: (cause) =>
        new EmailRequestError({
          reason: "invalid_attachment",
          detail: `Could not read attachment "${att.filename}".`,
          cause,
        }),
    });
    return { contentType: att.mimeType, content };
  });

  const readAttachmentRange = Effect.fn("EmailAttachments.readAttachmentRange")(function* (
    threadId: ThreadId,
    att: OrchestrationV2EmailAttachment,
    options: {
      readonly offset: number;
      readonly maxBytes: number;
      readonly includeImage: boolean;
    },
  ) {
    const diskPath = yield* resolveAttachmentDiskPath(threadId, att);
    const range = yield* Effect.tryPromise({
      try: () => readRegularFileRange(diskPath, options),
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
      ...range,
    };
  });

  const resolveAttachmentsForSend = Effect.fn("EmailAttachments.resolveAttachmentsForSend")(
    function* (threadId: ThreadId, attachments: ReadonlyArray<OrchestrationV2EmailAttachment>) {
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
        const { contentType, content } = yield* readAttachmentBytes(threadId, att);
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
            ? {
                cid:
                  att.contentId ??
                  formatInlineCid(att.id, ownedDraftAttachmentId(att) ?? undefined),
              }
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
