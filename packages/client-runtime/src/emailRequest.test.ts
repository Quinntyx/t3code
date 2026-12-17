import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  applyResolvedEmailReply,
  createEmailReplySearchController,
  derivePendingEmailRequests,
  emailComposerFields,
  emailDraftController,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  flushPendingEmailDraftEdits,
  flushPendingEmailDraftEditsWithStatus,
  insertEmailInlineImage,
  parseAddressList,
  removeEmailAttachment,
  toggleEmailAttachmentInline,
  validateEmailAttachmentBatch,
  type EmailDraftSyncResult,
  type EmailDraftSyncTransport,
  type EmailRequestItem,
} from "./emailRequest.ts";

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

const makeItem = (
  id: string,
  ordinal: number,
  overrides?: Partial<EmailRequestItem>,
): EmailRequestItem =>
  ({
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "waiting",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    type: "email_request",
    accounts: [
      { name: "work", from: "Ada <ada@work.example>" },
      { name: "personal", from: "Ada <ada@personal.example>" },
    ],
    draft: {
      account: "work",
      to: ["bob@example.com"],
      cc: [],
      bcc: [],
      subject: `Draft ${id}`,
      body: `Body ${id}`,
    },
    draftRevision: 1,
    agentSeenRevision: 1,
    lastEditedBy: "agent",
    emailStatus: "pending",
    ...overrides,
  }) as unknown as EmailRequestItem;

