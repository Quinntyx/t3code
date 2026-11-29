import type { Bot, BotId, BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  ClockIcon,
  ExternalLinkIcon,
  InboxIcon,
  MessageSquareIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useThreadShells } from "../../state/entities";
import { Button } from "../ui/button";
import { BotAvatar } from "./BotRightPanel";
import type { BotProfileTab } from "./BotProfileModal";
import {
  botAccentClasses,
  type BotProfileAnchor,
  computePopoverPosition,
  formatBotLifetimeDisplay,
  formatBotThoughtBubble,
  parseNowMinuteMs,
} from "./bots.logic";

export interface BotMiniProfileDialogProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly open: boolean;
  readonly anchor?: BotProfileAnchor | undefined;
  readonly showMessageButton?: boolean | undefined;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onEditProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onMessageBot: (botId: BotId) => void;
}

const POPOVER_WIDTH = 324;
const POPOVER_ESTIMATED_HEIGHT = 460;

/** Cute Discord-style floating thought-bubble status graphic beside the avatar. */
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
  readonly children: React.ReactNode;
}) {
  const Icon = props.icon;
  return (
    <section className="space-y-1.5 rounded-xl border border-border/60 bg-background/80 p-2.5 shadow-2xs backdrop-blur-xs">
      <h3 className="flex items-center justify-between gap-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
        <span className="flex items-center gap-1.5">
          <Icon className="size-3" />
          <span>{props.title}</span>
        </span>
        {props.count !== undefined ? (
          <span className="rounded-full bg-muted px-1.5 py-0 text-3xs font-medium text-foreground/80">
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
 * Opens beside the clicked chat avatar, mention pill, or right-panel row instead of taking over the screen.
 */
export function BotMiniProfileDialog({
  environmentId,
  bot,
  open,
  anchor,
  showMessageButton = true,
  threadBotMap,
  threadLifetimes,
  onOpenChange,
  onEditProfile,
  onMessageBot,
}: BotMiniProfileDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const cardRef = useRef<HTMLDivElement | null>(null);

  const { listeners } = useEnvironmentEvents(environmentId);
  const inbox = useBotInbox(environmentId, bot?.id ?? null);
  const threadShellsById = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell]),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- global pointerdown and Escape listeners to dismiss the anchored popover
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && cardRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
      }
    };
    const frameId = requestAnimationFrame(() => {
      window.addEventListener("mousedown", handlePointerDown);
      window.addEventListener("keydown", handleKeyDown);
    });
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onOpenChange]);

  if (!open || !bot) return null;

  const accent = botAccentClasses(bot.accentColor);
  const queuedCount = Math.max(bot.pendingSilentCount, inbox.data?.events.length ?? 0);
  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
  const activeListenerCount = botListeners.filter((listener) => listener.enabled).length;
  const thoughtBubbleText = formatBotThoughtBubble(bot, activeListenerCount, m);
  const ownedThreads = Object.entries(threadBotMap)
    .filter(([, botId]) => botId === bot.id)
    .map(([threadId]) => ({
      threadId: threadId as ThreadId,
      lifetime: threadLifetimes[threadId] ?? null,
    }))
    .filter((entry) => entry.lifetime === null || entry.lifetime.settledAt === null);

  const openThread = (threadId: ThreadId) => {
    onOpenChange(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const pos = anchor
    ? computePopoverPosition(anchor, POPOVER_WIDTH, POPOVER_ESTIMATED_HEIGHT, vw, vh)
    : {
        left: Math.max(12, Math.round((vw - POPOVER_WIDTH) / 2)),
        top: Math.max(12, Math.round((vh - POPOVER_ESTIMATED_HEIGHT) / 2)),
      };

  return createPortal(
    <div
      ref={cardRef}
      role="dialog"
      aria-label={gt("{name} profile", { name: bot.name })}
      style={{ left: pos.left, top: pos.top, width: POPOVER_WIDTH }}
      className={cn(
        "fixed z-50 flex max-h-[min(38rem,calc(100vh-24px))] flex-col overflow-hidden rounded-2xl border border-border/80 bg-popover shadow-2xl",
        accent.cardSurface,
      )}
    >
      {/* Banner */}
      <div className={cn("relative h-[84px] shrink-0", accent.bannerSolid)}>
        <Button
          type="button"
          size="icon-xs"
          variant="media-close"
          aria-label={gt("Close")}
          onClick={() => onOpenChange(false)}
          className="absolute top-2.5 end-2.5"
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>

      {/* Overlapping avatar + floating thought-bubble status */}
      <div className="-mt-10 flex items-end gap-2 px-4">
        <div className="relative shrink-0 rounded-full ring-4 ring-popover">
          <BotAvatar bot={bot} size="lg" ringClassName="ring-popover" />
        </div>
        <BotThoughtBubble text={thoughtBubbleText} className="mb-1 min-w-0 flex-1" />
      </div>

      {/* Scrollable body: identity + bio + clearly separated activity cards */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pt-2.5 pb-3">
        <div className="space-y-1">
          <h2 className="truncate text-lg leading-tight font-bold text-foreground">{bot.name}</h2>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>@{bot.handle}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate rounded-md bg-background/70 px-1.5 py-0.5 text-3xs font-medium text-foreground/80">
              {bot.modelSelection.model}
            </span>
            {bot.hasActiveHeartbeat ? (
              <span className="rounded-md border border-success/30 bg-success/10 px-1.5 py-0.5 text-3xs font-medium text-success">
                <T>Heartbeat</T>
              </span>
            ) : null}
            {bot.hasActiveDreaming ? (
              <span className="rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-3xs text-muted-foreground">
                <T>Dreaming</T>
              </span>
            ) : null}
          </div>
          {bot.description ? (
            <p className="pt-1.5 text-xs leading-relaxed text-foreground/85">{bot.description}</p>
          ) : null}
        </div>

        {/* Activity Card 1: Worker Threads */}
        <ActivitySubCard icon={ClockIcon} title={gt("Worker threads")} count={ownedThreads.length}>
          {ownedThreads.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No active worker threads.</T>
            </p>
          ) : (
            <ul className="space-y-1.5">
              {ownedThreads.map(({ threadId, lifetime }) => {
                const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
                const shell = threadShellsById.get(threadId);
                const status = shell?.runtime?.status;
                const isRunning =
                  status === "preparing" ||
                  status === "queued" ||
                  status === "starting" ||
                  status === "running";
                const isWaiting = status === "waiting" || shell?.blockedOnThreadWait === true;
                return (
                  <li
                    key={threadId}
                    className="space-y-1 rounded-lg border border-border/50 bg-card/70 p-2"
                  >
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openThread(threadId)}
                        className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
                      >
                        {shell?.title ?? threadId}
                      </button>
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost"
                        aria-label={gt("Open worker thread")}
                        onClick={() => openThread(threadId)}
                      >
                        <ExternalLinkIcon className="size-3" />
                      </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {isRunning ? (
                        <span className="inline-flex items-center gap-1 rounded border border-success/40 bg-success/10 px-1.5 text-3xs font-medium text-success">
                          <span
                            aria-hidden="true"
                            className="size-1.5 animate-pulse rounded-full bg-success"
                          />
                          <T>Running</T>
                        </span>
                      ) : isWaiting ? (
                        <span className="rounded border border-warning/40 bg-warning/10 px-1.5 text-3xs text-warning">
                          <T>Waiting</T>
                        </span>
                      ) : (
                        <span className="rounded border border-border px-1.5 text-3xs text-muted-foreground">
                          <T>Idle</T>
                        </span>
                      )}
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
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </ActivitySubCard>

        {/* Activity Card 2: Queued inbox (only when present) */}
        {queuedCount > 0 ? (
          <ActivitySubCard icon={InboxIcon} title={gt("Queued inbox")} count={queuedCount}>
            <p className="text-xs text-muted-foreground">
              <T>Silent updates waiting for the next turn.</T>
            </p>
          </ActivitySubCard>
        ) : null}

        {/* Activity Card 3: Listeners */}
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

      {/* Prominent Edit Profile footer (Discord-style) */}
      <div className="flex shrink-0 items-center gap-2 border-t border-border/60 bg-background/60 px-4 py-3">
        <Button
          type="button"
          size="sm"
          className="flex-1"
          onClick={() => onEditProfile(bot.id, "profile")}
        >
          <PencilIcon className="mr-1.5 size-3.5" />
          <T>Edit Profile</T>
        </Button>
        {showMessageButton ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onMessageBot(bot.id)}
            aria-label={gt("Message @{handle}", { handle: bot.handle })}
          >
            <MessageSquareIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
