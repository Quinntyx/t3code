import type {
  EmailRequestAnswerInput,
  EmailRequestUpdateDraftInput,
  EmailRequestUpdateDraftResult,
  EmailResolveReplyResult,
  OrchestrationV2EmailAccount,
  OrchestrationV2EmailAttachment,
  OrchestrationV2EmailDraft,
  OrchestrationV2EmailReplyContext,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  extractEmailAddress,
  extractEmailImageAttachmentIds,
  insertEmailImageInMarkdown,
  isInlineImageMimeType,
  parseEmailAddressList,
  removeEmailImageReferences,
} from "@t3tools/shared/emailText";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { ThreadStructure, ThreadStructureVisibleTurnItem } from "./state/models.ts";

export type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

export const EMAIL_DELIVERY_UNCONFIRMED = msg(
  "Delivery is unconfirmed. Check your sent mail before composing another message.",
);
export const EMAIL_REQUEST_NO_PERMISSION_NOTE = msg(
  "Only a session that can run agents here can send this.",
);
export const EMAIL_REQUEST_PRIVACY_NOTE = msg(
  "Sends from your own mail account, only when you press Send.",
);
export const MAX_EMAIL_ATTACHMENTS = 20;
export const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** The editable fields, with address lists as the text the user types. */
export interface EmailComposerFields {
  readonly account: string;
  readonly to: string;
  readonly cc: string;
  readonly bcc: string;
  readonly subject: string;
  readonly body: string;
  readonly replyTo?: OrchestrationV2EmailReplyContext | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: ReadonlyArray<string> | undefined;
  readonly attachments: ReadonlyArray<OrchestrationV2EmailAttachment>;
}

/**
 * Splits a typed RFC 5322 address list on commas, semicolons and new lines, preserving
 * quoted display names (with `\` escapes), comments, and `<...>` route-addrs.
 */
export function parseAddressList(text: string): ReadonlyArray<string> {
  return parseEmailAddressList(text);
}

const formatAddressList = (addresses: ReadonlyArray<string>) => addresses.join(", ");

export function emailComposerFields(draft: OrchestrationV2EmailDraft): EmailComposerFields {
  return {
    account: draft.account,
    to: formatAddressList(draft.to),
    cc: formatAddressList(draft.cc),
    bcc: formatAddressList(draft.bcc),
    subject: draft.subject,
    body: draft.body,
    ...(draft.replyTo !== undefined ? { replyTo: draft.replyTo } : {}),
    ...(draft.inReplyTo !== undefined ? { inReplyTo: draft.inReplyTo } : {}),
    ...(draft.references !== undefined ? { references: draft.references } : {}),
    attachments: draft.attachments ?? [],
  };
}

export function emailDraftFromFields(fields: EmailComposerFields): OrchestrationV2EmailDraft {
  return {
    account: fields.account,
    to: parseAddressList(fields.to),
    cc: parseAddressList(fields.cc),
    bcc: parseAddressList(fields.bcc),
    subject: fields.subject.trim(),
    body: fields.body,
    ...(fields.inReplyTo !== undefined ? { inReplyTo: fields.inReplyTo } : {}),
    ...(fields.references !== undefined && fields.references.length > 0
      ? { references: fields.references }
      : {}),
    ...(fields.replyTo !== undefined ? { replyTo: fields.replyTo } : {}),
    ...(fields.attachments.length > 0 ? { attachments: fields.attachments } : {}),
  };
}

function normalizeDraftForComparison(draft: OrchestrationV2EmailDraft) {
  return {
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
  };
}

export function emailDraftsEqual(
  left: OrchestrationV2EmailDraft,
  right: OrchestrationV2EmailDraft,
): boolean {
  return (
    JSON.stringify(normalizeDraftForComparison(left)) ===
    JSON.stringify(normalizeDraftForComparison(right))
  );
}

/** Inserts an inline email image Markdown token at `cursorOffset` (or EOF), snapping outside code fences. */
export function insertEmailInlineImage(
  body: string,
  attachmentId: string,
  alt: string,
  cursorOffset?: number,
): { readonly body: string; readonly cursor: number } {
  return insertEmailImageInMarkdown(
    body,
    attachmentId,
    alt,
    cursorOffset === undefined ? undefined : Math.trunc(cursorOffset),
  );
}

/** Returns the cursor offset right after an inserted inline image token for sequential batch uploads. */
export function nextEmailInlineImageCursor(body: string, attachmentId: string): number {
  const tokenNeedle = `t3-email-image://${attachmentId})`;
  const tokenPos = body.indexOf(tokenNeedle);
  return tokenPos >= 0 ? tokenPos + tokenNeedle.length : body.length;
}

