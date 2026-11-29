import type { BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, FolderIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import type { Project, ThreadShell } from "../../types";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { formatBotLifetimeDisplay, parseNowMinuteMs } from "./bots.logic";

export function isThreadShellRunning(shell: ThreadShell | undefined): boolean {
  const status = shell?.runtime?.status;
  return (
    status === "running" || status === "starting" || status === "preparing" || status === "queued"
  );
}

export function isThreadShellWaiting(shell: ThreadShell | undefined): boolean {
  return shell?.runtime?.status === "waiting" || shell?.blockedOnThreadWait === true;
}

/**
 * Individual Discord-style activity card for a single bot worker thread
 * (e.g. "Working on t3code" with the project icon tile, thread title, and controls).
 */
export function BotThreadActivityCard({
  threadId,
  shell,
  project,
  lifetime,
  compact = false,
  busy = false,
  canExtendLifetime = false,
  onOpen,
  onExtendLifetime,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly shell: ThreadShell | undefined;
  readonly project: Project | null;
  readonly lifetime: BotThreadLifetime | null;
  readonly compact?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly canExtendLifetime?: boolean | undefined;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onExtendLifetime?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = parseNowMinuteMs(useNowMinute());

  const isRunning = isThreadShellRunning(shell);
  const isWaiting = isThreadShellWaiting(shell);
  const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
  const projectName = project?.title ?? gt("workspace");
  const headerText = isRunning
    ? gt("Working on {project}", { project: projectName })
    : isWaiting
      ? gt("Waiting on {project}", { project: projectName })
      : gt("Active on {project}", { project: projectName });

  return (
    <div
      className={cn(
        "rounded-xl border border-border/60 bg-background/75 shadow-2xs backdrop-blur-xs",
        compact ? "space-y-2 p-2.5" : "space-y-2.5 p-3",
      )}
    >
      {/* Discord-style activity header line */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              isRunning
                ? "animate-pulse bg-success"
                : isWaiting
                  ? "bg-warning"
                  : "bg-muted-foreground/50",
            )}
          />
          <span className="truncate text-2xs font-semibold text-muted-foreground">
            {headerText}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {display ? (
            <span
              className={cn(
                "rounded border px-1.5 py-0 text-3xs font-medium",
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
          <Button
            type="button"
            variant="ghost"
            size="icon-micro"
            aria-label={gt("Open worker thread")}
            onClick={() => onOpen(threadId)}
          >
            <ExternalLinkIcon className="size-3" />
          </Button>
        </div>
      </div>

      {/* Main row: square project icon artwork + thread title + optional summary */}
      <div className="flex items-start gap-2.5">
        <button
          type="button"
          onClick={() => onOpen(threadId)}
          aria-label={shell?.title ?? threadId}
          className={cn(
            "flex shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/60 transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
            compact ? "size-9" : "size-11",
          )}
        >
          {project ? (
            <ProjectFavicon project={project} className={compact ? "size-5" : "size-6"} />
          ) : (
            <FolderIcon className={cn("text-muted-foreground", compact ? "size-4" : "size-5")} />
          )}
        </button>

        <div className="min-w-0 flex-1 space-y-1">
          <button
            type="button"
            onClick={() => onOpen(threadId)}
            className="block max-w-full truncate text-left text-xs font-semibold text-foreground hover:underline"
          >
            {shell?.title ?? threadId}
          </button>

          {!compact && lifetime?.episodeSummary ? (
            <p className="line-clamp-2 text-2xs leading-snug text-muted-foreground">
              {lifetime.episodeSummary}
            </p>
          ) : (
            <p className="truncate text-2xs text-muted-foreground">
              {isRunning ? <T>Running</T> : isWaiting ? <T>Waiting</T> : <T>Idle</T>}
            </p>
          )}

          {!compact && onExtendLifetime && lifetime && lifetime.settledAt === null ? (
            <div className="flex items-center gap-1.5 pt-0.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || !canExtendLifetime}
                onClick={() => onExtendLifetime(threadId)}
              >
                <T>+30m</T>
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => onOpen(threadId)}>
                <T>Open</T>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
