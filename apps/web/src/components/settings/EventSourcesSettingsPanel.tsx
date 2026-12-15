import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotRoomId,
  EnvironmentId,
  EventSource,
  EventSourceConfig,
  EventSourceScope,
  EventUrgency,
  ThreadId,
  WebhookDedupe,
  WebhookFilter,
  WebhookSignature,
} from "@t3tools/contracts";
import {
  DEFAULT_EVENT_URGENCY,
  eventSourceCapabilities,
  isSystemManagedEventSourceKind,
  isWebhookDedupeTemplate,
} from "@t3tools/contracts";
import { scheduleIntervalMs, toggleScheduleWeekday } from "@t3tools/client-runtime/event-bus";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CopyIcon,
  MonitorIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { createElement, useRef, useState } from "react";

import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { useAllEnvironmentsBots, useAllEnvironmentsEvents } from "../../state/bots";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotInfoTooltip } from "../bots/BotInfoTooltip";
import {
  defaultEventSourceIconName,
  EVENT_SOURCE_ICON_PRESETS,
  formatEventSourceDisplayName,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { EventUrgencyBadge, EventUrgencySelect } from "../EventUrgencyBadge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { GlobalListenersSection } from "./GlobalListenersSection";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type NewSourceKind = "timer_interval" | "timer_fixed_time" | "webhook" | "mcp_push";

/** Internal event types listeners filter on; ordinary users never type these. */
const SCOPE_FILTERS: ReadonlyArray<{
  readonly kind: "all" | EventSourceScope["kind"];
  readonly label: () => string;
}> = [
  { kind: "all", label: () => msg("All") },
  { kind: "global", label: () => msg("Global") },
  { kind: "bot", label: () => msg("Bots") },
  { kind: "channel", label: () => msg("Channels") },
  { kind: "thread", label: () => msg("Threads") },
];

const DEFAULT_SOURCE_EVENT_TYPES: Readonly<Record<NewSourceKind, string>> = {
  timer_interval: "timer.interval",
  timer_fixed_time: "timer.fixed_time",
  webhook: "webhook.received",
  mcp_push: "",
};

const SOURCE_TILE_CLASSNAME: Readonly<Record<EventSourceConfig["kind"], string>> = {
  timer_interval: "border-sky-500/25 bg-sky-500/12 text-sky-600 dark:text-sky-300",
  timer_fixed_time: "border-violet-500/25 bg-violet-500/12 text-violet-600 dark:text-violet-300",
  webhook: "border-emerald-500/25 bg-emerald-500/12 text-emerald-600 dark:text-emerald-300",
  mcp_push: "border-amber-500/25 bg-amber-500/12 text-amber-600 dark:text-amber-300",
  quota_refill: "border-teal-500/25 bg-teal-500/12 text-teal-600 dark:text-teal-300",
  peer_link: "border-indigo-500/25 bg-indigo-500/12 text-indigo-600 dark:text-indigo-300",
  pull_request: "border-fuchsia-500/25 bg-fuchsia-500/12 text-fuchsia-600 dark:text-fuchsia-300",
  thread_watch: "border-cyan-500/25 bg-cyan-500/12 text-cyan-600 dark:text-cyan-300",
};

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const WEEKDAY_LABELS: ReadonlyArray<string> = Array.from({ length: 7 }, (_, day) =>
  WEEKDAY_FORMATTER.format(new Date(Date.UTC(2023, 0, 1 + day))),
);

const FALSE_ATOM = Atom.make(false);

function resolveAbsoluteWebhookUrl(pathOrUrl: string, baseUrl: string | null): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const origin = baseUrl ?? (typeof window !== "undefined" ? window.location.origin : "");
  return origin ? `${origin.replace(/\/+$/, "")}${pathOrUrl}` : pathOrUrl;
}

function SourceIconGlyph(props: {
  readonly iconName: string;
  readonly className?: string | undefined;
}) {
  const Icon = lucideIconByName(props.iconName);
  return Icon ? (
    createElement(Icon, { className: props.className ?? "size-4" })
  ) : (
    <RadioIcon className={props.className ?? "size-4"} />
  );
}

function MachineBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const environment = props.environments.find(
    (entry) => entry.environmentId === props.environmentId,
  );
  if (!environment) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
      <MonitorIcon aria-hidden="true" className="size-3" />
      {settingsScopeEnvironmentLabel(environment, props.environments)}
    </span>
  );
}

