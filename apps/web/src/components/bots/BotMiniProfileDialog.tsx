import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId, BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BellIcon, InboxIcon, MessageSquareIcon, PencilIcon, XIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useProjects, useThreadShells } from "../../state/entities";
import { useOpenEnvironmentThread } from "../../state/linkedThreadView";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { BotProfileTab } from "./BotProfileModal";
import { BotAvatar } from "./BotRightPanel";
import {
  BotThreadActivityCard,
  isThreadShellRunning,
  isThreadShellWaiting,
} from "./BotThreadActivityCard";
import {
  botAccentInlineStyles,
  type BotProfileAnchor,
  formatBotModelDisplayName,
  formatBotThoughtBubble,
  formatProjectActivitySummary,
  formatQueuedUpdateCount,
  resolveThreadAssignments,
} from "./bots.logic";

export interface BotMiniProfileDialogProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly open: boolean;
  readonly anchor?: BotProfileAnchor | undefined;
  readonly showMessageButton?: boolean | undefined;
  readonly threadAssignments?: ReadonlyArray<BotThreadLifetime> | undefined;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onEditProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onMessageBot: (botId: BotId) => void;
}

const POPOVER_WIDTH = 324;

/** Floating Discord-style thought-bubble status graphic beside the avatar. */
export function BotThoughtBubble(props: {
  readonly text: string;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("relative flex items-end gap-1", props.className)}>
      <span
        aria-hidden="true"
        className="mb-1.5 size-1.5 shrink-0 rounded-full border border-border/70 bg-popover shadow-xs"
      />
      <span
        aria-hidden="true"
        className="mb-2.5 size-2.5 shrink-0 rounded-full border border-border/70 bg-popover shadow-xs"
      />
      <div className="min-w-0 rounded-2xl border border-border/70 bg-popover/95 px-2.5 py-1.5 text-2xs leading-tight font-medium text-foreground shadow-sm">
        <span className="line-clamp-2 break-words">{props.text}</span>
      </div>
    </div>
  );
}

function ActivitySubCard(props: {
  readonly icon: typeof BellIcon;
  readonly title: string;
  readonly count?: number;
  readonly children?: React.ReactNode;
}) {
  const Icon = props.icon;
  return (
    <section className="space-y-1.5 rounded-xl border border-border/60 bg-muted/40 p-2.5">
      <h3 className="flex items-center justify-between gap-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
        <span className="flex items-center gap-1.5">
          <Icon aria-hidden="true" className="size-3" />
          <span>{props.title}</span>
        </span>
        {props.count !== undefined ? (
          <span className="rounded-full bg-background px-1.5 py-0 text-3xs font-medium text-foreground/80">
            {props.count}
          </span>
        ) : null}
      </h3>
      {props.children}
    </section>
  );
}

/**
 * Anchored Discord-style read-only mini profile popover.
 * Shows separate activity cards per open worker thread (broken down by project)
 * and opens beside the clicked avatar, username, mention, or right-panel row.
 */
