import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotChatMessage,
  BotId,
  BotRoom,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AtSignIcon,
  BotIcon,
  EyeIcon,
  EyeOffIcon,
  FolderGit2Icon,
  HashIcon,
  PanelRightIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotMessages } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotBubbledActionCard } from "./BotBubbledActionCard";
import {
  type ActiveMentionQuery,
  botAccentClasses,
  detectActiveMentionQuery,
  filterVisibleBotMessages,
  formatContextReleaseCountdown,
  insertMentionHandle,
  resolveBotPresenceStatus,
  unwrapBotCommandResult,
} from "./bots.logic";

export interface BotChatPaneProps {
  readonly environmentId: EnvironmentId;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly allBots: ReadonlyArray<Bot>;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
}

export function BotChatPane({
  environmentId,
  activeBot,
  activeRoom,
  allBots,
  inspectorOpen,
  onToggleInspector,
}: BotChatPaneProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const nowMs = Date.parse(useNowMinute());

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [showMonologue, setShowMonologue] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<ActiveMentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const target = activeRoom
    ? ({ kind: "room", roomId: activeRoom.id } as const)
    : activeBot
      ? ({ kind: "dm", botId: activeBot.id } as const)
      : null;

  const messagesQuery = useBotMessages(environmentId, target);
  const rawMessages = messagesQuery.data?.messages ?? [];
  const visibleMessages = filterVisibleBotMessages(rawMessages, showMonologue);
  const hiddenMonologueCount = rawMessages.length - visibleMessages.length;

  const sendBotMessage = useAtomCommand(serverEnvironment.sendBotMessage);
  const markBotRead = useAtomCommand(serverEnvironment.markBotRead);
  const resetBotContext = useAtomCommand(serverEnvironment.resetBotContext);
  const canSendMessage = useAtomValue(
    serverEnvironment.sendBotMessage.permissionAtom(environmentId),
  );
  const canMarkRead = useAtomValue(serverEnvironment.markBotRead.permissionAtom(environmentId));
  const canResetContext = useAtomValue(
    serverEnvironment.resetBotContext.permissionAtom(environmentId),
  );

  const botById = new Map<BotId, Bot>(allBots.map((b) => [b.id, b]));
  const roomProject = activeRoom?.projectId
    ? (projects.find((p) => p.id === activeRoom.projectId) ?? null)
    : null;
  const leadBot = activeRoom?.leadBotId ? (botById.get(activeRoom.leadBotId) ?? null) : null;

  const mentionCandidates = (() => {
    if (!activeRoom || !mentionQuery) return [];
    const memberSet = new Set(activeRoom.memberBotIds);
    const ordered = [
      ...allBots.filter((b) => !b.archived && memberSet.has(b.id)),
      ...allBots.filter((b) => !b.archived && !memberSet.has(b.id)),
    ];
    return ordered
      .filter(
        (b) =>
          b.handle.toLowerCase().includes(mentionQuery.query) ||
          b.name.toLowerCase().includes(mentionQuery.query),
      )
      .slice(0, 6);
  })();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs read cursor to server when viewing unread bot DM or room
  useEffect(() => {
    if (!canMarkRead) return;
    if (activeRoom) {
      if (activeRoom.unreadCount > 0) {
        void markBotRead({ environmentId, input: { roomId: activeRoom.id } });
      }
    } else if (activeBot && activeBot.unreadCount > 0) {
      void markBotRead({ environmentId, input: { botId: activeBot.id } });
    }
  }, [activeBot, activeRoom, canMarkRead, environmentId, markBotRead]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls DOM sentinel into view when new visible messages arrive
  useEffect(() => {
    if (visibleMessages.length > 0) {
      scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [visibleMessages.length]);

  const handleDraftChange = (nextValue: string, caret: number) => {
    setDraft(nextValue);
    if (activeRoom) {
      const detected = detectActiveMentionQuery(nextValue, caret);
      setMentionQuery(detected);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const applyMention = (bot: Bot) => {
    if (!mentionQuery) return;
    const { nextText, nextCaret } = insertMentionHandle(draft, mentionQuery, bot.handle);
    setDraft(nextText);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!canSendMessage || !text || (!activeBot && !activeRoom) || sending) return;
    setSending(true);
    setDraft("");
    setMentionQuery(null);
    const result = await sendBotMessage({
      environmentId,
      input: activeRoom ? { roomId: activeRoom.id, text } : { botId: activeBot!.id, text },
    });
    if (unwrapBotCommandResult(result, gt("Could not send message"), m) === null) {
      setDraft(text);
    }
    setSending(false);
  };

  const handleResetContext = async () => {
    const targetBot = activeBot ?? leadBot ?? allBots[0] ?? null;
    if (!targetBot) return;
    const result = await resetBotContext({
      environmentId,
      input: {
        botId: targetBot.id,
        roomId: activeRoom ? activeRoom.id : null,
      },
    });
    if (unwrapBotCommandResult(result, gt("Could not reset context"), m) !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt("Fresh context scheduled for next turn"),
        }),
      );
    }
  };

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  if (!activeBot && !activeRoom) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <BotIcon className="mb-3 size-9 text-muted-foreground/60" />
        <p className="text-sm font-medium text-foreground">
          <T>Select a bot or channel</T>
        </p>
        <p className="mt-1 max-w-sm text-xs text-muted-foreground">
          <T>
            Chat directly with a reactive bot, or open a multi-bot channel to collaborate using
            @mentions.
          </T>
        </p>
      </div>
    );
  }

  const dmPresence = activeBot ? resolveBotPresenceStatus(activeBot) : null;
  const dmReleaseLabel = activeBot
    ? formatContextReleaseCountdown(activeBot.dmContextReleaseAfter, nowMs, m)
    : null;

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Header */}
      <header className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {activeRoom ? (
            <>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                <HashIcon className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-sm font-semibold text-foreground">
                    {activeRoom.slug}
                  </h2>
                  {roomProject ? (
                    <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0 text-2xs text-muted-foreground">
                      <FolderGit2Icon className="size-3" />
                      <span className="max-w-28 truncate">{roomProject.title}</span>
                    </span>
                  ) : null}
                </div>
                {activeRoom.description ? (
                  <p className="truncate text-xs text-muted-foreground">{activeRoom.description}</p>
                ) : null}
              </div>
            </>
          ) : activeBot ? (
            <>
              <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-sm">
                <span>{activeBot.avatarEmoji ?? "🤖"}</span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background",
                    dmPresence === "working"
                      ? "bg-warning"
                      : dmPresence === "attention"
                        ? "bg-destructive"
                        : dmPresence === "active"
                          ? "bg-success"
                          : "border-2 border-muted-foreground/70 bg-background",
                  )}
                />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2 className="truncate text-sm font-semibold text-foreground">
                    {activeBot.name}
                  </h2>
                  <span className="text-xs text-muted-foreground">@{activeBot.handle}</span>
                  <span className="rounded border border-border/60 bg-muted/40 px-1.5 py-0 text-2xs text-muted-foreground">
                    {activeBot.modelSelection.model}
                  </span>
                </div>
                {activeBot.description ? (
                  <p className="truncate text-xs text-muted-foreground">{activeBot.description}</p>
                ) : null}
              </div>
            </>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {dmReleaseLabel ? (
            <span className="hidden rounded border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs text-muted-foreground md:inline-flex">
              {dmReleaseLabel}
            </span>
          ) : null}
          {activeBot ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canResetContext}
              onClick={() => void handleResetContext()}
              aria-label={gt("Reset provider context for next turn")}
            >
              <RotateCcwIcon className="mr-1 size-3" />
              <T>Reset context</T>
            </Button>
          ) : null}
          <Button
            type="button"
            variant={showMonologue ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setShowMonologue((prev) => !prev)}
            aria-pressed={showMonologue}
          >
            {showMonologue ? (
              <EyeIcon className="mr-1 size-3" />
            ) : (
              <EyeOffIcon className="mr-1 size-3" />
            )}
            <T>Monologue</T>
            {hiddenMonologueCount > 0 && !showMonologue ? (
              <span className="ml-1 text-2xs text-muted-foreground">({hiddenMonologueCount})</span>
            ) : null}
          </Button>
          <Button
            type="button"
            variant={inspectorOpen ? "secondary" : "ghost"}
            size="icon-xs"
            onClick={onToggleInspector}
            aria-label={gt("Toggle inspector")}
            aria-pressed={inspectorOpen}
          >
            <PanelRightIcon className="size-4" />
          </Button>
        </div>
      </header>

      {/* Message stream */}
      <div className="scrollbar-gutter-both flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {visibleMessages.length === 0 ? (
            <div className="my-10 rounded-xl border border-dashed border-border/70 bg-muted/20 p-6 text-center">
              <p className="text-sm font-medium text-foreground">
                {activeRoom ? (
                  <T>
                    Start a conversation in #<Var>{activeRoom.slug}</Var>
                  </T>
                ) : (
                  <T>
                    Say hello to <Var>{activeBot?.name}</Var>
                  </T>
                )}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {activeRoom ? (
                  leadBot ? (
                    <T>
                      Type @handle to wake specific bots, or send a message for{" "}
                      <Var>@{leadBot.handle}</Var> to respond.
                    </T>
                  ) : (
                    <T>Type @handle to wake one or more bots in this channel.</T>
                  )
                ) : (
                  <T>
                    Plain bot reasoning stays hidden in Monologue. Replies sent via send_bot_message
                    and worker updates appear here.
                  </T>
                )}
              </p>
            </div>
          ) : (
            visibleMessages.map((msg: BotChatMessage) => {
              const senderBot = msg.botId ? (botById.get(msg.botId) ?? activeBot) : null;
              const isUser = msg.role === "user";
              const isMonologue = msg.visibility === "monologue";
              const isSystem = msg.role === "system";
              const accent = senderBot ? botAccentClasses(senderBot.accentColor) : null;

              if (isSystem) {
                return (
                  <div
                    key={msg.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
                  >
                    <span>{msg.text}</span>
                    {msg.threadId ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => openThread(msg.threadId!)}
                      >
                        <T>Open thread</T>
                      </Button>
                    ) : null}
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className={cn("flex gap-2.5", isUser ? "justify-end" : "justify-start")}
                >
                  {!isUser ? (
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-xs">
                      {senderBot?.avatarEmoji ?? "🤖"}
                    </span>
                  ) : null}

                  <div
                    className={cn(
                      "max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm",
                      isUser
                        ? "bg-primary text-primary-foreground"
                        : isMonologue
                          ? "border border-dashed border-border/80 bg-muted/30 text-muted-foreground italic"
                          : "border border-border/70 bg-card text-foreground",
                    )}
                  >
                    {!isUser ? (
                      <div className="mb-1 flex items-center gap-1.5 text-xs">
                        <span className={cn("font-semibold", accent?.text)}>
                          {senderBot?.name ?? gt("Bot")}
                        </span>
                        {senderBot ? (
                          <span className="text-muted-foreground">@{senderBot.handle}</span>
                        ) : null}
                        {isMonologue ? (
                          <span className="rounded bg-muted px-1.5 py-0 text-3xs not-italic text-muted-foreground">
                            <T>Monologue</T>
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="whitespace-pre-wrap break-words leading-relaxed">
                      {msg.text}
                    </div>

                    {msg.threadId && !msg.actionRef ? (
                      <div className="mt-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => openThread(msg.threadId!)}
                        >
                          <T>Open worker thread</T>
                        </Button>
                      </div>
                    ) : null}

                    {msg.actionRef ? (
                      <BotBubbledActionCard
                        environmentId={environmentId}
                        actionRef={msg.actionRef}
                      />
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
          <div ref={scrollEndRef} />
        </div>
      </div>

      {/* Composer with @handle mention autocomplete for Rooms */}
      <div className="border-t border-border/70 px-4 py-3">
        <div className="relative mx-auto max-w-3xl">
          {mentionCandidates.length > 0 && mentionQuery ? (
            <div
              role="listbox"
              aria-label={gt("Mention a bot")}
              className="absolute right-0 bottom-full left-0 z-20 mb-2 overflow-hidden rounded-lg border border-border bg-popover shadow-md"
            >
              {mentionCandidates.map((bot, idx) => (
                <button
                  key={bot.id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                  }}
                  onClick={() => {
                    applyMention(bot);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs",
                    idx === mentionIndex ? "bg-accent text-foreground" : "hover:bg-accent/50",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <span>{bot.avatarEmoji ?? "🤖"}</span>
                    <span className="font-medium">{bot.name}</span>
                    <span className="text-muted-foreground">@{bot.handle}</span>
                  </span>
                  <span className="text-2xs text-muted-foreground">{bot.modelSelection.model}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <Textarea
                ref={textareaRef}
                rows={2}
                disabled={!canSendMessage}
                value={draft}
                onChange={(e) =>
                  handleDraftChange(
                    e.target.value,
                    e.target.selectionStart ?? e.target.value.length,
                  )
                }
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) {
                    return;
                  }
                  if (mentionCandidates.length > 0 && mentionQuery) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionIndex(
                        (prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
                      );
                      return;
                    }
                    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                      e.preventDefault();
                      const chosen = mentionCandidates[mentionIndex];
                      if (chosen) applyMention(chosen);
                      return;
                    }
                    if (e.key === "Escape") {
                      setMentionQuery(null);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  activeRoom
                    ? gt("Message #{slug} (type @ to mention a bot)", { slug: activeRoom.slug })
                    : gt("Message @{handle}...", { handle: activeBot?.handle ?? "bot" })
                }
              />
              {activeRoom ? (
                <div className="mt-1 flex items-center gap-2 text-2xs text-muted-foreground">
                  <AtSignIcon className="size-3" />
                  {leadBot ? (
                    <T>
                      Default responder: <Var>@{leadBot.handle}</Var>. Mention other @handles to
                      bring them in.
                    </T>
                  ) : (
                    <T>Mention @handle to wake a bot (max 3 bot-to-bot hops per turn).</T>
                  )}
                </div>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!canSendMessage || sending || !draft.trim()}
              onClick={() => void handleSend()}
              aria-label={gt("Send message")}
            >
              <SendHorizontalIcon className="size-4" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
