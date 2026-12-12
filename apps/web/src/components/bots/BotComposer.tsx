import type { Bot, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { JSONContent } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useGT } from "gt-react";
import { AtSignIcon, SendHorizontalIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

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
  serializeEditorDoc,
} from "~/composer-rich-text-doc";
import { useStableCallback } from "../../hooks/useStableCallback";
import { buildPeerThreadSeedInput } from "../../lib/threadContextAttachment";
import { cn } from "../../lib/utils";
import { useThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerContextReferenceExtension } from "../ComposerPromptEditorTiptap";
import { threadContextDropTargetProps, useThreadContextDrop } from "../chat/threadContextDrag";
import {
  type ActiveMentionQuery,
  detectActiveMentionQuery,
  detectActiveThreadMentionQuery,
} from "./bots.logic";

function filterMentionCandidates(
  bots: ReadonlyArray<Bot>,
  query: ActiveMentionQuery | null,
): ReadonlyArray<Bot> {
  if (!query) return [];
  return bots
    .filter((bot) => !bot.archived)
    .filter(
      (bot) =>
        bot.handle.toLowerCase().includes(query.query) ||
        bot.name.toLowerCase().includes(query.query),
    )
    .slice(0, 6);
}

const THREAD_MENTION_LIMIT = 6;
/** A peer seed only has to beat the send; an offline machine must not hang the composer. */
const THREAD_SEED_WAIT_MS = 2_500;
const THREAD_LINK_TARGET = /\]\(\/([^/\s)]+)\/([^/\s)]+)\)/g;

function sameMentionQuery(
  left: ActiveMentionQuery | null,
  right: ActiveMentionQuery | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.startIndex === right.startIndex &&
    left.endIndex === right.endIndex &&
    left.query === right.query
  );
}

interface ThreadMentionCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
}

function filterThreadCandidates(
  threads: ReadonlyArray<ThreadMentionCandidate>,
  query: ActiveMentionQuery | null,
): ReadonlyArray<ThreadMentionCandidate> {
  if (!query) return [];
  const needle = query.query.trim();
  return threads
    .filter(
      (thread) =>
        needle.length === 0 ||
        thread.title.toLowerCase().includes(needle) ||
        thread.id.toLowerCase().includes(needle),
    )
    .slice(0, THREAD_MENTION_LIMIT);
}

function threadMentionLabel(thread: ThreadMentionCandidate): string {
  return (thread.title.trim() || thread.id).replaceAll("[", "(").replaceAll("]", ")");
}

function threadMentionHref(thread: ThreadMentionCandidate): string {
  return `/${thread.environmentId}/${thread.id}`;
}

function threadMentionAttrs(thread: ThreadMentionCandidate) {
  const label = threadMentionLabel(thread);
  return {
    kind: "thread",
    contextId: `${thread.environmentId}/${thread.id}`,
    label,
    source: `[${label}](${threadMentionHref(thread)})`,
  };
}

/** A `%` mention or thread drop inserts a `composer-context-reference` atom that serializes to Markdown. */
function threadMentionContent(thread: ThreadMentionCandidate): ReadonlyArray<JSONContent> {
  return [
    {
      type: "composer-context-reference",
      attrs: threadMentionAttrs(thread),
    },
    { type: "text", text: " " },
  ];
}

/** Thread refs a message carries, as `\0`-joined `environmentId`/`threadId` cache keys. */
function pendingThreadSeedKeys(markdown: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const match of markdown.matchAll(THREAD_LINK_TARGET)) {
    keys.add(`${match[1]}\u0000${match[2]}`);
  }
  return keys;
}

export interface BotComposerProps {
  readonly environmentId: EnvironmentId;
  /** Identifies the DM or channel whose draft this composer holds. */
  readonly conversationKey: string;
  readonly disabled: boolean;
  readonly placeholder: string;
  /** Bots offered by the `@` popup, member bots first. */
  readonly mentionBots: ReadonlyArray<Bot>;
  readonly enableMentions: boolean;
  readonly hint: ReactNode;
  readonly statusLabel: string | null;
  readonly statusAnimated: boolean;
  readonly statusDurationMs: number;
  /** Resolves true when the message was accepted, so the editor keeps a failed draft. */
  readonly onSend: (markdown: string) => Promise<boolean>;
}