export interface EmailAttachmentChipState {
  readonly isInline: boolean;
  readonly isInBody: boolean;
  readonly isDetachedInline: boolean;
  readonly canInline: boolean;
  readonly previewStorageId: string | null;
}

/** Derives shared inline/detached/preview UI state for an email attachment chip across web and mobile. */
export function deriveEmailAttachmentChipState(
  attachment: OrchestrationV2EmailAttachment,
  referencedInlineIds: ReadonlySet<string>,
): EmailAttachmentChipState {
  const isInline = attachment.disposition === "inline";
  const isInBody = isInline && referencedInlineIds.has(attachment.id);
  const canInline = isInlineImageMimeType(attachment.mimeType);
  const previewStorageId = canInline
    ? attachment.source.kind === "uploaded"
      ? attachment.source.attachmentId
      : (attachment.source.stagedAttachmentId ?? null)
    : null;
  return {
    isInline,
    isInBody,
    isDetachedInline: isInline && !isInBody,
    canInline,
    previewStorageId,
  };
}

/** Removes an attachment and strips any matching inline image token from the Markdown body. */
export function removeEmailAttachment(
  fields: EmailComposerFields,
  attachmentId: string,
): EmailComposerFields {
  const target = fields.attachments.find((att) => att.id === attachmentId);
  const nextAttachments = fields.attachments.filter((att) => att.id !== attachmentId);
  const nextBody =
    target?.disposition === "inline"
      ? removeEmailImageReferences(fields.body, attachmentId)
      : fields.body;
  return {
    ...fields,
    body: nextBody,
    attachments: nextAttachments,
  };
}

/** Toggles or explicitly sets a raster image attachment's inline CID state and Markdown token. */
export function toggleEmailAttachmentInline(
  fields: EmailComposerFields,
  attachmentId: string,
  options?: {
    readonly cursorOffset?: number;
    readonly action?: "toggle" | "inline" | "attachment";
  },
): EmailComposerFields {
  const target = fields.attachments.find((att) => att.id === attachmentId);
  if (target === undefined || !isInlineImageMimeType(target.mimeType)) return fields;
  const currentlyInline = target.disposition === "inline";
  const existingRefs = new Set(extractEmailImageAttachmentIds(fields.body));
  const referencedInBody = existingRefs.has(attachmentId);
  const mode =
    options?.action === "inline" || options?.action === "attachment"
      ? options.action
      : currentlyInline && referencedInBody
        ? "attachment"
        : "inline";
  if (mode === "attachment") {
    const nextAttachments = fields.attachments.map((att) => {
      if (att.id !== attachmentId) return att;
      const { disposition: _disp, contentId: _cid, ...rest } = att;
      return rest;
    });
    return {
      ...fields,
      body: removeEmailImageReferences(fields.body, attachmentId),
      attachments: nextAttachments,
    };
  }
  const nextAttachments: Array<OrchestrationV2EmailAttachment> = fields.attachments.map((att) =>
    att.id !== attachmentId
      ? att
      : {
          ...att,
          disposition: "inline" as const,
          contentId: att.contentId ?? `${att.id}@t3code.inline`,
        },
  );
  const nextBody = referencedInBody
    ? fields.body
    : insertEmailInlineImage(fields.body, attachmentId, target.filename, options?.cursorOffset)
        .body;
  return {
    ...fields,
    body: nextBody,
    attachments: nextAttachments,
  };
}

/**
 * Merges a resolved inbox reply target into composer fields.
 * Always replaces `to`, `cc`, and `bcc` so switching reply targets can never silently retain
 * unrelated recipients from a previous draft when the new target has no usable sender.
 */
export function applyResolvedEmailReply(
  current: EmailComposerFields,
  accounts: ReadonlyArray<OrchestrationV2EmailAccount>,
  resolved: EmailResolveReplyResult,
  replyAll: boolean,
): EmailComposerFields {
  const nextAccount =
    resolved.suggestedAccount &&
    accounts.some((candidate) => candidate.name === resolved.suggestedAccount)
      ? resolved.suggestedAccount
      : current.account;
  const nextToList = resolved.suggestedTo;
  const nextTo = formatAddressList(nextToList);
  const nextToSet = new Set(nextToList.map(extractEmailAddress));
  const nextCc = replyAll
    ? formatAddressList(
        resolved.suggestedCc.filter((addr) => !nextToSet.has(extractEmailAddress(addr))),
      )
    : "";
  const nextSubject = resolved.suggestedSubject;
  return {
    ...current,
    account: nextAccount,
    to: nextTo,
    cc: nextCc,
    bcc: "",
    subject: nextSubject,
    replyTo: resolved.replyTo,
    inReplyTo: resolved.inReplyTo,
    references: resolved.references,
  };
}

