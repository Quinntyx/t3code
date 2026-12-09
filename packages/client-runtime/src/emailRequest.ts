import type {
  EmailRequestAnswerInput,
  EmailResolveReplyResult,
  EnvironmentId,
  OrchestrationV2EmailAttachment,
  OrchestrationV2EmailDraft,
  ThreadId,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  applyResolvedEmailReply,
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  emailRequestFailureMessage,
  insertEmailInlineImage,
  interpretEmailDraftUpdateFailure,
  nextEmailInlineImageCursor,
  type EmailAttachmentCandidate,
  type EmailComposerFields,
  type EmailDraftSyncTransport,
  type EmailRequestItem,
} from "./emailRequestTransforms.ts";

export {
  applyResolvedEmailReply,
  deriveEmailAttachmentChipState,
  derivePendingEmailRequests,
  EMAIL_REQUEST_NO_PERMISSION_NOTE,
  EMAIL_REQUEST_PRIVACY_NOTE,
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  emailRequestDisplay,
  emailRequestFailureMessage,
  insertEmailInlineImage,
  interpretEmailDraftUpdateFailure,
  MAX_EMAIL_ATTACHMENT_BYTES,
  MAX_EMAIL_ATTACHMENTS,
  parseAddressList,
  removeEmailAttachment,
  toggleEmailAttachmentInline,
  validateEmailAttachmentBatch,
  type EmailAttachmentBatchValidation,
  type EmailAttachmentCandidate,
  type EmailAttachmentChipState,
  type EmailComposerFields,
  type EmailDraftSyncResult,
  type EmailDraftSyncTransport,
  type EmailRequestDisplay,
  type EmailRequestItem,
} from "./emailRequestTransforms.ts";

const DRAFT_SYNC_DEBOUNCE_MS = 250;
const CHAT_SEND_FLUSH_TIMEOUT_MS = 1_200;

export interface EmailDraftSnapshot {
  readonly fields: EmailComposerFields;
  readonly baseRevision: number;
  readonly seenServerRevision: number;
  readonly dirty: boolean;
  readonly answering: boolean;
  readonly agentConflictRevision: number | null;
  readonly agentConflictByAgent: boolean;
  readonly syncError: string | null;
  /** Per-draft error from async operations (uploads, reply lookups) that survives pagination remounts. */
  readonly operationError: string | null;
  readonly pendingUploads: number;
  readonly pendingUploadFileCount: number;
  readonly pendingUploadBytes: number;
  readonly pendingReplyResolutions: number;
  /** Monotonic counter incremented when the body is replaced from outside user typing (e.g. agent edit). */
  readonly externalBodyVersion: number;
}

interface DraftSession {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnItemId: EmailRequestItem["id"];
  snapshot: EmailDraftSnapshot;
  /** Authoritative server snapshot; always advances atomically as a `(serverRevision, serverDraft)` pair. */
  serverRevision: number;
  serverDraft: OrchestrationV2EmailDraft;
  /** Monotonic epoch bumped on accept/keep/clear/clean-reconcile to discard stale in-flight RPC replies. */
  syncEpoch: number;
  /** Monotonic counter bumped on every local user edit so canonical server responses never trigger retry loops. */
  localEditVersion: number;
  /** Monotonic sequence, active token, and field baseline for per-draft reply lookups so stale results or post-pick user edits are respected. */
  replyOpSeq: number;
  activeReplyOpId: number | null;
  replyBaseline: Pick<EmailComposerFields, "account" | "to" | "cc" | "bcc" | "subject"> | null;
  transport: EmailDraftSyncTransport | null;
  syncTimer: ReturnType<typeof setTimeout> | null;
  syncLoop: Promise<boolean> | null;
  resyncRequested: boolean;
}

export interface ClosedDirtyEmailDraft {
  readonly turnItemId: string;
  readonly subject: string;
  readonly body: string;
}

const EMPTY_CLOSED_DIRTY_DRAFTS: ReadonlyArray<ClosedDirtyEmailDraft> = [];

const sessions = new Map<string, DraftSession>();
const sessionListeners = new Map<string, Set<() => void>>();
const subscriberCache = new Map<string, (listener: () => void) => () => void>();
const closedDirtyDrafts = new Map<string, ReadonlyArray<ClosedDirtyEmailDraft>>();
const closedDirtyListeners = new Map<string, Set<() => void>>();
const closedDirtySubscriberCache = new Map<string, (listener: () => void) => () => void>();
const threadTransports = new Map<string, Array<EmailDraftSyncTransport>>();
const fallbackSnapshots = new WeakMap<object, EmailDraftSnapshot>();

const sessionKey = (environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string) =>
  `${environmentId}\u0000${threadId}\u0000${turnItemId}`;

