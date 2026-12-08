import * as NodeOS from "node:os";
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
import { detectRasterImageMime } from "./remoteEmailImages.ts";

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
      return { realPath, statBytes };
    },
  );

  const cleanupStagedFiles = (paths: ReadonlyArray<string>) =>
    Option.isNone(fileSystem) || paths.length === 0
      ? Effect.void
      : Effect.forEach(paths, (targetPath) =>
          fileSystem.value.remove(targetPath).pipe(Effect.ignore),
        ).pipe(Effect.asVoid);

  const reclaimRemovedDraftAttachments = Effect.fnUntraced(function* (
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
      if (id !== null) retainedOwnedIds.add(id);
    }
    const seenReclaimIds = new Set<string>();
    const pathsToRemove: Array<string> = [];
    for (const att of previousAttachments) {
      const id = ownedDraftAttachmentId(att);
      if (id === null || retainedOwnedIds.has(id) || seenReclaimIds.has(id)) continue;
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
        const { realPath } = yield* validateHostFileInWorkspace(
          input.path,
          workspaceCwd,
          fs,
          pathMod,
          (detail) => mcpFailure("capability_denied", detail),
          (detail) => mcpFailure("invalid_request", detail),
        );
        const bytes = yield* fs
          .readFile(realPath)
          .pipe(
            Effect.mapError(() =>
              mcpFailure("invalid_request", `Could not read attachment "${input.path}".`),
            ),
          );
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
        const detectedImageMime = detectRasterImageMime(bytes);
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
        const detectedImageMime = detectRasterImageMime(extracted.bytes);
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
      const candidateId = createAttachmentId(threadId, attachmentFileExtension(filename));
      if (candidateId === null) return undefined;
      const targetPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachment: {
          type: "file",
          id: candidateId,
          name: filename,
          mimeType,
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
          ? { disposition: "inline" as const, contentId: `${item.id}@t3code.inline` }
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
      const pushUnique = (resolved: OrchestrationV2EmailAttachment) => {
        if (seenAttachmentIds.has(resolved.id)) {
          return new EmailRequestError({
            reason: "invalid_attachment",
            detail: `Duplicate attachment ID "${resolved.id}".`,
          });
        }
        seenAttachmentIds.add(resolved.id);
        normalized.push(resolved);
        return null;
      };
      const pendingClaims: Array<{
        readonly filename: string;
        readonly currentPath: string;
        readonly finalPath: string;
      }> = [];
      const formatInlineCid = (id: string) => {
        const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
        return `${safe.length > 0 ? safe : "inline"}@t3code.inline`;
      };
      const sniffInlineRasterMime = (filePath: string, filename: string) =>
        Option.isNone(fileSystem)
          ? Effect.succeed(null)
          : fileSystem.value.readFile(filePath).pipe(
              Effect.map((bytes) => detectRasterImageMime(bytes)),
              Effect.mapError(
                (cause) =>
                  new EmailRequestError({
                    reason: "invalid_attachment",
                    detail: `Uploaded attachment "${filename}" could not be read.`,
                    cause,
                  }),
              ),
            );
      const withClientDisposition = Effect.fn("emailAttachments.withClientDisposition")(function* (
        base: OrchestrationV2EmailAttachment,
        requested: OrchestrationV2EmailAttachment,
        verifyPath?: string,
      ) {
        if (requested.disposition === "inline") {
          let effectiveMime = base.mimeType;
          if (verifyPath !== undefined && base.disposition !== "inline") {
            const detected = yield* sniffInlineRasterMime(verifyPath, base.filename);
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
          const dupErr = pushUnique(yield* withClientDisposition(trusted, att));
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
            const dupErr = pushUnique(yield* withClientDisposition(trusted, att));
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
          const dupErr = pushUnique(
            yield* withClientDisposition(
              {
                ...att,
                mimeType: extracted.contentType || att.mimeType,
                sizeBytes: extracted.bytes.byteLength,
              },
              att,
            ),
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
          const { disposition: _reqDisp, contentId: _reqCid, ...attMeta } = att;
          const claimedBase: OrchestrationV2EmailAttachment = {
            ...attMeta,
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

  const readAttachmentBytes = Effect.fn("EmailAttachments.readAttachmentBytes")(function* (
    att: OrchestrationV2EmailAttachment,
    workspaceCwd: string | null,
  ) {
    if (att.source.kind === "uploaded") {
      if (Option.isNone(serverConfig) || Option.isNone(fileSystem)) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: "Attachment storage is unavailable.",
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
      const content = yield* fileSystem.value.readFile(filePath).pipe(
        Effect.mapError(
          (cause) =>
            new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Could not read attachment "${att.filename}".`,
              cause,
            }),
        ),
      );
      return { contentType: att.mimeType, content };
    }
    if (att.source.kind === "host_file") {
      if (Option.isNone(fileSystem)) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: "Host filesystem access is unavailable.",
        });
      }
      let readPath: string;
      if (att.source.stagedAttachmentId !== undefined && Option.isSome(serverConfig)) {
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
        readPath = stagedPath;
      } else {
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
        readPath = validated.realPath;
      }
      const content = yield* fileSystem.value.readFile(readPath).pipe(
        Effect.mapError(
          (cause) =>
            new EmailRequestError({
              reason: "invalid_attachment",
              detail: `Could not read attachment "${att.filename}".`,
              cause,
            }),
        ),
      );
      return { contentType: att.mimeType, content };
    }
    if (
      att.source.stagedAttachmentId !== undefined &&
      Option.isSome(serverConfig) &&
      Option.isSome(fileSystem)
    ) {
      const stagedPath = resolveAttachmentPathById({
        attachmentsDir: serverConfig.value.attachmentsDir,
        attachmentId: att.source.stagedAttachmentId,
      });
      if (stagedPath !== null) {
        const stagedContent = yield* fileSystem.value.readFile(stagedPath).pipe(Effect.option);
        if (Option.isSome(stagedContent)) {
          return { contentType: att.mimeType, content: stagedContent.value };
        }
      }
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
    return {
      contentType: att.mimeType || extracted.contentType,
      content: extracted.bytes,
    };
  });

  const resolveAttachmentsForSend = Effect.fn("EmailAttachments.resolveAttachmentsForSend")(
    function* (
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
        const { contentType, content } = yield* readAttachmentBytes(att, workspaceCwd);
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
          ...(att.contentId === undefined ? {} : { cid: att.contentId }),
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
    resolveAttachmentsForSend,
  };
}
