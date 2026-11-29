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
  ScheduledTaskId,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  InfoIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  TimerIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotForm } from "../bots/BotForm";
import { botAccentClasses, unwrapBotCommandResult } from "../bots/bots.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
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
  // 2023-01-01 is a Sunday (day 0).
  WEEKDAY_FORMATTER.format(new Date(Date.UTC(2023, 0, 1 + day))),
);

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : DATE_TIME_FORMATTER.format(date);
}

function scopeToValue(scope: EventSourceScope): string {
  if (scope.kind === "global") return "__global__";
  if (scope.kind === "channel") return `room:${scope.roomId}`;
  return scope.botId;
}

function configEventType(config: EventSourceConfig | undefined): string {
  return config && config.kind !== "thread" ? (config.eventType ?? "") : "";
}

function resolveAbsoluteWebhookUrl(url: string, environmentHttpBaseUrl: string | null): string {
  if (!url.startsWith("/")) return url;
  if (environmentHttpBaseUrl) {
    return `${environmentHttpBaseUrl.replace(/\/+$/, "")}${url}`;
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${url}`;
  }
  return url;
}

const FALSE_PERMISSION_ATOM = Atom.make(false);

function BotAvatar({ bot }: { readonly bot: Bot }) {
  const accent = botAccentClasses(bot.accentColor);
  return (
    <span className="relative grid size-8 shrink-0 place-items-center rounded-full border border-border/60 bg-muted/50 text-base leading-none shadow-xs/5">
      <span aria-hidden>{bot.avatarEmoji ?? "🤖"}</span>
      <span
        aria-hidden
        className={cn(
          "absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-background",
          accent.dot,
        )}
      />
    </span>
  );
}

function SourceKindTile({ kind }: { readonly kind: EventSourceConfig["kind"] }) {
  const Icon =
    kind === "timer_interval"
      ? TimerIcon
      : kind === "timer_fixed_time"
        ? CalendarClockIcon
        : kind === "webhook"
          ? WebhookIcon
          : kind === "thread"
            ? GitBranchIcon
            : PlugIcon;
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-lg border shadow-xs/5",
        SOURCE_TILE_CLASSNAME[kind],
      )}
    >
      <Icon className="size-4" />
    </span>
  );
}

function SourceSchedulePill({ source }: { readonly source: EventSource }) {
  const gt = useGT();
  const { config } = source;
  if (config.kind === "timer_interval") {
    const minutes = Math.max(1, Math.round(config.everyMs / 60_000));
    if (minutes % 1440 === 0) {
      return (
        <Badge size="sm" variant="outline">
          {gt("Every {count}d", { count: minutes / 1440 })}
        </Badge>
      );
    }
    if (minutes % 60 === 0) {
      return (
        <Badge size="sm" variant="outline">
          {gt("Every {count}h", { count: minutes / 60 })}
        </Badge>
      );
    }
    return (
      <Badge size="sm" variant="outline">
        {gt("Every {count}m", { count: minutes })}
      </Badge>
    );
  }
  if (config.kind === "timer_fixed_time") {
    const weekdays = [...new Set(config.weekdays ?? [])]
      .filter((day) => day >= 0 && day <= 6)
      .sort();
    const businessWeek = weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5);
    const label =
      weekdays.length === 0 || weekdays.length === 7
        ? gt("Daily at {time}", { time: config.timeOfDay })
        : businessWeek
          ? gt("Weekdays at {time}", { time: config.timeOfDay })
          : gt("{days} at {time}", {
              days: weekdays.map((day) => WEEKDAY_LABELS[day] ?? String(day)).join(", "),
              time: config.timeOfDay,
            });
    return (
      <Badge size="sm" variant="outline">
        {label}
      </Badge>
    );
  }
  if (config.kind === "webhook") {
    return (
      <Badge size="sm" variant="outline">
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
        <T>All bots &amp; channels</T>
      </Badge>
    );
  }
  const names = targetBotIds.flatMap((botId) => {
    const bot = bots.find((candidate) => candidate.id === botId);
    return bot ? [bot.name] : [];
  });
  return (
    <Badge size="sm" variant="secondary">
      {names.length > 0 ? names.join(", ") : <T>Unknown bots</T>}
    </Badge>
  );
}

function DetailLine({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-mono text-2xs text-foreground">{value}</dd>
    </div>
  );
}

function SourceDetailsTooltip({
  source,
  bots,
  rooms,
}: {
  readonly source: EventSource;
  readonly bots: readonly Bot[];
  readonly rooms: ReadonlyArray<{ readonly id: BotRoomId; readonly slug: string }>;
}) {
  const gt = useGT();
  const { config, scope } = source;
  const scopeLabel =
    scope.kind === "global"
      ? gt("Global")
      : scope.kind === "bot"
        ? (bots.find((bot) => bot.id === scope.botId)?.name ?? gt("Bot"))
        : `#${rooms.find((room) => room.id === scope.roomId)?.slug ?? ""}`;
  const eventType =
    config.kind === "mcp_push"
      ? (config.eventType ?? config.methodPattern)
      : config.kind === "thread"
        ? "thread.*"
        : (config.eventType ?? gt("Built-in default"));
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button type="button" size="icon-xs" variant="ghost" aria-label={gt("Source details")}>
            <InfoIcon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top" align="end">
        <dl className="w-56 space-y-1 text-left">
          <DetailLine label={gt("Event type")} value={eventType} />
          <DetailLine label={gt("Scope")} value={scopeLabel} />
          <DetailLine
            label={gt("Fired")}
            value={gt("{count} times", { count: source.fireCount })}
          />
          <DetailLine
            label={gt("Next fire")}
            value={source.nextFireAt ? formatTimestamp(source.nextFireAt) : gt("Not scheduled")}
          />
          {config.kind === "webhook" && config.signature ? (
            <DetailLine label={gt("Signature header")} value={config.signature.header} />
          ) : null}
        </dl>
      </TooltipPopup>
    </Tooltip>
  );
}

