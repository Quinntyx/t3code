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
  CalendarClockIcon,
  CircleDashedIcon,
  ClockIcon,
  FilterIcon,
  RadioIcon,
  XIcon,
  ZapIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { createElement, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildTimelineRulerTicks,
  computeZoomTargetScrollTop,
  defaultEventSourceIconName,
  EVENT_QUEUE_ZOOM_LEVELS,
  type EventQueueTimelineItem,
  type EventQueueZoomId,
  expandSourceOccurrences,
  expandTimelineGroupItems,
  formatEventSourceDisplayName,
  formatRelativeFutureTime,
  isHeartbeatEventType,
  isSourceDerivedEventTitle,
  layoutTimelineItems,
  matchesEventQueueFilterDsl,
  parseEventQueueFilterDsl,
  parseNowMinuteMs,
  planTimelineZoomStep,
  summarizeEventContent,
  TIMELINE_PAST_BUFFER_HOURS,
  TIMELINE_TOP_PADDING_PX,
  timelineSlotDurationsMs,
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
import { SettingsScopeSentence } from "./SettingsScopeSentence";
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
 * Full-height zoomable real-time Event Queue with infinite forward scroll over time,
 * a single DSL filter combo bar, generous hour spacing, and click-to-inspect detail cards.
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
  const [selectedGroup, setSelectedGroup] = useState<ReadonlyArray<EventQueueTimelineItem> | null>(
    null,
  );
  const [automationsOpen, setAutomationsOpen] = useState(target.taskId !== undefined);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const [originNowMs] = useState<number>(() => nowMs);
  const [zoomId, setZoomId] = useState<EventQueueZoomId>("1h");
  const [horizonHours, setHorizonHours] = useState<number>(48);
  const [viewportBand, setViewportBand] = useState<{
    readonly scrollTopPx: number;
    readonly heightPx: number;
  }>(() => ({
    scrollTopPx:
      Math.floor((TIMELINE_PAST_BUFFER_HOURS * EVENT_QUEUE_ZOOM_LEVELS[2].pixelsPerHour) / 240) *
      240,
    heightPx: 900,
  }));
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const didInitScrollRef = useRef(false);
  const renderedPixelsPerHourRef = useRef<number>(EVENT_QUEUE_ZOOM_LEVELS[2].pixelsPerHour);
  const targetZoomIndexRef = useRef<number>(2);
  const pendingAnchorMsRef = useRef<number | null>(null);

  const zoomIndex = Math.max(
    0,
    EVENT_QUEUE_ZOOM_LEVELS.findIndex((level) => level.id === zoomId),
  );
  const zoom = EVENT_QUEUE_ZOOM_LEVELS[zoomIndex] ?? EVENT_QUEUE_ZOOM_LEVELS[2];
  const effectiveHorizonHours = Math.max(horizonHours, zoom.extendHours);
  const timelineStartMs = originNowMs - TIMELINE_PAST_BUFFER_HOURS * 3_600_000;
  const timelineEndMs = originNowMs + effectiveHorizonHours * 3_600_000;
  const nowOffsetPx =
    TIMELINE_TOP_PADDING_PX +
    Math.round(((nowMs - timelineStartMs) / 3_600_000) * zoom.pixelsPerHour);
  const nowScrollTop = Math.max(0, nowOffsetPx - TIMELINE_TOP_PADDING_PX);

  // Bounded visible time window (with +/- 1200px overscan) so infinite scroll stays fast and
  // never truncates occurrences or ruler ticks even days or weeks ahead.
  const OVERSCAN_PX = 1200;
  const windowStartPx = Math.max(
    0,
    viewportBand.scrollTopPx - OVERSCAN_PX - TIMELINE_TOP_PADDING_PX,
  );
  const windowEndPx = Math.max(
    viewportBand.heightPx + OVERSCAN_PX,
    viewportBand.scrollTopPx + viewportBand.heightPx + OVERSCAN_PX - TIMELINE_TOP_PADDING_PX,
  );
  const windowStartMs =
    timelineStartMs + Math.floor((windowStartPx / zoom.pixelsPerHour) * 3_600_000);
  const windowEndMs = Math.min(
    timelineEndMs,
    timelineStartMs + Math.ceil((windowEndPx / zoom.pixelsPerHour) * 3_600_000),
  );

  const isAutomationsDialogOpen = automationsOpen || target.taskId !== undefined;

  const changeZoomTo = (nextId: EventQueueZoomId) => {
    const nextIdx = EVENT_QUEUE_ZOOM_LEVELS.findIndex((level) => level.id === nextId);
    if (nextIdx < 0) return;
    const scroller = scrollContainerRef.current;
    const planned = planTimelineZoomStep(
      {
        renderedPixelsPerHour: renderedPixelsPerHourRef.current,
        targetZoomIndex: targetZoomIndexRef.current,
        pendingAnchorMs: pendingAnchorMsRef.current,
      },
      nextIdx,
      scroller?.scrollTop ?? nowScrollTop,
      scroller?.clientHeight ?? viewportBand.heightPx,
      timelineStartMs,
      originNowMs,
    );
    if (!planned) return;
    targetZoomIndexRef.current = planned.nextState.targetZoomIndex;
    pendingAnchorMsRef.current = planned.nextState.pendingAnchorMs;
    setHorizonHours((prev) => Math.max(prev, planned.requiredHorizonHours));
    setZoomId(planned.nextZoom.id);
  };

  const stepZoom = (delta: -1 | 1) => {
    const nextIdx = Math.max(
      0,
      Math.min(EVENT_QUEUE_ZOOM_LEVELS.length - 1, targetZoomIndexRef.current + delta),
    );
    const next = EVENT_QUEUE_ZOOM_LEVELS[nextIdx];
    if (next) changeZoomTo(next.id);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the timeline at Now on initial mount and preserves time-center across zoom transitions
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    if (!didInitScrollRef.current) {
      didInitScrollRef.current = true;
      scroller.scrollTop = nowScrollTop;
      renderedPixelsPerHourRef.current = zoom.pixelsPerHour;
      targetZoomIndexRef.current = zoomIndex;
      pendingAnchorMsRef.current = null;
      const bandTop = Math.floor(nowScrollTop / 240) * 240;
      const measuredHeight = scroller.clientHeight || 900;
      setViewportBand((prev) =>
        prev.scrollTopPx === bandTop && prev.heightPx === measuredHeight
          ? prev
          : { scrollTopPx: bandTop, heightPx: measuredHeight },
      );
      return;
    }
    const anchorMs = pendingAnchorMsRef.current;
    renderedPixelsPerHourRef.current = zoom.pixelsPerHour;
    targetZoomIndexRef.current = zoomIndex;
    pendingAnchorMsRef.current = null;
    if (anchorMs === null) return;
    const nextScrollTop = computeZoomTargetScrollTop(
      anchorMs,
      timelineStartMs,
      zoom.pixelsPerHour,
      scroller.clientHeight,
    );
    scroller.scrollTop = nextScrollTop;
    const bandTop = Math.floor(nextScrollTop / 240) * 240;
    setViewportBand((prev) =>
      prev.scrollTopPx === bandTop && prev.heightPx === (scroller.clientHeight || prev.heightPx)
        ? prev
        : { scrollTopPx: bandTop, heightPx: scroller.clientHeight || prev.heightPx },
    );
  }, [zoom.pixelsPerHour, zoomIndex, timelineStartMs, nowScrollTop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a non-passive DOM wheel listener for Ctrl/Cmd + wheel timeline zoom
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const step = event.deltaY < 0 ? -1 : 1;
      const planned = planTimelineZoomStep(
        {
          renderedPixelsPerHour: renderedPixelsPerHourRef.current,
          targetZoomIndex: targetZoomIndexRef.current,
          pendingAnchorMs: pendingAnchorMsRef.current,
        },
        targetZoomIndexRef.current + step,
        scroller.scrollTop,
        scroller.clientHeight,
        timelineStartMs,
        originNowMs,
      );
      if (!planned) return;
      targetZoomIndexRef.current = planned.nextState.targetZoomIndex;
      pendingAnchorMsRef.current = planned.nextState.pendingAnchorMs;
      setHorizonHours((prev) => Math.max(prev, planned.requiredHorizonHours));
      setZoomId(planned.nextZoom.id);
    };
    scroller.addEventListener("wheel", handleWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", handleWheel);
  }, [timelineStartMs, originNowMs]);

  const botsById = new Map(bots.map((b) => [b.id, b]));
  const roomsById = new Map(rooms.map((r) => [r.id, r]));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));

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
    const clampedMs = Math.max(nowMs, fireAtMs);
    if (clampedMs < windowStartMs || clampedMs > windowEndMs) continue;
    const source = evt.sourceId ? (sourcesById.get(evt.sourceId) ?? null) : null;
    const sourceLabel = source?.name.trim() ? source.name.trim() : null;
    const sourceDisplayName = source ? formatEventSourceDisplayName(source, m) : null;
    const isHeartbeat = isHeartbeatEventType(evt.eventType, sourceLabel ?? undefined);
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
    const content = summarizeEventContent(evt, sourceLabel);
    const displayTitle = isSourceDerivedEventTitle(evt.title, evt.eventType, sourceLabel)
      ? evt.eventType
      : evt.title.trim();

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
      title: displayTitle,
      contentSummary: content,
      subtitle: evt.eventType,
      iconName: source ? defaultEventSourceIconName(source) : isHeartbeat ? "heart-pulse" : "zap",
      compact: isHeartbeat,
      scopeKind: evt.scope.kind,
      scopeId,
      scopeToken: scopeInfo.token,
      scopeLabel: scopeInfo.label,
      sourceName: sourceLabel,
      sourceDisplayName,
      urgency: evt.urgency ?? (source ? inferSourceUrgency(source.id) : "when_idle"),
      eventId: evt.id,
      sourceId: evt.sourceId ?? undefined,
      targetBotIds: source?.targetBotIds ?? null,
      targetBotHandles: targetHandles,
      payload: evt.payload,
    });
  }

  // Expand recurring timer sources within the bounded visible time window with schedule-anchored
  // analytical bucketing aligned to the layout slot grid.
  const { fullSlotMs, compactSlotMs } = timelineSlotDurationsMs(zoom.pixelsPerHour);
  const compactBucketMs = compactSlotMs;
  const fullBucketMs = fullSlotMs;
  for (const source of sources) {
    if (!source.enabled || !source.nextFireAt) continue;
    const eventType =
      source.config.kind === "timer_interval" || source.config.kind === "timer_fixed_time"
        ? (source.config.eventType ?? source.config.kind)
        : source.config.kind;
    const sourceLabel = source.name.trim() ? source.name.trim() : null;
    const sourceDisplayName = formatEventSourceDisplayName(source, m);
    const isHeartbeat = isHeartbeatEventType(eventType, sourceLabel ?? undefined);
    const occurrences = expandSourceOccurrences(
      source,
      windowStartMs,
      windowEndMs,
      isHeartbeat ? compactBucketMs : fullBucketMs,
    );
    if (occurrences.length === 0) continue;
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
    const content = inferSourceContentSummary(
      source.id,
      isHeartbeat ? gt("Check inbox and open threads") : eventType,
    );
    const iconName = defaultEventSourceIconName(source);
    const urgency = inferSourceUrgency(source.id);

    for (const occurrence of occurrences) {
      const { fireAtMs, count, stepMs } = occurrence;
      rawItems.push({
        id: `src:${source.id}:${fireAtMs}`,
        kind: "timer_source",
        eventCategory: isHeartbeat ? "heartbeat" : "timer",
        fireAtIso: new Date(fireAtMs).toISOString(),
        fireAtMs,
        title: eventType,
        contentSummary: content,
        subtitle: eventType,
        iconName,
        compact: isHeartbeat,
        scopeKind: source.scope.kind,
        scopeId,
        scopeToken: scopeInfo.token,
        scopeLabel: scopeInfo.label,
        sourceName: sourceLabel,
        sourceDisplayName,
        urgency,
        sourceId: source.id,
        targetBotIds: source.targetBotIds ?? null,
        targetBotHandles: targetHandles,
        ...(count > 1 ? { occurrenceCount: count, occurrenceStepMs: stepMs } : {}),
      });
    }
  }

  for (const task of scheduledTasks) {
    if (!task.enabled || !task.nextRunAt) continue;
    const fireAtMs = Date.parse(task.nextRunAt);
    if (!Number.isFinite(fireAtMs)) continue;
    const clampedMs = Math.max(nowMs, fireAtMs);
    if (clampedMs < windowStartMs || clampedMs > windowEndMs) continue;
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
  const rulerTicks = buildTimelineRulerTicks(
    timelineStartMs,
    windowStartMs,
    windowEndMs,
    zoom.pixelsPerHour,
    zoom.tickMinutes,
  );
  const placedRows = layoutTimelineItems(filteredItems, timelineStartMs, zoom.pixelsPerHour, nowMs);
  const totalCanvasHeight = Math.max(
    640,
    TIMELINE_TOP_PADDING_PX +
      Math.round((TIMELINE_PAST_BUFFER_HOURS + effectiveHorizonHours) * zoom.pixelsPerHour) +
      80,
  );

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
      search: (prev) => ({
        ...prev,
        sourceId,
      }),
    });
  };

  const handleCancelQueuedEvent = (item: EventQueueTimelineItem) => {
    if (!activeEnvironmentId || !item.eventId || !canCancelEvents) return;
    setCancellingId(item.id);
    void cancelEvent({
      environmentId: activeEnvironmentId,
      input: { eventId: item.eventId },
    })
      .then((result) => {
        if (unwrapBotCommandResult(result, gt("Could not cancel queued event"), m) !== null) {
          toastManager.add(
            stackedThreadToast({ type: "success", title: gt("Queued event cancelled") }),
          );
          if (selectedItem?.id === item.id) setSelectedItem(null);
        }
      })
      .finally(() => setCancellingId(null));
  };

  const handleTimelineScroll = () => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const bandTop = Math.floor(scroller.scrollTop / 240) * 240;
    const nextHeight = scroller.clientHeight || 900;
    setViewportBand((prev) =>
      prev.scrollTopPx === bandTop && prev.heightPx === nextHeight
        ? prev
        : { scrollTopPx: bandTop, heightPx: nextHeight },
    );
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distanceFromBottom < 720) {
      setHorizonHours(effectiveHorizonHours + zoom.extendHours);
    }
  };

  const scrollToNow = () => {
    scrollContainerRef.current?.scrollTo({ top: nowScrollTop, behavior: "smooth" });
  };

  const suggestedScopeTokens = [
    "scope:global",
    ...bots.map((bot) => `scope:${bot.handle}`),
    ...rooms.filter((r) => !r.archived).map((room) => `scope:#${room.slug}`),
    "scope:thread",
  ];
  const suggestedTypeTokens = [
    "type:queued",
    "type:timer",
    "type:heartbeat",
    "type:webhook",
    "type:scheduled",
  ];
  const suggestedUrgencyTokens = ["urgency:interrupt", "urgency:when_idle", "urgency:silent"];

  return (
    <div
      {...setting("scheduled-tasks")}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* Pinned top controls: never changes viewport box height on zoom */}
      <div className="shrink-0 space-y-2.5 border-b border-border/70 bg-background/95 px-5 py-3 backdrop-blur-xs">
        <SettingsScopeSentence />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-semibold text-foreground">
              <T>Event queue</T>
            </h1>
            <BotInfoTooltip
              ariaLabel={gt("Event queue filters")}
              text={gt(
                "Filter with scope:, type:, urgency:, or source: tokens. Scroll down to browse further ahead, or zoom to adjust time resolution.",
              )}
            />
          </div>

          {/* Zoom resolution primitive + Now + Automations */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label={gt("Timeline zoom")}
              className="inline-flex items-center rounded-lg border border-border/70 bg-muted/35 p-0.5"
            >
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt("Zoom out")}
                disabled={zoomIndex >= EVENT_QUEUE_ZOOM_LEVELS.length - 1}
                onClick={() => stepZoom(1)}
              >
                <ZoomOutIcon className="size-3.5" />
              </Button>
              {EVENT_QUEUE_ZOOM_LEVELS.map((level) => {
                const active = level.id === zoom.id;
                return (
                  <button
                    key={level.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => changeZoomTo(level.id)}
                    className={cn(
                      "rounded-md px-2 py-0.5 font-mono text-2xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                      active
                        ? "bg-background font-semibold text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {level.label}
                  </button>
                );
              })}
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt("Zoom in")}
                disabled={zoomIndex <= 0}
                onClick={() => stepZoom(-1)}
              >
                <ZoomInIcon className="size-3.5" />
              </Button>
            </div>

            <Button type="button" size="xs" variant="outline" onClick={scrollToNow}>
              <T>Now</T>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setAutomationsOpen(true)}
            >
              <CalendarClockIcon className="mr-1 size-3.5" />
              <T>Automations</T>
              {scheduledTasks.length > 0 ? (
                <span className="ml-1 rounded-full bg-muted px-1.5 font-mono text-3xs text-muted-foreground">
                  {scheduledTasks.length}
                </span>
              ) : null}
            </Button>
          </div>
        </div>

        {/* Single GitHub/Linear-style DSL filter combo bar */}
        <div className="flex items-center gap-1.5 rounded-xl border border-input bg-card/70 px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-ring/50 focus-within:ring-inset">
          <FilterIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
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
                  className="rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
            <input
              aria-label={gt("Filter event queue")}
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === "Tab") && filterInput.trim()) {
                  e.preventDefault();
                  addFilterToken(filterInput);
                } else if (e.key === "Backspace" && !filterInput && filterTokens.length > 0) {
                  setFilterTokens((prev) => prev.slice(0, -1));
                }
              }}
              placeholder={
                filterTokens.length === 0
                  ? gt("Filter: scope:ops type:heartbeat urgency:interrupt…")
                  : gt("Add filter…")
              }
              className="h-6 min-w-36 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>

          {filterTokens.length > 0 || filterInput.trim() ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost"
              aria-label={gt("Clear filters")}
              onClick={() => {
                setFilterTokens([]);
                setFilterInput("");
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}

          <Popover open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
            <PopoverTrigger
              render={
                <Button type="button" size="xs" variant="ghost">
                  <T>Filters</T>
                </Button>
              }
            />
            <PopoverPopup side="bottom" align="end" sideOffset={6} padding="none">
              <div className="w-72 space-y-2.5 p-2.5 text-xs">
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
                    <button
                      type="button"
                      onClick={() => {
                        addFilterToken("source:unnamed");
                        setFilterMenuOpen(false);
                      }}
                      className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs text-foreground transition-colors hover:bg-accent"
                    >
                      source:unnamed
                    </button>
                  </div>
                </div>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>

      {/* Fixed "Now" status strip above scroll viewport so scrollTop maps 1:1 to canvas pixels */}
      <div className="flex shrink-0 items-center gap-2 border-b border-primary/40 bg-background/95 px-4 py-1 text-2xs font-medium text-primary backdrop-blur-xs">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
        <span>
          <T>Now</T>
        </span>
        <span className="font-mono text-muted-foreground tabular-nums">
          {new Date(nowMs).toLocaleTimeString(undefined, {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
        <span className="ml-auto font-mono text-3xs text-muted-foreground">
          {gt("{hours}h window · {resolution} grid", {
            hours: effectiveHorizonHours,
            resolution: zoom.label,
          })}
        </span>
      </div>

      {/* Full-height Infinite-Scroll Real-Time Timeline Viewport */}
      <div
        ref={scrollContainerRef}
        onScroll={handleTimelineScroll}
        className="scrollbar-gutter-both relative min-h-0 flex-1 overflow-y-auto bg-muted/15"
      >
        {/* Continuous virtual time canvas */}
        <div className="relative flex" style={{ height: totalCanvasHeight }}>
          {/* Left time ruler column */}
          <div className="relative w-24 shrink-0 border-r border-border/60 bg-background/50 select-none">
            {/* Live Now pill marker on left ruler */}
            <div
              style={{ top: nowOffsetPx }}
              className="pointer-events-none absolute inset-x-0 z-10 -translate-y-1/2 pr-2 text-right"
            >
              <span className="inline-flex items-center rounded bg-primary px-1.5 py-0.5 font-mono text-3xs font-semibold text-primary-foreground">
                <T>Now</T>
              </span>
            </div>
            {rulerTicks.map((tick) => (
              <div
                key={tick.key}
                style={{ top: tick.offsetPx }}
                className="pointer-events-none absolute inset-x-0 -translate-y-1/2 pr-2.5 text-right"
              >
                {tick.dayLabel ? (
                  <div className="mb-0.5 text-3xs font-semibold tracking-wide text-primary uppercase">
                    {tick.dayLabel}
                  </div>
                ) : null}
                <span
                  className={cn(
                    "font-mono tabular-nums",
                    tick.isMajor
                      ? "text-2xs font-medium text-muted-foreground"
                      : "text-3xs text-muted-foreground/55",
                  )}
                >
                  {tick.label}
                </span>
              </div>
            ))}
          </div>

          {/* Right event track */}
          <div className="relative min-w-0 flex-1">
            {/* Subtle dimmed region for the past buffer above Now */}
            <div
              aria-hidden="true"
              style={{ height: nowOffsetPx }}
              className="pointer-events-none absolute inset-x-0 top-0 bg-muted/25"
            />
            {/* Live Now horizontal guide */}
            <div
              aria-hidden="true"
              style={{ top: nowOffsetPx }}
              className="pointer-events-none absolute inset-x-0 z-10 border-t border-primary/70"
            />

            {filteredItems.length === 0 ? (
              <div className="pointer-events-none sticky top-14 z-10 mx-auto mt-8 w-fit rounded-lg border border-border/60 bg-background/85 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-xs">
                <T>No matching events in this window</T>
              </div>
            ) : null}

            {/* Horizontal gridlines + day boundary highlights */}
            {rulerTicks.map((tick) => (
              <div
                key={`line:${tick.key}`}
                style={{ top: tick.offsetPx }}
                className={cn(
                  "pointer-events-none absolute inset-x-0 border-t",
                  tick.dayLabel
                    ? "border-primary/40"
                    : tick.isMajor
                      ? "border-border/55"
                      : "border-border/25 border-dashed",
                )}
              />
            ))}

            {/* Placed timeline events & compact heartbeat strips */}
            {placedRows.map((row) => {
              if (row.kind === "compact_cluster") {
                // Single-line compact row (strictly h-6 = 24px, never wraps) matching
                // TIMELINE_COMPACT_ROW_HEIGHT_PX so collision geometry stays exact.
                const first = row.items[0]!;
                const allSameSource =
                  row.items.length > 1 &&
                  row.items.every(
                    (it) => it.sourceId === first.sourceId && it.scopeLabel === first.scopeLabel,
                  );
                const sameSourceTotal = row.items.reduce(
                  (sum, it) => sum + (it.occurrenceCount ?? 1),
                  0,
                );
                const visibleChips = allSameSource ? [first] : row.items.slice(0, 2);
                const hiddenCount = allSameSource ? 0 : row.items.length - visibleChips.length;
                return (
                  <div
                    key={row.key}
                    style={{ top: row.topPx }}
                    className="absolute inset-x-3 z-10 flex h-6 items-center gap-1.5"
                  >
                    <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden">
                      {visibleChips.map((item) => {
                        const chipCount = allSameSource
                          ? sameSourceTotal
                          : (item.occurrenceCount ?? 1);
                        const opensPicker =
                          (allSameSource && row.items.length > 1) || chipCount > 1;
                        return (
                          <Tooltip key={item.id}>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  onClick={() =>
                                    opensPicker
                                      ? setSelectedGroup(
                                          expandTimelineGroupItems(
                                            allSameSource ? row.items : [item],
                                          ),
                                        )
                                      : setSelectedItem(item)
                                  }
                                  className="inline-flex h-6 min-w-0 max-w-48 shrink items-center gap-1.5 rounded-full border border-border/70 bg-card/95 px-2 text-2xs text-foreground shadow-2xs transition-colors hover:border-foreground/30 hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                                >
                                  <QueueEventIcon
                                    iconName={item.iconName}
                                    className="size-3 shrink-0 text-info"
                                  />
                                  <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                                    {new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                  {chipCount > 1 ? (
                                    <span className="shrink-0 rounded bg-muted px-1 font-mono text-3xs text-foreground/85">
                                      {chipCount}×
                                    </span>
                                  ) : null}
                                  <span className="min-w-0 truncate text-3xs text-muted-foreground">
                                    {item.scopeLabel}
                                  </span>
                                  <UrgencyIcon
                                    urgency={item.urgency}
                                    className="size-2.5 shrink-0"
                                  />
                                </button>
                              }
                            />
                            <TooltipPopup side="top">{item.contentSummary}</TooltipPopup>
                          </Tooltip>
                        );
                      })}
                    </div>
                    {hiddenCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => setSelectedGroup(expandTimelineGroupItems(row.items))}
                        className="inline-flex h-6 shrink-0 items-center rounded-full border border-border/60 bg-muted/60 px-2 font-mono text-3xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      >
                        +{hiddenCount}
                      </button>
                    ) : null}
                  </div>
                );
              }

              const rowItems = row.kind === "event_group" ? row.items : [row.item];
              const item =
                row.kind === "event_group"
                  ? (row.items.find((entry) => !entry.compact) ?? row.items[0]!)
                  : row.item;
              const totalCount = rowItems.reduce(
                (sum, entry) => sum + (entry.occurrenceCount ?? 1),
                0,
              );
              const groupExtraCount = totalCount - 1;
              const relative = formatRelativeFutureTime(item.fireAtMs, nowMs, m);
              const exactClock = new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
              });

              return (
                <div
                  key={row.key}
                  style={{ top: row.topPx }}
                  className={cn(
                    "absolute inset-x-3 z-20 flex items-center gap-2.5 rounded-xl border border-border/70 bg-card/95 px-3 py-2 shadow-2xs backdrop-blur-xs transition-colors hover:border-foreground/25 hover:bg-accent/35",
                    groupExtraCount > 0 && "ring-1 ring-border/70",
                  )}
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
                      <p className="flex items-center gap-1.5 truncate text-xs font-medium text-foreground">
                        <span className="truncate">{item.contentSummary}</span>
                        {item.occurrenceCount && item.occurrenceCount > 1 ? (
                          <span className="shrink-0 rounded bg-muted px-1 font-mono text-3xs text-foreground/85">
                            {item.occurrenceCount}×
                          </span>
                        ) : null}
                      </p>
                      <div className="mt-0.5 flex flex-nowrap items-center gap-1.5 overflow-hidden whitespace-nowrap text-3xs text-muted-foreground">
                        <span className="font-mono tabular-nums">{exactClock}</span>
                        <span>·</span>
                        <span>{relative}</span>
                        <span>·</span>
                        <span className="truncate">{item.scopeLabel}</span>
                      </div>
                    </div>
                  </button>

                  {groupExtraCount > 0 ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setSelectedGroup(expandTimelineGroupItems(rowItems))}
                    >
                      {gt("+{count} more", { count: groupExtraCount })}
                    </Button>
                  ) : null}

                  <UrgencyIcon urgency={item.urgency} />

                  {/* Source jump link: named source shows name + arrow; unnamed source shows icon-only arrow; ephemeral shows dashed icon */}
                  {item.sourceId ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size={item.sourceName ? "xs" : "icon-micro"}
                            variant="ghost"
                            aria-label={
                              item.sourceName
                                ? gt("Open source {name}", { name: item.sourceName })
                                : gt("Open event source")
                            }
                            onClick={() => jumpToSource(item.sourceId!)}
                          >
                            {item.sourceName ? (
                              <span className="max-w-28 truncate text-2xs">{item.sourceName}</span>
                            ) : null}
                            <ArrowUpRightIcon
                              className={cn("size-3", item.sourceName && "ml-0.5")}
                            />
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

      {/* Scheduled Automations Dialog (keeps main Event Queue 100% full-height) */}
      <Dialog
        open={isAutomationsDialogOpen}
        onOpenChange={(open) => {
          setAutomationsOpen(open);
          if (!open && target.taskId !== undefined) {
            void navigate({
              to: "/settings/scheduled-tasks",
              search: (prev) => {
                const { taskId: _removed, ...rest } = prev;
                return rest;
              },
              replace: true,
            });
          }
        }}
      >
        <DialogPopup className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              <T>Scheduled automations</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="max-h-[70vh] overflow-y-auto">
              <ScheduledTasksSettings
                {...(target.environmentId !== undefined
                  ? { environmentId: target.environmentId }
                  : {})}
                taskId={target.taskId}
              />
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      {/* Timestamp-Anchored Stack Picker Dialog for Overlapping Events */}
      <Dialog
        open={selectedGroup !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedGroup(null);
        }}
      >
        <DialogPopup className="max-w-md">
          {selectedGroup ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {gt("{count} events near {time}", {
                    count: selectedGroup.length,
                    time: new Date(selectedGroup[0]!.fireAtMs).toLocaleTimeString(undefined, {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  })}
                </DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto">
                  {selectedGroup.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedGroup(null);
                          setSelectedItem(item);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl border border-border/70 bg-card/80 px-3 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      >
                        <span
                          aria-hidden="true"
                          className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60"
                        >
                          <QueueEventIcon iconName={item.iconName} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-foreground">
                            {item.contentSummary}
                          </p>
                          <p className="truncate text-3xs text-muted-foreground">
                            {new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                            {" · "}
                            {item.scopeLabel}
                          </p>
                        </div>
                        <UrgencyIcon urgency={item.urgency} />
                      </button>
                    </li>
                  ))}
                </ul>
              </DialogPanel>
              <DialogFooter>
                <Button type="button" size="sm" onClick={() => setSelectedGroup(null)}>
                  <T>Close</T>
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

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
                    <span className="truncate font-mono text-sm">{selectedItem.title}</span>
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
                    {selectedItem.sourceId ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => jumpToSource(selectedItem.sourceId!)}
                      >
                        <span>{selectedItem.sourceName ?? gt("Unnamed source")}</span>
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
                      setAutomationsOpen(true);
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
    </div>
  );
}