export interface EmailAttachmentCandidate {
  readonly name: string;
  readonly sizeBytes: number;
}

export type EmailAttachmentBatchValidation<T extends EmailAttachmentCandidate> =
  | { readonly ok: true; readonly accepted: ReadonlyArray<T>; readonly error: null }
  | { readonly ok: false; readonly accepted: ReadonlyArray<T>; readonly error: string };

/**
 * Validates incoming attachment candidates against per-file emptiness, count, and total size caps.
 */
export function validateEmailAttachmentBatch<T extends EmailAttachmentCandidate>(
  existingAttachments: ReadonlyArray<Pick<OrchestrationV2EmailAttachment, "sizeBytes">>,
  candidates: ReadonlyArray<T>,
  resolve: MFunctionType = mFallback,
  inFlight: { readonly count: number; readonly bytes: number } = { count: 0, bytes: 0 },
): EmailAttachmentBatchValidation<T> {
  const accepted: Array<T> = [];
  let runningCount = existingAttachments.length + Math.max(0, inFlight.count);
  let runningBytes =
    existingAttachments.reduce((sum, att) => sum + att.sizeBytes, 0) + Math.max(0, inFlight.bytes);
  let error: string | null = null;

  for (const file of candidates) {
    if (file.sizeBytes <= 0) {
      error ??= resolve(msg("Cannot attach an empty file."));
      continue;
    }
    if (runningCount >= MAX_EMAIL_ATTACHMENTS) {
      error ??= resolve(
        msg("At most {max} attachments are allowed per email.", { max: MAX_EMAIL_ATTACHMENTS }),
      );
      continue;
    }
    if (file.sizeBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      error ??= resolve(
        msg("{name} exceeds the 25 MB email attachment limit.", { name: file.name }),
      );
      continue;
    }
    if (runningBytes + file.sizeBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      error ??= resolve(msg("Total attachments exceed the 25 MB email limit."));
      continue;
    }
    runningCount += 1;
    runningBytes += file.sizeBytes;
    accepted.push(file);
  }

  return error === null ? { ok: true, accepted, error: null } : { ok: false, accepted, error };
}

export type EmailDraftSyncResult =
  | { readonly ok: true; readonly result: EmailRequestUpdateDraftResult }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly currentDraft?: OrchestrationV2EmailDraft | undefined;
      readonly currentRevision?: number | undefined;
      readonly error?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly conflict: false;
      readonly closed?: boolean | undefined;
      readonly error?: string | undefined;
    };

export interface EmailDraftSyncTransport {
  readonly updateDraft: (input: EmailRequestUpdateDraftInput) => Promise<EmailDraftSyncResult>;
}

/**
 * Classifies an `updateEmailDraft` RPC failure into a conflict (carrying authoritative server state
 * when present), terminal closure (`already_answered` / `not_found`), or retryable save error.
 */
export function interpretEmailDraftUpdateFailure(
  failure: unknown,
  resolve: MFunctionType = mFallback,
): Exclude<EmailDraftSyncResult, { readonly ok: true }> {
  const reason =
    typeof failure === "object" &&
    failure !== null &&
    "reason" in failure &&
    typeof failure.reason === "string"
      ? failure.reason
      : undefined;
  if (reason === "draft_conflict") {
    const obj = failure as {
      readonly currentDraft?: OrchestrationV2EmailDraft;
      readonly currentRevision?: number;
    };
    return {
      ok: false,
      conflict: true,
      ...(obj.currentDraft !== undefined ? { currentDraft: obj.currentDraft } : {}),
      ...(typeof obj.currentRevision === "number" ? { currentRevision: obj.currentRevision } : {}),
    };
  }
  if (reason === "already_answered" || reason === "not_found") {
    return { ok: false, conflict: false, closed: true };
  }
  return {
    ok: false,
    conflict: false,
    error: emailRequestFailureMessage(failure, resolve),
  };
}

/**
 * Returns all local pending email drafts for the active thread in chronological order.
 * Prefers the history-independent `pendingEmailRequests` projection list when available and merges
 * any local pending rows from `visibleTurnItems` so older drafts never vanish on history paging.
 */
