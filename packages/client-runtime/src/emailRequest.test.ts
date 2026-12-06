import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  derivePendingEmailRequests,
  emailComposerEdits,
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  emailRequestDisplay,
  flushPendingEmailDraftEdits,
  parseAddressList,
  registerEmailDraftFlusher,
} from "./emailRequest.ts";

describe("parseAddressList", () => {
  it("keeps commas inside quoted names and angle brackets", () => {
    expect(
      parseAddressList('"Lovelace, Ada" <ada@example.com>, bob@example.com;\ncarol@example.com,,'),
    ).toEqual(['"Lovelace, Ada" <ada@example.com>', "bob@example.com", "carol@example.com"]);
    expect(parseAddressList("  ")).toEqual([]);
  });
});

describe("emailRequestDisplay", () => {
  const draft = {
    account: "school",
    to: ['"Lovelace, Ada" <ada@example.com>', "bob@example.com"],
    cc: [],
    bcc: [],
    subject: "Office hours",
    body: "",
  };

  it("never offers the composer for a draft inherited from another thread", () => {
    expect(emailRequestDisplay({ emailStatus: "pending", draft }, "inherited").kind).toBe(
      "pending-elsewhere",
    );
  });

  it("names who the email went to", () => {
    expect(emailRequestDisplay({ emailStatus: "sent", draft }, "local")).toEqual({
      kind: "answered",
      outcome: "sent",
      label: "Sent “Office hours” to Lovelace, Ada and 1 more",
    });
  });
});

describe("emailRequestAnswerInput and collaborative draft helpers", () => {
  const item = {
    id: TurnItemId.make("turn-item:email-1"),
    threadId: ThreadId.make("thread-1"),
    draftRevision: 1,
    draft: {
      account: "work",
      to: ["ada@example.com"],
      cc: [],
      bcc: [],
      subject: "Hello",
      body: "Initial body",
    },
  };

  it("includes edited draft fields when discarding", () => {
    const fields = {
      ...emailComposerFields(item.draft),
      body: "User edited body before discard",
    };
    const input = emailRequestAnswerInput(item, { type: "discard", fields });
    expect(input).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: {
        type: "discard",
        draft: emailDraftFromFields(fields),
      },
    });
  });

  it("treats omitted optional reply/attachments identically to empty", () => {
    expect(
      emailDraftsEqual(item.draft, {
        ...item.draft,
        attachments: [],
        references: [],
      }),
    ).toBe(true);
  });

  it("replaces synced local cache when server revision advances", () => {
    const updated = { ...item.draft, body: "Agent updated" };
    emailComposerEdits.markSynced(item, emailComposerFields(item.draft), 1);
    const read = emailComposerEdits.get({ ...item, draft: updated, draftRevision: 2 });
    expect(read.body).toBe("Agent updated");
    emailComposerEdits.clear(item);
  });

  it("flushes only flushers registered for the matching environment and thread", async () => {
    const env = EnvironmentId.make("env-1");
    const t1 = ThreadId.make("thread-1");
    const t2 = ThreadId.make("thread-2");
    const flush1 = vi.fn(async () => undefined);
    const flush2 = vi.fn(async () => undefined);
    const off1 = registerEmailDraftFlusher(env, t1, "item-1", flush1);
    const off2 = registerEmailDraftFlusher(env, t2, "item-2", flush2);
    try {
      await flushPendingEmailDraftEdits(env, t1);
      expect(flush1).toHaveBeenCalledTimes(1);
      expect(flush2).not.toHaveBeenCalled();
    } finally {
      off1();
      off2();
    }
  });

  it("derives only local pending email drafts sorted by ordinal", () => {
    const makeRow = (
      id: string,
      ordinal: number,
      emailStatus: "pending" | "sent",
      visibility: "local" | "inherited",
    ) =>
      ({
        visibility,
        item: {
          type: "email_request",
          id: TurnItemId.make(id),
          ordinal,
          emailStatus,
          draft: item.draft,
        },
      }) as unknown as Parameters<typeof derivePendingEmailRequests>[0][number];

    const pending = derivePendingEmailRequests([
      makeRow("second", 20, "pending", "local"),
      makeRow("sent", 5, "sent", "local"),
      makeRow("inherited", 3, "pending", "inherited"),
      makeRow("first", 10, "pending", "local"),
    ]);
    expect(pending.map((entry) => entry.id)).toEqual(["first", "second"]);
  });
});
