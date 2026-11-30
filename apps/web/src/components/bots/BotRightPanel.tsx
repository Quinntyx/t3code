import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotThreadLifetime,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  ChevronRightIcon,
  CrownIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import { useEnvironmentEvents } from "../../state/bots";
import { useProjects, useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import type { BotProfileTab } from "./BotProfileModal";
import {
  BotThreadActivityCard,
  isThreadShellRunning,
  isThreadShellWaiting,
} from "./BotThreadActivityCard";
import {
  botAccentInlineStyles,
  type BotProfileAnchor,
  deriveBotInlineStatus,
  formatEventSourceDisplayName,
  formatListenerActionLabel,
  formatProjectActivitySummary,
  resolveBotPresenceStatus,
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
      {props.bot.avatarImage ? (
        <img src={props.bot.avatarImage} alt="" className="size-full rounded-full object-cover" />
      ) : (
        <span aria-hidden="true">{props.bot.avatarEmoji ?? "🤖"}</span>
      )}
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
  readonly onOpenBotProfile: (botId: BotId, anchor?: BotProfileAnchor) => void;
  readonly onEditBotProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
  readonly onClose?: (() => void) | undefined;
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
  onClose,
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
        onClose={onClose}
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
        onClose={onClose}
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
  readonly onOpenBotProfile: (botId: BotId, anchor?: BotProfileAnchor) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const { environmentId, room, bots, threadBotMap, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();

  const { sources, listeners } = useEnvironmentEvents(environmentId);
  const projectsById = new Map(
    useProjects()
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const threadShellsById = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell]),
  );
  const canManageListeners = useAtomValue(
    serverEnvironment.upsertEventListener.permissionAtom(environmentId),
  );
  const canEditRoom = useAtomValue(serverEnvironment.upsertBotRoom.permissionAtom(environmentId));

  const memberIds = new Set<string>(room.memberBotIds);
  if (room.leadBotId) memberIds.add(room.leadBotId);
  const memberBots = bots.filter((bot) => memberIds.has(bot.id));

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
      const openThreadEntries = Object.entries(threadBotMap)
        .filter(([, owner]) => owner === bot.id)
        .filter(([threadId]) => {
          const lifetime = threadLifetimes[threadId];
          return lifetime === undefined || lifetime.settledAt === null;
        })
        .map(([threadId]) => {
          const shell = threadShellsById.get(threadId as ThreadId);
          const project = shell?.projectId ? (projectsById.get(shell.projectId) ?? null) : null;
          return {
            projectName: project?.title ?? null,
            isRunning: isThreadShellRunning(shell),
            isWaiting: isThreadShellWaiting(shell),
          };
        });
      const projectActivitySummary = formatProjectActivitySummary(openThreadEntries, m);
      const status = deriveBotInlineStatus(
        {
          bot,
          expiredThreadCount: countExpiredThreads(bot.id, threadBotMap, threadLifetimes),
          activeListenerCount: activeListenerCountByBot.get(bot.id) ?? 0,
          projectActivitySummary,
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

  // Only show hooks owned by or publishing directly into this channel (bot-owned listeners live on bot profiles).
  const roomListeners = listeners.filter(
    (listener) =>
      (listener.owner.kind === "room" && listener.owner.roomId === room.id) ||
      (listener.action.kind === "room_message" && listener.action.roomId === room.id),
  );

  return (
    <aside className="flex h-full w-72 max-w-[85vw] shrink-0 flex-col overflow-y-auto border-l border-border/70 bg-sidebar/40 max-lg:absolute max-lg:inset-y-0 max-lg:end-0 max-lg:z-30 max-lg:bg-background max-lg:shadow-lg">
      <section className="space-y-1 border-b border-border/70 p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <T>Members</T>
            <span className="text-2xs text-muted-foreground/80">{members.length}</span>
          </h2>
          <div className="flex items-center gap-0.5">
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
            {props.onClose ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="lg:hidden"
                aria-label={gt("Close inspector")}
                onClick={props.onClose}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>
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
                  onClick={(event) =>
                    props.onOpenBotProfile(bot.id, {
                      rect: event.currentTarget.getBoundingClientRect(),
                      preferredSide: "left",
                    })
                  }
                  className="group flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                >
                  <BotAvatar bot={bot} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span
                        style={botAccentInlineStyles(bot.accentColor).textStyle}
                        className="truncate text-sm font-medium"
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
            <T>Manage</T>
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
                className="flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs"
              >
                <BellIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-medium text-foreground">{listener.name}</span>
                    {!listener.enabled ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0 text-3xs text-muted-foreground">
                        <T>Paused</T>
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {(() => {
                      if (listener.sourceId === null) return listener.eventTypePattern;
                      const matched = sources.find((source) => source.id === listener.sourceId);
                      return matched
                        ? formatEventSourceDisplayName(matched, m)
                        : listener.eventTypePattern;
                    })()}
                    {" · "}
                    {formatListenerActionLabel(listener.action, m)}
                  </span>
                </span>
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
  readonly onClose?: (() => void) | undefined;
}) {
  const { environmentId, bot, threadBotMap, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const accentStyle = botAccentInlineStyles(bot.accentColor);

  const { listeners } = useEnvironmentEvents(environmentId);
  const projectsById = new Map(
    useProjects()
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const threadShellsById = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell]),
  );

  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
  const ownedThreads = Object.entries(threadBotMap)
    .filter(([, botId]) => botId === bot.id)
    .map(([threadId]) => ({
      threadId: threadId as ThreadId,
      lifetime: threadLifetimes[threadId] ?? null,
      shell: threadShellsById.get(threadId as ThreadId),
    }))
    .filter((entry) => entry.lifetime === null || entry.lifetime.settledAt === null)
    .slice(0, 4);

  const projectActivitySummary = formatProjectActivitySummary(
    ownedThreads.map(({ shell }) => {
      const project = shell?.projectId ? (projectsById.get(shell.projectId) ?? null) : null;
      return {
        projectName: project?.title ?? null,
        isRunning: isThreadShellRunning(shell),
        isWaiting: isThreadShellWaiting(shell),
      };
    }),
    m,
  );

  const status = deriveBotInlineStatus(
    {
      bot,
      expiredThreadCount: countExpiredThreads(bot.id, threadBotMap, threadLifetimes),
      activeListenerCount: botListeners.filter((listener) => listener.enabled).length,
      projectActivitySummary,
    },
    m,
  );

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  return (
    <aside className="flex h-full w-72 max-w-[85vw] shrink-0 flex-col overflow-y-auto border-l border-border/70 bg-sidebar/40 max-lg:absolute max-lg:inset-y-0 max-lg:end-0 max-lg:z-30 max-lg:bg-background max-lg:shadow-lg">
      <div className="relative h-16 shrink-0" style={accentStyle.bannerSolidStyle}>
        {props.onClose ? (
          <Button
            type="button"
            variant="overlay"
            size="icon-xs"
            className="absolute top-2 end-2 lg:hidden"
            aria-label={gt("Close inspector")}
            onClick={props.onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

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
          <h2 className="truncate text-base font-semibold" style={accentStyle.textStyle}>
            {bot.name}
          </h2>
          <p className="truncate text-xs text-muted-foreground">@{bot.handle}</p>
          <p className="text-xs text-muted-foreground">{status.label}</p>
        </div>

        {bot.description ? (
          <p className="text-xs text-muted-foreground">{bot.description}</p>
        ) : null}
      </div>

      {ownedThreads.length > 0 ? (
        <div className="mt-3 space-y-2 border-t border-border/70 p-3">
          {ownedThreads.map(({ threadId, lifetime, shell }) => (
            <BotThreadActivityCard
              key={threadId}
              environmentId={environmentId}
              threadId={threadId}
              shell={shell}
              project={shell?.projectId ? (projectsById.get(shell.projectId) ?? null) : null}
              lifetime={lifetime}
              compact
              onOpen={openThread}
            />
          ))}
        </div>
      ) : null}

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
            <T>None</T>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {botListeners.map((listener) => (
              <li
                key={listener.id}
                className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs"
              >
                <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{listener.name}</span>
                {!listener.enabled ? (
                  <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                    <T>Paused</T>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
