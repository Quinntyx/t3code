import { useNativeFileDrag } from "../useNativeFileDrag";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { documentChipKindForFileName } from "~/pierre-icons";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  Extension,
  findChildren,
  InputRule,
  Node,
  wrappingInputRule,
  type JSONContent,
  type TiptapEditorHTMLElement,
} from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Paragraph } from "@tiptap/extension-paragraph";
import StarterKit from "@tiptap/starter-kit";
import { useGT } from "gt-react";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import {
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { NodeType, ResolvedPos } from "@tiptap/pm/model";
import type {
  AssistantCitation,
  ChatAttachmentId,
  ComposerContextClipboardFragment,
  EnvironmentId,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { ImageIcon, XIcon } from "lucide-react";
import { useScratchAttachmentUrl } from "./scratch/useScratchAttachmentUrl";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  pastedPathQueryLength,
} from "~/composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { caretLineDirection, ComposerTextDirectionExtension } from "~/composer-text-direction";
import {
  collapseShownMarkdownSource,
  ComposerMarkdownSourceExtension,
} from "~/composer-markdown-source";
import { MARKDOWN_SOURCE_MARK } from "~/composer-rich-text";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "~/composer-editor-mentions";
import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  buildTiptapContent,
  convertBulletItemToTask,
  ComposerCodeExtension,
  ComposerBoldExtension,
  ComposerEmailImageExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializedMarkdownOffset,
  serializeSelection,
  skillChipReplacements,
  splitOrLiftListItem,
  surroundSelectionWithMark,
  stepCaretAcrossStyledEdge,
  type IsKnownModel,
  type SkillMeta,
} from "~/composer-rich-text-doc";
import {
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentCodeBlock,
  indentedNewlineInCodeBlock,
  selectionInOneCodeBlock,
} from "~/composer-code-block";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
  markAsCompositionReplace,
} from "~/composer-undo-grouping";
import { collectInlineContextIds } from "~/lib/composerContextReferences";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { isRichTextFormattingShortcut } from "~/keybindings";
import { cn, isMacPlatform } from "~/lib/utils";
import { isThreadNavigationShortcut } from "~/keybindings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";
import { basenameOfPath } from "~/pierre-icons";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { SavedSecretChip } from "./chat/SavedSecretChip";
import { FileTagChipContent } from "./chat/FileTagChip";
import { SkillChipPopover, skillPopoverDescription } from "./chat/SkillInlineText";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import {
  type ComposerEditorMode,
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "./chat/composerDraftHistory";
import { ModelMentionChip, modelMentionKey, modelMentionKeysAtom } from "./chat/ModelMentionChip";
import { getTimelinePageScrollKey } from "./chat/pageScrollController";
import { ContextChip } from "./ContextChip";
import {
  ComposerContextActionsContext,
  ComposerContextReferenceChip,
  ComposerContextRecordsContext,
} from "./composerContextPresentation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ComposerCodeBlockNodeView } from "./chat/ComposerCodeBlockNodeView";
import { resolveAssistantCitationCommentDismissal } from "./chat/assistantCitationCommentDismissal";
import { composerCodeBlockHighlight } from "./composerCodeBlockHighlight";
import {
  importPastedComposerText,
  readPastedComposerContext,
  readPastedPlainText,
} from "./composerInlineTokenPaste";
import { didComposerSelectionChangeVisibly } from "./composerSelection";
import {
  captureComposerAttachmentInsertion,
  type ComposerAttachmentInsertion,
} from "./composerAttachmentInsertion";
import type { ComposerDraftContextRecords } from "./composerContextPresentation";

export interface ComposerPromptEditorHandle {
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  readSelectionRange: () => { start: number; end: number };
  captureAttachmentInsertion: () => ComposerAttachmentInsertion | undefined;
  requestCitationComment: (request: ComposerCitationCommentRequest) => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  };
  isCaretOnVisualEdge: (edge: "start" | "end") => boolean;
}

export interface ComposerEmailImagesConfig {
  readonly environmentId: EnvironmentId;
  readonly resolveAttachment: (attachmentId: string) => {
    readonly storageAttachmentId: ChatAttachmentId | null;
    readonly previewUrl?: string | null;
    readonly filename: string;
  } | null;
  readonly onRemove?: (attachmentId: string) => void;
  readonly readOnly?: boolean;
}

export interface ComposerPromptEditorProps {
  draftKey?: string;
  value: string;
  cursor: number;
  richTextEnabled?: boolean;
  literalText?: boolean;
  /** Disable @mention/$skill/model/context chip parsing while keeping full WYSIWYG Markdown. */
  inlineTokens?: boolean;
  /** Enable inline `t3-email-image://<id>` TipTap block previews inside the email composer. */
  emailImages?: ComposerEmailImagesConfig;
  testId?: string;
  contextRecords: ComposerDraftContextRecords;
  buildContextClipboardFragment?:
    | ((contextIds: ReadonlyArray<string>) => string | null)
    | undefined;
  importContextFragment?:
    | ((fragment: ComposerContextClipboardFragment) => ReadonlyMap<string, string>)
    | undefined;
  skills: ReadonlyArray<ServerProviderSkill>;
  disabled: boolean;
  placeholder: string;
  /** Rendered after the placeholder text, such as a key hint. */
  placeholderSuffix?: ReactNode;
  ariaLabel?: string | undefined;
  ariaDescription?: string | undefined;
  ariaInvalid?: boolean | undefined;
  suggestionListId?: string | undefined;
  activeSuggestionId?: string | undefined;
  isPathQueryActive?: () => boolean;
  containerClassName?: string;
  className?: string;
  placeholderClassName?: string;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
    /** False when only the caret or selection moved. */
    textChanged: boolean,
    /** True when the change came from undo or redo. */
    fromHistory?: boolean,
  ) => void;
  onVisibleSelectionChange?: () => void;
  onCommandKeyDown?: (key: string, event: KeyboardEvent, isTaskItem?: boolean) => boolean;
  onPageScrollKeyDown?: (key: "PageUp" | "PageDown") => void;
  onPageScrollKeyUp?: (key: string) => void;
  onPageScrollRelease?: () => void;
  onCitationSubmitAndSend?: () => boolean;
  /** Saves unsaved citation text into replacedValue when a controlled rewrite replaces the document. */
  onCitationDraftSave?: (replacedValue: string, savedValue: string) => void;
  onPaste: React.ClipboardEventHandler<HTMLElement>;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export type ComposerCitationCommentRequest = {
  previousValue: string;
  value: string;
  citationStart: number;
  sourceAnchor: AssistantCitationSourceAnchor;
  insertedSpaces: CitationInsertedSpaces;
};

type CitationInsertedSpaces = { before: boolean; after: boolean };

type OpenCitationComment = {
  key: string;
  sourceAnchor?: AssistantCitationSourceAnchor;
  removeOnCancel?: CitationInsertedSpaces;
};

const ComposerCitationCommentContext = createContext<{
  openComment: OpenCitationComment | null;
  onOpenChange: (citeKey: string, open: boolean) => void;
  onDraftChange: (citeKey: string, comment: string) => void;
  onSubmitAndSend: () => boolean;
}>({
  openComment: null,
  onOpenChange: () => {},
  onDraftChange: () => {},
  onSubmitAndSend: () => false,
});

const ComposerEmailImagesContext = createContext<ComposerEmailImagesConfig | null>(null);

function ComposerEmailImageNodeView({ node, deleteNode, selected }: NodeViewProps) {
  const gt = useGT();
  const config = use(ComposerEmailImagesContext);
  const attachmentId = String(node.attrs.attachmentId ?? "");
  const alt = String(node.attrs.alt ?? "");
  const resolved = config?.resolveAttachment(attachmentId) ?? null;
  const signedUrl = useScratchAttachmentUrl(
    config?.environmentId ?? ("unavailable" as EnvironmentId),
    resolved?.previewUrl ? null : (resolved?.storageAttachmentId ?? null),
    "inline",
  );
  const url = resolved?.previewUrl ?? signedUrl ?? null;
  const label = alt || resolved?.filename || gt("Inline image");

  return (
    <NodeViewWrapper
      className={cn(
        "group/email-img relative my-2 inline-block max-w-full overflow-hidden rounded-lg border border-border/70 bg-muted/20",
        selected && "ring-2 ring-ring",
      )}
      contentEditable={false}
    >
      {url === null ? (
        <div className="flex h-28 w-44 flex-col items-center justify-center gap-1 px-3 text-xs text-muted-foreground">
          <ImageIcon className="size-4" aria-hidden />
          <span className="max-w-full truncate">{label}</span>
        </div>
      ) : (
        <img
          src={url}
          alt={label}
          decoding="async"
          loading="lazy"
          className="block max-h-56 max-w-full object-contain"
        />
      )}
      {config?.readOnly ? null : (
        <button
          type="button"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (config?.onRemove) {
              config.onRemove(attachmentId);
            } else {
              deleteNode();
            }
          }}
          aria-label={gt("Remove inline image {name}", { name: label })}
          className="absolute top-1.5 right-1.5 rounded-md bg-background/85 p-1 text-muted-foreground opacity-0 backdrop-blur transition-opacity group-hover/email-img:opacity-100 focus:opacity-100 hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      )}
    </NodeViewWrapper>
  );
}

