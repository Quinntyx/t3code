// An agent drafts an email into a collaborative composer mounted above the chat input;
// both the user and agent can read and edit it (with conflict protection so the agent
// never overwrites unread user edits), and the server sends it as HTML when the user
// presses Send. The agent never holds mail credentials.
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
  type OrchestrationV2ServerCommand,
  type OrchestratorMcpComposeEmailInput,
  type OrchestratorMcpComposeEmailResult,
  type OrchestratorMcpEditEmailDraftInput,
  type OrchestratorMcpEditEmailDraftResult,
  type OrchestratorMcpEmailDraftView,
  type OrchestratorMcpReadEmailDraftAttachmentInput,
  type OrchestratorMcpReadEmailDraftAttachmentResult,
  type OrchestratorMcpReadEmailDraftInput,
  type OrchestratorMcpReadEmailDraftResult,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { renderedEmailImageIds } from "@t3tools/shared/emailHtml";
import { insertEmailImageInMarkdown, removeEmailImageReferences } from "@t3tools/shared/emailText";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { findAercAccount } from "./aercAccounts.ts";
import {
  cardOwnedAttachments,
  makeEmailAttachmentOps,
  trimIncompleteTrailingUtf8,
  validateAttachmentTotals,
} from "./emailAttachments.ts";
import { deriveReplyFields, extractEmailAddress } from "./emailReply.ts";
import * as Mailer from "./Mailer.ts";
import * as MailInbox from "./MailInbox.ts";

const DRAFT_ATTACHMENT_CHUNK_BYTES = 48_000;
const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "image/svg+xml",
]);
const TEXT_EXT_REGEX =
  /\.(?:txt|md|markdown|csv|tsv|json|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|rs|go|java|c|cc|cpp|h|hpp|sh|bash|zsh|sql|diff|patch)$/i;

const isTextLikeAttachment = (mimeType: string, filename: string): boolean => {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("text/")) return true;
  if (TEXT_MIME_EXACT.has(base)) return true;
  if (base === "application/octet-stream" && TEXT_EXT_REGEX.test(filename)) return true;
  return false;
};

const appendMissingInlineImageTokens = (
  body: string,
  attachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
): string => {
  if (!attachments.some((att) => att.disposition === "inline")) return body;
  const referenced = renderedEmailImageIds(body);
  let nextBody = body;
  for (const att of attachments) {
    if (att.disposition === "inline" && !referenced.has(att.id)) {
      nextBody = insertEmailImageInMarkdown(nextBody, att.id, att.filename).body;
    }
  }
  return nextBody;
};

/**
 * Strips inline attachments whose tokens are no longer referenced in `body` so an image removed
 * from the editor is never silently emailed as a regular file attachment.
 */
const deliveredAttachmentFilter = (body: string) => {
  const referenced = renderedEmailImageIds(body);
  return (att: OrchestrationV2EmailAttachment) =>
    att.disposition !== "inline" || referenced.has(att.id);
};

type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

/** The notification that tells the agent how its draft ended. */
type EmailRequestWake = {
  readonly messageId: MessageId;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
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
    ...(att.disposition === undefined ? {} : { disposition: att.disposition }),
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
    readonly readDraftAttachment: (input: {
      readonly threadId: ThreadId;
      readonly request: OrchestratorMcpReadEmailDraftAttachmentInput;
    }) => Effect.Effect<
      {
        readonly result: OrchestratorMcpReadEmailDraftAttachmentResult;
        readonly images: ReadonlyArray<MailInbox.McpEmailImageBlock>;
      },
      OrchestratorMcpFailure
    >;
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

const dispatchCauseText = (error: unknown): string => {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { readonly cause?: unknown }).cause;
    if (typeof cause === "string") return cause;
    if (cause instanceof Error) return cause.message;
  }
  return error instanceof Error ? error.message : "";
};

const parseOrchestratorGuardMismatch = (
  error: unknown,
):
  | { readonly kind: "status"; readonly actual: string }
  | { readonly kind: "revision"; readonly actual: number }
  | null => {
  const text = dispatchCauseText(error);
  if (text.startsWith("email_request_status_mismatch:")) {
    return { kind: "status", actual: text.slice("email_request_status_mismatch:".length) };
  }
  if (text.startsWith("email_request_revision_mismatch:")) {
    const parsed = Number.parseInt(text.slice("email_request_revision_mismatch:".length), 10);
    return { kind: "revision", actual: Number.isFinite(parsed) ? parsed : 0 };
  }
  return null;
};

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

