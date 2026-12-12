import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotThreadLifetime,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  ChevronRightIcon,
  CrownIcon,
  InboxIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import type { CSSProperties } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useProjects, useThreadShells } from "../../state/entities";
import { useOpenEnvironmentThread } from "../../state/linkedThreadView";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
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
  formatBotModelDisplayName,
  formatEventSourceDisplayName,
  formatListenerActionLabel,
  formatProjectActivitySummary,
  formatQueuedUpdateCount,
  resolveBotPresenceStatus,
  resolveThreadAssignments,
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

function countExpiredThreads(botId: BotId, assignments: ReadonlyArray<BotThreadLifetime>) {
  let count = 0;
  for (const lifetime of assignments) {
    if (lifetime.botId !== botId) continue;
    if (lifetime.expiredAt && !lifetime.settledAt) count += 1;
  }
  return count;
}

export interface BotRightPanelProps {
  readonly environmentId: EnvironmentId;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly threadAssignments?: ReadonlyArray<BotThreadLifetime> | undefined;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly open?: boolean;
  readonly animated?: boolean;
  readonly animationDurationMs?: number;
  readonly onOpenBotProfile: (botId: BotId, anchor?: BotProfileAnchor) => void;
  readonly onEditBotProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
  readonly onClose?: (() => void) | undefined;
}

function panelAnimationStyle(open: boolean, animated: boolean, durationMs: number): CSSProperties {
  return {
    width: open ? "18rem" : "0rem",
    opacity: open ? 1 : 0,
    transitionDuration: animated ? `${durationMs}ms` : undefined,
  };
}

function panelClassName(animated: boolean): string {
  return cn(
    "flex h-full max-w-[85vw] shrink-0 flex-col overflow-x-hidden overflow-y-auto border-l border-border/70 bg-sidebar max-lg:absolute max-lg:inset-y-0 max-lg:end-0 max-lg:z-30 max-lg:bg-background max-lg:shadow-lg",
    animated && "transition-[width,opacity] ease-out",
  );
}

