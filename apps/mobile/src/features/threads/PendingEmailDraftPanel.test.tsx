import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { emailDraftController, type EmailRequestItem } from "@t3tools/client-runtime/email-request";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { deriveEmailDraftPanelMaxHeight } from "./pendingUserInputLayout";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  answerCalls: [] as Array<unknown>,
  updateDraftCalls: [] as Array<unknown>,
  keyboardDismiss: vi.fn(),
  answerAtom: null as unknown,
  pickFilesResult: { files: [] as Array<Record<string, unknown>>, error: null as string | null },
  uploadAttachment: vi.fn(() => Effect.succeed("att-uploaded-1")),
  removePersistedFile: vi.fn(async () => {}),
  releasePendingUploads: vi.fn(async () => {}),
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Keyboard: { dismiss: mockState.keyboardDismiss },
  KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
  ActivityIndicator: () => null,
  Modal: ({ visible, children }: Children & { visible?: boolean }) =>
    visible ? <div data-modal="true">{children}</div> : null,
  View: ({ children }: Children) => <div>{children}</div>,
  ScrollView: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: Children & { onPress?: () => void; accessibilityLabel?: string }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: Children) => <div>{children}</div> },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(async () => true),
}));
vi.mock("expo-image", () => ({
  Image: (props: { accessibilityLabel?: string }) => <img alt={props.accessibilityLabel ?? ""} />,
}));
vi.mock("../../lib/assetImageSource", () => ({
  assetImageSource: (_env: unknown, _res: unknown, uri: string) => ({ uri }),
}));
const useAssetUrlStateSpy = vi.fn(() => ({ _tag: "Idle" as const }));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: (...args: ReadonlyArray<unknown>) =>
    (useAssetUrlStateSpy as (...params: ReadonlyArray<unknown>) => unknown)(...args),
}));

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, testID }: Children & { testID?: string }) => (
    <span data-testid={testID}>{children}</span>
  ),
  AppTextInput: (props: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
    onFocus?: () => void;
    onBlur?: () => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; onPress?: () => void; disabled?: boolean }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../lib/attachmentUpload", () => ({
  uploadComposerAttachment: mockState.uploadAttachment,
  releasePendingAttachmentUploads: mockState.releasePendingUploads,
}));
vi.mock("../../lib/composerImages", () => ({
  pickComposerFiles: vi.fn(async () => mockState.pickFilesResult),
  pickComposerMedia: vi.fn(async () => ({ attachments: [], error: null })),
  removePersistedComposerAttachmentFile: mockState.removePersistedFile,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    answerEmailRequest: { kind: "answer", permissionAtom: () => mockState.answerAtom },
    updateEmailDraft: { kind: "update", permissionAtom: () => mockState.answerAtom },
    searchEmailInbox: { kind: "search", permissionAtom: () => mockState.answerAtom },
    resolveEmailReply: { kind: "resolve", permissionAtom: () => mockState.answerAtom },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { kind?: string }) => async (args: { input: unknown }) => {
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
    return { _tag: "Success" as const, value: { available: false, accounts: [], messages: [] } };
  },
}));

import { PendingEmailDraftPanel } from "./PendingEmailDraftPanel";

const envId = EnvironmentId.make("env-mobile-email");
const threadId = ThreadId.make("thread-mobile-email");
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