export function derivePendingEmailRequests(
  source:
    | Pick<ThreadStructure, "visibleTurnItems" | "pendingEmailRequests">
    | ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ReadonlyArray<EmailRequestItem> {
  const byId = new Map<string, EmailRequestItem>();
  const isRowList = Array.isArray(source);
  const rows: ReadonlyArray<ThreadStructureVisibleTurnItem> = isRowList
    ? source
    : (source as Pick<ThreadStructure, "visibleTurnItems" | "pendingEmailRequests">)
        .visibleTurnItems;
  const projected = isRowList
    ? undefined
    : (source as Pick<ThreadStructure, "visibleTurnItems" | "pendingEmailRequests">)
        .pendingEmailRequests;
  if (projected !== undefined) {
    for (const item of projected) {
      if (item.emailStatus === "pending") {
        byId.set(item.id, item);
      }
    }
  }
  for (const row of rows) {
    if (
      row.visibility === "local" &&
      row.item.type === "email_request" &&
      row.item.emailStatus === "pending"
    ) {
      const existing = byId.get(row.item.id);
      if (
        existing === undefined ||
        (row.item.draftRevision ?? 1) >= (existing.draftRevision ?? 1)
      ) {
        byId.set(row.item.id, row.item);
      }
    }
  }
  return Array.from(byId.values()).sort((left, right) => left.ordinal - right.ordinal);
}

const hasRecipients = (draft: OrchestrationV2EmailDraft) =>
  draft.to.length + draft.cc.length + draft.bcc.length > 0;

export type EmailRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "sent" | "discarded" | "ended";
      readonly label: string;
    };

const recipientSummary = (draft: OrchestrationV2EmailDraft, resolve: MFunctionType) => {
  const [first, ...rest] = [...draft.to, ...draft.cc, ...draft.bcc];
  if (first === undefined) return resolve(msg("no one"));
  const name = (/^\s*"?([^"<]+?)"?\s*</.exec(first)?.[1] ?? first).trim();
  return rest.length === 0
    ? name
    : resolve(msg("{name} and {count} more", { name, count: rest.length }));
};

/**
 * `visibility` is the projected row's: a draft inherited from another
 * thread (a fork) can only be sent where it was drafted.
 */
export function emailRequestDisplay(
  item: Pick<
    EmailRequestItem,
    "emailStatus" | "draft" | "deliveryAttemptId" | "rejectedRecipients"
  >,
  visibility: "local" | "inherited" | "synthetic",
  resolve: MFunctionType = mFallback,
): EmailRequestDisplay {
  const subject = item.draft.subject.trim() || resolve(msg("(no subject)"));
  switch (item.emailStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("{subject} · Waiting in the original thread", { subject })),
          };
    case "sent":
      return {
        kind: "answered",
        outcome: "sent",
        label: item.rejectedRecipients?.length
          ? resolve(
              msg("Partially sent “{subject}” · Rejected: {recipients}", {
                subject,
                recipients: item.rejectedRecipients.join(", "),
              }),
            )
          : resolve(
              msg("Sent “{subject}” to {recipients}", {
                subject,
                recipients: recipientSummary(item.draft, resolve),
              }),
            ),
      };
    case "discarded":
      return {
        kind: "answered",
        outcome: "discarded",
        label: resolve(msg("Discarded “{subject}”", { subject })),
      };
    case "cancelled":
      return {
        kind: "answered",
        outcome: "ended",
        label: item.deliveryAttemptId
          ? resolve(EMAIL_DELIVERY_UNCONFIRMED)
          : resolve(msg("“{subject}” · Draft ended", { subject })),
      };
  }
}

export function emailRequestAnswerInput(
  item: Pick<EmailRequestItem, "id" | "threadId" | "draftRevision">,
  answer:
    | {
        readonly type: "send";
        readonly fields: EmailComposerFields;
        readonly baseRevision?: number;
      }
    | {
        readonly type: "discard";
        readonly fields?: EmailComposerFields;
        readonly baseRevision?: number;
      },
): EmailRequestAnswerInput | null {
  const baseRevision = answer.baseRevision ?? item.draftRevision ?? 1;
  if (answer.type === "discard") {
    return {
      threadId: item.threadId,
      turnItemId: item.id,
      baseRevision,
      answer: {
        type: "discard",
        ...(answer.fields ? { draft: emailDraftFromFields(answer.fields) } : {}),
      },
    };
  }
  const draft = emailDraftFromFields(answer.fields);
  if (!hasRecipients(draft)) return null;
  return {
    threadId: item.threadId,
    turnItemId: item.id,
    baseRevision,
    answer: { type: "send", draft },
  };
}

const USER_FACING_FAILURE_TAGS = new Set(["EmailRequestError", "EnvironmentAuthorizationError"]);

/** Only known server errors pass their message through; anything else gets the generic copy. */
export function emailRequestFailureMessage(
  failure: unknown,
  resolve: MFunctionType = mFallback,
): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return failure.message;
  }
  return resolve(msg("Could not send the email. Try again."));
}
