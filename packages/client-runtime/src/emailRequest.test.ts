import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  applyResolvedEmailReply,
  derivePendingEmailRequests,
  emailComposerFields,
  emailDraftController,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  flushPendingEmailDraftEdits,
  parseAddressList,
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

  it("clears previous CC recipients when switching reply targets from Reply All to Reply", () => {
    const item = makeItem("item-reply", 1);
    const initial = emailComposerFields({
      ...item.draft,
      to: ["alice@example.com"],
      cc: ["cc-from-a@example.com"],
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
});
