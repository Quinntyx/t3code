import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotThreadLifetime,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  ChevronRightIcon,
  CrownIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useEnvironmentEvents } from "../../state/bots";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { BotProfileTab } from "./BotProfileModal";
import {
  botAccentClasses,
  deriveBotInlineStatus,
  formatBotLifetimeDisplay,
  parseNowMinuteMs,
  resolveBotPresenceStatus,
  unwrapBotCommandResult,
} from "./bots.logic";

const PRESENCE_DOT_CLASS: Record<"working" | "active" | "reactive" | "attention", string> = {
  working: "bg-warning",
  active: "bg-success",
  attention: "bg-destructive",
  reactive: "border-2 border-muted-foreground/70 bg-sidebar",
};

const INLINE_TONE_RANK = { attention: 0, working: 1, active: 2, idle: 3 } as const;

function BotPresenceDot(props: {
  readonly bot: Bot;
  readonly className?: string;
  readonly ringClassName?: string | undefined;
}) {
  const presence = resolveBotPresenceStatus(props.bot);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2",
        props.ringClassName ?? "ring-sidebar",
        PRESENCE_DOT_CLASS[presence],
        props.className,
      )}
    />
  );
}

export function BotAvatar(props: {
  readonly bot: Bot;
  readonly size?: "sm" | "md" | "lg";
  readonly ringClassName?: string | undefined;
}) {
  const size = props.size ?? "md";
  return (
    <span
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted",
        size === "lg" ? "size-14 text-2xl" : size === "md" ? "size-9 text-base" : "size-7 text-sm",
      )}
    >
      <span aria-hidden="true">{props.bot.avatarEmoji ?? "🤖"}</span>
      <BotPresenceDot bot={props.bot} ringClassName={props.ringClassName} />
    </span>
  );
}

function countExpiredThreads(
  botId: BotId,
  threadBotMap: Readonly<Record<string, BotId>>,
  threadLifetimes: Readonly<Record<string, BotThreadLifetime>>,
) {
  let count = 0;
  for (const [threadId, owner] of Object.entries(threadBotMap)) {
    if (owner !== botId) continue;
    const lifetime = threadLifetimes[threadId];
    if (lifetime?.expiredAt && !lifetime.settledAt) count += 1;
  }
  return count;
}

export interface BotRightPanelProps {
  readonly environmentId: EnvironmentId;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenBotProfile: (botId: BotId) => void;
  readonly onEditBotProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
}

export function BotRightPanel({
  environmentId,
  activeBot,
  activeRoom,
  bots,
  threadBotMap,
  threadLifetimes,
  onOpenBotProfile,
  onEditBotProfile,
  onEditRoom,
  onAddBotsToRoom,
  onOpenChannelListeners,
}: BotRightPanelProps) {
  if (activeRoom) {
    return (
      <ChannelPanel
        environmentId={environmentId}
        room={activeRoom}
        bots={bots}
        threadBotMap={threadBotMap}
        threadLifetimes={threadLifetimes}
        onOpenBotProfile={onOpenBotProfile}
        onAddBotsToRoom={onAddBotsToRoom}
        onOpenChannelListeners={onOpenChannelListeners}
        onEditRoom={onEditRoom}
      />
    );
  }
  if (activeBot) {
    return (
      <DmPanel
        environmentId={environmentId}
        bot={activeBot}
        threadBotMap={threadBotMap}
        threadLifetimes={threadLifetimes}
        onEditBotProfile={onEditBotProfile}
      />
    );
  }
  return null;
}

function ChannelPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom;
  readonly bots: ReadonlyArray<Bot>;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenBotProfile: (botId: BotId) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
  readonly onEditRoom: (room: BotRoom) => void;
}) {
  const { environmentId, room, bots, threadBotMap, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();

  const { sources, listeners } = useEnvironmentEvents(environmentId);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled);
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener);
  const canManageListeners = useAtomValue(
    serverEnvironment.upsertEventListener.permissionAtom(environmentId),
  );
  const canEditRoom = useAtomValue(serverEnvironment.upsertBotRoom.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);

  const memberBots = room.memberBotIds
    .map((botId) => bots.find((bot) => bot.id === botId) ?? null)
    .filter((bot): bot is Bot => bot !== null);

  const activeListenerCountByBot = new Map<BotId, number>();
  for (const listener of listeners) {
    if (!listener.enabled || listener.owner.kind !== "bot") continue;
    activeListenerCountByBot.set(
      listener.owner.botId,
      (activeListenerCountByBot.get(listener.owner.botId) ?? 0) + 1,
    );
  }

  const members = memberBots
    .map((bot) => {
      const status = deriveBotInlineStatus(
        {
          bot,
          expiredThreadCount: countExpiredThreads(bot.id, threadBotMap, threadLifetimes),
          activeListenerCount: activeListenerCountByBot.get(bot.id) ?? 0,
        },
        m,
      );
      return { bot, status, isLead: room.leadBotId === bot.id };
    })
    .sort((a, b) => {
      if (a.isLead !== b.isLead) return a.isLead ? -1 : 1;
      const rank = INLINE_TONE_RANK[a.status.tone] - INLINE_TONE_RANK[b.status.tone];
      if (rank !== 0) return rank;
      return a.bot.name.localeCompare(b.bot.name);
    });

  const roomListeners = listeners.filter(
    (listener) =>
      (listener.owner.kind === "room" && listener.owner.roomId === room.id) ||
      (listener.action.kind === "room_message" && listener.action.roomId === room.id) ||
      (listener.scope.kind === "channel" && listener.scope.roomId === room.id),
  );

  const runAction = async <A, E>(label: string, fn: () => Promise<AtomCommandResult<A, E>>) => {
    setBusy(true);
    const result = await fn();
    setBusy(false);
    unwrapBotCommandResult(result, label, m);
  };

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col overflow-y-auto border-l border-border/70 bg-sidebar/40">
      <section className="space-y-1 border-b border-border/70 p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <T>Members</T>
            <span className="text-2xs text-muted-foreground/80">{members.length}</span>
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Add bots to channel")}
            disabled={!canEditRoom}
            onClick={() => props.onAddBotsToRoom(room)}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </div>
        {members.length === 0 ? (
          <p className="px-0.5 py-2 text-xs text-muted-foreground">
            <T>No bots in this channel yet.</T>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {members.map(({ bot, status, isLead }) => (
              <li key={bot.id}>
                <button
                  type="button"
                  onClick={() => props.onOpenBotProfile(bot.id)}
                  className="group flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                >
                  <BotAvatar bot={bot} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span
                        className={cn(
                          "truncate text-sm font-medium",
                          botAccentClasses(bot.accentColor).text,
                        )}
                      >
                        {bot.name}
                      </span>
                      {isLead ? (
                        <CrownIcon
                          className="size-3 shrink-0 text-warning"
                          aria-label={gt("Channel lead")}
                        />
                      ) : null}
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">
                      {status.label}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-1 p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <T>Channel hooks</T>
            <span className="text-2xs text-muted-foreground/80">{roomListeners.length}</span>
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!canManageListeners}
            onClick={() => props.onOpenChannelListeners(room)}
          >
            <PlusIcon className="mr-1 size-3" />
            <T>Add listener</T>
          </Button>
        </div>
        {roomListeners.length === 0 ? (
          <p className="px-0.5 py-1 text-xs text-muted-foreground">
            <T>No hooks publish into this channel yet.</T>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {roomListeners.map((listener) => (
              <li
                key={listener.id}
                className="flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs hover:bg-accent/40"
              >
                <BellIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground">
                    {listener.name}
                  </span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {sources.find((source) => source.id === listener.sourceId)?.name ??
                      listener.eventTypePattern}
                    {" · "}
                    {listener.action.kind === "room_message" ? (
                      <T>Posts to channel</T>
                    ) : (
                      listener.action.kind
                    )}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-micro"
                  disabled={busy || !canManageListeners}
                  aria-label={listener.enabled ? gt("Pause hook") : gt("Resume hook")}
                  onClick={() =>
                    void runAction(gt("Could not update hook"), () =>
                      setListenerEnabled({
                        environmentId,
                        input: { listenerId: listener.id, enabled: !listener.enabled },
                      }),
                    )
                  }
                >
                  {listener.enabled ? (
                    <PauseIcon className="size-3" />
                  ) : (
                    <PlayIcon className="size-3" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-micro"
                  disabled={busy || !canManageListeners}
                  aria-label={gt("Delete hook")}
                  onClick={() =>
                    void runAction(gt("Could not delete hook"), () =>
                      deleteListener({ environmentId, input: { listenerId: listener.id } }),
                    )
                  }
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={() => props.onEditRoom(room)}
          className="mt-1 flex w-full items-center gap-1 px-1.5 py-1 text-2xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRightIcon className="size-3" />
          <T>Channel settings</T>
        </button>
      </section>
    </aside>
  );
}

function DmPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onEditBotProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
}) {
  const { environmentId, bot, threadBotMap, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const accent = botAccentClasses(bot.accentColor);

  const { listeners } = useEnvironmentEvents(environmentId);
  const threadTitles = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell.title]),
  );
  const extendLifetime = useAtomCommand(serverEnvironment.extendBotThreadLifetime);
  const canExtendLifetime = useAtomValue(
    serverEnvironment.extendBotThreadLifetime.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);

  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
  const status = deriveBotInlineStatus(
    {
      bot,
      expiredThreadCount: countExpiredThreads(bot.id, threadBotMap, threadLifetimes),
      activeListenerCount: botListeners.filter((listener) => listener.enabled).length,
    },
    m,
  );

  const ownedThreads = Object.entries(threadBotMap)
    .filter(([, botId]) => botId === bot.id)
    .map(([threadId]) => ({
      threadId: threadId as ThreadId,
      lifetime: threadLifetimes[threadId] ?? null,
    }))
    .filter((entry) => entry.lifetime === null || entry.lifetime.settledAt === null)
    .slice(0, 4);

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col overflow-y-auto border-l border-border/70 bg-sidebar/40">
      <div className={cn("h-16 shrink-0", accent.banner)} />

      <div className="space-y-2 px-3 pt-0">
        <div className="-mt-7 flex items-end justify-between gap-2">
          <span className="rounded-full ring-4 ring-sidebar">
            <BotAvatar bot={bot} size="lg" />
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => props.onEditBotProfile(bot.id, "profile")}
          >
            <T>Edit profile</T>
          </Button>
        </div>

        <div className="space-y-0.5">
          <h2 className={cn("truncate text-base font-semibold", accent.text)}>{bot.name}</h2>
          <p className="truncate text-xs text-muted-foreground">@{bot.handle}</p>
          <p className="text-xs text-muted-foreground">{status.label}</p>
        </div>

        {bot.description ? (
          <p className="text-xs text-muted-foreground">{bot.description}</p>
        ) : null}
      </div>

      <section className="mt-3 space-y-1 border-t border-border/70 p-3">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <T>Working on</T>
        </h3>
        {ownedThreads.length === 0 ? (
          <p className="px-0.5 py-1 text-xs text-muted-foreground">
            <T>No active worker threads.</T>
          </p>
        ) : (
          <ul className="space-y-1">
            {ownedThreads.map(({ threadId, lifetime }) => {
              const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
              return (
                <li
                  key={threadId}
                  className="space-y-1 rounded-lg border border-border/60 bg-background/60 p-2"
                >
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => openThread(threadId)}
                      className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
                    >
                      {threadTitles.get(threadId) ?? threadId}
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-micro"
                      aria-label={gt("Open worker thread")}
                      onClick={() => openThread(threadId)}
                    >
                      <ExternalLinkIcon className="size-3" />
                    </Button>
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    {display ? (
                      <span
                        className={cn(
                          "rounded border px-1.5 text-3xs",
                          display.tone === "expired"
                            ? "border-destructive/50 text-destructive"
                            : display.tone === "urgent"
                              ? "border-warning/50 text-warning"
                              : "border-border text-muted-foreground",
                        )}
                      >
                        {display.label}
                      </span>
                    ) : (
                      <span />
                    )}
                    {lifetime && lifetime.settledAt === null ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="micro"
                        disabled={busy || !canExtendLifetime}
                        onClick={() => {
                          setBusy(true);
                          void extendLifetime({
                            environmentId,
                            input: { threadId, additionalMinutes: 30 },
                          })
                            .then((result) => {
                              unwrapBotCommandResult(result, gt("Could not extend lifetime"), m);
                            })
                            .finally(() => setBusy(false));
                        }}
                      >
                        <T>+30m</T>
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="w-full justify-start"
          onClick={() => props.onEditBotProfile(bot.id, "threads")}
        >
          <ChevronRightIcon className="mr-1 size-3" />
          <T>View all in profile</T>
        </Button>
      </section>

      <section className="space-y-1 border-t border-border/70 p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <T>Listeners</T>
          </h3>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Add listener")}
            onClick={() => props.onEditBotProfile(bot.id, "listeners")}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </div>
        {botListeners.length === 0 ? (
          <p className="px-0.5 py-1 text-xs text-muted-foreground">
            <T>Reactive only, no listeners attached.</T>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {botListeners.map((listener) => (
              <li
                key={listener.id}
                className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs"
              >
                <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{listener.name}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
