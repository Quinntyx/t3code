import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotActiveThinking,
  BotChatMessage,
  BotId,
  BotRoom,
  BotThreadLifetime,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  FolderGit2Icon,
  HashIcon,
  MessageSquareIcon,
  PanelRightIcon,
  RotateCcwIcon,
  Settings2Icon,
  Undo2Icon,
  UserPlusIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useBotMessages, useEnvironmentEvents } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useOpenEnvironmentThread } from "../../state/linkedThreadView";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotBubbledActionCard } from "./BotBubbledActionCard";
import { BotComposer } from "./BotComposer";
import { renderBotMentionReference } from "./BotMentionPill";
import { BotThreadTraceView } from "./BotThreadTraceView";
import {
  botAccentInlineStyles,
  botMentionMarkdownExtensions,
  type BotProfileAnchor,
  deriveBotInlineStatus,
  filterVisibleBotMessages,
  formatBotModelDisplayName,
  formatContextReleaseCountdown,
  formatThinkingIndicatorLabel,
  groupBotMessages,
  parseNowMinuteMs,
  resolveBotPresenceStatus,
  resolveThreadAssignments,
  unwrapBotCommandResult,
} from "./bots.logic";

export interface BotChatPaneProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly showEnvironmentBadge?: boolean;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly allBots: ReadonlyArray<Bot>;
  readonly activeThinking?: ReadonlyArray<BotActiveThinking> | undefined;
  readonly threadAssignments?: ReadonlyArray<BotThreadLifetime> | undefined;
  readonly threadLifetimes?:
    | Readonly<Record<string, import("@t3tools/contracts").BotThreadLifetime>>
    | undefined;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly onOpenBotProfile?: ((botId: BotId, anchor?: BotProfileAnchor) => void) | undefined;
  readonly onEditRoom?: ((room: BotRoom) => void) | undefined;
  readonly onAddBotsToRoom?: ((room: BotRoom) => void) | undefined;
}

type BotChatViewMode = "chat" | "trace";

interface ChatMessageGroup {
  readonly kind: "group";
  readonly key: string;
  readonly senderBot: Bot | null;
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly isUser: boolean;
}

type ChatItem =
  | ChatMessageGroup
  | { readonly kind: "system"; readonly message: BotChatMessage }
  | { readonly kind: "wakeup"; readonly message: BotChatMessage };

function groupChatItems(
  groupedMessages: ReturnType<typeof groupBotMessages<BotChatMessage>>,
  botById: ReadonlyMap<BotId, Bot>,
): Array<ChatItem> {
  const items: Array<ChatItem> = [];
  for (const entry of groupedMessages) {
    const message = entry.message;
    if (message.role === "system") {
      items.push({ kind: "system", message });
      continue;
    }
    if (message.kind === "wakeup_silent") {
      items.push({ kind: "wakeup", message });
      continue;
    }
    const previous = items.at(-1);
    if (previous?.kind === "group" && !entry.isGroupStart) {
      items[items.length - 1] = { ...previous, messages: [...previous.messages, message] };
      continue;
    }
    items.push({
      kind: "group",
      key: message.id,
      senderBot: message.botId ? (botById.get(message.botId) ?? null) : null,
      messages: [message],
      isUser: message.role === "user",
    });
  }
  return items;
}