export function BotMiniProfileDialog({
  environmentId,
  bot: botProp,
  open,
  anchor,
  showMessageButton = true,
  threadAssignments,
  threadLifetimes,
  onOpenChange,
  onEditProfile,
  onMessageBot,
}: BotMiniProfileDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const openEnvironmentThread = useOpenEnvironmentThread(environmentId);

  const { listeners } = useEnvironmentEvents(environmentId);
  const inbox = useBotInbox(environmentId, botProp?.id ?? null);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const environmentSettings = useEnvironmentSettings(environmentId);
  const projectsByEnvKey = new Map(
    useProjects().map((project) => [`${project.environmentId}\0${project.id}`, project]),
  );
  const threadShellsByEnvKey = new Map(
    useThreadShells().map((shell) => [`${shell.environmentId}\0${shell.id}`, shell]),
  );

  const bot = botProp;
  if (!bot) return null;

  const accentStyle = botAccentInlineStyles(bot.accentColor);
  const queuedCount = Math.max(bot.pendingSilentCount, inbox.data?.events.length ?? 0);
  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
  const activeListenerCount = botListeners.filter((listener) => listener.enabled).length;
  const providerEntry = providerInstanceEntriesFor(providers, environmentSettings, null).find(
    (entry) => entry.instanceId === bot.modelSelection.instanceId,
  );
  const modelName = formatBotModelDisplayName(bot.modelSelection, providers);
  const ownedThreads = resolveThreadAssignments(threadAssignments, threadLifetimes)
    .filter((lifetime) => lifetime.botId === bot.id)
    .map((lifetime) => {
      // A worker thread can live on another machine, so its shell and project follow it there.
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
    .filter((entry) => entry.lifetime.settledAt === null);

  const projectActivitySummary = formatProjectActivitySummary(
    ownedThreads.map(({ shell, project }) => ({
      projectName: project?.title ?? null,
      isRunning: isThreadShellRunning(shell),
      isWaiting: isThreadShellWaiting(shell),
    })),
    m,
  );
  const thoughtBubbleText = formatBotThoughtBubble(
    bot,
    activeListenerCount,
    m,
    projectActivitySummary,
  );

  const openThread = (threadId: ThreadId, targetEnvironmentId: EnvironmentId) => {
    const shell = threadShellsByEnvKey.get(`${targetEnvironmentId}\0${threadId}`);
    onOpenChange(false);
    openEnvironmentThread({
      environmentId: targetEnvironmentId,
      threadId,
      title: shell?.title ?? null,
    });
  };

  const virtualAnchor = anchor
    ? {
        getBoundingClientRect: () =>
          DOMRect.fromRect({
            x: anchor.rect.left,
            y: anchor.rect.top,
            width: anchor.rect.width,
            height: anchor.rect.height,
          }),
      }
    : {
        getBoundingClientRect: () => {
          const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
          const vh = typeof window !== "undefined" ? window.innerHeight : 800;
          return new DOMRect(Math.round(vw / 2), Math.round(vh / 2), 0, 0);
        },
      };
  const preferredSide = anchor?.preferredSide ?? "right";

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (
          !nextOpen &&
          eventDetails.reason === "outside-press" &&
          eventDetails.event.target instanceof Element &&
          eventDetails.event.target.closest(`[data-bot-profile-trigger="${bot.id}"]`)
        ) {
          eventDetails.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <PopoverPopup
        anchor={virtualAnchor}
        side={preferredSide}
        align="start"
        sideOffset={8}
        padding="none"
        aria-label={gt("{name} profile", { name: bot.name })}
        style={{
          width: POPOVER_WIDTH,
          ...accentStyle.cardSurfaceStyle,
        }}
        className="flex max-h-[min(38rem,calc(100vh-24px))] flex-col overflow-hidden"
      >
        {/* Banner with the profile action pinned top-right, matching the right panel */}
        <div className="relative h-16 shrink-0" style={accentStyle.bannerSolidStyle}>
          <div className="absolute top-2.5 end-2.5 flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="overlay"
              onClick={() => {
                onOpenChange(false);
                onEditProfile(bot.id, "profile");
              }}
            >
              <PencilIcon aria-hidden="true" className="me-1 size-3" />
              <T>Edit profile</T>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="media-close"
              aria-label={gt("Close")}
              onClick={() => onOpenChange(false)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* Overlapping avatar + thought-bubble status */}
        <div className="-mt-8 flex items-end gap-2 px-4">
          <div className="relative shrink-0 rounded-full ring-4 ring-popover">
            <BotAvatar bot={bot} size="lg" ringClassName="ring-popover" />
          </div>
          <BotThoughtBubble text={thoughtBubbleText} className="mb-1 min-w-0 flex-1" />
        </div>

        {/* Identity, bio, and separate per-thread + activity cards */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2.5 pb-3">
          <div className="space-y-0.5">
            <h2 className="truncate text-lg leading-tight font-bold text-foreground">{bot.name}</h2>
            <p className="truncate text-xs text-muted-foreground">@{bot.handle}</p>
          </div>

          {bot.description ? (
            <p className="mt-2.5 line-clamp-4 whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">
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
            <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
              <BellIcon aria-hidden="true" className="size-2.5" />
              {gt("{count} listening", { count: activeListenerCount })}
            </span>
          </div>

          <div className="mt-2.5 space-y-2.5">
            {/* Individual Discord-style activity card per active thread */}
            {ownedThreads
              .slice(0, 3)
              .map(({ key, threadId, workerEnvId, lifetime, shell, project }) => (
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

            {/* Queued inbox (only when non-empty) */}
            {queuedCount > 0 ? (
              <ActivitySubCard icon={InboxIcon} title={formatQueuedUpdateCount(queuedCount, m)} />
            ) : null}

            {/* Event listeners */}
            {botListeners.length > 0 ? (
              <ActivitySubCard
                icon={BellIcon}
                title={gt("Event listeners")}
                count={botListeners.length}
              >
                <ul className="space-y-1">
                  {botListeners.slice(0, 3).map((listener) => (
                    <li
                      key={listener.id}
                      className="flex items-center justify-between gap-2 text-xs text-foreground/90"
                    >
                      <span className="truncate">{listener.name}</span>
                      {!listener.enabled ? (
                        <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                          <T>Paused</T>
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </ActivitySubCard>
            ) : null}
          </div>
        </div>

        {showMessageButton ? (
          <div className="shrink-0 border-t border-border/60 bg-muted/30 px-4 py-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full"
              onClick={() => {
                onOpenChange(false);
                onMessageBot(bot.id);
              }}
            >
              <MessageSquareIcon aria-hidden="true" className="me-1.5 size-3.5" />
              {gt("Message @{handle}", { handle: bot.handle })}
            </Button>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
