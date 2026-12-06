import type {
  EmailRequestAnswerInput,
  EmailRequestUpdateDraftInput,
  EmailRequestUpdateDraftResult,
  EmailResolveReplyResult,
  EnvironmentId,
  OrchestrationV2EmailAccount,
  OrchestrationV2EmailAttachment,
  OrchestrationV2EmailDraft,
  OrchestrationV2EmailReplyContext,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { ThreadStructureVisibleTurnItem } from "./state/models.ts";

export type EmailRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "email_request" }>;

export const EMAIL_REQUEST_NO_PERMISSION_NOTE = msg(
  "Only a session that can run agents here can send this.",
);
export const EMAIL_REQUEST_PRIVACY_NOTE = msg(
  "Sends from your own mail account, only when you press Send.",
);
export const MAX_EMAIL_ATTACHMENTS = 20;
export const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DRAFT_SYNC_DEBOUNCE_MS = 400;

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

/**
 * Merges a resolved inbox reply target into composer fields.
 * Always replaces `cc` with the resolved reply-all CC list (or clears it for single-sender Reply)
 * so switching reply targets can never retain unrelated recipients from a previous message.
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
  const nextTo =
    resolved.suggestedTo.length > 0 ? formatAddressList(resolved.suggestedTo) : current.to;
  const nextCc = replyAll ? formatAddressList(resolved.suggestedCc) : "";
  const shouldReplaceSubject =
    !current.subject.trim() ||
    /^re:/i.test(current.subject.trim()) ||
    current.replyTo !== undefined ||
    current.inReplyTo !== undefined;
  const nextSubject = shouldReplaceSubject
    ? resolved.suggestedSubject || current.subject
    : current.subject;
  return {
    ...current,
    account: nextAccount,
    to: nextTo,
    cc: nextCc,
    subject: nextSubject,
    replyTo: resolved.replyTo,
    inReplyTo: resolved.inReplyTo,
    references: resolved.references,
  };
}

export interface EmailDraftSyncTransport {
  readonly updateDraft: (
    input: EmailRequestUpdateDraftInput,
  ) => Promise<
    | { readonly ok: true; readonly result: EmailRequestUpdateDraftResult }
    | { readonly ok: false; readonly conflict: boolean; readonly error?: string | undefined }
  >;
}

export interface EmailDraftSnapshot {
  readonly fields: EmailComposerFields;
  readonly baseRevision: number;
  readonly seenServerRevision: number;
  readonly dirty: boolean;
  readonly agentConflictRevision: number | null;
  readonly syncError: string | null;
  /** Monotonic counter incremented when the body is replaced from outside user typing (e.g. agent edit). */
  readonly externalBodyVersion: number;
}

interface DraftSession {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnItemId: EmailRequestItem["id"];
  snapshot: EmailDraftSnapshot;
  lastSyncedDraft: OrchestrationV2EmailDraft;
  latestServerDraft: OrchestrationV2EmailDraft;
  transport: EmailDraftSyncTransport | null;
  syncTimer: ReturnType<typeof setTimeout> | null;
  syncLoop: Promise<boolean> | null;
  resyncRequested: boolean;
  readonly listeners: Set<() => void>;
}

const sessions = new Map<string, DraftSession>();

const sessionKey = (environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string) =>
  `${environmentId}\u0000${threadId}\u0000${turnItemId}`;

