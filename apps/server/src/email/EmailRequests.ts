// An agent drafts an email into a collaborative composer mounted above the chat input;
// both the user and agent can read and edit it (with conflict protection so the agent
// never overwrites unread user edits), and the server sends it as HTML when the user
// presses Send. The agent never holds mail credentials.
import * as NodeOS from "node:os";
import {
  CommandId,
  EmailRequestError,
  MessageId,
  OrchestratorMcpFailure,
  TurnItemId,
  type EmailInboxSearchRpcInput,
  type EmailInboxSearchRpcResult,
  type EmailMessageRef,
  type EmailRequestAnswerInput,
  type EmailRequestUpdateDraftInput,
  type EmailRequestUpdateDraftResult,
  type EmailResolveReplyInput,
  type EmailResolveReplyResult,
  type OrchestrationV2EmailAccount,
  type OrchestrationV2EmailAttachment,
  type OrchestrationV2EmailDraft,
  type OrchestrationV2EmailEditedField,
  type OrchestrationV2Notification,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpComposeEmailInput,
  type OrchestratorMcpComposeEmailResult,
  type OrchestratorMcpEditEmailDraftInput,
  type OrchestratorMcpEditEmailDraftResult,
  type OrchestratorMcpEmailAttachmentInput,
  type OrchestratorMcpEmailDraftView,
  type OrchestratorMcpReadEmailDraftInput,
  type OrchestratorMcpReadEmailDraftResult,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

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
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { findAercAccount } from "./aercAccounts.ts";
import { deriveReplyFields, extractEmailAddress } from "./emailReply.ts";
import * as Mailer from "./Mailer.ts";
import * as MailInbox from "./MailInbox.ts";

type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

/** The notification that tells the agent how its draft ended. */
type EmailRequestWake = {
  readonly messageId: MessageId;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
};

const MAX_EMAIL_ATTACHMENTS = 20;
const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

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

const normalizeDraft = (draft: OrchestrationV2EmailDraft) => ({
  account: draft.account,
  to: draft.to,
  cc: draft.cc,
  bcc: draft.bcc,
  subject: draft.subject,
  body: draft.body,
  inReplyTo: draft.inReplyTo ?? null,
  references: draft.references ?? [],
  replyTo: draft.replyTo ?? null,
  attachments: draft.attachments ?? [],
});

const draftsEqual = (left: OrchestrationV2EmailDraft, right: OrchestrationV2EmailDraft): boolean =>
  JSON.stringify(normalizeDraft(left)) === JSON.stringify(normalizeDraft(right));

const diffDraftFields = (
  baseline: OrchestrationV2EmailDraft,
  current: OrchestrationV2EmailDraft,
): Array<OrchestrationV2EmailEditedField> => {
  const left = normalizeDraft(baseline);
  const right = normalizeDraft(current);
  const fields: Array<OrchestrationV2EmailEditedField> = [];
  if (left.account !== right.account) fields.push("from");
  if (JSON.stringify(left.to) !== JSON.stringify(right.to)) fields.push("to");
  if (JSON.stringify(left.cc) !== JSON.stringify(right.cc)) fields.push("cc");
  if (JSON.stringify(left.bcc) !== JSON.stringify(right.bcc)) fields.push("bcc");
  if (left.subject !== right.subject) fields.push("subject");
  if (left.body !== right.body) fields.push("body");
  if (
    JSON.stringify([left.replyTo, left.inReplyTo, left.references]) !==
    JSON.stringify([right.replyTo, right.inReplyTo, right.references])
  ) {
    fields.push("replyTo");
  }
  if (JSON.stringify(left.attachments) !== JSON.stringify(right.attachments)) {
    fields.push("attachments");
  }
  return fields;
};

const toDraftView = (
  draft: OrchestrationV2EmailDraft,
  accounts: ReadonlyArray<OrchestrationV2EmailAccount>,
): OrchestratorMcpEmailDraftView => ({
  from: findAercAccount(accounts, draft.account)?.from ?? draft.account,
  account: draft.account,
  to: [...draft.to],
  cc: [...draft.cc],
  bcc: [...draft.bcc],
  subject: draft.subject,
  body: draft.body,
  ...(draft.replyTo === undefined ? {} : { replyTo: draft.replyTo }),
  attachments: (draft.attachments ?? []).map((att) => ({
    id: att.id,
    filename: att.filename,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
  })),
});

export class EmailRequests extends Context.Service<
  EmailRequests,
  {
    /**
     * Shows the draft in the calling thread's composer and returns at once. A retry with
     * the same clientRequestId and MCP credential returns the draft's current outcome.
     */
    readonly draft: (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly requestNamespace: string;
      readonly request: OrchestratorMcpComposeEmailInput;
    }) => Effect.Effect<OrchestratorMcpComposeEmailResult, OrchestratorMcpFailure>;
    readonly readDraft: (input: {
      readonly threadId: ThreadId;
      readonly requestNamespace: string;
      readonly request: OrchestratorMcpReadEmailDraftInput;
    }) => Effect.Effect<OrchestratorMcpReadEmailDraftResult, OrchestratorMcpFailure>;
    readonly editDraft: (input: {
      readonly threadId: ThreadId;
      readonly requestNamespace: string;
      readonly request: OrchestratorMcpEditEmailDraftInput;
    }) => Effect.Effect<OrchestratorMcpEditEmailDraftResult, OrchestratorMcpFailure>;
    readonly updateDraft: (
      input: EmailRequestUpdateDraftInput,
    ) => Effect.Effect<EmailRequestUpdateDraftResult, EmailRequestError>;
    readonly answer: (input: EmailRequestAnswerInput) => Effect.Effect<void, EmailRequestError>;
    readonly searchInbox: (
      input: EmailInboxSearchRpcInput,
    ) => Effect.Effect<EmailInboxSearchRpcResult, EmailRequestError>;
    readonly resolveReply: (
      input: EmailResolveReplyInput,
    ) => Effect.Effect<EmailResolveReplyResult, EmailRequestError>;
  }
>()("t3/email/EmailRequests") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : "unknown error");

/**
 * Turn item ids are global; scope the key to this thread and provider session,
 * since a later session may reuse it.
 */
const cardId = (threadId: ThreadId, requestNamespace: string, key: string) =>
  TurnItemId.make(
    `turn-item:email-request:${encodeURIComponent(threadId)}:${encodeURIComponent(requestNamespace)}:${encodeURIComponent(key)}`,
  );

const pendingResult = (
  turnItemId: TurnItemId,
  revision: number,
): OrchestratorMcpComposeEmailResult => ({
  status: "pending",
  turnItemId,
  revision,
});

const resultOf = (card: EmailRequestItem): OrchestratorMcpComposeEmailResult => {
  switch (card.emailStatus) {
    case "pending":
      return pendingResult(card.id, card.draftRevision ?? 1);
    case "sent":
      return {
        status: "sent",
        turnItemId: card.id,
        message: "Email sent.",
        from: findAercAccount(card.accounts, card.draft.account)?.from ?? card.draft.account,
        to: card.draft.to,
        cc: card.draft.cc,
        bcc: card.draft.bcc,
        subject: card.draft.subject,
        edited: card.edited ?? [],
      };
    case "discarded":
    case "cancelled":
      return { status: card.emailStatus, turnItemId: card.id };
  }
};

