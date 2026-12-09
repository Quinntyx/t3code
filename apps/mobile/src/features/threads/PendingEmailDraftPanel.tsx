import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import {
  EMAIL_REQUEST_NO_PERMISSION_NOTE,
  EMAIL_REQUEST_PRIVACY_NOTE,
  emailDraftController,
  emailRequestAnswerInput,
  emailRequestFailureMessage,
  flushPendingEmailDraftEdits,
  interpretEmailDraftUpdateFailure,
  MAX_EMAIL_ATTACHMENTS,
  MAX_EMAIL_ATTACHMENT_BYTES,
  removeEmailAttachment,
  toggleEmailAttachmentInline,
  validateEmailAttachmentBatch,
  type ClosedDirtyEmailDraft,
  type EmailComposerFields,
  type EmailDraftSyncTransport,
  type EmailRequestItem,
} from "@t3tools/client-runtime/email-request";
import {
  ensureInlineImageUploadName,
  extractEmailImageAttachmentIds,
  inferImageMimeFromFilename,
  isInlineImageMimeType,
} from "@t3tools/shared/emailText";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  AssetResource,
  EmailMessageSummary,
  EnvironmentId,
  OrchestrationV2EmailAttachment,
  ThreadId,
} from "@t3tools/contracts";
import * as Clipboard from "expo-clipboard";
import { Image } from "expo-image";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  View,
  type ViewStyle,
} from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  releasePendingAttachmentUploads,
  uploadComposerAttachment,
} from "../../lib/attachmentUpload";
import { assetImageSource } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import {
  pickComposerFiles,
  pickComposerMedia,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { formatBytes } from "../../lib/formatBytes";
import { useAssetUrlState } from "../../state/assets";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function resolveAttachmentPreviewId(att: OrchestrationV2EmailAttachment): string | null {
  if (!isInlineImageMimeType(att.mimeType)) return null;
  if (att.source.kind === "uploaded") return att.source.attachmentId;
  return att.source.stagedAttachmentId ?? null;
}

function MobileEmailImageThumb(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: OrchestrationV2EmailAttachment;
}) {
  const previewAttachmentId = resolveAttachmentPreviewId(props.attachment);
  const resource: AssetResource | null =
    previewAttachmentId === null
      ? null
      : {
          _tag: "attachment",
          attachmentId: previewAttachmentId,
          fileName: props.attachment.filename,
          disposition: "inline",
        };
  const asset = useAssetUrlState(resource === null ? null : props.environmentId, resource);
  if (resource === null || asset._tag !== "Success") return null;
  return (
    <Image
      source={assetImageSource(props.environmentId, resource, asset.url)}
      style={{ width: 22, height: 22, borderRadius: 4 }}
      contentFit="cover"
      accessibilityLabel={props.attachment.filename}
    />
  );
}

const MAIL_SYMBOL: AppSymbolName = { ios: "envelope", android: "mail" };
const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_CLOSED_DIRTY: ReadonlyArray<ClosedDirtyEmailDraft> = [];

function formatRecoverableDraftText(draft: ClosedDirtyEmailDraft): string {
  return draft.subject.trim() ? `${draft.subject.trim()}\n\n${draft.body}` : draft.body;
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

function Field(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <View className="gap-1">
      <Text className="font-sans text-xs text-foreground-muted">{props.label}</Text>
      {props.children}
    </View>
  );
}

