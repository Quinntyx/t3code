import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId, BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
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
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { BotAvatar } from "./BotRightPanel";
import type { BotProfileTab } from "./BotProfileModal";
import {
  botAccentClasses,
  formatBotLifetimeDisplay,
  parseNowMinuteMs,
  unwrapBotCommandResult,
} from "./bots.logic";

export interface BotMiniProfileDialogProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly open: boolean;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onEditProfile: (botId: BotId, initialTab?: BotProfileTab) => void;
  readonly onMessageBot: (botId: BotId) => void;
}

function StatusCard(props: {
  readonly icon: typeof BellIcon;
  readonly title: string;
  readonly count?: number;
  readonly children: React.ReactNode;
}) {
  const Icon = props.icon;
  return (
    <section className="space-y-1.5 rounded-lg border border-border/60 bg-background/60 p-2.5">
      <h3 className="flex items-center gap-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
        <Icon className="size-3" />
        <span>{props.title}</span>
        {props.count !== undefined ? (
          <span className="text-muted-foreground/80">({props.count})</span>
        ) : null}
      </h3>
      {props.children}
    </section>
  );
}

export function BotMiniProfileDialog({
  environmentId,
  bot,
  open,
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
  const [busy, setBusy] = useState(false);

  const { listeners } = useEnvironmentEvents(environmentId);
  const inbox = useBotInbox(environmentId, bot?.id ?? null);
  const threadTitles = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell.title]),
  );
  const extendLifetime = useAtomCommand(serverEnvironment.extendBotThreadLifetime);
  const canExtendLifetime = useAtomValue(
    serverEnvironment.extendBotThreadLifetime.permissionAtom(environmentId),
  );

  if (!bot) return null;

  const accent = botAccentClasses(bot.accentColor);
  const queuedCount = Math.max(bot.pendingSilentCount, inbox.data?.events.length ?? 0);
  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );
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

  const runExtend = async (threadId: ThreadId): Promise<void> => {
    setBusy(true);
    const result = await extendLifetime({
      environmentId,
      input: { threadId, additionalMinutes: 30 },
    });
    setBusy(false);
    unwrapBotCommandResult(
      result as AtomCommandResult<unknown, unknown>,
      gt("Could not extend lifetime"),
      m,
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-sm overflow-hidden" showCloseButton={false}>
        <DialogTitle className="sr-only">{bot.name}</DialogTitle>
        <div className="relative max-h-[75vh] overflow-y-auto">
          <div className={cn("relative h-20 shrink-0", accent.banner)}>
            <div className="absolute end-2 top-2 flex items-center gap-1">
              <Button
                type="button"
                size="icon-sm-pill"
                variant="media-close"
                aria-label={gt("Close profile")}
                onClick={() => onOpenChange(false)}
              >
                <XIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-sm-pill"
                variant="media-close"
                aria-label={gt("Edit bot profile")}
                onClick={() => onEditProfile(bot.id, "profile")}
              >
                <PencilIcon className="size-3.5" />
              </Button>
            </div>
          </div>

          <div className="space-y-3 p-3.5">
            <div className="-mt-10 flex items-end gap-2.5">
              <span className="rounded-full ring-4 ring-popover">
                <BotAvatar bot={bot} size="lg" ringClassName="ring-popover" />
              </span>
            </div>

            <div className="space-y-1">
              <h2 className={cn("text-lg leading-tight font-semibold", accent.text)}>{bot.name}</h2>
              <p className="text-xs text-muted-foreground">@{bot.handle}</p>
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <span className={cn("rounded border px-1.5 py-0.5 text-3xs", accent.badge)}>
                  {bot.modelSelection.model}
                </span>
                {bot.hasActiveHeartbeat ? (
                  <span className="rounded border border-border/80 px-1.5 py-0.5 text-3xs text-muted-foreground">
                    <T>Heartbeat</T>
                  </span>
                ) : null}
                {bot.hasActiveDreaming ? (
                  <span className="rounded border border-border/80 px-1.5 py-0.5 text-3xs text-muted-foreground">
                    <T>Dreaming</T>
                  </span>
                ) : null}
              </div>
              {bot.description ? (
                <p className="pt-1 text-xs text-muted-foreground">{bot.description}</p>
              ) : null}
            </div>

            <StatusCard icon={ClockIcon} title={gt("Worker threads")} count={ownedThreads.length}>
              {ownedThreads.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No active worker threads.</T>
                </p>
              ) : (
                <ul className="space-y-1">
                  {ownedThreads.map(({ threadId, lifetime }) => {
                    const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
                    return (
                      <li
                        key={threadId}
                        className="space-y-1 rounded-md border border-border/50 bg-background/70 p-1.5"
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
                            size="icon-micro"
                            variant="ghost"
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
                                "rounded border px-1 text-3xs",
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
                              size="micro"
                              variant="outline"
                              disabled={busy || !canExtendLifetime}
                              onClick={() => void runExtend(threadId)}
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
            </StatusCard>

            {queuedCount > 0 ? (
              <StatusCard icon={InboxIcon} title={gt("Queued inbox")} count={queuedCount}>
                <p className="text-xs text-muted-foreground">
                  <T>Silent updates are waiting for the next turn.</T>
                </p>
              </StatusCard>
            ) : null}

            {botListeners.length > 0 ? (
              <StatusCard icon={BellIcon} title={gt("Event listeners")} count={botListeners.length}>
                <ul className="space-y-0.5">
                  {botListeners.slice(0, 6).map((listener) => (
                    <li key={listener.id} className="flex items-center gap-1.5 text-xs">
                      <MessageSquareIcon className="size-3 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{listener.name}</span>
                      {!listener.enabled ? (
                        <span className="text-3xs text-muted-foreground">
                          <T>Paused</T>
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </StatusCard>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2 border-t border-border/70 p-3">
          <Button
            type="button"
            size="sm"
            className="flex-1"
            onClick={() => {
              onOpenChange(false);
              onMessageBot(bot.id);
            }}
          >
            <MessageSquareIcon className="mr-1.5 size-3.5" />
            <T>Message</T>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="flex-1"
            onClick={() => onEditProfile(bot.id, "profile")}
          >
            <T>Edit profile</T>
          </Button>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
