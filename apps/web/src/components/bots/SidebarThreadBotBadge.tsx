import type { BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { ClockIcon } from "lucide-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotForThread, useThreadBotId } from "../../state/bots";
import { botAccentClasses, formatBotLifetimeDisplay, parseNowMinuteMs } from "./bots.logic";

const ThreadLifetimeBadge = memo(function ThreadLifetimeBadge(props: {
  readonly lifetime: BotThreadLifetime;
}) {
  const m = useMessages();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const lifetimeDisplay = formatBotLifetimeDisplay(props.lifetime, nowMs, m);
  if (!lifetimeDisplay) return null;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 rounded border px-1 py-0 text-3xs leading-4",
        lifetimeDisplay.tone === "expired"
          ? "border-destructive/50 bg-destructive/10 text-destructive"
          : lifetimeDisplay.tone === "urgent"
            ? "border-warning/50 bg-warning/10 text-warning"
            : "border-border/70 bg-muted/40 text-muted-foreground",
      )}
    >
      <ClockIcon className="size-2.5" />
      <span>{lifetimeDisplay.label}</span>
    </span>
  );
});

const AssignedThreadBotBadge = memo(function AssignedThreadBotBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { bot, lifetime } = useBotForThread(props.environmentId, props.threadId);
  if (!bot) return null;

  const accent = botAccentClasses(bot.accentColor);
  const showLifetime =
    lifetime !== null &&
    lifetime.settledAt === null &&
    (lifetime.expiresAt !== null || lifetime.expiredAt !== null);

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded border px-1 py-0 text-3xs leading-4",
          accent.badge,
        )}
        aria-label={bot.name}
      >
        <span>{bot.avatarEmoji ?? "🤖"}</span>
        <span className="max-w-14 truncate">{bot.name}</span>
      </span>
      {showLifetime ? <ThreadLifetimeBadge lifetime={lifetime} /> : null}
    </span>
  );
});

export const SidebarThreadBotBadge = memo(function SidebarThreadBotBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const botId = useThreadBotId(props.environmentId, props.threadId);
  if (botId === null) return null;
  return <AssignedThreadBotBadge environmentId={props.environmentId} threadId={props.threadId} />;
});