function useRegisterMobileEmailDraftTransport(
  environmentId: EnvironmentId,
  threadId: ThreadId | undefined,
): void {
  const m = useMessages();
  const updateDraftRpc = useAtomCommand(serverEnvironment.updateEmailDraft, "update email draft");
  const latestRef = useRef({ environmentId, updateDraftRpc, m });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps ref-backed draft transport current without escaping useEffectEvent
  useEffect(() => {
    latestRef.current = { environmentId, updateDraftRpc, m };
  }, [environmentId, updateDraftRpc, m]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers stable thread-scoped transport in the headless draft controller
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

export interface PendingEmailDraftPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly pendingEmailRequests: ReadonlyArray<EmailRequestItem>;
  readonly pendingEmailRequestsLoaded?: boolean;
  readonly maxHeightStyle?: AnimatedStyle<ViewStyle>;
  /** True when an approval or questionnaire panel is also visible in the composer stack. */
  readonly stackedWithBlockingPanel?: boolean;
  readonly onInputFocusChange?: (focused: boolean) => void;
}

export function PendingEmailDraftPanel(props: PendingEmailDraftPanelProps) {
  const gt = useGT();
  const { pendingEmailRequests, onInputFocusChange } = props;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [panelHasFocus, setPanelHasFocus] = useState(false);
  const [replyModalOpen, setReplyModalOpen] = useState(false);
  const stackedNow = props.stackedWithBlockingPanel === true;
  const [prevStacked, setPrevStacked] = useState(stackedNow);
  const [autoCollapsedForBlocking, setAutoCollapsedForBlocking] = useState(stackedNow);
  if (stackedNow !== prevStacked) {
    setPrevStacked(stackedNow);
    if (stackedNow) {
      if (!panelHasFocus && !replyModalOpen) {
        setAutoCollapsedForBlocking(true);
      }
    } else {
      setAutoCollapsedForBlocking(false);
    }
  }
  const panelHasFocusRef = useRef(false);
  const replyModalOpenRef = useRef(false);
  const panelThreadId = props.threadId ?? pendingEmailRequests[0]?.threadId;

  useRegisterMobileEmailDraftTransport(props.environmentId, panelThreadId);

  // Reconcile every pending draft in this thread (including collapsed, off-page, or empty lists)
  // and prune sessions for drafts that were answered or cancelled elsewhere.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles external server revisions into the module-level headless draft controller
  useEffect(() => {
    if (panelThreadId === undefined) return;
    const activeIds = new Set<string>();
    for (const item of pendingEmailRequests) {
      activeIds.add(item.id);
      emailDraftController.reconcile(props.environmentId, item);
    }
    if (props.pendingEmailRequestsLoaded !== false) {
      emailDraftController.pruneThread(props.environmentId, panelThreadId, activeIds);
    }
  }, [props.environmentId, panelThreadId, pendingEmailRequests, props.pendingEmailRequestsLoaded]);

  const closedDirtySubscribe =
    panelThreadId !== undefined
      ? emailDraftController.getClosedDirtySubscriber(props.environmentId, panelThreadId)
      : NOOP_SUBSCRIBE;
  const closedDirtyDrafts = useSyncExternalStore(closedDirtySubscribe, () =>
    panelThreadId !== undefined
      ? emailDraftController.getClosedDirtyDrafts(props.environmentId, panelThreadId)
      : EMPTY_CLOSED_DIRTY,
  );

  const matchedIndex =
    selectedId === null
      ? -1
      : pendingEmailRequests.findIndex((candidate) => candidate.id === selectedId);
  const activeIndex = matchedIndex >= 0 ? matchedIndex : 0;
  const activeItem = pendingEmailRequests[activeIndex];
  const activeItemIdRef = useRef<string | null>(activeItem?.id ?? null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks current active draft ID synchronously across pagination so unmounting editors never auto-collapse the newly selected draft
  useEffect(() => {
    activeItemIdRef.current = activeItem?.id ?? null;
  }, [activeItem?.id]);

  const handlePanelFocusChange = (sourceItemId: string, focused: boolean) => {
    panelHasFocusRef.current = focused;
    setPanelHasFocus(focused);
    onInputFocusChange?.(focused);
    // Ignore blur/unmount cleanups from a previous draft after paginating to a new active draft.
    if (
      !focused &&
      stackedNow &&
      sourceItemId === activeItemIdRef.current &&
      !replyModalOpenRef.current
    ) {
      setAutoCollapsedForBlocking(true);
    }
  };

  const handleReplyModalOpenChange = (sourceItemId: string, open: boolean) => {
    replyModalOpenRef.current = open;
    setReplyModalOpen(open);
    if (
      !open &&
      stackedNow &&
      sourceItemId === activeItemIdRef.current &&
      !panelHasFocusRef.current
    ) {
      setAutoCollapsedForBlocking(true);
    }
  };

  const activeSubscribe =
    activeItem !== undefined
      ? emailDraftController.getSubscriber(props.environmentId, activeItem.threadId, activeItem.id)
      : NOOP_SUBSCRIBE;
  const activeSnapshot = useSyncExternalStore(activeSubscribe, () =>
    activeItem !== undefined
      ? emailDraftController.getSnapshot(props.environmentId, activeItem)
      : null,
  );

  const latestClosedDirty = closedDirtyDrafts.at(-1);
  if (activeItem === undefined && latestClosedDirty === undefined) return null;

  const copyClosedDraft = (draft: ClosedDirtyEmailDraft) => {
    void Clipboard.setStringAsync(formatRecoverableDraftText(draft)).catch(() => {});
    setCopiedId(draft.turnItemId);
  };

  const dismissClosedDraft = (draft: ClosedDirtyEmailDraft) => {
    if (panelThreadId === undefined) return;
    if (copiedId === draft.turnItemId) setCopiedId(null);
    emailDraftController.dismissClosedDirtyDraft(
      props.environmentId,
      panelThreadId,
      draft.turnItemId,
    );
  };

  const closedDirtyBanner =
    latestClosedDirty !== undefined ? (
      <View className="mb-2 flex-row items-center justify-between gap-2 rounded-2xl border border-border bg-card-alt px-3 py-2">
        <Text className="flex-1 font-sans text-xs text-foreground" numberOfLines={2}>
          <T>A draft closed elsewhere with unsaved edits.</T>
        </Text>
        <View className="flex-row items-center gap-1.5">
          <Button
            label={copiedId === latestClosedDirty.turnItemId ? gt("Copied") : gt("Copy")}
            tone="secondary"
            onPress={() => copyClosedDraft(latestClosedDirty)}
          />
          <Button
            label={gt("Dismiss")}
            tone="text"
            onPress={() => dismissClosedDraft(latestClosedDirty)}
          />
        </View>
      </View>
    ) : null;

  if (activeItem === undefined) {
    return closedDirtyBanner;
  }

  const total = pendingEmailRequests.length;
  const subjectPreview =
    (activeSnapshot?.fields.subject ?? activeItem.draft.subject).trim() || gt("(no subject)");
  // Never unmount a focused native TextInput, open Reply-to modal, or actively paginated editor
  // when an approval/question arrives; auto-collapse only when stacked while idle.
  const effectiveCollapsed = collapsed || (stackedNow && autoCollapsedForBlocking);

  const goToIndex = (nextIndex: number) => {
    const wrapped = (nextIndex + total) % total;
    const nextItem = pendingEmailRequests[wrapped];
    if (!nextItem || nextItem.id === activeItem.id) return;
    activeItemIdRef.current = nextItem.id;
    void emailDraftController.flushDraft(props.environmentId, activeItem.threadId, activeItem.id);
    setSelectedId(nextItem.id);
  };

  const collapsePanel = () => {
    void flushPendingEmailDraftEdits(props.environmentId, activeItem.threadId);
    if (panelHasFocusRef.current) {
      Keyboard.dismiss();
    }
    setCollapsed(true);
  };

  if (effectiveCollapsed) {
    return (
      <>
        {closedDirtyBanner}
        <View className="flex-row items-center gap-2 rounded-full border border-border bg-card-alt py-1.5 pl-4 pr-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Expand email draft")}
            disabled={props.stackedWithBlockingPanel === true}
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
            {props.stackedWithBlockingPanel === true ? null : (
              <SymbolView
                name="chevron.up"
                size={12}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            )}
          </Pressable>
        </View>
      </>
    );
  }

  return (
    <>
      {closedDirtyBanner}
      <Animated.View
        style={props.maxHeightStyle}
        className="overflow-hidden rounded-[20px] border border-border bg-card-alt"
      >
        <View className="flex-row items-center gap-2 border-b border-border/60 px-4 py-2.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Collapse email draft")}
            onPress={collapsePanel}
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
                onPress={() => goToIndex(activeIndex - 1)}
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
                onPress={() => goToIndex(activeIndex + 1)}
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
            onPress={collapsePanel}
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
          onInputFocusChange={handlePanelFocusChange}
          onReplyModalOpenChange={handleReplyModalOpenChange}
        />
      </Animated.View>
    </>
  );
}

