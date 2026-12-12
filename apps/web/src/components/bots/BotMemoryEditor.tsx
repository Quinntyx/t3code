import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useGT } from "gt-react";
import {
  BoldIcon,
  CodeIcon,
  Heading2Icon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  QuoteIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";

import { ComposerMarkdownSourceExtension } from "~/composer-markdown-source";
import {
  ComposerBlockExtensions,
  ComposerBoldExtension,
  ComposerCodeBlockExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerListExtensions,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  buildDocJson,
  serializeEditorDoc,
} from "~/composer-rich-text-doc";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";

function ToolbarButton(props: {
  readonly label: string;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
      className={cn(
        "flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40",
        props.active && "border-border/70 bg-accent text-foreground",
      )}
    >
      {props.children}
    </button>
  );
}

const TOOLBAR_IDLE = {
  heading: false,
  bold: false,
  italic: false,
  code: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
} as const;

function contentForMemoryMarkdown(markdown: string) {
  return buildDocJson(markdown, () => null, { inlineAtoms: false });
}

export interface BotMemoryEditorProps {
  readonly value: string;
  readonly disabled?: boolean | undefined;
  readonly onChange: (markdown: string) => void;
  readonly className?: string | undefined;
}

export function BotMemoryEditor({
  value,
  disabled = false,
  onChange,
  className,
}: BotMemoryEditorProps) {
  const gt = useGT();
  const appliedRef = useRef(value);
  const hydratedRef = useRef(false);
  const commit = useStableCallback(onChange);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bulletList: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        listItem: false,
        orderedList: false,
        code: false,
        italic: false,
        bold: false,
        strike: false,
        underline: false,
        link: false,
        dropcursor: false,
        gapcursor: false,
        trailingNode: false,
        listKeymap: false,
      }),
      ComposerMarkdownSourceExtension,
      ComposerItalicExtension,
      ComposerBoldExtension,
      ComposerStrikeExtension,
      ComposerCodeExtension,
      ComposerCodeBlockExtension,
      ...ComposerListExtensions,
      ComposerTaskListExtension,
      ComposerTaskItemExtension,
      ...ComposerBlockExtensions,
    ],
    content: contentForMemoryMarkdown(value),
    editable: !disabled,
    editorProps: {
      attributes: {
        class:
          "composer-tiptap min-h-[380px] px-3.5 py-3 text-sm leading-relaxed text-foreground focus:outline-none",
      },
    },
    onCreate: () => {
      hydratedRef.current = true;
    },
    onUpdate: ({ editor: instance }) => {
      // The first render's content is the parent's value; only real edits may re-serialize it.
      if (instance.isDestroyed || !hydratedRef.current) return;
      const markdown = serializeEditorDoc(instance.state.doc).value;
      appliedRef.current = markdown;
      commit(markdown);
    },
  });

  // External edits (revert, bot switch) replace the canvas; the editor keeps its own state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- markdown prop changes outside typing
  useEffect(() => {
    if (!editor || value === appliedRef.current) return;
    appliedRef.current = value;
    editor.commands.setContent(contentForMemoryMarkdown(value), { emitUpdate: false });
  }, [editor, value]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disabled prop drives the ProseMirror editable flag
  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);

  const toolbar = useEditorState({
    editor,
    selector: ({ editor: instance }) =>
      instance === null
        ? TOOLBAR_IDLE
        : {
            heading: instance.isActive("heading", { level: 2 }),
            bold: instance.isActive("bold"),
            italic: instance.isActive("italic"),
            code: instance.isActive("code"),
            bulletList: instance.isActive("bulletList"),
            orderedList: instance.isActive("orderedList"),
            blockquote: instance.isActive("blockquote"),
          },
  });
  const active = toolbar ?? TOOLBAR_IDLE;
  const available = editor !== null && !disabled;

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border bg-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-muted/40 px-2 py-1.5">
        <ToolbarButton
          label={gt("Heading")}
          active={active.heading}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          <Heading2Icon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={gt("Bold")}
          active={active.bold}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleBold().run()}
        >
          <BoldIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={gt("Italic")}
          active={active.italic}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
        >
          <ItalicIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={gt("Inline code")}
          active={active.code}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleCode().run()}
        >
          <CodeIcon className="size-4" />
        </ToolbarButton>
        <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border/70" />
        <ToolbarButton
          label={gt("Bullet list")}
          active={active.bulletList}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
        >
          <ListIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={gt("Numbered list")}
          active={active.orderedList}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
        >
          <ListOrderedIcon className="size-4" />
        </ToolbarButton>
        <ToolbarButton
          label={gt("Quote")}
          active={active.blockquote}
          disabled={!available}
          onClick={() => editor?.chain().focus().toggleBlockquote().run()}
        >
          <QuoteIcon className="size-4" />
        </ToolbarButton>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <EditorContent editor={editor} className="min-h-[380px]" />
      </div>
    </div>
  );
}
