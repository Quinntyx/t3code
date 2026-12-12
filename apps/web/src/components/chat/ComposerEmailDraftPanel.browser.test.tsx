import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { emailDraftController, type EmailRequestItem } from "@t3tools/client-runtime/email-request";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  canAnswer: true,
  answerCalls: [] as Array<unknown>,
  updateDraftCalls: [] as Array<unknown>,
  searchInboxCalls: [] as Array<unknown>,
  resolveReplyCalls: [] as Array<unknown>,
  answerAtom: null as unknown,
}));

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const permissionAtom = () => mockState.answerAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      answerEmailRequest: {
        kind: "answer",
        permissionAtom,
      },
      updateEmailDraft: {
        kind: "update",
        permissionAtom,
      },
      searchEmailInbox: {
        kind: "search",
        permissionAtom,
      },
      resolveEmailReply: {
        kind: "resolve",
        permissionAtom,
      },
    },
  };
});

vi.mock("../../state/attachments", () => ({
  attachmentEnvironment: {
    createUploadUrl: { kind: "upload" },
    remove: { kind: "remove-upload" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { kind?: string }) => {
    return async (args: { input: unknown }) => {
      if (command.kind === "answer") {
        mockState.answerCalls.push(args.input);
        return { _tag: "Success" as const, value: undefined };
      }
      if (command.kind === "update") {
        mockState.updateDraftCalls.push(args.input);
        const payload = args.input as { draft: EmailRequestItem["draft"]; baseRevision?: number };
        return {
          _tag: "Success" as const,
          value: {
            draft: payload.draft,
            revision: (payload.baseRevision ?? 1) + 1,
            lastEditedBy: "user" as const,
          },
        };
      }
      if (command.kind === "search") {
        mockState.searchInboxCalls.push(args.input);
        return {
          _tag: "Success" as const,
          value: {
            available: true,
            accounts: ["work"],
            messages: [
              {
                account: "work",
                messageId: "orig@example.com",
                headers: { From: "Ada <ada@example.com>", Subject: "Q4 Plan" },
                headersTruncated: false,
                tags: ["inbox"],
                timestamp: 1,
              },
            ],
          },
        };
      }
      if (command.kind === "resolve") {
        mockState.resolveReplyCalls.push(args.input);
        return {
          _tag: "Success" as const,
          value: {
            replyTo: {
              account: "work",
              messageId: "orig@example.com",
              from: "Ada <ada@example.com>",
              subject: "Q4 Plan",
            },
            inReplyTo: "<orig@example.com>",
            references: ["<orig@example.com>"],
            suggestedAccount: "work",
            suggestedTo: ["Ada <ada@example.com>"],
            suggestedCc: ["Bob <bob@example.com>"],
            suggestedSubject: "Re: Q4 Plan",
          },
        };
      }
      return { _tag: "Success" as const, value: undefined };
    };
  },
}));

import { ComposerEmailDraftPanel } from "./ComposerEmailDraftPanel";

const envId = EnvironmentId.make("env-email-panel");
const threadId = ThreadId.make("thread-email-panel");
const now = DateTime.makeUnsafe("2026-12-06T12:00:00Z");

function makeEmailItem(
  id: string,
  subject: string,
  body: string,
  ordinal: number,
): EmailRequestItem {
  return {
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
    title: subject,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "email_request",
    accounts: [{ name: "work", from: "Me <me@example.com>" }],
    draft: {
      account: "work",
      to: ["ada@example.com"],
      cc: [],
      bcc: [],
      subject,
      body,
    },
    initialDraft: {
      account: "work",
      to: ["ada@example.com"],
      cc: [],
      bcc: [],
      subject,
      body,
    },
    draftRevision: 1,
    agentSeenRevision: 1,
    lastEditedBy: "agent",
    emailStatus: "pending",
  };
}

function setup() {
  emailDraftController.resetAllForTest();
  mockState.canAnswer = true;
  mockState.answerCalls = [];
  mockState.updateDraftCalls = [];
  mockState.searchInboxCalls = [];
  mockState.resolveReplyCalls = [];
  mockState.answerAtom = Atom.make(true);
}

describe("ComposerEmailDraftPanel", () => {
  it("paginates multiple pending email drafts, edits with TipTap, and preserves edits on discard", async () => {
    setup();
    const first = makeEmailItem("email-1", "First subject", "Hello **Ada**", 1);
    const second = {
      ...makeEmailItem("email-2", "Second subject", "Second body", 2),
      deliveryAttemptId: "unconfirmed-attempt",
    };

    await using screen = await render(
      <ComposerEmailDraftPanel environmentId={envId} pendingEmailRequests={[first, second]} />,
      { router: false }, // panel renders standalone inside ComposerBanner without route hooks
    );

    await expect
      .element(screen.getByTestId("email-draft-pagination-count"))
      .toHaveTextContent("1/2");
    await expect.element(screen.getByTestId("email-draft-body-editor")).toBeVisible();
    // Bold text renders via TipTap WYSIWYG strong tag.
    expect(
      screen.getByTestId("email-draft-body-editor").element().querySelector("strong")?.textContent,
    ).toBe("Ada");

    // Start an upload on draft 1, page to draft 2 and back: Send on draft 1 stays disabled until upload finishes.
    emailDraftController.beginUpload(envId, first);
    await userEvent.click(screen.getByRole("button", { name: "Next email draft" }));
    await expect
      .element(screen.getByTestId("email-draft-pagination-count"))
      .toHaveTextContent("2/2");
    await userEvent.click(screen.getByRole("button", { name: "Previous email draft" }));
    await expect
      .element(screen.getByTestId("email-draft-pagination-count"))
      .toHaveTextContent("1/2");
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    emailDraftController.endUpload(envId, first.threadId, first.id);
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();

    // In-flight reply resolution also disables Send until resolution finishes.
    emailDraftController.beginReplyResolution(envId, first);
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    emailDraftController.endReplyResolution(envId, first.threadId, first.id);
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();

    // Edit subject and discard: edited subject is sent in the discard payload.
    const subjectInput = screen.getByLabelText("Subject");
    await userEvent.clear(subjectInput);
    await userEvent.type(subjectInput, "Edited before discard");
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(mockState.answerCalls).toHaveLength(1);
    expect(mockState.answerCalls[0]).toMatchObject({
      turnItemId: first.id,
      baseRevision: 2,
      answer: {
        type: "discard",
        draft: { subject: "Edited before discard" },
      },
    });

    // Switch to next draft via pagination.
    await userEvent.click(screen.getByRole("button", { name: "Next email draft" }));
    await expect
      .element(screen.getByTestId("email-draft-pagination-count"))
      .toHaveTextContent("2/2");
    await expect.element(screen.getByLabelText("Subject")).toHaveValue("Second subject");
    await expect.element(screen.getByRole("button", { name: "Send" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Discard" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
    expect(mockState.answerCalls[1]).toMatchObject({
      turnItemId: second.id,
      answer: { type: "close_unconfirmed", deliveryAttemptId: second.deliveryAttemptId },
    });
  });

  it("picks an inbox email to reply-all to via Reply to…", async () => {
    setup();
    const draft = makeEmailItem("email-reply", "", "Sounds good!", 1);

    await using screen = await render(
      <ComposerEmailDraftPanel environmentId={envId} pendingEmailRequests={[draft]} />,
      { router: false }, // panel renders standalone inside ComposerBanner without route hooks
    );

    await userEvent.click(screen.getByRole("button", { name: "Reply to…" }));
    await expect.element(page.getByText("Q4 Plan")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "All" }));

    await expect.element(screen.getByLabelText("Subject")).toHaveValue("Re: Q4 Plan");
    await expect.element(screen.getByLabelText("Cc")).toHaveValue("Bob <bob@example.com>");
    await expect.element(screen.getByText("Ada <ada@example.com> · Q4 Plan")).toBeVisible();

    // Switching from Reply All to single-sender Reply clears previous CC recipients while keeping the input mounted.
    await userEvent.click(screen.getByRole("button", { name: "Reply to…" }));
    await expect.element(page.getByText("Q4 Plan")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Reply", exact: true }));
    await vi.waitFor(() => {
      const lastUpdate = mockState.updateDraftCalls.at(-1) as
        | { draft: EmailRequestItem["draft"] }
        | undefined;
      expect(lastUpdate?.draft.cc).toEqual([]);
    });
    await expect.element(screen.getByLabelText("Cc")).toHaveValue("");
  });

  it("renders inline email images in TipTap and toggles inline disposition", async () => {
    setup();
    const base = makeEmailItem(
      "email-inline",
      "Visual update",
      "Intro\n\n![chart.png](t3-email-image://img-1)\n\nOutro",
      1,
    );
    const draftWithInlineImage: EmailRequestItem = {
      ...base,
      draft: {
        ...base.draft,
        attachments: [
          {
            id: "img-1",
            filename: "chart.png",
            mimeType: "image/png",
            sizeBytes: 2048,
            disposition: "inline",
            contentId: "img-1@t3code.inline",
            source: { kind: "uploaded", attachmentId: "att-img-1" },
          },
        ],
      },
    };
    await using screen = await render(
      <ComposerEmailDraftPanel
        environmentId={envId}
        threadId={threadId}
        pendingEmailRequests={[draftWithInlineImage]}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Insert image" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove inline image chart.png" }))
      .toBeVisible();

    // Toggling the chip from Inline to regular attachment removes the inline node and saves.
    await userEvent.click(screen.getByRole("button", { name: "Inline" }));
    await expect.element(screen.getByRole("button", { name: "Make inline" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove inline image chart.png" }))
      .not.toBeInTheDocument();

    // Toggling back to inline restores the inline TipTap image node.
    await userEvent.click(screen.getByRole("button", { name: "Make inline" }));
    await expect
      .element(screen.getByRole("button", { name: "Remove inline image chart.png" }))
      .toBeVisible();

    // A trailing inline image keeps an editable paragraph below it so typing adds text instead of deleting the image.
    const editor = screen.getByTestId("email-draft-body-editor");
    await userEvent.click(editor);
    await userEvent.keyboard("Closing note");
    await expect
      .element(screen.getByRole("button", { name: "Remove inline image chart.png" }))
      .toBeVisible();
    await expect.element(editor.getByText(/Closing note/)).toBeVisible();
  });
});