const ComposerEmailImageNodeViewExtension = ComposerEmailImageExtension.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ComposerEmailImageNodeView);
  },
});

const RichComposerSkillsContext = createContext<ReadonlyArray<ServerProviderSkill>>([]);

const SURROUND_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "'": "'",
  '"': '"',
  "“": "”",
  "`": "`",
  "<": ">",
  "«": "»",
  "*": "*",
  _: "_",
};

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

const CHIP_NODE_SELECTION_CLASS_NAME =
  "relative inline-flex min-w-0 max-w-full select-none items-baseline data-[composer-chip-selected]:after:pointer-events-none data-[composer-chip-selected]:after:absolute data-[composer-chip-selected]:after:inset-0 data-[composer-chip-selected]:after:rounded-sm data-[composer-chip-selected]:after:bg-[Highlight] data-[composer-chip-selected]:after:opacity-30 data-[composer-chip-selected]:after:content-['']";

const ComposerSecretExtension = Node.create({
  name: "composer-secret",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { name: { default: "" }, source: { default: "" } };
  },
  renderHTML({ node }) {
    return ["span", {}, node.attrs.source];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSecretNodeView);
  },
});

function ComposerSecretNodeView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SavedSecretChip name={node.attrs.name} />
    </NodeViewWrapper>
  );
}

const ComposerMentionExtension = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      path: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-mention]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-mention": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerMentionNodeView);
  },
});

function ComposerMentionNodeView({ node }: NodeViewProps) {
  const gt = useGT();
  const actions = use(ComposerContextActionsContext);
  const path = (node.attrs.path as string) ?? "";
  const nativeDrag = useNativeFileDrag(actions.environmentId, () =>
    resolvePathLinkTarget(path, actions.cwd ?? ""),
  );
  const chip = (
    <ContextChip
      {...nativeDrag}
      kind={documentChipKindForFileName(path) ?? "mention"}
      dir="ltr"
      render={<button type="button" />}
      onClick={() => actions.openMention(path)}
      aria-label={gt("Preview {path}", { path })}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      <FileTagChipContent
        path={path}
        environmentId={actions.environmentId}
        cwd={actions.cwd}
        label={basenameOfPath(path).normalize("NFC")}
        theme={resolvedThemeFromDocument()}
      />
    </ContextChip>
  );
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <Tooltip>
        <TooltipTrigger render={chip} />
        <TooltipPopup side="top" className="pointer-events-auto">
          <WorkspaceEntryTooltip
            path={path}
            environmentId={actions.environmentId}
            cwd={actions.cwd}
          />
        </TooltipPopup>
      </Tooltip>
    </NodeViewWrapper>
  );
}

const ComposerSkillExtension = Node.create({
  name: "composer-skill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-skill]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-skill": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSkillNodeView);
  },
});

function ComposerModelNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <ModelMentionChip
        environmentId={actions.environmentId}
        instanceId={String(node.attrs.instanceId)}
        model={String(node.attrs.model)}
        source={String(node.attrs.source)}
      />
    </NodeViewWrapper>
  );
}

/** `model:<instance>/<model>` from the `@` menu; `source` is the exact prompt text. */
const ComposerModelExtension = Node.create({
  name: "composer-model",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-model]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-model": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerModelNodeView);
  },
});

/** Chip presentation for `$name`, or null when the provider does not offer it to users. */
function composerSkillMeta(
  skills: ReadonlyArray<ServerProviderSkill>,
  name: string,
): SkillMeta | null {
  const skill = skills.find(
    (candidate) => candidate.name === name && isProviderSkillUserInvocable(candidate),
  );
  if (!skill) return null;
  const shortDescription = skill.shortDescription?.trim();
  return {
    label: formatProviderSkillDisplayName(skill),
    description: shortDescription || skill.description?.trim() || null,
  };
}

function ComposerSkillNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  const skills = use(RichComposerSkillsContext);
  const skillName = (node.attrs.skillName as string) ?? "";
  const skillDescription = (node.attrs.skillDescription as string | null) ?? null;
  const skill = skills.find(
    (candidate) => candidate.name === skillName && isProviderSkillUserInvocable(candidate),
  );
  // The node outlives a provider switch, so its stored label can be another provider's.
  const skillLabel = skill
    ? formatProviderSkillDisplayName(skill)
    : (node.attrs.skillLabel as string) || skillName;
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SkillChipPopover
        label={skillLabel}
        description={skill ? skillPopoverDescription(skill) : skillDescription}
        onViewInstructions={
          skill?.path && actions.environmentId ? () => actions.openMention(skill.path) : undefined
        }
      />
    </NodeViewWrapper>
  );
}

const ComposerCitationExtension = Node.create({
  name: "composer-citation",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-citation]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-citation": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerCitationNodeView);
  },
});

function ComposerCitationNodeView({ node, editor, getPos }: NodeViewProps) {
  const commentContext = use(ComposerCitationCommentContext);
  const citation = node.attrs.citation as AssistantCitation;
  const citeKey = node.attrs.citeKey as string;
  const commentTarget =
    commentContext.openComment?.key === citeKey ? commentContext.openComment : null;

  const nodePos = () => {
    const pos = typeof getPos === "function" ? getPos() : null;
    return typeof pos === "number" ? pos : null;
  };

  const onSaveComment = (comment: string): boolean => {
    if (!editor.isEditable) return false;
    const pos = nodePos();
    if (pos === null) return false;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type.name !== "composer-citation") return false;
    const currentCitation = current.attrs.citation as AssistantCitation;
    const next = withAssistantCitationComment(currentCitation, comment);
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...current.attrs,
      citation: next,
      source: serializeAssistantCitation(next),
    });
    editor.view.dispatch(tr);
    return true;
  };

  const removeOnCancel = commentTarget?.removeOnCancel;
  const onRemove = () => {
    if (!removeOnCancel) return;
    const pos = nodePos();
    if (pos === null) return;
    const { doc } = editor.state;
    const current = doc.nodeAt(pos);
    if (!current) return;
    const end = pos + current.nodeSize;
    const from = removeOnCancel.before && doc.textBetween(pos - 1, pos) === " " ? pos - 1 : pos;
    const to = removeOnCancel.after && doc.textBetween(end, end + 1) === " " ? end + 1 : end;
    // A read-only composer (dictation) can still receive a new citation, so Cancel must undo it.
    const chain = editor.chain();
    (editor.isEditable ? chain.focus() : chain).deleteRange({ from, to }).run();
  };

  const sentRef = useRef(false);
  const onRestoreFocus = () => {
    const sent = sentRef.current;
    sentRef.current = false;
    if (!editor.isEditable) return;
    const pos = nodePos();
    const current = pos === null ? null : editor.state.doc.nodeAt(pos);
    if (pos === null || current?.type.name !== "composer-citation") {
      if (sent) editor.view.focus();
      return;
    }
    // The send's controlled rewrite may still be pending; emitting this caret move would restore the old prompt.
    editor
      .chain()
      .setMeta(SILENT_SELECTION_META, sent)
      .focus(pos + current.nodeSize)
      .run();
  };

  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-citation-chip="true"
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        if (
          !editor.isEditable ||
          event.key !== "Tab" ||
          event.shiftKey ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          !(event.target instanceof HTMLElement) ||
          event.target.dataset.citationCommentTrigger === undefined
        ) {
          return;
        }
        event.preventDefault();
        onRestoreFocus();
      }}
    >
      <AssistantCitationChip
        citation={citation}
        commentEditor={{
          open: commentTarget !== null,
          sourceAnchor: commentTarget?.sourceAnchor,
          onOpenChange: (open) => {
            if (open && !editor.isEditable) return;
            commentContext.onOpenChange(citeKey, open);
          },
          ...(removeOnCancel ? { onCancel: onRemove } : {}),
          onSave: onSaveComment,
          onDraftChange: (comment) => commentContext.onDraftChange(citeKey, comment),
          onSaveAndSend: (comment) => {
            if (!onSaveComment(comment)) return false;
            sentRef.current = commentContext.onSubmitAndSend();
            return true;
          },
          onRestoreFocus,
        }}
      />
    </NodeViewWrapper>
  );
}

export const ComposerContextReferenceExtension = Node.create({
  name: "composer-context-reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-context-reference]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-context-reference": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextReferenceNodeView);
  },
});

function ComposerContextReferenceNodeView({ node, editor, getPos }: NodeViewProps) {
  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        // Paste and drop still add chips while dictation makes the editor read-only; a focused chip removes itself.
        if (
          editor.isEditable ||
          (event.key !== "Backspace" && event.key !== "Delete") ||
          !(event.target instanceof globalThis.Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        const pos = typeof getPos === "function" ? getPos() : null;
        if (typeof pos !== "number") return;
        event.preventDefault();
        editor.commands.deleteRange({ from: pos, to: pos + node.nodeSize });
      }}
    >
      <ComposerContextReferenceChip
        kind={(node.attrs.kind as string) ?? ""}
        contextId={(node.attrs.contextId as string) ?? ""}
        label={(node.attrs.label as string) ?? ""}
      />
    </NodeViewWrapper>
  );
}

