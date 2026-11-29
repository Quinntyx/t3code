import { useAtomValue } from "@effect/atom-react";
import type {
  BotNotificationUrgency,
  EnvironmentId,
  EventSourceId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BellOffIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  ClockIcon,
  FilterIcon,
  RadioIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { createElement, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildEventQueueHourSlots,
  defaultEventSourceIconName,
  type EventQueueTimelineItem,
  formatRelativeFutureTime,
  isHeartbeatEventType,
  matchesEventQueueFilterDsl,
  parseEventQueueFilterDsl,
  parseNowMinuteMs,
  summarizeEventContent,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { BotInfoTooltip } from "../bots/BotInfoTooltip";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FALSE_ATOM = Atom.make(false);

function QueueEventIcon({
  iconName,
  className = "size-3.5",
}: {
  readonly iconName: string;
  readonly className?: string | undefined;
}) {
  const Icon = lucideIconByName(iconName);
  return Icon ? createElement(Icon, { className }) : <RadioIcon className={className} />;
}

function UrgencyIcon({
  urgency,
  className = "size-3.5",
}: {
  readonly urgency: BotNotificationUrgency;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const label =
    urgency === "interrupt"
      ? gt("Interrupts active turns")
      : urgency === "when_idle"
        ? gt("Queues until idle")
        : gt("Silent background delivery");
  const icon =
    urgency === "interrupt" ? (
      <ZapIcon className={cn(className, "text-warning")} />
    ) : urgency === "when_idle" ? (
      <ClockIcon className={cn(className, "text-info")} />
    ) : (
      <BellOffIcon className={cn(className, "text-muted-foreground")} />
    );
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0 items-center" tabIndex={0} />}>
        {icon}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Real-time chronological Event Queue with a single DSL filter combo bar,
 * left hour-increment ruler, flush stacked queue rows, collapsed high-frequency heartbeats,
 * and click-to-inspect detail cards.
 */
export function EventQueueSettingsPanel(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment = environment ?? connectedEnvironments[0] ?? null;
  const activeEnvironmentId = target.environmentId ?? activeEnvironment?.environmentId ?? null;

  const { bots, rooms } = useEnvironmentBots(activeEnvironmentId);
  const { sources, listeners, upcomingEvents } = useEnvironmentEvents(activeEnvironmentId);
  const scheduledTasksQuery = useEnvironmentQuery(
    activeEnvironmentId
      ? serverEnvironment.scheduledTasksLive({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );
  const scheduledTasks = scheduledTasksQuery.data?.tasks ?? [];

  const cancelEvent = useAtomCommand(serverEnvironment.cancelEvent);
  const canCancelEvents = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.cancelEvent.permissionAtom(activeEnvironmentId)
      : FALSE_ATOM,
  );

  const [filterTokens, setFilterTokens] = useState<ReadonlyArray<string>>([]);
  const [filterInput, setFilterInput] = useState("");
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState<EventQueueTimelineItem | null>(null);
  const [showTaskManager, setShowTaskManager] = useState(target.taskId !== undefined);
  const isTaskManagerOpen = showTaskManager || target.taskId !== undefined;
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const botsById = new Map(bots.map((b) => [b.id, b]));
  const roomsById = new Map(rooms.map((r) => [r.id, r]));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));

  // Derive representative urgency & prompt preview for a source from its enabled listeners.
  const inferSourceUrgency = (sourceId: EventSourceId): BotNotificationUrgency => {
    let best: BotNotificationUrgency = "silent";
    for (const listener of listeners) {
      if (!listener.enabled || listener.sourceId !== sourceId) continue;
      if (listener.action.kind === "thread_interrupt") return "interrupt";
      if (listener.action.kind === "bot_inbox") {
        if (listener.action.urgency === "interrupt") return "interrupt";
        if (listener.action.urgency === "when_idle") best = "when_idle";
      } else if (listener.action.kind === "thread_wake") {
        if (listener.action.urgency === "interrupt") return "interrupt";
        if (listener.action.urgency !== "silent") best = "when_idle";
      } else if (listener.action.kind === "room_message") {
        best = "when_idle";
      }
    }
    return best;
  };

  const inferSourceContentSummary = (sourceId: EventSourceId, fallback: string): string => {
    for (const listener of listeners) {
      if (!listener.enabled || listener.sourceId !== sourceId) continue;
      if (listener.action.kind === "bot_inbox" && listener.action.promptPrefix?.trim()) {
        return listener.action.promptPrefix.trim();
      }
      if (listener.action.kind === "bot_spawn_thread" && listener.action.promptTemplate.trim()) {
        return listener.action.promptTemplate.trim();
      }
      if (listener.action.kind === "room_message" && listener.action.messageTemplate?.trim()) {
        return listener.action.messageTemplate.trim();
      }
      if (listener.action.kind === "bot_dream") {
        return gt("Reflect on recent memory and open itches");
      }
    }
    return fallback;
  };

  const resolveScopeDisplay = (
    scopeKind: "global" | "bot" | "channel" | "thread",
    scopeId: string | null,
  ): { readonly token: string; readonly label: string } => {
    if (scopeKind === "global") return { token: "global", label: gt("Global") };
    if (scopeKind === "bot") {
      const bot = scopeId ? botsById.get(scopeId as never) : undefined;
      return bot
        ? { token: bot.handle, label: `@${bot.handle}` }
        : { token: "bot", label: gt("Bot") };
    }
    if (scopeKind === "channel") {
      const room = scopeId ? roomsById.get(scopeId as never) : undefined;
      return room
        ? { token: `#${room.slug}`, label: `#${room.slug}` }
        : { token: "channel", label: gt("Channel") };
    }
    return { token: "thread", label: gt("Thread") };
  };

  const rawItems: Array<EventQueueTimelineItem> = [];

  for (const evt of upcomingEvents) {
    const fireAtMs = Date.parse(evt.deliverAt);
    if (!Number.isFinite(fireAtMs)) continue;
    const source = evt.sourceId ? (sourcesById.get(evt.sourceId) ?? null) : null;
    const isHeartbeat = isHeartbeatEventType(evt.eventType, source?.name);
    const scopeId =
      evt.scope.kind === "bot"
        ? evt.scope.botId
        : evt.scope.kind === "channel"
          ? evt.scope.roomId
          : evt.scope.kind === "thread"
            ? evt.scope.threadId
            : null;
    const scopeInfo = resolveScopeDisplay(evt.scope.kind, scopeId);
    const targetHandles = source?.targetBotIds
      ?.map((id) => botsById.get(id)?.handle)
      .filter((h): h is string => Boolean(h));

    rawItems.push({
      id: `evt:${evt.id}`,
      kind: "queued_event",
      eventCategory: isHeartbeat
        ? "heartbeat"
        : source?.config.kind === "webhook"
          ? "webhook"
          : "queued",
      fireAtIso: evt.deliverAt,
      fireAtMs,
      title: evt.title || evt.eventType,
      contentSummary: summarizeEventContent(evt),
      subtitle: evt.eventType,
      iconName: source ? defaultEventSourceIconName(source) : isHeartbeat ? "heart-pulse" : "zap",
      compact: isHeartbeat,
      scopeKind: evt.scope.kind,
      scopeId,
      scopeToken: scopeInfo.token,
      scopeLabel: scopeInfo.label,
      sourceName: source?.name ?? null,
      urgency: evt.urgency ?? (source ? inferSourceUrgency(source.id) : "when_idle"),
      eventId: evt.id,
      sourceId: evt.sourceId ?? undefined,
      targetBotIds: source?.targetBotIds ?? null,
      targetBotHandles: targetHandles,
      payload: evt.payload,
    });
  }

  for (const source of sources) {
    if (!source.enabled || !source.nextFireAt) continue;
    const fireAtMs = Date.parse(source.nextFireAt);
    if (!Number.isFinite(fireAtMs)) continue;
    const eventType =
      source.config.kind === "timer_interval" || source.config.kind === "timer_fixed_time"
        ? (source.config.eventType ?? source.config.kind)
        : source.config.kind;
    const isHeartbeat = isHeartbeatEventType(eventType, source.name);
    const scopeId =
      source.scope.kind === "bot"
        ? source.scope.botId
        : source.scope.kind === "channel"
          ? source.scope.roomId
          : null;
    const scopeInfo = resolveScopeDisplay(source.scope.kind, scopeId);
    const targetHandles = source.targetBotIds
      ?.map((id) => botsById.get(id)?.handle)
      .filter((h): h is string => Boolean(h));

    rawItems.push({
      id: `src:${source.id}`,
      kind: "timer_source",
      eventCategory: isHeartbeat ? "heartbeat" : "timer",
      fireAtIso: source.nextFireAt,
      fireAtMs,
      title: source.name,
      contentSummary: inferSourceContentSummary(
        source.id,
        isHeartbeat ? gt("Check inbox and open threads") : eventType,
      ),
      subtitle: eventType,
      iconName: defaultEventSourceIconName(source),
      compact: isHeartbeat,
      scopeKind: source.scope.kind,
      scopeId,
      scopeToken: scopeInfo.token,
      scopeLabel: scopeInfo.label,
      sourceName: source.name,
      urgency: inferSourceUrgency(source.id),
      sourceId: source.id,
      targetBotIds: source.targetBotIds ?? null,
      targetBotHandles: targetHandles,
    });
  }

  for (const task of scheduledTasks) {
    if (!task.enabled || !task.nextRunAt) continue;
    const fireAtMs = Date.parse(task.nextRunAt);
    if (!Number.isFinite(fireAtMs)) continue;
    const scopeKind = task.threadId ? "thread" : "global";
    const scopeInfo = resolveScopeDisplay(scopeKind, task.threadId);
    rawItems.push({
      id: `task:${task.id}`,
      kind: "scheduled_task",
      eventCategory: "scheduled",
      fireAtIso: task.nextRunAt,
      fireAtMs,
      title: task.title,
      contentSummary: task.prompt.trim() || task.title,
      subtitle: task.title,
      iconName: "calendar-clock",
      compact: false,
      scopeKind,
      scopeId: task.threadId,
      scopeToken: scopeInfo.token,
      scopeLabel: scopeInfo.label,
      sourceName: null,
      urgency: "when_idle",
      taskId: task.id,
    });
  }

  const combinedQuery = [...filterTokens, filterInput].join(" ").trim();
  const parsedFilters = parseEventQueueFilterDsl(combinedQuery);
  const filteredItems = rawItems.filter((item) => matchesEventQueueFilterDsl(item, parsedFilters));
  const hourSlots = buildEventQueueHourSlots(filteredItems, nowMs);

  const addFilterToken = (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) return;
    setFilterTokens((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setFilterInput("");
  };

  const removeFilterToken = (token: string) => {
    setFilterTokens((prev) => prev.filter((item) => item !== token));
  };

  const jumpToSource = (sourceId: EventSourceId) => {
    setSelectedItem(null);
    void navigate({
      to: "/settings/event-sources",
      search: {
        ...(activeEnvironmentId ? { machine: activeEnvironmentId } : {}),
        sourceId,
      },
    });
  };

  const handleCancelQueuedEvent = (item: EventQueueTimelineItem) => {
    if (!activeEnvironmentId || !item.eventId) return;
    setCancellingId(item.id);
    void cancelEvent({
      environmentId: activeEnvironmentId,
      input: { eventId: item.eventId },
    })
      .then((result) => {
        if (unwrapBotCommandResult(result, gt("Could not cancel event"), m) !== null) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt("Queued event cancelled"),
            }),
          );
          if (selectedItem?.id === item.id) setSelectedItem(null);
        }
      })
      .finally(() => setCancellingId(null));
  };

  const suggestedScopeTokens = [
    "scope:global",
    "scope:thread",
    ...bots.slice(0, 6).map((b) => `scope:${b.handle}`),
    ...rooms.slice(0, 4).map((r) => `scope:#${r.slug}`),
  ];
  const suggestedTypeTokens = ["type:queued", "type:timer", "type:heartbeat", "type:scheduled"];
  const suggestedUrgencyTokens = ["urgency:interrupt", "urgency:when_idle", "urgency:silent"];

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("scheduled-tasks")}
        variant="plain"
        title={gt("Event queue")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <BotInfoTooltip
              text={gt(
                "Filter with tokens like scope:ops, scope:#channel, type:heartbeat, type:scheduled, urgency:interrupt, or source:ephemeral.",
              )}
            />
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({
                  to: "/settings/event-sources",
                  search: activeEnvironmentId ? { machine: activeEnvironmentId } : {},
                });
              }}
            >
              <RadioIcon className="mr-1 size-3" />
              <T>Event sources</T>
            </Button>
          </div>
        }
      >
        {/* Single DSL Combo Filter Bar */}
        <div className="mb-3 flex items-center gap-2">
          <Popover open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
            <div className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 py-1 focus-within:border-ring">
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("Add filter")}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <FilterIcon className="size-3.5" />
                  </button>
                }
              />
              {filterTokens.map((token) => (
                <span
                  key={token}
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                >
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={gt("Remove filter {token}", { token })}
                    onClick={() => removeFilterToken(token)}
                    className="rounded text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-2.5" />
                  </button>
                </span>
              ))}
              <input
                type="text"
                value={filterInput}
                onFocus={() => setFilterMenuOpen(true)}
                onChange={(event) => setFilterInput(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && filterInput.trim()) {
                    event.preventDefault();
                    addFilterToken(filterInput);
                  } else if (
                    event.key === "Backspace" &&
                    filterInput.length === 0 &&
                    filterTokens.length > 0
                  ) {
                    setFilterTokens((prev) => prev.slice(0, -1));
                  }
                }}
                placeholder={
                  filterTokens.length === 0
                    ? gt("Filter queue (scope:ops, type:heartbeat, urgency:interrupt)…")
                    : ""
                }
                aria-label={gt("Filter event queue")}
                className="min-w-28 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground/70"
              />
              {filterTokens.length > 0 || filterInput.length > 0 ? (
                <button
                  type="button"
                  aria-label={gt("Clear filters")}
                  onClick={() => {
                    setFilterTokens([]);
                    setFilterInput("");
                  }}
                  className="text-2xs text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              ) : null}
            </div>

            <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
              <div className="w-[min(32rem,90vw)] space-y-2.5 p-3 text-xs">
                <div className="space-y-1">
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Scope</T>
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {suggestedScopeTokens.map((tok) => (
                      <button
                        key={tok}
                        type="button"
                        onClick={() => {
                          addFilterToken(tok);
                          setFilterMenuOpen(false);
                        }}
                        className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs text-foreground transition-colors hover:bg-accent"
                      >
                        {tok}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Type</T>
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {suggestedTypeTokens.map((tok) => (
                      <button
                        key={tok}
                        type="button"
                        onClick={() => {
                          addFilterToken(tok);
                          setFilterMenuOpen(false);
                        }}
                        className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs text-foreground transition-colors hover:bg-accent"
                      >
                        {tok}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Urgency</T>
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {suggestedUrgencyTokens.map((tok) => (
                      <button
                        key={tok}
                        type="button"
                        onClick={() => {
                          addFilterToken(tok);
                          setFilterMenuOpen(false);
                        }}
                        className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs text-foreground transition-colors hover:bg-accent"
                      >
                        {tok}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => {
                        addFilterToken("source:ephemeral");
                        setFilterMenuOpen(false);
                      }}
                      className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs text-foreground transition-colors hover:bg-accent"
                    >
                      source:ephemeral
                    </button>
                  </div>
                </div>
              </div>
            </PopoverPopup>
          </Popover>

          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
            {filteredItems.length}
          </span>
        </div>

        {/* Real-Time Queue Container Region with Left Hour Ruler */}
        <div className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          {/* Live "Now" header edge */}
          <div className="flex items-center gap-2 border-b border-primary/40 bg-primary/8 px-3 py-1.5 text-2xs font-medium text-primary">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
            <span>
              <T>Now</T>
            </span>
            <span className="font-mono text-muted-foreground">
              {new Date(nowMs).toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
          </div>

          {hourSlots.length === 0 ? (
            <div className="p-8 text-center text-xs text-muted-foreground">
              <T>Queue empty</T>
            </div>
          ) : (
            <div className="max-h-[30rem] divide-y divide-border/50 overflow-y-auto">
              {hourSlots.map((slot) => {
                const compactEvents = slot.items.filter((item) => item.compact);
                const fullEvents = slot.items.filter((item) => !item.compact);

                return (
                  <div key={slot.key}>
                    {slot.dayLabel ? (
                      <div className="border-b border-border/50 bg-muted/40 px-3 py-1 text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                        {slot.dayLabel}
                      </div>
                    ) : null}

                    <div className="grid grid-cols-[4.75rem_1fr]">
                      {/* Left real-time hour increment ruler */}
                      <div className="border-r border-border/50 bg-background/40 px-2.5 py-2 text-right font-mono text-2xs text-muted-foreground">
                        {slot.label}
                      </div>

                      {/* Stacked queue rows inside this hour slot */}
                      <div className="min-w-0 divide-y divide-border/40 bg-card/55">
                        {/* Collapsed icons-only strip for high-frequency heartbeats */}
                        {compactEvents.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 bg-muted/25 px-3 py-1.5">
                            {compactEvents.map((item) => (
                              <Tooltip key={item.id}>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      onClick={() => setSelectedItem(item)}
                                      className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/80 px-1.5 py-0.5 text-2xs text-foreground transition-colors hover:border-foreground/30 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                                    >
                                      <QueueEventIcon
                                        iconName={item.iconName}
                                        className="size-3 text-info"
                                      />
                                      <span className="font-mono text-3xs text-muted-foreground">
                                        {new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                                          hour: "2-digit",
                                          minute: "2-digit",
                                        })}
                                      </span>
                                      <span className="text-3xs text-muted-foreground">
                                        {item.scopeLabel}
                                      </span>
                                      <UrgencyIcon urgency={item.urgency} className="size-2.5" />
                                    </button>
                                  }
                                />
                                <TooltipPopup side="top">
                                  {item.sourceName
                                    ? `${item.sourceName}: ${item.contentSummary}`
                                    : item.contentSummary}
                                </TooltipPopup>
                              </Tooltip>
                            ))}
                          </div>
                        ) : null}

                        {/* Full stacked queue rows */}
                        {fullEvents.map((item) => {
                          const relative = formatRelativeFutureTime(item.fireAtMs, nowMs, m);
                          const exactClock = new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                            hour: "2-digit",
                            minute: "2-digit",
                          });
                          return (
                            <div
                              key={item.id}
                              className="group flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-accent/40"
                            >
                              <button
                                type="button"
                                onClick={() => setSelectedItem(item)}
                                className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                              >
                                <span
                                  aria-hidden="true"
                                  className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-foreground/85"
                                >
                                  <QueueEventIcon iconName={item.iconName} />
                                </span>

                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-xs font-medium text-foreground">
                                    {item.contentSummary}
                                  </p>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                                    <span className="font-mono">{exactClock}</span>
                                    <span>·</span>
                                    <span>{relative}</span>
                                    <span>·</span>
                                    <span>{item.scopeLabel}</span>
                                  </div>
                                </div>
                              </button>

                              {/* Interrupt behavior icon */}
                              <UrgencyIcon urgency={item.urgency} />

                              {/* Owning Event Source + Jump button (or empty dashed icon for ephemeral) */}
                              {item.sourceId && item.sourceName ? (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        type="button"
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => jumpToSource(item.sourceId!)}
                                      >
                                        <span className="max-w-28 truncate text-2xs">
                                          {item.sourceName}
                                        </span>
                                        <ArrowUpRightIcon className="ml-0.5 size-3" />
                                      </Button>
                                    }
                                  />
                                  <TooltipPopup side="top">
                                    <T>Open event source</T>
                                  </TooltipPopup>
                                </Tooltip>
                              ) : (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60"
                                        tabIndex={0}
                                      >
                                        <CircleDashedIcon className="size-3.5" />
                                      </span>
                                    }
                                  />
                                  <TooltipPopup side="top">
                                    <T>Ephemeral event</T>
                                  </TooltipPopup>
                                </Tooltip>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SettingsSection>

      {/* Collapsible Scheduled Automations */}
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/50">
        <button
          type="button"
          aria-expanded={isTaskManagerOpen}
          onClick={() => setShowTaskManager((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-accent/40"
        >
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-foreground">
              <T>Scheduled automations</T>
            </p>
            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-3xs text-muted-foreground">
              {scheduledTasks.length}
            </span>
          </div>
          {isTaskManagerOpen ? (
            <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
        </button>
        {isTaskManagerOpen ? (
          <div className="border-t border-border/60 p-2">
            <ScheduledTasksSettings
              {...(target.environmentId !== undefined
                ? { environmentId: target.environmentId }
                : {})}
              taskId={target.taskId}
            />
          </div>
        ) : null}
      </div>

      {/* Click-to-inspect Event Detail Card */}
      <Dialog
        open={selectedItem !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedItem(null);
        }}
      >
        <DialogPopup className="max-w-md">
          {selectedItem ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  <span className="flex items-center gap-2">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60">
                      <QueueEventIcon iconName={selectedItem.iconName} className="size-4" />
                    </span>
                    <span className="truncate">{selectedItem.title}</span>
                  </span>
                </DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <div className="space-y-3 text-xs">
                  <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
                    <p className="whitespace-pre-wrap text-foreground">
                      {selectedItem.contentSummary}
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-2xs">
                    <div className="rounded-lg border border-border/60 bg-background/60 p-2">
                      <p className="text-3xs font-semibold text-muted-foreground uppercase">
                        <T>Scheduled for</T>
                      </p>
                      <p className="mt-0.5 font-mono text-foreground">
                        {new Date(selectedItem.fireAtMs).toLocaleString()}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/60 p-2">
                      <p className="text-3xs font-semibold text-muted-foreground uppercase">
                        <T>Delivery</T>
                      </p>
                      <p className="mt-0.5 flex items-center gap-1.5 text-foreground">
                        <UrgencyIcon urgency={selectedItem.urgency} className="size-3" />
                        <span>{selectedItem.urgency}</span>
                        <span>·</span>
                        <span>{selectedItem.scopeLabel}</span>
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-2xs">
                    <span className="text-muted-foreground">
                      <T>Source</T>
                    </span>
                    {selectedItem.sourceId && selectedItem.sourceName ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => jumpToSource(selectedItem.sourceId!)}
                      >
                        <span>{selectedItem.sourceName}</span>
                        <ArrowUpRightIcon className="ml-1 size-3" />
                      </Button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <CircleDashedIcon className="size-3" />
                        <T>Ephemeral</T>
                      </span>
                    )}
                  </div>

                  {selectedItem.payload && Object.keys(selectedItem.payload).length > 0 ? (
                    <pre className="max-h-40 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-2 font-mono text-3xs text-muted-foreground">
                      {JSON.stringify(selectedItem.payload, null, 2)}
                    </pre>
                  ) : null}
                </div>
              </DialogPanel>
              <DialogFooter>
                {selectedItem.kind === "queued_event" && selectedItem.eventId ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive-outline"
                    disabled={!canCancelEvents || cancellingId === selectedItem.id}
                    onClick={() => handleCancelQueuedEvent(selectedItem)}
                  >
                    <T>Cancel event</T>
                  </Button>
                ) : selectedItem.kind === "scheduled_task" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSelectedItem(null);
                      setShowTaskManager(true);
                    }}
                  >
                    <T>Manage automation</T>
                  </Button>
                ) : null}
                <Button type="button" size="sm" onClick={() => setSelectedItem(null)}>
                  <T>Close</T>
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
