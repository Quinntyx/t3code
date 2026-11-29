import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ClockIcon } from "lucide-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotForThread } from "../../state/bots";
import { botAccentClasses, formatBotLifetimeDisplay } from "./bots.logic";

export const SidebarThreadBotBadge = memo(function SidebarThreadBotBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { bot, lifetime } = useBotForThread(props.environmentId, props.threadId);
  const nowMs = Date.parse(useNowMinute());
  if (!bot) return null;

  const accent = botAccentClasses(bot.accentColor);
  const lifetimeDisplay = formatBotLifetimeDisplay(lifetime, nowMs);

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
      {lifetimeDisplay ? (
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
      ) : null}
    </span>
  );
});