export function BotChatPane({
  environmentId,
  environmentLabel,
  showEnvironmentBadge,
  activeBot,
  activeRoom,
  allBots,
  activeThinking,
  threadAssignments,
  threadLifetimes,
  inspectorOpen,
  onToggleInspector,
  onOpenBotProfile,
  onEditRoom,
  onAddBotsToRoom,
}: BotChatPaneProps) {
  const gt = useGT();
  const m = useMessages();
  const openEnvironmentThread = useOpenEnvironmentThread(environmentId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const { listeners } = useEnvironmentEvents(environmentId);
  const nowMs = parseNowMinuteMs(useNowMinute());
  const panelAnimations = usePanelAnimationSettings();

  const [viewMode, setViewMode] = useState<BotChatViewMode>("chat");
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const target = activeRoom
    ? ({ kind: "room", roomId: activeRoom.id } as const)
    : activeBot
      ? ({ kind: "dm", botId: activeBot.id } as const)
      : null;

  const messagesQuery = useBotMessages(environmentId, target);
  const rawMessages = messagesQuery.data?.messages ?? [];
  const visibleMessages = filterVisibleBotMessages(rawMessages, false);

  const sendBotMessage = useAtomCommand(serverEnvironment.sendBotMessage);
  const markBotRead = useAtomCommand(serverEnvironment.markBotRead);
  const resetBotContext = useAtomCommand(serverEnvironment.resetBotContext);
  const cancelBotContextReset = useAtomCommand(serverEnvironment.cancelBotContextReset);
  const canSendMessage = useAtomValue(
    serverEnvironment.sendBotMessage.permissionAtom(environmentId),
  );
  const canMarkRead = useAtomValue(serverEnvironment.markBotRead.permissionAtom(environmentId));
  const canResetContext = useAtomValue(
    serverEnvironment.resetBotContext.permissionAtom(environmentId),
  );
  const canCancelReset = useAtomValue(
    serverEnvironment.cancelBotContextReset.permissionAtom(environmentId),
  );

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const environmentSettings = useEnvironmentSettings(environmentId);

  const botById = new Map<BotId, Bot>(allBots.map((bot) => [bot.id, bot]));
  const botsByHandle = new Map<string, Bot>(
    allBots.map((bot) => [bot.handle.toLowerCase(), bot] as const),
  );
  const roomProject = activeRoom?.projectId
    ? (projects.find((project) => project.id === activeRoom.projectId) ?? null)
    : null;
  const leadBot = activeRoom?.leadBotId ? (botById.get(activeRoom.leadBotId) ?? null) : null;
  // A room without a lead bot answers as one of its members, never as a bot outside the room.
  const firstRoomMemberBot =
    activeRoom?.memberBotIds
      .map((botId) => botById.get(botId))
      .find((bot) => bot !== undefined && !bot.archived) ?? null;
  const resetTargetBot = activeBot ?? leadBot ?? firstRoomMemberBot;
  const conversationKey = activeRoom
    ? `room:${environmentId}:${activeRoom.id}`
    : activeBot
      ? `dm:${environmentId}:${activeBot.id}`
      : "none";
  const resetScheduled = activeBot
    ? activeBot.dmContextResetScheduled
    : activeRoom && resetTargetBot
      ? (activeRoom.resetScheduledBotIds ?? []).includes(resetTargetBot.id)
      : false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs read cursor to server when viewing unread bot DM or room in chat mode
  useEffect(() => {
    if (!canMarkRead || viewMode !== "chat") return;
    if (activeRoom) {
      if (activeRoom.unreadCount > 0) {
        void markBotRead({ environmentId, input: { roomId: activeRoom.id } });
      }
    } else if (activeBot && activeBot.unreadCount > 0) {
      void markBotRead({ environmentId, input: { botId: activeBot.id } });
    }
  }, [activeBot, activeRoom, canMarkRead, environmentId, markBotRead, viewMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls DOM sentinel into view when new visible messages arrive
  useEffect(() => {
    if (viewMode === "chat" && visibleMessages.length > 0) {
      scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [viewMode, visibleMessages.length]);

  const handleSend = async (markdown: string) => {
    if (!canSendMessage || (!activeBot && !activeRoom)) return false;
    const result = await sendBotMessage({
      environmentId,
      input: activeRoom
        ? { roomId: activeRoom.id, text: markdown }
        : { botId: activeBot!.id, text: markdown },
    });
    return unwrapBotCommandResult(result, gt("Could not send message"), m) !== null;
  };

  const handleResetContext = async () => {
    if (!resetTargetBot) return;
    const result = await resetBotContext({
      environmentId,
      input: {
        botId: resetTargetBot.id,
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

  const handleCancelReset = async () => {
    if (!resetTargetBot) return;
    const result = await cancelBotContextReset({
      environmentId,
      input: {
        botId: resetTargetBot.id,
        roomId: activeRoom ? activeRoom.id : null,
      },
    });
    if (unwrapBotCommandResult(result, gt("Could not cancel the context reset"), m) !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt("Context reset cancelled"),
        }),
      );
    }
  };

  const assignedThreads = resolveThreadAssignments(threadAssignments, threadLifetimes ?? {}).filter(
    (assignment) =>
      activeBot
        ? assignment.botId === activeBot.id
        : activeRoom
          ? activeRoom.memberBotIds.includes(assignment.botId) ||
            assignment.botId === activeRoom.leadBotId
          : true,
  );

  const openThread = (threadId: ThreadId, targetEnvironmentId?: EnvironmentId) => {
    // A worker thread can run on another machine, so open it where it actually lives.
    const threadEnvironmentId =
      targetEnvironmentId ??
      assignedThreads.find((assignment) => assignment.threadId === threadId)?.environmentId ??
      environmentId;
    openEnvironmentThread({
      environmentId: threadEnvironmentId,
      threadId,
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
  const dmExpiredThreadCount = assignedThreads.filter(
    (assignment) => assignment.expiredAt !== null && assignment.settledAt === null,
  ).length;
  const dmActiveListenerCount = activeBot
    ? listeners.filter(
        (listener) =>
          listener.enabled &&
          listener.owner.kind === "bot" &&
          listener.owner.botId === activeBot.id,
      ).length
    : 0;
  const dmStatus = activeBot
    ? deriveBotInlineStatus(
        {
          bot: activeBot,
          expiredThreadCount: dmExpiredThreadCount,
          activeListenerCount: dmActiveListenerCount,
        },
        m,
      )
    : null;

  const modelName = activeBot ? formatBotModelDisplayName(activeBot.modelSelection, providers) : "";
  const providerEntry = activeBot
    ? (providerInstanceEntriesFor(providers, environmentSettings, null).find(
        (entry) => entry.instanceId === activeBot.modelSelection.instanceId,
      ) ?? null)
    : null;

  const thinkingNames: Array<string> = [];
  for (const entry of activeThinking ?? []) {
    const matchesConversation = activeRoom
      ? entry.roomId === activeRoom.id
      : activeBot
        ? entry.roomId === null && entry.botId === activeBot.id
        : false;
    if (!matchesConversation) continue;
    const matchedBot = allBots.find((candidate) => candidate.id === entry.botId);
    if (matchedBot && !thinkingNames.includes(matchedBot.name)) {
      thinkingNames.push(matchedBot.name);
    }
  }
  const thinkingLabel = formatThinkingIndicatorLabel(thinkingNames, m);

  const mentionBots = activeRoom
    ? [
        ...allBots.filter((bot) => !bot.archived && activeRoom.memberBotIds.includes(bot.id)),
        ...allBots.filter((bot) => !bot.archived && !activeRoom.memberBotIds.includes(bot.id)),
      ]
    : [];

  const renderBotMention = (reference: ChatMarkdownContextReference) =>
    renderBotMentionReference(reference, botsByHandle, onOpenBotProfile);

  const environmentBadge =
    showEnvironmentBadge && environmentLabel ? (
      <span className="inline-flex max-w-28 shrink-0 items-center gap-1 rounded-sm bg-muted px-1.5 py-0 text-3xs font-normal text-muted-foreground">
        <span className="truncate">{environmentLabel}</span>
      </span>
    ) : null;

  const chatItems = groupChatItems(groupBotMessages(visibleMessages), botById);

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {activeRoom ? (
            <>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                {roomProject ? (
                  <ProjectFavicon project={roomProject} className="size-4" />
                ) : (
                  <HashIcon className="size-4" />
                )}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-sm font-semibold text-foreground">
                    {activeRoom.slug}
                  </h2>
                  {environmentBadge}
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
              <button
                type="button"
                data-bot-profile-trigger={activeBot.id}
                aria-label={gt("Open {name}'s profile", { name: activeBot.name })}
                onClick={(event) =>
                  onOpenBotProfile?.(activeBot.id, {
                    rect: event.currentTarget.getBoundingClientRect(),
                    preferredSide: "right",
                  })
                }
                className="relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
              >
                {activeBot.avatarImage ? (
                  <img
                    src={activeBot.avatarImage}
                    alt=""
                    className="size-full rounded-full object-cover"
                  />
                ) : (
                  <span>{activeBot.avatarEmoji ?? "🤖"}</span>
                )}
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
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2 className="truncate text-sm font-semibold text-foreground">
                    <button
                      type="button"
                      data-bot-profile-trigger={activeBot.id}
                      onClick={(event) =>
                        onOpenBotProfile?.(activeBot.id, {
                          rect: event.currentTarget.getBoundingClientRect(),
                          preferredSide: "right",
                        })
                      }
                      className="truncate hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                    >
                      {activeBot.name}
                    </button>
                  </h2>
                  <span className="text-xs text-muted-foreground">@{activeBot.handle}</span>
                  {environmentBadge}
                  {dmStatus ? (
                    <span
                      className={cn(
                        "rounded border px-1.5 py-0 text-2xs",
                        dmStatus.tone === "attention"
                          ? "border-destructive/30 bg-destructive/10 text-destructive"
                          : dmStatus.tone === "working"
                            ? "border-warning/30 bg-warning/10 text-warning"
                            : dmStatus.tone === "active"
                              ? "border-success/30 bg-success/10 text-success"
                              : "border-border/60 bg-muted/40 text-muted-foreground",
                      )}
                    >
                      {dmStatus.label}
                    </span>
                  ) : null}
                  <span className="inline-flex items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0 text-2xs text-muted-foreground">
                    {providerEntry ? (
                      <ProviderInstanceIcon
                        driverKind={providerEntry.driverKind}
                        displayName={providerEntry.displayName}
                        accentColor={providerEntry.accentColor}
                        acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                        acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                        showBadge={false}
                        size="compact"
                        iconClassName="opacity-80"
                      />
                    ) : null}
                    <span className="max-w-32 truncate">{modelName}</span>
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
          {activeBot || activeRoom ? (
            resetScheduled ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canCancelReset}
                onClick={() => void handleCancelReset()}
                aria-label={gt("Cancel the scheduled context reset")}
              >
                <Undo2Icon className="mr-1 size-3" />
                <T>Cancel reset</T>
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canResetContext || !resetTargetBot}
                onClick={() => void handleResetContext()}
                aria-label={gt("Reset provider context for next turn")}
              >
                <RotateCcwIcon className="mr-1 size-3" />
                <T>Reset context</T>
              </Button>
            )
          ) : null}
          {activeRoom && onAddBotsToRoom ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => onAddBotsToRoom(activeRoom)}
              aria-label={gt("Add bots to this channel")}
            >
              <UserPlusIcon className="size-4" />
            </Button>
          ) : null}
          {activeRoom && onEditRoom ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => onEditRoom(activeRoom)}
              aria-label={gt("Edit this channel")}
            >
              <Settings2Icon className="size-4" />
            </Button>
          ) : null}
          <div
            role="group"
            aria-label={gt("Message view")}
            className="flex items-center rounded-md border border-border/70 bg-muted/30 p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === "chat"}
              onClick={() => setViewMode("chat")}
              className={cn(
                "flex items-center gap-1 rounded px-2 py-0.5 text-2xs transition-colors",
                viewMode === "chat"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <MessageSquareIcon className="size-3" />
              <T>Chat</T>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "trace"}
              onClick={() => setViewMode("trace")}
              className={cn(
                "flex items-center gap-1 rounded px-2 py-0.5 text-2xs transition-colors",
                viewMode === "trace"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <ActivityIcon className="size-3" />
              <T>Agent trace</T>
            </button>
          </div>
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

      {/* One notice only: repeating the reset never stacks duplicates. */}
      {resetScheduled ? (
        <div className="border-b border-border/60 bg-muted/30 px-4 py-1.5">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <RotateCcwIcon aria-hidden="true" className="size-3 shrink-0" />
              <span className="truncate">
                <T>Fresh context is scheduled for the next turn.</T>
              </span>
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canCancelReset}
              onClick={() => void handleCancelReset()}
            >
              <Undo2Icon className="mr-1 size-3" />
              <T>Undo</T>
            </Button>
          </div>
        </div>
      ) : null}

      {viewMode === "chat" ? (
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
                      Plain bot reasoning lives in Agent trace. Replies appear here as they are
                      sent.
                    </T>
                  )}
                </p>
              </div>
            ) : (
              chatItems.map((item) => {
                if (item.kind === "system") {
                  const message = item.message;
                  return (
                    <div
                      key={message.id}
                      className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                    >
                      <div className="min-w-0 flex-1">
                        <ChatMarkdown
                          text={message.text}
                          cwd={roomProject?.workspaceRoot}
                          environmentId={environmentId}
                          className="text-xs text-foreground/90"
                          lineBreaks
                          extensions={botMentionMarkdownExtensions(allBots)}
                          renderContextReference={renderBotMention}
                        />
                      </div>
                      {message.threadId ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            openThread(message.threadId!, message.environmentId ?? undefined)
                          }
                        >
                          <T>Open thread</T>
                        </Button>
                      ) : null}
                    </div>
                  );
                }

                if (item.kind === "wakeup") {
                  const message = item.message;
                  const senderBot = message.botId ? (botById.get(message.botId) ?? null) : null;
                  return (
                    <div key={message.id} className="flex justify-start px-1">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span className="inline-flex max-w-[82%] items-center gap-1.5 rounded-full border border-border/50 bg-muted/20 px-2 py-0.5 text-2xs text-muted-foreground/80">
                              <span
                                aria-hidden="true"
                                className="size-1 shrink-0 rounded-full"
                                style={
                                  senderBot
                                    ? botAccentInlineStyles(senderBot.accentColor).dotStyle
                                    : undefined
                                }
                              />
                              <span className="truncate">
                                {senderBot ? (
                                  <T>
                                    <Var>{senderBot.name}</Var> checked in
                                  </T>
                                ) : (
                                  <T>Silent wakeup</T>
                                )}
                              </span>
                            </span>
                          }
                        />
                        <TooltipPopup side="top" className="max-w-64">
                          <div className="space-y-1">
                            <div className="text-2xs text-muted-foreground">
                              {formatRelativeTimeLabel(message.createdAt, nowMs, m)}
                            </div>
                            {message.text ? (
                              <div className="text-xs text-foreground">{message.text}</div>
                            ) : null}
                          </div>
                        </TooltipPopup>
                      </Tooltip>
                    </div>
                  );
                }

                const group = item;
                const senderBot = group.senderBot;
                const accentStyle = senderBot ? botAccentInlineStyles(senderBot.accentColor) : null;
                return (
                  <div
                    key={group.key}
                    className={cn("flex gap-2.5", group.isUser ? "justify-end" : "justify-start")}
                  >
                    {!group.isUser ? (
                      senderBot ? (
                        <button
                          type="button"
                          data-bot-profile-trigger={senderBot.id}
                          aria-label={gt("Open {name}'s profile", { name: senderBot.name })}
                          onClick={(event) =>
                            onOpenBotProfile?.(senderBot.id, {
                              rect: event.currentTarget.getBoundingClientRect(),
                              preferredSide: "right",
                            })
                          }
                          className="mt-0.5 flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border/60 bg-muted text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                        >
                          {senderBot.avatarImage ? (
                            <img
                              src={senderBot.avatarImage}
                              alt=""
                              className="size-full rounded-full object-cover"
                            />
                          ) : (
                            (senderBot.avatarEmoji ?? "🤖")
                          )}
                        </button>
                      ) : (
                        <span aria-hidden="true" className="mt-0.5 size-7 shrink-0" />
                      )
                    ) : null}

                    <div
                      className={cn(
                        "min-w-0 max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm",
                        group.isUser
                          ? "border border-primary/25 bg-primary/12 text-foreground"
                          : "border border-border/70 bg-card text-foreground",
                      )}
                    >
                      {!group.isUser ? (
                        <div className="mb-1 flex items-center gap-1.5 text-xs">
                          {senderBot ? (
                            <button
                              type="button"
                              data-bot-profile-trigger={senderBot.id}
                              onClick={(event) =>
                                onOpenBotProfile?.(senderBot.id, {
                                  rect: event.currentTarget.getBoundingClientRect(),
                                  preferredSide: "right",
                                })
                              }
                              style={accentStyle?.textStyle}
                              className="font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                            >
                              {senderBot.name}
                            </button>
                          ) : (
                            <span className="font-semibold">{gt("Bot")}</span>
                          )}
                          {senderBot ? (
                            <span className="text-muted-foreground">@{senderBot.handle}</span>
                          ) : null}
                        </div>
                      ) : null}

                      {group.messages.map((message, index) => (
                        <div
                          key={message.id}
                          className={cn(
                            "group/msg flex min-w-0 items-start gap-2",
                            index > 0 && "mt-1.5",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <ChatMarkdown
                              text={message.text}
                              cwd={roomProject?.workspaceRoot}
                              environmentId={environmentId}
                              className="text-foreground"
                              lineBreaks
                              extensions={botMentionMarkdownExtensions(allBots)}
                              renderContextReference={renderBotMention}
                            />
                            {message.actionRef ? (
                              <BotBubbledActionCard
                                environmentId={message.environmentId ?? environmentId}
                                actionRef={message.actionRef}
                              />
                            ) : null}
                          </div>
                          {/* Inside the bubble's own row, so it can never cover the avatar or
                              hang off the pane's start edge on a narrow viewport. */}
                          <span className="mt-0.5 hidden shrink-0 whitespace-nowrap text-3xs text-muted-foreground lg:group-hover/msg:inline">
                            {formatRelativeTimeLabel(message.createdAt, nowMs, m)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={scrollEndRef} />
          </div>
        </div>
      ) : (
        <BotThreadTraceView
          key={activeRoom?.id ?? activeBot?.id ?? "none"}
          environmentId={environmentId}
          activeBot={activeBot}
          activeRoom={activeRoom}
          allBots={allBots}
          messages={rawMessages}
          cwd={roomProject?.workspaceRoot}
          onOpenBotProfile={onOpenBotProfile}
        />
      )}

      <div className="px-4 pt-2 pb-1">
        <BotComposer
          key={conversationKey}
          environmentId={environmentId}
          conversationKey={conversationKey}
          disabled={!canSendMessage}
          placeholder={
            activeRoom
              ? gt("Message #{slug} (type @ to mention a bot)", { slug: activeRoom.slug })
              : gt("Message @{handle}...", { handle: activeBot?.handle ?? "bot" })
          }
          mentionBots={mentionBots}
          enableMentions={activeRoom !== null}
          hint={
            activeRoom ? (
              leadBot ? (
                <T>
                  Default responder: <Var>@{leadBot.handle}</Var>. Mention other @handles to bring
                  them in.
                </T>
              ) : null
            ) : null
          }
          statusLabel={thinkingLabel}
          statusAnimated={panelAnimations.active}
          statusDurationMs={panelAnimations.durationMs}
          onSend={handleSend}
        />
      </div>
    </div>
  );
}