const draftSubject = (draft: OrchestrationV2EmailDraft) => draft.subject.trim() || "(no subject)";

/**
 * The notification an answer sends the agent: what the user sent or discarded,
 * never mail credentials. The agent can call `read_email_draft` to inspect full text/edits.
 */
const outcomeNotice = (
  outcome:
    | {
        readonly status: "sent";
        readonly turnItemId: TurnItemId;
        readonly from: string;
        readonly draft: OrchestrationV2EmailDraft;
        readonly edited: ReadonlyArray<OrchestrationV2EmailEditedField>;
      }
    | {
        readonly status: "discarded";
        readonly turnItemId: TurnItemId;
        readonly draft: OrchestrationV2EmailDraft;
        readonly edited: ReadonlyArray<OrchestrationV2EmailEditedField>;
      },
): Omit<EmailRequestWake, "messageId"> => {
  const subject = draftSubject(outcome.draft);
  if (outcome.status === "discarded") {
    const parts = [
      `The user discarded the email draft "${subject}" (${outcome.turnItemId}).`,
      ...(outcome.edited.length > 0
        ? [
            `Edited fields before discarding: ${outcome.edited.join(", ")}. Call read_email_draft with turnItemId "${outcome.turnItemId}" if you need to inspect their edits.`,
          ]
        : []),
      "Do not draft or send it again unless the user asks.",
    ];
    return {
      text: parts.join(" "),
      notification: {
        source: { kind: "background_task" },
        outcome: "cancelled",
        summary: `Discarded “${subject}”`,
      },
    };
  }
  const attachmentCount = outcome.draft.attachments?.length ?? 0;
  const parts = [
    `The user sent the email "${subject}" (${outcome.turnItemId}) from ${outcome.from}${
      outcome.draft.to.length > 0 ? ` to ${outcome.draft.to.join(", ")}` : ""
    }.`,
    ...(outcome.draft.cc.length > 0 ? [`Cc: ${outcome.draft.cc.join(", ")}.`] : []),
    ...(outcome.draft.bcc.length > 0 ? [`Bcc: ${outcome.draft.bcc.join(", ")}.`] : []),
    ...(attachmentCount > 0
      ? [`Attachments: ${attachmentCount} ${attachmentCount === 1 ? "file" : "files"}.`]
      : []),
    ...(outcome.edited.length > 0
      ? [
          `Edited fields before sending: ${outcome.edited.join(", ")}. Call read_email_draft with turnItemId "${outcome.turnItemId}" if you need to inspect the final sent text.`,
        ]
      : []),
  ];
  return {
    text: parts.join(" "),
    notification: {
      source: { kind: "background_task" },
      outcome: "completed",
      summary: `Sent “${subject}”`,
    },
  };
};

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const mailer = yield* Mailer.Mailer;
  const random = yield* SecureRandom.SecureRandom;
  const inbox = yield* Effect.serviceOption(MailInbox.MailInbox);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const resolveWorkspaceCwd = Effect.fn("EmailRequests.resolveWorkspaceCwd")(function* (thread: {
    readonly worktreePath: string | null;
    readonly projectId: ProjectId;
  }) {
    if (thread.worktreePath !== null) return thread.worktreePath;
    if (Option.isNone(projectStore)) return null;
    const project = yield* projectStore.value
      .get(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : null;
  });

  const isPathInside = (pathMod: Path.Path, candidate: string, parent: string): boolean => {
    const rel = pathMod.relative(pathMod.resolve(parent), pathMod.resolve(candidate));
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel))
    );
  };

  const expandHomePath = (pathMod: Path.Path, rawPath: string): string => {
    const home = NodeOS.homedir();
    if (rawPath === "~") return home;
    if (rawPath.startsWith("~/")) return pathMod.join(home, rawPath.slice(2));
    return rawPath;
  };

  const isBlockedCredentialPath = Effect.fn("EmailRequests.isBlockedCredentialPath")(function* (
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

  const validateHostFileInWorkspace = Effect.fn("EmailRequests.validateHostFileInWorkspace")(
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

  // One mutation/send/discard per card at a time; the next one rereads the card after it.
  const sending = new Map<string, Deferred.Deferred<void>>();
  const exclusive = Effect.fn("EmailRequests.exclusive")(function* <A, E>(
    turnItemId: string,
    effect: Effect.Effect<A, E>,
  ) {
    let earlier = sending.get(turnItemId);
    while (earlier !== undefined) {
      yield* Deferred.await(earlier);
      earlier = sending.get(turnItemId);
    }
    const done = yield* Deferred.make<void>();
    sending.set(turnItemId, done);
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          sending.delete(turnItemId);
          return Deferred.succeed(done, undefined);
        }),
      ),
    );
  });

  // Per-caller read receipts (`${turnItemId}\0${requestNamespace}` -> `{ threadId, revision }`)
  // so one MCP session's read cannot satisfy another session's read-before-edit guard.
  const sessionSeenRevision = new Map<
    string,
    { readonly threadId: ThreadId; readonly revision: number }
  >();
  const sessionSeenKey = (turnItemId: string, requestNamespace: string) =>
    `${turnItemId}\u0000${requestNamespace}`;
  const recordSessionSeen = (
    threadId: ThreadId,
    turnItemId: string,
    requestNamespace: string,
    revision: number,
  ) => {
    const key = sessionSeenKey(turnItemId, requestNamespace);
    const prev = sessionSeenRevision.get(key);
    if (prev === undefined || revision > prev.revision) {
      sessionSeenRevision.set(key, { threadId, revision });
    }
  };
  const clearSessionSeenForCard = (turnItemId: string) => {
    const prefix = `${turnItemId}\u0000`;
    for (const key of sessionSeenRevision.keys()) {
      if (key.startsWith(prefix)) sessionSeenRevision.delete(key);
    }
  };
  const pruneSessionSeenForThread = (threadId: ThreadId, pendingIds: ReadonlySet<string>) => {
    for (const [key, entry] of sessionSeenRevision) {
      if (entry.threadId !== threadId) continue;
      const card = key.slice(0, key.indexOf("\u0000"));
      if (!pendingIds.has(card)) {
        sessionSeenRevision.delete(key);
      }
    }
  };

  const ownedDraftAttachmentId = (att: OrchestrationV2EmailAttachment): string | null => {
    if (att.source.kind === "uploaded") {
      return att.source.attachmentId.startsWith("pending-") ? null : att.source.attachmentId;
    }
    if (att.source.kind === "host_file") {
      return att.source.stagedAttachmentId ?? null;
    }
    return null;
  };

  const cardOwnedAttachments = (
    item: EmailRequestItem,
  ): ReadonlyArray<OrchestrationV2EmailAttachment> => [
    ...(item.draft.attachments ?? []),
    ...(item.initialDraft?.attachments ?? []),
    ...(item.lastAgentDraft?.attachments ?? []),
  ];

  // Reclaims thread-storage blobs exclusively owned by a draft once no longer referenced by `retainedAttachments`.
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
    const pathsToRemove: Array<string> = [];
    for (const att of previousAttachments) {
      const id = ownedDraftAttachmentId(att);
      if (id === null || retainedOwnedIds.has(id)) continue;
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

  const loadEmailCards = (threadId: ThreadId) =>
    threadManagement
      .getThreadRecords(threadId, ["turnItems", "runs"], {
        turnItemTypes: ["email_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) => {
          if (records.thread.deletedAt !== null) {
            pruneSessionSeenForThread(threadId, new Set());
            return { thread: records.thread, items: [] as Array<EmailRequestItem> };
          }
          const rolledBackRunIds = new Set(
            records.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
          );
          const items = records.turnItems.filter(
            (candidate): candidate is EmailRequestItem =>
              candidate.type === "email_request" &&
              (candidate.runId === null || !rolledBackRunIds.has(candidate.runId)),
          );
          const pendingIds = new Set(
            items.filter((item) => item.emailStatus === "pending").map((item) => item.id),
          );
          pruneSessionSeenForThread(threadId, pendingIds);
          return { thread: records.thread, items };
        }),
      );

  const loadCard = (threadId: ThreadId, turnItemId: string) =>
    loadEmailCards(threadId).pipe(
      Effect.map(({ items }) => items.find((candidate) => candidate.id === turnItemId)),
    );

  const buildReplyDerived = Effect.fn("EmailRequests.buildReplyDerived")(function* (
    ref: EmailMessageRef,
    accounts: ReadonlyArray<OrchestrationV2EmailAccount>,
    replyAll: boolean,
  ) {
    if (Option.isNone(inbox)) {
      return yield* failure(
        "capability_denied",
        "Native inbox access is unavailable; do not use direct mail commands.",
      );
    }
    const reply = yield* inbox.value
      .replyContext(ref)
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    return deriveReplyFields(reply, accounts, replyAll);
  });

  const cleanupStagedFiles = (paths: ReadonlyArray<string>) =>
    Option.isNone(fileSystem) || paths.length === 0
      ? Effect.void
      : Effect.forEach(paths, (targetPath) =>
          fileSystem.value.remove(targetPath).pipe(Effect.ignore),
        ).pipe(Effect.asVoid);

  /**
   * Validates all agent attachments and enforces count + aggregate size limits BEFORE writing any
   * staged copies to thread storage, cleaning up any partial writes if staging fails.
   */
  const resolveAgentAttachments = Effect.fn("EmailRequests.resolveAgentAttachments")(function* (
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
      return yield* failure(
        "invalid_request",
        `At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed.`,
      );
    }
    let runningBytes = existingAttachments.reduce((sum, item) => sum + item.sizeBytes, 0);
    type PreparedAttachment =
      | {
          readonly kind: "host_file";
          readonly filename: string;
          readonly mimeType: string;
          readonly realPath: string;
          readonly bytes: Uint8Array;
        }
      | {
          readonly kind: "inbox_part";
          readonly attachment: OrchestrationV2EmailAttachment;
        };
    const prepared: Array<PreparedAttachment> = [];

    // Phase 1: Validate every file and enforce aggregate limits before any durable staging writes.
    for (const input of inputs) {
      if ("path" in input) {
        if (Option.isNone(fileSystem) || Option.isNone(pathService)) {
          return yield* failure("orchestration_error", "Host filesystem access is unavailable.");
        }
        const fs = fileSystem.value;
        const pathMod = pathService.value;
        const { realPath } = yield* validateHostFileInWorkspace(
          input.path,
          workspaceCwd,
          fs,
          pathMod,
          (detail) => failure("capability_denied", detail),
          (detail) => failure("invalid_request", detail),
        );
        const bytes = yield* fs
          .readFile(realPath)
          .pipe(
            Effect.mapError(() =>
              failure("invalid_request", `Could not read attachment "${input.path}".`),
            ),
          );
        if (bytes.byteLength < 1 || bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* failure(
            "invalid_request",
            `Attachment "${input.path}" size is out of bounds (1 B to 25 MiB).`,
          );
        }
        if (runningBytes + bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* failure("invalid_request", "Total attachment size exceeds 25 MiB.");
        }
        runningBytes += bytes.byteLength;
        const filename = input.filename ?? pathMod.basename(realPath);
        prepared.push({
          kind: "host_file",
          filename,
          mimeType: inferMimeType(filename),
          realPath,
          bytes,
        });
      } else {
        if (Option.isNone(inbox)) {
          return yield* failure(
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
          .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
        if (
          extracted.bytes.byteLength < 1 ||
          extracted.bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES
        ) {
          return yield* failure(
            "invalid_request",
            `Inbox attachment part ${input.part} size is out of bounds (1 B to 25 MiB).`,
          );
        }
        if (runningBytes + extracted.bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
          return yield* failure("invalid_request", "Total attachment size exceeds 25 MiB.");
        }
        runningBytes += extracted.bytes.byteLength;
        const filename = input.filename ?? extracted.filename ?? `attachment-${input.part}`;
        prepared.push({
          kind: "inbox_part",
          attachment: {
            id: yield* random.uuidV4(),
            filename,
            mimeType: extracted.contentType || inferMimeType(filename),
            sizeBytes: extracted.bytes.byteLength,
            source: {
              kind: "inbox_part" as const,
              account: input.inboxMessage.account,
              messageId: input.inboxMessage.messageId,
              part: input.part,
            },
          },
        });
      }
    }

    // Phase 2: Stage host files into thread storage; clean up any written files on failure.
    const attachments: Array<OrchestrationV2EmailAttachment> = [];
    const stagedPaths: Array<string> = [];
    const stageAll = Effect.gen(function* () {
      for (const item of prepared) {
        if (item.kind === "inbox_part") {
          attachments.push(item.attachment);
          continue;
        }
        let stagedAttachmentId: string | undefined;
        if (Option.isSome(serverConfig) && Option.isSome(fileSystem)) {
          const candidateId = createAttachmentId(threadId, attachmentFileExtension(item.filename));
          if (candidateId !== null) {
            const targetPath = resolveAttachmentPath({
              attachmentsDir: serverConfig.value.attachmentsDir,
              attachment: {
                type: "file",
                id: candidateId,
                name: item.filename,
                mimeType: item.mimeType,
                sizeBytes: item.bytes.byteLength,
              },
            });
            if (targetPath !== null) {
              yield* fileSystem.value
                .makeDirectory(serverConfig.value.attachmentsDir, { recursive: true })
                .pipe(
                  Effect.mapError(() =>
                    failure("orchestration_error", "Could not prepare attachment storage."),
                  ),
                );
              yield* fileSystem.value
                .writeFile(targetPath, item.bytes)
                .pipe(
                  Effect.mapError(() =>
                    failure(
                      "orchestration_error",
                      `Could not stage attachment "${item.filename}".`,
                    ),
                  ),
                );
              stagedPaths.push(targetPath);
              stagedAttachmentId = candidateId;
            }
          }
        }
        attachments.push({
          id: yield* random.uuidV4(),
          filename: item.filename,
          mimeType: item.mimeType,
          sizeBytes: item.bytes.byteLength,
          source: {
            kind: "host_file" as const,
            path: item.realPath,
            ...(stagedAttachmentId !== undefined ? { stagedAttachmentId } : {}),
          },
        });
      }
    }).pipe(Effect.tapError(() => cleanupStagedFiles(stagedPaths)));

    yield* stageAll;
    return { attachments, stagedPaths };
  });

  const validateAttachmentTotals = <E>(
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

  /**
   * Validates and claims client-submitted attachments using server-measured file sizes:
   * - `host_file` is permitted only if it already exists on the stored draft (preserving server metadata).
   * - `uploaded` pending/scratch ids are claimed into this thread's segment; sizes are measured via `fs.stat`.
   * - `inbox_part` is permitted if already stored or validated against `MailInbox`.
   */
  const normalizeClientAttachments = Effect.fn("EmailRequests.normalizeClientAttachments")(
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
          const dupErr = pushUnique(trusted);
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
            const dupErr = pushUnique(trusted);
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
          const dupErr = pushUnique({
            ...att,
            sizeBytes: extracted.bytes.byteLength,
          });
          if (dupErr !== null) return yield* dupErr;
          continue;
        }
        // uploaded attachment
        if (Option.isNone(serverConfig) || Option.isSome(fileSystem) === false) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Attachment storage is unavailable on this server.",
          });
        }
        const segment = parseThreadSegmentFromAttachmentId(att.source.attachmentId);
        if (segment !== null && segment === threadSegment) {
          // Only accept an already-claimed thread attachment if this email card actually owns it;
          // prevents cross-item attachment hijacking or blob deletion from chat/sibling drafts.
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
          const dupErr = pushUnique({
            ...trustedUpload,
            sizeBytes: Number(stat.size),
          });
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
          const dupErr = pushUnique({
            ...att,
            sizeBytes: measuredBytes,
            source: { kind: "uploaded", attachmentId: plan.finalId },
          });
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
      // Enforce count and aggregate size limits BEFORE claiming any pending uploads to disk.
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

  const resolveAttachmentsForSend = Effect.fn("EmailRequests.resolveAttachmentsForSend")(function* (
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
    const recordResolved = Effect.fnUntraced(function* (
      filename: string,
      contentType: string,
      content: Uint8Array,
    ) {
      if (content.byteLength < 1) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `Attachment "${filename}" is empty.`,
        });
      }
      if (content.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: `Attachment "${filename}" exceeds 25 MiB.`,
        });
      }
      totalBytes += content.byteLength;
      if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
        return yield* new EmailRequestError({
          reason: "invalid_attachment",
          detail: "Total attachment size exceeds 25 MiB.",
        });
      }
      resolved.push({ filename, contentType, content });
    });

    for (const att of attachments) {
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
        yield* recordResolved(att.filename, att.mimeType, content);
      } else if (att.source.kind === "host_file") {
        if (Option.isNone(fileSystem)) {
          return yield* new EmailRequestError({
            reason: "invalid_attachment",
            detail: "Host filesystem access is unavailable.",
          });
        }
        // Prefer the immutable staged copy captured when the attachment was added.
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
        yield* recordResolved(att.filename, att.mimeType, content);
      } else {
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
        yield* recordResolved(att.filename, att.mimeType || extracted.contentType, extracted.bytes);
      }
    }
    return resolved;
  });

  const resolveTargetDraft = Effect.fn("EmailRequests.resolveTargetDraft")(function* (
    threadId: ThreadId,
    requestedId: TurnItemId | undefined,
    requirePending: boolean,
  ) {
    const { thread, items } = yield* loadEmailCards(threadId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Could not read email drafts: ${errorMessage(error)}`),
      ),
    );
    const pendingItems = items.filter((item) => item.emailStatus === "pending");
    if (requestedId !== undefined) {
      const match = items.find((item) => item.id === requestedId);
      if (match === undefined) {
        return yield* failure(
          "invalid_request",
          `Email draft "${requestedId}" was not found in this thread.`,
        );
      }
      if (requirePending && match.emailStatus !== "pending") {
        return yield* failure(
          "invalid_request",
          `Email draft "${requestedId}" is already ${match.emailStatus} and can no longer be edited.`,
        );
      }
      return { thread, item: match, pendingItems };
    }
    if (pendingItems.length === 1) {
      return { thread, item: pendingItems[0]!, pendingItems };
    }
    if (pendingItems.length > 1) {
      const list = pendingItems
        .map((item) => `${item.id} ("${draftSubject(item.draft)}")`)
        .join(", ");
      return yield* failure(
        "invalid_request",
        `Multiple email drafts are open in this thread; specify turnItemId: ${list}.`,
      );
    }
    if (!requirePending && items.length > 0) {
      const latest = items.reduce((best, candidate) =>
        candidate.ordinal > best.ordinal ? candidate : best,
      );
      return { thread, item: latest, pendingItems };
    }
    return yield* failure(
      "invalid_request",
      requirePending
        ? "There is no open email draft in this thread."
        : "There are no email drafts in this thread.",
    );
  });

  const draft: EmailRequests["Service"]["draft"] = Effect.fn("EmailRequests.draft")(function* ({
    threadId,
    providerInstanceId,
    requestNamespace,
    request,
  }) {
    const accounts = yield* mailer.accounts;
    if (accounts.length === 0) {
      return yield* failure(
        "orchestration_error",
        "No mail account can send from this machine. T3 Code sends with the accounts in aerc's accounts.conf.",
      );
    }
    const key = request.clientRequestId ?? (yield* random.uuidV4());
    const turnItemId = cardId(threadId, requestNamespace, key);
    // A retry with the same clientRequestId finds this card and records nothing.
    if (request.clientRequestId !== undefined) {
      const existing = yield* loadCard(threadId, turnItemId).pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not read the email: ${errorMessage(error)}`),
        ),
      );
      // Never advance `sessionSeenRevision` on an idempotent retry: `resultOf` returns only
      // metadata (`turnItemId`, `revision`), not the current edited contents.
      if (existing !== undefined) {
        return resultOf(existing);
      }
    }
    const derivedReply =
      request.replyTo === undefined
        ? undefined
        : yield* buildReplyDerived(request.replyTo, accounts, request.replyAll === true);
    const sender = request.from ?? derivedReply?.reply.account;
    const account = sender === undefined ? accounts[0] : findAercAccount(accounts, sender);
    if (account === undefined) {
      return yield* failure(
        "invalid_request",
        `No account matches from "${sender}". Accounts: ${accounts
          .map((candidate) => `${candidate.name} (${candidate.from})`)
          .join(", ")}.`,
      );
    }
    const projection = yield* threadManagement
      .getThreadRecords(threadId, ["runs"], { turnItemTypes: [], messageRoles: [] })
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not read the thread: ${errorMessage(error)}`),
        ),
      );
    const run = ThreadManagementService.latestActiveRun(projection);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Drafting an email requires an active run owned by this MCP provider session.",
      );
    }
    const workspaceCwd = yield* resolveWorkspaceCwd(projection.thread);
    const { attachments, stagedPaths } = yield* resolveAgentAttachments(
      threadId,
      [],
      request.attachments ?? [],
      workspaceCwd,
    );

    const runId = run.id;
    const nodeId = run.rootNodeId;
    const initialTo =
      request.to.length === 0 && (derivedReply?.suggestedTo.length ?? 0) > 0
        ? derivedReply!.suggestedTo
        : request.to;
    const initialToAddresses = new Set(initialTo.map(extractEmailAddress));
    const mergedCc = [
      ...(request.cc ?? []),
      ...(derivedReply?.suggestedCc ?? []).filter((addr) => {
        const normalized = extractEmailAddress(addr);
        return (
          !initialToAddresses.has(normalized) &&
          !(request.cc ?? []).some(
            (existingAddr) => extractEmailAddress(existingAddr) === normalized,
          )
        );
      }),
    ];
    const initial: OrchestrationV2EmailDraft = {
      account: account.name,
      to: initialTo,
      cc: mergedCc,
      bcc: request.bcc ?? [],
      subject: request.subject || derivedReply?.suggestedSubject || "",
      body: request.body,
      ...(derivedReply?.inReplyTo === undefined ? {} : { inReplyTo: derivedReply.inReplyTo }),
      ...(derivedReply?.references === undefined ? {} : { references: derivedReply.references }),
      ...(derivedReply?.replyTo === undefined ? {} : { replyTo: derivedReply.replyTo }),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    yield* threadManagement
      .dispatch({
        type: "email_request.record",
        commandId: CommandId.make(
          `command:mcp:${encodeURIComponent(requestNamespace)}:email-pending:${encodeURIComponent(key)}`,
        ),
        threadId,
        runId,
        nodeId,
        turnItemId,
        accounts,
        draft: initial,
        initialDraft: initial,
        lastAgentDraft: initial,
        draftRevision: 1,
        agentSeenRevision: 1,
        lastEditedBy: "agent",
        emailStatus: "pending",
      })
      .pipe(
        Effect.tapError(() => cleanupStagedFiles(stagedPaths)),
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not record the email: ${errorMessage(error)}`),
        ),
      );
    recordSessionSeen(threadId, turnItemId, requestNamespace, 1);
    yield* Effect.annotateCurrentSpan({ "email_request.status": "pending" });
    return pendingResult(turnItemId, 1);
  });

  const readDraft: EmailRequests["Service"]["readDraft"] = Effect.fn("EmailRequests.readDraft")(
    function* ({ threadId, requestNamespace, request }) {
      const target = yield* resolveTargetDraft(threadId, request.turnItemId, false);
      const item = yield* exclusive(
        target.item.id,
        Effect.gen(function* () {
          const fresh = yield* loadCard(threadId, target.item.id).pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not read email draft: ${errorMessage(error)}`),
            ),
          );
          if (fresh === undefined) {
            return yield* failure("invalid_request", `Email draft "${target.item.id}" not found.`);
          }
          const currentRev = fresh.draftRevision ?? 1;
          const seenRev = fresh.agentSeenRevision ?? currentRev;
          if (
            fresh.emailStatus === "pending" &&
            seenRev < currentRev &&
            fresh.runId !== null &&
            fresh.nodeId !== null
          ) {
            const readKey = yield* random.uuidV4();
            yield* threadManagement
              .dispatch({
                type: "email_request.record",
                commandId: CommandId.make(
                  `command:mcp:${encodeURIComponent(requestNamespace)}:email-read:${encodeURIComponent(fresh.id)}:${currentRev}:${readKey}`,
                ),
                threadId,
                runId: fresh.runId,
                nodeId: fresh.nodeId,
                turnItemId: fresh.id,
                accounts: fresh.accounts,
                draft: fresh.draft,
                initialDraft: fresh.initialDraft ?? fresh.draft,
                draftRevision: currentRev,
                agentSeenRevision: currentRev,
                lastEditedBy: fresh.lastEditedBy ?? "user",
                emailStatus: "pending",
              })
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Could not record draft read revision: ${errorMessage(error)}`,
                  ),
                ),
              );
          }
          recordSessionSeen(threadId, fresh.id, requestNamespace, currentRev);
          return fresh;
        }),
      );
      const baseline = item.lastAgentDraft ?? item.initialDraft ?? item.draft;
      const editedFields = diffDraftFields(baseline, item.draft);
      const otherPending = target.pendingItems
        .filter((candidate) => candidate.id !== item.id)
        .map((candidate) => ({
          turnItemId: candidate.id,
          subject: candidate.draft.subject,
          to: [...candidate.draft.to],
        }));
      return {
        turnItemId: item.id,
        status: item.emailStatus,
        revision: item.draftRevision ?? 1,
        lastEditedBy: item.lastEditedBy ?? "agent",
        draft: toDraftView(item.draft, item.accounts),
        ...(editedFields.length > 0 ? { initialDraft: toDraftView(baseline, item.accounts) } : {}),
        editedFields,
        availableAccounts: item.accounts.map(({ name, from }) => ({ name, from })),
        ...(otherPending.length > 0 ? { otherPendingDrafts: otherPending } : {}),
      };
    },
  );

  const editDraft: EmailRequests["Service"]["editDraft"] = Effect.fn("EmailRequests.editDraft")(
    function* ({ threadId, requestNamespace, request }) {
      if (request.body !== undefined && request.edits !== undefined) {
        return yield* failure(
          "invalid_request",
          "Pass either `body` or `edits`, not both in the same edit_email_draft call.",
        );
      }
      const target = yield* resolveTargetDraft(threadId, request.turnItemId, true);
      return yield* exclusive(
        target.item.id,
        Effect.gen(function* () {
          const item = yield* loadCard(threadId, target.item.id).pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not read email draft: ${errorMessage(error)}`),
            ),
          );
          if (item === undefined || item.runId === null || item.nodeId === null) {
            return yield* failure("invalid_request", `Email draft "${target.item.id}" not found.`);
          }
          if (item.emailStatus !== "pending") {
            return yield* failure(
              "invalid_request",
              `Email draft "${item.id}" is already ${item.emailStatus} and cannot be edited.`,
            );
          }
          const currentRev = item.draftRevision ?? 1;
          const seenRev = item.agentSeenRevision ?? currentRev;
          const callerSeenRev =
            sessionSeenRevision.get(sessionSeenKey(item.id, requestNamespace))?.revision ?? 0;
          if (currentRev > seenRev || callerSeenRev < currentRev) {
            const detail =
              currentRev === seenRev && item.lastEditedBy === "agent"
                ? "Call read_email_draft in this session before calling edit_email_draft so you have the latest draft contents."
                : "This email draft has unread changes for your session. Call read_email_draft first so you do not overwrite user or concurrent edits.";
            return yield* failure("conflict", detail);
          }
          if (request.expectedRevision !== currentRev) {
            return yield* failure(
              "conflict",
              `Draft revision mismatch (expected ${request.expectedRevision}). Call read_email_draft first and retry.`,
            );
          }

          let nextAccount = item.draft.account;
          if (request.from !== undefined) {
            const matched = findAercAccount(item.accounts, request.from);
            if (matched === undefined) {
              return yield* failure(
                "invalid_request",
                `No account matches from "${request.from}". Accounts: ${item.accounts
                  .map((candidate) => `${candidate.name} (${candidate.from})`)
                  .join(", ")}.`,
              );
            }
            nextAccount = matched.name;
          }

          let nextBody = item.draft.body;
          if (request.body !== undefined) {
            nextBody = request.body;
          } else if (request.edits !== undefined) {
            for (const edit of request.edits) {
              const firstIndex = nextBody.indexOf(edit.oldText);
              if (firstIndex < 0) {
                return yield* failure(
                  "invalid_request",
                  `Could not find text to replace in the current draft body: "${edit.oldText.slice(0, 80)}". Call read_email_draft to inspect the latest body.`,
                );
              }
              const secondIndex = nextBody.indexOf(edit.oldText, firstIndex + 1);
              if (secondIndex >= 0) {
                return yield* failure(
                  "invalid_request",
                  `Multiple occurrences matched in the draft body for "${edit.oldText.slice(0, 80)}". Include more surrounding context in oldText.`,
                );
              }
              nextBody =
                nextBody.slice(0, firstIndex) +
                edit.newText +
                nextBody.slice(firstIndex + edit.oldText.length);
            }
          }

          let nextReplyTo = item.draft.replyTo;
          let nextInReplyTo = item.draft.inReplyTo;
          let nextReferences = item.draft.references;
          let nextTo = request.to ?? item.draft.to;
          let nextCc = request.cc ?? item.draft.cc;
          let nextBcc = request.bcc ?? item.draft.bcc;
          let nextSubject = request.subject ?? item.draft.subject;

          const replyRefToResolve =
            request.replyTo !== undefined && request.replyTo !== null
              ? request.replyTo
              : request.replyAll !== undefined && item.draft.replyTo !== undefined
                ? { account: item.draft.replyTo.account, messageId: item.draft.replyTo.messageId }
                : undefined;

          if (request.replyTo === null) {
            nextReplyTo = undefined;
            nextInReplyTo = undefined;
            nextReferences = undefined;
          } else if (replyRefToResolve !== undefined) {
            const derived = yield* buildReplyDerived(
              replyRefToResolve,
              item.accounts,
              request.replyAll === true,
            );
            const switchingReplyTarget =
              request.replyTo !== undefined &&
              (item.draft.replyTo === undefined ||
                item.draft.replyTo.messageId !== derived.replyTo.messageId ||
                item.draft.replyTo.account !== derived.replyTo.account);
            nextReplyTo = derived.replyTo;
            nextInReplyTo = derived.inReplyTo;
            nextReferences = derived.references;
            if (
              request.from === undefined &&
              switchingReplyTarget &&
              derived.suggestedAccount !== undefined
            ) {
              nextAccount = derived.suggestedAccount;
            }
            if (
              request.to === undefined &&
              (nextTo.length === 0 || switchingReplyTarget) &&
              derived.suggestedTo.length > 0
            ) {
              nextTo = derived.suggestedTo;
            }
            if (
              request.cc === undefined &&
              (switchingReplyTarget || request.replyAll !== undefined)
            ) {
              const nextToAddresses = new Set(nextTo.map(extractEmailAddress));
              nextCc =
                request.replyAll === true
                  ? derived.suggestedCc.filter(
                      (addr) => !nextToAddresses.has(extractEmailAddress(addr)),
                    )
                  : [];
            }
            if (request.bcc === undefined && switchingReplyTarget) {
              nextBcc = [];
            }
            if (
              request.subject === undefined &&
              (!nextSubject.trim() || switchingReplyTarget) &&
              derived.suggestedSubject
            ) {
              nextSubject = derived.suggestedSubject;
            }
          }

          const removeIds = new Set(request.removeAttachmentIds ?? []);
          const keptAttachments: Array<OrchestrationV2EmailAttachment> = (
            item.draft.attachments ?? []
          ).filter((att) => !removeIds.has(att.id));
          const addedResult =
            request.addAttachments && request.addAttachments.length > 0
              ? yield* resolveAgentAttachments(
                  threadId,
                  keptAttachments,
                  request.addAttachments,
                  yield* resolveWorkspaceCwd(target.thread),
                )
              : { attachments: [], stagedPaths: [] as Array<string> };
          const nextAttachments: Array<OrchestrationV2EmailAttachment> = [
            ...keptAttachments,
            ...addedResult.attachments,
          ];
          yield* validateAttachmentTotals(nextAttachments, (detail) =>
            failure("invalid_request", detail),
          ).pipe(Effect.tapError(() => cleanupStagedFiles(addedResult.stagedPaths)));

          const nextDraft: OrchestrationV2EmailDraft = {
            account: nextAccount,
            to: nextTo,
            cc: nextCc,
            bcc: nextBcc,
            subject: nextSubject,
            body: nextBody,
            ...(nextInReplyTo === undefined ? {} : { inReplyTo: nextInReplyTo }),
            ...(nextReferences === undefined ? {} : { references: nextReferences }),
            ...(nextReplyTo === undefined ? {} : { replyTo: nextReplyTo }),
            ...(nextAttachments.length > 0 ? { attachments: nextAttachments } : {}),
          };
          if (draftsEqual(item.draft, nextDraft)) {
            yield* cleanupStagedFiles(addedResult.stagedPaths);
            return {
              status: "updated" as const,
              turnItemId: item.id,
              revision: currentRev,
              draft: toDraftView(item.draft, item.accounts),
            };
          }
          const nextRev = currentRev + 1;
          const editKey = yield* random.uuidV4();
          yield* threadManagement
            .dispatch({
              type: "email_request.record",
              commandId: CommandId.make(
                `command:mcp:${encodeURIComponent(requestNamespace)}:email-edit:${encodeURIComponent(item.id)}:${nextRev}:${editKey}`,
              ),
              threadId,
              runId: item.runId,
              nodeId: item.nodeId,
              turnItemId: item.id,
              accounts: item.accounts,
              draft: nextDraft,
              initialDraft: item.initialDraft ?? item.draft,
              lastAgentDraft: nextDraft,
              draftRevision: nextRev,
              agentSeenRevision: nextRev,
              lastEditedBy: "agent",
              emailStatus: "pending",
            })
            .pipe(
              Effect.tapError(() => cleanupStagedFiles(addedResult.stagedPaths)),
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Could not save email draft edits: ${errorMessage(error)}`,
                ),
              ),
            );
          recordSessionSeen(threadId, item.id, requestNamespace, nextRev);
          // Retain blobs referenced by initialDraft/lastAgentDraft while pending so "Keep mine" stays atomic.
          yield* reclaimRemovedDraftAttachments(item.draft.attachments ?? [], [
            ...(nextDraft.attachments ?? []),
            ...(item.initialDraft?.attachments ?? []),
            ...(item.lastAgentDraft?.attachments ?? []),
          ]);
          return {
            status: "updated" as const,
            turnItemId: item.id,
            revision: nextRev,
            draft: toDraftView(nextDraft, item.accounts),
          };
        }),
      );
    },
  );

  const updateDraft: EmailRequests["Service"]["updateDraft"] = Effect.fn(
    "EmailRequests.updateDraft",
  )(function* (input) {
    return yield* exclusive(
      input.turnItemId,
      Effect.gen(function* () {
        const item = yield* loadCard(input.threadId, input.turnItemId).pipe(
          Effect.mapError((cause) => new EmailRequestError({ reason: "load_failed", cause })),
        );
        if (item === undefined || item.runId === null || item.nodeId === null) {
          return yield* new EmailRequestError({ reason: "not_found" });
        }
        if (item.emailStatus !== "pending") {
          return yield* new EmailRequestError({ reason: "already_answered" });
        }
        const currentRev = item.draftRevision ?? 1;
        const seenRev = item.agentSeenRevision ?? currentRev;
        if (input.baseRevision !== currentRev) {
          return yield* new EmailRequestError({
            reason: "draft_conflict",
            detail: `Expected revision ${input.baseRevision}, server is at revision ${currentRev}.`,
            currentDraft: item.draft,
            currentRevision: currentRev,
          });
        }
        if (findAercAccount(item.accounts, input.draft.account) === undefined) {
          return yield* new EmailRequestError({ reason: "unknown_account" });
        }
        const { attachments: normalizedAttachments, claimedPaths } =
          yield* normalizeClientAttachments(
            input.threadId,
            cardOwnedAttachments(item),
            input.draft.attachments ?? [],
          );
        const nextDraft: OrchestrationV2EmailDraft = {
          account: input.draft.account,
          to: input.draft.to,
          cc: input.draft.cc,
          bcc: input.draft.bcc,
          subject: input.draft.subject,
          body: input.draft.body,
          ...(input.draft.inReplyTo === undefined ? {} : { inReplyTo: input.draft.inReplyTo }),
          ...(input.draft.references === undefined || input.draft.references.length === 0
            ? {}
            : { references: input.draft.references }),
          ...(input.draft.replyTo === undefined ? {} : { replyTo: input.draft.replyTo }),
          ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        };
        if (draftsEqual(item.draft, nextDraft)) {
          yield* cleanupStagedFiles(claimedPaths);
          return {
            draft: item.draft,
            revision: currentRev,
            lastEditedBy: item.lastEditedBy ?? "agent",
          };
        }
        const nextRev = currentRev + 1;
        const updateKey = yield* random.uuidV4();
        yield* threadManagement
          .dispatch({
            type: "email_request.record",
            commandId: CommandId.make(`email-request:${item.id}:update:${nextRev}:${updateKey}`),
            threadId: input.threadId,
            runId: item.runId,
            nodeId: item.nodeId,
            turnItemId: item.id,
            accounts: item.accounts,
            draft: nextDraft,
            initialDraft: item.initialDraft ?? item.draft,
            draftRevision: nextRev,
            agentSeenRevision: seenRev,
            lastEditedBy: "user",
            emailStatus: "pending",
          })
          .pipe(
            Effect.tapError(() => cleanupStagedFiles(claimedPaths)),
            Effect.mapError((cause) => new EmailRequestError({ reason: "record_failed", cause })),
          );
        // Retain blobs referenced by initialDraft/lastAgentDraft while pending; reclaim only unreferenced draft blobs.
        yield* reclaimRemovedDraftAttachments(item.draft.attachments ?? [], [
          ...(nextDraft.attachments ?? []),
          ...(item.initialDraft?.attachments ?? []),
          ...(item.lastAgentDraft?.attachments ?? []),
        ]);
        return {
          draft: nextDraft,
          revision: nextRev,
          lastEditedBy: "user" as const,
        };
      }),
    );
  });

  const answer: EmailRequests["Service"]["answer"] = Effect.fn("EmailRequests.answer")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "email_request.answer": input.answer.type,
      });
      return yield* exclusive(input.turnItemId, answerOnce(input));
    },
  );

  const answerOnce = Effect.fn("EmailRequests.answerOnce")(function* (
    input: EmailRequestAnswerInput,
  ) {
    const loaded = yield* loadEmailCards(input.threadId).pipe(
      Effect.mapError((cause) => new EmailRequestError({ reason: "load_failed", cause })),
    );
    const item = loaded.items.find((candidate) => candidate.id === input.turnItemId);
    if (item === undefined || item.runId === null || item.nodeId === null) {
      return yield* new EmailRequestError({ reason: "not_found" });
    }
    if (item.emailStatus !== "pending") {
      return yield* new EmailRequestError({ reason: "already_answered" });
    }
    const runId = item.runId;
    const nodeId = item.nodeId;
    const baseline = item.lastAgentDraft ?? item.initialDraft ?? item.draft;
    const currentRev = item.draftRevision ?? 1;
    const seenRev = item.agentSeenRevision ?? currentRev;
    if (input.baseRevision !== currentRev) {
      return yield* new EmailRequestError({
        reason: "draft_conflict",
        detail: `Draft has newer edits (expected revision ${input.baseRevision}, server is at revision ${currentRev}). Review the latest draft before continuing.`,
        currentDraft: item.draft,
        currentRevision: currentRev,
      });
    }

    const record = (
      emailStatus: "sent" | "discarded",
      finalDraft: OrchestrationV2EmailDraft,
      wake: EmailRequestWake,
      edited: ReadonlyArray<OrchestrationV2EmailEditedField>,
      nextRev: number,
    ) =>
      threadManagement
        .dispatch({
          type: "email_request.record",
          commandId: CommandId.make(`email-request:${item.id}:${emailStatus}`),
          threadId: input.threadId,
          runId,
          nodeId,
          turnItemId: item.id,
          accounts: item.accounts,
          draft: finalDraft,
          initialDraft: item.initialDraft ?? item.draft,
          draftRevision: nextRev,
          agentSeenRevision: seenRev,
          lastEditedBy: draftsEqual(item.draft, finalDraft)
            ? (item.lastEditedBy ?? "agent")
            : "user",
          emailStatus,
          edited,
          wake,
        })
        .pipe(
          Effect.mapError((cause) => new EmailRequestError({ reason: "record_failed", cause })),
        );

    if (input.answer.type === "discard") {
      let discardedDraft = item.draft;
      let discardClaimedPaths: ReadonlyArray<string> = [];
      if (input.answer.draft !== undefined) {
        const incoming = input.answer.draft;
        const normalized = yield* normalizeClientAttachments(
          input.threadId,
          cardOwnedAttachments(item),
          incoming.attachments ?? [],
        ).pipe(
          Effect.orElseSucceed(() => ({
            attachments: item.draft.attachments ?? [],
            claimedPaths: [] as ReadonlyArray<string>,
          })),
        );
        discardClaimedPaths = normalized.claimedPaths;
        discardedDraft = {
          account:
            findAercAccount(item.accounts, incoming.account) !== undefined
              ? incoming.account
              : item.draft.account,
          to: incoming.to,
          cc: incoming.cc,
          bcc: incoming.bcc,
          subject: incoming.subject,
          body: incoming.body,
          ...(incoming.inReplyTo === undefined ? {} : { inReplyTo: incoming.inReplyTo }),
          ...(incoming.references === undefined || incoming.references.length === 0
            ? {}
            : { references: incoming.references }),
          ...(incoming.replyTo === undefined ? {} : { replyTo: incoming.replyTo }),
          ...(normalized.attachments.length > 0 ? { attachments: normalized.attachments } : {}),
        };
      }
      const edited = diffDraftFields(baseline, discardedDraft);
      const nextRev = draftsEqual(item.draft, discardedDraft) ? currentRev : currentRev + 1;
      yield* record(
        "discarded",
        discardedDraft,
        {
          messageId: MessageId.make(`message:email-request:${item.id}`),
          ...outcomeNotice({
            status: "discarded",
            turnItemId: item.id,
            draft: discardedDraft,
            edited,
          }),
        },
        edited,
        nextRev,
      ).pipe(Effect.tapError(() => cleanupStagedFiles(discardClaimedPaths)));
      yield* reclaimRemovedDraftAttachments(
        cardOwnedAttachments(item),
        discardedDraft.attachments ?? [],
      );
      clearSessionSeenForCard(item.id);
      return;
    }

    const incoming = input.answer.draft;
    if (incoming.to.length + incoming.cc.length + incoming.bcc.length === 0) {
      return yield* new EmailRequestError({ reason: "no_recipients" });
    }
    if (findAercAccount(item.accounts, incoming.account) === undefined) {
      return yield* new EmailRequestError({ reason: "unknown_account" });
    }
    const { attachments: normalizedAttachments, claimedPaths } = yield* normalizeClientAttachments(
      input.threadId,
      cardOwnedAttachments(item),
      incoming.attachments ?? [],
    );
    const sent: OrchestrationV2EmailDraft = {
      account: incoming.account,
      to: incoming.to,
      cc: incoming.cc,
      bcc: incoming.bcc,
      subject: incoming.subject,
      body: incoming.body,
      ...(incoming.inReplyTo === undefined ? {} : { inReplyTo: incoming.inReplyTo }),
      ...(incoming.references === undefined || incoming.references.length === 0
        ? {}
        : { references: incoming.references }),
      ...(incoming.replyTo === undefined ? {} : { replyTo: incoming.replyTo }),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
    };
    const workspaceCwd = yield* resolveWorkspaceCwd(loaded.thread);
    const resolvedAttachments = yield* resolveAttachmentsForSend(
      sent.attachments ?? [],
      workspaceCwd,
    ).pipe(Effect.tapError(() => cleanupStagedFiles(claimedPaths)));
    yield* mailer
      .send(sent, resolvedAttachments)
      .pipe(Effect.tapError(() => cleanupStagedFiles(claimedPaths)));
    const from = findAercAccount(item.accounts, sent.account)?.from ?? sent.account;
    const edited = diffDraftFields(baseline, sent);
    const nextRev = draftsEqual(item.draft, sent) ? currentRev : currentRev + 1;
    // The mail has left, so the card must say so; a retry here never sends twice.
    yield* record(
      "sent",
      sent,
      {
        messageId: MessageId.make(`message:email-request:${item.id}`),
        ...outcomeNotice({ status: "sent", turnItemId: item.id, from, draft: sent, edited }),
      },
      edited,
      nextRev,
    ).pipe(Effect.retry({ schedule: Schedule.exponential("200 millis"), times: 4 }));
    yield* reclaimRemovedDraftAttachments(cardOwnedAttachments(item), sent.attachments ?? []);
    clearSessionSeenForCard(item.id);
  });

  const searchInbox: EmailRequests["Service"]["searchInbox"] = Effect.fn(
    "EmailRequests.searchInbox",
  )(function* (input) {
    if (Option.isNone(inbox)) {
      return {
        available: false,
        accounts: [],
        messages: [],
        unavailableReason: "Native inbox access is off. Enable it in Settings → Email.",
      };
    }
    const accountsResult = yield* inbox.value.accounts.pipe(
      Effect.match({
        onSuccess: (value) => ({ ok: true as const, value }),
        onFailure: (error) => ({ ok: false as const, message: error.message }),
      }),
    );
    if (!accountsResult.ok) {
      return {
        available: false,
        accounts: [],
        messages: [],
        unavailableReason: accountsResult.message,
      };
    }
    const accountNames = accountsResult.value.accounts.map((item) => item.name);
    const targetAccount =
      input.account !== undefined && accountNames.includes(input.account)
        ? input.account
        : accountNames[0];
    if (targetAccount === undefined) {
      return {
        available: false,
        accounts: [],
        messages: [],
        unavailableReason: "No inbox accounts are configured in Settings → Email.",
      };
    }
    const query = input.query.trim() || "*";
    const searched = yield* inbox.value
      .search({
        account: targetAccount,
        query,
        limit: input.limit ?? 20,
      })
      .pipe(
        Effect.mapError(
          (cause) => new EmailRequestError({ reason: "load_failed", detail: cause.message, cause }),
        ),
      );
    return {
      available: true,
      accounts: accountNames,
      account: targetAccount,
      messages: searched.messages,
    };
  });

  const resolveReply: EmailRequests["Service"]["resolveReply"] = Effect.fn(
    "EmailRequests.resolveReply",
  )(function* (input) {
    const accounts = yield* mailer.accounts;
    const derived = yield* buildReplyDerived(input.ref, accounts, input.replyAll === true).pipe(
      Effect.mapError(
        (cause) => new EmailRequestError({ reason: "load_failed", detail: cause.message, cause }),
      ),
    );
    return {
      replyTo: derived.replyTo,
      ...(derived.inReplyTo === undefined ? {} : { inReplyTo: derived.inReplyTo }),
      ...(derived.references === undefined ? {} : { references: derived.references }),
      ...(derived.suggestedAccount === undefined
        ? {}
        : { suggestedAccount: derived.suggestedAccount }),
      suggestedTo: derived.suggestedTo,
      suggestedCc: derived.suggestedCc,
      suggestedSubject: derived.suggestedSubject,
    };
  });

  return EmailRequests.of({
    draft,
    readDraft,
    editDraft,
    updateDraft,
    answer,
    searchInbox,
    resolveReply,
  });
});

export const layer = Layer.effect(EmailRequests, make);
