import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import {
  EMAIL_REQUEST_NO_PERMISSION_NOTE,
  EMAIL_REQUEST_PRIVACY_NOTE,
  emailComposerEdits,
  emailComposerFields,
  emailDraftFromFields,
  emailDraftsEqual,
  emailRequestAnswerInput,
  emailRequestFailureMessage,
  flushPendingEmailDraftEdits,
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
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  View,
  type ViewStyle,
} from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { uploadComposerAttachment } from "../../lib/attachmentUpload";
import { cn } from "../../lib/cn";
import { pickComposerFiles, pickComposerMedia } from "../../lib/composerImages";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const MAIL_SYMBOL: AppSymbolName = { ios: "envelope", android: "mail" };
const DRAFT_SYNC_DEBOUNCE_MS = 400;
const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return "";
}

function Field(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <View className="gap-1">
      <Text className="font-sans text-xs text-foreground-muted">{props.label}</Text>
      {props.children}
    </View>
  );
}

export interface PendingEmailDraftPanelProps {
  readonly environmentId: EnvironmentId;
  readonly pendingEmailRequests: ReadonlyArray<EmailRequestItem>;
  readonly maxHeightStyle?: AnimatedStyle<ViewStyle>;
  readonly onInputFocusChange?: (focused: boolean) => void;
}

