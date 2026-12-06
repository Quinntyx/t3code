import type {
  EmailRequestAnswerInput,
  EnvironmentId,
  OrchestrationV2EmailAttachment,
  OrchestrationV2EmailDraft,
  OrchestrationV2EmailReplyContext,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import type { ThreadStructureVisibleTurnItem } from "./state/models.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

export const EMAIL_REQUEST_NO_PERMISSION_NOTE = msg(
  "Only a session that can run agents here can send this.",
);
export const EMAIL_REQUEST_PRIVACY_NOTE = msg(
  "Sends from your own mail account, only when you press Send.",
);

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
 * Splits a typed address list on commas, semicolons and new lines, keeping
 * commas inside a quoted name such as `"Lovelace, Ada" <ada@example.com>`.
 */
export function parseAddressList(text: string): ReadonlyArray<string> {
  const addresses: Array<string> = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (character === "<") angled = true;
    else if (character === ">") angled = false;
    if (!quoted && !angled && (character === "," || character === ";" || character === "\n")) {
      addresses.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  addresses.push(current);
  return addresses.map((address) => address.trim()).filter((address) => address !== "");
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

interface StoredComposerEdit {
  readonly fields: EmailComposerFields;
  readonly baseRevision: number;
  readonly dirty: boolean;
}

// Keep edits across panel collapse, pagination switches, and temporary unmounts until answered.
const editedFields = new Map<string, StoredComposerEdit>();

export const emailComposerEdits = {
  get: (item: Pick<EmailRequestItem, "id" | "draft" | "draftRevision">): EmailComposerFields => {
    const serverRevision = item.draftRevision ?? 1;
    const stored = editedFields.get(item.id);
    if (stored === undefined) return emailComposerFields(item.draft);
    // When no local edits are pending and the server advanced, take the server version.
    if (!stored.dirty && serverRevision > stored.baseRevision) {
      const fresh = emailComposerFields(item.draft);
      editedFields.set(item.id, { fields: fresh, baseRevision: serverRevision, dirty: false });
      return fresh;
    }
    return stored.fields;
  },
  getState: (
    item: Pick<EmailRequestItem, "id" | "draft" | "draftRevision">,
  ): StoredComposerEdit => {
    const serverRevision = item.draftRevision ?? 1;
    const stored = editedFields.get(item.id);
    if (stored === undefined) {
      return {
        fields: emailComposerFields(item.draft),
        baseRevision: serverRevision,
        dirty: false,
      };
    }
    return stored;
  },
  set: (
    item: Pick<EmailRequestItem, "id" | "draftRevision">,
    fields: EmailComposerFields,
    options?: { readonly baseRevision?: number; readonly dirty?: boolean },
  ) => {
    const existing = editedFields.get(item.id);
    editedFields.set(item.id, {
      fields,
      baseRevision: options?.baseRevision ?? existing?.baseRevision ?? item.draftRevision ?? 1,
      dirty: options?.dirty ?? true,
    });
  },
  markSynced: (
    item: Pick<EmailRequestItem, "id">,
    fields: EmailComposerFields,
    revision: number,
  ) => {
    editedFields.set(item.id, { fields, baseRevision: revision, dirty: false });
  },
  clear: (item: Pick<EmailRequestItem, "id">) => void editedFields.delete(item.id),
};

const flushers = new Map<string, () => Promise<void>>();

const flusherKey = (environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string) =>
  `${environmentId}\u0000${threadId}\u0000${turnItemId}`;

const flusherPrefix = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}\u0000`;

/** Registers an active email draft editor so chat-message sends flush unsaved edits first. */
export function registerEmailDraftFlusher(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  turnItemId: string,
  flush: () => Promise<void>,
): () => void {
  const key = flusherKey(environmentId, threadId, turnItemId);
  flushers.set(key, flush);
  return () => {
    if (flushers.get(key) === flush) flushers.delete(key);
  };
}

/** Flushes any unsaved local email draft edits in this thread before the agent's next turn runs. */
export async function flushPendingEmailDraftEdits(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<void> {
  const prefix = flusherPrefix(environmentId, threadId);
  const pending: Array<Promise<void>> = [];
  for (const [key, flush] of flushers) {
    if (key.startsWith(prefix)) {
      pending.push(flush().catch(() => undefined));
    }
  }
  if (pending.length > 0) {
    await Promise.all(pending);
  }
}

/** Returns local pending email drafts for the active thread in chronological order. */
export function derivePendingEmailRequests(
  turnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ReadonlyArray<EmailRequestItem> {
  const pending: Array<EmailRequestItem> = [];
  for (const row of turnItems) {
    if (
      row.visibility === "local" &&
      row.item.type === "email_request" &&
      row.item.emailStatus === "pending"
    ) {
      pending.push(row.item);
    }
  }
  return pending.sort((left, right) => left.ordinal - right.ordinal);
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
  item: Pick<EmailRequestItem, "emailStatus" | "draft">,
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
        label: resolve(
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
        label: resolve(msg("“{subject}” · Draft ended", { subject })),
      };
  }
}

export function emailRequestAnswerInput(
  item: Pick<EmailRequestItem, "id" | "threadId">,
  answer:
    | { readonly type: "send"; readonly fields: EmailComposerFields }
    | { readonly type: "discard"; readonly fields?: EmailComposerFields },
): EmailRequestAnswerInput | null {
  if (answer.type === "discard") {
    return {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: {
        type: "discard",
        ...(answer.fields ? { draft: emailDraftFromFields(answer.fields) } : {}),
      },
    };
  }
  const draft = emailDraftFromFields(answer.fields);
  if (!hasRecipients(draft)) return null;
  return { threadId: item.threadId, turnItemId: item.id, answer: { type: "send", draft } };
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