const threadPrefix = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}\u0000`;

function notifySession(session: DraftSession): void {
  for (const listener of session.listeners) {
    listener();
  }
}

function createSession(
  environmentId: EnvironmentId,
  item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
  transport?: EmailDraftSyncTransport,
): DraftSession {
  const rev = item.draftRevision ?? 1;
  const fields = emailComposerFields(item.draft);
  const key = sessionKey(environmentId, item.threadId, item.id);
  const session: DraftSession = {
    key,
    environmentId,
    threadId: item.threadId,
    turnItemId: item.id,
    snapshot: {
      fields,
      baseRevision: rev,
      seenServerRevision: rev,
      dirty: false,
      agentConflictRevision: null,
      syncError: null,
      externalBodyVersion: 0,
    },
    lastSyncedDraft: item.draft,
    latestServerDraft: item.draft,
    transport: transport ?? null,
    syncTimer: null,
    syncLoop: null,
    resyncRequested: false,
    listeners: new Set(),
  };
  sessions.set(key, session);
  return session;
}

function reconcileSessionWithItem(
  session: DraftSession,
  item: Pick<EmailRequestItem, "draft" | "draftRevision" | "lastEditedBy">,
): boolean {
  const serverRevision = item.draftRevision ?? 1;
  session.latestServerDraft = item.draft;
  if (serverRevision <= session.snapshot.seenServerRevision) {
    return false;
  }
  if (!session.snapshot.dirty && session.syncLoop === null) {
    const nextFields = emailComposerFields(item.draft);
    const bodyChanged = nextFields.body !== session.snapshot.fields.body;
    session.lastSyncedDraft = item.draft;
    session.snapshot = {
      fields: nextFields,
      baseRevision: serverRevision,
      seenServerRevision: serverRevision,
      dirty: false,
      agentConflictRevision: null,
      syncError: null,
      externalBodyVersion: session.snapshot.externalBodyVersion + (bodyChanged ? 1 : 0),
    };
    return true;
  }
  const nextConflict =
    item.lastEditedBy === "agent" ? serverRevision : session.snapshot.agentConflictRevision;
  session.snapshot = {
    ...session.snapshot,
    seenServerRevision: serverRevision,
    agentConflictRevision: nextConflict,
  };
  return true;
}

function runSerializedSync(session: DraftSession): Promise<boolean> {
  if (session.syncTimer !== null) {
    clearTimeout(session.syncTimer);
    session.syncTimer = null;
  }
  if (session.syncLoop !== null) {
    session.resyncRequested = true;
    return session.syncLoop;
  }
  const loop = (async () => {
    let allSucceeded = true;
    do {
      session.resyncRequested = false;
      if (session.snapshot.agentConflictRevision !== null) {
        allSucceeded = false;
        break;
      }
      const transport = session.transport;
      if (transport === null) {
        allSucceeded = !session.snapshot.dirty;
        break;
      }
      const draftToSend = emailDraftFromFields(session.snapshot.fields);
      if (emailDraftsEqual(draftToSend, session.lastSyncedDraft)) {
        if (session.snapshot.dirty || session.snapshot.syncError !== null) {
          session.snapshot = { ...session.snapshot, dirty: false, syncError: null };
          notifySession(session);
        }
        continue;
      }
      const res = await transport.updateDraft({
        threadId: session.threadId,
        turnItemId: session.turnItemId,
        draft: draftToSend,
        baseRevision: session.snapshot.baseRevision,
      });
      // Session may have been cleared while the RPC was in flight (e.g. answered).
      if (sessions.get(session.key) !== session) {
        break;
      }
      if (!res.ok) {
        allSucceeded = false;
        if (res.conflict) {
          session.snapshot = {
            ...session.snapshot,
            agentConflictRevision: Math.max(
              session.snapshot.seenServerRevision,
              session.snapshot.baseRevision + 1,
            ),
            syncError: null,
          };
        } else {
          session.snapshot = {
            ...session.snapshot,
            syncError: res.error ?? "Could not save draft edits.",
          };
        }
        notifySession(session);
        break;
      }
      // Always merge server-rewritten attachment metadata (claimed upload IDs, measured sizeBytes)
      // even if the user kept typing while this sync was in flight.
      const serverAttachmentsById = new Map(
        (res.result.draft.attachments ?? []).map((att) => [att.id, att]),
      );
      const mergedAttachments = session.snapshot.fields.attachments.map(
        (att) => serverAttachmentsById.get(att.id) ?? att,
      );
      const attachmentsChanged = mergedAttachments.some(
        (att, index) => att !== session.snapshot.fields.attachments[index],
      );
      const nextFields = attachmentsChanged
        ? { ...session.snapshot.fields, attachments: mergedAttachments }
        : session.snapshot.fields;
      session.lastSyncedDraft = res.result.draft;
      const latestDraft = emailDraftFromFields(nextFields);
      const stillMatches = emailDraftsEqual(latestDraft, res.result.draft);
      session.snapshot = {
        ...session.snapshot,
        fields: nextFields,
        baseRevision: res.result.revision,
        seenServerRevision: Math.max(session.snapshot.seenServerRevision, res.result.revision),
        dirty: !stillMatches,
        agentConflictRevision: null,
        syncError: null,
      };
      notifySession(session);
      if (!stillMatches) {
        session.resyncRequested = true;
      }
    } while (session.resyncRequested);
    return allSucceeded;
  })().finally(() => {
    if (session.syncLoop === loop) {
      session.syncLoop = null;
    }
  });
  session.syncLoop = loop;
  return loop;
}

/**
 * Headless collaborative draft controller shared by web and mobile.
 * Sessions live independently of component mount/collapse/pagination lifecycles so
 * unsaved edits are never dropped on collapse and always flush before chat sends.
 */
export const emailDraftController = {
  getSnapshot(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision" | "lastEditedBy">,
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const existing = sessions.get(key);
    if (existing === undefined) {
      return createSession(environmentId, item).snapshot;
    }
    return existing.snapshot;
  },

  subscribe(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    listener: () => void,
  ): () => void {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  },

  reconcile(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision" | "lastEditedBy">,
    transport?: EmailDraftSyncTransport,
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const existing = sessions.get(key);
    if (existing === undefined) {
      return createSession(environmentId, item, transport).snapshot;
    }
    if (transport !== undefined) {
      existing.transport = transport;
    }
    if (reconcileSessionWithItem(existing, item)) {
      notifySession(existing);
    }
    return existing.snapshot;
  },

  edit(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    nextFields: EmailComposerFields,
    options?: {
      readonly immediateSync?: boolean;
      readonly transport?: EmailDraftSyncTransport;
    },
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item, options?.transport);
    if (options?.transport !== undefined) {
      session.transport = options.transport;
    }
    session.snapshot = {
      ...session.snapshot,
      fields: nextFields,
      dirty: true,
      syncError: null,
    };
    notifySession(session);
    if (options?.immediateSync) {
      void runSerializedSync(session);
    } else {
      if (session.syncTimer !== null) clearTimeout(session.syncTimer);
      // @effect-diagnostics-next-line globalTimers:off -- UI typing debounce timer outside Effect
      session.syncTimer = setTimeout(() => {
        session.syncTimer = null;
        void runSerializedSync(session);
      }, DRAFT_SYNC_DEBOUNCE_MS);
    }
    return session.snapshot;
  },

  flushDraft(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
  ): Promise<boolean> {
    const session = sessions.get(sessionKey(environmentId, threadId, turnItemId));
    if (session === undefined) return Promise.resolve(true);
    return runSerializedSync(session);
  },

  acceptAgentVersion(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    if (session.syncTimer !== null) {
      clearTimeout(session.syncTimer);
      session.syncTimer = null;
    }
    const serverRevision = Math.max(session.snapshot.seenServerRevision, item.draftRevision ?? 1);
    const nextFields = emailComposerFields(item.draft);
    session.lastSyncedDraft = item.draft;
    session.latestServerDraft = item.draft;
    session.snapshot = {
      fields: nextFields,
      baseRevision: serverRevision,
      seenServerRevision: serverRevision,
      dirty: false,
      agentConflictRevision: null,
      syncError: null,
      externalBodyVersion: session.snapshot.externalBodyVersion + 1,
    };
    notifySession(session);
    return session.snapshot;
  },

  keepUserVersion(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    transport?: EmailDraftSyncTransport,
  ): Promise<boolean> {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item, transport);
    if (transport !== undefined) {
      session.transport = transport;
    }
    const serverRevision = Math.max(session.snapshot.seenServerRevision, item.draftRevision ?? 1);
    session.snapshot = {
      ...session.snapshot,
      baseRevision: serverRevision,
      seenServerRevision: serverRevision,
      dirty: true,
      agentConflictRevision: null,
      syncError: null,
    };
    notifySession(session);
    return runSerializedSync(session);
  },

  clear(environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string): void {
    const key = sessionKey(environmentId, threadId, turnItemId);
    const session = sessions.get(key);
    if (session === undefined) return;
    if (session.syncTimer !== null) {
      clearTimeout(session.syncTimer);
      session.syncTimer = null;
    }
    sessions.delete(key);
  },

  resetAllForTest(): void {
    for (const session of sessions.values()) {
      if (session.syncTimer !== null) clearTimeout(session.syncTimer);
    }
    sessions.clear();
  },
};

/**
 * Flushes all unsaved local email draft edits in this thread (including collapsed or off-page drafts)
 * before the agent's next turn runs. Returns `true` when every draft saved cleanly.
 */
export async function flushPendingEmailDraftEdits(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<boolean> {
  const prefix = threadPrefix(environmentId, threadId);
  const pending: Array<Promise<boolean>> = [];
  for (const [key, session] of sessions) {
    if (key.startsWith(prefix)) {
      pending.push(runSerializedSync(session).catch(() => false));
    }
  }
  if (pending.length === 0) return true;
  const results = await Promise.all(pending);
  return results.every(Boolean);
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
  if (answer.type === "discard") {
    return {
      threadId: item.threadId,
      turnItemId: item.id,
      ...(answer.baseRevision !== undefined ? { baseRevision: answer.baseRevision } : {}),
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
    ...(answer.baseRevision !== undefined ? { baseRevision: answer.baseRevision } : {}),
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