const deliveryDetails = (card: EmailRequestItem) => ({
  ...(card.emailStatus === "sent" && card.rejectedRecipients?.length
    ? { rejectedRecipients: card.rejectedRecipients }
    : {}),
  ...(card.deliveryAttemptId && card.emailStatus !== "sent" ? { deliveryUnconfirmed: true } : {}),
});

const rejectionNotice = (recipients: readonly string[]) =>
  `Rejected: ${recipients.join(", ")}. Do not resend.`;

const resultOf = (card: EmailRequestItem): OrchestratorMcpComposeEmailResult => {
  const details = deliveryDetails(card);
  switch (card.emailStatus) {
    case "pending":
      return { ...pendingResult(card.id, card.draftRevision ?? 1), ...details };
    case "sent":
      return {
        status: "sent",
        turnItemId: card.id,
        ...details,
        message: details.rejectedRecipients
          ? `Email partially sent. ${rejectionNotice(details.rejectedRecipients)}`
          : "Email sent.",
        from: findAercAccount(card.accounts, card.draft.account)?.from ?? card.draft.account,
        to: card.draft.to,
        cc: card.draft.cc,
        bcc: card.draft.bcc,
        subject: card.draft.subject,
        edited: card.edited ?? [],
      };
    case "discarded":
    case "cancelled":
      return { status: card.emailStatus, turnItemId: card.id, ...details };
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
        readonly rejectedRecipients?: readonly string[];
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
    ...(outcome.rejectedRecipients
      ? [
          `The mail server accepted "${subject}" (${outcome.turnItemId}) from ${outcome.from} for only some recipients.`,
          rejectionNotice(outcome.rejectedRecipients),
        ]
      : [
          `The user sent the email "${subject}" (${outcome.turnItemId}) from ${outcome.from}${
            outcome.draft.to.length > 0 ? ` to ${outcome.draft.to.join(", ")}` : ""
          }.`,
          ...(outcome.draft.cc.length > 0 ? [`Cc: ${outcome.draft.cc.join(", ")}.`] : []),
          ...(outcome.draft.bcc.length > 0 ? [`Bcc: ${outcome.draft.bcc.join(", ")}.`] : []),
        ]),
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
      summary: outcome.rejectedRecipients ? `Partially sent “${subject}”` : `Sent “${subject}”`,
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

  const attachmentOps = makeEmailAttachmentOps({
    random,
    inbox,
    serverConfig,
    fileSystem,
    pathService,
    serverSettings,
  });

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

  // One mutation/send/discard per card at a time; the next one rereads the card after it.
  const gates = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const exclusive = Effect.fn("EmailRequests.exclusive")(function* <A, E>(
    turnItemId: string,
    effect: Effect.Effect<A, E>,
  ) {
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const gate = gates.get(turnItemId) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        gates.set(turnItemId, gate);
        gate.users++;
        return gate;
      }),
      (gate) => gate.semaphore.withPermit(effect),
      (gate) =>
        Effect.sync(() => {
          gate.users--;
          if (gate.users === 0) gates.delete(turnItemId);
        }),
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

  const reclaimCardOwnedBlobsOnClose = Effect.fnUntraced(function* (
    item: EmailRequestItem,
    retainedAttachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
  ) {
    yield* attachmentOps.reclaimRemovedDraftAttachments(
      item.threadId,
      cardOwnedAttachments(item),
      retainedAttachments,
    );
  });

  // In-process record of emails already delivered via SMTP whose `sent` event has not yet
  // committed, so retrying finalization completes without re-sending or accepting stale edits.
  interface PendingSentFinalization {
    readonly deliveryAttemptId: string;
    readonly rejectedRecipients?: readonly string[];
    readonly threadId: ThreadId;
    readonly runId: NonNullable<EmailRequestItem["runId"]>;
    readonly nodeId: NonNullable<EmailRequestItem["nodeId"]>;
    readonly accounts: ReadonlyArray<OrchestrationV2EmailAccount>;
    readonly initialDraft: OrchestrationV2EmailDraft;
    readonly draft: OrchestrationV2EmailDraft;
    readonly from: string;
    readonly edited: ReturnType<typeof diffDraftFields>;
    readonly nextRev: number;
    readonly seenRev: number;
    readonly lastEditedBy: "agent" | "user";
  }
  const pendingSentFinalizations = new Map<TurnItemId, PendingSentFinalization>();

  const effectiveCard = (card: EmailRequestItem): EmailRequestItem => {
    const sent = pendingSentFinalizations.get(card.id);
    return sent
      ? {
          ...card,
          emailStatus: "sent",
          draft: sent.draft,
          draftRevision: sent.nextRev,
          lastEditedBy: sent.lastEditedBy,
          edited: sent.edited,
          rejectedRecipients: sent.rejectedRecipients,
        }
      : card;
  };
  const reclaimedCancelledCards = new Set<TurnItemId>();

  const loadEmailCards = (threadId: ThreadId) =>
    threadManagement
      .getThreadRecords(threadId, ["turnItems", "runs"], {
        turnItemTypes: ["email_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.flatMap((records) =>
          Effect.gen(function* () {
            if (records.thread.deletedAt !== null) {
              pruneSessionSeenForThread(threadId, new Set());
              for (const item of records.turnItems) {
                reclaimedCancelledCards.delete(item.id);
              }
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
            for (const item of items) {
              if (
                item.emailStatus === "cancelled" &&
                (item.retainedAttachments?.length ?? 0) > 0 &&
                !reclaimedCancelledCards.has(item.id) &&
                !pendingSentFinalizations.has(item.id)
              ) {
                yield* reclaimCardOwnedBlobsOnClose(item, item.draft.attachments ?? []);
                reclaimedCancelledCards.add(item.id);
              }
            }
            return { thread: records.thread, items };
          }),
        ),
      );

  const recordWithClaims = Effect.fn("EmailRequests.recordWithClaims")(function* (
    paths: readonly string[],
    command: Extract<OrchestrationV2ServerCommand, { type: "email_request.record" }>,
  ) {
    return yield* threadManagement.dispatch(command).pipe(
      Effect.tapError(() => {
        if (paths.length === 0) return Effect.void;
        // A failed response can follow a successful commit. Keep all claims if ownership can't be checked.
        return threadManagement
          .getThreadRecords(command.threadId, ["turnItems"], {
            turnItemTypes: ["email_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.flatMap(({ turnItems }) => {
              const owner = turnItems.find(
                (candidate): candidate is EmailRequestItem =>
                  candidate.type === "email_request" && candidate.id === command.turnItemId,
              );
              return attachmentOps.cleanupStagedFiles(paths, owner);
            }),
            Effect.ignore,
          );
      }),
    );
  });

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
    return yield* exclusive(
      turnItemId,
      Effect.gen(function* () {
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
            return resultOf(effectiveCard(existing));
          }
        }
        const derivedReply =
          request.replyTo === undefined
            ? undefined
            : yield* buildReplyDerived(request.replyTo, accounts, request.replyAll === true);
        const explicitSender = request.from;
        const account =
          explicitSender !== undefined
            ? findAercAccount(accounts, explicitSender)
            : derivedReply?.suggestedAccount !== undefined
              ? (findAercAccount(accounts, derivedReply.suggestedAccount) ?? accounts[0])
              : accounts[0];
        if (account === undefined) {
          return yield* failure(
            "invalid_request",
            `No account matches from "${explicitSender}". Accounts: ${accounts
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
        const { attachments, stagedPaths } = yield* attachmentOps.resolveAgentAttachments(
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
        const initialBody = appendMissingInlineImageTokens(request.body, attachments);
        const initial: OrchestrationV2EmailDraft = {
          account: account.name,
          to: initialTo,
          cc: mergedCc,
          bcc: request.bcc ?? [],
          subject: request.subject || derivedReply?.suggestedSubject || "",
          body: initialBody,
          ...(derivedReply?.inReplyTo === undefined ? {} : { inReplyTo: derivedReply.inReplyTo }),
          ...(derivedReply?.references === undefined
            ? {}
            : { references: derivedReply.references }),
          ...(derivedReply?.replyTo === undefined ? {} : { replyTo: derivedReply.replyTo }),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
        yield* recordWithClaims(stagedPaths, {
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
        }).pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not record the email: ${errorMessage(error)}`),
          ),
        );
        recordSessionSeen(threadId, turnItemId, requestNamespace, 1);
        yield* Effect.annotateCurrentSpan({ "email_request.status": "pending" });
        return pendingResult(turnItemId, 1);
      }),
    );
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
          const current = effectiveCard(fresh);
          if (current.emailStatus !== "pending") return current;
          const currentRev = fresh.draftRevision ?? 1;
          const seenRev = fresh.agentSeenRevision ?? currentRev;
          if (
            fresh.deliveryAttemptId === undefined &&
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
                expectedEmailStatus: "pending",
                expectedDraftRevision: currentRev,
              })
              .pipe(
                Effect.catchIf(
                  (error) => parseOrchestratorGuardMismatch(error) !== null,
                  () => Effect.void,
                ),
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
        ...deliveryDetails(item),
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
          if (pendingSentFinalizations.has(target.item.id)) {
            return yield* failure(
              "invalid_request",
              `Email draft "${target.item.id}" was already sent and cannot be edited.`,
            );
          }
          const item = yield* loadCard(threadId, target.item.id).pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not read email draft: ${errorMessage(error)}`),
            ),
          );
          if (item === undefined || item.runId === null || item.nodeId === null) {
            return yield* failure("invalid_request", `Email draft "${target.item.id}" not found.`);
          }
          if (item.deliveryAttemptId) {
            return yield* failure(
              "invalid_request",
              "Delivery is unconfirmed. This email cannot be edited or resent.",
            );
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
            if (request.to === undefined) {
              if (switchingReplyTarget) {
                // Always replace `To` when switching reply targets so a target with no usable sender
                // never silently retains the previous draft's recipient.
                nextTo = derived.suggestedTo;
              } else if (nextTo.length === 0 && derived.suggestedTo.length > 0) {
                nextTo = derived.suggestedTo;
              }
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
            if (request.subject === undefined) {
              if (switchingReplyTarget) {
                nextSubject = derived.suggestedSubject;
              } else if (!nextSubject.trim() && derived.suggestedSubject) {
                nextSubject = derived.suggestedSubject;
              }
            }
          }

          const removeIds = new Set(request.removeAttachmentIds ?? []);
          const keptAttachments: Array<OrchestrationV2EmailAttachment> = (
            item.draft.attachments ?? []
          ).filter((att) => !removeIds.has(att.id));
          const addedResult =
            request.addAttachments && request.addAttachments.length > 0
              ? yield* attachmentOps.resolveAgentAttachments(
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
          yield* validateAttachmentTotals(
            nextAttachments,
            (detail) => failure("invalid_request", detail),
            cardOwnedAttachments(item),
          ).pipe(Effect.tapError(() => attachmentOps.cleanupStagedFiles(addedResult.stagedPaths)));

          if (removeIds.size > 0) {
            const readdedInlineIds = new Set(
              addedResult.attachments
                .filter((att) => att.disposition === "inline")
                .map((att) => att.id),
            );
            const removedInlineIds = (item.draft.attachments ?? [])
              .filter(
                (att) =>
                  att.disposition === "inline" &&
                  removeIds.has(att.id) &&
                  !readdedInlineIds.has(att.id),
              )
              .map((att) => att.id);
            for (const removedId of removedInlineIds) {
              nextBody = removeEmailImageReferences(nextBody, removedId);
            }
          }
          nextBody = appendMissingInlineImageTokens(nextBody, addedResult.attachments);
          let finalAttachments = nextAttachments;
          if (
            nextBody !== item.draft.body &&
            nextAttachments.some((att) => att.disposition === "inline")
          ) {
            const previouslyReferenced = renderedEmailImageIds(item.draft.body);
            const nextReferenced = renderedEmailImageIds(nextBody);
            const newlyAddedIds = new Set(addedResult.attachments.map((att) => att.id));
            finalAttachments = nextAttachments.filter(
              (att) =>
                att.disposition !== "inline" ||
                newlyAddedIds.has(att.id) ||
                !previouslyReferenced.has(att.id) ||
                nextReferenced.has(att.id),
            );
          }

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
            ...(finalAttachments.length > 0 ? { attachments: finalAttachments } : {}),
          };
          if (draftsEqual(item.draft, nextDraft)) {
            yield* attachmentOps.cleanupStagedFiles(addedResult.stagedPaths);
            return {
              status: "updated" as const,
              turnItemId: item.id,
              revision: currentRev,
              draft: toDraftView(item.draft, item.accounts),
            };
          }
          const nextRev = currentRev + 1;
          const editKey = yield* random.uuidV4();
          yield* recordWithClaims(addedResult.stagedPaths, {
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
            expectedEmailStatus: "pending",
            expectedDraftRevision: currentRev,
          }).pipe(
            Effect.mapError((error) => {
              const mismatch = parseOrchestratorGuardMismatch(error);
              if (mismatch?.kind === "status") {
                return failure(
                  "invalid_request",
                  `Email draft "${item.id}" is already ${mismatch.actual} and cannot be edited.`,
                );
              }
              if (mismatch?.kind === "revision") {
                return failure(
                  "conflict",
                  `Draft revision mismatch (server is at revision ${mismatch.actual}). Call read_email_draft first and retry.`,
                );
              }
              return failure(
                "orchestration_error",
                `Could not save email draft edits: ${errorMessage(error)}`,
              );
            }),
          );
          recordSessionSeen(threadId, item.id, requestNamespace, nextRev);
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
        const loaded = yield* loadEmailCards(input.threadId).pipe(
          Effect.mapError((cause) => new EmailRequestError({ reason: "load_failed", cause })),
        );
        const item = loaded.items.find((candidate) => candidate.id === input.turnItemId);
        const pendingSent = pendingSentFinalizations.get(input.turnItemId);
        if (pendingSent !== undefined) {
          if (item !== undefined && item.emailStatus === "sent") {
            pendingSentFinalizations.delete(input.turnItemId);
            return yield* new EmailRequestError({ reason: "already_answered" });
          }
          // Try once to commit the already-delivered send before rejecting the stale edit; if
          // committing still fails, surface `record_failed` so the client keeps the card retryable.
          yield* finalizeSentRecord(input.turnItemId, pendingSent, 0);
          if (item !== undefined) {
            yield* reclaimCardOwnedBlobsOnClose(item, pendingSent.draft.attachments ?? []);
          }
          clearSessionSeenForCard(input.turnItemId);
          return yield* new EmailRequestError({ reason: "already_answered" });
        }
        if (item === undefined || item.runId === null || item.nodeId === null) {
          return yield* new EmailRequestError({ reason: "not_found" });
        }
        if (item.deliveryAttemptId)
          return yield* new EmailRequestError({ reason: "delivery_unknown" });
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
          yield* attachmentOps.normalizeClientAttachments(
            input.threadId,
            cardOwnedAttachments(item),
            input.draft.attachments ?? [],
            "save",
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
          yield* attachmentOps.cleanupStagedFiles(claimedPaths);
          return {
            draft: item.draft,
            revision: currentRev,
            lastEditedBy: item.lastEditedBy ?? "agent",
          };
        }
        const nextRev = currentRev + 1;
        const updateKey = yield* random.uuidV4();
        const dispatchError = yield* recordWithClaims(claimedPaths, {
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
          expectedEmailStatus: "pending",
          expectedDraftRevision: currentRev,
        }).pipe(
          Effect.as(null as unknown),
          Effect.catch((cause) => Effect.succeed(cause)),
        );
        if (dispatchError !== null) {
          const mismatch = parseOrchestratorGuardMismatch(dispatchError);
          if (mismatch?.kind === "status") {
            return yield* new EmailRequestError({ reason: "already_answered" });
          }
          if (mismatch?.kind === "revision") {
            const latest = yield* loadCard(input.threadId, item.id).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            return yield* new EmailRequestError({
              reason: "draft_conflict",
              detail: `Expected revision ${input.baseRevision}, server is at revision ${latest?.draftRevision ?? mismatch.actual}.`,
              ...(latest !== undefined
                ? { currentDraft: latest.draft, currentRevision: latest.draftRevision ?? 1 }
                : {}),
            });
          }
          return yield* new EmailRequestError({
            reason: "draft_save_failed",
            cause: dispatchError,
          });
        }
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

  const finalizeSentRecord = Effect.fn("EmailRequests.finalizeSentRecord")(function* (
    turnItemId: TurnItemId,
    outcome: PendingSentFinalization,
    retryCount = 4,
  ) {
    const commit = threadManagement
      .dispatch({
        type: "email_request.record",
        commandId: CommandId.make(`email-request:${turnItemId}:sent:${outcome.deliveryAttemptId}`),
        expectedDeliveryAttemptId: outcome.deliveryAttemptId,
        threadId: outcome.threadId,
        runId: outcome.runId,
        nodeId: outcome.nodeId,
        turnItemId,
        accounts: outcome.accounts,
        draft: outcome.draft,
        initialDraft: outcome.initialDraft,
        draftRevision: outcome.nextRev,
        agentSeenRevision: outcome.seenRev,
        lastEditedBy: outcome.lastEditedBy,
        emailStatus: "sent",
        rejectedRecipients: outcome.rejectedRecipients,
        edited: outcome.edited,
        wake: {
          messageId: MessageId.make(`message:email-request:${turnItemId}`),
          ...outcomeNotice({
            status: "sent",
            ...(outcome.rejectedRecipients
              ? { rejectedRecipients: outcome.rejectedRecipients }
              : {}),
            turnItemId,
            from: outcome.from,
            draft: outcome.draft,
            edited: outcome.edited,
          }),
        },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new EmailRequestError({
              reason: "record_failed",
              detail:
                "The email was delivered, but saving the sent status failed. Retry to finalize without resending.",
              cause,
            }),
        ),
      );
    yield* retryCount > 0
      ? commit.pipe(
          Effect.retry({ schedule: Schedule.exponential("200 millis"), times: retryCount }),
        )
      : commit;
    pendingSentFinalizations.delete(turnItemId);
  });

  const answerOnce = Effect.fn("EmailRequests.answerOnce")(function* (
    input: EmailRequestAnswerInput,
  ) {
    const loaded = yield* loadEmailCards(input.threadId).pipe(
      Effect.mapError((cause) => new EmailRequestError({ reason: "load_failed", cause })),
    );
    const item = loaded.items.find((candidate) => candidate.id === input.turnItemId);
    if (item === undefined || item.runId === null || item.nodeId === null) {
      pendingSentFinalizations.delete(input.turnItemId);
      return yield* new EmailRequestError({ reason: "not_found" });
    }
    const pendingSent = pendingSentFinalizations.get(item.id);
    if (pendingSent !== undefined) {
      if (item.emailStatus === "sent") {
        pendingSentFinalizations.delete(item.id);
        return yield* new EmailRequestError({ reason: "already_answered" });
      }
      if (input.answer.type !== "send") {
        // Commit the already-delivered send before rejecting discard; if committing still fails,
        // surface `record_failed` so the client keeps the card retryable instead of silently closing.
        yield* finalizeSentRecord(item.id, pendingSent, 0);
        yield* reclaimCardOwnedBlobsOnClose(item, pendingSent.draft.attachments ?? []);
        clearSessionSeenForCard(item.id);
        return yield* new EmailRequestError({ reason: "already_answered" });
      }
      yield* finalizeSentRecord(item.id, pendingSent);
      yield* reclaimCardOwnedBlobsOnClose(item, pendingSent.draft.attachments ?? []);
      clearSessionSeenForCard(item.id);
      return;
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

    if (input.answer.type === "close_unconfirmed") {
      if (item.deliveryAttemptId !== input.answer.deliveryAttemptId) {
        return yield* new EmailRequestError({ reason: "already_answered" });
      }
      yield* threadManagement
        .dispatch({
          type: "email_request.record",
          commandId: CommandId.make(`email-request:${item.id}:close:${item.deliveryAttemptId}`),
          threadId: input.threadId,
          runId,
          nodeId,
          turnItemId: item.id,
          accounts: item.accounts,
          draft: item.draft,
          emailStatus: "cancelled",
          expectedEmailStatus: "pending",
          expectedDraftRevision: currentRev,
          deliveryAttemptId: item.deliveryAttemptId,
          expectedDeliveryAttemptId: item.deliveryAttemptId,
        })
        .pipe(
          Effect.mapError((cause) => new EmailRequestError({ reason: "delivery_unknown", cause })),
        );
      yield* reclaimCardOwnedBlobsOnClose(item, item.draft.attachments ?? []);
      clearSessionSeenForCard(item.id);
      return;
    }
    if (item.deliveryAttemptId) return yield* new EmailRequestError({ reason: "delivery_unknown" });

    if (input.answer.type === "discard") {
      let discardedDraft = item.draft;
      let discardClaimedPaths: ReadonlyArray<string> = [];
      if (input.answer.draft !== undefined) {
        const incoming = input.answer.draft;
        const normalized = yield* attachmentOps.normalizeClientAttachments(
          input.threadId,
          cardOwnedAttachments(item),
          incoming.attachments ?? [],
          "discard",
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
      const discardError = yield* recordWithClaims(discardClaimedPaths, {
        type: "email_request.record",
        commandId: CommandId.make(`email-request:${item.id}:discarded`),
        threadId: input.threadId,
        runId,
        nodeId,
        turnItemId: item.id,
        accounts: item.accounts,
        draft: discardedDraft,
        initialDraft: item.initialDraft ?? item.draft,
        draftRevision: nextRev,
        agentSeenRevision: seenRev,
        lastEditedBy: draftsEqual(item.draft, discardedDraft)
          ? (item.lastEditedBy ?? "agent")
          : "user",
        emailStatus: "discarded",
        expectedEmailStatus: "pending",
        expectedDraftRevision: currentRev,
        edited,
        wake: {
          messageId: MessageId.make(`message:email-request:${item.id}`),
          ...outcomeNotice({
            status: "discarded",
            turnItemId: item.id,
            draft: discardedDraft,
            edited,
          }),
        },
      }).pipe(
        Effect.as(null as unknown),
        Effect.catch((cause) => Effect.succeed(cause)),
      );
      if (discardError !== null) {
        const mismatch = parseOrchestratorGuardMismatch(discardError);
        if (mismatch?.kind === "status") {
          return yield* new EmailRequestError({ reason: "already_answered" });
        }
        if (mismatch?.kind === "revision") {
          const latest = yield* loadCard(input.threadId, item.id).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          return yield* new EmailRequestError({
            reason: "draft_conflict",
            detail: `Draft has newer edits (expected revision ${input.baseRevision}, server is at revision ${latest?.draftRevision ?? mismatch.actual}). Review the latest draft before continuing.`,
            ...(latest !== undefined
              ? { currentDraft: latest.draft, currentRevision: latest.draftRevision ?? 1 }
              : {}),
          });
        }
        return yield* new EmailRequestError({ reason: "discard_failed", cause: discardError });
      }
      yield* reclaimCardOwnedBlobsOnClose(item, discardedDraft.attachments ?? []);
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
    if (!Mailer.hasValidRecipients(incoming)) {
      return yield* new EmailRequestError({ reason: "invalid_recipient" });
    }
    const isDelivered = deliveredAttachmentFilter(incoming.body);
    // Don't claim a pending upload the user already removed from the message.
    const activeIncomingAttachments = (incoming.attachments ?? []).filter(
      (att) =>
        isDelivered(att) ||
        att.source.kind !== "uploaded" ||
        !att.source.attachmentId.startsWith("pending-"),
    );
    const { attachments: normalizedAttachments, claimedPaths } =
      yield* attachmentOps.normalizeClientAttachments(
        input.threadId,
        cardOwnedAttachments(item),
        activeIncomingAttachments,
        "send",
      );
    const deliveredAttachments = normalizedAttachments.filter(isDelivered);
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
      ...(deliveredAttachments.length > 0 ? { attachments: deliveredAttachments } : {}),
    };
    const editable =
      normalizedAttachments.length === deliveredAttachments.length
        ? sent
        : { ...sent, attachments: normalizedAttachments };
    const resolvedAttachments = yield* attachmentOps
      .resolveAttachmentsForSend(input.threadId, deliveredAttachments)
      .pipe(Effect.tapError(() => attachmentOps.cleanupStagedFiles(claimedPaths)));
    const deliveryAttemptId = yield* random.uuidV4();
    const from = findAercAccount(item.accounts, sent.account)?.from ?? sent.account;
    const edited = diffDraftFields(baseline, sent);
    const changed = !draftsEqual(item.draft, editable);
    const nextRev = changed ? currentRev + 1 : currentRev;
    const approved: PendingSentFinalization = {
      deliveryAttemptId,
      threadId: input.threadId,
      runId,
      nodeId,
      accounts: item.accounts,
      initialDraft: item.initialDraft ?? item.draft,
      draft: sent,
      from,
      edited,
      nextRev,
      seenRev,
      lastEditedBy: changed ? "user" : (item.lastEditedBy ?? "agent"),
    };
    const attempt = {
      type: "email_request.record",
      threadId: input.threadId,
      runId,
      nodeId,
      turnItemId: item.id,
      accounts: item.accounts,
      draft: editable,
      initialDraft: approved.initialDraft,
      draftRevision: nextRev,
      agentSeenRevision: seenRev,
      lastEditedBy: approved.lastEditedBy,
      emailStatus: "pending",
      expectedEmailStatus: "pending",
    } as const;
    // Only the live caller that committed this fresh attempt may enter SMTP. Never replay it on recovery.
    yield* recordWithClaims(claimedPaths, {
      ...attempt,
      commandId: CommandId.make(`email-request:${item.id}:start:${deliveryAttemptId}`),
      deliveryAttemptId,
      expectedDraftRevision: currentRev,
    }).pipe(
      Effect.mapError((cause) => new EmailRequestError({ reason: "draft_save_failed", cause })),
    );
    const { rejectedRecipients } = yield* mailer.send(sent, resolvedAttachments).pipe(
      Effect.tapError((error) =>
        error.reason === "delivery_unknown"
          ? Effect.void
          : threadManagement
              .dispatch({
                ...attempt,
                commandId: CommandId.make(`email-request:${item.id}:reject:${deliveryAttemptId}`),
                expectedDeliveryAttemptId: deliveryAttemptId,
                expectedDraftRevision: nextRev,
              })
              .pipe(
                Effect.mapError(
                  (cause) => new EmailRequestError({ reason: "delivery_unknown", cause }),
                ),
              ),
      ),
    );
    const outcome = rejectedRecipients.length > 0 ? { ...approved, rejectedRecipients } : approved;
    pendingSentFinalizations.set(item.id, outcome);
    yield* finalizeSentRecord(item.id, outcome);
    yield* reclaimCardOwnedBlobsOnClose(item, sent.attachments ?? []);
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

  const readDraftAttachment: EmailRequests["Service"]["readDraftAttachment"] = Effect.fn(
    "EmailRequests.readDraftAttachment",
  )(function* ({ threadId, request }) {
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
        return effectiveCard(fresh);
      }),
    );
    const attachment = (item.draft.attachments ?? []).find(
      (candidate) => candidate.id === request.attachmentId,
    );
    if (attachment === undefined) {
      return yield* failure(
        "invalid_request",
        `No attachment "${request.attachmentId}" exists on email draft "${item.id}". Call read_email_draft to list current attachment IDs.`,
      );
    }
    const offset = request.offset ?? 0;
    const range = yield* attachmentOps
      .readAttachmentRange(threadId, attachment, {
        offset,
        maxBytes: DRAFT_ATTACHMENT_CHUNK_BYTES,
        includeImage: request.includeImage !== false,
      })
      .pipe(
        Effect.mapError((error) =>
          failure(
            "invalid_request",
            error.detail ??
              `Attachment "${attachment.filename}" is no longer available on disk (it may have been removed or discarded).`,
          ),
        ),
      );
    if (range.outOfBounds) {
      return yield* failure(
        "invalid_request",
        `Offset ${offset} is out of bounds for "${attachment.filename}" (${range.totalBytes} bytes).`,
      );
    }
    const { totalBytes, contentType, slice, fullImageMime, contentVersion } = range;
    if (
      (offset > 0 || request.contentVersion !== undefined) &&
      request.contentVersion !== contentVersion
    ) {
      return yield* failure(
        "invalid_request",
        "Missing or stale attachment contentVersion. Restart at offset 0.",
      );
    }
    const metadata = {
      turnItemId: item.id,
      attachmentId: attachment.id,
      contentVersion,
      filename: attachment.filename,
      contentType,
      disposition: attachment.disposition ?? "attachment",
      totalBytes,
      untrusted: true as const,
    };
    if (fullImageMime !== null) {
      return {
        result: {
          ...metadata,
          imageIncluded: true as const,
          nextOffset: null,
        },
        images: [{ data: slice, mimeType: fullImageMime }],
      };
    }
    if (isTextLikeAttachment(contentType, attachment.filename)) {
      const safeRelEnd =
        offset + slice.byteLength < totalBytes
          ? trimIncompleteTrailingUtf8(slice)
          : slice.byteLength;
      const textSlice = slice.subarray(0, safeRelEnd);
      const decoded = yield* Effect.try({
        try: () =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: offset > 0 }).decode(textSlice),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null as string | null));
      if (decoded !== null) {
        const nextEnd = offset + safeRelEnd;
        return {
          result: {
            ...metadata,
            text: decoded,
            nextOffset: nextEnd < totalBytes ? nextEnd : null,
          },
          images: [],
        };
      }
    }
    const end = offset + slice.byteLength;
    return {
      result: {
        ...metadata,
        base64: Buffer.from(slice).toString("base64"),
        nextOffset: end < totalBytes ? end : null,
      },
      images: [],
    };
  });

  return EmailRequests.of({
    draft,
    readDraft,
    editDraft,
    readDraftAttachment,
    updateDraft,
    answer,
    searchInbox,
    resolveReply,
  });
});

export const layer = Layer.effect(EmailRequests, make);
