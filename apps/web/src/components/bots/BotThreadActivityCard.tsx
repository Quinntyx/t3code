import { useAtomValue } from "@effect/atom-react";
import type { BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  Loader2Icon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor, shouldShowInstanceBadge } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { formatRelativeTime } from "../../timestampFormat";
import type { Project, ThreadShell } from "../../types";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatBotLifetimeDisplay, parseNowMinuteMs } from "./bots.logic";

export function isThreadShellRunning(shell: ThreadShell | undefined): boolean {
  const status = shell?.runtime?.status;
  return (
    status === "running" || status === "starting" || status === "preparing" || status === "queued"
  );
}

export function isThreadShellWaiting(shell: ThreadShell | undefined): boolean {
  return (
    shell?.runtime?.status === "waiting" ||
    shell?.blockedOnThreadWait === true ||
    shell?.hasPendingApprovals === true ||
    shell?.hasPendingUserInput === true
  );
}

/**
 * Standalone thread activity card mirroring T3 Code's thread sidebar row anatomy:
 * project icon artwork, single-line title, icon metadata strip (branch, provider, status, relative time),
 * and compact lifetime controls without prose summaries.
 */
export function BotThreadActivityCard({
  environmentId,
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

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, settings, null);
  const providerEntry = shell
    ? (providerEntries.find((entry) => entry.instanceId === shell.providerInstanceId) ?? null)
    : null;
  const showProviderBadge =
    providerEntry !== null && shouldShowInstanceBadge(providerEntry, providerEntries);

  const isRunning = isThreadShellRunning(shell);
  const isWaiting = isThreadShellWaiting(shell);
  const isSettled = lifetime !== null && lifetime.settledAt !== null;
  const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
  const projectName = project?.title ?? gt("workspace");
  const headerText =
    isWaiting && !isRunning
      ? gt("Waiting on {project}", { project: projectName })
      : isSettled && !isRunning
        ? gt("Finished on {project}", { project: projectName })
        : gt("Working on {project}", { project: projectName });

  const activityTimestamp =
    shell?.latestRun?.completedAt ??
    shell?.latestUserMessageAt ??
    shell?.createdAt ??
    lifetime?.assignedAt ??
    null;
  const relativeParts = activityTimestamp ? formatRelativeTime(activityTimestamp, nowMs, m) : null;
  const relativeLabel =
    relativeParts === null
      ? null
      : relativeParts.suffix === null
        ? m(msg("now", { $context: "relative time" }))
        : relativeParts.value;

  return (
    <div
      className={cn(
        "group/thread-card rounded-xl border border-border/60 bg-background/75 shadow-2xs backdrop-blur-xs transition-colors hover:border-border",
        compact ? "space-y-1.5 p-2.5" : "space-y-2 p-2.5",
      )}
    >
      {/* Top eyebrow: status dot + "Working on <Project>" + compact timer/open controls */}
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
                  : isSettled
                    ? "bg-muted-foreground/40"
                    : "bg-info/80",
            )}
          />
          <span className="truncate text-2xs font-medium text-muted-foreground">{headerText}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {display ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded border px-1.5 py-0 text-3xs font-medium tabular-nums",
                      display.tone === "expired"
                        ? "border-destructive/45 text-destructive"
                        : display.tone === "urgent"
                          ? "border-warning/45 text-warning"
                          : "border-border/70 text-muted-foreground",
                    )}
                  >
                    <ClockIcon className="size-2.5 shrink-0" />
                    <span>{display.label}</span>
                  </span>
                }
              />
              <TooltipPopup side="top">
                <T>Worker thread timer</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}

          {!compact && onExtendLifetime && lifetime && lifetime.settledAt === null ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy || !canExtendLifetime}
              onClick={() => onExtendLifetime(threadId)}
            >
              <T>+30m</T>
            </Button>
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

      {/* Main row modeled directly after SidebarThreadRow */}
      <button
        type="button"
        onClick={() => onOpen(threadId)}
        className="flex w-full items-center gap-2.5 rounded-lg p-1 -m-1 text-left transition-colors hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/60",
            compact ? "size-8" : "size-9",
          )}
        >
          {project ? (
            <ProjectFavicon project={project} className={compact ? "size-4" : "size-5"} />
          ) : (
            <FolderIcon className="size-4 text-muted-foreground" />
          )}
        </span>

        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground">
              {shell?.title ?? threadId}
            </span>
          </div>

          {/* Icon-first sidebar metadata strip */}
          <div className="flex h-4 min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {shell?.branch ? (
              <span className="inline-flex min-w-0 max-w-28 items-center gap-1">
                <GitBranchIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                <span className="truncate">{shell.branch}</span>
              </span>
            ) : (
              <span
                aria-hidden="true"
                className="inline-flex size-3 shrink-0 items-center justify-center"
              >
                <span className="h-0.5 w-2 rounded-full bg-muted-foreground/40" />
              </span>
            )}

            {providerEntry ? (
              <span aria-hidden="true" className="inline-flex shrink-0 items-center">
                <ProviderInstanceIcon
                  driverKind={providerEntry.driverKind}
                  displayName={providerEntry.displayName}
                  accentColor={providerEntry.accentColor}
                  acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                  acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                  showBadge={showProviderBadge}
                  size="compact"
                  iconClassName="opacity-70"
                />
              </span>
            ) : null}

            {shell?.hasPendingApprovals ? (
              <ShieldQuestionIcon
                aria-label={gt("Approval requested")}
                className="size-3 shrink-0 text-warning"
              />
            ) : null}

            {shell?.hasPendingUserInput ? (
              <MessageCircleQuestionIcon
                aria-label={gt("Waiting for input")}
                className="size-3 shrink-0 text-warning"
              />
            ) : null}

            <span className="ml-auto inline-flex shrink-0 items-center gap-1 tabular-nums">
              {isRunning ? (
                <Loader2Icon
                  aria-label={gt("Working")}
                  className="size-3 shrink-0 animate-spin text-info"
                />
              ) : isSettled ? (
                <CircleCheckIcon
                  aria-label={gt("Settled")}
                  className="size-3 shrink-0 text-success"
                />
              ) : null}
              {relativeLabel ? <span>{relativeLabel}</span> : null}
            </span>
          </div>
        </div>
      </button>
    </div>
  );
}