const threadPrefix = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}\u0000`;

function notifyKey(key: string): void {
  const listeners = sessionListeners.get(key);
  if (listeners === undefined) return;
  for (const listener of listeners) {
    listener();
  }
}

function notifyClosedDirtyPrefix(prefix: string): void {
  const listeners = closedDirtyListeners.get(prefix);
  if (listeners === undefined) return;
  for (const listener of listeners) {
    listener();
  }
}

/** Preserves unsaved local text when a draft closes on another device so edits are never silently lost. */
function recordClosedDirtyDraft(session: DraftSession): void {
  if (!session.snapshot.dirty) return;
  const localDraft = emailDraftFromFields(session.snapshot.fields);
  if (emailDraftsEqual(localDraft, session.serverDraft)) return;
  const prefix = threadPrefix(session.environmentId, session.threadId);
  const existing = closedDirtyDrafts.get(prefix) ?? EMPTY_CLOSED_DIRTY_DRAFTS;
  const nextEntry: ClosedDirtyEmailDraft = {
    turnItemId: session.turnItemId,
    subject: session.snapshot.fields.subject,
    body: session.snapshot.fields.body,
  };
  const next = [
    ...existing.filter((entry) => entry.turnItemId !== session.turnItemId),
    nextEntry,
  ].slice(-5);
  closedDirtyDrafts.set(prefix, next);
  notifyClosedDirtyPrefix(prefix);
}

function resolveTransport(session: DraftSession): EmailDraftSyncTransport | null {
  if (session.transport !== null) return session.transport;
  const stack = threadTransports.get(threadPrefix(session.environmentId, session.threadId));
  return stack && stack.length > 0 ? stack[stack.length - 1]! : null;
}

function buildFallbackSnapshot(
  item: Pick<EmailRequestItem, "draft" | "draftRevision">,
): EmailDraftSnapshot {
  const cached = fallbackSnapshots.get(item);
  if (cached !== undefined) return cached;
  const rev = item.draftRevision ?? 1;
  const snap: EmailDraftSnapshot = {
    fields: emailComposerFields(item.draft),
    baseRevision: rev,
    seenServerRevision: rev,
    dirty: false,
    answering: false,
    agentConflictRevision: null,
    agentConflictByAgent: false,
    syncError: null,
    operationError: null,
    pendingUploads: 0,
    pendingUploadFileCount: 0,
    pendingUploadBytes: 0,
    pendingReplyResolutions: 0,
    externalBodyVersion: 0,
  };
  fallbackSnapshots.set(item, snap);
  return snap;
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
      answering: false,
      agentConflictRevision: null,
      agentConflictByAgent: false,
      syncError: null,
      operationError: null,
      pendingUploads: 0,
      pendingUploadFileCount: 0,
      pendingUploadBytes: 0,
      pendingReplyResolutions: 0,
      externalBodyVersion: 0,
    },
    serverRevision: rev,
    serverDraft: item.draft,
    syncEpoch: 0,
    localEditVersion: 0,
    replyOpSeq: 0,
    activeReplyOpId: null,
    replyBaseline: null,
    transport: transport ?? null,
    syncTimer: null,
    syncLoop: null,
    resyncRequested: false,
  };
  sessions.set(key, session);
  return session;
}

function clearSession(session: DraftSession): void {
  session.syncEpoch += 1;
  if (session.syncTimer !== null) {
    clearTimeout(session.syncTimer);
    session.syncTimer = null;
  }
  sessions.delete(session.key);
  notifyKey(session.key);
}

function replyHeadersChanged(
  left: OrchestrationV2EmailDraft,
  right: OrchestrationV2EmailDraft,
): boolean {
  return (
    JSON.stringify([left.replyTo ?? null, left.inReplyTo ?? null, left.references ?? []]) !==
    JSON.stringify([right.replyTo ?? null, right.inReplyTo ?? null, right.references ?? []])
  );
}

/**
 * Atomically adopts an authoritative server `(revision, draft)` pair into a session.
 * Invalidates an in-flight reply lookup only when explicitly requested (e.g. `acceptAgentVersion`)
 * or when the adopted server draft changed reply headers; unrelated body edits preserve the lookup.
 */
function adoptServerSnapshot(
  session: DraftSession,
  rev: number,
  draft: OrchestrationV2EmailDraft,
  options?: {
    readonly forceExternalBody?: boolean;
    readonly invalidateReplyLookup?: boolean;
  },
): void {
  if (session.syncTimer !== null) {
    clearTimeout(session.syncTimer);
    session.syncTimer = null;
  }
  const previousServerDraft = session.serverDraft;
  if (rev >= session.serverRevision) {
    session.serverRevision = rev;
    session.serverDraft = draft;
  }
  session.syncEpoch += 1;
  session.resyncRequested = false;
  const nextFields = emailComposerFields(session.serverDraft);
  const shouldInvalidateReply =
    options?.invalidateReplyLookup === true ||
    replyHeadersChanged(previousServerDraft, session.serverDraft);
  if (shouldInvalidateReply) {
    session.replyOpSeq += 1;
    session.activeReplyOpId = null;
    session.replyBaseline = null;
  } else if (session.activeReplyOpId !== null) {
    // Keep the user's pending reply lookup alive across unrelated server edits (e.g. body tweaks)
    // and advance the header baseline to the adopted server headers.
    session.replyBaseline = {
      account: nextFields.account,
      to: nextFields.to,
      cc: nextFields.cc,
      bcc: nextFields.bcc,
      subject: nextFields.subject,
    };
  }
  const bodyChanged =
    options?.forceExternalBody === true || nextFields.body !== session.snapshot.fields.body;
  session.snapshot = {
    ...session.snapshot,
    fields: nextFields,
    baseRevision: session.serverRevision,
    seenServerRevision: session.serverRevision,
    dirty: false,
    agentConflictRevision: null,
    agentConflictByAgent: false,
    syncError: null,
    ...(shouldInvalidateReply ? { pendingReplyResolutions: 0 } : {}),
    externalBodyVersion: session.snapshot.externalBodyVersion + (bodyChanged ? 1 : 0),
  };
}

function reconcileSessionWithItem(
  session: DraftSession,
  item: Pick<EmailRequestItem, "draft" | "draftRevision" | "lastEditedBy">,
): boolean {
  const incomingRev = item.draftRevision ?? 1;
  if (incomingRev < session.serverRevision) {
    return false;
  }
  if (incomingRev === session.serverRevision) {
    // Keep serverDraft fresh and upgrade agent attribution if `draft_conflict` beat the WS projection.
    session.serverDraft = item.draft;
    if (
      session.snapshot.agentConflictRevision !== null &&
      item.lastEditedBy === "agent" &&
      !session.snapshot.agentConflictByAgent
    ) {
      session.snapshot = {
        ...session.snapshot,
        agentConflictByAgent: true,
      };
      return true;
    }
    return false;
  }
  if (!session.snapshot.dirty && session.syncLoop === null) {
    adoptServerSnapshot(session, incomingRev, item.draft);
    return true;
  }
  // Advance the authoritative `(serverRevision, serverDraft)` pair atomically.
  session.serverRevision = incomingRev;
  session.serverDraft = item.draft;

  const localDraft = emailDraftFromFields(session.snapshot.fields);
  const matchesServer = emailDraftsEqual(localDraft, item.draft);
  const nextConflict = matchesServer
    ? null
    : item.lastEditedBy === "agent" || session.snapshot.agentConflictRevision !== null
      ? incomingRev
      : session.snapshot.agentConflictRevision;
  session.snapshot = {
    ...session.snapshot,
    seenServerRevision: incomingRev,
    agentConflictRevision: nextConflict,
    agentConflictByAgent:
      nextConflict === null
        ? false
        : item.lastEditedBy === "agent" || session.snapshot.agentConflictByAgent,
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
  let finished = false;
  let loop: Promise<boolean> | null = null;
  loop = (async () => {
    let allSucceeded = true;
    try {
      do {
        session.resyncRequested = false;
        allSucceeded = true;
        if (sessions.get(session.key) !== session) {
          break;
        }
        if (session.snapshot.agentConflictRevision !== null) {
          allSucceeded = false;
          break;
        }
        const transport = resolveTransport(session);
        if (transport === null) {
          allSucceeded = !session.snapshot.dirty;
          break;
        }
        const draftToSend = emailDraftFromFields(session.snapshot.fields);
        if (emailDraftsEqual(draftToSend, session.serverDraft)) {
          if (
            session.snapshot.dirty ||
            session.snapshot.syncError !== null ||
            session.snapshot.baseRevision !== session.serverRevision
          ) {
            session.snapshot = {
              ...session.snapshot,
              baseRevision: session.serverRevision,
              seenServerRevision: session.serverRevision,
              dirty: false,
              syncError: null,
            };
            notifyKey(session.key);
          }
          continue;
        }
        const epoch = session.syncEpoch;
        const sentBaseRevision = session.snapshot.baseRevision;
        const sentEditVersion = session.localEditVersion;
        const res = await transport.updateDraft({
          threadId: session.threadId,
          turnItemId: session.turnItemId,
          draft: draftToSend,
          baseRevision: sentBaseRevision,
        });
        // Ignore completions if this session was cleared or superseded by accept/keep/reconcile.
        if (sessions.get(session.key) !== session) {
          break;
        }
        if (session.syncEpoch !== epoch) {
          // If keepUserVersion requested a resync while this stale RPC was in flight, loop into it.
          continue;
        }
        if (!res.ok) {
          if (res.conflict) {
            allSucceeded = false;
            if (
              res.currentRevision !== undefined &&
              res.currentDraft !== undefined &&
              res.currentRevision >= session.serverRevision
            ) {
              session.serverRevision = res.currentRevision;
              session.serverDraft = res.currentDraft;
            }
            session.snapshot = {
              ...session.snapshot,
              seenServerRevision: session.serverRevision,
              agentConflictRevision: Math.max(session.serverRevision, sentBaseRevision + 1),
              agentConflictByAgent: session.snapshot.agentConflictByAgent,
              syncError: null,
            };
            notifyKey(session.key);
          } else if (res.closed) {
            // Draft was answered or removed elsewhere; preserve unsaved text for recovery, then evict
            // so future chat sends are not poisoned.
            recordClosedDirtyDraft(session);
            clearSession(session);
          } else {
            allSucceeded = false;
            session.snapshot = {
              ...session.snapshot,
              syncError: res.error ?? "Could not save draft edits.",
            };
            notifyKey(session.key);
          }
          break;
        }
        // Merge server-owned attachment metadata (claimed upload IDs, measured sizeBytes, sniffed
        // mimeType) while preserving any user disposition toggle made after this save began.
        const sentAttachmentsById = new Map(
          (draftToSend.attachments ?? []).map((att) => [att.id, att]),
        );
        const serverAttachmentsById = new Map(
          (res.result.draft.attachments ?? []).map((att) => [att.id, att]),
        );
        const mergedAttachments = session.snapshot.fields.attachments.map((current) => {
          const serverAtt = serverAttachmentsById.get(current.id);
          if (serverAtt === undefined) return current;
          const sentAtt = sentAttachmentsById.get(current.id);
          const localDispositionChanged =
            sentAtt !== undefined && current.disposition !== sentAtt.disposition;
          if (!localDispositionChanged) {
            return serverAtt;
          }
          if (current.disposition === "inline") {
            return {
              ...serverAtt,
              disposition: "inline" as const,
              ...(current.contentId !== undefined ? { contentId: current.contentId } : {}),
            };
          }
          const { disposition: _disp, contentId: _cid, ...withoutInline } = serverAtt;
          return withoutInline;
        });
        const attachmentsChanged = mergedAttachments.some(
          (att, index) => att !== session.snapshot.fields.attachments[index],
        );
        const nextFields = attachmentsChanged
          ? { ...session.snapshot.fields, attachments: mergedAttachments }
          : session.snapshot.fields;

        const userEditedDuringFlight = session.localEditVersion !== sentEditVersion;
        // If a newer server revision arrived while this save was in flight:
        // - If the user made NO edits after this save, the newer server revision already built on
        //   it (clean ancestor ACK) -> adopt the newer server snapshot without a false conflict.
        // - If the user kept typing after this save, preserve their text and surface the conflict.
        if (res.result.revision < session.serverRevision) {
          if (!userEditedDuringFlight) {
            adoptServerSnapshot(session, session.serverRevision, session.serverDraft, {
              invalidateReplyLookup: replyHeadersChanged(res.result.draft, session.serverDraft),
            });
            notifyKey(session.key);
            break;
          }
          allSucceeded = false;
          session.snapshot = {
            ...session.snapshot,
            fields: nextFields,
            baseRevision: res.result.revision,
            seenServerRevision: session.serverRevision,
            dirty: true,
            agentConflictRevision: session.serverRevision,
            syncError: null,
          };
          notifyKey(session.key);
          break;
        }

        session.serverRevision = res.result.revision;
        session.serverDraft = res.result.draft;
        if (!userEditedDuringFlight) {
          // Keep raw typing strings intact (trailing commas, semicolons, spaces) whenever the
          // normalized wire draft already matches the server response; adopt canonical fields only
          // if the server materially transformed another field so autosave never enters a retry loop.
          const canonicalMatchesLocal = emailDraftsEqual(
            emailDraftFromFields(nextFields),
            res.result.draft,
          );
          const resolvedFields = canonicalMatchesLocal
            ? nextFields
            : emailComposerFields(res.result.draft);
          const bodyNormalized = !canonicalMatchesLocal && resolvedFields.body !== nextFields.body;
          session.snapshot = {
            ...session.snapshot,
            fields: resolvedFields,
            baseRevision: res.result.revision,
            seenServerRevision: res.result.revision,
            dirty: false,
            agentConflictRevision: null,
            agentConflictByAgent: false,
            syncError: null,
            externalBodyVersion: session.snapshot.externalBodyVersion + (bodyNormalized ? 1 : 0),
          };
          notifyKey(session.key);
        } else {
          const latestDraft = emailDraftFromFields(nextFields);
          const stillMatches = emailDraftsEqual(latestDraft, res.result.draft);
          session.snapshot = {
            ...session.snapshot,
            fields: nextFields,
            baseRevision: res.result.revision,
            seenServerRevision: res.result.revision,
            dirty: !stillMatches,
            agentConflictRevision: null,
            syncError: null,
          };
          notifyKey(session.key);
          if (!stillMatches) {
            session.resyncRequested = true;
          }
        }
      } while (session.resyncRequested);
      return allSucceeded;
    } finally {
      finished = true;
      if (session.syncLoop === loop) {
        session.syncLoop = null;
      }
    }
  })();
  if (!finished) {
    session.syncLoop = loop;
  }
  return loop;
}

/**
 * Headless collaborative draft controller shared by web and mobile.
 * Sessions live independently of component mount/collapse/pagination lifecycles so
 * unsaved edits and in-flight uploads survive page switches and flush before chat sends.
 */
export const emailDraftController = {
  /** Pure snapshot read safe for React's `useSyncExternalStore` without render-time mutation. */
  getSnapshot(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision" | "lastEditedBy">,
  ): EmailDraftSnapshot {
    const existing = sessions.get(sessionKey(environmentId, item.threadId, item.id));
    return existing !== undefined ? existing.snapshot : buildFallbackSnapshot(item);
  },

  /** Returns a referentially stable subscribe function for `useSyncExternalStore`. */
  getSubscriber(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
  ): (listener: () => void) => () => void {
    const key = sessionKey(environmentId, threadId, turnItemId);
    const cached = subscriberCache.get(key);
    if (cached !== undefined) return cached;
    const subscriber = (listener: () => void) => {
      let listeners = sessionListeners.get(key);
      if (listeners === undefined) {
        listeners = new Set();
        sessionListeners.set(key, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = sessionListeners.get(key);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) {
          sessionListeners.delete(key);
          subscriberCache.delete(key);
        }
      };
    };
    subscriberCache.set(key, subscriber);
    return subscriber;
  },

  /** Keyed by primitive IDs so `useSyncExternalStore` subscribe callbacks stay stable across renders. */
  subscribe(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
    listener: () => void,
  ): () => void {
    return this.getSubscriber(environmentId, threadId, turnItemId)(listener);
  },

  registerTransport(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    transport: EmailDraftSyncTransport,
  ): () => void {
    const prefix = threadPrefix(environmentId, threadId);
    let stack = threadTransports.get(prefix);
    if (stack === undefined) {
      stack = [];
      threadTransports.set(prefix, stack);
    }
    stack.push(transport);
    // Resume any dirty sessions that were stranded while no transport was mounted (e.g. upload finished off-thread).
    // Calling `runSerializedSync` even when a loop is finishing sets `resyncRequested = true` so it never misses.
    for (const [key, session] of sessions) {
      if (
        key.startsWith(prefix) &&
        session.snapshot.dirty &&
        session.snapshot.agentConflictRevision === null &&
        session.syncTimer === null
      ) {
        void runSerializedSync(session);
      }
    }
    return () => {
      const current = threadTransports.get(prefix);
      if (current === undefined) return;
      const isLastTransport = current.length === 1 && current[0] === transport;
      if (isLastTransport) {
        // Flush pending debounced edits using this transport before detaching it on navigation/unmount.
        for (const [key, session] of sessions) {
          if (
            key.startsWith(prefix) &&
            session.snapshot.dirty &&
            session.snapshot.agentConflictRevision === null &&
            session.syncTimer !== null
          ) {
            void runSerializedSync(session);
          }
        }
      }
      const index = current.lastIndexOf(transport);
      if (index !== -1) {
        current.splice(index, 1);
      }
      if (current.length === 0) {
        threadTransports.delete(prefix);
      }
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
      const created = createSession(environmentId, item, transport);
      notifyKey(key);
      return created.snapshot;
    }
    if (transport !== undefined) {
      existing.transport = transport;
    }
    if (reconcileSessionWithItem(existing, item)) {
      notifyKey(key);
    }
    return existing.snapshot;
  },

  /** Evicts any sessions in this thread whose draft is no longer pending (e.g. answered on another device). */
  pruneThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    activeTurnItemIds: ReadonlySet<string>,
  ): void {
    const prefix = threadPrefix(environmentId, threadId);
    for (const [key, session] of sessions) {
      if (key.startsWith(prefix) && !activeTurnItemIds.has(session.turnItemId)) {
        if (!session.snapshot.answering) {
          recordClosedDirtyDraft(session);
        }
        clearSession(session);
      }
    }
  },

  getClosedDirtyDrafts(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): ReadonlyArray<ClosedDirtyEmailDraft> {
    return (
      closedDirtyDrafts.get(threadPrefix(environmentId, threadId)) ?? EMPTY_CLOSED_DIRTY_DRAFTS
    );
  },

  getClosedDirtySubscriber(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): (listener: () => void) => () => void {
    const prefix = threadPrefix(environmentId, threadId);
    const cached = closedDirtySubscriberCache.get(prefix);
    if (cached !== undefined) return cached;
    const subscriber = (listener: () => void) => {
      let listeners = closedDirtyListeners.get(prefix);
      if (listeners === undefined) {
        listeners = new Set();
        closedDirtyListeners.set(prefix, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = closedDirtyListeners.get(prefix);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) {
          closedDirtyListeners.delete(prefix);
          closedDirtySubscriberCache.delete(prefix);
        }
      };
    };
    closedDirtySubscriberCache.set(prefix, subscriber);
    return subscriber;
  },

  dismissClosedDirtyDraft(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
  ): void {
    const prefix = threadPrefix(environmentId, threadId);
    const existing = closedDirtyDrafts.get(prefix);
    if (existing === undefined) return;
    const next = existing.filter((entry) => entry.turnItemId !== turnItemId);
    if (next.length === 0) {
      closedDirtyDrafts.delete(prefix);
    } else {
      closedDirtyDrafts.set(prefix, next);
    }
    notifyClosedDirtyPrefix(prefix);
  },

  edit(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    nextFields: EmailComposerFields,
    options?: {
      readonly immediateSync?: boolean;
      readonly transport?: EmailDraftSyncTransport;
      readonly preserveOperationError?: boolean;
    },
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item, options?.transport);
    if (options?.transport !== undefined) {
      session.transport = options.transport;
    }
    session.localEditVersion += 1;
    session.snapshot = {
      ...session.snapshot,
      fields: nextFields,
      dirty: true,
      syncError: null,
      ...(options?.preserveOperationError === true ? {} : { operationError: null }),
    };
    notifyKey(key);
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

  setOperationError(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
    error: string | null,
  ): void {
    const key = sessionKey(environmentId, threadId, turnItemId);
    const session = sessions.get(key);
    if (session === undefined || session.snapshot.operationError === error) return;
    session.snapshot = {
      ...session.snapshot,
      operationError: error,
    };
    notifyKey(key);
  },

  beginUpload(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
  ): void {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    session.snapshot = {
      ...session.snapshot,
      pendingUploads: session.snapshot.pendingUploads + 1,
      operationError: null,
    };
    notifyKey(key);
  },

  endUpload(environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string): void {
    const key = sessionKey(environmentId, threadId, turnItemId);
    const session = sessions.get(key);
    if (session === undefined) return;
    const nextCount = Math.max(0, session.snapshot.pendingUploads - 1);
    if (nextCount === session.snapshot.pendingUploads) return;
    session.snapshot = {
      ...session.snapshot,
      pendingUploads: nextCount,
    };
    notifyKey(key);
  },

  /** Reserves in-flight attachment count & byte budget in the headless controller so overlapping batches enforce caps accurately. */
  reserveUploadSlot(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    sizeBytes: number,
  ): () => void {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    const safeBytes = Math.max(0, sizeBytes);
    session.snapshot = {
      ...session.snapshot,
      pendingUploadFileCount: session.snapshot.pendingUploadFileCount + 1,
      pendingUploadBytes: session.snapshot.pendingUploadBytes + safeBytes,
    };
    notifyKey(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = sessions.get(key);
      if (current === undefined) return;
      current.snapshot = {
        ...current.snapshot,
        pendingUploadFileCount: Math.max(0, current.snapshot.pendingUploadFileCount - 1),
        pendingUploadBytes: Math.max(0, current.snapshot.pendingUploadBytes - safeBytes),
      };
      notifyKey(key);
    };
  },

  beginReplyResolution(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
  ): number {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    const opId = ++session.replyOpSeq;
    session.activeReplyOpId = opId;
    const { account, to, cc, bcc, subject } = session.snapshot.fields;
    session.replyBaseline = { account, to, cc, bcc, subject };
    if (session.snapshot.pendingReplyResolutions !== 1) {
      session.snapshot = {
        ...session.snapshot,
        pendingReplyResolutions: 1,
      };
      notifyKey(key);
    }
    return opId;
  },

  /**
   * Applies a resolved reply target only if `opId` is still the latest active reply lookup for this draft.
   * Any header field edited by the user after picking Reply is preserved instead of overwritten.
   */
  applyReplyResolution(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision" | "accounts">,
    opId: number,
    resolved: EmailResolveReplyResult,
    replyAll: boolean,
  ): boolean {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key);
    if (session === undefined || session.activeReplyOpId !== opId) {
      return false;
    }
    const baseline = session.replyBaseline;
    session.activeReplyOpId = null;
    session.replyBaseline = null;
    session.snapshot = {
      ...session.snapshot,
      pendingReplyResolutions: 0,
    };
    const currentFields = session.snapshot.fields;
    const suggested = applyResolvedEmailReply(currentFields, item.accounts, resolved, replyAll);
    const nextFields: EmailComposerFields =
      baseline === null
        ? suggested
        : {
            ...suggested,
            account:
              currentFields.account !== baseline.account
                ? currentFields.account
                : suggested.account,
            to: currentFields.to !== baseline.to ? currentFields.to : suggested.to,
            cc: currentFields.cc !== baseline.cc ? currentFields.cc : suggested.cc,
            bcc: currentFields.bcc !== baseline.bcc ? currentFields.bcc : suggested.bcc,
            subject:
              currentFields.subject !== baseline.subject
                ? currentFields.subject
                : suggested.subject,
          };
    this.edit(environmentId, item, nextFields, { immediateSync: true });
    return true;
  },

  /** Clears the draft's reply reference and invalidates any in-flight reply lookup. */
  clearReplyTarget(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
  ): EmailDraftSnapshot {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    session.replyOpSeq += 1;
    session.activeReplyOpId = null;
    session.replyBaseline = null;
    if (session.snapshot.pendingReplyResolutions !== 0) {
      session.snapshot = {
        ...session.snapshot,
        pendingReplyResolutions: 0,
      };
    }
    return this.edit(
      environmentId,
      item,
      {
        ...session.snapshot.fields,
        replyTo: undefined,
        inReplyTo: undefined,
        references: undefined,
      },
      { immediateSync: true },
    );
  },

  endReplyResolution(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    turnItemId: string,
    opId?: number,
  ): void {
    const key = sessionKey(environmentId, threadId, turnItemId);
    const session = sessions.get(key);
    if (session === undefined) return;
    if (opId !== undefined && session.activeReplyOpId !== opId) return;
    session.activeReplyOpId = null;
    session.replyBaseline = null;
    if (session.snapshot.pendingReplyResolutions === 0) return;
    session.snapshot = {
      ...session.snapshot,
      pendingReplyResolutions: 0,
    };
    notifyKey(key);
  },

  /** Shared Send/Discard orchestration: locks the draft across remounts, flushes edits, dispatches answer, and ingests conflicts. */
  async answerDraft(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    type: "send" | "discard",
    executeAnswer: (
      input: EmailRequestAnswerInput,
    ) => Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly interrupted: true }
      | { readonly ok: false; readonly interrupted: false; readonly failure: unknown }
    >,
    resolve: MFunctionType = mFallback,
  ): Promise<{ readonly ok: boolean; readonly error: string | null }> {
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key) ?? createSession(environmentId, item);
    if (session.snapshot.answering) {
      return { ok: false, error: null };
    }
    session.snapshot = {
      ...session.snapshot,
      answering: true,
    };
    notifyKey(key);
    try {
      await this.flushDraft(environmentId, item.threadId, item.id);
      // If flushing discovered the draft was already closed elsewhere and evicted the session,
      // stop without issuing a redundant answer RPC.
      if (sessions.get(key) !== session) {
        return { ok: true, error: null };
      }
      const latestSnap = this.getSnapshot(environmentId, item);
      if (
        type === "send" &&
        (latestSnap.pendingUploads > 0 || latestSnap.pendingReplyResolutions > 0)
      ) {
        return { ok: false, error: null };
      }
      if (latestSnap.agentConflictRevision !== null) {
        return {
          ok: false,
          error: latestSnap.agentConflictByAgent
            ? resolve(msg("The agent updated this draft. Review their changes first."))
            : resolve(msg("This draft was updated elsewhere. Review the changes first.")),
        };
      }
      const input = emailRequestAnswerInput(item, {
        type,
        fields: latestSnap.fields,
        baseRevision: latestSnap.baseRevision,
      });
      if (input === null) {
        return { ok: false, error: null };
      }
      const result = await executeAnswer(input);
      if (result.ok) {
        this.clear(environmentId, item.threadId, item.id);
        return { ok: true, error: null };
      }
      if (result.interrupted) {
        return { ok: false, error: null };
      }
      const failureMessage = this.ingestAnswerFailure(environmentId, item, result.failure, resolve);
      return { ok: false, error: failureMessage };
    } finally {
      const current = sessions.get(key);
      if (current === session && current.snapshot.answering) {
        current.snapshot = {
          ...current.snapshot,
          answering: false,
        };
        notifyKey(key);
      }
    }
  },

  /**
   * Ingests a failure returned by `email.answerRequest` (Send/Discard) into the draft session:
   * - `draft_conflict` updates the authoritative server snapshot and raises the conflict banner.
   * - `already_answered`/`not_found` evicts the stale session.
   * Returns a user-facing error message when the failure is neither a conflict nor terminal closure.
   */
  ingestAnswerFailure(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    failure: unknown,
    resolve: MFunctionType = mFallback,
  ): string | null {
    const classified = interpretEmailDraftUpdateFailure(failure, resolve);
    const key = sessionKey(environmentId, item.threadId, item.id);
    if (classified.conflict) {
      const session = sessions.get(key) ?? createSession(environmentId, item);
      if (
        classified.currentRevision !== undefined &&
        classified.currentDraft !== undefined &&
        classified.currentRevision >= session.serverRevision
      ) {
        session.serverRevision = classified.currentRevision;
        session.serverDraft = classified.currentDraft;
      }
      session.snapshot = {
        ...session.snapshot,
        seenServerRevision: session.serverRevision,
        agentConflictRevision: Math.max(session.serverRevision, session.snapshot.baseRevision + 1),
        syncError: null,
      };
      notifyKey(key);
      return null;
    }
    if (classified.closed) {
      const session = sessions.get(key);
      if (session !== undefined) {
        recordClosedDirtyDraft(session);
        clearSession(session);
      }
      return null;
    }
    return classified.error ?? emailRequestFailureMessage(failure, resolve);
  },

  /** Appends uploaded attachments directly onto the session (even if the editor is currently off-page). */
  appendAttachments(
    environmentId: EnvironmentId,
    item: Pick<EmailRequestItem, "id" | "threadId" | "draft" | "draftRevision">,
    attachments: ReadonlyArray<OrchestrationV2EmailAttachment>,
    options?: {
      readonly transport?: EmailDraftSyncTransport;
      readonly insertInlineAtCursor?: number;
      readonly anchorBody?: string;
    },
  ): EmailDraftSnapshot | null {
    if (attachments.length === 0) return null;
    const key = sessionKey(environmentId, item.threadId, item.id);
    const session = sessions.get(key);
    if (session === undefined) return null;
    let nextBody = session.snapshot.fields.body;
    let cursor =
      options?.insertInlineAtCursor !== undefined &&
      (options.anchorBody === undefined || options.anchorBody === nextBody)
        ? options.insertInlineAtCursor
        : undefined;
    for (const att of attachments) {
      if (att.disposition === "inline") {
        const inserted = insertEmailInlineImage(nextBody, att.id, att.filename, cursor);
        nextBody = inserted.body;
        cursor = inserted.cursor;
      }
    }
    const nextFields: EmailComposerFields = {
      ...session.snapshot.fields,
      body: nextBody,
      attachments: [...session.snapshot.fields.attachments, ...attachments],
    };
    return this.edit(environmentId, item, nextFields, {
      immediateSync: true,
      preserveOperationError: true,
      ...(options?.transport !== undefined ? { transport: options.transport } : {}),
    });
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
    adoptServerSnapshot(session, item.draftRevision ?? 1, item.draft, {
      forceExternalBody: true,
      invalidateReplyLookup: true,
    });
    session.snapshot = { ...session.snapshot, operationError: null };
    notifyKey(key);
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
    const itemRev = item.draftRevision ?? 1;
    if (itemRev >= session.serverRevision) {
      session.serverRevision = itemRev;
      session.serverDraft = item.draft;
    }
    session.syncEpoch += 1;
    session.snapshot = {
      ...session.snapshot,
      baseRevision: session.serverRevision,
      seenServerRevision: session.serverRevision,
      dirty: true,
      agentConflictRevision: null,
      agentConflictByAgent: false,
      syncError: null,
    };
    notifyKey(key);
    return runSerializedSync(session);
  },

  async runAttachmentUploadBatch<T extends EmailAttachmentCandidate>(
    environmentId: EnvironmentId,
    item: EmailRequestItem,
    candidates: ReadonlyArray<T>,
    options: {
      readonly initialCursor?: number | undefined;
      readonly upload: (candidate: T) => Promise<{
        readonly attachment: OrchestrationV2EmailAttachment;
        readonly inline: boolean;
        readonly onAppended?: () => void;
        readonly onClosed?: () => void;
      } | null>;
      readonly onItemFinished?: (candidate: T) => void;
      readonly onCursorAdvance?: (cursor: number) => void;
    },
  ): Promise<void> {
    if (candidates.length === 0) return;
    const snap = emailDraftController.getSnapshot(environmentId, item);
    const batchEntries = candidates.map((candidate) => ({
      candidate,
      releaseSlot: emailDraftController.reserveUploadSlot(environmentId, item, candidate.sizeBytes),
    }));
    emailDraftController.beginUpload(environmentId, item);
    try {
      let nextCursor = options.initialCursor;
      let anchorBody: string | undefined = snap.fields.body;
      for (const { candidate, releaseSlot } of batchEntries) {
        let uploaded: {
          readonly attachment: OrchestrationV2EmailAttachment;
          readonly inline: boolean;
          readonly onAppended?: () => void;
          readonly onClosed?: () => void;
        } | null = null;
        try {
          uploaded = await options.upload(candidate);
        } finally {
          releaseSlot();
          options.onItemFinished?.(candidate);
        }
        if (uploaded === null) continue;
        const appended = emailDraftController.appendAttachments(
          environmentId,
          item,
          [uploaded.attachment],
          uploaded.inline && nextCursor !== undefined
            ? {
                insertInlineAtCursor: nextCursor,
                ...(anchorBody !== undefined ? { anchorBody } : {}),
              }
            : uploaded.inline && anchorBody !== undefined
              ? { anchorBody }
              : undefined,
        );
        if (appended === null) {
          uploaded.onClosed?.();
          continue;
        }
        uploaded.onAppended?.();
        if (uploaded.inline) {
          const afterToken = nextEmailInlineImageCursor(
            appended.fields.body,
            uploaded.attachment.id,
          );
          nextCursor = afterToken;
          anchorBody = appended.fields.body;
          options.onCursorAdvance?.(afterToken);
        }
      }
    } finally {
      for (const { releaseSlot } of batchEntries) {
        releaseSlot();
      }
      emailDraftController.endUpload(environmentId, item.threadId, item.id);
    }
  },

  clear(environmentId: EnvironmentId, threadId: ThreadId, turnItemId: string): void {
    const session = sessions.get(sessionKey(environmentId, threadId, turnItemId));
    if (session !== undefined) {
      clearSession(session);
    }
  },

  resetAllForTest(): void {
    for (const session of sessions.values()) {
      if (session.syncTimer !== null) clearTimeout(session.syncTimer);
    }
    sessions.clear();
    sessionListeners.clear();
    subscriberCache.clear();
    closedDirtyDrafts.clear();
    closedDirtyListeners.clear();
    closedDirtySubscriberCache.clear();
    threadTransports.clear();
  },
};

export interface EmailDraftFlushStatus {
  readonly ok: boolean;
  /** Identifies which drafts and edit versions failed or timed out so retry confirmation stays scoped. */
  readonly failureKey: string;
}

/**
 * Flushes all unsaved, non-conflicted local email draft edits in this thread before the agent's
 * next turn runs, bounded by `timeoutMs` so a stalled save RPC never hangs chat. Already-conflicted
 * drafts (whose banner is already visible) are skipped so they do not block unrelated chat messages.
 */
export async function flushPendingEmailDraftEditsWithStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly timeoutMs?: number },
): Promise<EmailDraftFlushStatus> {
  const prefix = threadPrefix(environmentId, threadId);
  const targets: Array<{
    readonly session: DraftSession;
    readonly promise: Promise<{ readonly id: string; readonly ok: boolean }>;
  }> = [];
  for (const [key, session] of sessions) {
    if (!key.startsWith(prefix)) continue;
    const hasUnsavedNonConflictedEdits =
      (session.snapshot.dirty && session.snapshot.agentConflictRevision === null) ||
      session.syncLoop !== null;
    if (!hasUnsavedNonConflictedEdits) continue;
    targets.push({
      session,
      promise: runSerializedSync(session)
        .then((ok) => ({ id: session.turnItemId, ok }))
        .catch(() => ({ id: session.turnItemId, ok: false })),
    });
  }
  if (targets.length === 0) return { ok: true, failureKey: "" };
  const timeoutMs = options?.timeoutMs ?? CHAT_SEND_FLUSH_TIMEOUT_MS;
  const allSaved = Promise.all(targets.map((entry) => entry.promise)).then((results) => {
    const failed = targets
      .filter((entry, index) => !results[index]?.ok)
      .map((entry) => `${entry.session.turnItemId}:${entry.session.localEditVersion}`)
      .sort();
    return { ok: failed.length === 0, failureKey: failed.join("|") };
  });
  if (timeoutMs <= 0) return allSaved;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<EmailDraftFlushStatus>((resolve) => {
    // @effect-diagnostics-next-line globalTimers:off -- bounded chat-send wait outside Effect
    timer = setTimeout(() => {
      const stillPending = targets
        .filter((entry) => entry.session.snapshot.dirty || entry.session.syncLoop !== null)
        .map((entry) => `${entry.session.turnItemId}:${entry.session.localEditVersion}`)
        .sort();
      resolve({ ok: false, failureKey: stillPending.join("|") || "timeout" });
    }, timeoutMs);
  });
  return Promise.race([allSaved, timedOut]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Flushes all unsaved non-conflicted local email draft edits in this thread before the agent's next
 * turn runs, returning `true` when every eligible draft saved cleanly within the budget.
 */
export async function flushPendingEmailDraftEdits(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly timeoutMs?: number },
): Promise<boolean> {
  const status = await flushPendingEmailDraftEditsWithStatus(environmentId, threadId, options);
  return status.ok;
}