describe("emailRequest client-runtime helpers", () => {
  beforeEach(() => {
    emailDraftController.resetAllForTest();
  });

  it("parses quoted and multi-delimited address lists", () => {
    expect(
      parseAddressList('"Lovelace, Ada" <ada@example.com>, bob@example.com; carol@example.com'),
    ).toEqual(['"Lovelace, Ada" <ada@example.com>', "bob@example.com", "carol@example.com"]);
  });

  it("derives only local pending email drafts sorted by ordinal", () => {
    const d2 = makeItem("item-2", 20);
    const d1 = makeItem("item-1", 10);
    const sent = makeItem("item-3", 5, { emailStatus: "sent", status: "completed" });
    const inherited = makeItem("item-4", 1);

    const pending = derivePendingEmailRequests([
      { visibility: "local", item: d2 } as never,
      { visibility: "inherited", item: inherited } as never,
      { visibility: "local", item: sent } as never,
      { visibility: "local", item: d1 } as never,
    ]);

    expect(pending.map((item) => item.id)).toEqual([d1.id, d2.id]);
  });

  it("preserves edited fields and baseRevision on both send and discard answers", () => {
    const item = makeItem("item-1", 1);
    const edited = { ...emailComposerFields(item.draft), body: "User revised before discarding" };

    const discardInput = emailRequestAnswerInput(item, {
      type: "discard",
      fields: edited,
      baseRevision: 3,
    });
    expect(discardInput).toEqual({
      threadId,
      turnItemId: item.id,
      baseRevision: 3,
      answer: {
        type: "discard",
        draft: emailDraftFromFields(edited),
      },
    });

    const sendInput = emailRequestAnswerInput(item, {
      type: "send",
      fields: edited,
      baseRevision: 3,
    });
    expect(sendInput?.baseRevision).toBe(3);
  });

  it("clears previous CC and BCC recipients when switching reply targets", () => {
    const item = makeItem("item-reply", 1);
    const initial = emailComposerFields({
      ...item.draft,
      to: ["alice@example.com"],
      cc: ["cc-from-a@example.com"],
      bcc: ["bcc-from-a@example.com"],
      subject: "Re: Thread A",
      replyTo: { account: "work", messageId: "msg-a", subject: "Thread A" },
      inReplyTo: "<a@example.com>",
    });

    const switchedToReply = applyResolvedEmailReply(
      initial,
      item.accounts,
      {
        replyTo: { account: "work", messageId: "msg-b", subject: "Thread B" },
        inReplyTo: "<b@example.com>",
        references: ["<b@example.com>"],
        suggestedAccount: "work",
        suggestedTo: ["bob@example.com"],
        suggestedCc: ["cc-from-b@example.com"],
        suggestedSubject: "Re: Thread B",
      },
      false,
    );
    expect(switchedToReply.to).toBe("bob@example.com");
    expect(switchedToReply.cc).toBe("");
    expect(switchedToReply.bcc).toBe("");
    expect(switchedToReply.subject).toBe("Re: Thread B");

    const switchedToReplyAllEmptyCc = applyResolvedEmailReply(
      { ...initial, cc: "cc-from-a@example.com" },
      item.accounts,
      {
        replyTo: { account: "work", messageId: "msg-c", subject: "Thread C" },
        inReplyTo: "<c@example.com>",
        references: ["<c@example.com>"],
        suggestedAccount: "personal",
        suggestedTo: ["carol@example.com"],
        suggestedCc: [],
        suggestedSubject: "Re: Thread C",
      },
      true,
    );
    expect(switchedToReplyAllEmptyCc.account).toBe("personal");
    expect(switchedToReplyAllEmptyCc.cc).toBe("");
  });

  it("reconciles agent revisions even while unsubscribed, and flags conflicts when dirty", () => {
    const itemV1 = makeItem("item-reconcile", 1);
    emailDraftController.reconcile(envId, itemV1);

    // Clean session adopts agent revision 2 even with no mounted subscribers.
    const itemV2 = makeItem("item-reconcile", 1, {
      draft: { ...itemV1.draft, body: "Agent updated body" },
      draftRevision: 2,
      lastEditedBy: "agent",
    });
    const adopted = emailDraftController.reconcile(envId, itemV2);
    expect(adopted.fields.body).toBe("Agent updated body");
    expect(adopted.baseRevision).toBe(2);
    expect(adopted.agentConflictRevision).toBeNull();

    // Dirty session surfaces conflict banner on agent revision 3 without losing local edits.
    emailDraftController.edit(envId, itemV2, { ...adopted.fields, body: "User local draft" });
    const itemV3 = makeItem("item-reconcile", 1, {
      draft: { ...itemV1.draft, body: "Agent revision 3" },
      draftRevision: 3,
      lastEditedBy: "agent",
    });
    const conflicted = emailDraftController.reconcile(envId, itemV3);
    expect(conflicted.fields.body).toBe("User local draft");
    expect(conflicted.agentConflictRevision).toBe(3);
  });

  it("serializes concurrent flushes, merges claimed attachment IDs during typing, and flushes unmounted drafts", async () => {
    const item = makeItem("item-sync", 1);
    let resolveFirst!: (value: {
      readonly ok: true;
      readonly result: {
        readonly draft: EmailRequestItem["draft"];
        readonly revision: number;
        readonly lastEditedBy: "user";
      };
    }) => void;
    const calls: Array<{ readonly baseRevision: number | undefined; readonly body: string }> = [];
    const transport: EmailDraftSyncTransport = {
      updateDraft: vi.fn<EmailDraftSyncTransport["updateDraft"]>((input) => {
        calls.push({ baseRevision: input.baseRevision, body: input.draft.body });
        if (calls.length === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          ok: true as const,
          result: {
            draft: input.draft,
            revision: (input.baseRevision ?? 1) + 1,
            lastEditedBy: "user" as const,
          },
        });
      }),
    };

    emailDraftController.reconcile(envId, item, transport);
    const withPendingAttachment = {
      ...emailComposerFields(item.draft),
      body: "First edit",
      attachments: [
        {
          id: "att-1",
          filename: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          source: { kind: "uploaded" as const, attachmentId: "pending-abc" },
        },
      ],
    };
    emailDraftController.edit(envId, item, withPendingAttachment, { transport });

    // Trigger two concurrent flushes (e.g. blur + chat send) — must serialize, not race.
    const flushA = flushPendingEmailDraftEdits(envId, threadId);
    const flushB = flushPendingEmailDraftEdits(envId, threadId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ baseRevision: 1, body: "First edit" });

    // User keeps typing while the first sync is in flight.
    emailDraftController.edit(envId, item, { ...withPendingAttachment, body: "Second edit" });

    // Server resolves first sync having claimed pending-abc -> thread-1-claimed.
    resolveFirst({
      ok: true,
      result: {
        draft: {
          ...emailDraftFromFields(withPendingAttachment),
          attachments: [
            {
              id: "att-1",
              filename: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 2048,
              source: { kind: "uploaded", attachmentId: "thread-1-claimed" },
            },
          ],
        },
        revision: 2,
        lastEditedBy: "user",
      },
    });

    const [okA, okB] = await Promise.all([flushA, flushB]);
    expect(okA).toBe(true);
    expect(okB).toBe(true);
    // Second pass ran sequentially with baseRevision: 2 and preserved the claimed attachment ID!
    expect(calls).toEqual([
      { baseRevision: 1, body: "First edit" },
      { baseRevision: 2, body: "Second edit" },
    ]);
    const snap = emailDraftController.getSnapshot(envId, item);
    expect(snap.dirty).toBe(false);
    expect(snap.baseRevision).toBe(3);
    expect(snap.fields.attachments[0]?.source).toEqual({
      kind: "uploaded",
      attachmentId: "thread-1-claimed",
    });
    expect(snap.fields.attachments[0]?.sizeBytes).toBe(2048);
  });

  it("compares drafts semantically via emailDraftsEqual", () => {
    const a = makeItem("a", 1).draft;
    expect(emailDraftsEqual(a, { ...a, attachments: [] })).toBe(true);
    expect(emailDraftsEqual(a, { ...a, body: "Changed" })).toBe(false);
  });

  it("keeps conflict visible when an older save ack resolves after a newer agent revision arrived", async () => {
    const item1 = makeItem("race-ack", 1, { draftRevision: 1 });
    let resolveRev2!: (value: Awaited<ReturnType<EmailDraftSyncTransport["updateDraft"]>>) => void;
    const transport: EmailDraftSyncTransport = {
      updateDraft: () =>
        new Promise((resolve) => {
          resolveRev2 = resolve;
        }),
    };

    emailDraftController.reconcile(envId, item1, transport);
    emailDraftController.edit(
      envId,
      item1,
      { ...emailComposerFields(item1.draft), body: "User rev 2" },
      { immediateSync: true, transport },
    );
    // User keeps typing locally after rev 2 left, creating a real divergence against rev 3.
    emailDraftController.edit(
      envId,
      item1,
      { ...emailComposerFields(item1.draft), body: "User rev 2 + more typing" },
      { transport },
    );

    // Agent rev 3 arrives via projection while rev 2 save is still in flight.
    const item3 = makeItem("race-ack", 1, {
      draftRevision: 3,
      lastEditedBy: "agent",
      draft: { ...item1.draft, body: "Agent rev 3" },
    });
    emailDraftController.reconcile(envId, item3, transport);
    expect(emailDraftController.getSnapshot(envId, item3).agentConflictRevision).toBe(3);

    // Older rev 2 ack resolves: must NOT clear the rev 3 conflict or hide rev 3.
    resolveRev2({
      ok: true,
      result: {
        draft: { ...item1.draft, body: "User rev 2" },
        revision: 2,
        lastEditedBy: "user",
      },
    });
    const flushed = await emailDraftController.flushDraft(envId, threadId, item1.id);
    expect(flushed).toBe(false);
    const snap = emailDraftController.getSnapshot(envId, item3);
    expect(snap.agentConflictRevision).toBe(3);
    expect(snap.seenServerRevision).toBe(3);
    expect(snap.dirty).toBe(true);

    // Accepting agent version restores rev 3 cleanly.
    const accepted = emailDraftController.acceptAgentVersion(envId, item3);
    expect(accepted.fields.body).toBe("Agent rev 3");
    expect(accepted.baseRevision).toBe(3);
    expect(accepted.agentConflictRevision).toBeNull();
  });

  it("prevents stale in-flight conflict from clobbering acceptAgentVersion and uses authoritative conflict draft", async () => {
    const item1 = makeItem("race-accept", 1, { draftRevision: 1 });
    let resolveFirst!: (value: Awaited<ReturnType<EmailDraftSyncTransport["updateDraft"]>>) => void;
    const transport: EmailDraftSyncTransport = {
      updateDraft: () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    };

    emailDraftController.reconcile(envId, item1, transport);
    emailDraftController.edit(
      envId,
      item1,
      { ...emailComposerFields(item1.draft), body: "Stale edit" },
      { immediateSync: true, transport },
    );

    // Agent rev 2 arrives and user accepts it BEFORE rev 1 RPC completes.
    const item2 = makeItem("race-accept", 1, {
      draftRevision: 2,
      lastEditedBy: "agent",
      draft: { ...item1.draft, body: "Agent rev 2" },
    });
    emailDraftController.reconcile(envId, item2, transport);
    emailDraftController.acceptAgentVersion(envId, item2);

    // Stale rev 1 RPC returns a conflict; epoch guard must discard it (no phantom rev 3).
    resolveFirst({ ok: false, conflict: true });
    await Promise.resolve();
    await Promise.resolve();
    const snap = emailDraftController.getSnapshot(envId, item2);
    expect(snap.agentConflictRevision).toBeNull();
    expect(snap.baseRevision).toBe(2);
    expect(snap.fields.body).toBe("Agent rev 2");

    // Also verify conflict carrying currentDraft/currentRevision lets acceptAgentVersion adopt rev 3
    // even if projection item is still at rev 2.
    const transport2: EmailDraftSyncTransport = {
      updateDraft: async () => ({
        ok: false,
        conflict: true,
        currentRevision: 3,
        currentDraft: { ...item1.draft, body: "Agent rev 3 from RPC" },
      }),
    };
    emailDraftController.edit(
      envId,
      item2,
      { ...emailComposerFields(item2.draft), body: "Conflicting edit" },
      { transport: transport2 },
    );
    await emailDraftController.flushDraft(envId, threadId, item2.id);
    const adopted = emailDraftController.acceptAgentVersion(envId, item2);
    expect(adopted.baseRevision).toBe(3);
    expect(adopted.fields.body).toBe("Agent rev 3 from RPC");
  });

  it("syncs keepUserVersion even when local text reverted to rev 1 while server moved to rev 2", async () => {
    const item1 = makeItem("keep-revert", 1, { draftRevision: 1 });
    const calls: Array<{ baseRevision: number | undefined; body: string }> = [];
    const transport: EmailDraftSyncTransport = {
      updateDraft: async (input) => {
        calls.push({ baseRevision: input.baseRevision, body: input.draft.body });
        return {
          ok: true,
          result: {
            draft: input.draft,
            revision: (input.baseRevision ?? 1) + 1,
            lastEditedBy: "user",
          },
        };
      },
    };

    emailDraftController.reconcile(envId, item1, transport);
    // User types "AB", then backspaces to original rev-1 body ("Hello").
    emailDraftController.edit(envId, item1, {
      ...emailComposerFields(item1.draft),
      body: "Hello!",
    });
    emailDraftController.edit(envId, item1, { ...emailComposerFields(item1.draft), body: "Hello" });

    // Agent edits server to rev 2 "Agent text".
    const item2 = makeItem("keep-revert", 1, {
      draftRevision: 2,
      lastEditedBy: "agent",
      draft: { ...item1.draft, body: "Agent text" },
    });
    emailDraftController.reconcile(envId, item2, transport);
    expect(emailDraftController.getSnapshot(envId, item2).agentConflictRevision).toBe(2);

    // User clicks Keep mine: must send "Hello" over server rev 2 ("Agent text") -> rev 3.
    const ok = await emailDraftController.keepUserVersion(envId, item2, transport);
    expect(ok).toBe(true);
    expect(calls).toEqual([{ baseRevision: 2, body: "Hello" }]);
    expect(emailDraftController.getSnapshot(envId, item2).baseRevision).toBe(3);
  });

  it("evicts closed sessions on already_answered or pruneThread and tracks per-session uploads across page switches", async () => {
    const itemA = makeItem("closed-a", 1);
    const itemB = makeItem("upload-b", 2);
    const closedTransport: EmailDraftSyncTransport = {
      updateDraft: async () => ({ ok: false, conflict: false, closed: true }),
    };

    emailDraftController.reconcile(envId, itemA, closedTransport);
    emailDraftController.edit(envId, itemA, {
      ...emailComposerFields(itemA.draft),
      body: "Unsaved",
    });

    // Flushing a closed draft auto-evicts it and returns true so chat sends are never poisoned.
    expect(await flushPendingEmailDraftEdits(envId, threadId)).toBe(true);

    // Track per-session pending uploads independently of editor mount state.
    emailDraftController.reconcile(envId, itemB);
    emailDraftController.beginUpload(envId, itemB);
    expect(await flushPendingEmailDraftEdits(envId, threadId)).toBe(false);
    expect(emailDraftController.getSnapshot(envId, itemB).pendingUploads).toBe(1);
    emailDraftController.endUpload(envId, threadId, itemB.id);
    expect(emailDraftController.getSnapshot(envId, itemB).pendingUploads).toBe(0);

    // pruneThread drops drafts no longer in the active pending set.
    emailDraftController.pruneThread(envId, threadId, new Set());
    expect(emailDraftController.getSnapshot(envId, itemB).dirty).toBe(false);

    const releaseOld = emailDraftController.reserveUploadSlot(envId, itemB, 128);
    const oldLookup = emailDraftController.beginReplyResolution(envId, itemB);
    expect(await flushPendingEmailDraftEdits(envId, threadId)).toBe(false);
    emailDraftController.pruneThread(envId, threadId, new Set());
    const releaseNew = emailDraftController.reserveUploadSlot(envId, itemB, 128);
    emailDraftController.beginReplyResolution(envId, itemB);
    releaseOld();
    emailDraftController.endReplyResolution(envId, threadId, itemB.id, oldLookup);
    expect(emailDraftController.getSnapshot(envId, itemB)).toMatchObject({
      pendingUploadBytes: 128,
      pendingReplyResolutions: 1,
    });
    releaseNew();
    emailDraftController.clear(envId, threadId, itemB.id);

    // Shared attachment batch validator rejects empty files cleanly.
    const batch = validateEmailAttachmentBatch(
      [],
      [
        { name: "empty.txt", sizeBytes: 0 },
        { name: "ok.txt", sizeBytes: 128 },
      ],
    );
    expect(batch.ok).toBe(false);
    expect(batch.accepted).toEqual([{ name: "ok.txt", sizeBytes: 128 }]);
  });

  it("ref-counts thread transports across child unmounts, stops canonicalization loops, tracks reply resolution, ingests answer conflicts, and keeps paged-out drafts", async () => {
    const item = makeItem("rc-1", 1, { draftRevision: 1 });
    let parentCalls = 0;
    const parentTransport: EmailDraftSyncTransport = {
      updateDraft: async (input) => {
        parentCalls += 1;
        // Simulate server canonicalizing subject/attachments differently from local fields.
        return {
          ok: true,
          result: {
            draft: { ...input.draft, subject: "Canonical Subject" },
            revision: input.baseRevision + 1,
            lastEditedBy: "user",
          },
        };
      },
    };
    const childTransport: EmailDraftSyncTransport = {
      updateDraft: async () => ({
        ok: false,
        conflict: false,
        error: "child should be unregistered",
      }),
    };

    const unregisterParent = emailDraftController.registerTransport(
      envId,
      threadId,
      parentTransport,
    );
    const unregisterChild = emailDraftController.registerTransport(envId, threadId, childTransport);
    // Child unmounts (e.g. panel collapses): parent's transport must remain active!
    unregisterChild();

    emailDraftController.reconcile(envId, item);
    emailDraftController.edit(envId, item, {
      ...emailComposerFields(item.draft),
      body: "Collapsed edit",
    });
    expect(await flushPendingEmailDraftEdits(envId, threadId)).toBe(true);
    // Canonical response from server must NOT trigger a second retry loop!
    expect(parentCalls).toBe(1);
    expect(emailDraftController.getSnapshot(envId, item).fields.subject).toBe("Canonical Subject");
    expect(emailDraftController.getSnapshot(envId, item).dirty).toBe(false);

    // Reply resolution counter blocks Send per session.
    emailDraftController.beginReplyResolution(envId, item);
    expect(emailDraftController.getSnapshot(envId, item).pendingReplyResolutions).toBe(1);
    emailDraftController.endReplyResolution(envId, threadId, item.id);
    expect(emailDraftController.getSnapshot(envId, item).pendingReplyResolutions).toBe(0);

    // Answer draft_conflict ingests authoritative server state and surfaces conflict banner.
    const msgText = emailDraftController.ingestAnswerFailure(envId, item, {
      reason: "draft_conflict",
      currentRevision: 5,
      currentDraft: { ...item.draft, body: "Agent rev 5" },
    });
    expect(msgText).toBeNull();
    expect(emailDraftController.getSnapshot(envId, item).agentConflictRevision).toBe(5);
    const adopted = emailDraftController.acceptAgentVersion(envId, item);
    expect(adopted.baseRevision).toBe(5);
    expect(adopted.fields.body).toBe("Agent rev 5");

    // derivePendingEmailRequests preserves drafts from projection.pendingEmailRequests even when visibleTurnItems is empty.
    const derived = derivePendingEmailRequests({
      pendingEmailRequests: [item],
      visibleTurnItems: [],
    });
    expect(derived.map((d) => d.id)).toEqual([item.id]);

    unregisterParent();
  });

  it("preserves raw typing delimiters on autosave ack, caches subscribers stably, and enforces in-flight upload caps", async () => {
    const item = makeItem("typing-1", 1, { draftRevision: 1 });
    const echoTransport: EmailDraftSyncTransport = {
      updateDraft: async (input) => ({
        ok: true,
        result: {
          draft: input.draft,
          revision: input.baseRevision + 1,
          lastEditedBy: "user",
        },
      }),
    };

    const subA = emailDraftController.getSubscriber(envId, threadId, item.id);
    const subB = emailDraftController.getSubscriber(envId, threadId, item.id);
    expect(subA).toBe(subB);

    emailDraftController.reconcile(envId, item, echoTransport);
    emailDraftController.edit(envId, item, {
      ...emailComposerFields(item.draft),
      to: "ada@example.com, ",
      subject: "Quarterly update ",
    });
    expect(await emailDraftController.flushDraft(envId, threadId, item.id)).toBe(true);
    const snap = emailDraftController.getSnapshot(envId, item);
    expect(snap.fields.to).toBe("ada@example.com, ");
    expect(snap.fields.subject).toBe("Quarterly update ");
    expect(snap.dirty).toBe(false);
    expect(snap.baseRevision).toBe(2);

    // Reserve in-flight bytes and verify an overlapping batch respects the remaining budget.
    const release = emailDraftController.reserveUploadSlot(envId, item, 20 * 1024 * 1024);
    const afterReserve = emailDraftController.getSnapshot(envId, item);
    const batch = validateEmailAttachmentBatch(
      afterReserve.fields.attachments,
      [{ name: "second.bin", sizeBytes: 10 * 1024 * 1024 }],
      undefined,
      {
        count: afterReserve.pendingUploadFileCount,
        bytes: afterReserve.pendingUploadBytes,
      },
    );
    expect(batch.ok).toBe(false);
    expect(batch.accepted).toEqual([]);
    release();
    expect(emailDraftController.getSnapshot(envId, item).pendingUploadFileCount).toBe(0);
    expect(emailDraftController.getSnapshot(envId, item).pendingUploadBytes).toBe(0);
  });

  it("discards stale out-of-order reply lookups and invalidates in-flight lookups on clearReplyTarget", () => {
    const item = makeItem("reply-race", 1, { draftRevision: 1 });
    emailDraftController.reconcile(envId, item);

    // Pick A (op 1), then pick B (op 2).
    const opA = emailDraftController.beginReplyResolution(envId, item);
    const opB = emailDraftController.beginReplyResolution(envId, item);
    expect(emailDraftController.getSnapshot(envId, item).pendingReplyResolutions).toBe(1);

    // B resolves first -> applies B and unlocks Send immediately.
    const appliedB = emailDraftController.applyReplyResolution(
      envId,
      item,
      opB,
      {
        replyTo: { account: "gmail", messageId: "msg-b", subject: "Subject B" },
        inReplyTo: "<msg-b>",
        suggestedTo: ["b@example.com"],
        suggestedCc: [],
        suggestedSubject: "Re: Subject B",
      },
      false,
    );
    expect(appliedB).toBe(true);
    expect(emailDraftController.getSnapshot(envId, item).fields.to).toBe("b@example.com");
    expect(emailDraftController.getSnapshot(envId, item).fields.subject).toBe("Re: Subject B");
    expect(emailDraftController.getSnapshot(envId, item).pendingReplyResolutions).toBe(0);

    // Stale A resolves later -> MUST be discarded, leaving B's recipients and headers intact!
    const appliedA = emailDraftController.applyReplyResolution(
      envId,
      item,
      opA,
      {
        replyTo: { account: "gmail", messageId: "msg-a", subject: "Subject A" },
        inReplyTo: "<msg-a>",
        suggestedTo: ["a@example.com"],
        suggestedCc: [],
        suggestedSubject: "Re: Subject A",
      },
      false,
    );
    expect(appliedA).toBe(false);
    expect(emailDraftController.getSnapshot(envId, item).fields.to).toBe("b@example.com");
    expect(emailDraftController.getSnapshot(envId, item).fields.inReplyTo).toBe("<msg-b>");

    // Start op C, then clear reply target before C returns -> C must be ignored!
    const opC = emailDraftController.beginReplyResolution(envId, item);
    emailDraftController.clearReplyTarget(envId, item);
    expect(emailDraftController.getSnapshot(envId, item).pendingReplyResolutions).toBe(0);
    expect(emailDraftController.getSnapshot(envId, item).fields.inReplyTo).toBeUndefined();
    const appliedC = emailDraftController.applyReplyResolution(
      envId,
      item,
      opC,
      {
        replyTo: { account: "gmail", messageId: "msg-c", subject: "Subject C" },
        inReplyTo: "<msg-c>",
        suggestedTo: ["c@example.com"],
        suggestedCc: [],
        suggestedSubject: "Re: Subject C",
      },
      false,
    );
    expect(appliedC).toBe(false);
    expect(emailDraftController.getSnapshot(envId, item).fields.inReplyTo).toBeUndefined();

    // User edits To and Subject while a slow reply lookup is in flight: those newer edits are preserved!
    const opD = emailDraftController.beginReplyResolution(envId, item);
    emailDraftController.edit(envId, item, {
      ...emailDraftController.getSnapshot(envId, item).fields,
      to: "manual@example.com",
      subject: "My manual subject",
    });
    const appliedD = emailDraftController.applyReplyResolution(
      envId,
      item,
      opD,
      {
        replyTo: { account: "gmail", messageId: "msg-d", subject: "Subject D" },
        inReplyTo: "<msg-d>",
        suggestedTo: ["d@example.com"],
        suggestedCc: ["cc-d@example.com"],
        suggestedSubject: "Re: Subject D",
      },
      true,
    );
    expect(appliedD).toBe(true);
    const afterD = emailDraftController.getSnapshot(envId, item).fields;
    expect(afterD.to).toBe("manual@example.com");
    expect(afterD.subject).toBe("My manual subject");
    expect(afterD.cc).toBe("cc-d@example.com");
    expect(afterD.inReplyTo).toBe("<msg-d>");
  });

  it("flushes debounced edits on transport unmount, resumes stranded off-thread uploads on remount, and bounds stalled chat flushes", async () => {
    const item = makeItem("nav-1", 1, { draftRevision: 1 });
    const savedBodies: Array<string> = [];
    const savedAttachmentCounts: Array<number> = [];
    const transport: EmailDraftSyncTransport = {
      updateDraft: async (input) => {
        savedBodies.push(input.draft.body);
        savedAttachmentCounts.push(input.draft.attachments?.length ?? 0);
        return {
          ok: true,
          result: {
            draft: input.draft,
            revision: input.baseRevision + 1,
            lastEditedBy: "user",
          },
        };
      },
    };

    const unregister1 = emailDraftController.registerTransport(envId, threadId, transport);
    emailDraftController.reconcile(envId, item);
    emailDraftController.edit(envId, item, {
      ...emailComposerFields(item.draft),
      body: "Edited right before switching threads",
    });
    // Switching away within 400ms debounce unregisters transport -> flushes immediately!
    unregister1();
    await Promise.resolve();
    await Promise.resolve();
    expect(savedBodies).toEqual(["Edited right before switching threads"]);

    // Upload finishes while no transport is mounted -> stays dirty until transport registers again.
    emailDraftController.appendAttachments(envId, item, [
      {
        id: "att-late",
        filename: "late.pdf",
        mimeType: "application/pdf",
        sizeBytes: 512,
        source: { kind: "uploaded", attachmentId: "pending-late" },
      },
    ]);
    expect(emailDraftController.getSnapshot(envId, item).dirty).toBe(true);
    expect(savedAttachmentCounts).toEqual([0]);

    // Returning to the thread registers transport -> automatically resumes stranded dirty session!
    const unregister2 = emailDraftController.registerTransport(envId, threadId, transport);
    await Promise.resolve();
    await Promise.resolve();
    expect(savedAttachmentCounts).toEqual([0, 1]);
    expect(emailDraftController.getSnapshot(envId, item).dirty).toBe(false);
    unregister2();

    // A stalled save RPC must NOT hang flushPendingEmailDraftEdits indefinitely.
    const stalledTransport: EmailDraftSyncTransport = {
      updateDraft: () => new Promise(() => {}),
    };
    const unregisterStalled = emailDraftController.registerTransport(
      envId,
      threadId,
      stalledTransport,
    );
    emailDraftController.edit(envId, item, {
      ...emailComposerFields(item.draft),
      body: "Stalled edit",
    });
    const flushed = await flushPendingEmailDraftEdits(envId, threadId, { timeoutMs: 25 });
    expect(flushed).toBe(false);
    unregisterStalled();
  });

  it("adopts clean ancestor ACKs without false conflict, invalidates in-flight reply lookups on snapshot adoption, tracks answering across remounts, and skips already-conflicted drafts on chat flush", async () => {
    // 1. RFC 5322 address list parsing handles escaped quotes, comments, and quoted angle brackets.
    expect(
      parseAddressList(
        '"O\\"Brien, Pat" <p@example.com>, "A < B" <ab@example.com>, Alice (Team, Lead) <a@example.com>',
      ),
    ).toEqual([
      '"O\\"Brien, Pat" <p@example.com>',
      '"A < B" <ab@example.com>',
      "Alice (Team, Lead) <a@example.com>",
    ]);

    // 2. Clean ancestor ACK: rev 2 RPC returns AFTER rev 3 (agent edit building on rev 2) already arrived.
    const item = makeItem("ancestor-ack", 1);
    let resolveRev2!: (res: EmailDraftSyncResult) => void;
    const transport: EmailDraftSyncTransport = {
      updateDraft: () =>
        new Promise<EmailDraftSyncResult>((resolve) => {
          resolveRev2 = resolve;
        }),
    };
    const unregister = emailDraftController.registerTransport(envId, threadId, transport);
    emailDraftController.reconcile(envId, item);
    emailDraftController.edit(envId, item, {
      ...emailComposerFields(item.draft),
      body: "User rev 2",
    });
    const executeAnswer = vi.fn(async () => ({ ok: true as const }));
    const approval = emailDraftController.answerDraft(envId, item, "send", executeAnswer);
    // Agent builds on rev 2 -> rev 3 arrives via WebSocket before rev 2 RPC ACK returns.
    const itemRev3 = makeItem("ancestor-ack", 1, {
      draftRevision: 3,
      lastEditedBy: "agent",
      draft: { ...item.draft, body: "Agent rev 3 on top of user rev 2" },
    });
    emailDraftController.reconcile(envId, itemRev3);
    resolveRev2({
      ok: true,
      result: {
        draft: { ...item.draft, body: "User rev 2" },
        revision: 2,
        lastEditedBy: "user",
      },
    });
    expect((await approval).ok).toBe(false);
    expect(executeAnswer).not.toHaveBeenCalled();
    const afterAncestorAck = emailDraftController.getSnapshot(envId, itemRev3);
    expect(afterAncestorAck.agentConflictRevision).toBeNull();
    expect(afterAncestorAck.dirty).toBe(false);
    expect(afterAncestorAck.baseRevision).toBe(3);
    expect(afterAncestorAck.fields.body).toBe("Agent rev 3 on top of user rev 2");

    // 3. Unrelated agent body edit preserves an in-flight reply lookup, whereas a reply-header change invalidates it.
    const bodyEditOpId = emailDraftController.beginReplyResolution(envId, itemRev3);
    const itemRev4BodyOnly = makeItem("ancestor-ack", 1, {
      draftRevision: 4,
      lastEditedBy: "agent",
      draft: { ...item.draft, body: "Agent refined body", subject: "Saved while looking up" },
    });
    emailDraftController.reconcile(envId, itemRev4BodyOnly);
    expect(emailDraftController.getSnapshot(envId, itemRev4BodyOnly).pendingReplyResolutions).toBe(
      1,
    );
    expect(
      emailDraftController.applyReplyResolution(
        envId,
        itemRev4BodyOnly,
        bodyEditOpId,
        {
          replyTo: {
            account: "work",
            messageId: "m-1",
            subject: "Old",
            from: '"Alice <Ops>" <alice@example.com>',
          },
          suggestedTo: ['"Alice <Ops>" <alice@example.com>'],
          suggestedCc: ['"Alice <Ops>" <alice@example.com>', "bob@example.com"],
          suggestedSubject: "Re: Old",
        },
        true,
      ),
    ).toBe(true);
    const afterReplyOnBodyEdit = emailDraftController.getSnapshot(envId, itemRev4BodyOnly);
    expect(afterReplyOnBodyEdit.fields.body).toBe("Agent refined body");
    expect(afterReplyOnBodyEdit.fields.subject).toBe("Saved while looking up");
    expect(afterReplyOnBodyEdit.fields.cc).toBe("bob@example.com");

    // Switching reply target to a message with NO usable sender clears previous `To` instead of retaining it.
    const clearedTo = applyResolvedEmailReply(
      afterReplyOnBodyEdit.fields,
      itemRev4BodyOnly.accounts,
      {
        replyTo: { account: "work", messageId: "m-2", subject: "Imported" },
        suggestedTo: [],
        suggestedCc: [],
        suggestedSubject: "Re: Imported",
      },
      false,
    );
    expect(clearedTo.to).toBe("");

    // Server reply-header update invalidates an in-flight reply lookup.
    const itemRev5Clean = makeItem("reply-invalidate", 1, {
      draftRevision: 5,
      lastEditedBy: "agent",
      draft: { ...item.draft, subject: "Agent updated subject" },
    });
    emailDraftController.reconcile(envId, itemRev5Clean);
    const supersededOpId = emailDraftController.beginReplyResolution(envId, itemRev5Clean);
    const itemRev6ReplyChange = makeItem("reply-invalidate", 1, {
      draftRevision: 6,
      lastEditedBy: "agent",
      draft: {
        ...itemRev5Clean.draft,
        replyTo: { account: "work", messageId: "m-agent" },
        inReplyTo: "<m-agent>",
      },
    });
    emailDraftController.reconcile(envId, itemRev6ReplyChange);
    expect(
      emailDraftController.getSnapshot(envId, itemRev6ReplyChange).pendingReplyResolutions,
    ).toBe(0);
    expect(
      emailDraftController.applyReplyResolution(
        envId,
        itemRev6ReplyChange,
        supersededOpId,
        {
          replyTo: { account: "work", messageId: "m-user" },
          suggestedTo: ["x@y.com"],
          suggestedCc: [],
          suggestedSubject: "Re: User",
        },
        false,
      ),
    ).toBe(false);

    // Operation errors persist in session state across pagination remounts and survive sibling attachment appends.
    emailDraftController.setOperationError(
      envId,
      threadId,
      itemRev6ReplyChange.id,
      "Upload failed for b.pdf",
    );
    emailDraftController.appendAttachments(envId, itemRev6ReplyChange, [
      {
        id: "att-ok",
        filename: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 128,
        source: { kind: "uploaded", attachmentId: "pending-ok" },
      },
    ]);
    expect(emailDraftController.getSnapshot(envId, itemRev6ReplyChange).operationError).toBe(
      "Upload failed for b.pdf",
    );
    unregister();
    const itemRev4 = makeItem("answer-lock", 1);
    emailDraftController.reconcile(envId, itemRev4);

    // 4. Per-draft `answering` lock lives in controller snapshot across pagination remounts.
    let resolveAnswer!: () => void;
    const answerPromise = emailDraftController.answerDraft(
      envId,
      itemRev4,
      "send",
      () =>
        new Promise<{ readonly ok: true }>((resolve) => {
          resolveAnswer = () => resolve({ ok: true });
        }),
    );
    expect(emailDraftController.getSnapshot(envId, itemRev4).answering).toBe(true);
    // Second concurrent answer is ignored while first is answering.
    expect(
      await emailDraftController.answerDraft(envId, itemRev4, "send", async () => ({ ok: true })),
    ).toEqual({ ok: false, error: null });
    resolveAnswer();
    expect(await answerPromise).toEqual({ ok: true, error: null });

    emailDraftController.clear(envId, threadId, item.id);
    emailDraftController.clear(envId, threadId, itemRev6ReplyChange.id);

    // 5. Already-conflicted off-page draft does NOT block unrelated chat sends.
    const conflicted = makeItem("conflicted-a", 2);
    emailDraftController.reconcile(envId, conflicted);
    emailDraftController.edit(envId, conflicted, {
      ...emailComposerFields(conflicted.draft),
      body: "Local conflicted edit",
    });
    emailDraftController.reconcile(
      envId,
      makeItem("conflicted-a", 2, {
        draftRevision: 2,
        lastEditedBy: "agent",
        draft: { ...conflicted.draft, body: "Agent edit" },
      }),
    );
    expect(emailDraftController.getSnapshot(envId, conflicted).agentConflictRevision).toBe(2);
    const chatFlush = await flushPendingEmailDraftEditsWithStatus(envId, threadId);
    expect(chatFlush).toEqual({ ok: true, failureKey: "" });
    emailDraftController.clear(envId, threadId, conflicted.id);

    // 6. Switching to a subjectless reply target clears stale subject instead of preserving the old one.
    const subjectCleared = applyResolvedEmailReply(
      {
        account: "work",
        to: "alice@example.com",
        cc: "",
        bcc: "",
        subject: "Stale Subject",
        body: "Body",
        attachments: [],
      },
      [{ name: "work", from: "Me <me@example.com>" }],
      {
        replyTo: { account: "work", messageId: "no-subj@example.com" },
        inReplyTo: "<no-subj@example.com>",
        references: ["<no-subj@example.com>"],
        suggestedTo: ["bob@example.com"],
        suggestedCc: [],
        suggestedSubject: "",
      },
      false,
    );
    expect(subjectCleared.subject).toBe("");

    // 7. Equal-revision reconciliation upgrades agentConflictByAgent after a draft_conflict RPC,
    //    and remote closure preserves dirty edits in closedDirtyDrafts + skips duplicate answer RPC.
    const remoteCloseItem = makeItem("remote-close", 1);
    emailDraftController.reconcile(envId, remoteCloseItem);
    const unregClose = emailDraftController.registerTransport(envId, threadId, {
      updateDraft: async () => ({
        ok: false as const,
        conflict: true as const,
        error: "Agent edited draft",
        currentRevision: 2,
      }),
    });
    emailDraftController.edit(envId, remoteCloseItem, {
      ...emailComposerFields(remoteCloseItem.draft),
      body: "Unsaved paragraph",
    });
    await emailDraftController.flushDraft(envId, threadId, remoteCloseItem.id);
    expect(emailDraftController.getSnapshot(envId, remoteCloseItem).agentConflictByAgent).toBe(
      false,
    );
    emailDraftController.reconcile(
      envId,
      makeItem("remote-close", 1, {
        draftRevision: 2,
        lastEditedBy: "agent",
        draft: { ...remoteCloseItem.draft, body: "Agent rev 2" },
      }),
    );
    expect(emailDraftController.getSnapshot(envId, remoteCloseItem).agentConflictByAgent).toBe(
      true,
    );
    unregClose();

    // Closing on another device via pruneThread preserves dirty edits for copy/recovery.
    emailDraftController.pruneThread(envId, threadId, new Set());
    const recovered = emailDraftController.getClosedDirtyDrafts(envId, threadId);
    expect(recovered.length).toBe(1);
    expect(recovered[0]?.body).toBe("Unsaved paragraph");
    const copy = (write: (text: string) => Promise<boolean | void>) =>
      emailDraftController.copyClosedDirtyDraft(envId, threadId, recovered[0]!.turnItemId, write);
    const recovery = () => emailDraftController.getClosedDirtyDrafts(envId, threadId)[0];
    await copy(async () => {
      throw new Error("Clipboard unavailable");
    });
    expect(recovery()).toMatchObject({ copyStatus: "manual", body: "Unsaved paragraph" });
    await copy(async () => false);
    expect(recovery()?.copyStatus).toBe("manual");
    const clipboard = Promise.withResolvers<void>();
    const copying = copy(() => clipboard.promise);
    expect(recovery()?.copyStatus).not.toBe("copied");
    clipboard.resolve();
    await copying;
    expect(recovery()?.copyStatus).toBe("copied");
    emailDraftController.dismissClosedDirtyDraft(envId, threadId, recovered[0]!.turnItemId);
    expect(emailDraftController.getClosedDirtyDrafts(envId, threadId)).toEqual([]);

    // Autosave returning `closed` records recovery and prevents answerDraft from firing executeAnswer.
    const closedOnAnswer = makeItem("closed-on-answer", 1);
    emailDraftController.reconcile(envId, closedOnAnswer);
    const unregClosedRpc = emailDraftController.registerTransport(envId, threadId, {
      updateDraft: async () => ({
        ok: false as const,
        conflict: false as const,
        error: "Draft already closed",
        closed: true,
      }),
    });
    emailDraftController.edit(envId, closedOnAnswer, {
      ...emailComposerFields(closedOnAnswer.draft),
      body: "Typed before remote discard",
    });
    let answerCalled = false;
    const closedAnswerRes = await emailDraftController.answerDraft(
      envId,
      closedOnAnswer,
      "send",
      async () => {
        answerCalled = true;
        return { ok: true as const };
      },
    );
    expect(closedAnswerRes).toEqual({ ok: false, error: null });
    expect(answerCalled).toBe(false);
    const recoveredAfterRpc = emailDraftController.getClosedDirtyDrafts(envId, threadId);
    expect(recoveredAfterRpc.length).toBe(1);
    expect(recoveredAfterRpc[0]?.body).toBe("Typed before remote discard");
    emailDraftController.dismissClosedDirtyDraft(envId, threadId, recoveredAfterRpc[0]!.turnItemId);
    unregClosedRpc();

    const flushing = makeItem("pruned-during-flush", 1);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    emailDraftController.reconcile(envId, flushing, {
      updateDraft: async () => {
        started.resolve();
        await release.promise;
        return { ok: false, conflict: false, closed: true };
      },
    });
    emailDraftController.edit(envId, flushing, {
      ...emailComposerFields(flushing.draft),
      body: "Keep this",
      to: "new@example.org",
    });
    const attempt = emailDraftController.answerDraft(envId, flushing, "send", async () => {
      throw new Error("must not submit");
    });
    await started.promise;
    emailDraftController.pruneThread(envId, threadId, new Set());
    release.resolve();
    expect((await attempt).ok).toBe(false);
    expect(emailDraftController.getClosedDirtyDrafts(envId, threadId)).toMatchObject([
      { body: "Keep this", to: "new@example.org" },
    ]);
    emailDraftController.dismissClosedDirtyDraft(envId, threadId, flushing.id);

    // 8. Send/Discard `already_answered` preserves unsaved dirty edits, while self-initiated
    //    Send/Discard whose WS closure arrives mid-flight does NOT trigger a false recovery banner.
    const raceCloseItem = makeItem("race-close", 1);
    emailDraftController.reconcile(envId, raceCloseItem);
    const unregFailFlush = emailDraftController.registerTransport(envId, threadId, {
      updateDraft: async () => ({
        ok: false as const,
        conflict: false as const,
        error: "transient",
      }),
    });
    emailDraftController.edit(envId, raceCloseItem, {
      ...emailComposerFields(raceCloseItem.draft),
      body: "Local edit lost on remote discard",
    });
    const alreadyAnsweredRes = await emailDraftController.answerDraft(
      envId,
      raceCloseItem,
      "discard",
      async () => ({
        ok: false as const,
        interrupted: false as const,
        failure: { reason: "already_answered" },
      }),
    );
    expect(alreadyAnsweredRes).toEqual({ ok: false, error: null });
    const raceRecovered = emailDraftController.getClosedDirtyDrafts(envId, threadId);
    expect(raceRecovered.length).toBe(1);
    expect(raceRecovered[0]?.body).toBe("Local edit lost on remote discard");
    emailDraftController.dismissClosedDirtyDraft(envId, threadId, raceRecovered[0]!.turnItemId);

    const selfCloseItem = makeItem("self-close", 1);
    emailDraftController.reconcile(envId, selfCloseItem);
    emailDraftController.edit(envId, selfCloseItem, {
      ...emailComposerFields(selfCloseItem.draft),
      body: "Self sent body",
    });
    let resolveSelfSend!: () => void;
    let notifyEnteredExecute!: () => void;
    const enteredExecute = new Promise<void>((resolve) => {
      notifyEnteredExecute = resolve;
    });
    const selfSendPromise = emailDraftController.answerDraft(
      envId,
      selfCloseItem,
      "send",
      () =>
        new Promise<{ readonly ok: true }>((resolve) => {
          resolveSelfSend = () => resolve({ ok: true });
          notifyEnteredExecute();
        }),
    );
    // WS projection update removes the draft while executeAnswer is in flight.
    await enteredExecute;
    emailDraftController.pruneThread(envId, threadId, new Set());
    expect(emailDraftController.getClosedDirtyDrafts(envId, threadId)).toEqual([]);
    resolveSelfSend();
    await selfSendPromise;
    unregFailFlush();

    const unconfirmed = { ...makeItem("unknown-delivery", 1), deliveryAttemptId: "attempt-1" };
    const answers: unknown[] = [];
    for (const action of ["send", "discard", "close_unconfirmed"] as const) {
      await emailDraftController.answerDraft(envId, unconfirmed, action, async (input) => {
        answers.push(input.answer);
        return { ok: true };
      });
    }
    expect(answers).toEqual([{ type: "close_unconfirmed", deliveryAttemptId: "attempt-1" }]);
  });

  it("embeds, toggles, removes, and protects inline image attachments across edits and fences", () => {
    const imageAtt = {
      id: "img-1",
      source: { kind: "uploaded" as const, attachmentId: "att-img-1" },
      filename: "chart.png",
      mimeType: "image/png",
      sizeBytes: 120,
      disposition: "inline" as const,
    };
    const pdfAtt = {
      id: "pdf-1",
      source: { kind: "uploaded" as const, attachmentId: "att-pdf-1" },
      filename: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 500,
    };
    const insertedBody = insertEmailInlineImage("Intro\nOutro", imageAtt.id, imageAtt.filename, 5);
    expect(insertedBody.body).toBe("Intro\n\n![chart.png](t3-email-image://img-1)\n\nOutro");
    const inserted = {
      ...emailComposerFields(makeItem("inline-1", 1).draft),
      body: insertedBody.body,
      attachments: [pdfAtt, imageAtt],
    };

    const table = "| Price |\n|---|\n| $1 | ![photo](t3-email-image://img-1) |";
    const reinserted = toggleEmailAttachmentInline({ ...inserted, body: table }, imageAtt.id, {
      action: "inline",
    });
    expect(reinserted.body).toBe(`${table}\n\n![chart.png](t3-email-image://img-1)`);

    const toggledToAttachment = toggleEmailAttachmentInline(inserted, "img-1");
    expect(toggledToAttachment.body).toBe("Intro\n\nOutro");
    expect(
      toggledToAttachment.attachments.find((a) => a.id === "img-1")?.disposition,
    ).toBeUndefined();

    const toggledBackInline = toggleEmailAttachmentInline(toggledToAttachment, "img-1");
    expect(toggledBackInline.body).toContain("![chart.png](t3-email-image://img-1)");
    expect(toggledBackInline.attachments.find((a) => a.id === "img-1")?.disposition).toBe("inline");

    const removed = removeEmailAttachment(toggledBackInline, "img-1");
    expect(removed.body).toBe("Intro\n\nOutro");
    expect(removed.attachments.map((a) => a.id)).toEqual(["pdf-1"]);

    // Stale anchorBody during an async upload appends cleanly instead of splicing mid-word.
    const uploadItem = makeItem("inline-anchor", 2);
    emailDraftController.reconcile(envId, uploadItem);
    emailDraftController.edit(envId, uploadItem, {
      ...emailComposerFields(uploadItem.draft),
      body: "Hello typing during upload",
    });
    const afterUpload = emailDraftController.appendAttachments(envId, uploadItem, [imageAtt], {
      insertInlineAtCursor: 3,
      anchorBody: "Hello",
    });
    expect(afterUpload?.fields.body).toBe(
      "Hello typing during upload\n\n![chart.png](t3-email-image://img-1)",
    );
    emailDraftController.clear(envId, threadId, uploadItem.id);

    // Slow autosave response must not clobber a newer inline disposition toggle made during flight.
    let resolveFirstSave!: (res: {
      ok: true;
      result: {
        draft: EmailRequestItem["draft"];
        revision: number;
        lastEditedBy: "user";
      };
    }) => void;
    const savedPayloads: Array<EmailRequestItem["draft"]> = [];
    const raceItem = makeItem("inline-autosave-race", 1);
    const unregRace = emailDraftController.registerTransport(envId, threadId, {
      updateDraft: async (input) => {
        savedPayloads.push(input.draft);
        if (savedPayloads.length === 1) {
          return await new Promise((resolve) => {
            resolveFirstSave = resolve;
          });
        }
        return {
          ok: true as const,
          result: {
            draft: input.draft,
            revision: input.baseRevision + 1,
            lastEditedBy: "user" as const,
          },
        };
      },
    });
    emailDraftController.reconcile(envId, raceItem);
    const pendingUploadAtt = {
      id: "img-race",
      source: { kind: "uploaded" as const, attachmentId: "pending-img-race" },
      filename: "shot.png",
      mimeType: "image/png",
      sizeBytes: 256,
    };
    emailDraftController.edit(
      envId,
      raceItem,
      {
        ...emailComposerFields(raceItem.draft),
        attachments: [pendingUploadAtt],
      },
      { immediateSync: true },
    );
    // While save #1 (disposition: undefined) is in flight, user toggles the image inline.
    const currentBeforeToggle = emailDraftController.getSnapshot(envId, raceItem).fields;
    emailDraftController.edit(
      envId,
      raceItem,
      toggleEmailAttachmentInline(currentBeforeToggle, "img-race"),
    );
    // Server responds to save #1 with claimed thread attachmentId and old (non-inline) disposition.
    resolveFirstSave({
      ok: true,
      result: {
        draft: {
          ...raceItem.draft,
          attachments: [
            {
              ...pendingUploadAtt,
              source: { kind: "uploaded", attachmentId: "thread-claimed-img-race" },
            },
          ],
        },
        revision: 2,
        lastEditedBy: "user",
      },
    });
    return flushPendingEmailDraftEdits(envId, threadId).then(() => {
      const finalSnap = emailDraftController.getSnapshot(envId, raceItem);
      const finalAtt = finalSnap.fields.attachments.find((a) => a.id === "img-race");
      expect(finalAtt?.disposition).toBe("inline");
      expect(finalAtt?.source).toEqual({
        kind: "uploaded",
        attachmentId: "thread-claimed-img-race",
      });
      expect(savedPayloads).toHaveLength(2);
      expect(savedPayloads[1]?.attachments?.[0]?.disposition).toBe("inline");
      unregRace();
    });
  });

  it("coordinates debounced reply search, fallback account adoption, and stale response drops", async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ readonly account?: string | undefined; readonly query: string }> = [];
      const resolvers: Array<
        (value: {
          readonly kind: "success";
          readonly value: {
            readonly available: boolean;
            readonly account?: string;
            readonly accounts: ReadonlyArray<string>;
            readonly messages: ReadonlyArray<{
              readonly account: string;
              readonly messageId: string;
              readonly timestamp: number;
              readonly tags: ReadonlyArray<string>;
              readonly headersTruncated: boolean;
              readonly headers: Readonly<Record<string, string>>;
            }>;
          };
        }) => void
      > = [];

      const controller = createEmailReplySearchController({
        defaultAccount: "work",
        search: (input) => {
          calls.push({ account: input.account, query: input.query });
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        },
      });

      // Opening triggers an immediate search; resolving with a fallback account must NOT re-search.
      controller.setOpen(true, "work");
      expect(calls).toEqual([{ account: "work", query: "" }]);
      resolvers[0]!({
        kind: "success",
        value: {
          available: true,
          account: "personal",
          accounts: ["personal", "other"],
          messages: [],
        },
      });
      await Promise.resolve();
      expect(controller.getSnapshot().selectedAccount).toBe("personal");
      expect(calls).toHaveLength(1);

      // Debounced query fires once, and an older in-flight search resolving later is ignored.
      controller.setQuery("invoice");
      vi.advanceTimersByTime(220);
      controller.setQuery("invoice 2026");
      vi.advanceTimersByTime(220);
      expect(calls).toEqual([
        { account: "work", query: "" },
        { account: "personal", query: "invoice" },
        { account: "personal", query: "invoice 2026" },
      ]);
      resolvers[2]!({
        kind: "success",
        value: {
          available: true,
          account: "personal",
          accounts: ["personal", "other"],
          messages: [
            {
              account: "personal",
              messageId: "newer@example.com",
              timestamp: 2,
              tags: [],
              headersTruncated: false,
              headers: { Subject: "Newer" },
            },
          ],
        },
      });
      resolvers[1]!({
        kind: "success",
        value: {
          available: true,
          account: "personal",
          accounts: ["personal", "other"],
          messages: [
            {
              account: "personal",
              messageId: "stale@example.com",
              timestamp: 1,
              tags: [],
              headersTruncated: false,
              headers: { Subject: "Stale" },
            },
          ],
        },
      });
      await Promise.resolve();
      expect(controller.getSnapshot().messages.map((m) => m.messageId)).toEqual([
        "newer@example.com",
      ]);

      controller.dispose();
      const rebound = vi.fn(async () => ({ kind: "interrupted" as const }));
      controller.setSearch(rebound);
      expect(rebound).toHaveBeenCalledOnce();
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