export function BotComposer({
  environmentId,
  conversationKey,
  disabled,
  placeholder,
  mentionBots,
  enableMentions,
  hint,
  statusLabel,
  statusAnimated,
  statusDurationMs,
  onSend,
}: BotComposerProps) {
  const gt = useGT();
  const [sending, setSending] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<ActiveMentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [threadQuery, setThreadQuery] = useState<ActiveMentionQuery | null>(null);
  const [threadIndex, setThreadIndex] = useState(0);
  const dropTargetRef = useRef<HTMLDivElement | null>(null);
  const warmPeerThread = useAtomCommand(serverEnvironment.warmPeerThread, {
    reportFailure: false,
  });
  const seedPeerThread = useAtomCommand(serverEnvironment.seedPeerThread, {
    reportFailure: false,
  });
  const loadThreadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const threads = useThreadShells();
  const { environments } = useEnvironments();

  // Tiptap captures editor props once, so key handling reads the latest send path through refs.
  const mentionIndexRef = useRef(0);
  const threadIndexRef = useRef(0);
  // Mirrors the menu state so the key handler acts on the menu the user can actually see.
  const mentionQueryRef = useRef<ActiveMentionQuery | null>(null);
  const threadQueryRef = useRef<ActiveMentionQuery | null>(null);
  const pendingHydrationsRef = useRef<Map<string, Promise<void>>>(new Map());
  const commit = useStableCallback(async (markdown: string, clear: () => void) => {
    if (disabled || sending || markdown.length === 0) return;
    setSending(true);
    let sent = false;
    try {
      // A `%` mention or drag-drop seeds the thread on the bot's machine; the server resolves the
      // reference from that seed, so wait for in-flight work while the composer shows "sending".
      const pending = [...pendingThreadSeedKeys(markdown)]
        .map((key) => pendingHydrationsRef.current.get(key))
        .filter((promise): promise is Promise<void> => promise !== undefined);
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            window.setTimeout(resolve, THREAD_SEED_WAIT_MS);
          }),
        ]);
      }
      sent = await onSend(markdown);
    } catch {
      sent = false;
    }
    setSending(false);
    if (sent) clear();
  });

  /** Seed the bot's home machine from the client-read transcript, falling back to a single server warm if unavailable. */
  const hydratePeerThread = useStableCallback(
    (thread: ThreadMentionCandidate, reason: "mention" | "drag" = "mention") => {
      if (thread.environmentId === environmentId) return Promise.resolve();
      const key = `${thread.environmentId}\u0000${thread.id}`;
      const inFlight = pendingHydrationsRef.current.get(key);
      if (inFlight) return inFlight;
      const promise = (async () => {
        const transcript = await loadThreadTranscript({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
        if (transcript._tag === "Success") {
          await seedPeerThread({
            environmentId,
            input: buildPeerThreadSeedInput(thread.environmentId, transcript.value),
          });
          return;
        }
        await warmPeerThread({
          environmentId,
          input: {
            environmentId: thread.environmentId,
            threadId: thread.id,
            reason,
          },
        });
      })().finally(() => {
        if (pendingHydrationsRef.current.get(key) === promise) {
          pendingHydrationsRef.current.delete(key);
        }
      });
      pendingHydrationsRef.current.set(key, promise);
      return promise;
    },
  );

  const rememberThreadMention = useStableCallback((thread: ThreadMentionCandidate) => {
    if (thread.environmentId === environmentId) return;
    void hydratePeerThread(thread, "mention");
  });

  const readComposerConfig = useStableCallback(() => ({
    enableMentions,
    mentionBots,
    commit,
    threads,
    rememberThreadMention,
  }));

  const syncActiveQueries = useStableCallback((state: EditorState) => {
    const { from } = state.selection;
    const textBefore = state.doc.textBetween(0, from, "\n");
    const nextMention = enableMentions
      ? detectActiveMentionQuery(textBefore, textBefore.length)
      : null;
    const nextThread = detectActiveThreadMentionQuery(textBefore, textBefore.length);
    if (!sameMentionQuery(mentionQueryRef.current, nextMention)) {
      mentionIndexRef.current = 0;
      setMentionIndex(0);
    }
    mentionQueryRef.current = nextMention;
    setMentionQuery(nextMention);
    if (!sameMentionQuery(threadQueryRef.current, nextThread)) {
      threadIndexRef.current = 0;
      setThreadIndex(0);
    }
    threadQueryRef.current = nextThread;
    setThreadQuery(nextThread);
  });

  const clearMentionQuery = useStableCallback(() => {
    mentionQueryRef.current = null;
    setMentionQuery(null);
  });

  const clearThreadQuery = useStableCallback(() => {
    threadQueryRef.current = null;
    setThreadQuery(null);
  });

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
      ComposerContextReferenceExtension,
    ],
    content: "",
    editorProps: {
      attributes: {
        class: "bot-composer-prose composer-tiptap",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": placeholder,
        dir: "auto",
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing || event.keyCode === 229) return false;
        const config = readComposerConfig();
        const { from } = view.state.selection;
        // Recomputing from the document here would resurrect a menu Escape just dismissed.
        const activeQuery = config.enableMentions ? mentionQueryRef.current : null;
        const candidates = filterMentionCandidates(config.mentionBots, activeQuery);
        const activeThreadQuery = threadQueryRef.current;
        const threadCandidates = filterThreadCandidates(config.threads, activeThreadQuery);
        if (activeQuery && event.key === "Escape") {
          event.preventDefault();
          clearMentionQuery();
          return true;
        }
        if (activeThreadQuery && event.key === "Escape") {
          event.preventDefault();
          clearThreadQuery();
          return true;
        }
        if (activeThreadQuery && threadCandidates.length > 0) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const next =
              (threadIndexRef.current + step + threadCandidates.length) % threadCandidates.length;
            threadIndexRef.current = next;
            setThreadIndex(next);
            return true;
          }
          // A bare `%` must not hijack Enter, so picking with Enter needs a typed query; Tab always picks.
          const picksWithEnter =
            event.key === "Enter" && !event.shiftKey && activeThreadQuery.query.trim().length > 0;
          if (event.key === "Tab" || picksWithEnter) {
            event.preventDefault();
            const index = Math.min(threadIndexRef.current, threadCandidates.length - 1);
            const chosen = threadCandidates[index];
            if (chosen) {
              const queryLength = activeThreadQuery.endIndex - activeThreadQuery.startIndex;
              const start = from - queryLength;
              const chipNodeType = view.state.schema.nodes["composer-context-reference"];
              if (chipNodeType) {
                const tr = view.state.tr.replaceWith(start, from, [
                  chipNodeType.create(threadMentionAttrs(chosen)),
                  view.state.schema.text(" "),
                ]);
                view.dispatch(tr);
              }
              config.rememberThreadMention(chosen);
            }
            clearThreadQuery();
            return true;
          }
        }
        if (activeQuery && candidates.length > 0) {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            const next = (mentionIndexRef.current + 1) % candidates.length;
            mentionIndexRef.current = next;
            setMentionIndex(next);
            return true;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            const next = (mentionIndexRef.current - 1 + candidates.length) % candidates.length;
            mentionIndexRef.current = next;
            setMentionIndex(next);
            return true;
          }
          if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
            event.preventDefault();
            const index = Math.min(mentionIndexRef.current, candidates.length - 1);
            const chosen = candidates[index];
            if (chosen) {
              const queryLength = activeQuery.endIndex - activeQuery.startIndex;
              view.dispatch(
                view.state.tr.insertText(`@${chosen.handle} `, from - queryLength, from),
              );
            }
            clearMentionQuery();
            return true;
          }
        }
        if (event.key === "Enter" && !event.shiftKey) {
          if (view.state.selection.$from.parent.type.spec.code) return false;
          event.preventDefault();
          const markdown = serializeEditorDoc(view.state.doc).value.trim();
          clearMentionQuery();
          clearThreadQuery();
          void config.commit(markdown, () => {
            if (view.isDestroyed) return;
            // Anything typed while the send was in flight must survive, so only clear an
            // untouched document.
            if (serializeEditorDoc(view.state.doc).value.trim() !== markdown) return;
            view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
          });
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: instance }) => {
      syncActiveQueries(instance.state);
    },
    onSelectionUpdate: ({ editor: instance }) => {
      syncActiveQueries(instance.state);
    },
  });

  const empty = useEditorState({
    editor,
    selector: ({ editor: instance }) => instance?.isEmpty ?? true,
  });

  const mentionCandidates = enableMentions
    ? filterMentionCandidates(mentionBots, mentionQuery)
    : [];
  const threadCandidates = filterThreadCandidates(threads, threadQuery);
  const environmentLabels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );

  const applyMention = useStableCallback((bot: Bot) => {
    if (!editor || !mentionQuery) return;
    const { from } = editor.state.selection;
    const queryLength = mentionQuery.endIndex - mentionQuery.startIndex;
    const rangeFrom = from - queryLength;
    const expected = editor.state.doc.textBetween(rangeFrom, from, "\n");
    if (rangeFrom < 0 || !expected.startsWith("@")) {
      clearMentionQuery();
      return;
    }
    editor
      .chain()
      .focus()
      .deleteRange({ from: rangeFrom, to: from })
      .insertContent(`@${bot.handle} `)
      .run();
    clearMentionQuery();
  });

  const applyThreadMention = useStableCallback((thread: ThreadMentionCandidate) => {
    if (!editor || !threadQuery) return;
    const { from } = editor.state.selection;
    const queryLength = threadQuery.endIndex - threadQuery.startIndex;
    const rangeFrom = from - queryLength;
    const expected = editor.state.doc.textBetween(rangeFrom, from, "\n");
    if (rangeFrom < 0 || !expected.startsWith("%")) {
      clearThreadQuery();
      return;
    }
    editor
      .chain()
      .focus()
      .deleteRange({ from: rangeFrom, to: from })
      .insertContent(threadMentionContent(thread))
      .run();
    clearThreadQuery();
    rememberThreadMention(thread);
  });

  const submit = useStableCallback(async () => {
    if (!editor || editor.isDestroyed || disabled || sending) return;
    const markdown = serializeEditorDoc(editor.state.doc).value.trim();
    if (markdown.length === 0) return;
    await commit(markdown, () => {
      if (editor.isDestroyed) return;
      // Keep anything typed while the send was in flight.
      if (serializeEditorDoc(editor.state.doc).value.trim() !== markdown) return;
      editor.commands.clearContent(false);
      clearMentionQuery();
      clearThreadQuery();
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disabled/sending drive the ProseMirror editable flag
  useEffect(() => {
    editor?.setEditable(!disabled && !sending);
  }, [editor, disabled, sending]);

  useThreadContextDrop(dropTargetRef, environmentId, conversationKey, (refs, isActive) => {
    if (!isActive() || !editor || editor.isDestroyed) return;
    const insertions: JSONContent[] = [];
    for (const ref of refs) {
      if (ref.environmentId !== environmentId) {
        void hydratePeerThread(
          {
            environmentId: ref.environmentId,
            id: ref.threadId,
            title: ref.title ?? "",
          },
          "drag",
        );
      }
      insertions.push(
        ...threadMentionContent({
          environmentId: ref.environmentId,
          id: ref.threadId,
          title: ref.title ?? "",
        }),
      );
    }
    if (insertions.length === 0) return;
    editor.chain().focus().insertContent(insertions).run();
  });

  const canSend = !disabled && !sending && !empty;

  return (
    <div className="mx-auto w-full max-w-3xl">
      <div className="relative">
        {mentionCandidates.length === 0 && threadCandidates.length > 0 && threadQuery ? (
          <div
            role="listbox"
            aria-label={gt("Threads")}
            className="absolute right-0 bottom-full left-0 z-20 mb-2 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg"
          >
            {threadCandidates.map((thread, index) => (
              <button
                key={`${thread.environmentId}\u0000${thread.id}`}
                type="button"
                role="option"
                aria-selected={index === threadIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyThreadMention(thread)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                  index === threadIndex
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden="true" className="text-muted-foreground">
                    %
                  </span>
                  <span className="truncate font-medium">{thread.title}</span>
                  {thread.environmentId === environmentId ? null : (
                    <span className="truncate text-muted-foreground">
                      {environmentLabels.get(thread.environmentId) ?? thread.environmentId}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {enableMentions && mentionCandidates.length > 0 && mentionQuery ? (
          <div
            role="listbox"
            aria-label={gt("Mention a bot")}
            className="absolute right-0 bottom-full left-0 z-20 mb-2 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg"
          >
            {mentionCandidates.map((bot, index) => (
              <button
                key={bot.id}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyMention(bot)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                  index === mentionIndex
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden="true">{bot.avatarEmoji ?? "🤖"}</span>
                  <span className="truncate font-medium">{bot.name}</span>
                  <span className="truncate text-muted-foreground">@{bot.handle}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}

        <div
          {...threadContextDropTargetProps()}
          ref={dropTargetRef}
          className={cn(
            "rounded-2xl border border-input bg-card shadow-xs transition-colors",
            "focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25 focus-within:ring-inset",
            disabled && "opacity-70",
          )}
          data-bot-composer=""
        >
          <div className="relative">
            {empty ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 px-3 py-2.5 text-sm text-muted-foreground"
              >
                {placeholder}
              </span>
            ) : null}
            <EditorContent
              editor={editor}
              className={cn(
                "[&_.ProseMirror]:max-h-52 [&_.ProseMirror]:min-h-11 [&_.ProseMirror]:overflow-y-auto",
                "[&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2.5 [&_.ProseMirror]:text-sm [&_.ProseMirror]:leading-relaxed [&_.ProseMirror]:outline-none",
                "[&_.ProseMirror_p]:my-0 [&_.ProseMirror_p+p]:mt-2",
                "[&_.ProseMirror_h1]:mt-1 [&_.ProseMirror_h1]:mb-1 [&_.ProseMirror_h1]:text-base [&_.ProseMirror_h1]:font-semibold",
                "[&_.ProseMirror_h2]:mt-1 [&_.ProseMirror_h2]:mb-1 [&_.ProseMirror_h2]:text-sm [&_.ProseMirror_h2]:font-semibold",
                "[&_.ProseMirror_h3]:mt-1 [&_.ProseMirror_h3]:mb-1 [&_.ProseMirror_h3]:text-sm [&_.ProseMirror_h3]:font-medium",
                "[&_.ProseMirror_ul]:my-1 [&_.ProseMirror_ul]:list-disc [&_.ProseMirror_ul]:ps-5",
                "[&_.ProseMirror_ol]:my-1 [&_.ProseMirror_ol]:list-decimal [&_.ProseMirror_ol]:ps-5",
                "[&_.ProseMirror_blockquote]:border-s-2 [&_.ProseMirror_blockquote]:border-border [&_.ProseMirror_blockquote]:ps-2.5 [&_.ProseMirror_blockquote]:text-muted-foreground",
                "[&_.ProseMirror_pre]:my-1.5 [&_.ProseMirror_pre]:overflow-x-auto [&_.ProseMirror_pre]:rounded-md [&_.ProseMirror_pre]:bg-muted [&_.ProseMirror_pre]:p-2 [&_.ProseMirror_pre]:font-mono [&_.ProseMirror_pre]:text-xs",
                "[&_.ProseMirror_code]:rounded [&_.ProseMirror_code]:bg-muted [&_.ProseMirror_code]:px-1 [&_.ProseMirror_code]:text-sm",
                "[&_.ProseMirror_pre_code]:bg-transparent [&_.ProseMirror_pre_code]:p-0",
                "[&_.ProseMirror_a]:underline",
              )}
            />
          </div>

          <div className="flex items-center justify-between gap-3 px-2.5 pb-2">
            <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
              {hint}
            </div>
            <button
              type="button"
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              disabled={!canSend}
              onClick={() => void submit()}
              aria-label={gt("Send message")}
            >
              <SendHorizontalIcon className="size-4" />
            </button>
          </div>
        </div>
      </div>

      {/* A 20px status strip: no dividers, only a quiet fade. */}
      <div
        role="status"
        aria-live="polite"
        className={cn(
          "flex h-5 items-center gap-1.5 px-1 text-2xs text-muted-foreground transition-opacity ease-out",
          statusAnimated ? "" : "transition-none",
          statusLabel ? "opacity-100" : "opacity-0",
        )}
        style={statusAnimated ? { transitionDuration: `${statusDurationMs}ms` } : undefined}
      >
        {statusLabel ? (
          <>
            <span aria-hidden="true" className="inline-flex items-center gap-0.5">
              <span className="size-1 rounded-full bg-foreground/50" />
              <span className="size-1 rounded-full bg-foreground/40" />
              <span className="size-1 rounded-full bg-foreground/30" />
            </span>
            <span className="truncate">{statusLabel}</span>
          </>
        ) : null}
      </div>

      {enableMentions ? (
        <div className="flex items-center gap-1 px-1 text-2xs text-muted-foreground/80">
          <AtSignIcon aria-hidden="true" className="size-2.5" />
          <span className="truncate">{gt("Type @ to mention a bot")}</span>
        </div>
      ) : null}
    </div>
  );
}
