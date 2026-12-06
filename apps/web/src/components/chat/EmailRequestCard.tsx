import { useAtomValue } from "@effect/atom-react";
import { pipe } from "effect/Function";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  EMAIL_REQUEST_NO_PERMISSION_NOTE,
  EMAIL_REQUEST_PRIVACY_NOTE,
  emailComposerEdits,
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  emailRequestDisplay,
  emailRequestFailureMessage,
  registerEmailDraftFlusher,
  type EmailComposerFields,
  type EmailRequestItem,
} from "@t3tools/client-runtime/email-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EmailMessageSummary,
  EnvironmentId,
  OrchestrationV2EmailAttachment,
  OrchestrationV2EmailDraft,
  OrchestrationV2ProjectedTurnItem,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  CornerUpLeftIcon,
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
const DRAFT_SYNC_DEBOUNCE_MS = 400;
const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

interface UploadingAttachment {
  readonly tempId: string;
  readonly filename: string;
  readonly sizeBytes: number;
}

export function EmailRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: EmailRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const display = emailRequestDisplay(item, props.visibility);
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
  const [selectedAccount, setSelectedAccount] = useState<string | undefined>(undefined);
  const [accounts, setAccounts] = useState<ReadonlyArray<string>>([]);
  const requestSeqRef = useRef(0);

  const runSearch = useEffectEvent(async (nextQuery: string, accountOverride?: string) => {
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
      if (accountOverride === undefined && result.value.accounts.length > 0) {
        const preferred = result.value.accounts.includes(props.defaultAccount)
          ? props.defaultAccount
          : result.value.accounts[0];
        setSelectedAccount(preferred);
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setAvailable(false);
    setUnavailableReason(emailRequestFailureMessage(squashAtomCommandFailure(result)));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads inbox results while the reply picker popover is open
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(
      () => {
        void runSearch(query, selectedAccount);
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
                    void runSearch(query, selectedAccount);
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
                const busy = pickingId === message.messageId;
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
  const updateDraftRpc = useAtomCommand(serverEnvironment.updateEmailDraft, {
    label: "update email draft",
  });
  const resolveReplyRpc = useAtomCommand(serverEnvironment.resolveEmailReply, {
    label: "resolve email reply",
  });
  const createUploadUrl = useAtomCommand(attachmentEnvironment.createUploadUrl, {
    label: "create email attachment upload url",
  });

  const [draftState, setDraftState] = useState(() => {
    const initial = emailComposerEdits.getState(item);
    return {
      fields: initial.fields,
      baseRevision: initial.baseRevision,
      dirty: initial.dirty,
      seenServerRevision: item.draftRevision ?? 1,
      agentConflictRevision: null as number | null,
    };
  });
  const [bodyCursor, setBodyCursor] = useState(() => emailComposerEdits.get(item).body.length);
  const [showCcManual, setShowCcManual] = useState(false);
  const [showBccManual, setShowBccManual] = useState(false);
  const [uploading, setUploading] = useState<ReadonlyArray<UploadingAttachment>>([]);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const serverRevision = item.draftRevision ?? 1;
  if (serverRevision > draftState.seenServerRevision) {
    if (!draftState.dirty) {
      const next = emailComposerFields(item.draft);
      setDraftState({
        fields: next,
        baseRevision: serverRevision,
        dirty: false,
        seenServerRevision: serverRevision,
        agentConflictRevision: null,
      });
      setBodyCursor(next.body.length);
    } else {
      setDraftState({
        ...draftState,
        seenServerRevision: serverRevision,
        agentConflictRevision:
          item.lastEditedBy === "agent" ? serverRevision : draftState.agentConflictRevision,
      });
    }
  }

  const { fields, agentConflictRevision } = draftState;
  const showCc = showCcManual || fields.cc.trim().length > 0;
  const showBcc = showBccManual || fields.bcc.trim().length > 0;

  const fieldsRef = useRef(fields);
  const lastSyncedDraftRef = useRef<OrchestrationV2EmailDraft>(item.draft);
  const baseRevisionRef = useRef<number>(draftState.baseRevision);
  const dirtyRef = useRef<boolean>(draftState.dirty);
  const syncTimerRef = useRef<number | null>(null);
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const inFlight = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bodyEditorRef = useRef<ComposerPromptEditorHandle>(null);

  const canAnswer = useAtomValue(
    serverEnvironment.answerEmailRequest.permissionAtom(props.environmentId),
  );
  const locked = submitting || !canAnswer;
  const hasUploading = uploading.length > 0;
  const canSend = !hasUploading && emailRequestAnswerInput(item, { type: "send", fields }) !== null;

  const syncNow = useEffectEvent(async () => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (syncInFlightRef.current !== null) {
      await syncInFlightRef.current;
    }
    if (!canAnswer || inFlight.current) return;
    const currentFields = fieldsRef.current;
    const draft = emailDraftFromFields(currentFields);
    if (emailDraftsEqual(draft, lastSyncedDraftRef.current)) {
      dirtyRef.current = false;
      emailComposerEdits.markSynced(item, currentFields, baseRevisionRef.current);
      setDraftState((prev) => (prev.dirty ? { ...prev, dirty: false } : prev));
      return;
    }
    const run = (async () => {
      const result = await updateDraftRpc({
        environmentId: props.environmentId,
        input: {
          threadId: item.threadId,
          turnItemId: item.id,
          draft,
          baseRevision: baseRevisionRef.current,
        },
      });
      if (result._tag === "Success") {
        lastSyncedDraftRef.current = result.value.draft;
        baseRevisionRef.current = result.value.revision;
        const latestDraft = emailDraftFromFields(fieldsRef.current);
        const stillSame = emailDraftsEqual(latestDraft, draft);
        if (stillSame) {
          dirtyRef.current = false;
          const syncedFields = emailComposerFields(result.value.draft);
          const attachmentsChanged =
            JSON.stringify(syncedFields.attachments) !==
            JSON.stringify(fieldsRef.current.attachments);
          const nextFields = attachmentsChanged
            ? { ...fieldsRef.current, attachments: syncedFields.attachments }
            : fieldsRef.current;
          fieldsRef.current = nextFields;
          emailComposerEdits.markSynced(item, nextFields, result.value.revision);
          setDraftState((prev) => ({
            ...prev,
            fields: nextFields,
            baseRevision: result.value.revision,
            seenServerRevision: Math.max(prev.seenServerRevision, result.value.revision),
            dirty: false,
            agentConflictRevision: null,
          }));
        } else {
          setDraftState((prev) => ({
            ...prev,
            baseRevision: result.value.revision,
            seenServerRevision: Math.max(prev.seenServerRevision, result.value.revision),
          }));
        }
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      if (
        typeof failure === "object" &&
        failure !== null &&
        "reason" in failure &&
        failure.reason === "draft_conflict"
      ) {
        setDraftState((prev) => ({
          ...prev,
          agentConflictRevision: item.draftRevision ?? baseRevisionRef.current + 1,
        }));
      }
    })();
    syncInFlightRef.current = run;
    await run.finally(() => {
      if (syncInFlightRef.current === run) syncInFlightRef.current = null;
    });
  });

  const scheduleSync = () => {
    if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      void syncNow();
    }, DRAFT_SYNC_DEBOUNCE_MS);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers flusher for regular chat sends and clears debounce timer on unmount
  useEffect(() => {
    const unregister = registerEmailDraftFlusher(props.environmentId, item.threadId, item.id, () =>
      syncNow(),
    );
    return () => {
      unregister();
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, [props.environmentId, item.threadId, item.id]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps imperative sync refs aligned with committed render-phase state reconciliation
  useEffect(() => {
    fieldsRef.current = draftState.fields;
    baseRevisionRef.current = draftState.baseRevision;
    dirtyRef.current = draftState.dirty;
    if (!draftState.dirty) {
      lastSyncedDraftRef.current = emailDraftFromFields(draftState.fields);
      emailComposerEdits.markSynced(item, draftState.fields, draftState.baseRevision);
    }
  }, [draftState.fields, draftState.baseRevision, draftState.dirty, item]);

  const applyLocalChange = (next: EmailComposerFields, immediateSync = false) => {
    fieldsRef.current = next;
    dirtyRef.current = true;
    emailComposerEdits.set(item, next, { baseRevision: baseRevisionRef.current, dirty: true });
    setDraftState((prev) => ({ ...prev, fields: next, dirty: true }));
    if (immediateSync) {
      void syncNow();
    } else {
      scheduleSync();
    }
  };

  const updateField =
    <K extends keyof EmailComposerFields>(field: K) =>
    (value: EmailComposerFields[K]) => {
      applyLocalChange({ ...fieldsRef.current, [field]: value });
    };

  const applyAgentVersion = () => {
    const next = emailComposerFields(item.draft);
    fieldsRef.current = next;
    lastSyncedDraftRef.current = item.draft;
    baseRevisionRef.current = serverRevision;
    dirtyRef.current = false;
    emailComposerEdits.markSynced(item, next, serverRevision);
    setDraftState({
      fields: next,
      baseRevision: serverRevision,
      dirty: false,
      seenServerRevision: serverRevision,
      agentConflictRevision: null,
    });
    setBodyCursor(next.body.length);
  };

  const keepMyEditsOverAgent = () => {
    baseRevisionRef.current = serverRevision;
    setDraftState((prev) => ({
      ...prev,
      baseRevision: serverRevision,
      seenServerRevision: Math.max(prev.seenServerRevision, serverRevision),
      agentConflictRevision: null,
    }));
    void syncNow();
  };

  const uploadSingleFile = async (file: File) => {
    const connection = readPreparedConnection(props.environmentId);
    if (!connection) {
      setError(gt("Not connected to this environment."));
      return;
    }
    const mimeType = file.type || "application/octet-stream";
    const uploadMeta = await createUploadUrl({
      environmentId: props.environmentId,
      input: {
        type: "file",
        name: file.name,
        mimeType,
        sizeBytes: file.size,
      },
    });
    if (uploadMeta._tag !== "Success") {
      if (!isAtomCommandInterrupted(uploadMeta)) {
        setError(
          emailRequestFailureMessage(squashAtomCommandFailure(uploadMeta)) ||
            gt("Could not upload “{name}”.", { name: file.name }),
        );
      }
      return;
    }
    const uploadUrl = resolveAssetUrl(connection.httpBaseUrl, uploadMeta.value.relativeUrl);
    if (!uploadUrl) {
      setError(gt("Could not resolve upload URL for “{name}”.", { name: file.name }));
      return;
    }
    const response = await fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: file,
    });
    if (!response.ok) {
      setError(gt("Upload failed for “{name}”.", { name: file.name }));
      return;
    }
    const nextAttachment: OrchestrationV2EmailAttachment = {
      id: randomUUID(),
      filename: file.name,
      mimeType,
      sizeBytes: file.size,
      source: { kind: "uploaded", attachmentId: uploadMeta.value.attachmentId },
    };
    applyLocalChange(
      {
        ...fieldsRef.current,
        attachments: [...fieldsRef.current.attachments, nextAttachment],
      },
      true,
    );
  };

  const uploadFiles = async (fileList: ReadonlyArray<File>) => {
    if (locked || fileList.length === 0) return;
    setError(null);
    for (const file of fileList) {
      if (file.size > MAX_EMAIL_ATTACHMENT_BYTES) {
        setError(gt("“{name}” exceeds the 25 MB attachment limit.", { name: file.name }));
        continue;
      }
      const tempId = randomUUID();
      setUploading((current) => [
        ...current,
        { tempId, filename: file.name, sizeBytes: file.size },
      ]);
      await uploadSingleFile(file)
        .catch(() => {
          setError(gt("Could not upload “{name}”.", { name: file.name }));
        })
        .finally(() => {
          setUploading((current) => current.filter((entry) => entry.tempId !== tempId));
        });
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (selected.length > 0) void uploadFiles(selected);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const dropped = Array.from(event.dataTransfer.files ?? []);
    setDragActive(false);
    if (dropped.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFiles(dropped);
  };

  const handleBodyPaste = (event: ClipboardEvent<HTMLElement>) => {
    const pastedFiles = Array.from(event.clipboardData.files ?? []);
    if (pastedFiles.length === 0) return;
    event.preventDefault();
    void uploadFiles(pastedFiles);
  };

  const handlePickReply = async (message: EmailMessageSummary, replyAll: boolean) => {
    setError(null);
    const result = await resolveReplyRpc({
      environmentId: props.environmentId,
      input: {
        ref: { account: message.account, messageId: message.messageId },
        replyAll,
      },
    });
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        pipe(squashAtomCommandFailure(result), emailRequestFailureMessage, setError);
      }
      return;
    }
    const resolved = result.value;
    const current = fieldsRef.current;
    const nextAccount =
      resolved.suggestedAccount &&
      item.accounts.some((candidate) => candidate.name === resolved.suggestedAccount)
        ? resolved.suggestedAccount
        : current.account;
    const nextTo = resolved.suggestedTo.length > 0 ? resolved.suggestedTo.join(", ") : current.to;
    const nextCc =
      replyAll && resolved.suggestedCc.length > 0 ? resolved.suggestedCc.join(", ") : current.cc;
    const nextSubject =
      !current.subject.trim() || /^re:/i.test(current.subject.trim())
        ? resolved.suggestedSubject || current.subject
        : current.subject;
    applyLocalChange(
      {
        ...current,
        account: nextAccount,
        to: nextTo,
        cc: nextCc,
        subject: nextSubject,
        replyTo: resolved.replyTo,
        inReplyTo: resolved.inReplyTo,
        references: resolved.references,
      },
      true,
    );
  };

  const clearReply = () => {
    const current = fieldsRef.current;
    applyLocalChange(
      {
        ...current,
        replyTo: undefined,
        inReplyTo: undefined,
        references: undefined,
      },
      true,
    );
  };

  const removeAttachment = (attachmentId: string) => {
    applyLocalChange(
      {
        ...fieldsRef.current,
        attachments: fieldsRef.current.attachments.filter((att) => att.id !== attachmentId),
      },
      true,
    );
  };

  const send = async (
    reply:
      | { readonly type: "send"; readonly fields: EmailComposerFields }
      | { readonly type: "discard"; readonly fields: EmailComposerFields },
  ) => {
    if (hasUploading && reply.type === "send") return;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (syncInFlightRef.current !== null) {
      await syncInFlightRef.current;
    }
    const input = emailRequestAnswerInput(item, { type: reply.type, fields: fieldsRef.current });
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") return emailComposerEdits.clear(item);
    if (isAtomCommandInterrupted(result)) return;
    pipe(squashAtomCommandFailure(result), emailRequestFailureMessage, setError);
  };

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !locked) {
      event.preventDefault();
      event.stopPropagation();
      void send({ type: "send", fields: fieldsRef.current });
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
              <T>The agent updated this draft while you were editing.</T>
            </span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={applyAgentVersion}>
                <T>Use agent version</T>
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
              disabled={locked}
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
                if (next !== null)
                  applyLocalChange({ ...fieldsRef.current, account: next as string }, true);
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
                updateField("body")(nextValue);
              }
            }}
            onCommandKeyDown={(key, event) => {
              if (key === "Enter" && (event.metaKey || event.ctrlKey) && !locked) {
                void send({ type: "send", fields: fieldsRef.current });
                return true;
              }
              return false;
            }}
            onPaste={handleBodyPaste}
          />
        </div>
        {fields.attachments.length > 0 || uploading.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 px-3 py-2">
            {fields.attachments.map((att) => (
              <span
                key={att.id}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-xs text-foreground"
              >
                <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{att.filename}</span>
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {formatBytes(att.sizeBytes)}
                </span>
                {locked ? null : (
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
            ))}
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
          </div>
        ) : null}
      </div>
      {error !== null ? (
        <p
          id={ids.error}
          role="alert"
          className="border-t border-border/60 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked}
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon className="size-3.5" aria-hidden />
            <span>
              <T>Attach</T>
            </span>
          </Button>
          <ReplyToPicker
            environmentId={props.environmentId}
            disabled={locked}
            defaultAccount={fields.account}
            onPick={handlePickReply}
          />
          <p className="hidden min-w-0 truncate pl-1 text-xs text-muted-foreground sm:block">
            {canAnswer ? EMAIL_REQUEST_PRIVACY_NOTE : EMAIL_REQUEST_NO_PERMISSION_NOTE}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked}
            onClick={() => void send({ type: "discard", fields: fieldsRef.current })}
          >
            <T>Discard</T>
          </Button>
          <Button
            type="button"
            size="sm"
            aria-keyshortcuts="Meta+Enter Control+Enter"
            disabled={locked || !canSend}
            aria-describedby={error !== null ? ids.error : undefined}
            onClick={() => void send({ type: "send", fields: fieldsRef.current })}
          >
            <SendIcon aria-hidden />
            {submitting ? gt("Sending…") : gt("Send")}
          </Button>
        </div>
      </div>
    </div>
  );
}