/** Wait for a character after '- ' so task markers reach their input rule before becoming bullets. */
function listMarkerInputRule(find: RegExp, listType: "bulletList" | "orderedList"): InputRule {
  return new InputRule({
    find,
    handler: ({ state, range, match, chain }) => {
      const marker = match.groups?.marker ?? "-";
      const space = match.groups?.space ?? " ";
      const carried = match.groups?.carried ?? "";
      // Nested lists would serialize flat, so accept only top-level paragraphs.
      const $from = state.doc.resolve(range.from);
      if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
      const command = chain()
        .deleteRange(range)
        .wrapInList(
          listType,
          listType === "orderedList" ? { start: Number.parseInt(marker, 10) || 1 } : {},
        )
        .updateAttributes("listItem", { marker, space });
      (carried ? command.insertContent(carried) : command).run();
      return undefined;
    },
  });
}

const bulletToTaskInputRule = new InputRule({
  find: /^\[([ xX])\] $/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    const item = $from.node(-1);
    if ($from.parent.type.name !== "paragraph" || item?.type.name !== "listItem") return null;
    if (!["-", "*", "+"].includes((item.attrs as { marker?: string }).marker ?? "")) return null;
    const checked = (match[1] ?? " ").toLowerCase() === "x";
    chain()
      .command(({ tr }) => {
        convertBulletItemToTask(tr, range.from, range.to, checked);
        return true;
      })
      .run();
    return undefined;
  },
});

function taskInputRule(type: NodeType): InputRule {
  const rule = wrappingInputRule({
    find: /^- \[([ xX])\] $/,
    type,
    getAttributes: (match) => ({ checked: match[1]?.toLowerCase() === "x" }),
  });
  return new InputRule({
    find: rule.find,
    handler: (props) =>
      props.state.doc.resolve(props.range.from).depth === 1 ? rule.handler(props) : null,
  });
}

function hasAncestor($pos: ResolvedPos, name: string): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === name) return true;
  }
  return false;
}

const blockquoteInputRule = new InputRule({
  find: /^>(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .wrapIn("blockquote", { prefix: `>${match[1] ?? " "}` })
      .run();
    return undefined;
  },
});

/** Require a space after *** or ___ to preserve bold typing. Lists and quotes cannot serialize rules. */
const horizontalRuleInputRule = new InputRule({
  find: /^(---|\*\*\*|___)\s?$/,
  handler: ({ state, range, match, chain }) => {
    const source = match[0] ?? "---";
    if (!source.startsWith("---") && !/\s$/.test(source)) return null;
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setHorizontalRule()
      .command(({ tr }) => {
        const $pos = tr.selection.$from;
        const index = $pos.index(0) - 1;
        if (index < 0) return true;
        const rulePos = $pos.posAtIndex(index, 0);
        const rule = tr.doc.nodeAt(rulePos);
        if (rule?.type.name === "horizontalRule") {
          tr.setNodeMarkup(rulePos, undefined, { ...rule.attrs, source });
        }
        return true;
      })
      .run();
    return undefined;
  },
});

/** Require a space to preserve PR references; lists and quotes cannot serialize headings. */
const headingInputRule = new InputRule({
  find: /^(#{1,6})(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setNode("heading", { level: match[1]?.length ?? 1, space: match[2] ?? " " })
      .run();
    return undefined;
  },
});

function isInCodeBlock(view: EditorView): boolean {
  return view.state.selection.$from.parent.type.spec.code === true;
}

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composer-chip-range-selection");

/** Highlights chips inside a text selection; their node views draw no native highlight. */
const ComposerChipSelectionExtension = Extension.create({
  name: "composer-chip-range-selection",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: ChipSelectionPluginKey,
        state: {
          init: (_, state) => chipSelectionDecorations(state),
          apply: (tr, old, _, state) =>
            tr.docChanged || tr.selectionSet ? chipSelectionDecorations(state) : old,
        },
        props: {
          decorations: (state) => ChipSelectionPluginKey.getState(state),
          handleDOMEvents: {
            // Chrome's IME skips deleting a range bounded by a user-select: none chip.
            compositionstart: (view) => {
              if (ChipSelectionPluginKey.getState(view.state)?.find().length) {
                view.dispatch(markAsCompositionReplace(view.state.tr.deleteSelection()));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});

function chipSelectionDecorations({ doc, selection }: EditorState): DecorationSet {
  if (selection.empty) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.type.name.startsWith("composer-")) return true;
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, { class: "composer-chip-range-selected" }),
    );
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

type TiptapEditor = NonNullable<ReturnType<typeof useEditor>>;

const SILENT_SELECTION_META = "composerSilentSelection";

const questionAnswerKey = (draftKey: string) => `${draftKey}\u0000answer`;
// A question answer is temporary, and each request starts a fresh one.
const isPersistentDraftKey = (draftKey: string) =>
  draftKey.length > 0 && !draftKey.endsWith("\u0000answer");

function replaceSkillChips(
  editor: TiptapEditor,
  replacements: ReturnType<typeof skillChipReplacements>,
): void {
  const transaction = editor.state.tr.setMeta("addToHistory", false);
  for (const { from, to, node } of replacements) transaction.replaceWith(from, to, node);
  editor.view.dispatch(transaction);
}

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  const restoreFocusRef = useRef(false);
  const { onChange: onPromptChange, literalText = false, inlineTokens = true } = props;
  const literalCursor = literalText || !inlineTokens;
  const [selection, setSelection] = useState<{
    value: string;
    cursor: number;
    expandedCursor: number;
    literalCursor: boolean;
  } | null>(null);
  const onChange: ComposerPromptEditorProps["onChange"] = (
    value,
    cursor,
    expandedCursor,
    ...rest
  ) => {
    setSelection({ value, cursor, expandedCursor, literalCursor });
    onPromptChange(value, cursor, expandedCursor, ...rest);
  };
  const echoedSelection =
    selection?.value === props.value &&
    selection.cursor === props.cursor &&
    selection.literalCursor === literalCursor
      ? selection
      : null;
  // Changing text mode remounts the editor; switching drafts reuses it (see the controlled-value
  // effect). Its collapsed cursor cannot represent a caret inside unknown `$name` text, so retain
  // the exact Markdown offset here.
  return (
    <ComposerPromptEditorTiptapInner
      key={literalText ? "literal" : props.richTextEnabled ? "rich" : "plain"}
      {...props}
      restoreFocusRef={restoreFocusRef}
      cursor={
        echoedSelection
          ? echoedSelection.cursor
          : clampCollapsedComposerCursor(props.value, props.cursor, literalCursor)
      }
      initialExpandedCursor={
        echoedSelection
          ? echoedSelection.expandedCursor
          : expandCollapsedComposerCursor(props.value, props.cursor, literalCursor)
      }
      onChange={onChange}
    />
  );
}

/** Decide grouping in dispatch middleware before the history plugin applies the transaction. */
const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

// Module scope keeps extension identity stable; Tiptap hooks read config through this.
function createComposerExtensions(richText: boolean) {
  return [
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      link: false,
      orderedList: false,
      underline: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
      listKeymap: false,
      undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
      italic: false,
      bold: false,
      strike: false,
      paragraph: false,
    }),
    // Ctrl/Cmd+click would node-select and outline the whole line (Wispr Flow holds Ctrl to dictate).
    Paragraph.extend({ selectable: false }),
    ComposerUndoGroupingExtension,
    ComposerTextDirectionExtension,
    ComposerMentionExtension,
    ComposerSecretExtension,
    ComposerSkillExtension,
    ComposerModelExtension,
    ComposerCitationExtension,
    ComposerContextReferenceExtension,
    ComposerChipSelectionExtension,
    ...(richText
      ? [
          ComposerMarkdownSourceExtension,
          ComposerItalicExtension,
          ComposerBoldExtension,
          ComposerStrikeExtension,
          ComposerCodeExtension,
          ComposerCodeBlockExtension.extend({
            addNodeView() {
              return ReactNodeViewRenderer(ComposerCodeBlockNodeView, {
                // Tiptap shields only the button; header clicks would move ProseMirror's selection.
                stopEvent: ({ event }) =>
                  event.target instanceof Element &&
                  event.target.closest(".chat-markdown-codeblock-header") !== null,
              });
            },
            // Tiptap's fence rule allows unserializable lists/quotes; use top-level Enter instead.
            addInputRules() {
              return [];
            },
          }),
          composerCodeBlockHighlight({
            resolveTheme: () =>
              resolveDiffThemeName(
                document.documentElement.classList.contains("dark") ? "dark" : "light",
              ),
          }),
          ...ComposerBlockExtensions.map((extension) =>
            extension.name === "blockquote"
              ? extension.extend({
                  addInputRules() {
                    return [blockquoteInputRule];
                  },
                })
              : extension.name === "horizontalRule"
                ? extension.extend({
                    addInputRules() {
                      return [horizontalRuleInputRule];
                    },
                  })
                : extension.name === "heading"
                  ? extension.extend({
                      addInputRules() {
                        return [headingInputRule];
                      },
                    })
                  : extension,
          ),
          ...ComposerListExtensions.map((extension) =>
            extension.name === "listItem"
              ? extension
              : extension.extend({
                  addInputRules() {
                    return this.name === "bulletList"
                      ? [
                          listMarkerInputRule(/^(?<marker>[*+])(?<space>\s)$/, "bulletList"),
                          listMarkerInputRule(
                            /^(?<marker>-)(?<space>[ \t]+)(?<carried>[^\s[])$/,
                            "bulletList",
                          ),
                        ]
                      : [listMarkerInputRule(/^(?<marker>\d+[.)])(?<space>\s)$/, "orderedList")];
                  },
                }),
          ),
          ComposerTaskListExtension,
          ComposerTaskItemExtension.extend({
            addInputRules() {
              return [taskInputRule(this.type), bulletToTaskInputRule];
            },
          }),
        ]
      : []),
  ];
}