export function BotRightPanel({
  environmentId,
  activeBot,
  activeRoom,
  bots,
  threadAssignments,
  threadLifetimes,
  open = true,
  animated = false,
  animationDurationMs = 0,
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
        threadAssignments={resolveThreadAssignments(threadAssignments, threadLifetimes)}
        open={open}
        animated={animated}
        animationDurationMs={animationDurationMs}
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
        threadAssignments={resolveThreadAssignments(threadAssignments, threadLifetimes)}
        open={open}
        animated={animated}
        animationDurationMs={animationDurationMs}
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
  readonly threadAssignments: ReadonlyArray<BotThreadLifetime>;
  readonly open: boolean;
  readonly animated: boolean;
  readonly animationDurationMs: number;
  readonly onOpenBotProfile: (botId: BotId, anchor?: BotProfileAnchor) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onOpenChannelListeners: (room: BotRoom) => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const { environmentId, room, bots, threadAssignments } = props;
  const gt = useGT();
  const m = useMessages();

  const { sources, listeners } = useEnvironmentEvents(environmentId);
  const projectsByEnvKey = new Map(
    useProjects().map((project) => [`${project.environmentId}\0${project.id}`, project]),
  );
  const threadShellsByEnvKey = new Map(
    useThreadShells().map((shell) => [`${shell.environmentId}\0${shell.id}`, shell]),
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
      const openThreadEntries = threadAssignments
        .filter((lifetime) => lifetime.botId === bot.id)
        .filter((lifetime) => lifetime.settledAt === null)
        .map((lifetime) => {
          const workerEnvId = lifetime.environmentId ?? environmentId;
          const shell = threadShellsByEnvKey.get(`${workerEnvId}\0${lifetime.threadId}`);
          const project = shell?.projectId
            ? (projectsByEnvKey.get(`${workerEnvId}\0${shell.projectId}`) ?? null)
            : null;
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
          expiredThreadCount: countExpiredThreads(bot.id, threadAssignments),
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
    <aside
      className={panelClassName(props.animated)}
      style={panelAnimationStyle(props.open, props.animated, props.animationDurationMs)}
    >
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
                  data-bot-profile-trigger={bot.id}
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
  readonly threadAssignments: ReadonlyArray<BotThreadLifetime>;
  readonly open: boolean;
  readonly animated: boolean;
  readonly animationDurationMs: number;
  readonly onEditBotProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const { environmentId, bot, threadAssignments } = props;
  const gt = useGT();
  const m = useMessages();
  const openEnvironmentThread = useOpenEnvironmentThread(environmentId);
  const accentStyle = botAccentInlineStyles(bot.accentColor);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const environmentSettings = useEnvironmentSettings(environmentId);
  const inbox = useBotInbox(environmentId, bot.id);

  const { listeners } = useEnvironmentEvents(environmentId);
  const projectsByEnvKey = new Map(
    useProjects().map((project) => [`${project.environmentId}\0${project.id}`, project]),
  );
  const threadShellsByEnvKey = new Map(
    useThreadShells().map((shell) => [`${shell.environmentId}\0${shell.id}`, shell]),
  );

  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
  const ownedThreads = threadAssignments
    .filter((lifetime) => lifetime.botId === bot.id)
    .map((lifetime) => {
      // An assigned thread can live on another machine, so its shell and project follow it there.
      const workerEnvId = lifetime.environmentId ?? environmentId;
      const shell = threadShellsByEnvKey.get(`${workerEnvId}\0${lifetime.threadId}`);
      return {
        key: `${workerEnvId}\0${lifetime.threadId}`,
        threadId: lifetime.threadId,
        workerEnvId,
        lifetime,
        shell,
        project: shell?.projectId
          ? (projectsByEnvKey.get(`${workerEnvId}\0${shell.projectId}`) ?? null)
          : null,
      };
    })
    .filter((entry) => entry.lifetime.settledAt === null)
    .slice(0, 4);

  const projectActivitySummary = formatProjectActivitySummary(
    ownedThreads.map(({ shell, project }) => ({
      projectName: project?.title ?? null,
      isRunning: isThreadShellRunning(shell),
      isWaiting: isThreadShellWaiting(shell),
    })),
    m,
  );

  const status = deriveBotInlineStatus(
    {
      bot,
      expiredThreadCount: countExpiredThreads(bot.id, threadAssignments),
      activeListenerCount: botListeners.filter((listener) => listener.enabled).length,
      projectActivitySummary,
    },
    m,
  );

  const openThread = (threadId: ThreadId, targetEnvironmentId: EnvironmentId) => {
    const shell = threadShellsByEnvKey.get(`${targetEnvironmentId}\0${threadId}`);
    openEnvironmentThread({
      environmentId: targetEnvironmentId,
      threadId,
      title: shell?.title ?? null,
    });
  };

  const providerEntry = providerInstanceEntriesFor(providers, environmentSettings, null).find(
    (entry) => entry.instanceId === bot.modelSelection.instanceId,
  );
  const modelName = formatBotModelDisplayName(bot.modelSelection, providers);
  const inboxEvents = inbox.data?.events ?? [];
  const queuedCount = Math.max(bot.pendingSilentCount, inboxEvents.length);

  return (
    <aside
      className={panelClassName(props.animated)}
      style={panelAnimationStyle(props.open, props.animated, props.animationDurationMs)}
    >
      <div className="relative h-16 shrink-0" style={accentStyle.bannerSolidStyle}>
        <div className="absolute top-2.5 end-2.5 flex items-center gap-1">
          <Button
            type="button"
            variant="overlay"
            size="xs"
            onClick={() => props.onEditBotProfile(bot.id, "profile")}
          >
            <PencilIcon aria-hidden="true" className="me-1 size-3" />
            <T>Edit profile</T>
          </Button>
          {props.onClose ? (
            <Button
              type="button"
              variant="overlay"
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

      <div className="px-3">
        <div className="-mt-7 flex items-end justify-between gap-2">
          <span className="rounded-full ring-4 ring-sidebar">
            <BotAvatar bot={bot} size="lg" />
          </span>
        </div>

        <div className="mt-2 space-y-0.5">
          <h2 className="truncate text-base font-semibold" style={accentStyle.textStyle}>
            {bot.name}
          </h2>
          <p className="truncate text-xs text-muted-foreground">@{bot.handle}</p>
        </div>

        <p className="mt-2.5 text-xs text-muted-foreground">{status.label}</p>
        {bot.description ? (
          <p className="mt-2.5 line-clamp-6 whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">
            {bot.description}
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-foreground/85">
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
            <span className="min-w-0 truncate">{modelName}</span>
          </span>
        </div>
      </div>

      {ownedThreads.length > 0 ? (
        <div className="mt-3 space-y-2 border-t border-border/70 p-3">
          {ownedThreads.map(({ key, threadId, workerEnvId, lifetime, shell, project }) => (
            <BotThreadActivityCard
              key={key}
              environmentId={environmentId}
              threadId={threadId}
              shell={shell}
              project={project}
              lifetime={lifetime}
              compact
              onOpen={(id) => openThread(id, workerEnvId)}
            />
          ))}
        </div>
      ) : null}

      {queuedCount > 0 ? (
        <section className="space-y-1 border-t border-border/70 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <InboxIcon aria-hidden="true" className="size-3.5" />
              <T>Inbox</T>
            </h3>
            <span className="text-2xs text-muted-foreground">
              {formatQueuedUpdateCount(queuedCount, m)}
            </span>
          </div>
          <ul className="space-y-0.5">
            {inboxEvents.slice(0, 4).map((event) => (
              <li
                key={event.id}
                className="flex items-start gap-1.5 rounded-lg px-1.5 py-1 text-xs"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1 size-1.5 shrink-0 rounded-full",
                    event.urgency === "interrupt"
                      ? "bg-destructive"
                      : event.urgency === "when_idle"
                        ? "bg-warning"
                        : "bg-muted-foreground/60",
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground">{event.title}</span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {event.body}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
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
