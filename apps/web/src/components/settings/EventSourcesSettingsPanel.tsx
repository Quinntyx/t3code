import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotRoomId,
  EnvironmentId,
  EventSource,
  EventSourceConfig,
  EventSourceId,
  EventSourceScope,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { createElement, useState } from "react";

import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotInfoTooltip } from "../bots/BotInfoTooltip";
import {
  defaultEventSourceIconName,
  EVENT_SOURCE_ICON_PRESETS,
  formatEventSourceDisplayName,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type NewSourceKind = "timer_interval" | "timer_fixed_time" | "webhook" | "mcp_push";
type ConfigurableSource = EventSource & {
  readonly config: Exclude<EventSourceConfig, { readonly kind: "thread" }>;
};

const DEFAULT_SOURCE_EVENT_TYPES: Readonly<Record<NewSourceKind, string>> = {
  timer_interval: "timer.heartbeat",
  timer_fixed_time: "timer.daily",
  webhook: "webhook.received",
  mcp_push: "",
};

const BUILTIN_DEFAULT_EVENT_TYPES = new Set<string>(Object.values(DEFAULT_SOURCE_EVENT_TYPES));

const SOURCE_TILE_CLASSNAME: Readonly<Record<EventSourceConfig["kind"], string>> = {
  timer_interval: "border-sky-500/25 bg-sky-500/12 text-sky-600 dark:text-sky-300",
  timer_fixed_time: "border-violet-500/25 bg-violet-500/12 text-violet-600 dark:text-violet-300",
  webhook: "border-emerald-500/25 bg-emerald-500/12 text-emerald-600 dark:text-emerald-300",
  mcp_push: "border-amber-500/25 bg-amber-500/12 text-amber-600 dark:text-amber-300",
  thread: "border-teal-500/25 bg-teal-500/12 text-teal-600 dark:text-teal-300",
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

function SourceIconGlyph({
  iconName,
  className = "size-4",
}: {
  readonly iconName: string;
  readonly className?: string | undefined;
}) {
  const Icon = lucideIconByName(iconName);
  return Icon ? createElement(Icon, { className }) : <RadioIcon className={className} />;
}

function SourceSchedulePill({ config }: { readonly config: EventSourceConfig }) {
  const gt = useGT();
  if (config.kind === "timer_interval") {
    const mins = Math.max(1, Math.round(config.everyMs / 60_000));
    const label =
      mins >= 60 && mins % 60 === 0
        ? gt("Every {hours}h", { hours: mins / 60 })
        : gt("Every {mins}m", { mins });
    return (
      <Badge size="sm" variant="info">
        {label}
      </Badge>
    );
  }
  if (config.kind === "timer_fixed_time") {
    const time = config.timeOfDay;
    const days = config.weekdays;
    const label =
      days && days.length > 0 && days.length < 7
        ? gt("{days} at {time}", {
            days: days.map((d: number) => WEEKDAY_LABELS[d] ?? String(d)).join(", "),
            time,
          })
        : gt("Daily at {time}", { time });
    return (
      <Badge size="sm" variant="info">
        {label}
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
  if (config.kind === "thread") {
    return (
      <Badge size="sm" variant="outline">
        <T>Worker thread</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="outline">
      <T>MCP Push</T>
    </Badge>
  );
}

function SourceAudiencePill({
  source,
  bots,
  rooms,
}: {
  readonly source: EventSource;
  readonly bots: readonly Bot[];
  readonly rooms: readonly BotRoom[];
}) {
  const targetBotIds = source.targetBotIds;
  const scope = source.scope;
  if (Array.isArray(targetBotIds) && targetBotIds.length === 0) {
    return (
      <Badge size="sm" variant="warning">
        <T>No recipients</T>
      </Badge>
    );
  }
  if (!targetBotIds || targetBotIds.length === 0) {
    if (scope.kind === "bot") {
      const bot = bots.find((candidate) => candidate.id === scope.botId);
      return (
        <Badge size="sm" variant="secondary">
          {bot ? bot.name : <T>Scoped bot</T>}
        </Badge>
      );
    }
    if (scope.kind === "channel") {
      const room = rooms.find((candidate) => candidate.id === scope.roomId);
      return (
        <Badge size="sm" variant="secondary">
          {room ? `#${room.slug}` : <T>Channel</T>}
        </Badge>
      );
    }
    return (
      <Badge size="sm" variant="secondary">
        <T>All bots</T>
      </Badge>
    );
  }
  const names = targetBotIds
    .map((id) => bots.find((candidate) => candidate.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const label =
    names.length === 0
      ? targetBotIds.length === 1
        ? "1 bot"
        : `${targetBotIds.length} bots`
      : names.length <= 2
        ? names.join(", ")
        : `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
  return (
    <Badge size="sm" variant="secondary">
      {label}
    </Badge>
  );
}

function DetailRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate font-mono text-2xs text-foreground">{value}</span>
    </div>
  );
}

/**
 * Discord Connections-inspired Event Sources page.
 * Each source renders as its own explicit collapsible card with inline switch toggle and tucked-away details.
 */
export function EventSourcesSettingsPanel(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly sourceId?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment = environment ?? connectedEnvironments[0] ?? null;
  const activeEnvironmentId = target.environmentId ?? activeEnvironment?.environmentId ?? null;
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(activeEnvironmentId);
  const { bots, rooms } = useEnvironmentBots(activeEnvironmentId);
  const { sources } = useEnvironmentEvents(activeEnvironmentId);

  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>(() =>
    target.sourceId ? { [target.sourceId]: true } : {},
  );
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [editingSourceId, setEditingSourceId] = useState<EventSourceId | null>(null);
  const [sourceKind, setSourceKind] = useState<NewSourceKind>("timer_interval");
  const [sourceName, setSourceName] = useState("");
  const [sourceIconName, setSourceIconName] = useState<string | null>(null);
  const [sourceScopeValue, setSourceScopeValue] = useState<string>("__global__");
  const [sourceAudienceMode, setSourceAudienceMode] = useState<"all" | "specific">("all");
  const [sourceTargetBotIds, setSourceTargetBotIds] = useState<ReadonlyArray<BotId>>([]);
  const [sourceIntervalMins, setSourceIntervalMins] = useState("15");
  const [sourceHour, setSourceHour] = useState("3");
  const [sourceMinute, setSourceMinute] = useState("0");
  const [sourceEventType, setSourceEventType] = useState("timer.heartbeat");
  const [sourceWebhookSecret, setSourceWebhookSecret] = useState("");
  const [sourceMcpServerId, setSourceMcpServerId] = useState("");
  const [sourceMcpMethod, setSourceMcpMethod] = useState("notifications/*");
  const [revealedWebhookUrls, setRevealedWebhookUrls] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [busy, setBusy] = useState(false);

  const upsertSource = useAtomCommand(serverEnvironment.upsertEventSource);
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled);
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource);
  const rotateWebhook = useAtomCommand(serverEnvironment.rotateEventSourceWebhookToken);

  const canManageEvents = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertEventSource.permissionAtom(activeEnvironmentId)
      : FALSE_ATOM,
  );

  const editingSource = editingSourceId
    ? (sources.find((candidate) => candidate.id === editingSourceId) ?? null)
    : null;

  const runAction = <A, E>(
    errorTitle: string,
    fn: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ) => {
    setBusy(true);
    return fn()
      .then((result) => {
        const value = unwrapBotCommandResult(result, errorTitle);
        if (value !== null) onSuccess?.(value);
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const openCreateSource = () => {
    setEditingSourceId(null);
    setSourceKind("timer_interval");
    setSourceName("");
    setSourceIconName(null);
    setSourceScopeValue("__global__");
    setSourceAudienceMode("all");
    setSourceTargetBotIds([]);
    setSourceIntervalMins("15");
    setSourceHour("3");
    setSourceMinute("0");
    setSourceEventType(DEFAULT_SOURCE_EVENT_TYPES.timer_interval);
    setSourceWebhookSecret("");
    setSourceMcpServerId("");
    setSourceMcpMethod("notifications/*");
    setSourceDialogOpen(true);
  };

  const openEditSource = (source: ConfigurableSource) => {
    setEditingSourceId(source.id);
    setSourceKind(source.config.kind);
    setSourceName(source.name);
    setSourceIconName(source.icon ?? null);
    setSourceScopeValue(
      source.scope.kind === "global"
        ? "__global__"
        : source.scope.kind === "bot"
          ? `bot:${source.scope.botId}`
          : `room:${source.scope.roomId}`,
    );
    const hasExplicitTargets =
      source.scope.kind !== "bot" && source.targetBotIds != null && source.targetBotIds.length > 0;
    setSourceAudienceMode(hasExplicitTargets ? "specific" : "all");
    setSourceTargetBotIds(hasExplicitTargets ? [...source.targetBotIds!] : []);
    if (source.config.kind === "timer_interval") {
      setSourceIntervalMins(String(Math.max(1, Math.round(source.config.everyMs / 60_000))));
      setSourceEventType(source.config.eventType ?? "");
    } else if (source.config.kind === "timer_fixed_time") {
      const [h = "3", min = "0"] = source.config.timeOfDay.split(":");
      setSourceHour(String(Number(h) || 0));
      setSourceMinute(String(Number(min) || 0));
      setSourceEventType(source.config.eventType ?? "");
    } else if (source.config.kind === "webhook") {
      setSourceEventType(source.config.eventType ?? "");
      setSourceWebhookSecret("");
    } else {
      setSourceMcpServerId(source.config.serverId ?? "");
      setSourceMcpMethod(source.config.methodPattern);
      setSourceEventType(source.config.eventType ?? "");
    }
    setSourceDialogOpen(true);
  };

  const handleSourceKindChange = (nextKind: NewSourceKind) => {
    setSourceKind(nextKind);
    if (editingSourceId === null) {
      setSourceEventType((current) => {
        const trimmed = current.trim();
        if (!trimmed || BUILTIN_DEFAULT_EVENT_TYPES.has(trimmed)) {
          return DEFAULT_SOURCE_EVENT_TYPES[nextKind];
        }
        return current;
      });
    }
  };

  const toggleTargetBot = (botId: BotId) => {
    setSourceTargetBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSaveSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeEnvironmentId) return;
    const scope: EventSourceScope =
      sourceScopeValue === "__global__"
        ? { kind: "global" }
        : sourceScopeValue.startsWith("bot:")
          ? { kind: "bot", botId: sourceScopeValue.slice("bot:".length) as BotId }
          : { kind: "channel", roomId: sourceScopeValue.slice("room:".length) as BotRoomId };

    const isBotScope = scope.kind === "bot";
    const allowedTargetBotIds =
      scope.kind === "channel"
        ? (() => {
            const room = rooms.find((r) => r.id === scope.roomId);
            if (!room) return new Set<BotId>();
            const set = new Set<BotId>(room.memberBotIds);
            if (room.leadBotId) set.add(room.leadBotId);
            return set;
          })()
        : null;
    const scopedTargetBotIds =
      allowedTargetBotIds !== null
        ? sourceTargetBotIds.filter((id) => allowedTargetBotIds.has(id))
        : sourceTargetBotIds;
    if (!isBotScope && sourceAudienceMode === "specific" && scopedTargetBotIds.length === 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Select at least one target bot for this event source"),
        }),
      );
      return;
    }

    const existingConfig = editingSource?.config;
    const existingSignature =
      existingConfig?.kind === "webhook" ? existingConfig.signature : undefined;
    const trimmedEventType = sourceEventType.trim();
    const trimmedSecret = sourceWebhookSecret.trim();

    let config: EventSourceConfig;
    if (sourceKind === "timer_interval") {
      const mins = Math.max(1, Math.min(10080, Math.round(Number(sourceIntervalMins) || 15)));
      config = {
        kind: "timer_interval",
        everyMs: mins * 60_000,
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    } else if (sourceKind === "timer_fixed_time") {
      const preservedDays =
        existingConfig?.kind === "timer_fixed_time" ? existingConfig.weekdays : undefined;
      const clampedHour = Math.max(0, Math.min(23, Math.round(Number(sourceHour) || 0)));
      const clampedMin = Math.max(0, Math.min(59, Math.round(Number(sourceMinute) || 0)));
      config = {
        kind: "timer_fixed_time",
        timeOfDay: `${String(clampedHour).padStart(2, "0")}:${String(clampedMin).padStart(2, "0")}`,
        ...(preservedDays ? { weekdays: preservedDays } : {}),
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    } else if (sourceKind === "webhook") {
      const signature = trimmedSecret
        ? { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" as const }
        : (existingSignature ?? undefined);
      const preservedMaxAge =
        existingConfig?.kind === "webhook" ? existingConfig.maxDeliveryAgeMinutes : undefined;
      config = {
        kind: "webhook",
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
        ...(signature ? { signature } : {}),
        ...(preservedMaxAge !== undefined ? { maxDeliveryAgeMinutes: preservedMaxAge } : {}),
      };
    } else {
      const preservedEventType =
        existingConfig?.kind === "mcp_push" ? existingConfig.eventType : undefined;
      config = {
        kind: "mcp_push",
        ...(sourceMcpServerId.trim() ? { serverId: sourceMcpServerId.trim() } : {}),
        methodPattern: sourceMcpMethod.trim() || "notifications/*",
        ...(preservedEventType ? { eventType: preservedEventType } : {}),
      };
    }
    const targetBotIds = isBotScope
      ? [scope.botId]
      : sourceAudienceMode === "specific" && scopedTargetBotIds.length > 0
        ? [...scopedTargetBotIds]
        : null;
    const isEditing = editingSourceId !== null;

    await runAction(
      isEditing ? gt("Could not save event source") : gt("Could not create event source"),
      () =>
        upsertSource({
          environmentId: activeEnvironmentId,
          input: {
            ...(editingSourceId ? { id: editingSourceId } : {}),
            ...(editingSource ? { enabled: editingSource.enabled } : {}),
            name: sourceName.trim(),
            icon: sourceIconName,
            scope,
            config,
            targetBotIds,
            ...(sourceKind === "webhook" && trimmedSecret
              ? { webhookSigningSecret: trimmedSecret }
              : {}),
          },
        }),
      (saved) => {
        if (!isEditing && saved.webhookUrl) {
          const url = resolveAbsoluteWebhookUrl(saved.webhookUrl, environmentHttpBaseUrl);
          setRevealedWebhookUrls((prev) => ({ ...prev, [saved.source.id]: url }));
          setExpandedIds((prev) => ({ ...prev, [saved.source.id]: true }));
          void navigator.clipboard?.writeText(url);
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt("Webhook source created and URL copied"),
            }),
          );
        } else {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: isEditing ? gt("Event source updated") : gt("Event source created"),
            }),
          );
        }
        setSourceDialogOpen(false);
        setEditingSourceId(null);
      },
    );
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("event-sources")}
        title={gt("Event sources")}
        variant="plain"
        headerAction={
          <Button
            size="xs"
            disabled={!activeEnvironmentId || !canManageEvents}
            onClick={openCreateSource}
          >
            <PlusIcon className="mr-1 size-3" />
            <T>New source</T>
          </Button>
        }
      >
        {sources.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-card/40 p-6 text-center">
            <p className="text-sm font-medium text-foreground">
              <T>No event sources yet</T>
            </p>
            <Button
              size="xs"
              className="mt-3"
              disabled={!activeEnvironmentId || !canManageEvents}
              onClick={openCreateSource}
            >
              <PlusIcon className="mr-1 size-3" />
              <T>Create event source</T>
            </Button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {sources.map((source) => {
              const isExpanded =
                expandedIds[source.id] !== undefined
                  ? Boolean(expandedIds[source.id])
                  : target.sourceId === source.id;
              const isHighlighted = target.sourceId === source.id;
              const isThreadSource = source.config.kind === "thread";
              const threadId = source.config.kind === "thread" ? source.config.threadId : null;
              const revealedUrl = revealedWebhookUrls[source.id];
              const scope = source.scope;
              const scopeLabel =
                scope.kind === "global"
                  ? gt("Global")
                  : scope.kind === "bot"
                    ? (bots.find((b) => b.id === scope.botId)?.name ?? gt("Bot"))
                    : `#${rooms.find((r) => r.id === scope.roomId)?.slug ?? ""}`;
              const eventType =
                source.config.kind === "mcp_push"
                  ? (source.config.eventType ?? source.config.methodPattern)
                  : source.config.kind === "thread"
                    ? "thread.*"
                    : (source.config.eventType ?? gt("Built-in default"));
              const resolvedIconName = defaultEventSourceIconName(source);
              const displayName = formatEventSourceDisplayName(source, m);

              return (
                <div
                  key={source.id}
                  id={`event-source-${source.id}`}
                  className={cn(
                    "overflow-hidden rounded-xl border bg-card/70 shadow-2xs transition-colors",
                    isHighlighted ? "border-primary/70 ring-1 ring-primary/30" : "border-border/70",
                    !source.enabled && "opacity-75",
                  )}
                >
                  {/* Collapsible Card Header */}
                  <div className="flex items-center gap-3 px-4 py-3">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleExpanded(source.id)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                          SOURCE_TILE_CLASSNAME[source.config.kind],
                        )}
                      >
                        <SourceIconGlyph iconName={resolvedIconName} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              "truncate text-sm font-semibold",
                              source.name.trim()
                                ? "text-foreground"
                                : "font-mono text-xs text-muted-foreground",
                            )}
                          >
                            {displayName}
                          </span>
                          {!source.enabled ? (
                            <Badge size="sm" variant="outline">
                              <T>Paused</T>
                            </Badge>
                          ) : null}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <SourceSchedulePill config={source.config} />
                          <SourceAudiencePill source={source} bots={bots} rooms={rooms} />
                        </div>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        size="sm"
                        checked={source.enabled}
                        disabled={busy || !activeEnvironmentId || !canManageEvents}
                        aria-label={
                          source.enabled
                            ? gt("Pause {name}", { name: displayName })
                            : gt("Enable {name}", { name: displayName })
                        }
                        onCheckedChange={(checked) => {
                          if (!activeEnvironmentId) return;
                          void runAction(gt("Could not toggle event source"), () =>
                            setSourceEnabled({
                              environmentId: activeEnvironmentId,
                              input: { sourceId: source.id, enabled: checked },
                            }),
                          );
                        }}
                      />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={
                          isExpanded
                            ? gt("Collapse {name}", { name: displayName })
                            : gt("Expand {name}", { name: displayName })
                        }
                        onClick={() => toggleExpanded(source.id)}
                      >
                        {isExpanded ? (
                          <ChevronDownIcon className="size-4" />
                        ) : (
                          <ChevronRightIcon className="size-4" />
                        )}
                      </Button>
                    </div>
                  </div>

                  {/* Expanded Card Details & Actions */}
                  {isExpanded ? (
                    <div className="space-y-3 border-t border-border/60 bg-background/50 px-4 py-3">
                      <div className="divide-y divide-border/40">
                        <DetailRow label={gt("Event type")} value={eventType} />
                        <DetailRow label={gt("Scope")} value={scopeLabel} />
                        <DetailRow
                          label={gt("Fired")}
                          value={gt("{count}×", { count: source.fireCount })}
                        />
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

                      {source.config.kind === "webhook" ? (
                        <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
                              <T>Webhook endpoint</T>
                              <BotInfoTooltip
                                text={gt(
                                  "Tokens are shown once at creation. Rotate to generate a new URL.",
                                )}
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
                                      stackedThreadToast({
                                        type: "success",
                                        title: gt("Webhook URL copied"),
                                      }),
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
                                disabled={busy || !activeEnvironmentId || !canManageEvents}
                                onClick={() => {
                                  if (!activeEnvironmentId) return;
                                  void runAction(
                                    gt("Could not rotate webhook URL"),
                                    () =>
                                      rotateWebhook({
                                        environmentId: activeEnvironmentId,
                                        input: { sourceId: source.id },
                                      }),
                                    (rotated) => {
                                      if (!rotated.webhookUrl) return;
                                      const url = resolveAbsoluteWebhookUrl(
                                        rotated.webhookUrl,
                                        environmentHttpBaseUrl,
                                      );
                                      setRevealedWebhookUrls((prev) => ({
                                        ...prev,
                                        [source.id]: url,
                                      }));
                                      void navigator.clipboard?.writeText(url);
                                      toastManager.add(
                                        stackedThreadToast({
                                          type: "success",
                                          title: gt("Rotated webhook URL copied"),
                                        }),
                                      );
                                    },
                                  );
                                }}
                              >
                                <RefreshCwIcon className="mr-1 size-3" />
                                {revealedUrl ? <T>Rotate</T> : <T>Reveal new URL</T>}
                              </Button>
                            </div>
                          </div>
                          {revealedUrl ? (
                            <p className="truncate font-mono text-2xs text-foreground">
                              {revealedUrl}
                            </p>
                          ) : null}
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        {threadId && activeEnvironmentId ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              void navigate({
                                to: "/$environmentId/$threadId",
                                params: { environmentId: activeEnvironmentId, threadId },
                              });
                            }}
                          >
                            <ExternalLinkIcon className="mr-1 size-3" />
                            <T>Open worker thread</T>
                          </Button>
                        ) : null}
                        {!isThreadSource ? (
                          <>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={!activeEnvironmentId || !canManageEvents}
                              onClick={() => openEditSource(source as ConfigurableSource)}
                            >
                              <PencilIcon className="mr-1 size-3" />
                              <T>Edit</T>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost-destructive"
                              disabled={busy || !activeEnvironmentId || !canManageEvents}
                              onClick={() => {
                                if (!activeEnvironmentId) return;
                                void runAction(gt("Could not delete event source"), () =>
                                  deleteSource({
                                    environmentId: activeEnvironmentId,
                                    input: { sourceId: source.id },
                                  }),
                                );
                              }}
                            >
                              <Trash2Icon className="mr-1 size-3" />
                              <T>Delete</T>
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      {/* Create / Edit Event Source Modal */}
      <Dialog
        open={sourceDialogOpen}
        onOpenChange={(open) => {
          setSourceDialogOpen(open);
          if (!open) setEditingSourceId(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingSource ? <T>Edit event source</T> : <T>New event source</T>}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(e) => void handleSaveSource(e)} className="space-y-3">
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
                                    ? {
                                        kind: "timer_interval",
                                        everyMs: 60_000,
                                        eventType: sourceEventType || undefined,
                                      }
                                    : sourceKind === "timer_fixed_time"
                                      ? {
                                          kind: "timer_fixed_time",
                                          timeOfDay: "03:00",
                                          eventType: sourceEventType || undefined,
                                        }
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
                        {EVENT_SOURCE_ICON_PRESETS.map((iconPreset) => {
                          const active = sourceIconName === iconPreset;
                          return (
                            <PopoverClose
                              key={iconPreset}
                              render={
                                <button
                                  type="button"
                                  aria-label={iconPreset}
                                  onClick={() => setSourceIconName(iconPreset)}
                                  className={cn(
                                    "flex size-10 items-center justify-center rounded-lg border transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                                    active
                                      ? "border-primary bg-primary/15 text-foreground"
                                      : "border-transparent text-muted-foreground",
                                  )}
                                >
                                  <SourceIconGlyph iconName={iconPreset} />
                                </button>
                              }
                            />
                          );
                        })}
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
                    onChange={(e) => setSourceName(e.target.value)}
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
                    disabled={editingSource !== null}
                    onValueChange={(value) => {
                      if (value !== null) handleSourceKindChange(value as NewSourceKind);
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
                    <T>Scope</T>
                  </Label>
                  <Select
                    value={sourceScopeValue}
                    onValueChange={(value) => {
                      if (value !== null) setSourceScopeValue(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceScopeValue === "__global__"
                          ? gt("Global")
                          : sourceScopeValue.startsWith("bot:")
                            ? (bots.find((b) => b.id === sourceScopeValue.slice("bot:".length))
                                ?.name ?? gt("Bot"))
                            : `#${rooms.find((r) => r.id === sourceScopeValue.slice("room:".length))?.slug ?? ""}`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__global__">
                        <T>Global</T>
                      </SelectItem>
                      {bots.map((bot) => (
                        <SelectItem key={bot.id} value={`bot:${bot.id}`}>
                          {bot.name} (@{bot.handle})
                        </SelectItem>
                      ))}
                      {rooms.map((room) => (
                        <SelectItem key={room.id} value={`room:${room.id}`}>
                          #{room.slug}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {sourceScopeValue === "__global__" || sourceScopeValue.startsWith("room:") ? (
                <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label>
                      <T>Publish to</T>
                    </Label>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={sourceAudienceMode === "all" ? "secondary" : "ghost"}
                        onClick={() => setSourceAudienceMode("all")}
                      >
                        <T>All eligible bots</T>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={sourceAudienceMode === "specific" ? "secondary" : "ghost"}
                        onClick={() => setSourceAudienceMode("specific")}
                      >
                        <T>Selected bots</T>
                      </Button>
                    </div>
                  </div>
                  {sourceAudienceMode === "specific" ? (
                    <div className="flex flex-wrap gap-1.5">
                      {(() => {
                        const room = sourceScopeValue.startsWith("room:")
                          ? rooms.find((r) => r.id === sourceScopeValue.slice("room:".length))
                          : null;
                        const eligibleBots = room
                          ? bots.filter(
                              (b) => room.leadBotId === b.id || room.memberBotIds.includes(b.id),
                            )
                          : bots;
                        if (eligibleBots.length === 0) {
                          return (
                            <p className="text-2xs text-muted-foreground">
                              <T>No bots available in this scope yet.</T>
                            </p>
                          );
                        }
                        return eligibleBots.map((bot) => {
                          const picked = sourceTargetBotIds.includes(bot.id);
                          return (
                            <button
                              key={bot.id}
                              type="button"
                              aria-pressed={picked}
                              onClick={() => toggleTargetBot(bot.id)}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors",
                                picked
                                  ? "border-primary/40 bg-primary/15 text-foreground"
                                  : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {picked ? <CheckIcon className="size-3" /> : null}
                              <span>{bot.avatarEmoji ?? "🤖"}</span>
                              <span>{bot.name}</span>
                            </button>
                          );
                        });
                      })()}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {sourceKind === "timer_interval" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-interval">
                      <T>Interval (minutes)</T>
                    </Label>
                    <Input
                      id="evtsrc-interval"
                      type="number"
                      min={1}
                      max={10080}
                      value={sourceIntervalMins}
                      onChange={(e) => setSourceIntervalMins(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-type">
                      <T>Emitted event type</T>
                    </Label>
                    <Input
                      id="evtsrc-type"
                      value={sourceEventType}
                      onChange={(e) => setSourceEventType(e.target.value)}
                    />
                  </div>
                </div>
              ) : sourceKind === "timer_fixed_time" ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-hour">
                      <T>Hour (0–23)</T>
                    </Label>
                    <Input
                      id="evtsrc-hour"
                      type="number"
                      min={0}
                      max={23}
                      value={sourceHour}
                      onChange={(e) => setSourceHour(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-minute">
                      <T>Minute (0–59)</T>
                    </Label>
                    <Input
                      id="evtsrc-minute"
                      type="number"
                      min={0}
                      max={59}
                      value={sourceMinute}
                      onChange={(e) => setSourceMinute(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-type">
                      <T>Emitted event type</T>
                    </Label>
                    <Input
                      id="evtsrc-type"
                      value={sourceEventType}
                      onChange={(e) => setSourceEventType(e.target.value)}
                    />
                  </div>
                </div>
              ) : sourceKind === "webhook" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-type">
                      <T>Emitted event type</T>
                    </Label>
                    <Input
                      id="evtsrc-type"
                      value={sourceEventType}
                      onChange={(e) => setSourceEventType(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-secret">
                      <T>HMAC secret (optional)</T>
                    </Label>
                    <Input
                      id="evtsrc-secret"
                      type="password"
                      value={sourceWebhookSecret}
                      onChange={(e) => setSourceWebhookSecret(e.target.value)}
                      placeholder={gt("x-hub-signature-256")}
                    />
                  </div>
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
                      onChange={(e) => setSourceMcpServerId(e.target.value)}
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
                      onChange={(e) => setSourceMcpMethod(e.target.value)}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setSourceDialogOpen(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    busy ||
                    !canManageEvents ||
                    sourceName.trim().length === 0 ||
                    ((sourceScopeValue === "__global__" || sourceScopeValue.startsWith("room:")) &&
                      sourceAudienceMode === "specific" &&
                      (sourceScopeValue.startsWith("room:")
                        ? (() => {
                            const room = rooms.find(
                              (r) => r.id === sourceScopeValue.slice("room:".length),
                            );
                            if (!room) return true;
                            const memberSet = new Set<string>(room.memberBotIds);
                            if (room.leadBotId) memberSet.add(room.leadBotId);
                            return !sourceTargetBotIds.some((id) => memberSet.has(id));
                          })()
                        : sourceTargetBotIds.length === 0))
                  }
                >
                  {editingSource ? <T>Save source</T> : <T>Create source</T>}
                </Button>
              </div>
            </form>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