const RICH_TEXT_EXTENSIONS = createComposerExtensions(true);
const RICH_TEXT_EMAIL_EXTENSIONS = [...RICH_TEXT_EXTENSIONS, ComposerEmailImageNodeViewExtension];
const PLAIN_TEXT_EXTENSIONS = createComposerExtensions(false);

function ComposerPromptEditorTiptapInner(
  props: ComposerPromptEditorProps & {
    initialExpandedCursor: number;
    restoreFocusRef: RefObject<boolean>;
  },
) {
  const {
    value,
    cursor,
    richTextEnabled,
    literalText = false,
    inlineTokens = true,
    emailImages,
    testId = "composer-editor",
    contextRecords,
    buildContextClipboardFragment,
    importContextFragment,
    skills,
    disabled,
    placeholder,
    ariaLabel,
    ariaDescription,
    ariaInvalid,
    suggestionListId,
    activeSuggestionId,
    isPathQueryActive,
    containerClassName,
    className,
    placeholderClassName,
    placeholderSuffix,
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCitationSubmitAndSend,
    onCitationDraftSave,
    onPaste,
    editorRef,
    restoreFocusRef,
  } = props;
  const richText = !literalText && (richTextEnabled ?? false);
  const parseInlineTokens = !literalText && inlineTokens;
  const editorMode: ComposerEditorMode = literalText ? "literal" : richText ? "rich" : "plain";
  const expandEditorCursor = (text: string, position: number) =>
    !parseInlineTokens ? position : expandCollapsedComposerCursor(text, position);

  const latestValueRef = useRef(value);
  // The editor config is built once, so its handlers reach the current callbacks through here.
  const readCallbacks = useStableCallback(() => ({
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    isPathQueryActive,
    importContextFragment,
  }));

  const { environmentId } = use(ComposerContextActionsContext);
  const modelKeys = useAtomValue(modelMentionKeysAtom(environmentId ?? ""));
  // Stable so a skills or models refresh does not rerun the controlled-value effect.
  const skillLabelFor = useStableCallback((name: string) => composerSkillMeta(skills, name));
  const isKnownModel = useStableCallback((instanceId: string, model: string) =>
    modelKeys.has(modelMentionKey(instanceId, model)),
  );

  const initialExpandedCursor = Math.max(0, Math.min(value.length, props.initialExpandedCursor));
  const snapshotRef = useRef({
    value,
    cursor,
    expandedCursor: initialExpandedCursor,
    contextIds: parseInlineTokens ? collectInlineContextIds(value) : [],
  });
  const selectionRangeRef = useRef({ start: initialExpandedCursor, end: initialExpandedCursor });
  const isApplyingControlledUpdateRef = useRef(false);
  const hasAppliedControlledSelectionRef = useRef(false);
  const citationRequestRef = useRef<ComposerCitationCommentRequest | null>(null);
  const [openCitation, setOpenCitation] = useState<OpenCitationComment | null>(null);
  const citationDraftRef = useRef<{ key: string; comment: string } | null>(null);
  const [isEmpty, setIsEmpty] = useState(value.length === 0);
  const draftKey = props.draftKey ?? "";
  const [renderedDraftKey, setRenderedDraftKey] = useState(draftKey);
  if (renderedDraftKey !== draftKey) {
    setRenderedDraftKey(draftKey);
    setOpenCitation(null);
    setIsEmpty(value.length === 0);
  }
  const appliedDraftKeyRef = useRef(draftKey);
  const draftSetAsideRef = useRef<{ key: string; state: EditorState } | null>(null);

  const citationCommentActions = {
    openComment: openCitation,
    onOpenChange: (nodeKey: string, open: boolean) => {
      if (!open && citationDraftRef.current?.key === nodeKey) citationDraftRef.current = null;
      setOpenCitation((current) => {
        if (open) {
          if (current?.key === nodeKey) return current;
          return { key: nodeKey };
        }
        return current?.key === nodeKey ? null : current;
      });
    },
    onDraftChange: (nodeKey: string, comment: string) => {
      citationDraftRef.current = { key: nodeKey, comment };
    },
    onSubmitAndSend: onCitationSubmitAndSend ?? (() => false),
  };

  const handleEditorChange = (updated: TiptapEditor, transaction: Transaction) => {
    const map = serializeEditorDoc(updated.state.doc);
    const contextIds = parseInlineTokens ? [...map.contextIds] : [];
    const { from, to } = updated.state.selection;
    const fromFlat = pmToFlat(map, from);
    const toFlat = pmToFlat(map, to);
    const nextValue = map.value;
    const nextExpandedCursor = Math.max(
      0,
      Math.min(map.value.length, flatToMarkdown(map, fromFlat)),
    );
    const nextSelectionRange = {
      start: Math.min(nextExpandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(nextExpandedCursor, flatToMarkdown(map, toFlat)),
    };
    const previousSelectionRange = selectionRangeRef.current;
    selectionRangeRef.current = nextSelectionRange;
    setIsEmpty(nextValue.length === 0);
    const previousSnapshot = snapshotRef.current;
    const snapshotChanged = !(
      previousSnapshot.value === nextValue &&
      previousSnapshot.expandedCursor === nextExpandedCursor &&
      previousSnapshot.contextIds.length === contextIds.length &&
      previousSnapshot.contextIds.every((id, index) => id === contextIds[index])
    );
    if (isApplyingControlledUpdateRef.current || transaction.getMeta(SILENT_SELECTION_META)) return;
    if (!snapshotChanged) {
      if (didComposerSelectionChangeVisibly(previousSelectionRange, nextSelectionRange)) {
        readCallbacks().onVisibleSelectionChange?.();
      }
      return;
    }
    // Ignore selection-only updates while a controlled rewrite is pending to avoid overwriting the new
    // prompt.
    if (previousSnapshot.value === nextValue && nextValue !== latestValueRef.current) {
      return;
    }
    // Tiptap fires both onUpdate and onSelectionUpdate for one edit; collapse after deduping.
    const nextCursor = collapseExpandedComposerCursor(
      nextValue,
      nextExpandedCursor,
      !parseInlineTokens,
    );
    snapshotRef.current = {
      value: nextValue,
      cursor: nextCursor,
      expandedCursor: nextExpandedCursor,
      contextIds,
    };
    const inCodeBlock = updated.state.selection.$from.parent.type.spec.code === true;
    const suppressTrigger =
      !parseInlineTokens ||
      inCodeBlock ||
      [updated.state.selection.$from.nodeBefore, updated.state.selection.$from.nodeAfter].some(
        (node) => node?.isInline && node.isAtom && !node.isText && node.type.name !== "hardBreak",
      );
    readCallbacks().onChange(
      nextValue,
      nextCursor,
      nextExpandedCursor,
      suppressTrigger,
      contextIds,
      previousSnapshot.value !== nextValue,
      isHistoryTransaction(transaction),
    );
  };

  const editorAttributes = {
    class: cn(
      "composer-tiptap -m-1 block max-h-52 min-h-[calc(2lh+--spacing(2))] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none",
      className,
    ),
    "data-testid": testId,
    "data-composer-rich-text": richText ? "true" : "false",
    role: "textbox",
    "aria-multiline": "true",
    ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
    ...(ariaDescription ? { "aria-description": ariaDescription } : {}),
    ...(ariaInvalid ? { "aria-invalid": "true" } : {}),
    ...(disabled ? { "aria-readonly": "true" } : {}),
    ...(!disabled && suggestionListId
      ? {
          "aria-autocomplete": "list",
          "aria-haspopup": "listbox",
          ...(activeSuggestionId
            ? {
                "aria-controls": suggestionListId,
                "aria-activedescendant": activeSuggestionId,
              }
            : {}),
        }
      : {}),
    "aria-placeholder": placeholder,
  };

  const enableEmailImages = richText && emailImages !== undefined;
  const editor = useEditor(
    {
      extensions: enableEmailImages
        ? RICH_TEXT_EMAIL_EXTENSIONS
        : richText
          ? RICH_TEXT_EXTENSIONS
          : PLAIN_TEXT_EXTENSIONS,
      content: buildDocJson(value, (name) => composerSkillMeta(skills, name), {
        styling: richText,
        literalText,
        inlineTokens: parseInlineTokens,
        isKnownModel: (instanceId, model) => modelKeys.has(modelMentionKey(instanceId, model)),
        enableEmailImages,
      }),
      editable: !disabled,
      editorProps: {
        attributes: editorAttributes,
        handleDOMEvents: {
          // Composer commands keep precedence; otherwise true skips the editor's keymaps without
          // preventDefault, so a bound app command still runs.
          keydown: (_view, event) => {
            if (!isRichTextFormattingShortcut(event)) return false;
            if (readCallbacks().onCommandKeyDown?.(event.key, event)) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            return hasCommandForKeyDown(event);
          },
        },
        handleKeyDown: (view, event) => {
          // In a right-to-left line the start is on the right.
          const backArrow = caretLineDirection(view.state) === "rtl" ? "ArrowRight" : "ArrowLeft";
          const boundary = event.metaKey
            ? event.key === "ArrowLeft" || event.key === "ArrowRight"
              ? "lineboundary"
              : event.key === "ArrowUp" || event.key === "ArrowDown"
                ? "documentboundary"
                : null
            : event.key === "Home" || event.key === "End"
              ? "lineboundary"
              : null;
          if (
            isMacPlatform(navigator.platform) &&
            boundary &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.isComposing
          ) {
            if (
              isThreadNavigationShortcut(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
                context: { editableFocus: true },
              })
            ) {
              return false;
            }
            const selection = window.getSelection();
            if (
              selection?.anchorNode &&
              view.dom.contains(selection.anchorNode) &&
              typeof selection.modify === "function"
            ) {
              event.preventDefault();
              event.stopPropagation();
              const backward =
                event.key === "Home" || event.key === "ArrowUp" || event.key === backArrow;
              selection.modify(
                event.shiftKey ? "extend" : "move",
                backward ? "backward" : "forward",
                boundary,
              );
              if (selection.anchorNode && selection.focusNode) {
                const tr = view.state.tr.setSelection(
                  TextSelection.create(
                    view.state.doc,
                    view.posAtDOM(selection.anchorNode, selection.anchorOffset),
                    view.posAtDOM(selection.focusNode, selection.focusOffset),
                  ),
                );
                // A marker has two caret stops at one document position. Keep
                // the outer stop when native navigation reaches a boundary.
                if (richText && tr.selection.empty) {
                  const { $head } = tr.selection;
                  tr.setStoredMarks((backward ? $head.nodeBefore : $head.nodeAfter)?.marks ?? []);
                }
                view.dispatch(tr.scrollIntoView());
              }
              return true;
            }
          }
          if (
            ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) &&
            !event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.isComposing &&
            view.state.selection.empty
          ) {
            const { $from } = view.state.selection;
            const direction = event.key === "ArrowUp" || event.key === backArrow ? -1 : 1;
            const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
            // At document edges, Up/Down may cross markers without changing position; record the stop to
            // preserve the caret.
            const atDocumentEdge =
              $from.pos ===
              (direction === -1
                ? TextSelection.atStart(view.state.doc).from
                : TextSelection.atEnd(view.state.doc).to);
            // Visit the styled edge's other stop before a chip so the plain stop stays reachable.
            const step =
              horizontal || atDocumentEdge
                ? stepCaretAcrossStyledEdge(view.state, direction)
                : null;
            if (step) {
              event.preventDefault();
              event.stopPropagation();
              view.dispatch(step);
              return true;
            }
            const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
            if (horizontal && adjacent?.type.name.startsWith("composer-")) {
              event.preventDefault();
              event.stopPropagation();
              view.dispatch(
                view.state.tr
                  .setSelection(
                    TextSelection.create(view.state.doc, $from.pos + direction * adjacent.nodeSize),
                  )
                  .scrollIntoView(),
              );
              return true;
            }
          }
          // Native tab order skips citation comment buttons inside the editor.
          if (
            event.key === "Tab" &&
            event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            view.state.selection.empty
          ) {
            const { $from } = view.state.selection;
            const citation = $from.nodeBefore;
            if (citation?.type.name === "composer-citation") {
              const chip = view.nodeDOM($from.pos - citation.nodeSize);
              const commentButton =
                chip instanceof HTMLElement
                  ? chip.querySelector<HTMLElement>("[data-citation-comment-trigger]")
                  : null;
              if (commentButton) {
                event.preventDefault();
                event.stopPropagation();
                commentButton.focus();
                return true;
              }
            }
          }
          if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) {
            event.stopPropagation();
            return true;
          }
          if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            return true;
          }
          if (
            event.key === "Tab" &&
            !event.metaKey &&
            !event.ctrlKey &&
            selectionInOneCodeBlock(view.state)
          ) {
            event.preventDefault();
            event.stopPropagation();
            return indentCodeBlock(view.state, event.shiftKey ? "out" : "in", (tr) =>
              view.dispatch(tr),
            );
          }
          if (
            event.key === "Enter" &&
            richText &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.isComposing
          ) {
            if (selectionInOneCodeBlock(view.state)) {
              event.preventDefault();
              event.stopPropagation();
              const dispatch = (tr: typeof view.state.tr) => view.dispatch(tr.scrollIntoView());
              return (
                exitCodeBlockOnClosingFence(view.state, dispatch) ||
                exitCodeBlockOnTrailingBlankLines(view) ||
                indentedNewlineInCodeBlock(view.state, dispatch) ||
                newlineInCode(view.state, dispatch)
              );
            }
            if (convertCodeFenceOnEnter(view.state, (tr) => view.dispatch(tr))) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
          }
          const handler = readCallbacks().onCommandKeyDown;
          if (event.key === "Enter") {
            const instance = (view.dom as TiptapEditorHTMLElement).editor;
            const isTaskItem = richText && (instance?.isActive("taskItem") ?? false);
            const isListItem = richText && (instance?.isActive("listItem") ?? false);
            const handled = handler?.("Enter", event, isTaskItem || isListItem) ?? false;
            if (handled) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            event.preventDefault();
            if (
              (isTaskItem || isListItem) &&
              instance &&
              splitOrLiftListItem(instance, collapseShownMarkdownSource)
            ) {
              return true;
            }
            if (
              richText &&
              instance &&
              hasAncestor(view.state.selection.$from, "blockquote") &&
              view.state.selection.$from.parent.content.size === 0 &&
              instance.commands.lift("blockquote")
            ) {
              return true;
            }
            // Parse shown Markdown first, or the split leaves each half with one delimiter.
            if (instance) {
              return instance
                .chain()
                .command(collapseShownMarkdownSource)
                .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
                .scrollIntoView()
                .run();
            }
            return splitBlockKeepMarks(view.state, (tr) => {
              view.dispatch(tr.scrollIntoView());
            });
          }
          if (!handler) return false;
          const handled = handler(event.key, event);
          if (handled) {
            event.preventDefault();
            event.stopPropagation();
          }
          return handled;
        },
        handleTextInput: (view, from, to, text) => {
          if (literalText || view.composing || text.length !== 1) return false;
          const closer = SURROUND_CLOSE[text];
          const { selection } = view.state;
          // Compose preedit updates replace a range even without a user selection.
          if (
            !closer ||
            !(selection instanceof TextSelection) ||
            selection.empty ||
            selection.from !== from ||
            selection.to !== to
          ) {
            return false;
          }
          // Do not wrap chips, atoms, or styled text; default replacement preserves marks.
          // Shown Markdown source is plain text, so typed delimiters wrap it.
          let touchesSpecial = false;
          view.state.doc.nodesBetween(from, to, (node) => {
            if (
              (node.isAtom && node.isInline && !node.isText) ||
              (node.isText && node.marks.some((mark) => mark.type.name !== MARKDOWN_SOURCE_MARK))
            ) {
              touchesSpecial = true;
              return false;
            }
            return true;
          });
          if (touchesSpecial) return false;
          const map = serializeEditorDoc(view.state.doc);
          const startMd = flatToMarkdown(map, pmToFlat(map, from));
          const endMd = flatToMarkdown(map, pmToFlat(map, to));
          if (parseInlineTokens && selectionTouchesMentionBoundary(map.value, startMd, endMd))
            return false;
          const markTr = surroundSelectionWithMark(view.state, from, to, text, {
            inlineTokens: parseInlineTokens,
          });
          if (markTr) {
            view.dispatch(markTr);
            return true;
          }
          const tr = view.state.tr.insertText(closer, to).insertText(text, from);
          tr.setSelection(TextSelection.create(tr.doc, from + text.length, to + text.length));
          view.dispatch(tr);
          return true;
        },
        handlePaste: (view, event) => {
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;
          if (
            clipboardData.files.length > 0 &&
            (!parseInlineTokens || !readPastedComposerContext(clipboardData)?.records.length)
          )
            return false;
          const pastedText = readPastedPlainText(clipboardData);
          if (!pastedText) return false;
          event.preventDefault();
          // Paste verbatim inside fences; markdown parsing would split blocks and create unsupported chips.
          if (isInCodeBlock(view)) {
            const { from, to } = view.state.selection;
            view.dispatch(
              markAsClipboardEdit(
                view.state.tr.insertText(pastedText, from, to),
                "paste",
              ).scrollIntoView(),
            );
            return true;
          }
          const collectActiveInlineTokens = (source: string) =>
            parseInlineTokens ? collectComposerPromptInlineTokens(source) : [];
          // Shown Markdown source is parsed when the caret leaves, so paste one line into it as text.
          const sourceType = view.state.schema.marks[MARKDOWN_SOURCE_MARK];
          const { from: pasteFrom, to: pasteTo, $from: $pasteFrom } = view.state.selection;
          if (
            sourceType?.isInSet($pasteFrom.marks()) &&
            !pastedText.includes("\n") &&
            collectActiveInlineTokens(`${pastedText}\n`).length === 0
          ) {
            view.dispatch(
              markAsClipboardEdit(
                view.state.tr.insertText(pastedText, pasteFrom, pasteTo),
                "paste",
              ).scrollIntoView(),
            );
            return true;
          }
          const importFragment = readCallbacks().importContextFragment;
          let text =
            parseInlineTokens && importFragment
              ? importPastedComposerText(clipboardData, importFragment)
              : pastedText;
          const tokens = collectActiveInlineTokens(`${text}\n`);
          const isChip = (token: (typeof tokens)[number] | undefined) =>
            token?.type === "secret" ||
            token?.type === "mention" ||
            (token?.type === "skill" && skillLabelFor(token.value) !== null) ||
            (token?.type === "model" && isKnownModel(token.instanceId, token.model));
          const lastToken = tokens.at(-1);
          if (isChip(lastToken) && lastToken?.end === text.length) {
            text += " ";
          }
          if (isChip(tokens[0]) && tokens[0]?.start === 0) {
            const map = serializeEditorDoc(view.state.doc);
            const offset = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
            if (offset > 0 && !/\s/.test(map.value[offset - 1]!)) text = ` ${text}`;
          }
          const { $from } = view.state.selection;
          const lineBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\uFFFC");
          const literalLength = !parseInlineTokens
            ? 0
            : pastedPathQueryLength(lineBefore, text, readCallbacks().isPathQueryActive?.());
          const editorInstance = (view.dom as TiptapEditorHTMLElement).editor;
          if (editorInstance) {
            const $paste = view.state.selection.$from;
            const nested = ["listItem", "taskItem", "blockquote"].some((name) =>
              hasAncestor($paste, name),
            );
            insertMarkdownParagraphs(
              text,
              skillLabelFor,
              {
                styling: richText,
                blocks: !nested,
                literalText,
                inlineTokens: parseInlineTokens,
                literalLength,
                isKnownModel,
                enableEmailImages,
              },
              (content) => {
                editorInstance
                  .chain()
                  .command(({ tr }) => {
                    markAsClipboardEdit(tr, "paste");
                    return true;
                  })
                  // Pasted chips and lines would split shown Markdown, so parse it first.
                  .command(collapseShownMarkdownSource)
                  .insertContent(content)
                  .command(({ tr }) => {
                    // Move after a pasted rule so the next keystroke cannot replace it; add a trailing line
                    // if needed.
                    const { selection } = tr;
                    if (!(selection instanceof NodeSelection) || !selection.node.isBlock) {
                      return true;
                    }
                    if (!tr.doc.resolve(selection.to).nodeAfter?.isTextblock) {
                      tr.insert(selection.to, tr.doc.type.schema.nodes.paragraph!.create());
                    }
                    tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
                    return true;
                  })
                  .run();
              },
            );
            scrollTiptapCaretIntoView(editorInstance);
          }
          return true;
        },
      },
      onUpdate: ({ editor: updated, transaction }) => {
        // Undo can restore a chip for a skill or model the environment no longer offers.
        if (parseInlineTokens && isHistoryTransaction(transaction)) {
          const stale = skillChipReplacements(
            updated.state.doc,
            skillLabelFor,
            isKnownModel,
          ).filter(({ node }) => node.isText);
          if (stale.length > 0) {
            replaceSkillChips(updated, stale);
            return;
          }
        }
        handleEditorChange(updated, transaction);
      },
      onSelectionUpdate: ({ editor: updated, transaction }) => {
        handleEditorChange(updated, transaction);
      },
    },
    [],
  );

  const resumeEditingFocusRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves native selection focus across temporarily making the editor read-only for dictation
  useEffect(() => {
    if (!editor) return;
    if (disabled && editor.isEditable) resumeEditingFocusRef.current = editor.view.hasFocus();
    editor.setEditable(!disabled);
    if (!resumeEditingFocusRef.current) return;

    const editorDom = editor.view.dom;
    const ownerDocument = editorDom.ownerDocument;
    if (disabled) {
      const cancelFocusRestore = (event: FocusEvent) => {
        if (!event.composedPath().includes(editorDom)) {
          resumeEditingFocusRef.current = false;
        }
      };
      ownerDocument.addEventListener("focusin", cancelFocusRestore, true);
      return () => ownerDocument.removeEventListener("focusin", cancelFocusRestore, true);
    }

    resumeEditingFocusRef.current = false;
    if (
      ownerDocument.activeElement === ownerDocument.body ||
      ownerDocument.activeElement === editorDom
    ) {
      editor.view.focus();
    }
  }, [disabled, editor]);

  // Push attributes before layout measurements; Tiptap updates them later in a passive effect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes DOM attributes into the ProseMirror view before layout measurements read them
  useLayoutEffect(() => {
    if (!editor?.isInitialized) return;
    editor.view.setProps({ attributes: editorAttributes });
  }, [editor, editorAttributes]);

  const readSnapshot = () => {
    const snapshot = snapshotRef.current;
    if (!editor) return snapshot;
    const map = serializeEditorDoc(editor.state.doc);
    const { from, to } = editor.state.selection;
    const fromFlat = pmToFlat(map, from);
    const expandedCursor = Math.max(0, Math.min(map.value.length, flatToMarkdown(map, fromFlat)));
    const next: typeof snapshot = {
      value: map.value,
      cursor: collapseExpandedComposerCursor(map.value, expandedCursor, !parseInlineTokens),
      expandedCursor,
      contextIds: parseInlineTokens ? [...map.contextIds] : [],
    };
    const toFlat = pmToFlat(map, to);
    selectionRangeRef.current = {
      start: Math.min(next.expandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(next.expandedCursor, flatToMarkdown(map, toFlat)),
    };
    snapshotRef.current = next;
    return next;
  };

  // Save citation drafts before controlled rewrites unmount their node views.
  const saveCitationDraft = useEffectEvent(
    (
      current: TiptapEditor,
      replaced: string,
      applyMode: "none" | "state" | "view" = "none",
    ): EditorState => {
      const draft = citationDraftRef.current;
      citationDraftRef.current = null;
      if (!draft || !onCitationDraftSave) return current.state;
      const [target] = findChildren(
        current.state.doc,
        (node) => node.type.name === "composer-citation" && node.attrs.citeKey === draft.key,
      );
      if (!target) return current.state;
      const { node, pos } = target;
      const citation = node.attrs.citation as AssistantCitation;
      const dismissal = resolveAssistantCitationCommentDismissal({
        reason: "none",
        draft: draft.comment,
        savedComment: citation.comment,
      });
      if (dismissal.kind !== "commit") return current.state;
      const next = withAssistantCitationComment(citation, dismissal.comment);
      const tr = current.state.tr
        .setNodeMarkup(pos, undefined, {
          ...node.attrs,
          citation: next,
          source: serializeAssistantCitation(next),
        })
        .setMeta("addToHistory", false);
      const nextState = applyMode === "state" ? current.state.apply(tr) : current.state;
      if (applyMode === "view") current.view.dispatch(tr);
      onCitationDraftSave(replaced, serializeEditorDoc(tr.doc).value);
      return applyMode === "view" ? current.state : nextState;
    },
  );

  // The one place the controlled value reaches the editor. Imperative handlers compare against
  // the committed value, so it is recorded here even before the editor exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the controlled value and cursor into the Tiptap document before paint
  useLayoutEffect(() => {
    latestValueRef.current = value;
    if (!editor) return;
    // Switching threads swaps the draft in this same editor, which is far cheaper than rebuilding
    // it. Caching each draft's EditorState keeps undo isolated per thread while preserving it
    // when returning to a thread.
    const previousDraftKey = appliedDraftKeyRef.current;
    const draftChanged = previousDraftKey !== draftKey;
    appliedDraftKeyRef.current = draftKey;
    const initialSelection = !hasAppliedControlledSelectionRef.current || draftChanged;
    hasAppliedControlledSelectionRef.current = true;
    const previousSnapshot = snapshotRef.current;
    if (
      !initialSelection &&
      previousSnapshot.value === value &&
      previousSnapshot.cursor === cursor
    ) {
      return;
    }
    const normalizedExpandedCursor = initialSelection
      ? initialExpandedCursor
      : expandEditorCursor(value, cursor);
    snapshotRef.current = {
      value,
      cursor,
      expandedCursor: normalizedExpandedCursor,
      contextIds: collectInlineContextIds(value),
    };
    selectionRangeRef.current = {
      start: normalizedExpandedCursor,
      end: normalizedExpandedCursor,
    };
    setIsEmpty(value.length === 0);
    const rootElement = editor.view.dom;
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);
    if (!initialSelection && previousSnapshot.value === value && !isFocused) return;

    const restoreSavedDraftState = (localSetAside: { key: string; state: EditorState } | null) => {
      if (isPersistentDraftKey(draftKey)) {
        return restoreComposerDraftEditorState({
          draftKey,
          mode: editorMode,
          expectedValue: value,
          serialize: (state) => serializeEditorDoc(state.doc).value,
          targetSchema: editor.schema,
          targetPlugins: editor.state.plugins,
        });
      }
      if (
        localSetAside?.key === draftKey &&
        serializeEditorDoc(localSetAside.state.doc).value === value
      ) {
        return localSetAside.state.reconfigure({ plugins: editor.state.plugins });
      }
      return null;
    };

    const applyRestoredHistoryState = (restoredState: EditorState) => {
      editor.view.updateState(restoredState);
      // Edits from another draft or answer were grouped last, so the next edit starts its own step.
      editor.view.dispatch(closeHistory(editor.state.tr));
      const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
      if (replacements.length > 0) replaceSkillChips(editor, replacements);
    };

    isApplyingControlledUpdateRef.current = true;
    const pendingCitation =
      !draftChanged && citationRequestRef.current?.value === value
        ? citationRequestRef.current
        : null;
    if (draftChanged) {
      const localSetAside = draftSetAsideRef.current;
      draftSetAsideRef.current = null;
      citationRequestRef.current = null;
      const keepsLocalSetAside =
        !isPersistentDraftKey(previousDraftKey) && draftKey === questionAnswerKey(previousDraftKey);
      const outgoingState = saveCitationDraft(
        editor,
        previousSnapshot.value,
        isPersistentDraftKey(previousDraftKey) || keepsLocalSetAside ? "state" : "none",
      );
      if (isPersistentDraftKey(previousDraftKey)) {
        saveComposerDraftEditorState(previousDraftKey, outgoingState, editorMode);
      } else if (keepsLocalSetAside) {
        draftSetAsideRef.current = { key: previousDraftKey, state: outgoingState };
      }
      const restoredState = restoreSavedDraftState(localSetAside);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else {
        editor.view.updateState(
          EditorState.create({
            doc: editor.schema.nodeFromJSON(
              buildDocJson(value, skillLabelFor, {
                styling: richText,
                literalText,
                inlineTokens: parseInlineTokens,
                isKnownModel,
                enableEmailImages,
              }),
            ),
            plugins: editor.state.plugins,
          }),
        );
      }
    } else if (initialSelection) {
      const restoredState = restoreSavedDraftState(null);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else if (value.length > 0) {
        // Hydrate initial drafts here instead of passing content to useEditor, which would rebuild doc JSON on every render.
        editor.view.updateState(
          EditorState.create({
            doc: editor.schema.nodeFromJSON(
              buildDocJson(value, skillLabelFor, {
                styling: richText,
                literalText,
                inlineTokens: parseInlineTokens,
                isKnownModel,
                enableEmailImages,
              }),
            ),
            plugins: editor.state.plugins,
          }),
        );
      }
    } else if (previousSnapshot.value !== value) {
      saveCitationDraft(editor, previousSnapshot.value);
      editor.commands.setContent(
        buildDocJson(value, skillLabelFor, {
          styling: richText,
          literalText,
          inlineTokens: parseInlineTokens,
          isKnownModel,
          enableEmailImages,
        }),
        {
          emitUpdate: false,
        },
      );
    }
    selectMarkdownOffset(editor, value, normalizedExpandedCursor);
    const map = serializeEditorDoc(editor.state.doc);
    if (isFocused) scrollTiptapCaretIntoView(editor);
    // A redraw later in this commit drops the editor's scroll offset, so reveal on the next frame.
    else if (initialSelection) {
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) revealCaretInEditor(editor);
      });
    }
    if (pendingCitation) {
      citationRequestRef.current = null;
      const target = map.runs.find(
        (run) =>
          run.kind === "token" &&
          run.nodeName === "composer-citation" &&
          run.mdStart === pendingCitation.citationStart,
      );
      if (target) {
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        if (citeKey) {
          setOpenCitation({
            key: citeKey,
            sourceAnchor: pendingCitation.sourceAnchor,
            removeOnCancel: pendingCitation.insertedSpaces,
          });
        }
      }
    }
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    cursor,
    draftKey,
    editor,
    enableEmailImages,
    editorMode,
    expandEditorCursor,
    initialExpandedCursor,
    literalText,
    parseInlineTokens,
    richText,
    skillLabelFor,
    isKnownModel,
    value,
  ]);

  const saveOutgoingDraftOnUnmount = useEffectEvent((current: TiptapEditor) => {
    const outgoingKey = appliedDraftKeyRef.current;
    const outgoingState = saveCitationDraft(
      current,
      snapshotRef.current.value,
      isPersistentDraftKey(outgoingKey) ? "state" : "none",
    );
    if (isPersistentDraftKey(outgoingKey)) {
      saveComposerDraftEditorState(outgoingKey, outgoingState, editorMode);
    }
  });

  // Moving between a new-thread draft and a thread remounts the composer, so preserve both an
  // open citation comment and the outgoing draft's undo history before this editor goes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves open citation text and undo history for the outgoing draft when the editor unmounts
  useLayoutEffect(
    () => () => {
      if (editor && !editor.isDestroyed) {
        saveOutgoingDraftOnUnmount(editor);
      }
    },
    [editor],
  );

  // Reconcile loaded or switched provider skills and models without rebuilding citation node views.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces skill and model chip nodes in the Tiptap document when the provider skill or model list loads or changes
  useEffect(() => {
    if (!editor || !parseInlineTokens) return;
    const replacements = skillChipReplacements(
      editor.state.doc,
      (name) => composerSkillMeta(skills, name),
      (instanceId, model) => modelKeys.has(modelMentionKey(instanceId, model)),
    );
    if (replacements.length > 0) replaceSkillChips(editor, replacements);
  }, [editor, parseInlineTokens, modelKeys, skills]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the mounted editor's visible text anchored while its DOM width changes
  useLayoutEffect(() => {
    if (editor) return preserveReadingPosition(editor.view.dom);
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores ProseMirror focus and caret scroll when the keyed editor remounts, capturing focus on teardown
  useLayoutEffect(() => {
    if (!editor) return;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      editor.view.focus();
      scrollTiptapCaretIntoView(editor);
    }
    return () => {
      // Capture focus before the keyed editor's DOM is removed.
      restoreFocusRef.current = editor.view.hasFocus();
    };
  }, [editor, restoreFocusRef]);

  const focusAt = (nextCursor: number, exactExpandedCursor?: number) => {
    if (!editor) return;
    // view.focus() writes selection immediately; bare DOM focus waits 20ms and can misplace fast dictation.
    editor.view.focus();
    if (snapshotRef.current.value !== latestValueRef.current) return;
    const boundedCursor = clampCollapsedComposerCursor(
      snapshotRef.current.value,
      nextCursor,
      !parseInlineTokens,
    );
    const expandedCursor =
      exactExpandedCursor ?? expandEditorCursor(snapshotRef.current.value, boundedCursor);
    selectMarkdownOffset(editor, snapshotRef.current.value, expandedCursor);
    scrollTiptapCaretIntoView(editor);
    if (boundedCursor === snapshotRef.current.cursor) return;
    snapshotRef.current = {
      value: snapshotRef.current.value,
      cursor: boundedCursor,
      expandedCursor,
      contextIds: snapshotRef.current.contextIds,
    };
    selectionRangeRef.current = {
      start: snapshotRef.current.expandedCursor,
      end: snapshotRef.current.expandedCursor,
    };
    readCallbacks().onChange(
      snapshotRef.current.value,
      boundedCursor,
      snapshotRef.current.expandedCursor,
      !parseInlineTokens,
      snapshotRef.current.contextIds,
      false,
    );
  };

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => {
        // The collapsed cursor cannot say where inside `$name` text a caret
        // sits, so restoring the caret passes along its exact offset.
        focusAt(snapshotRef.current.cursor, snapshotRef.current.expandedCursor);
      },
      focusAt: (cursor) => focusAt(cursor),
      focusAtEnd: () => {
        focusAt(
          !parseInlineTokens
            ? snapshotRef.current.value.length
            : collapseExpandedComposerCursor(
                snapshotRef.current.value,
                snapshotRef.current.value.length,
              ),
        );
      },
      readSelectionRange: () => {
        readSnapshot();
        return selectionRangeRef.current;
      },
      captureAttachmentInsertion: () =>
        editor ? captureComposerAttachmentInsertion(editor) : undefined,
      requestCitationComment: (request) => {
        citationRequestRef.current = request;
        if (!editor) return;
        const map = serializeEditorDoc(editor.state.doc);
        if (map.value !== request.value) return;
        const target = map.runs.find(
          (run) =>
            run.kind === "token" &&
            run.nodeName === "composer-citation" &&
            run.mdStart === request.citationStart,
        );
        if (!target) return;
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        if (citeKey) {
          citationRequestRef.current = null;
          setOpenCitation({
            key: citeKey,
            sourceAnchor: request.sourceAnchor,
            removeOnCancel: request.insertedSpaces,
          });
        }
      },
      readSnapshot,
      isCaretOnVisualEdge: (edge) => {
        const snapshot = readSnapshot();
        if (snapshot.value.length === 0) return true;
        const beforeCaret = snapshot.value.slice(0, snapshot.expandedCursor);
        const afterCaret = snapshot.value.slice(snapshot.expandedCursor);
        if (edge === "start" ? beforeCaret.includes("\n") : afterCaret.includes("\n")) {
          return false;
        }
        const rootElement = editor?.view.dom;
        const selection = window.getSelection();
        if (
          !rootElement ||
          !selection ||
          !selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !selection.anchorNode ||
          !rootElement.contains(selection.anchorNode)
        ) {
          return false;
        }
        const caretRect = caretLineRect(selection.getRangeAt(0), edge);
        if (!caretRect) return false;
        const edgeElement =
          edge === "start" ? rootElement.firstElementChild : rootElement.lastElementChild;
        const edgeRect = (edgeElement ?? rootElement).getBoundingClientRect();
        const threshold = caretRect.height / 2;
        return edge === "start"
          ? caretRect.top - edgeRect.top < threshold
          : edgeRect.bottom - caretRect.bottom < threshold;
      },
    }),
    [editor, focusAt, parseInlineTokens, readSnapshot],
  );

  const handleCopyCut = (event: React.ClipboardEvent, cut: boolean) => {
    const build = buildContextClipboardFragment;
    if (!editor || (cut && !editor.isEditable)) return;
    const clipboardData = event.clipboardData;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    const text = serializeSelection(editor.state.doc, from, to);
    const contextIds = parseInlineTokens ? Array.from(new Set(collectInlineContextIds(text))) : [];
    const fragment = contextIds.length > 0 ? build?.(contextIds) : null;
    event.preventDefault();
    clipboardData.setData("text/plain", text);
    if (fragment) {
      clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
      clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
    }
    if (cut) {
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          markAsClipboardEdit(tr, "cut");
          return true;
        })
        .deleteSelection()
        .run();
    }
  };

  return (
    <RichComposerSkillsContext value={skills}>
      <ComposerContextRecordsContext value={contextRecords}>
        <ComposerCitationCommentContext value={citationCommentActions}>
          <ComposerEmailImagesContext value={emailImages ?? null}>
            <div
              className={cn(
                "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
                containerClassName,
              )}
            >
              <EditorContent
                editor={editor}
                className="col-start-1 row-start-1"
                onKeyDown={(event) => {
                  if (
                    event.key === "Control" ||
                    event.key === "Meta" ||
                    event.key === "Alt" ||
                    event.key === "Shift"
                  ) {
                    onPageScrollRelease?.();
                  }
                  if (event.key !== "PageUp" && event.key !== "PageDown") return;
                  const target = event.currentTarget.querySelector(
                    '[data-testid="composer-editor"]',
                  ) as HTMLElement | null;
                  if (!target) return;
                  const pageScrollKey = getTimelinePageScrollKey({
                    altKey: event.altKey,
                    clientHeight: target.clientHeight,
                    ctrlKey: event.ctrlKey,
                    defaultPrevented: event.defaultPrevented,
                    isComposing: event.nativeEvent.isComposing,
                    key: event.key,
                    keyCode: event.keyCode,
                    metaKey: event.metaKey,
                    scrollHeight: target.scrollHeight,
                    scrollTop: target.scrollTop,
                    shiftKey: event.shiftKey,
                  });
                  if (!pageScrollKey) {
                    onPageScrollRelease?.();
                    return;
                  }
                  if (!onPageScrollKeyDown) return;
                  event.preventDefault();
                  onPageScrollKeyDown(pageScrollKey);
                }}
                onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
                onBlur={onPageScrollRelease}
                onPasteCapture={onPaste}
                onCopyCapture={(event) => handleCopyCut(event, false)}
                onCutCapture={(event) => handleCopyCut(event, true)}
              />
              {isEmpty && contextRecords.size === 0 && placeholder ? (
                <div
                  className={cn(
                    "pointer-events-none relative col-start-1 row-start-1 leading-relaxed text-placeholder",
                    placeholderClassName,
                  )}
                >
                  {placeholder}
                  {placeholderSuffix}
                </div>
              ) : null}
            </div>
          </ComposerEmailImagesContext>
        </ComposerCitationCommentContext>
      </ComposerContextRecordsContext>
    </RichComposerSkillsContext>
  );
}

