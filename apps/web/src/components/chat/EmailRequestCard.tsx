import { useAtomValue } from "@effect/atom-react";
import { pipe } from "effect/Function";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  EMAIL_REQUEST_NO_PERMISSION_NOTE,
  EMAIL_REQUEST_PRIVACY_NOTE,
  emailDraftController,
  emailRequestAnswerInput,
  emailRequestDisplay,
  emailRequestFailureMessage,
  interpretEmailDraftUpdateFailure,
  removeEmailAttachment,
  toggleEmailAttachmentInline,
  validateEmailAttachmentBatch,
  type EmailComposerFields,
  type EmailDraftSyncTransport,
  type EmailRequestItem,
} from "@t3tools/client-runtime/email-request";
import { extractEmailImageAttachmentIds, isInlineImageMimeType } from "@t3tools/shared/emailText";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ChatAttachmentId,
  EmailMessageSummary,
  EnvironmentId,
  OrchestrationV2EmailAttachment,
  OrchestrationV2ProjectedTurnItem,
  ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CornerUpLeftIcon,
  ImageIcon,
  LoaderCircleIcon,
  MailIcon,
  MinusIcon,
  PaperclipIcon,
  SearchIcon,
  SendIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { formatBytes } from "~/lib/formatBytes";
import { cn, randomUUID } from "~/lib/utils";
import { attachmentEnvironment } from "../../state/attachments";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import {
  EMPTY_COMPOSER_CONTEXT_RECORDS,
  type ComposerDraftContextRecords,
} from "../composerContextPresentation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { WorkLogRow } from "./WorkLog";

const EMPTY_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const EMPTY_CONTEXT_RECORDS: ComposerDraftContextRecords = EMPTY_COMPOSER_CONTEXT_RECORDS;

interface UploadingAttachment {
  readonly tempId: string;
  readonly filename: string;
  readonly sizeBytes: number;
}

export function useRegisterWebEmailDraftTransport(
  environmentId: EnvironmentId,
  threadId: ThreadId | undefined,
): void {
  const m = useMessages();
  const updateDraftRpc = useAtomCommand(serverEnvironment.updateEmailDraft, {
    label: "update email draft",
  });
  const latestRef = useRef({ environmentId, updateDraftRpc, m });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the ref-backed draft transport bound to current command and locale handles without escaping useEffectEvent
  useEffect(() => {
    latestRef.current = { environmentId, updateDraftRpc, m };
  }, [environmentId, updateDraftRpc, m]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a stable thread-scoped transport in the headless draft controller
  useEffect(() => {
    if (threadId === undefined) return;
    const transport: EmailDraftSyncTransport = {
      updateDraft: async (input) => {
        const current = latestRef.current;
        const result = await current.updateDraftRpc({
          environmentId: current.environmentId,
          input,
        });
        if (result._tag === "Success") {
          return { ok: true as const, result: result.value };
        }
        if (isAtomCommandInterrupted(result)) {
          return { ok: false as const, conflict: false };
        }
        return interpretEmailDraftUpdateFailure(squashAtomCommandFailure(result), current.m);
      },
    };
    return emailDraftController.registerTransport(environmentId, threadId, transport);
  }, [environmentId, threadId]);
}

export function EmailRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: EmailRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const m = useMessages();
  const { item } = props;
  const display = emailRequestDisplay(item, props.visibility, m);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? MailIcon
        : display.outcome === "sent"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={display.label}
      />
    );
  }
  return <EmailDraftComposer environmentId={props.environmentId} item={item} standalone />;
}

function ComposerRow(props: {
  readonly label: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2 border-t border-border/60 px-3">
      {props.htmlFor === undefined ? (
        <span className="w-14 shrink-0 text-xs leading-6.5 text-muted-foreground max-sm:leading-7.5">
          {props.label}
        </span>
      ) : (
        <label
          htmlFor={props.htmlFor}
          className="w-14 shrink-0 text-xs leading-6.5 text-muted-foreground max-sm:leading-7.5"
        >
          {props.label}
        </label>
      )}
      <div className="min-w-0 flex-1">{props.children}</div>
      {props.trailing}
    </div>
  );
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return "";
}

function ReplyToPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly defaultAccount: string;
  readonly onPick: (message: EmailMessageSummary, replyAll: boolean) => Promise<void>;
}) {
  const gt = useGT();
  const searchInbox = useAtomCommand(serverEnvironment.searchEmailInbox, {
    label: "search email inbox",
  });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [pickingId, setPickingId] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [messages, setMessages] = useState<ReadonlyArray<EmailMessageSummary>>([]);
  const [selectedAccount, setSelectedAccount] = useState<string | undefined>(props.defaultAccount);
  const [syncedDefaultAccount, setSyncedDefaultAccount] = useState(props.defaultAccount);
  if (props.defaultAccount !== syncedDefaultAccount) {
    setSyncedDefaultAccount(props.defaultAccount);
    setSelectedAccount(props.defaultAccount);
  }
  const [accounts, setAccounts] = useState<ReadonlyArray<string>>([]);
  const requestSeqRef = useRef(0);
  const skipNextAccountSearchRef = useRef<{
    readonly account: string;
    readonly query: string;
  } | null>(null);

  const executeSearch = async (nextQuery: string, accountOverride?: string) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    const result = await searchInbox({
      environmentId: props.environmentId,
      input: {
        ...(accountOverride ? { account: accountOverride } : {}),
        query: nextQuery,
        limit: 15,
      },
    });
    if (seq !== requestSeqRef.current) return;
    setLoading(false);
    if (result._tag === "Success") {
      setAvailable(result.value.available);
      setUnavailableReason(result.value.unavailableReason ?? null);
      setAccounts(result.value.accounts);
      setMessages(result.value.messages);
      const resolvedAccount = result.value.account ?? result.value.accounts[0];
      if (resolvedAccount && resolvedAccount !== selectedAccount) {
        // Skip only if the user has not typed a newer query while this fallback search was running.
        skipNextAccountSearchRef.current = { account: resolvedAccount, query: nextQuery };
        setSelectedAccount(resolvedAccount);
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setAvailable(false);
    setUnavailableReason(gt("Could not search inbox right now."));
  };

  const runSearchFromEffect = useEffectEvent(executeSearch);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads inbox results while the reply picker popover is open
  useEffect(() => {
    if (!open) return;
    const skip = skipNextAccountSearchRef.current;
    if (skip !== null && skip.account === selectedAccount && skip.query === query) {
      skipNextAccountSearchRef.current = null;
      return;
    }
    skipNextAccountSearchRef.current = null;
    const timer = window.setTimeout(
      () => {
        void runSearchFromEffect(query, selectedAccount);
      },
      query ? 220 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [open, query, selectedAccount]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button type="button" size="xs" variant="ghost-muted" disabled={props.disabled} />}
      >
        <CornerUpLeftIcon className="size-3.5" aria-hidden />
        <span>
          <T>Reply to…</T>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="start" side="top" className="w-88 max-w-[90vw]">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <Input
                size="sm"
                value={query}
                placeholder={gt("Search inbox (sender, subject…)")}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    void executeSearch(query, selectedAccount);
                  }
                }}
              />
            </div>
            {accounts.length > 1 ? (
              <Select
                value={selectedAccount ?? accounts[0] ?? ""}
                onValueChange={(next) => {
                  if (typeof next === "string") setSelectedAccount(next);
                }}
              >
                <SelectTrigger size="sm" className="w-24 shrink-0">
                  <SelectValue>{() => selectedAccount ?? accounts[0] ?? ""}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {accounts.map((acc) => (
                    <SelectItem key={acc} value={acc}>
                      {acc}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
          </div>
          {loading ? (
            <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
              <T>Searching inbox…</T>
            </div>
          ) : available === false ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {unavailableReason ?? gt("Enable Inbox in Settings → Email to search messages.")}
            </p>
          ) : messages.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              <T>No matching emails found.</T>
            </p>
          ) : (
            <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
              {messages.map((message) => {
                const subject = headerValue(message.headers, "Subject") || gt("(no subject)");
                const from = headerValue(message.headers, "From") || message.account;
                const busy = pickingId !== null;
                return (
                  <div
                    key={`${message.account}:${message.messageId}`}
                    className="flex items-start justify-between gap-2 rounded-md border border-border/50 px-2 py-1.5 hover:bg-muted/40"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{subject}</p>
                      <p className="truncate text-2xs text-muted-foreground">{from}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={async () => {
                          setPickingId(message.messageId);
                          await props.onPick(message, false);
                          setPickingId(null);
                          setOpen(false);
                        }}
                      >
                        <T>Reply</T>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        disabled={busy}
                        onClick={async () => {
                          setPickingId(message.messageId);
                          await props.onPick(message, true);
                          setPickingId(null);
                          setOpen(false);
                        }}
                      >
                        <T>All</T>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function EmailDraftComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly item: EmailRequestItem;
  /** Standalone renders its own outer rounded card & title header (e.g., inside BotBubbledActionCard). */
  readonly standalone?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const ids = {
    to: useId(),
    cc: useId(),
    bcc: useId(),
    subject: useId(),
    error: useId(),
  };
  const answer = useAtomCommand(serverEnvironment.answerEmailRequest, {
    label: "answer email request",
  });
  const resolveReplyRpc = useAtomCommand(serverEnvironment.resolveEmailReply, {
    label: "resolve email reply",
  });
  const createUploadUrl = useAtomCommand(attachmentEnvironment.createUploadUrl, {
    label: "create email attachment upload url",
  });
  const deleteUpload = useAtomCommand(attachmentEnvironment.remove, {
    label: "remove failed email attachment upload",
  });
  useRegisterWebEmailDraftTransport(props.environmentId, item.threadId);

  // Reconcile standalone cards (outside ComposerEmailDraftPanel).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles incoming server revisions into the headless draft controller
  useEffect(() => {
    emailDraftController.reconcile(props.environmentId, item);
  }, [props.environmentId, item]);

  const itemThreadId = item.threadId;
  const itemId = item.id;
  const subscribeToDraft = emailDraftController.getSubscriber(
    props.environmentId,
    itemThreadId,
    itemId,
  );
  const snapshot = useSyncExternalStore(subscribeToDraft, () =>
    emailDraftController.getSnapshot(props.environmentId, item),
  );
  const {
    fields,
    answering,
    agentConflictRevision,
    agentConflictByAgent,
    externalBodyVersion,
    operationError,
    pendingUploads,
    pendingUploadFileCount,
    pendingReplyResolutions,
  } = snapshot;

  const [bodyCursor, setBodyCursor] = useState(() => fields.body.length);
  const [seenExternalBodyVersion, setSeenExternalBodyVersion] = useState(externalBodyVersion);
  if (externalBodyVersion !== seenExternalBodyVersion) {
    setSeenExternalBodyVersion(externalBodyVersion);
    setBodyCursor(fields.body.length);
  }
  // Latch Cc/Bcc visibility once populated so clearing a prefilled address never unmounts a focused input.
  const [showCcManual, setShowCcManual] = useState(() => fields.cc.trim().length > 0);
  const [showBccManual, setShowBccManual] = useState(() => fields.bcc.trim().length > 0);
  if (!showCcManual && fields.cc.trim().length > 0) {
    setShowCcManual(true);
  }
  if (!showBccManual && fields.bcc.trim().length > 0) {
    setShowBccManual(true);
  }
  const [uploading, setUploading] = useState<ReadonlyArray<UploadingAttachment>>([]);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showCc = showCcManual;
  const showBcc = showBccManual;
  const visibleError = error ?? operationError ?? snapshot.syncError;
  const submitting = answering;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const inlineImageInputRef = useRef<HTMLInputElement>(null);
  const bodyEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const [inlinePreviewUrls, setInlinePreviewUrls] = useState<Readonly<Record<string, string>>>({});
  const inlinePreviewUrlsRef = useRef<Record<string, string>>({});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes optimistic inline image blob URLs on unmount
  useEffect(() => {
    const map = inlinePreviewUrlsRef.current;
    return () => {
      for (const url of Object.values(map)) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  const canAnswer = useAtomValue(
    serverEnvironment.answerEmailRequest.permissionAtom(props.environmentId),
  );
  const locked = submitting || !canAnswer;
  const hasConflict = agentConflictRevision !== null;
  const referencedInlineIds = new Set(extractEmailImageAttachmentIds(fields.body));
  const hasUploading = pendingUploads > 0 || pendingUploadFileCount > 0 || uploading.length > 0;
  const hasPendingReply = pendingReplyResolutions > 0;
  const canSend =
    !hasUploading &&
    !hasPendingReply &&
    !hasConflict &&
    emailRequestAnswerInput(item, { type: "send", fields }) !== null;

  const syncNow = () => {
    if (!canAnswer || snapshot.answering) return Promise.resolve(true);
    return emailDraftController.flushDraft(props.environmentId, item.threadId, item.id);
  };

  const applyLocalChange = (next: EmailComposerFields, immediateSync = false) => {
    emailDraftController.edit(props.environmentId, item, next, {
      immediateSync,
    });
  };

  const updateField =
    <K extends keyof EmailComposerFields>(field: K) =>
    (value: EmailComposerFields[K]) => {
      const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
      applyLocalChange({ ...latest, [field]: value });
    };

  const applyAgentVersion = () => {
    emailDraftController.acceptAgentVersion(props.environmentId, item);
  };

  const keepMyEditsOverAgent = () => {
    void emailDraftController.keepUserVersion(props.environmentId, item);
  };

  const recordDraftOperationError = (message: string) => {
    setError(message);
    emailDraftController.setOperationError(props.environmentId, item.threadId, item.id, message);
  };

  const inferImageMimeFromFilename = (name: string): string | null => {
    const ext = name.toLowerCase().split(".").pop();
    switch (ext) {
      case "png":
        return "image/png";
      case "jpg":
      case "jpeg":
        return "image/jpeg";
      case "gif":
        return "image/gif";
      case "webp":
        return "image/webp";
      default:
        return null;
    }
  };

  const ensureInlineImageUploadName = (name: string, mimeType: string): string => {
    if (inferImageMimeFromFilename(name) !== null) return name;
    const ext =
      mimeType === "image/png"
        ? "png"
        : mimeType === "image/jpeg"
          ? "jpg"
          : mimeType === "image/gif"
            ? "gif"
            : mimeType === "image/webp"
              ? "webp"
              : null;
    return ext === null ? name : `${name}.${ext}`;
  };

  const uploadSingleFile = async (
    file: File,
    safeName: string,
    releaseSlot: () => void,
    inlineImage: boolean,
    insertCursor?: number,
    anchorBody?: string,
  ): Promise<{ readonly nextCursor?: number; readonly nextBody?: string }> => {
    const connection = readPreparedConnection(props.environmentId);
    if (!connection) {
      releaseSlot();
      recordDraftOperationError(gt("Not connected to this environment."));
      return {};
    }
    const inferredMime =
      file.type.trim() || inferImageMimeFromFilename(safeName) || "application/octet-stream";
    const mimeType = inferredMime.slice(0, 100);
    const isInlineableImage = isInlineImageMimeType(mimeType);
    const shouldInline = inlineImage && isInlineableImage;
    const uploadName = isInlineableImage
      ? ensureInlineImageUploadName(safeName, mimeType)
      : safeName;
    const uploadMeta = await createUploadUrl({
      environmentId: props.environmentId,
      input: {
        type: "file",
        name: uploadName.slice(0, 255),
        mimeType,
        sizeBytes: file.size,
      },
    });
    if (uploadMeta._tag !== "Success") {
      releaseSlot();
      if (!isAtomCommandInterrupted(uploadMeta)) {
        const failure = squashAtomCommandFailure(uploadMeta);
        const detail =
          typeof failure === "object" &&
          failure !== null &&
          "message" in failure &&
          typeof failure.message === "string" &&
          failure.message.trim().length > 0
            ? failure.message
            : gt("Could not upload “{name}”.", { name: safeName });
        recordDraftOperationError(detail);
      }
      return {};
    }
    const uploadUrl = resolveAssetUrl(connection.httpBaseUrl, uploadMeta.value.relativeUrl);
    if (!uploadUrl) {
      releaseSlot();
      void deleteUpload({
        environmentId: props.environmentId,
        input: { attachmentId: uploadMeta.value.attachmentId },
      });
      recordDraftOperationError(
        gt("Could not resolve upload URL for “{name}”.", { name: safeName }),
      );
      return {};
    }
    let response: Response;
    try {
      response = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": mimeType },
        body: file,
      });
    } catch (cause) {
      releaseSlot();
      void deleteUpload({
        environmentId: props.environmentId,
        input: { attachmentId: uploadMeta.value.attachmentId },
      });
      throw cause;
    }
    if (!response.ok) {
      releaseSlot();
      void deleteUpload({
        environmentId: props.environmentId,
        input: { attachmentId: uploadMeta.value.attachmentId },
      });
      recordDraftOperationError(gt("Upload failed for “{name}”.", { name: safeName }));
      return {};
    }
    const attId = randomUUID();
    const nextAttachment: OrchestrationV2EmailAttachment = {
      id: attId,
      filename: safeName,
      mimeType,
      sizeBytes: file.size,
      ...(shouldInline
        ? { disposition: "inline" as const, contentId: `${attId}@t3code.inline` }
        : {}),
      source: { kind: "uploaded", attachmentId: uploadMeta.value.attachmentId },
    };
    if (shouldInline && typeof URL.createObjectURL === "function") {
      const blobUrl = URL.createObjectURL(file);
      inlinePreviewUrlsRef.current[attId] = blobUrl;
      setInlinePreviewUrls((current) => ({ ...current, [attId]: blobUrl }));
    }
    releaseSlot();
    const appended = emailDraftController.appendAttachments(
      props.environmentId,
      item,
      [nextAttachment],
      shouldInline && insertCursor !== undefined
        ? {
            insertInlineAtCursor: insertCursor,
            ...(anchorBody !== undefined ? { anchorBody } : {}),
          }
        : undefined,
    );
    if (appended === null) {
      const staleBlob = inlinePreviewUrlsRef.current[attId];
      if (staleBlob !== undefined) {
        URL.revokeObjectURL(staleBlob);
        delete inlinePreviewUrlsRef.current[attId];
      }
      void deleteUpload({
        environmentId: props.environmentId,
        input: { attachmentId: uploadMeta.value.attachmentId },
      });
      return {};
    }
    if (shouldInline) {
      const tokenNeedle = `t3-email-image://${attId})`;
      const tokenPos = appended.fields.body.indexOf(tokenNeedle);
      const afterToken =
        tokenPos >= 0 ? tokenPos + tokenNeedle.length : appended.fields.body.length;
      return { nextCursor: afterToken, nextBody: appended.fields.body };
    }
    return {
      ...(insertCursor !== undefined ? { nextCursor: insertCursor } : {}),
      ...(anchorBody !== undefined ? { nextBody: anchorBody } : {}),
    };
  };

  const uploadFiles = async (
    fileList: ReadonlyArray<File>,
    options?: { readonly inlineImages?: boolean; readonly insertCursor?: number },
  ) => {
    if (locked || fileList.length === 0) return;
    setError(null);
    emailDraftController.setOperationError(props.environmentId, item.threadId, item.id, null);
    const snap = emailDraftController.getSnapshot(props.environmentId, item);
    const validation = validateEmailAttachmentBatch(
      snap.fields.attachments,
      fileList.map((file) => ({
        name: file.name.trim() || "attachment",
        sizeBytes: file.size,
        file,
      })),
      m,
      { count: snap.pendingUploadFileCount, bytes: snap.pendingUploadBytes },
    );
    if (validation.error !== null) {
      recordDraftOperationError(validation.error);
    }
    if (validation.accepted.length === 0) return;
    // Scope upload ownership across the whole batch so Send stays disabled between files,
    // and reserve per-file count/byte budgets up front so overlapping batches enforce caps.
    const batchEntries = validation.accepted.map((candidate) => ({
      file: candidate.file,
      safeName: candidate.name,
      tempId: randomUUID(),
      releaseSlot: emailDraftController.reserveUploadSlot(
        props.environmentId,
        item,
        candidate.file.size,
      ),
    }));
    emailDraftController.beginUpload(props.environmentId, item);
    setUploading((current) => [
      ...current,
      ...batchEntries.map(({ tempId, safeName, file }) => ({
        tempId,
        filename: safeName,
        sizeBytes: file.size,
      })),
    ]);
    const runBatch = async () => {
      let nextCursor = options?.insertCursor;
      let anchorBody: string | undefined = snap.fields.body;
      for (const { file, safeName, tempId, releaseSlot } of batchEntries) {
        const result = await uploadSingleFile(
          file,
          safeName,
          releaseSlot,
          options?.inlineImages === true,
          nextCursor,
          anchorBody,
        )
          .catch(() => {
            recordDraftOperationError(gt("Could not upload “{name}”.", { name: safeName }));
            return {} as { readonly nextCursor?: number; readonly nextBody?: string };
          })
          .finally(() => {
            releaseSlot();
            setUploading((current) => current.filter((entry) => entry.tempId !== tempId));
          });
        nextCursor = result.nextCursor;
        anchorBody = result.nextBody;
        if (result.nextCursor !== undefined) {
          setBodyCursor(result.nextCursor);
        }
      }
    };
    await runBatch().finally(() => {
      emailDraftController.endUpload(props.environmentId, item.threadId, item.id);
    });
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (selected.length > 0) void uploadFiles(selected);
  };

  const handleInlineImageInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (selected.length > 0) {
      void uploadFiles(selected, { inlineImages: true, insertCursor: bodyCursor });
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const dropped = Array.from(event.dataTransfer.files ?? []);
    setDragActive(false);
    if (dropped.length === 0) return;
    // Always prevent default so workspaceFileDropHandlers clears its drag overlay without attaching to chat.
    event.preventDefault();
    if (hasConflict || locked) return;
    // Dropping raster images embeds them inline; other files attach normally.
    void uploadFiles(dropped, { inlineImages: true, insertCursor: bodyCursor });
  };

  const handleBodyPaste = (event: ClipboardEvent<HTMLElement>) => {
    const pastedFiles = Array.from(event.clipboardData.files ?? []);
    if (pastedFiles.length === 0 || hasConflict) return;
    event.preventDefault();
    void uploadFiles(pastedFiles, { inlineImages: true, insertCursor: bodyCursor });
  };

  const handlePickReply = async (message: EmailMessageSummary, replyAll: boolean) => {
    setError(null);
    const opId = emailDraftController.beginReplyResolution(props.environmentId, item);
    const runLookup = async () => {
      const result = await resolveReplyRpc({
        environmentId: props.environmentId,
        input: {
          ref: { account: message.account, messageId: message.messageId },
          replyAll,
        },
      });
      if (result._tag !== "Success") {
        if (!isAtomCommandInterrupted(result)) {
          pipe(
            squashAtomCommandFailure(result),
            (f) => emailRequestFailureMessage(f, m),
            recordDraftOperationError,
          );
        }
        return;
      }
      emailDraftController.applyReplyResolution(
        props.environmentId,
        item,
        opId,
        result.value,
        replyAll,
      );
    };
    await runLookup().finally(() => {
      emailDraftController.endReplyResolution(props.environmentId, item.threadId, item.id, opId);
    });
  };

  const clearReply = () => {
    emailDraftController.clearReplyTarget(props.environmentId, item);
  };

  const removeAttachment = (attachmentId: string) => {
    const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
    applyLocalChange(removeEmailAttachment(latest, attachmentId), true);
  };

  const setAttachmentDisposition = (
    attachmentId: string,
    action: "toggle" | "inline" | "attachment" = "toggle",
  ) => {
    const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
    applyLocalChange(
      toggleEmailAttachmentInline(latest, attachmentId, { cursorOffset: bodyCursor, action }),
      true,
    );
  };

  const emailImagesConfig = {
    environmentId: props.environmentId,
    readOnly: locked || hasConflict,
    resolveAttachment: (attachmentId: string) => {
      const att = fields.attachments.find((candidate) => candidate.id === attachmentId);
      if (att === undefined) return null;
      const storageId =
        att.source.kind === "uploaded"
          ? att.source.attachmentId
          : (att.source.stagedAttachmentId ?? null);
      return {
        storageAttachmentId: storageId !== null ? (storageId as ChatAttachmentId) : null,
        previewUrl: inlinePreviewUrls[att.id] ?? null,
        filename: att.filename,
      };
    },
    onRemove: removeAttachment,
  };

  const send = async (type: "send" | "discard") => {
    const preSnap = emailDraftController.getSnapshot(props.environmentId, item);
    if (
      preSnap.answering ||
      (type === "send" &&
        (hasUploading || preSnap.pendingUploads > 0 || preSnap.pendingReplyResolutions > 0))
    ) {
      return;
    }
    if (preSnap.agentConflictRevision !== null) {
      setError(
        preSnap.agentConflictByAgent
          ? gt("The agent updated this draft. Review their changes first.")
          : gt("This draft was updated elsewhere. Review the changes first."),
      );
      return;
    }
    if (
      type === "send" &&
      emailRequestAnswerInput(item, { type: "send", fields: preSnap.fields }) === null
    ) {
      return;
    }
    setError(null);
    const outcome = await emailDraftController.answerDraft(
      props.environmentId,
      item,
      type,
      async (input) => {
        const result = await answer({ environmentId: props.environmentId, input });
        if (result._tag === "Success") return { ok: true as const };
        if (isAtomCommandInterrupted(result)) {
          return { ok: false as const, interrupted: true as const };
        }
        return {
          ok: false as const,
          interrupted: false as const,
          failure: squashAtomCommandFailure(result),
        };
      },
      m,
    );
    if (outcome.error !== null) {
      setError(outcome.error);
    }
  };

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Ignore key events from portaled popovers (such as ReplyToPicker's search box).
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !locked && !hasConflict) {
      event.preventDefault();
      event.stopPropagation();
      void send("send");
    }
  };

  const account = item.accounts.find((candidate) => candidate.name === fields.account);
  const addressInput = (id: string, field: "to" | "cc" | "bcc", placeholder?: string) => (
    <Textarea
      id={id}
      unstyled
      size="line"
      rows={1}
      autoComplete="off"
      spellCheck={false}
      placeholder={placeholder}
      value={fields[field]}
      disabled={locked}
      onChange={(event) => updateField(field)(event.currentTarget.value)}
      onBlur={() => void syncNow()}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    />
  );

  const replyLabel = fields.replyTo
    ? [fields.replyTo.from, fields.replyTo.subject].filter(Boolean).join(" · ") ||
      fields.replyTo.messageId
    : fields.inReplyTo;

  return (
    <div
      role="region"
      data-v2-item-type={item.type}
      data-email-draft-panel="true"
      aria-label={gt("Email draft")}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden",
        props.standalone && "rounded-xl border border-border/60 bg-card",
        dragActive && "ring-1 ring-inset ring-primary/60",
      )}
      onKeyDown={handleContainerKeyDown}
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(true);
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragActive(false);
        }
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInputChange}
      />
      <input
        ref={inlineImageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        className="hidden"
        onChange={handleInlineImageInputChange}
      />
      {props.standalone ? (
        <div className="flex min-w-0 items-center gap-2 px-3 py-2.5">
          <MailIcon className="size-4 shrink-0 text-icon-muted" aria-hidden />
          <span className="text-sm font-medium text-foreground">
            <T>Email draft</T>
          </span>
          <span className="truncate text-xs text-muted-foreground">
            <T>Review before it sends</T>
          </span>
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-w-0 flex-col",
          !props.standalone && "max-h-[min(22rem,42dvh)] overflow-y-auto overscroll-contain",
        )}
      >
        {agentConflictRevision !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-warning/40 bg-warning/10 px-3 py-1.5 text-xs">
            <span className="text-foreground">
              {agentConflictByAgent ? (
                <T>The agent updated this draft while you were editing.</T>
              ) : (
                <T>This draft was updated elsewhere while you were editing.</T>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={applyAgentVersion}>
                {agentConflictByAgent ? <T>Use agent version</T> : <T>Use latest version</T>}
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={keepMyEditsOverAgent}>
                <T>Keep mine</T>
              </Button>
            </div>
          </div>
        ) : null}
        {replyLabel ? (
          <div className="flex min-w-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-3 py-1.5 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <CornerUpLeftIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                <T>Replying to</T> <span className="text-foreground">{replyLabel}</span>
              </span>
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={locked || hasConflict}
              aria-label={gt("Remove reply reference")}
              onClick={clearReply}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        ) : null}
        <ComposerRow label={gt("From", { $context: "email sender field" })}>
          {item.accounts.length > 1 ? (
            <Select
              value={fields.account}
              disabled={locked}
              onValueChange={(next) => {
                if (next !== null) {
                  const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
                  applyLocalChange({ ...latest, account: next as string }, true);
                }
              }}
            >
              <SelectTrigger
                variant="ghost"
                size="sm"
                aria-label={gt("From", { $context: "email sender field" })}
              >
                <SelectValue>{() => account?.from ?? fields.account}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {item.accounts.map((candidate) => (
                  <SelectItem key={candidate.name} value={candidate.name}>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{candidate.from}</span>
                      <span className="text-xs text-muted-foreground">{candidate.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <span className="block truncate px-2.5 py-1.5 text-sm text-foreground">
              {account?.from ?? fields.account}
            </span>
          )}
        </ComposerRow>
        <ComposerRow
          label={gt("To", { $context: "email recipient field" })}
          htmlFor={ids.to}
          trailing={
            showCc && showBcc ? null : (
              <span className="flex shrink-0 items-center py-px">
                {showCc ? null : (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => setShowCcManual(true)}
                  >
                    <T context="email carbon copy field">Cc</T>
                  </Button>
                )}
                {showBcc ? null : (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => setShowBccManual(true)}
                  >
                    <T context="email blind carbon copy field">Bcc</T>
                  </Button>
                )}
              </span>
            )
          }
        >
          {addressInput(ids.to, "to", "name@example.com")}
        </ComposerRow>
        {showCc ? (
          <ComposerRow label={gt("Cc", { $context: "email carbon copy field" })} htmlFor={ids.cc}>
            {addressInput(ids.cc, "cc")}
          </ComposerRow>
        ) : null}
        {showBcc ? (
          <ComposerRow
            label={gt("Bcc", { $context: "email blind carbon copy field" })}
            htmlFor={ids.bcc}
          >
            {addressInput(ids.bcc, "bcc")}
          </ComposerRow>
        ) : null}
        <ComposerRow
          label={gt("Subject", { $context: "email subject field" })}
          htmlFor={ids.subject}
        >
          <Input
            id={ids.subject}
            unstyled
            size="sm"
            autoComplete="off"
            value={fields.subject}
            disabled={locked}
            onChange={(event) => updateField("subject")(event.currentTarget.value)}
            onBlur={() => void syncNow()}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          />
        </ComposerRow>
        <div className="border-t border-border/60 px-3 py-2" onBlurCapture={() => void syncNow()}>
          <ComposerPromptEditorTiptap
            draftKey={`email-draft:${item.id}`}
            testId="email-draft-body-editor"
            ariaLabel={gt("Message", { $context: "email body field" })}
            editorRef={bodyEditorRef}
            richTextEnabled
            inlineTokens={false}
            emailImages={emailImagesConfig}
            value={fields.body}
            cursor={bodyCursor}
            contextRecords={EMPTY_CONTEXT_RECORDS}
            skills={EMPTY_SKILLS}
            disabled={locked}
            placeholder={gt("Write your email… (Markdown formatting renders as HTML)")}
            className="max-h-56 min-h-24 text-sm"
            onChange={(nextValue, nextCursor, _expanded, _adj, _ctx, textChanged) => {
              setBodyCursor(nextCursor);
              if (textChanged) {
                const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
                applyLocalChange({ ...latest, body: nextValue });
              }
            }}
            onCommandKeyDown={(key, event) => {
              if (key === "Enter" && (event.metaKey || event.ctrlKey) && !locked && !hasConflict) {
                void send("send");
                return true;
              }
              return false;
            }}
            onPaste={handleBodyPaste}
          />
        </div>
        {fields.attachments.length > 0 || hasUploading ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 px-3 py-2">
            {fields.attachments.map((att) => {
              const isInline = att.disposition === "inline";
              const isInBody = isInline && referencedInlineIds.has(att.id);
              const isDetachedInline = isInline && !isInBody;
              const canInline = isInlineImageMimeType(att.mimeType);
              return (
                <span
                  key={att.id}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
                    isDetachedInline
                      ? "border-dashed border-border/70 bg-muted/20 text-muted-foreground"
                      : "border-border/70 bg-muted/40 text-foreground",
                  )}
                >
                  {isInline ? (
                    <ImageIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <span className={cn("truncate", isDetachedInline && "line-through")}>
                    {att.filename}
                  </span>
                  {att.source.kind === "host_file" ? (
                    <span className="max-w-44 truncate text-2xs text-muted-foreground">
                      ({att.source.path})
                    </span>
                  ) : null}
                  <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                    {formatBytes(att.sizeBytes)}
                  </span>
                  {isDetachedInline ? (
                    <>
                      <span className="rounded-xs bg-muted/80 px-1 py-0.5 text-2xs text-muted-foreground">
                        <T>Not in body</T>
                      </span>
                      {!locked && !hasConflict ? (
                        <>
                          <button
                            type="button"
                            className="rounded-xs bg-muted px-1 py-0.5 text-2xs text-foreground hover:bg-muted/80"
                            onClick={() => setAttachmentDisposition(att.id, "inline")}
                          >
                            <T>Re-insert</T>
                          </button>
                          <button
                            type="button"
                            className="rounded-xs bg-muted px-1 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                            onClick={() => setAttachmentDisposition(att.id, "attachment")}
                          >
                            <T>Attach</T>
                          </button>
                        </>
                      ) : null}
                    </>
                  ) : canInline && !locked && !hasConflict ? (
                    <button
                      type="button"
                      className="rounded-xs bg-muted px-1 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                      onClick={() => setAttachmentDisposition(att.id)}
                    >
                      {isInBody ? <T>Inline</T> : <T>Make inline</T>}
                    </button>
                  ) : isInBody ? (
                    <span className="rounded-xs bg-muted px-1 py-0.5 text-2xs text-muted-foreground">
                      <T>Inline</T>
                    </span>
                  ) : null}
                  {locked || hasConflict ? null : (
                    <button
                      type="button"
                      aria-label={gt("Remove attachment {name}", { name: att.filename })}
                      className="rounded-xs p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={() => removeAttachment(att.id)}
                    >
                      <XIcon className="size-3" />
                    </button>
                  )}
                </span>
              );
            })}
            {uploading.map((entry) => (
              <span
                key={entry.tempId}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-xs text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden />
                <span className="truncate">{entry.filename}</span>
                <span className="shrink-0 text-2xs tabular-nums">
                  {formatBytes(entry.sizeBytes)}
                </span>
              </span>
            ))}
            {pendingUploadFileCount > uploading.length ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden />
                <T>Uploading…</T>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      {visibleError !== null ? (
        <p
          id={ids.error}
          role="alert"
          className="border-t border-border/60 px-3 py-2 text-xs text-destructive"
        >
          {visibleError}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked || hasConflict}
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon className="size-3.5" aria-hidden />
            <span>
              <T>Attach</T>
            </span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked || hasConflict}
            onClick={() => inlineImageInputRef.current?.click()}
          >
            <ImageIcon className="size-3.5" aria-hidden />
            <span>
              <T>Insert image</T>
            </span>
          </Button>
          <ReplyToPicker
            environmentId={props.environmentId}
            disabled={locked || hasConflict}
            defaultAccount={fields.account}
            onPick={handlePickReply}
          />
          <p className="hidden min-w-0 truncate pl-1 text-xs text-muted-foreground sm:block">
            {canAnswer ? m(EMAIL_REQUEST_PRIVACY_NOTE) : m(EMAIL_REQUEST_NO_PERMISSION_NOTE)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked || hasConflict}
            onClick={() => void send("discard")}
          >
            <T>Discard</T>
          </Button>
          <Button
            type="button"
            size="sm"
            aria-keyshortcuts="Meta+Enter Control+Enter"
            disabled={locked || !canSend}
            aria-describedby={visibleError !== null ? ids.error : undefined}
            onClick={() => void send("send")}
          >
            <SendIcon aria-hidden />
            {submitting ? gt("Sending…") : gt("Send")}
          </Button>
        </div>
      </div>
    </div>
  );
}