export function BotsSettingsPanel(target: {
  readonly environmentId?: EnvironmentId;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment = environment ?? connectedEnvironments[0] ?? null;
  const activeEnvironmentId = target.environmentId ?? activeEnvironment?.environmentId ?? null;
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(activeEnvironmentId);
  const { bots, categories, rooms } = useEnvironmentBots(activeEnvironmentId);
  const { sources } = useEnvironmentEvents(activeEnvironmentId);

  const [editingBot, setEditingBot] = useState<{ readonly bot: Bot | null } | null>(null);
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [editingSourceId, setEditingSourceId] = useState<EventSourceId | null>(null);
  const [revealedWebhookUrls, setRevealedWebhookUrls] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [busy, setBusy] = useState(false);

  // Event source form state
  const [sourceName, setSourceName] = useState("");
  const [sourceKind, setSourceKind] = useState<NewSourceKind>("timer_interval");
  const [sourceIntervalMinutes, setSourceIntervalMinutes] = useState("15");
  const [sourceTimeOfDay, setSourceTimeOfDay] = useState("03:00");
  const [sourceEventType, setSourceEventType] = useState("timer.heartbeat");
  const [sourceWebhookSecret, setSourceWebhookSecret] = useState("");
  const [sourceMcpServerId, setSourceMcpServerId] = useState("");
  const [sourceMcpMethod, setSourceMcpMethod] = useState("notifications/*");
  const [sourceScopeValue, setSourceScopeValue] = useState<string>("__global__");
  const [sourceAudienceMode, setSourceAudienceMode] = useState<"all" | "specific">("all");
  const [sourceTargetBotIds, setSourceTargetBotIds] = useState<readonly BotId[]>([]);

  const upsertSource = useAtomCommand(serverEnvironment.upsertEventSource);
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled);
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource);
  const rotateWebhook = useAtomCommand(serverEnvironment.rotateEventSourceWebhookToken);
  const canManageBots = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertBot.permissionAtom(activeEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const canManageEvents = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertEventSource.permissionAtom(activeEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );

  const visibleSources = sources.filter(
    (source): source is ConfigurableSource => source.config.kind !== "thread",
  );
  const threadSources = sources.filter((source) => source.config.kind === "thread");
  const editingSource = editingSourceId
    ? (visibleSources.find((source) => source.id === editingSourceId) ?? null)
    : null;

  const runAction = async <A, E>(
    label: string,
    fn: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ) => {
    setBusy(true);
    const result = await fn();
    setBusy(false);
    const value = unwrapBotCommandResult(result, label);
    if (value !== null) {
      onSuccess?.(value);
    }
  };

  const resetSourceForm = () => {
    setEditingSourceId(null);
    setSourceName("");
    setSourceKind("timer_interval");
    setSourceIntervalMinutes("15");
    setSourceTimeOfDay("03:00");
    setSourceEventType(DEFAULT_SOURCE_EVENT_TYPES.timer_interval);
    setSourceWebhookSecret("");
    setSourceMcpServerId("");
    setSourceMcpMethod("notifications/*");
    setSourceScopeValue("__global__");
    setSourceAudienceMode("all");
    setSourceTargetBotIds([]);
  };

  const openSourceDialog = (source: ConfigurableSource | null) => {
    if (source === null) {
      resetSourceForm();
      setSourceDialogOpen(true);
      return;
    }
    const { config } = source;
    setEditingSourceId(source.id);
    setSourceName(source.name);
    setSourceKind(config.kind);
    setSourceIntervalMinutes(
      config.kind === "timer_interval"
        ? String(Math.max(1, Math.round(config.everyMs / 60_000)))
        : "15",
    );
    setSourceTimeOfDay(config.kind === "timer_fixed_time" ? config.timeOfDay : "03:00");
    setSourceEventType(configEventType(config));
    setSourceWebhookSecret("");
    setSourceMcpServerId(config.kind === "mcp_push" ? (config.serverId ?? "") : "");
    setSourceMcpMethod(config.kind === "mcp_push" ? config.methodPattern : "notifications/*");
    setSourceScopeValue(scopeToValue(source.scope));
    setSourceTargetBotIds(source.targetBotIds ?? []);
    setSourceAudienceMode(Array.isArray(source.targetBotIds) ? "specific" : "all");
    setSourceDialogOpen(true);
  };

  const applySourceTemplate = (template: {
    readonly kind: NewSourceKind;
    readonly name: string;
    readonly intervalMinutes?: string;
    readonly timeOfDay?: string;
    readonly eventType: string;
  }) => {
    setSourceKind(template.kind);
    setSourceName((current) => (current.trim().length > 0 ? current : template.name));
    if (template.intervalMinutes !== undefined) {
      setSourceIntervalMinutes(template.intervalMinutes);
    }
    if (template.timeOfDay !== undefined) {
      setSourceTimeOfDay(template.timeOfDay);
    }
    setSourceEventType(template.eventType);
  };

  const toggleTargetBot = (botId: BotId) => {
    setSourceTargetBotIds((current) =>
      current.includes(botId) ? current.filter((id) => id !== botId) : [...current, botId],
    );
  };

  const handleSubmitSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeEnvironmentId || !sourceName.trim()) return;
    const scope: EventSourceScope =
      sourceScopeValue === "__global__"
        ? { kind: "global" }
        : sourceScopeValue.startsWith("room:")
          ? { kind: "channel", roomId: sourceScopeValue.slice("room:".length) as BotRoomId }
          : { kind: "bot", botId: sourceScopeValue as BotId };
    const isBotScope = scope.kind === "bot";
    const eligibleAudienceBotIds = (() => {
      if (scope.kind === "channel") {
        const room = rooms.find((candidate) => candidate.id === scope.roomId);
        if (!room) return new Set<string>();
        const members = new Set<string>(room.memberBotIds);
        if (room.leadBotId) members.add(room.leadBotId);
        return members;
      }
      return null;
    })();
    const scopedTargetBotIds =
      eligibleAudienceBotIds === null
        ? sourceTargetBotIds
        : sourceTargetBotIds.filter((id) => eligibleAudienceBotIds.has(id));
    if (!isBotScope && sourceAudienceMode === "specific" && scopedTargetBotIds.length === 0) return;

    const trimmedSecret = sourceWebhookSecret.trim();
    const existingConfig = editingSource?.config;
    const existingSignature =
      existingConfig?.kind === "webhook" ? (existingConfig.signature ?? null) : null;
    let config: EventSourceConfig;
    const trimmedEventType = sourceEventType.trim();
    if (sourceKind === "timer_interval") {
      const mins = Math.max(1, Math.min(10080, Math.round(Number(sourceIntervalMinutes) || 15)));
      config = {
        kind: "timer_interval",
        everyMs: mins * 60_000,
        ...(trimmedEventType ? { eventType: trimmedEventType } : {}),
      };
    } else if (sourceKind === "timer_fixed_time") {
      const preservedWeekdays =
        existingConfig?.kind === "timer_fixed_time" ? existingConfig.weekdays : undefined;
      config = {
        kind: "timer_fixed_time",
        timeOfDay: sourceTimeOfDay || "03:00",
        ...(preservedWeekdays ? { weekdays: preservedWeekdays } : {}),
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
              title: isEditing ? gt("Event source saved") : gt("Event source created"),
            }),
          );
        }
        resetSourceForm();
        setSourceDialogOpen(false);
      },
    );
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("bots")}
        title={gt("Bots")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                void navigate({
                  to: "/bots",
                  search: activeEnvironmentId ? { environmentId: activeEnvironmentId } : {},
                });
              }}
            >
              <ExternalLinkIcon className="mr-1 size-3" />
              <T>Open Bots view</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!activeEnvironmentId || !canManageBots}
              onClick={() => setEditingBot({ bot: null })}
            >
              <PlusIcon className="size-3" />
              <T>New bot</T>
            </Button>
          </div>
        }
      >
        <p className="max-w-2xl px-3 pt-3 pb-2 text-xs leading-normal text-muted-foreground text-pretty sm:px-4">
          <T>
            Persistent teammates with their own memory, model, and chat. Give a bot a heartbeat to
            wake it on a schedule.
          </T>
        </p>

        {bots.length === 0 ? (
          <SettingsRow
            title={gt("No bots yet")}
            description={gt(
              "Create reactive bots with persistent memory, multi-bot channels, and event-driven triggers.",
            )}
            control={
              <Button
                size="xs"
                disabled={!activeEnvironmentId || !canManageBots}
                onClick={() => setEditingBot({ bot: null })}
              >
                <BotIcon className="mr-1.5 size-3.5" />
                <T>Create bot</T>
              </Button>
            }
          />
        ) : (
          bots.map((bot) => (
            <SettingsRow
              key={bot.id}
              title={
                <span className="flex min-w-0 items-center gap-2.5">
                  <BotAvatar bot={bot} />
                  <span className="truncate">{bot.name}</span>
                  <span className="shrink-0 rounded-full bg-muted/60 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
                    @{bot.handle}
                  </span>
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="inline-flex shrink-0 outline-none" tabIndex={0} />}
                    >
                      {bot.hasActiveHeartbeat ? (
                        <Badge size="sm" variant="success">
                          <T>Heartbeat</T>
                        </Badge>
                      ) : (
                        <Badge size="sm" variant="outline">
                          <T>Reactive</T>
                        </Badge>
                      )}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {gt("Model {model}", { model: bot.modelSelection.model })}
                    </TooltipPopup>
                  </Tooltip>
                </span>
              }
              description={bot.description || undefined}
              control={
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void navigate({
                        to: "/bots",
                        search: {
                          botId: bot.id,
                          ...(activeEnvironmentId ? { environmentId: activeEnvironmentId } : {}),
                        },
                      });
                    }}
                  >
                    <T>Open chat</T>
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="outline"
                    disabled={!canManageBots}
                    onClick={() => setEditingBot({ bot })}
                    aria-label={gt("Edit {name}", { name: bot.name })}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                </div>
              }
            />
          ))
        )}

        {rooms.length > 0 ? (
          <SettingsRow
            title={gt("Channels")}
            description={gt("{count} active rooms configured in the Bots workspace", {
              count: rooms.length,
            })}
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  void navigate({
                    to: "/bots",
                    search: activeEnvironmentId ? { environmentId: activeEnvironmentId } : {},
                  });
                }}
              >
                <T>Open channels</T>
              </Button>
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        {...setting("event-sources")}
        title={gt("Event sources")}
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!activeEnvironmentId || !canManageEvents}
            onClick={() => openSourceDialog(null)}
          >
            <PlusIcon className="size-3" />
            <T>New source</T>
          </Button>
        }
      >
        <p className="max-w-2xl px-3 pt-3 pb-2 text-xs leading-normal text-muted-foreground text-pretty sm:px-4">
          <T>
            Timers, webhooks, and MCP pushes that publish events to your bots and channels. Each
            bot, channel, and thread decides on its own what to listen to.
          </T>
        </p>

        {visibleSources.length === 0 && threadSources.length === 0 ? (
          <SettingsRow
            title={gt("No event sources configured")}
            description={gt(
              "Recurring timers (heartbeats, daily dreaming), webhooks, and external MCP push notifications emit immutable events into the scoped Event Stream.",
            )}
          />
        ) : (
          <>
            {visibleSources.map((source) => {
              const copyableWebhookUrl =
                source.webhookUrl ?? revealedWebhookUrls[source.id] ?? null;
              const isOrphanedAudience =
                Array.isArray(source.targetBotIds) && source.targetBotIds.length === 0;
              return (
                <SettingsRow
                  key={source.id}
                  title={
                    <span className="flex min-w-0 items-center gap-2.5">
                      <SourceKindTile kind={source.config.kind} />
                      <span className="truncate">{source.name}</span>
                      {source.enabled ? null : (
                        <Badge size="sm" variant="warning">
                          <T>Paused</T>
                        </Badge>
                      )}
                    </span>
                  }
                  description={
                    <span className="flex flex-wrap items-center gap-1.5">
                      <SourceSchedulePill source={source} />
                      <SourceAudiencePill source={source} bots={bots} rooms={rooms} />
                    </span>
                  }
                  control={
                    <div className="flex items-center gap-1">
                      {copyableWebhookUrl ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            void navigator.clipboard?.writeText(
                              resolveAbsoluteWebhookUrl(copyableWebhookUrl, environmentHttpBaseUrl),
                            );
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
                      {source.config.kind === "webhook" ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          disabled={busy || !activeEnvironmentId || !canManageEvents}
                          aria-label={gt("Rotate webhook token")}
                          onClick={() =>
                            activeEnvironmentId &&
                            void runAction(
                              gt("Could not rotate token"),
                              () =>
                                rotateWebhook({
                                  environmentId: activeEnvironmentId,
                                  input: { sourceId: source.id },
                                }),
                              (res) => {
                                if (res.webhookUrl) {
                                  const url = resolveAbsoluteWebhookUrl(
                                    res.webhookUrl,
                                    environmentHttpBaseUrl,
                                  );
                                  setRevealedWebhookUrls((prev) => ({
                                    ...prev,
                                    [res.source.id]: url,
                                  }));
                                  void navigator.clipboard?.writeText(url);
                                }
                                toastManager.add(
                                  stackedThreadToast({
                                    type: "success",
                                    title: gt("Webhook token rotated and copied"),
                                  }),
                                );
                              },
                            )
                          }
                        >
                          <RefreshCwIcon className="size-3" />
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={
                          busy ||
                          !activeEnvironmentId ||
                          !canManageEvents ||
                          (!source.enabled && isOrphanedAudience)
                        }
                        aria-label={source.enabled ? gt("Pause source") : gt("Resume source")}
                        onClick={() =>
                          activeEnvironmentId &&
                          void runAction(gt("Could not toggle source"), () =>
                            setSourceEnabled({
                              environmentId: activeEnvironmentId,
                              input: { sourceId: source.id, enabled: !source.enabled },
                            }),
                          )
                        }
                      >
                        {source.enabled ? (
                          <PauseIcon className="size-3" />
                        ) : (
                          <PlayIcon className="size-3" />
                        )}
                      </Button>
                      <SourceDetailsTooltip source={source} bots={bots} rooms={rooms} />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={!activeEnvironmentId || !canManageEvents}
                        aria-label={gt("Edit {name}", { name: source.name })}
                        onClick={() => openSourceDialog(source)}
                      >
                        <PencilIcon className="size-3" />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={busy || !activeEnvironmentId || !canManageEvents}
                        aria-label={gt("Delete source")}
                        onClick={() =>
                          activeEnvironmentId &&
                          void runAction(gt("Could not delete source"), () =>
                            deleteSource({
                              environmentId: activeEnvironmentId,
                              input: { sourceId: source.id },
                            }),
                          )
                        }
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  }
                />
              );
            })}
            {threadSources.map((source) => {
              const threadId = source.config.kind === "thread" ? source.config.threadId : null;
              return (
                <SettingsRow
                  key={source.id}
                  title={
                    <span className="flex min-w-0 items-center gap-2.5">
                      <SourceKindTile kind={source.config.kind} />
                      <span className="truncate">{source.name}</span>
                      {source.enabled ? null : (
                        <Badge size="sm" variant="warning">
                          <T>Paused</T>
                        </Badge>
                      )}
                    </span>
                  }
                  description={
                    <span className="flex flex-wrap items-center gap-1.5">
                      <SourceSchedulePill source={source} />
                      <SourceAudiencePill source={source} bots={bots} rooms={rooms} />
                    </span>
                  }
                  control={
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={busy || !activeEnvironmentId || !canManageEvents}
                        aria-label={source.enabled ? gt("Pause source") : gt("Resume source")}
                        onClick={() =>
                          activeEnvironmentId &&
                          void runAction(gt("Could not toggle source"), () =>
                            setSourceEnabled({
                              environmentId: activeEnvironmentId,
                              input: { sourceId: source.id, enabled: !source.enabled },
                            }),
                          )
                        }
                      >
                        {source.enabled ? (
                          <PauseIcon className="size-3" />
                        ) : (
                          <PlayIcon className="size-3" />
                        )}
                      </Button>
                      <SourceDetailsTooltip source={source} bots={bots} rooms={rooms} />
                      {threadId && activeEnvironmentId ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt("Open worker thread")}
                          onClick={() => {
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: { environmentId: activeEnvironmentId, threadId },
                            });
                          }}
                        >
                          <ExternalLinkIcon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  }
                />
              );
            })}
          </>
        )}
      </SettingsSection>

      <ScheduledTasksSettings {...target} />

      <Dialog
        open={editingBot !== null}
        onOpenChange={(open) => {
          if (!open) setEditingBot(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingBot?.bot ? <T>Edit bot</T> : <T>New bot</T>}</DialogTitle>
            <DialogDescription>
              <T>Configure this bot's identity, model selection, and worker defaults.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {activeEnvironmentId && editingBot !== null ? (
              <BotForm
                environmentId={activeEnvironmentId}
                bot={editingBot.bot}
                categories={categories}
                onSaved={() => setEditingBot(null)}
                onDeleted={() => setEditingBot(null)}
                onCancel={() => setEditingBot(null)}
              />
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>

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
            <DialogDescription>
              {editingSource ? (
                <T>Update this source's schedule, audience, and delivery settings.</T>
              ) : (
                <T>Create a recurring timer, webhook endpoint, or external MCP push source.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(e) => void handleSubmitSource(e)} className="space-y-3">
              {editingSource ? null : (
                <div className="space-y-1.5">
                  <Label>
                    <T>Start from a template</T>
                  </Label>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        applySourceTemplate({
                          kind: "timer_interval",
                          name: gt("Heartbeat"),
                          intervalMinutes: "15",
                          eventType: "timer.heartbeat",
                        })
                      }
                    >
                      <TimerIcon className="size-3.5" />
                      <T>Heartbeat (15m)</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        applySourceTemplate({
                          kind: "timer_fixed_time",
                          name: gt("Daily dreaming"),
                          timeOfDay: "03:00",
                          eventType: "timer.daily",
                        })
                      }
                    >
                      <CalendarClockIcon className="size-3.5" />
                      <T>Daily Dreaming (03:00)</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        applySourceTemplate({
                          kind: "webhook",
                          name: gt("Webhook"),
                          eventType: "webhook.received",
                        })
                      }
                    >
                      <WebhookIcon className="size-3.5" />
                      <T>Webhook</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        applySourceTemplate({
                          kind: "mcp_push",
                          name: gt("MCP push"),
                          eventType: "",
                        })
                      }
                    >
                      <PlugIcon className="size-3.5" />
                      <T>MCP Push</T>
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="evtsrc-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="evtsrc-name"
                  value={sourceName}
                  onChange={(e) => setSourceName(e.target.value)}
                  placeholder={gt("15m Ops Heartbeat")}
                  required
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Kind</T>
                  </Label>
                  <Select
                    value={sourceKind}
                    onValueChange={(value) => {
                      if (value === null) return;
                      const nextKind = value as NewSourceKind;
                      setSourceKind(nextKind);
                      setSourceEventType((current) =>
                        current.trim() === "" || BUILTIN_DEFAULT_EVENT_TYPES.has(current.trim())
                          ? DEFAULT_SOURCE_EVENT_TYPES[nextKind]
                          : current,
                      );
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceKind === "timer_interval" ? (
                          <T>Interval timer</T>
                        ) : sourceKind === "timer_fixed_time" ? (
                          <T>Daily fixed time</T>
                        ) : sourceKind === "webhook" ? (
                          <T>Webhook</T>
                        ) : (
                          <T>External MCP push</T>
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
                        <T>Webhook</T>
                      </SelectItem>
                      <SelectItem value="mcp_push">
                        <T>External MCP push</T>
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
                        {sourceScopeValue === "__global__" ? (
                          <T>Global</T>
                        ) : sourceScopeValue.startsWith("room:") ? (
                          `#${rooms.find((room) => room.id === sourceScopeValue.slice("room:".length))?.slug ?? ""}`
                        ) : (
                          (() => {
                            const bot = bots.find((candidate) => candidate.id === sourceScopeValue);
                            return bot ? `${bot.avatarEmoji ?? "🤖"} ${bot.name}` : "";
                          })()
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__global__">
                        <T>Global</T>
                      </SelectItem>
                      {bots.map((bot) => (
                        <SelectItem key={bot.id} value={bot.id}>
                          {bot.avatarEmoji ?? "🤖"} {bot.name}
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
                <div className="space-y-1.5">
                  <Label>
                    <T>Publishes to</T>
                  </Label>
                  <Select
                    value={sourceAudienceMode}
                    onValueChange={(value) => {
                      if (value === null) return;
                      setSourceAudienceMode(value as "all" | "specific");
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceAudienceMode === "all" ? (
                          <T>All bots &amp; channels</T>
                        ) : (
                          <T>Specific bots</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="all">
                        <T>All bots &amp; channels</T>
                      </SelectItem>
                      <SelectItem value="specific">
                        <T>Specific bots</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  {sourceAudienceMode === "specific"
                    ? (() => {
                        const selectableBots = sourceScopeValue.startsWith("room:")
                          ? (() => {
                              const room = rooms.find(
                                (r) => r.id === sourceScopeValue.slice("room:".length),
                              );
                              if (!room) return [] as readonly Bot[];
                              const memberSet = new Set<string>(room.memberBotIds);
                              if (room.leadBotId) memberSet.add(room.leadBotId);
                              return bots.filter((bot) => memberSet.has(bot.id));
                            })()
                          : bots;
                        const selectedInScope = sourceTargetBotIds.filter((id) =>
                          selectableBots.some((bot) => bot.id === id),
                        );
                        return (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {selectableBots.length === 0 ? (
                              <p className="text-xs text-muted-foreground">
                                <T>No eligible bots in this scope.</T>
                              </p>
                            ) : selectedInScope.length === 0 ? (
                              <p className="text-xs text-muted-foreground">
                                <T>Pick at least one bot, or switch back to All bots.</T>
                              </p>
                            ) : null}
                            {selectableBots.map((bot) => {
                              const selected = sourceTargetBotIds.includes(bot.id);
                              return (
                                <Button
                                  key={bot.id}
                                  type="button"
                                  size="xs"
                                  variant={selected ? "secondary" : "outline"}
                                  aria-pressed={selected}
                                  onClick={() => toggleTargetBot(bot.id)}
                                >
                                  {selected ? <CheckIcon className="size-3.5" /> : null}
                                  <span aria-hidden>{bot.avatarEmoji ?? "🤖"}</span>
                                  <span>{bot.name}</span>
                                </Button>
                              );
                            })}
                          </div>
                        );
                      })()
                    : null}
                </div>
              ) : null}

              {sourceKind === "webhook" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-webhook-secret">
                    <T>HMAC signing secret (optional)</T>
                  </Label>
                  <Input
                    id="evtsrc-webhook-secret"
                    type="password"
                    value={sourceWebhookSecret}
                    onChange={(e) => setSourceWebhookSecret(e.target.value)}
                    placeholder={gt("Verify x-hub-signature-256 (sha256=...)")}
                  />
                </div>
              ) : null}

              {sourceKind === "timer_interval" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-interval">
                    <T>Every N minutes</T>
                  </Label>
                  <Input
                    id="evtsrc-interval"
                    type="number"
                    min={1}
                    max={10080}
                    value={sourceIntervalMinutes}
                    onChange={(e) => setSourceIntervalMinutes(e.target.value)}
                  />
                </div>
              ) : null}

              {sourceKind === "timer_fixed_time" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-time">
                    <T>Time of day</T>
                  </Label>
                  <Input
                    id="evtsrc-time"
                    type="time"
                    value={sourceTimeOfDay}
                    onChange={(e) => setSourceTimeOfDay(e.target.value)}
                  />
                </div>
              ) : null}

              {sourceKind === "mcp_push" ? (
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
                      <T>Method pattern</T>
                    </Label>
                    <Input
                      id="evtsrc-mcp-method"
                      value={sourceMcpMethod}
                      onChange={(e) => setSourceMcpMethod(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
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
                    !sourceName.trim() ||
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