/** Split newlines into paragraphs; trailing hard breaks render no visible line. */
function insertMarkdownParagraphs(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options: {
    styling: boolean;
    blocks?: boolean;
    literalText?: boolean;
    inlineTokens?: boolean;
    literalLength?: number;
    isKnownModel?: IsKnownModel;
    enableEmailImages?: boolean;
  },
  insertContent: (content: JSONContent[] | JSONContent) => void,
): void {
  const blocks = buildTiptapContent(value, skillLabelFor, options);
  if (blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inline = (blocks[0]?.content ?? []) as JSONContent[];
    if (inline.length === 0) return;
    insertContent(inline);
    return;
  }
  insertContent(blocks as JSONContent[]);
}

/** Placing the caret can show Markdown markers, so place it again in the shown source. */
function selectMarkdownOffset(editor: TiptapEditor, source: string, offset: number): void {
  for (let pass = 0; pass < 2; pass += 1) {
    const map = serializeEditorDoc(editor.state.doc);
    const pos = flatToPm(
      map,
      markdownToFlat(map, serializedMarkdownOffset(source, map.value, offset)),
    );
    const clampedPos = Math.max(0, Math.min(pos, editor.state.doc.content.size));
    const resolved = editor.state.doc.resolve(clampedPos);
    const { selection } = editor.state;
    if (!resolved.parent.inlineContent) {
      const near = Selection.near(resolved, 1);
      if (pass > 0 && selection.from === near.from && selection.to === near.to) return;
      editor.view.dispatch(editor.state.tr.setSelection(near));
      continue;
    }
    if (pass > 0 && selection.empty && selection.from === clampedPos) return;
    editor.commands.setTextSelection(clampedPos);
  }
}