type EmailFieldKey = "to" | "cc" | "bcc" | "subject" | "body";

function PendingEmailDraftEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly item: EmailRequestItem;
  readonly onInputFocusChange?: (sourceItemId: string, focused: boolean) => void;
  readonly onReplyModalOpenChange?: (sourceItemId: string, open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { item, onInputFocusChange, onReplyModalOpenChange } = props;
  const answer = useAtomCommand(serverEnvironment.answerEmailRequest, "answer email request");
  const searchInboxRpc = useAtomCommand(serverEnvironment.searchEmailInbox, "search email inbox");
  const resolveReplyRpc = useAtomCommand(
    serverEnvironment.resolveEmailReply,
    "resolve email reply",
  );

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
    operationError,
    pendingUploads,
    pendingReplyResolutions,
  } = snapshot;

  // Latch Cc/Bcc visibility once populated so clearing the last prefilled address never unmounts
  // a focused Android TextInput or strands keyboard ownership.
  const [showCopiesManual, setShowCopiesManual] = useState(
    () => fields.cc.trim().length > 0 || fields.bcc.trim().length > 0,
  );
  if (!showCopiesManual && (fields.cc.trim().length > 0 || fields.bcc.trim().length > 0)) {
    setShowCopiesManual(true);
  }
  const [error, setError] = useState<string | null>(null);
  const [bodyCursor, setBodyCursor] = useState<number | undefined>(undefined);

  // Reply picker modal state
  const [replyModalOpen, setReplyModalOpenState] = useState(false);
  const setReplyModalOpen = (open: boolean) => {
    setReplyModalOpenState(open);
    onReplyModalOpenChange?.(itemId, open);
  };
  const [replyQuery, setReplyQuery] = useState("");
  const [replyAccount, setReplyAccount] = useState<string | undefined>(fields.account);
  const [syncedDraftAccount, setSyncedDraftAccount] = useState(fields.account);
  if (fields.account !== syncedDraftAccount) {
    setSyncedDraftAccount(fields.account);
    setReplyAccount(fields.account);
  }
  const [replyAccounts, setReplyAccounts] = useState<ReadonlyArray<string>>([]);
  const [replyLoading, setReplyLoading] = useState(false);
  const [replyAvailable, setReplyAvailable] = useState<boolean | null>(null);
  const [replyUnavailableReason, setReplyUnavailableReason] = useState<string | null>(null);
  const [replyMessages, setReplyMessages] = useState<ReadonlyArray<EmailMessageSummary>>([]);
  const replySearchSeqRef = useRef(0);
  const skipNextReplyAccountSearchRef = useRef<{
    readonly account: string;
    readonly query: string;
  } | null>(null);

  const showCopies = showCopiesManual;
  const visibleError = error ?? operationError ?? snapshot.syncError;
  const submitting = answering;

  // Track focused field keys in a Set so duplicate Android onFocus deliveries never drift,
  // and track reported ownership so unmounting during the 60ms blur timer always releases focus.
  const focusedFieldsRef = useRef<Set<EmailFieldKey>>(new Set());
  const focusOwnedRef = useRef(false);
  const blurReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reportFocusOwned = (owned: boolean) => {
    if (focusOwnedRef.current === owned) return;
    focusOwnedRef.current = owned;
    onInputFocusChange?.(itemId, owned);
  };

  const handleFieldFocus = (fieldKey: EmailFieldKey) => () => {
    if (blurReleaseTimerRef.current !== null) {
      clearTimeout(blurReleaseTimerRef.current);
      blurReleaseTimerRef.current = null;
    }
    focusedFieldsRef.current.add(fieldKey);
    reportFocusOwned(true);
  };

  const handleFieldBlur = (fieldKey: EmailFieldKey) => () => {
    focusedFieldsRef.current.delete(fieldKey);
    void emailDraftController.flushDraft(props.environmentId, item.threadId, item.id);
    if (focusedFieldsRef.current.size === 0) {
      blurReleaseTimerRef.current = setTimeout(() => {
        blurReleaseTimerRef.current = null;
        if (focusedFieldsRef.current.size === 0) {
          reportFocusOwned(false);
        }
      }, 60);
    }
  };

  const releaseFocusOnUnmount = useEffectEvent(() => {
    if (blurReleaseTimerRef.current !== null) {
      clearTimeout(blurReleaseTimerRef.current);
      blurReleaseTimerRef.current = null;
    }
    focusedFieldsRef.current.clear();
    if (focusOwnedRef.current) {
      focusOwnedRef.current = false;
      onInputFocusChange?.(itemId, false);
    }
    onReplyModalOpenChange?.(itemId, false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases Android keyboard ownership on unmount since unmounted inputs never emit onBlur
  useEffect(() => () => releaseFocusOnUnmount(), []);

  const canAnswer = useAtomValue(
    serverEnvironment.answerEmailRequest.permissionAtom(props.environmentId),
  );
  const locked = submitting || !canAnswer;
  const hasConflict = agentConflictRevision !== null;
  const referencedInlineIds = new Set(extractEmailImageAttachmentIds(fields.body));
  const canSend =
    pendingUploads === 0 &&
    pendingReplyResolutions === 0 &&
    !hasConflict &&
    emailRequestAnswerInput(item, { type: "send", fields }) !== null;

  const applyLocalChange = (next: EmailComposerFields, immediateSync = false) => {
    emailDraftController.edit(props.environmentId, item, next, {
      immediateSync,
    });
  };

  const update =
    (field: "account" | "to" | "cc" | "bcc" | "subject" | "body") => (value: string) => {
      const latest = emailDraftController.getSnapshot(props.environmentId, item).fields;
      applyLocalChange({ ...latest, [field]: value }, field === "account");
    };

  const runReplySearch = useEffectEvent(async (queryText: string, accountFilter?: string) => {
    const seq = ++replySearchSeqRef.current;
    setReplyLoading(true);
    const result = await searchInboxRpc({
      environmentId: props.environmentId,
      input: {
        ...(accountFilter ? { account: accountFilter } : {}),
        query: queryText.trim(),
        limit: 15,
      },
    });
    if (seq !== replySearchSeqRef.current) return;
    setReplyLoading(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        setReplyAvailable(false);
        setReplyUnavailableReason(gt("Could not search inbox right now."));
      }
      return;
    }
    setReplyAvailable(result.value.available);
    setReplyUnavailableReason(result.value.unavailableReason ?? null);
    setReplyAccounts(result.value.accounts);
    const resolvedAccount = result.value.account ?? result.value.accounts[0];
    if (resolvedAccount && resolvedAccount !== replyAccount) {
      // Skip only if the user has not typed a newer query while this fallback search was running.
      skipNextReplyAccountSearchRef.current = { account: resolvedAccount, query: queryText };
      setReplyAccount(resolvedAccount);
    }
    setReplyMessages(result.value.messages);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces inbox search when the Reply-to modal is open
  useEffect(() => {
    if (!replyModalOpen) return;
    const skip = skipNextReplyAccountSearchRef.current;
    if (skip !== null && skip.account === replyAccount && skip.query === replyQuery) {
      skipNextReplyAccountSearchRef.current = null;
      return;
    }
    skipNextReplyAccountSearchRef.current = null;
    const timer = setTimeout(
      () => {
        void runReplySearch(replyQuery, replyAccount);
      },
      replyQuery ? 220 : 0,
    );
    return () => clearTimeout(timer);
  }, [replyModalOpen, replyQuery, replyAccount]);

  const closeReplyModal = () => {
    Keyboard.dismiss();
    setReplyModalOpen(false);
  };

  const handlePickReply = async (message: EmailMessageSummary, replyAll: boolean) => {
    setError(null);
    closeReplyModal();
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

  const recordDraftOperationError = (message: string) => {
    setError(message);
    emailDraftController.setOperationError(props.environmentId, item.threadId, item.id, message);
  };

  const attachPicked = async (kind: "files" | "media") => {
    if (locked) return;
    setError(null);
    emailDraftController.setOperationError(props.environmentId, item.threadId, item.id, null);
    const snapBeforePick = emailDraftController.getSnapshot(props.environmentId, item);
    const existingCountBeforePick =
      snapBeforePick.fields.attachments.length + snapBeforePick.pendingUploadFileCount;
    let pickedList: ReadonlyArray<Parameters<typeof uploadComposerAttachment>[1]> = [];
    let pickerError: string | null = null;
    if (kind === "files") {
      const picked = await pickComposerFiles({
        existingCount: existingCountBeforePick,
        maxAttachments: MAX_EMAIL_ATTACHMENTS,
        maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
        preserveOriginalImages: true,
      });
      pickedList = picked.files;
      pickerError = picked.error;
    } else {
      const picked = await pickComposerMedia({
        existingCount: existingCountBeforePick,
        maxAttachments: MAX_EMAIL_ATTACHMENTS,
        maxVideoBytes: MAX_EMAIL_ATTACHMENT_BYTES,
        maxBytes: MAX_EMAIL_ATTACHMENT_BYTES,
      });
      pickedList = picked.attachments;
      pickerError = picked.error;
    }
    if (pickerError) {
      recordDraftOperationError(pickerError);
    }
    if (pickedList.length === 0) return;
    const latestSnap = emailDraftController.getSnapshot(props.environmentId, item);
    const validation = validateEmailAttachmentBatch(latestSnap.fields.attachments, pickedList, m, {
      count: latestSnap.pendingUploadFileCount,
      bytes: latestSnap.pendingUploadBytes,
    });
    if (validation.error !== null) {
      recordDraftOperationError(validation.error);
    }
    const eligible = validation.accepted;
    const eligibleSet = new Set(eligible);
    // Immediately clean up app-owned Documents copies for rejected items.
    for (const att of pickedList) {
      if (!eligibleSet.has(att) && att.fileUri) {
        void removePersistedComposerAttachmentFile(att.fileUri);
      }
    }
    if (eligible.length === 0) return;
    const batchEntries = eligible.map((att) => ({
      att,
      releaseSlot: emailDraftController.reserveUploadSlot(props.environmentId, item, att.sizeBytes),
    }));
    emailDraftController.beginUpload(props.environmentId, item);
    const uploadBatch = async () => {
      let nextCursor = kind === "media" ? bodyCursor : undefined;
      let anchorBody: string | undefined = latestSnap.fields.body;
      for (const { att, releaseSlot } of batchEntries) {
        const mimeType =
          att.mimeType || inferImageMimeFromFilename(att.name) || "application/octet-stream";
        const uploadName = isInlineImageMimeType(mimeType)
          ? ensureInlineImageUploadName(att.name, mimeType)
          : att.name;
        const uploadTarget = uploadName === att.name ? att : { ...att, name: uploadName };
        const attachmentId = await Effect.runPromise(
          uploadComposerAttachment(props.environmentId, uploadTarget, undefined, { asFile: true }),
        )
          .catch((err: unknown) => {
            recordDraftOperationError(
              err instanceof Error ? err.message : gt("Could not upload attachment."),
            );
            return null;
          })
          .finally(() => {
            if (att.fileUri) {
              void removePersistedComposerAttachmentFile(att.fileUri);
            }
          });
        releaseSlot();
        if (attachmentId !== null) {
          const attId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          const shouldInline = kind === "media" && isInlineImageMimeType(mimeType);
          const uploadedAttachment: OrchestrationV2EmailAttachment = {
            id: attId,
            filename: att.name,
            mimeType,
            sizeBytes: att.sizeBytes,
            ...(shouldInline
              ? { disposition: "inline" as const, contentId: `${attId}@t3code.inline` }
              : {}),
            source: { kind: "uploaded", attachmentId },
          };
          const appended = emailDraftController.appendAttachments(
            props.environmentId,
            item,
            [uploadedAttachment],
            shouldInline
              ? {
                  ...(nextCursor !== undefined ? { insertInlineAtCursor: nextCursor } : {}),
                  ...(anchorBody !== undefined ? { anchorBody } : {}),
                }
              : undefined,
          );
          if (appended === null) {
            void releasePendingAttachmentUploads(props.environmentId, [attachmentId]);
          } else if (shouldInline) {
            const tokenNeedle = `t3-email-image://${attId})`;
            const tokenPos = appended.fields.body.indexOf(tokenNeedle);
            const afterToken =
              tokenPos >= 0 ? tokenPos + tokenNeedle.length : appended.fields.body.length;
            nextCursor = afterToken;
            anchorBody = appended.fields.body;
            setBodyCursor(afterToken);
          }
        }
      }
    };
    await uploadBatch().finally(() => {
      for (const { releaseSlot } of batchEntries) {
        releaseSlot();
      }
      emailDraftController.endUpload(props.environmentId, item.threadId, item.id);
    });
  };

  const send = async (type: "send" | "discard") => {
    const preSnap = emailDraftController.getSnapshot(props.environmentId, item);
    if (
      preSnap.answering ||
      (type === "send" && (preSnap.pendingUploads > 0 || preSnap.pendingReplyResolutions > 0))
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

  const account = item.accounts.find((candidate) => candidate.name === fields.account);
  const toLabel = gt("To", { $context: "email recipient field" });
  const ccLabel = gt("Cc", { $context: "email carbon copy field" });
  const bccLabel = gt("Bcc", { $context: "email blind carbon copy field" });
  const subjectLabel = gt("Subject", { $context: "email subject field" });
  const messageLabel = gt("Message", { $context: "email body field" });

  const replyLabel = fields.replyTo
    ? [fields.replyTo.from, fields.replyTo.subject].filter(Boolean).join(" · ") ||
      fields.replyTo.messageId
    : fields.inReplyTo;

  const addressInput = (field: "to" | "cc" | "bcc", label: string, placeholder?: string) => (
    <TextInput
      accessibilityLabel={label}
      autoCapitalize="none"
      autoCorrect={false}
      keyboardType="email-address"
      multiline
      blurOnSubmit={false}
      placeholder={placeholder}
      value={fields[field]}
      onChangeText={update(field)}
      onFocus={handleFieldFocus(field)}
      onBlur={handleFieldBlur(field)}
      editable={!locked}
    />
  );

  const fieldsContent = (
    <>
      {agentConflictRevision !== null ? (
        <View className="gap-2 rounded-xl border border-border bg-input p-3">
          <Text className="font-sans text-xs text-foreground">
            {agentConflictByAgent ? (
              <T>The agent updated this draft while you were editing.</T>
            ) : (
              <T>This draft was updated elsewhere while you were editing.</T>
            )}
          </Text>
          <View className="flex-row gap-2">
            <Button
              label={agentConflictByAgent ? gt("Use agent version") : gt("Use latest version")}
              tone="secondary"
              onPress={() => emailDraftController.acceptAgentVersion(props.environmentId, item)}
            />
            <Button
              label={gt("Keep mine")}
              tone="text"
              onPress={() => void emailDraftController.keepUserVersion(props.environmentId, item)}
            />
          </View>
        </View>
      ) : null}

      {replyLabel ? (
        <View className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-input px-3 py-2">
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            <T>Replying to</T> <Text className="text-foreground">{replyLabel}</Text>
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Remove reply reference")}
            disabled={locked || hasConflict}
            onPress={() => emailDraftController.clearReplyTarget(props.environmentId, item)}
            className="px-1.5 py-0.5 active:opacity-70"
          >
            <Text className="font-t3-bold text-xs text-foreground-muted">×</Text>
          </Pressable>
        </View>
      ) : null}

      <Field label={gt("From", { $context: "email sender field" })}>
        {item.accounts.length > 1 ? (
          <View className="flex-row flex-wrap gap-2">
            {item.accounts.map((candidate) => {
              const selected = candidate.name === fields.account;
              return (
                <Pressable
                  key={candidate.name}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: locked }}
                  disabled={locked}
                  onPress={() => update("account")(candidate.name)}
                  className={cn(
                    "min-h-10 justify-center rounded-full border px-3.5 py-1.5 active:opacity-80",
                    selected ? "border-primary bg-primary" : "border-border bg-input",
                  )}
                >
                  <Text
                    className={cn(
                      "font-sans text-xs",
                      selected ? "font-t3-bold text-primary-foreground" : "text-foreground",
                    )}
                    numberOfLines={1}
                  >
                    {candidate.from}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : (
          <Text className="font-sans text-sm text-foreground">
            {account?.from ?? fields.account}
          </Text>
        )}
      </Field>

      <Field label={toLabel}>{addressInput("to", toLabel, "name@example.com")}</Field>

      {showCopies ? (
        <>
          <Field label={ccLabel}>{addressInput("cc", ccLabel)}</Field>
          <Field label={bccLabel}>{addressInput("bcc", bccLabel)}</Field>
        </>
      ) : (
        <View className="self-start">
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
          onFocus={handleFieldFocus("subject")}
          onBlur={handleFieldBlur("subject")}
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
          onSelectionChange={(event) => setBodyCursor(event.nativeEvent.selection.start)}
          onFocus={handleFieldFocus("body")}
          onBlur={handleFieldBlur("body")}
          editable={!locked}
          placeholder={gt("Write your email… (Markdown renders as HTML)")}
        />
      </Field>

      {fields.attachments.length > 0 || pendingUploads > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {fields.attachments.map((att) => {
            const isInline = att.disposition === "inline";
            const isInBody = isInline && referencedInlineIds.has(att.id);
            const isDetachedInline = isInline && !isInBody;
            const canInline = isInlineImageMimeType(att.mimeType);
            return (
              <View
                key={att.id}
                className={cn(
                  "flex-row items-center gap-1.5 rounded-full border px-3 py-1",
                  isDetachedInline
                    ? "border-border/60 bg-input/50 opacity-80"
                    : "border-border bg-input",
                )}
              >
                <MobileEmailImageThumb environmentId={props.environmentId} attachment={att} />
                <Text
                  className={cn(
                    "max-w-44 font-sans text-xs",
                    isDetachedInline ? "text-foreground-muted line-through" : "text-foreground",
                  )}
                  numberOfLines={1}
                >
                  {att.filename}
                </Text>
                {att.source.kind === "host_file" ? (
                  <Text
                    className="max-w-36 font-sans text-2xs text-foreground-muted"
                    numberOfLines={1}
                  >
                    ({att.source.path})
                  </Text>
                ) : null}
                <Text className="font-sans text-2xs text-foreground-muted">
                  {formatBytes(att.sizeBytes)}
                </Text>
                {isDetachedInline ? (
                  <>
                    <Text className="font-t3-medium text-2xs text-foreground-muted">
                      <T>Not in body</T>
                    </Text>
                    {!locked && !hasConflict ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Re-insert {name} inline", {
                            name: att.filename,
                          })}
                          onPress={() => {
                            const latest = emailDraftController.getSnapshot(
                              props.environmentId,
                              item,
                            ).fields;
                            applyLocalChange(
                              toggleEmailAttachmentInline(latest, att.id, {
                                ...(bodyCursor !== undefined ? { cursorOffset: bodyCursor } : {}),
                                action: "inline",
                              }),
                              true,
                            );
                          }}
                          className="rounded-full bg-surface px-1.5 py-0.5 active:opacity-70"
                        >
                          <Text className="font-t3-medium text-2xs text-foreground">
                            <T>Re-insert</T>
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Send {name} as attachment", {
                            name: att.filename,
                          })}
                          onPress={() => {
                            const latest = emailDraftController.getSnapshot(
                              props.environmentId,
                              item,
                            ).fields;
                            applyLocalChange(
                              toggleEmailAttachmentInline(latest, att.id, {
                                action: "attachment",
                              }),
                              true,
                            );
                          }}
                          className="rounded-full bg-surface px-1.5 py-0.5 active:opacity-70"
                        >
                          <Text className="font-t3-medium text-2xs text-foreground-muted">
                            <T>Attach</T>
                          </Text>
                        </Pressable>
                      </>
                    ) : null}
                  </>
                ) : canInline && !locked && !hasConflict ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      isInBody
                        ? gt("Send {name} as attachment", { name: att.filename })
                        : gt("Embed {name} inline", { name: att.filename })
                    }
                    onPress={() => {
                      const latest = emailDraftController.getSnapshot(
                        props.environmentId,
                        item,
                      ).fields;
                      applyLocalChange(
                        toggleEmailAttachmentInline(
                          latest,
                          att.id,
                          bodyCursor !== undefined ? { cursorOffset: bodyCursor } : undefined,
                        ),
                        true,
                      );
                    }}
                    className="rounded-full bg-surface px-1.5 py-0.5 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-2xs text-foreground-muted">
                      {isInBody ? <T>Inline</T> : <T>Make inline</T>}
                    </Text>
                  </Pressable>
                ) : isInBody ? (
                  <Text className="font-t3-medium text-2xs text-foreground-muted">
                    <T>Inline</T>
                  </Text>
                ) : null}
                {locked || hasConflict ? null : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Remove attachment {name}", { name: att.filename })}
                    onPress={() => {
                      const latest = emailDraftController.getSnapshot(
                        props.environmentId,
                        item,
                      ).fields;
                      applyLocalChange(removeEmailAttachment(latest, att.id), true);
                    }}
                    className="pl-1 active:opacity-70"
                  >
                    <Text className="font-t3-bold text-xs text-foreground-muted">×</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
          {pendingUploads > 0 ? (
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
          disabled={locked || hasConflict}
          onPress={() => void attachPicked("files")}
        />
        <Button
          label={gt("Insert image")}
          tone="secondary"
          disabled={locked || hasConflict}
          onPress={() => void attachPicked("media")}
        />
        <Button
          label={gt("Reply to…")}
          tone="secondary"
          disabled={locked || hasConflict}
          onPress={() => setReplyModalOpen(true)}
        />
      </View>

      {visibleError !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {visibleError}
        </Text>
      ) : null}

      <Button
        label={submitting ? gt("Sending…") : gt("Send")}
        tone="primary"
        fullWidth
        disabled={locked || !canSend}
        onPress={() => void send("send")}
      />
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1 font-sans text-xs text-foreground-muted">
          {canAnswer ? m(EMAIL_REQUEST_PRIVACY_NOTE) : m(EMAIL_REQUEST_NO_PERMISSION_NOTE)}
        </Text>
        <Button
          label={gt("Discard")}
          tone="text"
          disabled={locked || hasConflict}
          onPress={() => void send("discard")}
        />
      </View>
    </>
  );

  return (
    <>
      <ScrollView
        className="min-h-0"
        style={{ flexShrink: 1 }}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        contentContainerClassName="gap-3 p-4"
      >
        {fieldsContent}
      </ScrollView>

      <Modal
        visible={replyModalOpen}
        animationType="slide"
        transparent
        statusBarTranslucent
        onRequestClose={closeReplyModal}
      >
        <KeyboardAvoidingView behavior="padding" className="flex-1 justify-end bg-black/50">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Close")}
            onPress={closeReplyModal}
            className="flex-1"
          />
          <View
            className="max-h-[75%] gap-3 rounded-t-3xl border-t border-border bg-card-alt px-4 pt-4"
            style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          >
            <View className="flex-row items-center justify-between">
              <Text className="font-t3-bold text-base text-foreground">
                <T>Reply to an email</T>
              </Text>
              <Button label={gt("Close")} tone="text" onPress={closeReplyModal} />
            </View>
            <TextInput
              accessibilityLabel={gt("Search inbox")}
              placeholder={gt("Search inbox (sender, subject…)")}
              value={replyQuery}
              onChangeText={setReplyQuery}
              autoCapitalize="none"
            />
            {replyAccounts.length > 1 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {replyAccounts.map((acc) => {
                  const selected = (replyAccount ?? replyAccounts[0]) === acc;
                  return (
                    <Pressable
                      key={acc}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                      onPress={() => setReplyAccount(acc)}
                      className={cn(
                        "rounded-full border px-3 py-1 active:opacity-80",
                        selected ? "border-primary bg-primary" : "border-border bg-input",
                      )}
                    >
                      <Text
                        className={cn(
                          "font-sans text-xs",
                          selected ? "font-t3-bold text-primary-foreground" : "text-foreground",
                        )}
                      >
                        {acc}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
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
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}
