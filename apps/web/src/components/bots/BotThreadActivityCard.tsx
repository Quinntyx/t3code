import { useAtomValue } from "@effect/atom-react";
import type { BotThreadLifetime, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { ClockIcon, FolderIcon, GitBranchIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor, shouldShowInstanceBadge } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironment, useEnvironmentMachines, useEnvironments } from "../../state/environments";
import { formatRelativeTime } from "../../timestampFormat";
import type { Project, ThreadShell } from "../../types";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ThreadStatusLabel } from "../ThreadStatusIndicators";
import { resolveThreadStatusPill } from "../Sidebar.logic";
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
 * compact project artwork, single-line title with a trailing status glyph, icon metadata strip
 * (branch, provider, project, machine, relative time) and lifetime controls without prose summaries.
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
  const m = useMessages();
  const nowMs = parseNowMinuteMs(useNowMinute());

  const { environments } = useEnvironments();
  const machineById = useEnvironmentMachines();
  // The worker thread can run on a machine other than the bot's home, and that machine owns its providers.
  const workerEnvironmentId = lifetime?.environmentId ?? environmentId;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(workerEnvironmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(workerEnvironmentId);
  const providerEntries = providerInstanceEntriesFor(providers, settings, null);
  const providerEntry = shell
    ? (providerEntries.find((entry) => entry.instanceId === shell.providerInstanceId) ?? null)
    : null;
  const showProviderBadge =
    providerEntry !== null && shouldShowInstanceBadge(providerEntry, providerEntries);
  const workerEnvironment = useEnvironment(workerEnvironmentId);
  const showWorkerEnvironment = environments.length > 1 || workerEnvironmentId !== environmentId;
  const workerMachineKind = machineById.get(workerEnvironmentId) ?? "server";

  const threadStatus = shell ? resolveThreadStatusPill({ thread: shell }) : null;
  const display = formatBotLifetimeDisplay(lifetime, nowMs, m);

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
        "group/thread-card rounded-xl border border-border/60 bg-card shadow-2xs transition-colors hover:border-border",
        compact ? "px-2 py-1.5" : "px-2.5 py-2",
      )}
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onOpen(threadId)}
          className="flex min-w-0 flex-1 flex-col gap-1 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        >
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            {project ? (
              <ProjectFavicon project={project} className="size-4 shrink-0" />
            ) : (
              <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate text-xs font-semibold text-foreground">
              {shell?.title ?? threadId}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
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
                        <ClockIcon aria-hidden="true" className="size-2.5 shrink-0" />
                        <span>{display.label}</span>
                      </span>
                    }
                  />
                  <TooltipPopup side="top">
                    <T>Worker thread timer</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              {threadStatus ? <ThreadStatusLabel status={threadStatus} compact /> : null}
            </span>
          </div>

          <div className="flex h-4 min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {shell?.branch ? (
              <span className="inline-flex min-w-0 max-w-28 items-center gap-1">
                <GitBranchIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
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

            {project ? <span className="min-w-0 truncate">{project.title}</span> : null}

            {showWorkerEnvironment && workerEnvironment ? (
              <span className="inline-flex min-w-0 shrink items-center gap-1 text-muted-foreground/80">
                <EnvironmentMachineIcon
                  aria-hidden="true"
                  kind={workerMachineKind}
                  className="size-3 shrink-0 text-icon-muted"
                />
                <span className="min-w-0 truncate">{workerEnvironment.label}</span>
              </span>
            ) : null}

            <span className="ml-auto inline-flex shrink-0 items-center gap-1 tabular-nums">
              {relativeLabel ? <span>{relativeLabel}</span> : null}
            </span>
          </div>
        </button>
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
      </div>
    </div>
  );
}