/** Native scrolling follows only real input; explicitly reveal programmatically placed carets. */
function scrollTiptapCaretIntoView(editor: TiptapEditor): void {
  editor.view.dispatch(editor.state.tr.scrollIntoView());
}

/** Scrolls only the editor's own box: a mounting composer must not move the timeline or page. */
function revealCaretInEditor(editor: TiptapEditor): void {
  const scroller = editor.view.dom;
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  const box = scroller.getBoundingClientRect();
  // Padding can be reserved for controls drawn over the box, such as mobile pending-answer actions.
  const style = getComputedStyle(scroller);
  const bottom = box.bottom - parseFloat(style.paddingBottom);
  const top = box.top + parseFloat(style.paddingTop);
  if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
  else if (caret.top < top) scroller.scrollTop -= top - caret.top;
}

function caretLineRect(range: Range, edge: "start" | "end"): DOMRect | null {
  const collapsedRects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
  const collapsedRect = edge === "start" ? collapsedRects.at(-1) : collapsedRects[0];
  if (collapsedRect) return collapsedRect;

  const container = range.startContainer;
  if (container.nodeType === 3) {
    const textNode = container as Text;
    if (textNode.data.length === 0) return null;
    const probeStart = Math.max(
      0,
      Math.min(
        edge === "start" ? range.startOffset : range.startOffset - 1,
        textNode.data.length - 1,
      ),
    );
    const probeRange = document.createRange();
    probeRange.setStart(textNode, probeStart);
    probeRange.setEnd(textNode, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
    const boundingRect = probeRange.getBoundingClientRect();
    return boundingRect.height > 0 ? boundingRect : null;
  }

  if (!(container instanceof HTMLElement)) return null;
  const neighbour =
    container.childNodes[Math.max(0, range.startOffset - 1)] ??
    container.childNodes[range.startOffset];
  if (neighbour instanceof HTMLElement) {
    const neighbourRect = neighbour.getBoundingClientRect();
    if (neighbourRect.height > 0) return neighbourRect;
  } else if (neighbour instanceof Text && neighbour.data.length > 0) {
    const isBeforeCaret = neighbour === container.childNodes[range.startOffset - 1];
    const probeStart = isBeforeCaret ? neighbour.data.length - 1 : 0;
    const probeRange = document.createRange();
    probeRange.setStart(neighbour, probeStart);
    probeRange.setEnd(neighbour, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
  }
  const containerRect = container.getBoundingClientRect();
  return containerRect.height > 0 ? containerRect : null;
}
