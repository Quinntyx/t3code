import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { shouldShowLoadEarlierControl } from "@t3tools/client-runtime/state/threads";
import {
  type Bot,
  type BotChatMessage,
  type BotId,
  type BotRoom,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ActivityIcon,
  AtSignIcon,
  BrainIcon,
  GitBranchIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { cn } from "../../lib/utils";
import { useHydratedBotMessages } from "../../state/bots";
import { useThreadHistory, useThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import type { MessagesTimelineHistoryControls } from "../chat/MessagesTimeline";
import { ReadOnlyThreadTimeline } from "../chat/ReadOnlyThreadTimeline";
import type { TimelineRow, TurnItemSource } from "../chat/timelineRowContext";
import { Spinner } from "../ui/spinner";
import { BotBubbledActionCard } from "./BotBubbledActionCard";
import { renderBotMentionReference } from "./BotMentionPill";
import {
  botAccentClasses,
  botAccentInlineStyles,
  botMentionMarkdownExtensions,
  type BotProfileAnchor,
  selectNextMissingTraceMessageIds,
} from "./bots.logic";

const NO_ATTACHMENT_URLS = () => new Map<string, string>();
const ignore = () => {};

export interface BotThreadTraceViewProps {
  readonly environmentId: EnvironmentId;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly allBots: ReadonlyArray<Bot>;
  /** Every recorded message for the open DM or channel, in chronological order. */
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly cwd?: string | undefined;
  readonly onOpenBotProfile?: ((botId: BotId, anchor?: BotProfileAnchor) => void) | undefined;
}

function roomMemberBots(activeRoom: BotRoom, allBots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  const memberIds = new Set<string>(activeRoom.memberBotIds);
  if (activeRoom.leadBotId) memberIds.add(activeRoom.leadBotId);
  return allBots.filter((bot) => memberIds.has(bot.id));
}

/** The bot whose live provider session this channel's trace shows, preferring bots with a live session. */
function resolveTraceBot(
  activeBot: Bot | null,
  activeRoom: BotRoom | null,
  allBots: ReadonlyArray<Bot>,
  selectedBotId: BotId | null,
): Bot | null {
  if (activeBot) return activeBot;
  if (!activeRoom) return null;
  const members = roomMemberBots(activeRoom, allBots);
  const selected = selectedBotId ? members.find((bot) => bot.id === selectedBotId) : undefined;
  if (selected) return selected;
  return (
    members.find(
      (bot) =>
        bot.id === activeRoom.leadBotId && activeRoom.roomSessionThreadIds?.[bot.id] !== undefined,
    ) ??
    members.find((bot) => activeRoom.roomSessionThreadIds?.[bot.id] !== undefined) ??
    members.find((bot) => bot.id === activeRoom.leadBotId) ??
    members[0] ??
    null
  );
}

interface TraceHydrationCache {
  readonly loaded: ReadonlyMap<string, BotChatMessage>;
  readonly attempted: ReadonlySet<string>;
}

/** Switching back to a bot keeps what was already hydrated, for this many bots. */
const TRACE_HYDRATION_CACHE_LIMIT = 12;
/** One bot's trace keeps at most this many hydrated messages, oldest evicted first. */
const TRACE_HYDRATION_MESSAGES_PER_BOT_LIMIT = 400;
const TRACE_HYDRATION_ATTEMPTED_PER_BOT_LIMIT = 800;
const EMPTY_TRACE_LOADED: ReadonlyMap<string, BotChatMessage> = new Map();
const EMPTY_TRACE_ATTEMPTED: ReadonlySet<string> = new Set();

// Outside React so the hydration fetch can fold its batch in without a render-phase setState.
// Keyed by `${environmentId}\0${botId}`: equal bot ids on different machines must not share a cache.
let traceHydrationCaches: ReadonlyMap<string, TraceHydrationCache> = new Map();
const traceHydrationListeners = new Set<() => void>();

function subscribeTraceHydration(listener: () => void): () => void {
  traceHydrationListeners.add(listener);
  return () => {
    traceHydrationListeners.delete(listener);
  };
}

function getTraceHydrationCache(): ReadonlyMap<string, TraceHydrationCache> {
  return traceHydrationCaches;
}

function mergeTraceHydrationBatch(
  cacheKey: string,
  requestedIds: ReadonlyArray<string>,
  batch: ReadonlyArray<BotChatMessage>,
): void {
  const cached = traceHydrationCaches.get(cacheKey);
  const freshMessages = batch.filter((msg) => cached?.loaded.get(msg.id) !== msg);
  const freshIds = requestedIds.filter((id) => !cached?.attempted.has(id));
  // Nothing new means nothing to announce: skip the copies so an idle trace stays cheap.
  if (freshMessages.length === 0 && freshIds.length === 0) return;
  const loaded = new Map(cached?.loaded);
  for (const msg of freshMessages) loaded.set(msg.id, msg);
  while (loaded.size > TRACE_HYDRATION_MESSAGES_PER_BOT_LIMIT) {
    const oldestId = loaded.keys().next().value;
    if (oldestId === undefined) break;
    loaded.delete(oldestId);
  }
  const attempted = new Set(cached?.attempted);
  for (const id of freshIds) attempted.add(id);
  while (attempted.size > TRACE_HYDRATION_ATTEMPTED_PER_BOT_LIMIT) {
    const oldestId = attempted.values().next().value;
    if (oldestId === undefined) break;
    attempted.delete(oldestId);
  }
  // Replacing the map keeps the snapshot reference stable-by-change and insertion order oldest first.
  const next = new Map(traceHydrationCaches);
  next.set(cacheKey, { loaded, attempted });
  while (next.size > TRACE_HYDRATION_CACHE_LIMIT) {
    const oldestKey = next.keys().next().value;
    if (oldestKey === undefined) break;
    next.delete(oldestKey);
  }
  traceHydrationCaches = next;
  for (const listener of traceHydrationListeners) listener();
}

export function BotThreadTraceView(props: BotThreadTraceViewProps) {
  const { activeBot, activeRoom, allBots, cwd, environmentId, messages } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const [selectedBotId, setSelectedBotId] = useState<BotId | null>(null);
  const traceBot = resolveTraceBot(activeBot, activeRoom, allBots, selectedBotId);

  const providerThreadId: ThreadId | null = activeRoom
    ? traceBot
      ? (activeRoom.roomSessionThreadIds?.[traceBot.id] ?? null)
      : null
    : (activeBot?.dmThreadId ?? null);
  const threadRef =
    providerThreadId === null ? null : scopeThreadRef(environmentId, providerThreadId);
  const thread = useThreadProjection(threadRef);
  const threadHistory = useThreadHistory(threadRef);
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const historyControls: MessagesTimelineHistoryControls | undefined =
    threadRef === null || !shouldShowLoadEarlierControl(threadHistory)
      ? undefined
      : {
          hasMoreHistory: threadHistory.hasMoreHistory,
          loading: threadHistory.loading,
          error: threadHistory.error,
          onLoadEarlier: (throughEntryId) => {
            void loadEarlierThreadHistory({
              environmentId: threadRef.environmentId,
              input: {
                threadId: threadRef.threadId,
                ...(throughEntryId === undefined ? {} : { throughEntryId }),
              },
            });
          },
        };

  const turnItemSource: TurnItemSource = {
    detail: (input) =>
      orchestrationEnvironment.turnItem({
        environmentId,
        input,
      }),
  };

  const memberBots = activeRoom ? roomMemberBots(activeRoom, allBots) : [];
  const activeRoomId = activeRoom?.id ?? null;
  const botsById = new Map(allBots.map((bot) => [bot.id, bot]));
  const botsByHandle = new Map(allBots.map((bot) => [bot.handle.toLowerCase(), bot]));
  const mentionExtensions = botMentionMarkdownExtensions(allBots);

  const traceBotId = traceBot?.id ?? null;
  const traceCacheKey = traceBotId === null ? null : `${environmentId}\0${traceBotId}`;
  const hydrationCache = useSyncExternalStore(
    subscribeTraceHydration,
    getTraceHydrationCache,
    getTraceHydrationCache,
  );

  const activeCache = traceCacheKey === null ? undefined : hydrationCache.get(traceCacheKey);
  const activeLoaded = activeCache?.loaded ?? EMPTY_TRACE_LOADED;
  const activeAttempted = activeCache?.attempted ?? EMPTY_TRACE_ATTEMPTED;

  const knownMessageIds = new Set<string>();
  for (const msg of messages) knownMessageIds.add(msg.id);
  for (const id of activeLoaded.keys()) knownMessageIds.add(id);

  const missingBatchIds = selectNextMissingTraceMessageIds(
    thread?.projection.turnItems,
    knownMessageIds,
    activeAttempted,
    200,
    TRACE_HYDRATION_MESSAGES_PER_BOT_LIMIT,
  );
  const missingBatchKey = missingBatchIds.join(",");

  const hydratedQuery = useHydratedBotMessages(environmentId, traceBotId, missingBatchIds);
  const hydratedBatchMessages = hydratedQuery.data?.messages;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the module-level trace cache (requested ids + hydrated messages) in step with a fetched hydration batch
  useEffect(() => {
    if (traceCacheKey === null || missingBatchKey.length === 0) return;
    if (hydratedBatchMessages === undefined) return;
    mergeTraceHydrationBatch(traceCacheKey, missingBatchKey.split(","), hydratedBatchMessages);
  }, [traceCacheKey, missingBatchKey, hydratedBatchMessages]);

  const messagesById = new Map<string, BotChatMessage>();
  for (const [id, msg] of activeLoaded) {
    messagesById.set(id, msg);
  }
  for (const msg of hydratedBatchMessages ?? []) {
    messagesById.set(msg.id, msg);
  }
  for (const msg of messages) {
    messagesById.set(msg.id, msg);
  }

  const renderBotMention = (ref: ChatMarkdownContextReference) =>
    renderBotMentionReference(ref, botsByHandle, props.onOpenBotProfile);

  const renderSentMessage = (row: Extract<TimelineRow, { kind: "sent-message" }>) => {
    const ref = row.botMessage;
    if (!ref) return null;
    const persisted = messagesById.get(ref.messageId);
    const effectiveRoomId = persisted ? persisted.roomId : ref.roomId;
    const isOtherConversation = effectiveRoomId !== undefined && effectiveRoomId !== activeRoomId;
    const bubbleText = persisted?.text ?? (row.text.trim().length > 0 ? row.text : null);
    if (bubbleText !== null) {
      const senderBot =
        (persisted?.botId ? botsById.get(persisted.botId) : undefined) ??
        (ref.botId ? botsById.get(ref.botId as BotId) : undefined) ??
        traceBot;
      const accent = senderBot ? botAccentInlineStyles(senderBot.accentColor) : null;
      return (
        <div className="flex justify-start gap-2.5 py-0.5">
          {senderBot ? (
            <button
              type="button"
              data-bot-profile-trigger={senderBot.id}
              aria-label={gt("Open {name}'s profile", { name: senderBot.name })}
              onClick={(event) =>
                props.onOpenBotProfile?.(senderBot.id, {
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
          ) : null}
          <div className="min-w-0 max-w-[85%] rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-sm text-foreground">
            <div className="mb-1 flex items-center gap-1.5 text-xs">
              {senderBot ? (
                <button
                  type="button"
                  data-bot-profile-trigger={senderBot.id}
                  onClick={(event) =>
                    props.onOpenBotProfile?.(senderBot.id, {
                      rect: event.currentTarget.getBoundingClientRect(),
                      preferredSide: "right",
                    })
                  }
                  style={accent?.textStyle}
                  className="font-semibold hover:underline"
                >
                  {senderBot.name}
                </button>
              ) : null}
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0 text-3xs text-muted-foreground">
                <SendHorizontalIcon aria-hidden className="size-2.5" />
                {isOtherConversation ? (
                  effectiveRoomId === null ? (
                    <T>Sent message to DM</T>
                  ) : (
                    <T>Sent message to another channel</T>
                  )
                ) : (
                  <T>Sent to chat</T>
                )}
              </span>
            </div>
            <ChatMarkdown
              text={bubbleText}
              cwd={cwd}
              environmentId={environmentId}
              extensions={mentionExtensions}
              renderContextReference={renderBotMention}
              lineBreaks
            />
            {persisted?.actionRef ? (
              <BotBubbledActionCard
                environmentId={persisted.environmentId ?? environmentId}
                actionRef={persisted.actionRef}
              />
            ) : null}
          </div>
        </div>
      );
    }

    return (
      <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1 text-xs text-muted-foreground">
        <SendHorizontalIcon aria-hidden className="size-3 shrink-0" />
        {isOtherConversation ? (
          effectiveRoomId === null ? (
            <T>Sent message to DM</T>
          ) : (
            <T>Sent message to another channel</T>
          )
        ) : (
          <T>Sent to chat</T>
        )}
      </div>
    );
  };

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  const renderHtmlRender = () => (
    <p className="chat-content-lane text-xs text-muted-foreground">
      {providerThreadId ? (
        <button
          type="button"
          onClick={() => openThread(providerThreadId)}
          className="underline hover:text-foreground"
        >
          <T>Open the bot's thread to see this visual.</T>
        </button>
      ) : (
        <T>Visual preview is not rendered in Agent trace.</T>
      )}
    </p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {activeRoom && memberBots.length > 1 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2">
          <span className="mr-1 text-2xs text-muted-foreground">
            <T>Agent</T>
          </span>
          {memberBots.map((bot) => {
            const active = traceBot?.id === bot.id;
            const hasSession = activeRoom.roomSessionThreadIds?.[bot.id] !== undefined;
            return (
              <button
                key={bot.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedBotId(bot.id)}
                className={cn(
                  "flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs transition-colors",
                  active
                    ? cn(
                        "border-transparent font-medium",
                        botAccentClasses(bot.accentColor).mentionPill,
                      )
                    : "border-border/70 bg-muted/30 text-muted-foreground hover:bg-muted/60",
                )}
              >
                <span>{bot.avatarEmoji ?? "🤖"}</span>
                <span className="max-w-28 truncate">{bot.name}</span>
                {hasSession ? (
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {activeRoom
        ? (() => {
            const roomEventNotices = messages.filter(
              (msg) => msg.role === "system" && msg.kind === "event_notice",
            );
            if (roomEventNotices.length === 0) return null;
            return (
              <details className="shrink-0 border-b border-border/60 bg-muted/20 px-4 py-2 text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground select-none hover:text-foreground">
                  {roomEventNotices.length === 1
                    ? gt("1 channel event notice")
                    : gt("{count} channel event notices", { count: roomEventNotices.length })}
                </summary>
                <div className="mt-2 max-h-40 space-y-1.5 overflow-y-auto">
                  {roomEventNotices.map((notice) => (
                    <div
                      key={notice.id}
                      className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs"
                    >
                      <ChatMarkdown
                        text={notice.text}
                        cwd={cwd}
                        environmentId={environmentId}
                        extensions={mentionExtensions}
                        renderContextReference={renderBotMention}
                        lineBreaks
                      />
                    </div>
                  ))}
                </div>
              </details>
            );
          })()
        : null}

      {traceBot === null ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <ActivityIcon className="mb-3 size-8 text-muted-foreground/60" />
          <p className="text-sm font-medium text-foreground">
            <T>No agent to trace yet</T>
          </p>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            <T>Send a message and this bot's live agent trajectory will appear here.</T>
          </p>
        </div>
      ) : providerThreadId !== null && thread !== null ? (
        <ReadOnlyThreadTimeline
          // No ":" so the timeline finds no environment thread behind the key.
          threadKey={`bot-trace-${encodeURIComponent(traceBot.id)}-${encodeURIComponent(providerThreadId)}`}
          deferredWorkThreadRef={threadRef ?? undefined}
          projection={thread.projection}
          historyControls={historyControls}
          turnItemSource={turnItemSource}
          attachmentUrls={NO_ATTACHMENT_URLS}
          onImageExpand={ignore}
          onFileOpen={ignore}
          onOpenThread={openThread}
          environmentId={environmentId}
          markdownCwd={cwd}
          renderSentMessage={renderSentMessage}
          renderHtmlRender={renderHtmlRender}
        >
          {() => null}
        </ReadOnlyThreadTimeline>
      ) : (
        <RecordedTraceFallback
          environmentId={environmentId}
          traceBot={traceBot}
          messages={messages}
          allBots={allBots}
          cwd={cwd}
          loading={providerThreadId !== null && thread === null}
          onOpenBotProfile={props.onOpenBotProfile}
        />
      )}
    </div>
  );
}

function RecordedTraceFallback(props: {
  readonly environmentId: EnvironmentId;
  readonly traceBot: Bot;
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly allBots: ReadonlyArray<Bot>;
  readonly cwd?: string | undefined;
  readonly loading: boolean;
  readonly onOpenBotProfile?: ((botId: BotId, anchor?: BotProfileAnchor) => void) | undefined;
}) {
  const { traceBot, messages, allBots } = props;
  const gt = useGT();
  const botsByHandle = new Map(allBots.map((bot) => [bot.handle.toLowerCase(), bot]));
  const mentionExtensions = botMentionMarkdownExtensions(allBots);
  const accent = botAccentClasses(traceBot.accentColor);
  const renderBotMention = (ref: ChatMarkdownContextReference) =>
    renderBotMentionReference(ref, botsByHandle, props.onOpenBotProfile);
  const steps = messages.filter(
    (message) =>
      message.botId === traceBot.id &&
      message.kind !== "dream_summary" &&
      (message.visibility === "monologue" ||
        message.kind === "thread_dispatch" ||
        (message.visibility === "visible" && message.kind === "bot_message")),
  );

  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-3">
        <div
          className={cn(
            "flex items-center gap-2 rounded-lg border border-border/60 px-3 py-2",
            accent.banner,
          )}
        >
          {props.loading ? <Spinner size="sm" /> : <ActivityIcon className="size-4" />}
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <Var>{traceBot.name}</Var>
              <span className="text-xs text-muted-foreground">@{traceBot.handle}</span>
            </p>
            <p className="text-2xs text-muted-foreground">
              <T>Live provider trace appears here once this bot runs a turn.</T>
            </p>
          </div>
        </div>

        {steps.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-muted/20 p-6 text-center">
            <p className="text-sm font-medium text-foreground">
              <T>No recorded steps yet</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>Reasoning steps and sent messages show up here as the bot works.</T>
            </p>
          </div>
        ) : (
          steps.map((message) => {
            const isDispatch = message.kind === "thread_dispatch";
            const isReasoning = message.visibility === "monologue" && !isDispatch;
            if (isDispatch) {
              return (
                <div key={message.id} className="flex gap-2.5">
                  <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-muted-foreground">
                    <GitBranchIcon className="size-3" />
                  </span>
                  <div className="min-w-0 flex-1 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                    <div className="mb-0.5 flex items-center gap-1.5 text-2xs font-medium text-foreground">
                      <T>Worker thread</T>
                    </div>
                    <p>{message.text}</p>
                  </div>
                </div>
              );
            }
            if (isReasoning) {
              return (
                <div key={message.id} className="flex gap-2.5">
                  <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-muted-foreground">
                    <BrainIcon className="size-3" />
                  </span>
                  <div className="min-w-0 flex-1 rounded-lg border border-dashed border-border/80 bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
                    <div className="mb-1 flex items-center gap-1.5 text-2xs">
                      <AtSignIcon className="size-3" />
                      <span>
                        <T>Reasoning</T>
                      </span>
                    </div>
                    <ChatMarkdown
                      text={message.text}
                      cwd={props.cwd}
                      environmentId={props.environmentId}
                      className="text-muted-foreground"
                      extensions={mentionExtensions}
                      renderContextReference={renderBotMention}
                      lineBreaks
                    />
                  </div>
                </div>
              );
            }
            return (
              <div key={message.id} className="flex justify-start gap-2.5">
                <button
                  type="button"
                  aria-label={gt("Open {name}", { name: traceBot.name })}
                  onClick={(event) =>
                    props.onOpenBotProfile?.(traceBot.id, {
                      rect: event.currentTarget.getBoundingClientRect(),
                      preferredSide: "right",
                    })
                  }
                  className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                >
                  {traceBot.avatarEmoji ?? "🤖"}
                </button>
                <div className="max-w-[82%] rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-sm text-foreground">
                  <div className="mb-1 flex items-center gap-1.5 text-xs">
                    <span className={cn("font-semibold", accent.text)}>{traceBot.name}</span>
                    <span className="rounded bg-muted px-1.5 py-0 text-3xs text-muted-foreground">
                      <T>Sent to chat</T>
                    </span>
                  </div>
                  <ChatMarkdown
                    text={message.text}
                    cwd={props.cwd}
                    environmentId={props.environmentId}
                    extensions={mentionExtensions}
                    renderContextReference={renderBotMention}
                    lineBreaks
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
