import type { EmailRequestUpdateDraftResult, OrchestrationV2EmailDraft } from "@t3tools/contracts";

import {
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  type EmailComposerFields,
  type EmailRequestItem,
} from "./emailRequestTransforms.ts";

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

export interface DraftSessionCore {
  readonly snapshot: EmailDraftSnapshot;
  /** Authoritative server snapshot; always advances atomically as a `(serverRevision, serverDraft)` pair. */
  readonly serverRevision: number;
  readonly serverDraft: OrchestrationV2EmailDraft;
  /** Monotonic epoch bumped on accept/keep/clear/clean-reconcile to discard stale in-flight RPC replies. */
  readonly syncEpoch: number;
  /** Monotonic counter bumped on every local user edit so canonical server responses never trigger retry loops. */
  readonly localEditVersion: number;
  /** Monotonic sequence, active token, and field baseline for per-draft reply lookups. */
  readonly replyOpSeq: number;
  readonly activeReplyOpId: number | null;
  readonly replyBaseline: Pick<
    EmailComposerFields,
    "account" | "to" | "cc" | "bcc" | "subject"
  > | null;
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

export function createInitialDraftSessionCore(
  item: Pick<EmailRequestItem, "draft" | "draftRevision">,
): DraftSessionCore {
  const rev = item.draftRevision ?? 1;
  return {
    snapshot: {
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
    },
    serverRevision: rev,
    serverDraft: item.draft,
    syncEpoch: 0,
    localEditVersion: 0,
    replyOpSeq: 0,
    activeReplyOpId: null,
    replyBaseline: null,
  };
}

/**
 * Pure transition that atomically adopts an authoritative server `(revision, draft)` pair.
 * Preserves an active reply lookup across unrelated server body edits while invalidating it if
 * explicitly requested (e.g. `acceptAgentVersion`) or if server reply headers changed.
 */
export function adoptServerSnapshotCore(
  core: DraftSessionCore,
  rev: number,
  draft: OrchestrationV2EmailDraft,
  options?: {
    readonly forceExternalBody?: boolean;
    readonly invalidateReplyLookup?: boolean;
  },
): DraftSessionCore {
  const previousServerDraft = core.serverDraft;
  const serverRevision = rev >= core.serverRevision ? rev : core.serverRevision;
  const serverDraft = rev >= core.serverRevision ? draft : core.serverDraft;
  const nextFields = emailComposerFields(serverDraft);
  const shouldInvalidateReply =
    options?.invalidateReplyLookup === true ||
    replyHeadersChanged(previousServerDraft, serverDraft);
  const replyOpSeq = shouldInvalidateReply ? core.replyOpSeq + 1 : core.replyOpSeq;
  const activeReplyOpId = shouldInvalidateReply ? null : core.activeReplyOpId;
  const replyBaseline = shouldInvalidateReply
    ? null
    : core.activeReplyOpId !== null
      ? {
          account: nextFields.account,
          to: nextFields.to,
          cc: nextFields.cc,
          bcc: nextFields.bcc,
          subject: nextFields.subject,
        }
      : core.replyBaseline;
  const bodyChanged =
    options?.forceExternalBody === true || nextFields.body !== core.snapshot.fields.body;
  return {
    ...core,
    serverRevision,
    serverDraft,
    syncEpoch: core.syncEpoch + 1,
    replyOpSeq,
    activeReplyOpId,
    replyBaseline,
    snapshot: {
      ...core.snapshot,
      fields: nextFields,
      baseRevision: serverRevision,
      seenServerRevision: serverRevision,
      dirty: false,
      agentConflictRevision: null,
      agentConflictByAgent: false,
      syncError: null,
      ...(shouldInvalidateReply ? { pendingReplyResolutions: 0 } : {}),
      externalBodyVersion: core.snapshot.externalBodyVersion + (bodyChanged ? 1 : 0),
    },
  };
}

/** Pure transition reconciling an incoming projected server item against local session state. */
export function reconcileCoreWithItem(
  core: DraftSessionCore,
  item: Pick<EmailRequestItem, "draft" | "draftRevision" | "lastEditedBy">,
  isSyncRunning: boolean,
): { readonly core: DraftSessionCore; readonly changed: boolean; readonly adoptedClean: boolean } {
  const incomingRev = item.draftRevision ?? 1;
  if (incomingRev < core.serverRevision) {
    return { core, changed: false, adoptedClean: false };
  }
  if (incomingRev === core.serverRevision) {
    const upgradedAgent =
      core.snapshot.agentConflictRevision !== null &&
      item.lastEditedBy === "agent" &&
      !core.snapshot.agentConflictByAgent;
    const nextCore: DraftSessionCore = {
      ...core,
      serverDraft: item.draft,
      ...(upgradedAgent
        ? {
            snapshot: {
              ...core.snapshot,
              agentConflictByAgent: true,
            },
          }
        : {}),
    };
    return { core: nextCore, changed: upgradedAgent, adoptedClean: false };
  }
  if (!core.snapshot.dirty && !isSyncRunning) {
    return {
      core: adoptServerSnapshotCore(core, incomingRev, item.draft),
      changed: true,
      adoptedClean: true,
    };
  }
  const localDraft = emailDraftFromFields(core.snapshot.fields);
  const matchesServer = emailDraftsEqual(localDraft, item.draft);
  const nextConflict = matchesServer
    ? null
    : item.lastEditedBy === "agent" || core.snapshot.agentConflictRevision !== null
      ? incomingRev
      : core.snapshot.agentConflictRevision;
  return {
    core: {
      ...core,
      serverRevision: incomingRev,
      serverDraft: item.draft,
      snapshot: {
        ...core.snapshot,
        seenServerRevision: incomingRev,
        agentConflictRevision: nextConflict,
        agentConflictByAgent:
          nextConflict === null
            ? false
            : item.lastEditedBy === "agent" || core.snapshot.agentConflictByAgent,
      },
    },
    changed: true,
    adoptedClean: false,
  };
}

export function applySyncConflictCore(
  core: DraftSessionCore,
  sentBaseRevision: number,
  currentDraft: OrchestrationV2EmailDraft | undefined,
  currentRevision: number | undefined,
): DraftSessionCore {
  const advanceServer =
    currentRevision !== undefined &&
    currentDraft !== undefined &&
    currentRevision >= core.serverRevision;
  const serverRevision = advanceServer ? currentRevision : core.serverRevision;
  const serverDraft = advanceServer ? currentDraft : core.serverDraft;
  return {
    ...core,
    serverRevision,
    serverDraft,
    snapshot: {
      ...core.snapshot,
      seenServerRevision: serverRevision,
      agentConflictRevision: Math.max(serverRevision, sentBaseRevision + 1),
      syncError: null,
    },
  };
}

/**
 * Pure transition applying a successful `updateDraft` server response:
 * reconciles server-owned attachment metadata without clobbering post-send inline disposition
 * toggles, handles clean ancestor ACKs vs concurrent conflicts, and decides whether a follow-up
 * resync is needed for edits typed while this save was in flight.
 */
export function applySyncSuccessCore(
  core: DraftSessionCore,
  sentDraft: OrchestrationV2EmailDraft,
  sentEditVersion: number,
  result: EmailRequestUpdateDraftResult,
): {
  readonly core: DraftSessionCore;
  readonly allSucceeded: boolean;
  readonly resyncRequested: boolean;
  readonly clearTimer: boolean;
} {
  const sentAttachmentsById = new Map((sentDraft.attachments ?? []).map((att) => [att.id, att]));
  const serverAttachmentsById = new Map(
    (result.draft.attachments ?? []).map((att) => [att.id, att]),
  );
  const mergedAttachments = core.snapshot.fields.attachments.map((current) => {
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
    (att, index) => att !== core.snapshot.fields.attachments[index],
  );
  const nextFields = attachmentsChanged
    ? { ...core.snapshot.fields, attachments: mergedAttachments }
    : core.snapshot.fields;
  const userEditedDuringFlight = core.localEditVersion !== sentEditVersion;

  if (result.revision < core.serverRevision) {
    if (!userEditedDuringFlight) {
      return {
        core: adoptServerSnapshotCore(core, core.serverRevision, core.serverDraft, {
          invalidateReplyLookup: replyHeadersChanged(result.draft, core.serverDraft),
        }),
        allSucceeded: true,
        resyncRequested: false,
        clearTimer: true,
      };
    }
    return {
      core: {
        ...core,
        snapshot: {
          ...core.snapshot,
          fields: nextFields,
          baseRevision: result.revision,
          seenServerRevision: core.serverRevision,
          dirty: true,
          agentConflictRevision: core.serverRevision,
          syncError: null,
        },
      },
      allSucceeded: false,
      resyncRequested: false,
      clearTimer: false,
    };
  }

  if (!userEditedDuringFlight) {
    const canonicalMatchesLocal = emailDraftsEqual(emailDraftFromFields(nextFields), result.draft);
    const resolvedFields = canonicalMatchesLocal ? nextFields : emailComposerFields(result.draft);
    const bodyNormalized = !canonicalMatchesLocal && resolvedFields.body !== nextFields.body;
    return {
      core: {
        ...core,
        serverRevision: result.revision,
        serverDraft: result.draft,
        snapshot: {
          ...core.snapshot,
          fields: resolvedFields,
          baseRevision: result.revision,
          seenServerRevision: result.revision,
          dirty: false,
          agentConflictRevision: null,
          agentConflictByAgent: false,
          syncError: null,
          externalBodyVersion: core.snapshot.externalBodyVersion + (bodyNormalized ? 1 : 0),
        },
      },
      allSucceeded: true,
      resyncRequested: false,
      clearTimer: false,
    };
  }

  const stillMatches = emailDraftsEqual(emailDraftFromFields(nextFields), result.draft);
  return {
    core: {
      ...core,
      serverRevision: result.revision,
      serverDraft: result.draft,
      snapshot: {
        ...core.snapshot,
        fields: nextFields,
        baseRevision: result.revision,
        seenServerRevision: result.revision,
        dirty: !stillMatches,
        agentConflictRevision: null,
        syncError: null,
      },
    },
    allSucceeded: true,
    resyncRequested: !stillMatches,
    clearTimer: false,
  };
}