function SourceSchedulePill(props: { readonly config: EventSourceConfig }) {
  const gt = useGT();
  const config = props.config;
  if (config.kind === "timer_interval") {
    const mins = Math.max(1, Math.round(config.everyMs / 60_000));
    return (
      <Badge size="sm" variant="info">
        {mins >= 60 && mins % 60 === 0
          ? gt("Every {hours}h", { hours: mins / 60 })
          : gt("Every {mins}m", { mins })}
      </Badge>
    );
  }
  if (config.kind === "timer_fixed_time") {
    const days = config.weekdays;
    return (
      <Badge size="sm" variant="info">
        {days && days.length > 0 && days.length < 7
          ? gt("{days} at {time}", {
              days: days.map((day: number) => WEEKDAY_LABELS[day] ?? String(day)).join(", "),
              time: config.timeOfDay,
            })
          : gt("Daily at {time}", { time: config.timeOfDay })}
      </Badge>
    );
  }
  if (config.kind === "webhook") {
    return (
      <Badge size="sm" variant="success">
        <T>Webhook</T>
      </Badge>
    );
  }
  if (config.kind === "quota_refill") {
    return (
      <Badge size="sm" variant="outline">
        <T>Quota refill</T>
      </Badge>
    );
  }
  if (config.kind === "peer_link") {
    return (
      <Badge size="sm" variant="outline">
        <T>Peer link</T>
      </Badge>
    );
  }
  if (config.kind === "pull_request") {
    return (
      <Badge size="sm" variant="info">
        {gt("PR #{number}", { number: config.number })}
      </Badge>
    );
  }
  if (config.kind === "thread_watch") {
    return (
      <Badge size="sm" variant="info">
        <T>Thread watch</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="outline">
      <T>MCP Push</T>
    </Badge>
  );
}

function SourceScopePill(props: {
  readonly scope: EventSourceScope;
  readonly bots: ReadonlyArray<Bot>;
  readonly rooms: ReadonlyArray<BotRoom>;
}) {
  const scope = props.scope;
  if (scope.kind === "bot") {
    const bot = props.bots.find((candidate) => candidate.id === scope.botId);
    return (
      <Badge size="sm" variant="secondary">
        {bot ? bot.name : <T>Scoped bot</T>}
      </Badge>
    );
  }
  if (scope.kind === "channel") {
    const room = props.rooms.find((candidate) => candidate.id === scope.roomId);
    return (
      <Badge size="sm" variant="secondary">
        {room ? `#${room.slug}` : <T>Channel</T>}
      </Badge>
    );
  }
  if (scope.kind === "thread") {
    return (
      <Badge size="sm" variant="secondary">
        <T>Thread</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="secondary">
      <T>Global</T>
    </Badge>
  );
}

function DetailRow(props: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1 text-xs">
      <span className="text-muted-foreground">{props.label}</span>
      <span className="truncate font-mono text-2xs text-foreground">{props.value}</span>
    </div>
  );
}

function EventSourceCard(props: {
  readonly source: EventSource;
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly showMachine: boolean;
  readonly expanded: boolean;
  readonly highlighted: boolean;
  /** A just-created webhook URL, so the auto-expanded card is copyable without a rotation. */
  readonly initialRevealedUrl?: string | null;
  readonly onToggleExpanded: () => void;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { source, environmentId } = props;
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const canManage = useAtomValue(serverEnvironment.upsertEventSource.permissionAtom(environmentId));
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled);
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource);
  const rotateWebhook = useAtomCommand(serverEnvironment.rotateEventSourceWebhookToken);
  const triggerNow = useAtomCommand(serverEnvironment.triggerEventSourceNow);

  const [rotatedUrl, setRotatedUrl] = useState<string | null>(null);
  // A server without a relay saves a relative path, so a freshly created URL resolves here too.
  const initialResolvedUrl = props.initialRevealedUrl
    ? resolveAbsoluteWebhookUrl(props.initialRevealedUrl, environmentHttpBaseUrl)
    : null;
  const revealedUrl = rotatedUrl ?? initialResolvedUrl;
  const [busy, setBusy] = useState<"toggle" | "delete" | "rotate" | "trigger" | null>(null);

  const displayName = formatEventSourceDisplayName(source, m);
  const sourceScope = source.scope;
  const scopeLabel =
    sourceScope.kind === "global"
      ? gt("Global")
      : sourceScope.kind === "bot"
        ? (props.bots.find((bot) => bot.id === sourceScope.botId)?.name ?? gt("Bot"))
        : sourceScope.kind === "channel"
          ? `#${props.rooms.find((room) => room.id === sourceScope.roomId)?.slug ?? ""}`
          : gt("Thread");

  const run = <A, E>(
    kind: NonNullable<typeof busy>,
    errorTitle: string,
    fn: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ) => {
    setBusy(kind);
    void fn()
      .then((result) => {
        const value = unwrapBotCommandResult(result, errorTitle, m);
        if (value !== null) onSuccess?.(value);
      })
      .finally(() => setBusy(null));
  };

  return (
    <div
      id={`event-source-${environmentId}-${source.id}`}
      className={cn(
        "overflow-hidden rounded-xl border bg-card/70 shadow-2xs transition-colors",
        props.highlighted ? "border-primary/70 ring-1 ring-primary/30" : "border-border/70",
        !source.enabled && "opacity-75",
      )}
    >
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          aria-expanded={props.expanded}
          onClick={props.onToggleExpanded}
          className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden="true"
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg border",
              SOURCE_TILE_CLASSNAME[source.config.kind],
            )}
          >
            <SourceIconGlyph iconName={defaultEventSourceIconName(source)} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-foreground">{displayName}</span>
              {isSystemManagedEventSourceKind(source.config.kind) ? (
                <Badge size="sm" variant="outline">
                  <T>System</T>
                </Badge>
              ) : null}
              {!source.enabled ? (
                <Badge size="sm" variant="outline">
                  <T>Paused</T>
                </Badge>
              ) : null}
              {props.showMachine ? (
                <MachineBadge environmentId={environmentId} environments={props.environments} />
              ) : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <SourceSchedulePill config={source.config} />
              <EventUrgencyBadge urgency={source.defaultUrgency} />
              <SourceScopePill scope={source.scope} bots={props.bots} rooms={props.rooms} />
            </div>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {eventSourceCapabilities(source).canTrigger ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="outline"
                    aria-label={gt("Trigger {name} now", { name: displayName })}
                    disabled={busy !== null || !canManage || !source.enabled}
                    onClick={() =>
                      run(
                        "trigger",
                        gt("Could not trigger event source"),
                        () => triggerNow({ environmentId, input: { sourceId: source.id } }),
                        () => {
                          toastManager.add(
                            stackedThreadToast({ type: "success", title: gt("Event triggered") }),
                          );
                        },
                      )
                    }
                  >
                    {busy === "trigger" ? <Spinner size="xs" /> : <ZapIcon className="size-3" />}
                  </Button>
                }
              />
              <TooltipPopup>
                {source.enabled
                  ? gt("Trigger {name} now", { name: displayName })
                  : gt("Paused sources cannot be triggered")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {eventSourceCapabilities(source).canToggle ? (
            <Switch
              size="sm"
              checked={source.enabled}
              disabled={busy !== null || !canManage}
              aria-label={
                source.enabled
                  ? gt("Pause {name}", { name: displayName })
                  : gt("Enable {name}", { name: displayName })
              }
              onCheckedChange={(checked) =>
                run("toggle", gt("Could not toggle event source"), () =>
                  setSourceEnabled({
                    environmentId,
                    input: { sourceId: source.id, enabled: checked },
                  }),
                )
              }
            />
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-expanded={props.expanded}
            aria-label={
              props.expanded
                ? gt("Collapse {name}", { name: displayName })
                : gt("Expand {name}", { name: displayName })
            }
            onClick={props.onToggleExpanded}
          >
            <ChevronDownIcon
              className={cn(
                "size-4 transition-transform duration-150",
                props.expanded && "rotate-180",
              )}
            />
          </Button>
        </div>
      </div>

      {props.expanded ? (
        <div className="space-y-3 border-t border-border/60 bg-background/50 px-4 py-3">
          <div className="divide-y divide-border/40">
            <DetailRow
              label={gt("Event type")}
              value={source.config.eventType ?? gt("Built-in default")}
            />
            <DetailRow label={gt("Scope")} value={scopeLabel} />
            <DetailRow label={gt("Fired")} value={gt("{count}×", { count: source.fireCount })} />
            {source.lastFiredAt ? (
              <DetailRow
                label={gt("Last fired")}
                value={new Date(source.lastFiredAt).toLocaleString()}
              />
            ) : null}
            {source.nextFireAt ? (
              <DetailRow
                label={gt("Next fire")}
                value={new Date(source.nextFireAt).toLocaleString()}
              />
            ) : null}
          </div>

          {source.forecast && source.forecast.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-border/60 bg-muted/20 p-2.5">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>Forecast</T>
              </span>
              <ul className="space-y-1 text-2xs">
                {source.forecast.map((item) => (
                  <li
                    key={`${item.eventType}:${item.expectedAt}:${item.summary}`}
                    className="flex items-center justify-between gap-2 text-foreground/90"
                  >
                    <span className="truncate">{item.summary}</span>
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {new Date(item.expectedAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {source.config.kind === "webhook" ? (
            <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
                  <T>Webhook endpoint</T>
                  <BotInfoTooltip
                    text={gt("Tokens are shown once at creation. Rotate to generate a new URL.")}
                  />
                </span>
                <div className="flex items-center gap-1">
                  {revealedUrl ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard?.writeText(revealedUrl);
                        toastManager.add(
                          stackedThreadToast({ type: "success", title: gt("Webhook URL copied") }),
                        );
                      }}
                    >
                      <CopyIcon className="mr-1 size-3" />
                      <T>Copy URL</T>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy !== null || !canManage}
                    onClick={() =>
                      run(
                        "rotate",
                        gt("Could not rotate webhook URL"),
                        () => rotateWebhook({ environmentId, input: { sourceId: source.id } }),
                        (rotated) => {
                          if (!rotated.webhookUrl) return;
                          const url = resolveAbsoluteWebhookUrl(
                            rotated.webhookUrl,
                            environmentHttpBaseUrl,
                          );
                          setRotatedUrl(url);
                          void navigator.clipboard?.writeText(url);
                          toastManager.add(
                            stackedThreadToast({
                              type: "success",
                              title: gt("Rotated webhook URL copied"),
                            }),
                          );
                        },
                      )
                    }
                  >
                    <RefreshCwIcon className="mr-1 size-3" />
                    {revealedUrl ? <T>Rotate</T> : <T>Reveal new URL</T>}
                  </Button>
                </div>
              </div>
              {revealedUrl ? (
                <p className="truncate font-mono text-2xs text-foreground">{revealedUrl}</p>
              ) : null}
            </div>
          ) : null}

          {(() => {
            const caps = eventSourceCapabilities(source);
            if (!caps.canEdit && !caps.canDelete) return null;
            return (
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                {caps.canEdit ? (
                  <Button type="button" size="xs" variant="outline" onClick={props.onEdit}>
                    <PencilIcon className="mr-1 size-3" />
                    <T>Edit</T>
                  </Button>
                ) : null}
                {caps.canDelete ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-destructive"
                    disabled={busy !== null || !canManage}
                    onClick={() =>
                      run("delete", gt("Could not delete event source"), () =>
                        deleteSource({ environmentId, input: { sourceId: source.id } }),
                      )
                    }
                  >
                    <Trash2Icon className="mr-1 size-3" />
                    <T>Delete</T>
                  </Button>
                ) : null}
              </div>
            );
          })()}
        </div>
      ) : null}
    </div>
  );
}

export function EventSourcesSettingsPanel(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly sourceId?: string | undefined;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environments, connectedEnvironments } = useSettingsScope();

  const scopedIds =
    scope.environmentIds.length > 0
      ? scope.environmentIds
      : connectedEnvironments.map((environment) => environment.environmentId);
  const environmentIds = (
    target.environmentId !== undefined ? [target.environmentId] : scopedIds
  ).filter((environmentId, index, all) => all.indexOf(environmentId) === index);
  const showMachine = environmentIds.length > 1;

  const botEntries = useAllEnvironmentsBots(environmentIds);
  const eventEntries = useAllEnvironmentsEvents(environmentIds);
  const sourceCount = eventEntries.reduce((total, entry) => total + entry.sources.length, 0);

  const botEntryFor = (environmentId: EnvironmentId) =>
    botEntries.find((entry) => entry.environmentId === environmentId) ?? null;

  const [expandedKeys, setExpandedKeys] = useState<Readonly<Record<string, boolean>>>(() =>
    target.sourceId
      ? {
          [target.environmentId ? `${target.environmentId}:${target.sourceId}` : target.sourceId]:
            true,
        }
      : {},
  );
  const [revealedWebhookUrls, setRevealedWebhookUrls] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<{
    readonly source: EventSource;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [dialogEnvironmentId, setDialogEnvironmentId] = useState<EnvironmentId | null>(null);
  const [sourceKind, setSourceKind] = useState<NewSourceKind>("timer_interval");
  const [sourceName, setSourceName] = useState("");
  const [sourceIconName, setSourceIconName] = useState<string | null>(null);
  const [sourceScopeValue, setSourceScopeValue] = useState("__global__");
  const [scopeFilter, setScopeFilter] = useState<"all" | EventSourceScope["kind"]>("all");
  const [sourceDefaultUrgency, setSourceDefaultUrgency] =
    useState<EventUrgency>(DEFAULT_EVENT_URGENCY);
  const [sourceIntervalMins, setSourceIntervalMins] = useState("15");
  const [sourceHour, setSourceHour] = useState("3");
  const [sourceMinute, setSourceMinute] = useState("0");
  const [sourceWeekdays, setSourceWeekdays] = useState<ReadonlyArray<number>>([]);
  const [sourceEventType, setSourceEventType] = useState("");
  const [sourceWebhookSecret, setSourceWebhookSecret] = useState("");
  const [webhookSigHeader, setWebhookSigHeader] = useState("x-hub-signature-256");
  const [webhookSigPrefix, setWebhookSigPrefix] = useState("sha256=");
  const [webhookSigEncoding, setWebhookSigEncoding] = useState<"hex" | "base64">("hex");
  const [webhookMaxAgeMinutes, setWebhookMaxAgeMinutes] = useState("");
  const [webhookReplayKey, setWebhookReplayKey] = useState("");
  const [webhookCoalesceKey, setWebhookCoalesceKey] = useState("");
  const [webhookCoalesceWindowSeconds, setWebhookCoalesceWindowSeconds] = useState("120");
  const nextFilterIdRef = useRef(0);
  const [webhookFilters, setWebhookFilters] = useState<
    ReadonlyArray<{
      readonly id: string;
      readonly path: string;
      readonly op: WebhookFilter["op"];
      readonly value: string;
    }>
  >([]);
  const [sourceMcpServerId, setSourceMcpServerId] = useState("");
  const [sourceMcpMethod, setSourceMcpMethod] = useState("notifications/*");
  const [saving, setSaving] = useState(false);

  const upsertSource = useAtomCommand(serverEnvironment.upsertEventSource);

  const dialogBots = dialogEnvironmentId
    ? (botEntryFor(dialogEnvironmentId)?.bots ?? [])
    : (botEntries[0]?.bots ?? []);
  const dialogRooms = dialogEnvironmentId
    ? (botEntryFor(dialogEnvironmentId)?.rooms ?? [])
    : (botEntries[0]?.rooms ?? []);
  const canManageDialog = useAtomValue(
    dialogEnvironmentId
      ? serverEnvironment.upsertEventSource.permissionAtom(dialogEnvironmentId)
      : FALSE_ATOM,
  );

  const openCreateSource = () => {
    setEditing(null);
    setDialogEnvironmentId(environmentIds[0] ?? null);
    setSourceKind("timer_interval");
    setSourceName("");
    setSourceIconName(null);
    setSourceScopeValue("__global__");
    setSourceDefaultUrgency(DEFAULT_EVENT_URGENCY);
    setSourceIntervalMins("15");
    setSourceHour("3");
    setSourceMinute("0");
    setSourceWeekdays([]);
    setSourceEventType("");
    setSourceWebhookSecret("");
    setWebhookSigHeader("x-hub-signature-256");
    setWebhookSigPrefix("sha256=");
    setWebhookSigEncoding("hex");
    setWebhookMaxAgeMinutes("");
    setWebhookReplayKey("");
    setWebhookCoalesceKey("");
    setWebhookCoalesceWindowSeconds("120");
    setWebhookFilters([]);
    setSourceMcpServerId("");
    setSourceMcpMethod("notifications/*");
    setDialogOpen(true);
  };

  const openEditSource = (source: EventSource, environmentId: EnvironmentId) => {
    if (
      source.config.kind !== "timer_interval" &&
      source.config.kind !== "timer_fixed_time" &&
      source.config.kind !== "webhook" &&
      source.config.kind !== "mcp_push"
    ) {
      return;
    }
    setEditing({ source, environmentId });
    setDialogEnvironmentId(environmentId);
    setSourceKind(source.config.kind);
    setSourceName(source.name);
    setSourceIconName(source.icon ?? null);
    setSourceScopeValue(
      source.scope.kind === "global"
        ? "__global__"
        : source.scope.kind === "bot"
          ? `bot:${source.scope.botId}`
          : source.scope.kind === "channel"
            ? `room:${source.scope.roomId}`
            : `thread:${source.scope.threadId}`,
    );
    setSourceDefaultUrgency(source.defaultUrgency);
    if (source.config.kind === "timer_interval") {
      setSourceIntervalMins(String(source.config.everyMs / 60_000));
    } else if (source.config.kind === "timer_fixed_time") {
      const [hour = "3", minute = "0"] = source.config.timeOfDay.split(":");
      setSourceHour(String(Number(hour) || 0));
      setSourceMinute(String(Number(minute) || 0));
      setSourceWeekdays(source.config.weekdays ?? []);
    } else if (source.config.kind === "webhook") {
      setWebhookSigHeader(source.config.signature?.header ?? "x-hub-signature-256");
      setWebhookSigPrefix(source.config.signature?.prefix ?? "sha256=");
      setWebhookSigEncoding(source.config.signature?.encoding ?? "hex");
      setWebhookMaxAgeMinutes(
        source.config.maxDeliveryAgeMinutes != null
          ? String(source.config.maxDeliveryAgeMinutes)
          : "",
      );
      setWebhookReplayKey(source.config.dedupe?.replayKey ?? "");
      setWebhookCoalesceKey(source.config.dedupe?.coalesceKey ?? "");
      setWebhookCoalesceWindowSeconds(
        source.config.dedupe?.coalesceWindowSeconds != null
          ? String(source.config.dedupe.coalesceWindowSeconds)
          : "120",
      );
      setWebhookFilters(
        (source.config.filters ?? []).map((filter, idx) => ({
          id: `filter-${idx}-${filter.path}-${filter.op}`,
          path: filter.path,
          op: filter.op,
          value:
            filter.op === "exists"
              ? ""
              : filter.op === "in"
                ? filter.value.join(", ")
                : filter.value,
        })),
      );
    } else if (source.config.kind === "mcp_push") {
      setSourceMcpServerId(source.config.serverId ?? "");
      setSourceMcpMethod(source.config.methodPattern);
    }
    setSourceEventType(source.config.eventType ?? "");
    setSourceWebhookSecret("");
    setDialogOpen(true);
  };

  const handleSourceKindChange = (nextKind: NewSourceKind) => {
    setSourceKind(nextKind);
    if (editing === null) setSourceEventType("");
  };

  const handleSaveSource = async (event: React.FormEvent) => {
    event.preventDefault();
    const environmentId = dialogEnvironmentId;
    if (!environmentId) return;

    const scopeSelection: EventSourceScope =
      sourceScopeValue === "__global__"
        ? { kind: "global" }
        : sourceScopeValue.startsWith("bot:")
          ? { kind: "bot", botId: sourceScopeValue.slice("bot:".length) as BotId }
          : sourceScopeValue.startsWith("thread:")
            ? { kind: "thread", threadId: sourceScopeValue.slice("thread:".length) as ThreadId }
            : { kind: "channel", roomId: sourceScopeValue.slice("room:".length) as BotRoomId };

    const existingConfig = editing?.source.config;
    const trimmedEventType = sourceEventType.trim();
    const trimmedSecret = sourceWebhookSecret.trim();

    let config: EventSourceConfig;
    if (sourceKind === "timer_interval") {
      config = {
        kind: "timer_interval",
        everyMs: scheduleIntervalMs(sourceIntervalMins, 15),
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    } else if (sourceKind === "timer_fixed_time") {
      const preservedTimeZone =
        existingConfig?.kind === "timer_fixed_time" ? existingConfig.timeZone : undefined;
      const clampedHour = Math.max(0, Math.min(23, Math.round(Number(sourceHour) || 0)));
      const clampedMin = Math.max(0, Math.min(59, Math.round(Number(sourceMinute) || 0)));
      config = {
        kind: "timer_fixed_time",
        timeOfDay: `${String(clampedHour).padStart(2, "0")}:${String(clampedMin).padStart(2, "0")}`,
        ...(sourceWeekdays.length > 0 ? { weekdays: sourceWeekdays } : {}),
        ...(preservedTimeZone ? { timeZone: preservedTimeZone } : {}),
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    } else if (sourceKind === "webhook") {
      const trimmedHeader = webhookSigHeader.trim();
      const shouldSign =
        trimmedSecret.length > 0 ||
        (existingConfig?.kind === "webhook" &&
          existingConfig.signature != null &&
          trimmedHeader.length > 0);
      const signature: WebhookSignature | null | undefined = shouldSign
        ? {
            header: trimmedHeader || "x-hub-signature-256",
            prefix: webhookSigPrefix,
            encoding: webhookSigEncoding,
          }
        : existingConfig?.kind === "webhook" && existingConfig.signature != null
          ? null
          : undefined;
      const parsedMaxAge = Number(webhookMaxAgeMinutes.trim());
      const maxDeliveryAgeMinutes: number | null | undefined = webhookMaxAgeMinutes.trim()
        ? Number.isFinite(parsedMaxAge)
          ? Math.max(1, Math.min(24 * 60, Math.round(parsedMaxAge)))
          : undefined
        : existingConfig?.kind === "webhook" && existingConfig.maxDeliveryAgeMinutes != null
          ? null
          : undefined;
      const trimmedReplay = webhookReplayKey.trim();
      const trimmedCoalesce = webhookCoalesceKey.trim();
      if (trimmedReplay && !isWebhookDedupeTemplate(trimmedReplay)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Invalid replay key template"),
            description: gt("Use placeholders like {example}.", {
              example: "{{headers.x-delivery-id}}",
            }),
          }),
        );
        return;
      }
      if (trimmedCoalesce && !isWebhookDedupeTemplate(trimmedCoalesce)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Invalid coalesce key template"),
            description: gt("Use placeholders like {example}.", {
              example: "{{body.repository.full_name}}",
            }),
          }),
        );
        return;
      }
      const parsedCoalesceWindow = Number(webhookCoalesceWindowSeconds.trim());
      const dedupe: WebhookDedupe | undefined =
        trimmedReplay || trimmedCoalesce
          ? {
              ...(trimmedReplay ? { replayKey: trimmedReplay } : {}),
              ...(trimmedCoalesce ? { coalesceKey: trimmedCoalesce } : {}),
              ...(trimmedCoalesce && Number.isFinite(parsedCoalesceWindow)
                ? {
                    coalesceWindowSeconds: Math.max(
                      10,
                      Math.min(3600, Math.round(parsedCoalesceWindow)),
                    ),
                  }
                : {}),
            }
          : undefined;
      const compiledFilters: Array<WebhookFilter> = [];
      for (const draft of webhookFilters) {
        const path = draft.path.trim();
        if (!path) continue;
        if (!/^(body|headers|query)(\.|$)/.test(path)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Invalid webhook filter path"),
              description: gt("Filter paths must start with body., headers., or query.."),
            }),
          );
          return;
        }
        if (draft.op === "exists") {
          compiledFilters.push({ path, op: "exists" });
        } else if (draft.op === "in") {
          const values = draft.value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
          if (values.length === 0) continue;
          compiledFilters.push({ path, op: "in", value: values });
        } else {
          compiledFilters.push({ path, op: draft.op, value: draft.value });
        }
      }
      config = {
        kind: "webhook",
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
        ...(signature !== undefined ? { signature } : {}),
        ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}),
        ...(compiledFilters.length > 0 ||
        (existingConfig?.kind === "webhook" && existingConfig.filters?.length)
          ? { filters: compiledFilters }
          : {}),
        ...(dedupe !== undefined ? { dedupe } : {}),
      };
    } else {
      // Leaving Advanced empty clears the override, so the source falls back to its derived default.
      config = {
        kind: "mcp_push",
        ...(sourceMcpServerId.trim() ? { serverId: sourceMcpServerId.trim() } : {}),
        methodPattern: sourceMcpMethod.trim() || "notifications/*",
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    }

    const isEditing = editing !== null;
    setSaving(true);
    void upsertSource({
      environmentId,
      input: {
        ...(editing ? { id: editing.source.id } : {}),
        ...(editing ? { enabled: editing.source.enabled } : {}),
        name: sourceName.trim(),
        icon: sourceIconName,
        scope: scopeSelection,
        config,
        defaultUrgency: sourceDefaultUrgency,
        ...(sourceKind === "webhook" && trimmedSecret
          ? { webhookSigningSecret: trimmedSecret }
          : {}),
      },
    })
      .then((result) => {
        const saved = unwrapBotCommandResult(
          result,
          isEditing ? gt("Could not save event source") : gt("Could not create event source"),
        );
        if (saved === null) return;
        setDialogOpen(false);
        setEditing(null);
        if (!isEditing && saved.webhookUrl) {
          const key = `${environmentId}:${saved.source.id}`;
          const webhookUrl = saved.webhookUrl;
          setRevealedWebhookUrls((prev) => ({ ...prev, [key]: webhookUrl }));
          setExpandedKeys((prev) => ({ ...prev, [key]: true }));
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt("Webhook source created. Open it to copy the URL."),
            }),
          );
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: isEditing ? gt("Event source updated") : gt("Event source created"),
          }),
        );
      })
      .finally(() => setSaving(false));
  };

  const derivedEventType = DEFAULT_SOURCE_EVENT_TYPES[sourceKind] || gt("Derived from this source");

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("event-sources")}
        title={gt("Event sources")}
        variant="plain"
        headerAction={
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {showMachine
                ? gt("{count} across {machines} machines", {
                    count: sourceCount,
                    machines: environmentIds.length,
                  })
                : gt("{count} sources", { count: sourceCount })}
            </span>
            <Button size="xs" disabled={environmentIds.length === 0} onClick={openCreateSource}>
              <PlusIcon className="mr-1 size-3" />
              <T>New source</T>
            </Button>
          </div>
        }
      >
        {sourceCount === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-card/40 p-6 text-center">
            <p className="text-sm font-medium text-foreground">
              <T>No event sources yet</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>A source emits events that bots and channels listen for.</T>
            </p>
            <Button
              size="xs"
              className="mt-3"
              disabled={environmentIds.length === 0}
              onClick={openCreateSource}
            >
              <PlusIcon className="mr-1 size-3" />
              <T>Create event source</T>
            </Button>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-1">
              {SCOPE_FILTERS.map((filter) => (
                <Button
                  key={filter.kind}
                  size="xs"
                  variant={scopeFilter === filter.kind ? "secondary" : "ghost"}
                  aria-pressed={scopeFilter === filter.kind}
                  onClick={() => setScopeFilter(filter.kind)}
                >
                  {filter.label()}
                </Button>
              ))}
            </div>
            {eventEntries.flatMap((entry) =>
              entry.sources
                .filter((source) => scopeFilter === "all" || source.scope.kind === scopeFilter)
                .map((source) => {
                  const key = `${entry.environmentId}:${source.id}`;
                  const expanded =
                    expandedKeys[key] !== undefined
                      ? Boolean(expandedKeys[key])
                      : target.sourceId === source.id;
                  return (
                    <EventSourceCard
                      key={key}
                      source={source}
                      environmentId={entry.environmentId}
                      bots={botEntryFor(entry.environmentId)?.bots ?? []}
                      rooms={botEntryFor(entry.environmentId)?.rooms ?? []}
                      environments={environments}
                      showMachine={showMachine}
                      expanded={expanded}
                      highlighted={target.sourceId === source.id}
                      initialRevealedUrl={revealedWebhookUrls[key] ?? null}
                      onToggleExpanded={() =>
                        setExpandedKeys((prev) => ({ ...prev, [key]: !expanded }))
                      }
                      onEdit={() => openEditSource(source, entry.environmentId)}
                    />
                  );
                }),
            )}
          </div>
        )}
      </SettingsSection>

      <GlobalListenersSection environmentIds={environmentIds} environments={environments} />

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setEditing(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editing ? <T>Edit event source</T> : <T>New event source</T>}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(event) => void handleSaveSource(event)} className="space-y-3">
              {environmentIds.length > 1 ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-machine">
                    <T>Machine</T>
                  </Label>
                  <Select
                    value={dialogEnvironmentId ?? ""}
                    disabled={editing !== null}
                    onValueChange={(value) => {
                      if (value) {
                        setDialogEnvironmentId(value as EnvironmentId);
                        // Scopes name this machine's bots and channels, so they cannot carry over.
                        setSourceScopeValue("__global__");
                      }
                    }}
                  >
                    <SelectTrigger id="evtsrc-machine">
                      <SelectValue>
                        {dialogEnvironmentId
                          ? (() => {
                              const environment = environments.find(
                                (entry) => entry.environmentId === dialogEnvironmentId,
                              );
                              return environment
                                ? settingsScopeEnvironmentLabel(environment, environments)
                                : dialogEnvironmentId;
                            })()
                          : ""}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {environmentIds.map((environmentId) => {
                        const environment = environments.find(
                          (entry) => entry.environmentId === environmentId,
                        );
                        return (
                          <SelectItem key={environmentId} value={environmentId}>
                            {environment
                              ? settingsScopeEnvironmentLabel(environment, environments)
                              : environmentId}
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className="flex items-end gap-2">
                <div className="space-y-1">
                  <Label>
                    <T>Icon</T>
                  </Label>
                  <Popover>
                    <PopoverTrigger
                      render={
                        <button
                          type="button"
                          aria-label={gt("Choose event source icon")}
                          className={cn(
                            "flex size-9 items-center justify-center rounded-lg border transition-colors hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                            SOURCE_TILE_CLASSNAME[sourceKind],
                          )}
                        >
                          <SourceIconGlyph
                            iconName={
                              sourceIconName ??
                              defaultEventSourceIconName({
                                icon: null,
                                config:
                                  sourceKind === "timer_interval"
                                    ? { kind: "timer_interval", everyMs: 60_000 }
                                    : sourceKind === "timer_fixed_time"
                                      ? { kind: "timer_fixed_time", timeOfDay: "03:00" }
                                      : sourceKind === "webhook"
                                        ? { kind: "webhook" }
                                        : { kind: "mcp_push", methodPattern: "notifications/*" },
                              })
                            }
                          />
                        </button>
                      }
                    />
                    <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
                      <div className="grid w-52 grid-cols-4 gap-1 p-2">
                        {EVENT_SOURCE_ICON_PRESETS.map((iconPreset) => (
                          <PopoverClose
                            key={iconPreset}
                            render={
                              <button
                                type="button"
                                aria-label={iconPreset}
                                onClick={() => setSourceIconName(iconPreset)}
                                className={cn(
                                  "flex size-10 items-center justify-center rounded-lg border transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                                  sourceIconName === iconPreset
                                    ? "border-primary bg-primary/15 text-foreground"
                                    : "border-transparent text-muted-foreground",
                                )}
                              >
                                <SourceIconGlyph iconName={iconPreset} />
                              </button>
                            }
                          />
                        ))}
                      </div>
                    </PopoverPopup>
                  </Popover>
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor="evtsrc-name">
                    <T>Name</T>
                  </Label>
                  <Input
                    id="evtsrc-name"
                    required
                    value={sourceName}
                    onChange={(event) => setSourceName(event.target.value)}
                    placeholder={gt("e.g. 15m Heartbeat or GitHub Deploy")}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Source kind</T>
                  </Label>
                  <Select
                    value={sourceKind}
                    disabled={editing !== null}
                    onValueChange={(value) => {
                      if (value) handleSourceKindChange(value as NewSourceKind);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceKind === "timer_interval" ? (
                          <T>Interval timer</T>
                        ) : sourceKind === "timer_fixed_time" ? (
                          <T>Daily fixed time</T>
                        ) : sourceKind === "webhook" ? (
                          <T>Inbound webhook</T>
                        ) : (
                          <T>MCP push notification</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="timer_interval">
                        <T>Interval timer</T>
                      </SelectItem>
                      <SelectItem value="timer_fixed_time">
                        <T>Daily fixed time</T>
                      </SelectItem>
                      <SelectItem value="webhook">
                        <T>Inbound webhook</T>
                      </SelectItem>
                      <SelectItem value="mcp_push">
                        <T>MCP push notification</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>
                    <T>Default urgency</T>
                  </Label>
                  <EventUrgencySelect
                    value={sourceDefaultUrgency}
                    onValueChange={(value) =>
                      setSourceDefaultUrgency(value ?? DEFAULT_EVENT_URGENCY)
                    }
                    ariaLabel={gt("Default event urgency")}
                  />
                </div>

                <div className="space-y-1">
                  <Label>
                    <T>Scope</T>
                  </Label>
                  <Select
                    value={sourceScopeValue}
                    onValueChange={(value) => {
                      if (value) setSourceScopeValue(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceScopeValue === "__global__"
                          ? gt("Global")
                          : sourceScopeValue.startsWith("bot:")
                            ? (dialogBots.find(
                                (bot) => bot.id === sourceScopeValue.slice("bot:".length),
                              )?.name ?? gt("Bot"))
                            : sourceScopeValue.startsWith("thread:")
                              ? gt("Thread")
                              : `#${dialogRooms.find((room) => room.id === sourceScopeValue.slice("room:".length))?.slug ?? ""}`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__global__">
                        <T>Global</T>
                      </SelectItem>
                      {dialogBots.map((bot) => (
                        <SelectItem key={bot.id} value={`bot:${bot.id}`}>
                          {bot.name} (@{bot.handle})
                        </SelectItem>
                      ))}
                      {dialogRooms.map((room) => (
                        <SelectItem key={room.id} value={`room:${room.id}`}>
                          #{room.slug}
                        </SelectItem>
                      ))}
                      {editing?.source.scope.kind === "thread" ? (
                        <SelectItem value={`thread:${editing.source.scope.threadId}`}>
                          <T>Thread</T>
                        </SelectItem>
                      ) : null}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {sourceKind === "timer_interval" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-interval">
                    <T>Interval (minutes)</T>
                  </Label>
                  <Input
                    id="evtsrc-interval"
                    type="number"
                    min={1}
                    max={10080}
                    step="any"
                    value={sourceIntervalMins}
                    onChange={(event) => setSourceIntervalMins(event.target.value)}
                  />
                </div>
              ) : sourceKind === "timer_fixed_time" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-hour">
                      <T>Hour (0-23)</T>
                    </Label>
                    <Input
                      id="evtsrc-hour"
                      type="number"
                      min={0}
                      max={23}
                      value={sourceHour}
                      onChange={(event) => setSourceHour(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-minute">
                      <T>Minute (0-59)</T>
                    </Label>
                    <Input
                      id="evtsrc-minute"
                      type="number"
                      min={0}
                      max={59}
                      value={sourceMinute}
                      onChange={(event) => setSourceMinute(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label>
                      <T>Days</T>
                    </Label>
                    <div className="flex flex-wrap gap-1.5">
                      {[
                        { day: 0, label: gt("Sun") },
                        { day: 1, label: gt("Mon") },
                        { day: 2, label: gt("Tue") },
                        { day: 3, label: gt("Wed") },
                        { day: 4, label: gt("Thu") },
                        { day: 5, label: gt("Fri") },
                        { day: 6, label: gt("Sat") },
                      ].map(({ day, label }) => {
                        const selected = sourceWeekdays.includes(day);
                        return (
                          <Button
                            key={day}
                            type="button"
                            size="xs"
                            variant={selected ? "default" : "outline"}
                            aria-pressed={selected}
                            onClick={() =>
                              setSourceWeekdays((prev) => toggleScheduleWeekday(prev, day))
                            }
                          >
                            {label}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                  <p className="text-2xs text-muted-foreground sm:col-span-2">
                    {(() => {
                      const configuredTimeZone =
                        editing?.source.config.kind === "timer_fixed_time"
                          ? editing.source.config.timeZone
                          : undefined;
                      if (configuredTimeZone) {
                        return gt("Time ({timeZone})", { timeZone: configuredTimeZone });
                      }
                      const tz = eventEntries.find(
                        (entry) => entry.environmentId === dialogEnvironmentId,
                      )?.serverTimeZone;
                      return (
                        <>
                          <T>Runs in the server&apos;s local timezone.</T>
                          {tz ? ` (${tz})` : null}
                        </>
                      );
                    })()}
                  </p>
                </div>
              ) : sourceKind === "webhook" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-secret">
                    <T>HMAC secret (optional)</T>
                  </Label>
                  <Input
                    id="evtsrc-secret"
                    type="password"
                    value={sourceWebhookSecret}
                    onChange={(event) => setSourceWebhookSecret(event.target.value)}
                    placeholder={gt("x-hub-signature-256")}
                  />
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-mcp-server">
                      <T>MCP server ID (optional)</T>
                    </Label>
                    <Input
                      id="evtsrc-mcp-server"
                      value={sourceMcpServerId}
                      onChange={(event) => setSourceMcpServerId(event.target.value)}
                      placeholder={gt("Any server")}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-mcp-method">
                      <T>Notification pattern</T>
                    </Label>
                    <Input
                      id="evtsrc-mcp-method"
                      value={sourceMcpMethod}
                      onChange={(event) => setSourceMcpMethod(event.target.value)}
                    />
                  </div>
                </div>
              )}

              <details className="group rounded-lg border border-border/70 bg-muted/20">
                <summary className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
                  <ChevronDownIcon
                    aria-hidden="true"
                    className="size-3.5 transition-transform duration-150 group-open:rotate-180"
                  />
                  <T>Advanced</T>
                </summary>
                <div className="space-y-3 border-t border-border/60 p-2.5">
                  <div className="space-y-1.5">
                    <Label htmlFor="evtsrc-type">
                      <T>Event type</T>
                    </Label>
                    <Input
                      id="evtsrc-type"
                      value={sourceEventType}
                      onChange={(event) => setSourceEventType(event.target.value)}
                      placeholder={derivedEventType}
                    />
                    <p className="text-2xs text-muted-foreground">
                      <T>Only listeners filter on this. Leave it blank to use the default.</T>
                    </p>
                  </div>
                  {sourceKind === "webhook" ? (
                    <div className="space-y-3 border-t border-border/50 pt-2.5">
                      <div className="grid gap-2 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-sig-header">
                            <T>Signature header</T>
                          </Label>
                          <Input
                            id="evtsrc-sig-header"
                            value={webhookSigHeader}
                            onChange={(event) => setWebhookSigHeader(event.target.value)}
                            placeholder="x-hub-signature-256"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-sig-prefix">
                            <T>Signature prefix</T>
                          </Label>
                          <Input
                            id="evtsrc-sig-prefix"
                            value={webhookSigPrefix}
                            onChange={(event) => setWebhookSigPrefix(event.target.value)}
                            placeholder="sha256="
                          />
                        </div>
                        <div className="space-y-1">
                          <Label>
                            <T>Encoding</T>
                          </Label>
                          <Select
                            value={webhookSigEncoding}
                            onValueChange={(value) => {
                              if (value === "hex" || value === "base64") {
                                setWebhookSigEncoding(value);
                              }
                            }}
                          >
                            <SelectTrigger aria-label={gt("Signature encoding")}>
                              <SelectValue>{webhookSigEncoding}</SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              <SelectItem value="hex">hex</SelectItem>
                              <SelectItem value="base64">base64</SelectItem>
                            </SelectPopup>
                          </Select>
                        </div>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-max-age">
                            <T>Max delivery age (min)</T>
                          </Label>
                          <Input
                            id="evtsrc-max-age"
                            type="number"
                            min={1}
                            max={1440}
                            value={webhookMaxAgeMinutes}
                            onChange={(event) => setWebhookMaxAgeMinutes(event.target.value)}
                            placeholder={gt("No limit")}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-coalesce-win">
                            <T>Coalesce window (sec)</T>
                          </Label>
                          <Input
                            id="evtsrc-coalesce-win"
                            type="number"
                            min={10}
                            max={3600}
                            value={webhookCoalesceWindowSeconds}
                            onChange={(event) =>
                              setWebhookCoalesceWindowSeconds(event.target.value)
                            }
                          />
                        </div>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-replay-key">
                            <T>Replay key template</T>
                          </Label>
                          <Input
                            id="evtsrc-replay-key"
                            value={webhookReplayKey}
                            onChange={(event) => setWebhookReplayKey(event.target.value)}
                            placeholder="{{headers.x-delivery-id}}"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="evtsrc-coalesce-key">
                            <T>Coalesce key template</T>
                          </Label>
                          <Input
                            id="evtsrc-coalesce-key"
                            value={webhookCoalesceKey}
                            onChange={(event) => setWebhookCoalesceKey(event.target.value)}
                            placeholder="{{body.repository.full_name}}"
                          />
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <Label>
                            <T>Filters</T>
                          </Label>
                          {webhookFilters.length < 16 ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setWebhookFilters((prev) => [
                                  ...prev,
                                  {
                                    id: `filter-draft-${++nextFilterIdRef.current}`,
                                    path: "body.action",
                                    op: "equals",
                                    value: "",
                                  },
                                ])
                              }
                            >
                              <PlusIcon className="mr-1 size-3" />
                              <T>Add filter</T>
                            </Button>
                          ) : null}
                        </div>
                        {webhookFilters.map((filter) => (
                          <div
                            key={filter.id}
                            className="grid grid-cols-[1fr_auto_1fr_auto] items-center gap-1.5"
                          >
                            <Input
                              value={filter.path}
                              onChange={(event) =>
                                setWebhookFilters((prev) =>
                                  prev.map((item) =>
                                    item.id === filter.id
                                      ? { ...item, path: event.target.value }
                                      : item,
                                  ),
                                )
                              }
                              placeholder="body.action"
                            />
                            <Select
                              value={filter.op}
                              onValueChange={(value) => {
                                if (
                                  value === "equals" ||
                                  value === "notEquals" ||
                                  value === "startsWith" ||
                                  value === "in" ||
                                  value === "exists"
                                ) {
                                  setWebhookFilters((prev) =>
                                    prev.map((item) =>
                                      item.id === filter.id ? { ...item, op: value } : item,
                                    ),
                                  );
                                }
                              }}
                            >
                              <SelectTrigger aria-label={gt("Filter operator")}>
                                <SelectValue>{filter.op}</SelectValue>
                              </SelectTrigger>
                              <SelectPopup>
                                <SelectItem value="equals">equals</SelectItem>
                                <SelectItem value="notEquals">notEquals</SelectItem>
                                <SelectItem value="startsWith">startsWith</SelectItem>
                                <SelectItem value="in">in</SelectItem>
                                <SelectItem value="exists">exists</SelectItem>
                              </SelectPopup>
                            </Select>
                            {filter.op === "exists" ? (
                              <span className="text-2xs text-muted-foreground">
                                <T>Present</T>
                              </span>
                            ) : (
                              <Input
                                value={filter.value}
                                onChange={(event) =>
                                  setWebhookFilters((prev) =>
                                    prev.map((item) =>
                                      item.id === filter.id
                                        ? { ...item, value: event.target.value }
                                        : item,
                                    ),
                                  )
                                }
                                placeholder={
                                  filter.op === "in" ? gt("a, b, c") : gt("Expected value")
                                }
                              />
                            )}
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt("Remove filter")}
                              onClick={() =>
                                setWebhookFilters((prev) =>
                                  prev.filter((item) => item.id !== filter.id),
                                )
                              }
                            >
                              <Trash2Icon className="size-3" />
                            </Button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </details>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setDialogOpen(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={saving || !canManageDialog || sourceName.trim().length === 0}
                >
                  {saving ? <Spinner size="xs" /> : null}
                  {editing ? <T>Save source</T> : <T>Create source</T>}
                </Button>
              </div>
            </form>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