export function PendingEmailDraftPanel(props: PendingEmailDraftPanelProps) {
  const gt = useGT();
  const { pendingEmailRequests } = props;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  if (pendingEmailRequests.length === 0) return null;

  const matchedIndex =
    selectedId === null
      ? -1
      : pendingEmailRequests.findIndex((candidate) => candidate.id === selectedId);
  const activeIndex = matchedIndex >= 0 ? matchedIndex : 0;
  const activeItem = pendingEmailRequests[activeIndex]!;
  const total = pendingEmailRequests.length;
  const subjectPreview = activeItem.draft.subject.trim() || gt("(no subject)");

  const goToIndex = async (nextIndex: number) => {
    const wrapped = (nextIndex + total) % total;
    const nextItem = pendingEmailRequests[wrapped];
    if (!nextItem || nextItem.id === activeItem.id) return;
    await flushPendingEmailDraftEdits(props.environmentId, activeItem.threadId);
    setSelectedId(nextItem.id);
  };

  if (collapsed) {
    return (
      <View className="flex-row items-center gap-2 rounded-full border border-border bg-card-alt py-1.5 pl-4 pr-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Expand email draft")}
          onPress={() => setCollapsed(false)}
          className="min-h-9 flex-1 flex-row items-center gap-2 active:opacity-70"
        >
          <SymbolView
            name={MAIL_SYMBOL}
            size={14}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text className="font-t3-bold text-xs text-foreground">
            <T>Email draft</T>
          </Text>
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {subjectPreview}
          </Text>
          {total > 1 ? (
            <Text className="font-sans text-xs text-foreground-muted">
              {activeIndex + 1}/{total}
            </Text>
          ) : null}
          <SymbolView
            name="chevron.up"
            size={12}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
      </View>
    );
  }

  return (
    <Animated.View
      style={props.maxHeightStyle}
      className="overflow-hidden rounded-[20px] border border-border bg-card-alt"
    >
      <View className="flex-row items-center gap-2 border-b border-border/60 px-4 py-2.5">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Collapse email draft")}
          onPress={() => {
            Keyboard.dismiss();
            setCollapsed(true);
          }}
          className="flex-1 flex-row items-center gap-2 active:opacity-70"
        >
          <SymbolView
            name={MAIL_SYMBOL}
            size={14}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text className="font-t3-bold text-sm text-foreground">
            <T>Email draft</T>
          </Text>
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {subjectPreview}
          </Text>
        </Pressable>
        {total > 1 ? (
          <View className="flex-row items-center gap-1">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Previous email draft")}
              onPress={() => void goToIndex(activeIndex - 1)}
              className="h-7 w-7 items-center justify-center rounded-full bg-subtle-strong active:opacity-70"
            >
              <SymbolView
                name="chevron.left"
                size={12}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            </Pressable>
            <Text
              testID="email-draft-pagination-count"
              className="font-sans text-xs text-foreground-muted"
            >
              {activeIndex + 1}/{total}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Next email draft")}
              onPress={() => void goToIndex(activeIndex + 1)}
              className="h-7 w-7 items-center justify-center rounded-full bg-subtle-strong active:opacity-70"
            >
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            </Pressable>
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Collapse email draft")}
          onPress={() => {
            Keyboard.dismiss();
            setCollapsed(true);
          }}
          className="h-7 w-7 items-center justify-center rounded-full bg-subtle-strong active:opacity-70"
        >
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
      </View>
      <PendingEmailDraftEditor
        key={activeItem.id}
        environmentId={props.environmentId}
        item={activeItem}
        onInputFocusChange={props.onInputFocusChange}
      />
    </Animated.View>
  );
}

function PendingEmailDraftEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly item: EmailRequestItem;
  readonly onInputFocusChange?: (focused: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item, onInputFocusChange } = props;
  const answer = useAtomCommand(serverEnvironment.answerEmailRequest, "answer email request");
  const updateDraftRpc = useAtomCommand(serverEnvironment.updateEmailDraft, "update email draft");
  const searchInboxRpc = useAtomCommand(serverEnvironment.searchEmailInbox, "search email inbox");
  const resolveReplyRpc = useAtomCommand(
    serverEnvironment.resolveEmailReply,
    "resolve email reply",
  );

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
  const [showCopiesManual, setShowCopiesManual] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reply picker modal state
  const [replyModalOpen, setReplyModalOpen] = useState(false);
  const [replyQuery, setReplyQuery] = useState("");
  const [replyLoading, setReplyLoading] = useState(false);
  const [replyAvailable, setReplyAvailable] = useState<boolean | null>(null);
  const [replyUnavailableReason, setReplyUnavailableReason] = useState<string | null>(null);
  const [replyMessages, setReplyMessages] = useState<ReadonlyArray<EmailMessageSummary>>([]);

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
  const showCopies =
    showCopiesManual || fields.cc.trim().length > 0 || fields.bcc.trim().length > 0;

  const fieldsRef = useRef(fields);
  const lastSyncedDraftRef = useRef<OrchestrationV2EmailDraft>(item.draft);
  const baseRevisionRef = useRef<number>(draftState.baseRevision);
  const dirtyRef = useRef<boolean>(draftState.dirty);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const inFlight = useRef(false);

  // Track focus count across all inputs in this panel so focus transfers between
  // To/Subject/Body never transiently drop keyboard ownership on Android.
  const focusedInputCountRef = useRef(0);
  const blurReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleFieldFocus = () => {
    if (blurReleaseTimerRef.current !== null) {
      clearTimeout(blurReleaseTimerRef.current);
      blurReleaseTimerRef.current = null;
    }
    focusedInputCountRef.current += 1;
    onInputFocusChange?.(true);
  };

  const handleFieldBlur = () => {
    focusedInputCountRef.current = Math.max(0, focusedInputCountRef.current - 1);
    void syncNow();
    if (focusedInputCountRef.current === 0) {
      blurReleaseTimerRef.current = setTimeout(() => {
        blurReleaseTimerRef.current = null;
        if (focusedInputCountRef.current === 0) {
          onInputFocusChange?.(false);
        }
      }, 60);
    }
  };

  const releaseFocusOnUnmount = useEffectEvent(() => {
    if (blurReleaseTimerRef.current !== null) {
      clearTimeout(blurReleaseTimerRef.current);
      blurReleaseTimerRef.current = null;
    }
    if (focusedInputCountRef.current > 0) {
      focusedInputCountRef.current = 0;
      onInputFocusChange?.(false);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases Android keyboard ownership on unmount since unmounted inputs never emit onBlur
  useEffect(() => () => releaseFocusOnUnmount(), []);

  const canAnswer = useAtomValue(
    serverEnvironment.answerEmailRequest.permissionAtom(props.environmentId),
  );
  const locked = submitting || !canAnswer;
  const canSend =
    uploadingCount === 0 && emailRequestAnswerInput(item, { type: "send", fields }) !== null;

  const syncNow = useEffectEvent(async () => {
    if (syncTimerRef.current !== null) {
      clearTimeout(syncTimerRef.current);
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
        if (emailDraftsEqual(emailDraftFromFields(fieldsRef.current), draft)) {
          dirtyRef.current = false;
          const syncedAttachments = result.value.draft.attachments ?? [];
          const attachmentsChanged =
            JSON.stringify(syncedAttachments) !== JSON.stringify(fieldsRef.current.attachments);
          const nextFields = attachmentsChanged
            ? { ...fieldsRef.current, attachments: syncedAttachments }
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
    if (syncTimerRef.current !== null) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      void syncNow();
    }, DRAFT_SYNC_DEBOUNCE_MS);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers flusher for regular chat sends and cleans up debounce timer on unmount
  useEffect(() => {
    const unregister = registerEmailDraftFlusher(props.environmentId, item.threadId, item.id, () =>
      syncNow(),
    );
    return () => {
      unregister();
      if (syncTimerRef.current !== null) {
        clearTimeout(syncTimerRef.current);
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

  const update = (field: "account" | "to" | "cc" | "bcc" | "subject" | "body") => (value: string) =>
    applyLocalChange({ ...fieldsRef.current, [field]: value }, field === "account");

  const runReplySearch = useEffectEvent(async (queryText: string) => {
    setReplyLoading(true);
    const result = await searchInboxRpc({
      environmentId: props.environmentId,
      input: { query: queryText, limit: 15 },
    });
    setReplyLoading(false);
    if (result._tag === "Success") {
      setReplyAvailable(result.value.available);
      setReplyUnavailableReason(result.value.unavailableReason ?? null);
      setReplyMessages(result.value.messages);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setReplyAvailable(false);
    setReplyUnavailableReason(emailRequestFailureMessage(squashAtomCommandFailure(result), m));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches inbox results while the reply picker modal is open
  useEffect(() => {
    if (!replyModalOpen) return;
    const timer = setTimeout(
      () => {
        void runReplySearch(replyQuery);
      },
      replyQuery ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [replyModalOpen, replyQuery]);

  const handlePickReply = async (message: EmailMessageSummary, replyAll: boolean) => {
    setError(null);
    const result = await resolveReplyRpc({
      environmentId: props.environmentId,
      input: {
        ref: { account: message.account, messageId: message.messageId },
        replyAll,
      },
    });
    setReplyModalOpen(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        pipe(
          squashAtomCommandFailure(result),
          (failure) => emailRequestFailureMessage(failure, m),
          setError,
        );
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

  const attachPicked = async (kind: "files" | "media") => {
    if (locked) return;
    setError(null);
    let pickedList: ReadonlyArray<Parameters<typeof uploadComposerAttachment>[1]> = [];
    let pickerError: string | null = null;
    if (kind === "files") {
      const picked = await pickComposerFiles({
        existingCount: fieldsRef.current.attachments.length,
        maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
      });
      pickedList = picked.files;
      pickerError = picked.error;
    } else {
      const picked = await pickComposerMedia({
        existingCount: fieldsRef.current.attachments.length,
      });
      pickedList = picked.attachments;
      pickerError = picked.error;
    }
    if (pickerError) {
      setError(pickerError);
    }
    if (pickedList.length === 0) return;
    setUploadingCount((count) => count + pickedList.length);
    const uploadBatch = async () => {
      const uploaded: Array<OrchestrationV2EmailAttachment> = [];
      for (const att of pickedList) {
        const mimeType = att.mimeType || "application/octet-stream";
        const attachmentId = await Effect.runPromise(
          uploadComposerAttachment(props.environmentId, att),
        ).catch((err: unknown) => {
          setError(err instanceof Error ? err.message : gt("Could not upload attachment."));
          return null;
        });
        if (attachmentId !== null) {
          uploaded.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            filename: att.name,
            mimeType,
            sizeBytes: att.sizeBytes,
            source: { kind: "uploaded", attachmentId },
          });
        }
      }
      if (uploaded.length > 0) {
        applyLocalChange(
          {
            ...fieldsRef.current,
            attachments: [...fieldsRef.current.attachments, ...uploaded],
          },
          true,
        );
      }
    };
    await uploadBatch().finally(() => {
      setUploadingCount((count) => Math.max(0, count - pickedList.length));
    });
  };

  const send = async (
    reply:
      | { readonly type: "send"; readonly fields: EmailComposerFields }
      | { readonly type: "discard"; readonly fields: EmailComposerFields },
  ) => {
    if (uploadingCount > 0 && reply.type === "send") return;
    if (syncTimerRef.current !== null) {
      clearTimeout(syncTimerRef.current);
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
    pipe(
      squashAtomCommandFailure(result),
      (failure) => emailRequestFailureMessage(failure, m),
      setError,
    );
  };

  const addressInput = (field: "to" | "cc" | "bcc", label: string) => (
    <TextInput
      accessibilityLabel={label}
      value={fields[field]}
      onChangeText={update(field)}
      onFocus={handleFieldFocus}
      onBlur={handleFieldBlur}
      editable={!locked}
      autoCorrect={false}
      autoCapitalize="none"
      keyboardType="email-address"
      multiline
      blurOnSubmit={false}
      placeholder={field === "to" ? "name@example.com" : undefined}
    />
  );

  const toLabel = gt("To", { $context: "email recipient field" });
  const ccLabel = gt("Cc", { $context: "email carbon copy field" });
  const bccLabel = gt("Bcc", { $context: "email blind carbon copy field" });
  const subjectLabel = gt("Subject", { $context: "email subject field" });
  const messageLabel = gt("Message", { $context: "email body field" });
  const replyLabel = fields.replyTo
    ? [fields.replyTo.from, fields.replyTo.subject].filter(Boolean).join(" · ") ||
      fields.replyTo.messageId
    : fields.inReplyTo;

  return (
    <>
      <ScrollView
        bounces={false}
        className="min-h-0"
        contentContainerClassName="gap-3 p-4"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flexShrink: 1 }}
      >
        {agentConflictRevision !== null ? (
          <View className="gap-2 rounded-xl border border-border bg-input p-3">
            <Text className="font-sans text-xs text-foreground">
              <T>The agent updated this draft while you were editing.</T>
            </Text>
            <View className="flex-row gap-2">
              <Button
                label={gt("Use agent version")}
                tone="secondary"
                onPress={() => {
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
                }}
              />
              <Button
                label={gt("Keep mine")}
                tone="text"
                onPress={() => {
                  baseRevisionRef.current = serverRevision;
                  setDraftState((prev) => ({
                    ...prev,
                    baseRevision: serverRevision,
                    seenServerRevision: Math.max(prev.seenServerRevision, serverRevision),
                    agentConflictRevision: null,
                  }));
                  void syncNow();
                }}
              />
            </View>
          </View>
        ) : null}

        {replyLabel ? (
          <View className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-input px-3 py-2">
            <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
              {gt("Replying to {target}", { target: replyLabel })}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Remove reply reference")}
              disabled={locked}
              onPress={() =>
                applyLocalChange(
                  {
                    ...fieldsRef.current,
                    replyTo: undefined,
                    inReplyTo: undefined,
                    references: undefined,
                  },
                  true,
                )
              }
              className="px-1 py-0.5 active:opacity-70"
            >
              <Text className="font-t3-bold text-xs text-foreground-muted">×</Text>
            </Pressable>
          </View>
        ) : null}

        <Field label={gt("From", { $context: "email sender field" })}>
          <View className="flex-row flex-wrap gap-2">
            {item.accounts.map((account) => {
              const selected = account.name === fields.account;
              return (
                <Pressable
                  key={account.name}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: locked }}
                  disabled={locked}
                  onPress={() => update("account")(account.name)}
                  className={cn(
                    "max-w-full rounded-full border px-3 py-1.5 active:opacity-70",
                    selected ? "border-foreground bg-foreground/10" : "border-border",
                  )}
                >
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "font-sans text-sm",
                      selected ? "text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {account.from}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Field>

        <Field label={toLabel}>{addressInput("to", toLabel)}</Field>
        {showCopies ? (
          <>
            <Field label={ccLabel}>{addressInput("cc", ccLabel)}</Field>
            <Field label={bccLabel}>{addressInput("bcc", bccLabel)}</Field>
          </>
        ) : (
          <View className="flex-row">
            <Button
              label={gt("Add Cc or Bcc")}
              tone="text"
              onPress={() => setShowCopiesManual(true)}
            />
          </View>
        )}

        <Field label={subjectLabel}>
          <TextInput
            accessibilityLabel={subjectLabel}
            value={fields.subject}
            onChangeText={update("subject")}
            onFocus={handleFieldFocus}
            onBlur={handleFieldBlur}
            editable={!locked}
          />
        </Field>

        <Field label={messageLabel}>
          <TextInput
            accessibilityLabel={messageLabel}
            className="min-h-32"
            multiline
            blurOnSubmit={false}
            textAlignVertical="top"
            value={fields.body}
            onChangeText={update("body")}
            onFocus={handleFieldFocus}
            onBlur={handleFieldBlur}
            editable={!locked}
            placeholder={gt("Write your email… (Markdown renders as HTML)")}
          />
        </Field>

        {fields.attachments.length > 0 || uploadingCount > 0 ? (
          <View className="flex-row flex-wrap gap-2">
            {fields.attachments.map((att) => (
              <View
                key={att.id}
                className="flex-row items-center gap-1.5 rounded-full border border-border bg-input px-3 py-1"
              >
                <Text className="max-w-44 font-sans text-xs text-foreground" numberOfLines={1}>
                  {att.filename}
                </Text>
                <Text className="font-sans text-2xs text-foreground-muted">
                  {formatBytes(att.sizeBytes)}
                </Text>
                {locked ? null : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Remove attachment {name}", { name: att.filename })}
                    onPress={() =>
                      applyLocalChange(
                        {
                          ...fieldsRef.current,
                          attachments: fieldsRef.current.attachments.filter(
                            (candidate) => candidate.id !== att.id,
                          ),
                        },
                        true,
                      )
                    }
                    className="pl-1 active:opacity-70"
                  >
                    <Text className="font-t3-bold text-xs text-foreground-muted">×</Text>
                  </Pressable>
                )}
              </View>
            ))}
            {uploadingCount > 0 ? (
              <View className="flex-row items-center gap-1.5 rounded-full border border-border bg-input px-3 py-1">
                <ActivityIndicator size="small" />
                <Text className="font-sans text-xs text-foreground-muted">
                  <T>Uploading…</T>
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            label={gt("Attach file")}
            tone="secondary"
            disabled={locked}
            onPress={() => void attachPicked("files")}
          />
          <Button
            label={gt("Attach photo")}
            tone="secondary"
            disabled={locked}
            onPress={() => void attachPicked("media")}
          />
          <Button
            label={gt("Reply to…")}
            tone="secondary"
            disabled={locked}
            onPress={() => setReplyModalOpen(true)}
          />
        </View>

        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}

        <Button
          label={submitting ? gt("Sending…") : gt("Send")}
          tone="primary"
          fullWidth
          disabled={locked || !canSend}
          onPress={() => void send({ type: "send", fields: fieldsRef.current })}
        />
        <View className="flex-row items-center justify-between gap-2">
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {canAnswer ? m(EMAIL_REQUEST_PRIVACY_NOTE) : m(EMAIL_REQUEST_NO_PERMISSION_NOTE)}
          </Text>
          <Button
            label={gt("Discard")}
            tone="text"
            disabled={locked}
            onPress={() => void send({ type: "discard", fields: fieldsRef.current })}
          />
        </View>
      </ScrollView>

      <Modal
        visible={replyModalOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setReplyModalOpen(false)}
      >
        <View className="flex-1 justify-end bg-black/50">
          <View className="max-h-[75%] gap-3 rounded-t-3xl border-t border-border bg-card-alt p-4">
            <View className="flex-row items-center justify-between">
              <Text className="font-t3-bold text-base text-foreground">
                <T>Reply to an email</T>
              </Text>
              <Button label={gt("Close")} tone="text" onPress={() => setReplyModalOpen(false)} />
            </View>
            <TextInput
              accessibilityLabel={gt("Search inbox")}
              placeholder={gt("Search inbox (sender, subject…)")}
              value={replyQuery}
              onChangeText={setReplyQuery}
              autoCapitalize="none"
            />
            {replyLoading ? (
              <View className="items-center py-6">
                <ActivityIndicator />
              </View>
            ) : replyAvailable === false ? (
              <Text className="py-4 font-sans text-sm text-foreground-muted">
                {replyUnavailableReason ??
                  gt("Enable Inbox in Settings → Email to search messages.")}
              </Text>
            ) : replyMessages.length === 0 ? (
              <Text className="py-4 font-sans text-sm text-foreground-muted">
                <T>No matching emails found.</T>
              </Text>
            ) : (
              <ScrollView
                keyboardShouldPersistTaps="handled"
                contentContainerClassName="gap-2 pb-4"
              >
                {replyMessages.map((msg) => {
                  const subj = headerValue(msg.headers, "Subject") || gt("(no subject)");
                  const from = headerValue(msg.headers, "From") || msg.account;
                  return (
                    <View
                      key={`${msg.account}:${msg.messageId}`}
                      className="gap-2 rounded-2xl border border-border bg-input p-3"
                    >
                      <Text className="font-t3-bold text-sm text-foreground" numberOfLines={1}>
                        {subj}
                      </Text>
                      <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
                        {from}
                      </Text>
                      <View className="flex-row gap-2">
                        <Button
                          label={gt("Reply")}
                          tone="primary"
                          onPress={() => void handlePickReply(msg, false)}
                        />
                        <Button
                          label={gt("Reply all")}
                          tone="secondary"
                          onPress={() => void handlePickReply(msg, true)}
                        />
                      </View>
                    </View>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </>
  );
}