describe("PendingEmailDraftPanel (mobile)", () => {
  it("paginates pending drafts, reports input focus ownership for Android keyboard stability, avoids dismissing unfocused keyboard on collapse, and preserves edits + baseRevision on discard", async () => {
    emailDraftController.resetAllForTest();
    mockState.answerCalls = [];
    mockState.updateDraftCalls = [];
    mockState.keyboardDismiss.mockReset();
    mockState.answerAtom = Atom.make(true);

    const focusChanges: boolean[] = [];
    const first = makeEmailItem("m-email-1", "Mobile First", "Body 1", 1);
    const second = makeEmailItem("m-email-2", "Mobile Second", "Body 2", 2);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[first, second]}
            onInputFocusChange={(focused) => focusChanges.push(focused)}
          />,
        );
      });

      expect(
        container.querySelector('[data-testid="email-draft-pagination-count"]')?.textContent,
      ).toBe("1/2");

      // Collapsing when email panel does NOT own focus must not dismiss another editor's keyboard.
      const collapseBtn = container.querySelector(
        'button[aria-label="Collapse email draft"]',
      ) as HTMLButtonElement;
      await act(async () => {
        collapseBtn.click();
      });
      expect(mockState.keyboardDismiss).not.toHaveBeenCalled();

      const expandBtn = container.querySelector(
        'button[aria-label="Expand email draft"]',
      ) as HTMLButtonElement;
      await act(async () => {
        expandBtn.click();
      });

      // Focus subject input (twice, simulating duplicate Android onFocus) -> notifies owned keyboard focus = true.
      const subjectInput = container.querySelector(
        'input[aria-label="Subject"]',
      ) as HTMLInputElement;
      expect(subjectInput.value).toBe("Mobile First");
      await act(async () => {
        subjectInput.focus();
        subjectInput.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(focusChanges.at(-1)).toBe(true);

      // Blur the focused field (starting the 60ms release timer) and paginate BEFORE the timer fires:
      // unmounting the editor must still release Android keyboard ownership (`false`).
      const nextBtn = container.querySelector(
        'button[aria-label="Next email draft"]',
      ) as HTMLButtonElement;
      await act(async () => {
        subjectInput.blur();
        nextBtn.click();
      });
      expect(focusChanges.at(-1)).toBe(false);
      expect(
        container.querySelector('[data-testid="email-draft-pagination-count"]')?.textContent,
      ).toBe("2/2");
      // The second draft must remain expanded (body editor still mounted), not collapsed by the first draft's unmount cleanup.
      expect(container.querySelector('input[aria-label="Message"]')).not.toBeNull();
      const secondSubject = container.querySelector(
        'input[aria-label="Subject"]',
      ) as HTMLInputElement;
      expect(secondSubject.value).toBe("Mobile Second");

      // In-flight uploads on draft 2 keep Send disabled even when tracked on the headless session.
      await act(async () => {
        emailDraftController.beginUpload(envId, second);
      });
      const sendBtnWhileUploading = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Send",
      );
      expect(sendBtnWhileUploading?.disabled).toBe(true);
      await act(async () => {
        emailDraftController.endUpload(envId, second.threadId, second.id);
      });

      // Discard preserves current draft payload.
      const discardBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Discard",
      );
      await act(async () => {
        discardBtn?.click();
      });
      expect(mockState.answerCalls).toHaveLength(1);
      expect(mockState.answerCalls[0]).toMatchObject({
        turnItemId: second.id,
        baseRevision: 1,
        answer: { type: "discard", draft: { subject: "Mobile Second" } },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("keeps prefilled Cc mounted when cleared and cleans up local and orphaned server attachment files", async () => {
    emailDraftController.resetAllForTest();
    mockState.answerCalls.length = 0;
    mockState.updateDraftCalls.length = 0;
    mockState.removePersistedFile.mockClear();
    mockState.releasePendingUploads.mockClear();
    mockState.uploadAttachment.mockReset();
    mockState.uploadAttachment.mockImplementation(() => Effect.succeed("att-uploaded-1"));
    mockState.answerAtom = Atom.make(true);

    const draftWithCc: EmailRequestItem = {
      ...makeEmailItem("mobile-cc-1", "With Cc", "Body", 1),
      draft: {
        account: "gmail",
        to: ["ada@example.com"],
        cc: ["carol@example.com"],
        bcc: [],
        subject: "With Cc",
        body: "Body",
      },
    };
    const focusChanges: Array<boolean> = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[draftWithCc]}
            onInputFocusChange={(focused) => focusChanges.push(focused)}
          />,
        );
      });

      const ccInput = container.querySelector('input[aria-label="Cc"]') as HTMLInputElement | null;
      expect(ccInput).not.toBeNull();
      expect(ccInput?.value).toBe("carol@example.com");

      // Focus Cc and clear it completely: the input must remain mounted so Android keyboard focus stays intact.
      await act(async () => {
        ccInput!.focus();
        ccInput!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(ccInput, "");
        ccInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.querySelector('input[aria-label="Cc"]')).toBe(ccInput);
      expect(focusChanges.at(-1)).toBe(true);

      // Pick one rejected (empty) file and one valid file: both local copies must be cleaned up.
      mockState.pickFilesResult = {
        files: [
          {
            fileUri: "file:///docs/empty.txt",
            name: "empty.txt",
            mimeType: "text/plain",
            sizeBytes: 0,
          },
          {
            fileUri: "file:///docs/report.pdf",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1024,
          },
        ],
        error: null,
      };
      const attachBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Attach file",
      );
      await act(async () => {
        attachBtn?.click();
      });
      expect(mockState.removePersistedFile).toHaveBeenCalledWith("file:///docs/empty.txt");
      expect(mockState.removePersistedFile).toHaveBeenCalledWith("file:///docs/report.pdf");

      // A blocking approval/question arriving while the user is focused in Cc must NOT unmount the input.
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[draftWithCc]}
            stackedWithBlockingPanel
            onInputFocusChange={(focused) => focusChanges.push(focused)}
          />,
        );
      });
      expect(container.querySelector('input[aria-label="Cc"]')).toBe(ccInput);

      // Paging to a second draft while stacked and expanded must keep the second draft expanded.
      const draft2 = makeEmailItem("email-2", "Second draft", "Second body", 2);
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[draftWithCc, draft2]}
            stackedWithBlockingPanel
            onInputFocusChange={(focused) => focusChanges.push(focused)}
          />,
        );
      });
      const nextBtn = container.querySelector(
        'button[aria-label="Next email draft"]',
      ) as HTMLButtonElement | null;
      expect(nextBtn).not.toBeNull();
      await act(async () => {
        nextBtn?.click();
      });
      expect(
        container.querySelector('[data-testid="email-draft-pagination-count"]')?.textContent,
      ).toBe("2/2");
      // The second draft must remain expanded (body editor still mounted), not collapsed by the first draft's unmount cleanup.
      expect(container.querySelector('input[aria-label="Message"]')).not.toBeNull();

      // Opening Reply-to modal while unfocused and then receiving a blocking panel keeps the modal mounted.
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[draft2]}
            stackedWithBlockingPanel={false}
          />,
        );
      });
      const replyBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Reply to…",
      );
      expect(replyBtn).toBeDefined();
      await act(async () => {
        replyBtn?.click();
      });
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            pendingEmailRequests={[draft2]}
            stackedWithBlockingPanel
          />,
        );
      });
      expect(container.querySelector('input[aria-label="Search inbox"]')).not.toBeNull();

      // Panel does not prune active sessions while pendingEmailRequestsLoaded is false.
      await act(async () => {
        emailDraftController.edit(envId, draft2, {
          ...emailDraftController.getSnapshot(envId, draft2).fields,
          subject: "Unsaved while loading",
        });
      });
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            threadId={threadId}
            pendingEmailRequests={[]}
            pendingEmailRequestsLoaded={false}
          />,
        );
      });
      expect(emailDraftController.getSnapshot(envId, draft2).fields.subject).toBe(
        "Unsaved while loading",
      );

      // Mobile inline image thumbnails pass disposition: "inline" inside AssetResource.
      useAssetUrlStateSpy.mockClear();
      const baseImgDraft = makeEmailItem("email-img-thumb", "With Image", "Hi", 9);
      const draftWithImage = {
        ...baseImgDraft,
        draft: {
          ...baseImgDraft.draft,
          attachments: [
            {
              id: "att-img-1",
              filename: "photo.png",
              mimeType: "image/png",
              sizeBytes: 1200,
              disposition: "inline" as const,
              contentId: "img-att-img-1@t3code.inline",
              source: { kind: "uploaded" as const, attachmentId: "thread-mobile-email-123-png" },
            },
          ],
        },
      };
      await act(async () => {
        root.render(
          <PendingEmailDraftPanel
            environmentId={envId}
            threadId={threadId}
            pendingEmailRequests={[draftWithImage]}
          />,
        );
      });
      expect(useAssetUrlStateSpy).toHaveBeenCalledWith(envId, {
        _tag: "attachment",
        attachmentId: "thread-mobile-email-123-png",
        fileName: "photo.png",
        disposition: "inline",
      });

      // Viewport height helper strictly respects remaining space above the composer and floating status pill.
      expect(
        deriveEmailDraftPanelMaxHeight({
          windowHeight: 500,
          keyboardHeight: 300,
          navigationHeaderHeight: 80,
          composerOverlapHeight: 0,
          outerPadding: 0,
        }),
      ).toBe(108);
      expect(
        deriveEmailDraftPanelMaxHeight({
          windowHeight: 320,
          keyboardHeight: 220,
          navigationHeaderHeight: 0,
          composerOverlapHeight: 64,
        }),
      ).toBe(24);
      expect(
        deriveEmailDraftPanelMaxHeight({
          windowHeight: 600,
          keyboardHeight: 250,
          navigationHeaderHeight: 80,
          composerOverlapHeight: 64,
          floatingControlHeight: 40,
          outerPadding: 12,
        }),
      ).toBe(142);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
