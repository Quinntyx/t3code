import { useAtomValue } from "@effect/atom-react";
import {
  type Bot,
  type BotRoom,
  type EnvironmentId,
  type EventSource,
  type EventSourceId,
  type StreamEvent,
  type StreamEventId,
  streamEventCapabilities,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CircleDashedIcon,
  CopyIcon,
  FilterIcon,
  MonitorIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { createElement, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useAllEnvironmentsBots, useAllEnvironmentsEvents } from "../../state/bots";
import { useThreadShell } from "../../state/entities";
import { useOpenEnvironmentThread } from "../../state/linkedThreadView";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  applyTimelineWheelZoom,
  buildTimelineRulerTicks,
  computeZoomTargetScrollTop,
  defaultEventSourceIconName,
  EVENT_QUEUE_ZOOM_PRESETS,
  type EventQueueTimelineItem,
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
  planContinuousTimelineZoom,
  resolveTimelineRuleScale,
  summarizeEventContent,
  TIMELINE_DEFAULT_PIXELS_PER_HOUR,
  TIMELINE_MAX_PIXELS_PER_HOUR,
  TIMELINE_MIN_PIXELS_PER_HOUR,
  TIMELINE_PAST_BUFFER_HOURS,
  TIMELINE_TOP_PADDING_PX,
  timelineSlotDurationsMs,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { BotInfoTooltip } from "../bots/BotInfoTooltip";
import { BotAvatar } from "../bots/BotRightPanel";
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
import {
  EventEditDialog,
  EventScheduleDialog,
  type EventScheduleCopy,
} from "./EventScheduleDialog";
import { EventUrgencyBadge } from "../EventUrgencyBadge";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeSentence } from "./SettingsScopeSentence";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

/** Cancel permission is granted per environment, so every listed machine gets its own answer. */
const cancelEventPermissionsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const permissions = new Map<EnvironmentId, boolean>();
    const environmentIds = key === "" ? [] : (key.split("\n") as EnvironmentId[]);
    for (const environmentId of environmentIds) {
      permissions.set(
        environmentId,
        get(serverEnvironment.cancelEvent.permissionAtom(environmentId)),
      );
    }
    return permissions;
  }).pipe(Atom.withLabel(`web-cancel-event-permissions:${key}`)),
);

/** Edit permission is granted per environment, same as cancel. */
const editEventPermissionsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const permissions = new Map<EnvironmentId, boolean>();
    const environmentIds = key === "" ? [] : (key.split("\n") as EnvironmentId[]);
    for (const environmentId of environmentIds) {
      permissions.set(
        environmentId,
        get(serverEnvironment.editEvent.permissionAtom(environmentId)),
      );
    }
    return permissions;
  }).pipe(Atom.withLabel(`web-edit-event-permissions:${key}`)),
);

const FALSE_ATOM = Atom.make(false);

/** Connected machines reuse ids, so bots, rooms, and sources are looked up per machine. */
function envEntityKey(environmentId: EnvironmentId, id: string): string {
  return `${environmentId}\0${id}`;
}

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

/**
 * Full-height zoomable real-time Event Queue with infinite forward scroll over time,
 * a single DSL filter combo bar, generous hour spacing, and click-to-inspect detail cards.
 */
export function EventQueueSettingsPanel(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly eventId?: StreamEventId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const { scope, environments, connectedEnvironments } = useSettingsScope();
  const scopedEnvironmentIds =
    scope.environmentIds.length > 0
      ? scope.environmentIds
      : connectedEnvironments.map((entry) => entry.environmentId);
  const environmentIds = (
    target.environmentId !== undefined ? [target.environmentId] : scopedEnvironmentIds
  ).filter((environmentId, index, all) => all.indexOf(environmentId) === index);
  const showMachine = environmentIds.length > 1;
  const activeEnvironmentId = environmentIds[0] ?? null;

  const botEntries = useAllEnvironmentsBots(environmentIds);
  const eventEntries = useAllEnvironmentsEvents(environmentIds);
  const bots = botEntries.flatMap((entry) => entry.bots);
  const rooms = botEntries.flatMap((entry) => entry.rooms);

  const machineLabel = (environmentId: EnvironmentId | null | undefined): string | null => {
    if (!showMachine || !environmentId) return null;
    const entry = environments.find((candidate) => candidate.environmentId === environmentId);
    return entry ? settingsScopeEnvironmentLabel(entry, environments) : null;
  };
  const cancelEvent = useAtomCommand(serverEnvironment.cancelEvent);
  const editEvent = useAtomCommand(serverEnvironment.editEvent);
  const canEmitEvents = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.emitEvent.permissionAtom(activeEnvironmentId)
      : FALSE_ATOM,
  );
  const canEditEventPermissions = useAtomValue(
    editEventPermissionsAtom(environmentIdsKey(environmentIds)),
  );
  const canCancelEventsByEnvironment = useAtomValue(
    cancelEventPermissionsAtom(environmentIdsKey(environmentIds)),
  );

  const [filterTokens, setFilterTokens] = useState<ReadonlyArray<string>>([]);
  const [filterInput, setFilterInput] = useState("");
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [manualSelectedItem, setManualSelectedItem] = useState<EventQueueTimelineItem | null>(null);
  const [dismissedTargetEventId, setDismissedTargetEventId] = useState<StreamEventId | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<ReadonlyArray<EventQueueTimelineItem> | null>(
    null,
  );
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState<EventScheduleCopy | null>(null);
  const [editingItem, setEditingItem] = useState<EventQueueTimelineItem | null>(null);

  const [originNowMs] = useState<number>(() => nowMs);
  const [pixelsPerHour, setPixelsPerHour] = useState<number>(TIMELINE_DEFAULT_PIXELS_PER_HOUR);
  const [horizonHours, setHorizonHours] = useState<number>(48);
  const [viewportBand, setViewportBand] = useState<{
    readonly scrollTopPx: number;
    readonly heightPx: number;
  }>(() => ({
    scrollTopPx:
      Math.floor((TIMELINE_PAST_BUFFER_HOURS * TIMELINE_DEFAULT_PIXELS_PER_HOUR) / 240) * 240,
    heightPx: 900,
  }));
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const didInitScrollRef = useRef(false);
  const renderedPixelsPerHourRef = useRef<number>(TIMELINE_DEFAULT_PIXELS_PER_HOUR);
  const targetPixelsPerHourRef = useRef<number>(TIMELINE_DEFAULT_PIXELS_PER_HOUR);
  const pendingAnchorMsRef = useRef<number | null>(null);
  const pendingAnchorViewportYRef = useRef<number | null>(null);

  const ruleScale = resolveTimelineRuleScale(pixelsPerHour);
  const effectiveHorizonHours = Math.max(horizonHours, ruleScale.extendHours);
  const timelineStartMs = originNowMs - TIMELINE_PAST_BUFFER_HOURS * 3_600_000;
  const timelineEndMs = originNowMs + effectiveHorizonHours * 3_600_000;
  const nowOffsetPx =
    TIMELINE_TOP_PADDING_PX + Math.round(((nowMs - timelineStartMs) / 3_600_000) * pixelsPerHour);
  const nowScrollTop = Math.max(0, nowOffsetPx - TIMELINE_TOP_PADDING_PX);

  // Bounded visible time window (with +/- 1200px overscan) so infinite scroll stays fast and
  // never truncates occurrences or ruler ticks even at 1m zoom or weeks ahead.
  const OVERSCAN_PX = 1200;
  const windowStartPx = Math.max(
    0,
    viewportBand.scrollTopPx - OVERSCAN_PX - TIMELINE_TOP_PADDING_PX,
  );
  const windowEndPx = Math.max(
    viewportBand.heightPx + OVERSCAN_PX,
    viewportBand.scrollTopPx + viewportBand.heightPx + OVERSCAN_PX - TIMELINE_TOP_PADDING_PX,
  );
  const windowStartMs = timelineStartMs + Math.floor((windowStartPx / pixelsPerHour) * 3_600_000);
  const windowEndMs = Math.min(
    timelineEndMs,
    timelineStartMs + Math.ceil((windowEndPx / pixelsPerHour) * 3_600_000),
  );

  const zoomToPixelsPerHour = (nextPx: number) => {
    const scroller = scrollContainerRef.current;
    const clientHeight = scroller?.clientHeight ?? viewportBand.heightPx;
    const planned = planContinuousTimelineZoom(
      {
        renderedPixelsPerHour: renderedPixelsPerHourRef.current,
        targetPixelsPerHour: targetPixelsPerHourRef.current,
        pendingAnchorMs: pendingAnchorMsRef.current,
        pendingAnchorViewportY: pendingAnchorViewportYRef.current,
      },
      nextPx,
      scroller?.scrollTop ?? nowScrollTop,
      clientHeight,
      clientHeight / 2,
      timelineStartMs,
      originNowMs,
    );
    if (!planned) return;
    targetPixelsPerHourRef.current = planned.nextState.targetPixelsPerHour;
    pendingAnchorMsRef.current = planned.nextState.pendingAnchorMs;
    pendingAnchorViewportYRef.current = planned.nextState.pendingAnchorViewportY;
    setHorizonHours((prev) => Math.max(prev, planned.requiredHorizonHours));
    setPixelsPerHour(planned.nextPixelsPerHour);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the timeline at Now on initial mount and preserves cursor-anchored time across smooth zoom
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    if (!didInitScrollRef.current) {
      didInitScrollRef.current = true;
      scroller.scrollTop = nowScrollTop;
      renderedPixelsPerHourRef.current = pixelsPerHour;
      targetPixelsPerHourRef.current = pixelsPerHour;
      pendingAnchorMsRef.current = null;
      pendingAnchorViewportYRef.current = null;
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
    const anchorViewportY = pendingAnchorViewportYRef.current ?? scroller.clientHeight / 2;
    renderedPixelsPerHourRef.current = pixelsPerHour;
    targetPixelsPerHourRef.current = pixelsPerHour;
    pendingAnchorMsRef.current = null;
    pendingAnchorViewportYRef.current = null;
    if (anchorMs === null) return;
    const nextScrollTop = computeZoomTargetScrollTop(
      anchorMs,
      timelineStartMs,
      pixelsPerHour,
      anchorViewportY,
    );
    scroller.scrollTop = nextScrollTop;
    const bandTop = Math.floor(nextScrollTop / 240) * 240;
    setViewportBand((prev) =>
      prev.scrollTopPx === bandTop && prev.heightPx === (scroller.clientHeight || prev.heightPx)
        ? prev
        : { scrollTopPx: bandTop, heightPx: scroller.clientHeight || prev.heightPx },
    );
  }, [pixelsPerHour, timelineStartMs, nowScrollTop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a non-passive DOM wheel listener for smooth cursor-anchored Ctrl/Cmd + scroll zoom
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const rect = scroller.getBoundingClientRect();
      const anchorViewportY = Math.max(
        0,
        Math.min(scroller.clientHeight, event.clientY - rect.top),
      );
      const nextPx = applyTimelineWheelZoom(targetPixelsPerHourRef.current, event.deltaY);
      const planned = planContinuousTimelineZoom(
        {
          renderedPixelsPerHour: renderedPixelsPerHourRef.current,
          targetPixelsPerHour: targetPixelsPerHourRef.current,
          pendingAnchorMs: pendingAnchorMsRef.current,
          pendingAnchorViewportY: pendingAnchorViewportYRef.current,
        },
        nextPx,
        scroller.scrollTop,
        scroller.clientHeight,
        anchorViewportY,
        timelineStartMs,
        originNowMs,
      );
      if (!planned) return;
      targetPixelsPerHourRef.current = planned.nextState.targetPixelsPerHour;
      pendingAnchorMsRef.current = planned.nextState.pendingAnchorMs;
      pendingAnchorViewportYRef.current = planned.nextState.pendingAnchorViewportY;
      setHorizonHours((prev) => Math.max(prev, planned.requiredHorizonHours));
      setPixelsPerHour(planned.nextPixelsPerHour);
    };
    scroller.addEventListener("wheel", handleWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", handleWheel);
  }, [timelineStartMs, originNowMs]);

  const botsByEnvKey = new Map<string, Bot>();
  const roomsByEnvKey = new Map<string, BotRoom>();
  const sourcesByEnvKey = new Map<string, EventSource>();
  for (const entry of botEntries) {
    for (const bot of entry.bots) botsByEnvKey.set(envEntityKey(entry.environmentId, bot.id), bot);
    for (const room of entry.rooms) {
      roomsByEnvKey.set(envEntityKey(entry.environmentId, room.id), room);
    }
  }
  for (const entry of eventEntries) {
    for (const source of entry.sources) {
      sourcesByEnvKey.set(envEntityKey(entry.environmentId, source.id), source);
    }
  }

  const botInEnvironment = (
    environmentId: EnvironmentId | null | undefined,
    botId: string | null | undefined,
  ): Bot | null =>
    environmentId && botId ? (botsByEnvKey.get(envEntityKey(environmentId, botId)) ?? null) : null;
  const roomInEnvironment = (
    environmentId: EnvironmentId | null | undefined,
    roomId: string | null | undefined,
  ): BotRoom | null =>
    environmentId && roomId
      ? (roomsByEnvKey.get(envEntityKey(environmentId, roomId)) ?? null)
      : null;
  const sourceInEnvironment = (
    environmentId: EnvironmentId | null | undefined,
    sourceId: string | null | undefined,
  ): EventSource | null =>
    environmentId && sourceId
      ? (sourcesByEnvKey.get(envEntityKey(environmentId, sourceId)) ?? null)
      : null;
  const sourceListeners = (environmentId: EnvironmentId | undefined, sourceId: EventSourceId) =>
    eventEntries
      .filter((entry) => entry.environmentId === environmentId)
      .flatMap((entry) => entry.listeners)
      .filter((listener) => listener.enabled && listener.sourceId === sourceId);

  const ephemeralProvenance = (item: EventQueueTimelineItem): string | null => {
    if (item.sourceId !== undefined) return null;
    const parts: string[] = [];
    if (item.createdByBotId) {
      const bot = botInEnvironment(
        item.createdByEnvironmentId ?? item.environmentId,
        item.createdByBotId,
      );
      parts.push(
        bot
          ? gt("From @{handle}", { handle: bot.handle })
          : gt("From bot {id}", { id: item.createdByBotId.slice(0, 8) }),
      );
    }
    if (item.createdByThreadId) {
      parts.push(gt("From thread {id}", { id: item.createdByThreadId.slice(0, 8) }));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const inferSourceContentSummary = (
    sourceId: EventSourceId,
    fallback: string,
    environmentId: EnvironmentId | undefined,
  ): string => {
    for (const listener of sourceListeners(environmentId, sourceId)) {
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
        return gt("Reflect on recent memory and open notes");
      }
    }
    return fallback;
  };

  const resolveScopeDisplay = (
    scopeKind: "global" | "bot" | "channel" | "thread",
    scopeId: string | null,
    environmentId: EnvironmentId | undefined,
  ): { readonly token: string; readonly label: string } => {
    if (scopeKind === "global") return { token: "global", label: gt("Global") };
    if (scopeKind === "bot") {
      const bot = botInEnvironment(environmentId, scopeId);
      return bot
        ? { token: bot.handle, label: `@${bot.handle}` }
        : { token: "bot", label: gt("Bot") };
    }
    if (scopeKind === "channel") {
      const room = roomInEnvironment(environmentId, scopeId);
      return room
        ? { token: `#${room.slug}`, label: `#${room.slug}` }
        : { token: "channel", label: gt("Channel") };
    }
    return { token: "thread", label: gt("Thread") };
  };

  const buildTimelineItemForEvent = (
    evt: StreamEvent,
    eventEnvironmentId: EnvironmentId,
    fireAtMs: number,
  ): EventQueueTimelineItem => {
    const source = sourceInEnvironment(eventEnvironmentId, evt.sourceId);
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
    const scopeInfo = resolveScopeDisplay(evt.scope.kind, scopeId, eventEnvironmentId);
    const content = summarizeEventContent(evt, sourceLabel);
    const displayTitle = isSourceDerivedEventTitle(evt.title, evt.eventType, sourceLabel)
      ? evt.eventType
      : evt.title.trim();

    return {
      id: `evt:${envEntityKey(eventEnvironmentId, evt.id)}`,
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
      urgency: evt.urgency,
      eventId: evt.id,
      sourceId: evt.sourceId ?? undefined,
      environmentId: eventEnvironmentId,
      createdByThreadId: evt.createdByThreadId ?? null,
      createdByBotId: evt.createdByBotId ?? null,
      createdByEnvironmentId: evt.createdByEnvironmentId ?? null,
      payload: evt.payload,
    };
  };

  const pendingEventKeys = new Set<string>();
  const pausedEventKeys = new Set<string>();
  const eventsByEnvKey = new Map<string, StreamEvent>();
  const rawItems: Array<EventQueueTimelineItem> = [];
  const pausedItems: Array<EventQueueTimelineItem> = [];
  let targetEventItem: EventQueueTimelineItem | null = null;

  for (const entry of eventEntries) {
    for (const evt of entry.upcomingEvents) {
      const eventKey = envEntityKey(entry.environmentId, evt.id);
      pendingEventKeys.add(eventKey);
      if (evt.status === "paused") {
        pausedEventKeys.add(eventKey);
      }
      eventsByEnvKey.set(eventKey, evt);
      const fireAtMs = Date.parse(evt.deliverAt);
      if (!Number.isFinite(fireAtMs)) continue;
      const item = buildTimelineItemForEvent(evt, entry.environmentId, fireAtMs);
      if (
        target.eventId !== undefined &&
        evt.id === target.eventId &&
        (target.environmentId === undefined || entry.environmentId === target.environmentId)
      ) {
        targetEventItem = item;
      }
      if (evt.status === "paused") {
        pausedItems.push(item);
        continue;
      }
      const clampedMs = Math.max(nowMs, fireAtMs);
      if (clampedMs < windowStartMs || clampedMs > windowEndMs) continue;
      rawItems.push(item);
    }
    for (const evt of entry.recentEvents) {
      const eventKey = envEntityKey(entry.environmentId, evt.id);
      if (!eventsByEnvKey.has(eventKey)) {
        eventsByEnvKey.set(eventKey, evt);
      }
      if (
        targetEventItem === null &&
        target.eventId !== undefined &&
        evt.id === target.eventId &&
        (target.environmentId === undefined || entry.environmentId === target.environmentId)
      ) {
        const tsMs = Date.parse(evt.deliveredAt ?? evt.deliverAt);
        targetEventItem = buildTimelineItemForEvent(
          evt,
          entry.environmentId,
          Number.isFinite(tsMs) ? tsMs : nowMs,
        );
      }
    }
  }

  const selectedItem: EventQueueTimelineItem | null =
    manualSelectedItem ??
    (target.eventId !== undefined && dismissedTargetEventId !== target.eventId
      ? targetEventItem
      : null);
  const setSelectedItem = (next: EventQueueTimelineItem | null) => {
    setManualSelectedItem(next);
    if (next === null && target.eventId !== undefined) {
      setDismissedTargetEventId(target.eventId);
    }
  };
  const openEnvironmentThread = useOpenEnvironmentThread(selectedItem?.environmentId ?? null);

  const createdByThreadRef =
    selectedItem?.createdByThreadId &&
    (selectedItem.createdByEnvironmentId ?? selectedItem.environmentId)
      ? {
          environmentId: (selectedItem.createdByEnvironmentId ??
            selectedItem.environmentId) as EnvironmentId,
          threadId: selectedItem.createdByThreadId,
        }
      : null;
  const createdByThreadShell = useThreadShell(createdByThreadRef);
  const createdByBot = botInEnvironment(
    selectedItem?.createdByEnvironmentId ?? selectedItem?.environmentId,
    selectedItem?.createdByBotId,
  );

  // Expand recurring timer sources within the bounded visible time window with schedule-anchored
  // analytical bucketing aligned to the layout slot grid.
  const { fullSlotMs, compactSlotMs } = timelineSlotDurationsMs(pixelsPerHour);
  const compactBucketMs = compactSlotMs;
  const fullBucketMs = fullSlotMs;
  for (const entry of eventEntries) {
    for (const source of entry.sources) {
      if (!source.enabled || !source.nextFireAt) continue;
      const sourceEnvironmentId = entry.environmentId;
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
      const scopeInfo = resolveScopeDisplay(source.scope.kind, scopeId, sourceEnvironmentId);
      const content = inferSourceContentSummary(
        source.id,
        isHeartbeat ? gt("Check inbox and open threads") : eventType,
        sourceEnvironmentId,
      );
      const iconName = defaultEventSourceIconName(source);
      const urgency = source.defaultUrgency;

      for (const occurrence of occurrences) {
        const { fireAtMs, count, stepMs } = occurrence;
        rawItems.push({
          id: `src:${envEntityKey(sourceEnvironmentId, source.id)}:${fireAtMs}`,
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
          environmentId: sourceEnvironmentId,
          ...(count > 1 ? { occurrenceCount: count, occurrenceStepMs: stepMs } : {}),
        });
      }
    }
  }

  const combinedQuery = [...filterTokens, filterInput].join(" ").trim();
  const parsedFilters = parseEventQueueFilterDsl(combinedQuery);
  const filteredItems = rawItems.filter((item) => matchesEventQueueFilterDsl(item, parsedFilters));
  const inferSourceSubscriberHandles = (
    sourceId: EventSourceId,
    environmentId: EnvironmentId | undefined,
  ): ReadonlyArray<string> => {
    const handles: Array<string> = [];
    for (const listener of sourceListeners(environmentId, sourceId)) {
      if (listener.owner.kind === "bot") {
        const handle = botInEnvironment(environmentId, listener.owner.botId)?.handle;
        if (handle && !handles.includes(`@${handle}`)) handles.push(`@${handle}`);
      } else if (listener.owner.kind === "room") {
        const slug = roomInEnvironment(environmentId, listener.owner.roomId)?.slug;
        if (slug && !handles.includes(`#${slug}`)) handles.push(`#${slug}`);
      }
    }
    return handles;
  };

  const formatExactTooltipTime = (tsMs: number): string =>
    new Date(tsMs).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  const rulerTicks = buildTimelineRulerTicks(
    timelineStartMs,
    windowStartMs,
    windowEndMs,
    pixelsPerHour,
    ruleScale.tickMinutes,
    ruleScale.majorTickMinutes,
  );
  const placedRows = layoutTimelineItems(filteredItems, timelineStartMs, pixelsPerHour, nowMs);
  const totalCanvasHeight = Math.max(
    640,
    TIMELINE_TOP_PADDING_PX +
      Math.round((TIMELINE_PAST_BUFFER_HOURS + effectiveHorizonHours) * pixelsPerHour) +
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
    const machine = selectedItem?.environmentId;
    setSelectedItem(null);
    void navigate({
      to: "/settings/event-sources",
      search: (prev) => ({
        ...prev,
        sourceId,
        ...(machine ? { machine } : {}),
      }),
    });
  };

  const handleCancelQueuedEvent = (item: EventQueueTimelineItem) => {
    const eventEnvironmentId = item.environmentId ?? activeEnvironmentId;
    if (!eventEnvironmentId || !item.eventId) return;
    setCancellingId(item.id);
    void cancelEvent({
      environmentId: eventEnvironmentId,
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

  const selectedStreamEvent =
    selectedItem?.eventId && selectedItem.environmentId
      ? (eventsByEnvKey.get(envEntityKey(selectedItem.environmentId, selectedItem.eventId)) ?? null)
      : null;
  const selectedEventCaps =
    selectedStreamEvent !== null
      ? streamEventCapabilities(selectedStreamEvent)
      : selectedItem !== null
        ? streamEventCapabilities({ eventType: selectedItem.subtitle })
        : null;

  const canEditSelectedEvent =
    selectedItem?.environmentId !== undefined &&
    selectedItem.environmentId !== null &&
    canEditEventPermissions.get(selectedItem.environmentId) === true &&
    selectedEventCaps?.canEdit !== false;
  const canCancelSelectedEvent =
    selectedItem?.environmentId !== undefined &&
    selectedItem.environmentId !== null &&
    canCancelEventsByEnvironment.get(selectedItem.environmentId) === true &&
    selectedEventCaps?.canCancel !== false;

  const handlePullForward = (item: EventQueueTimelineItem) => {
    const eventEnvironmentId = item.environmentId ?? activeEnvironmentId;
    if (!eventEnvironmentId || !item.eventId) return;
    setCancellingId(item.id);
    void editEvent({
      environmentId: eventEnvironmentId,
      input: { eventId: item.eventId, pullForward: true },
    })
      .then((result) => {
        if (unwrapBotCommandResult(result, gt("Could not deliver event"), m) !== null) {
          toastManager.add(stackedThreadToast({ type: "success", title: gt("Event delivered") }));
          if (selectedItem?.id === item.id) setSelectedItem(null);
        }
      })
      .finally(() => setCancellingId(null));
  };

  const handleSetPaused = (item: EventQueueTimelineItem, paused: boolean) => {
    const eventEnvironmentId = item.environmentId ?? activeEnvironmentId;
    if (!eventEnvironmentId || !item.eventId) return;
    setCancellingId(item.id);
    void editEvent({
      environmentId: eventEnvironmentId,
      input: { eventId: item.eventId, paused },
    })
      .then((result) => {
        if (
          unwrapBotCommandResult(
            result,
            paused ? gt("Could not pause event") : gt("Could not resume event"),
            m,
          ) !== null
        ) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: paused ? gt("Event paused") : gt("Event resumed"),
            }),
          );
          if (selectedItem?.id === item.id) setSelectedItem(null);
        }
      })
      .finally(() => setCancellingId(null));
  };

  const selectedEventIsPaused =
    selectedItem?.eventId !== undefined &&
    selectedItem.environmentId !== undefined &&
    selectedItem.environmentId !== null &&
    pausedEventKeys.has(envEntityKey(selectedItem.environmentId, selectedItem.eventId));

  const editingItemEvent = (() => {
    if (!editingItem?.eventId) return null;
    const environmentId = editingItem.environmentId;
    const source = eventEntries.find((entry) => entry.environmentId === environmentId);
    const event = source?.upcomingEvents.find((candidate) => candidate.id === editingItem.eventId);
    return event ?? null;
  })();

  const scheduleCopyOf = (item: EventQueueTimelineItem): EventScheduleCopy => {
    const pairedAction = item.eventId
      ? (eventEntries
          .find((entry) => entry.environmentId === item.environmentId)
          ?.listeners.find(
            (listener) =>
              listener.once &&
              listener.filters.some(
                (filter) => filter.fieldPath === "eventId" && filter.equals === item.eventId,
              ),
          )?.action ?? null)
      : null;
    const originalEvent =
      item.eventId && item.environmentId
        ? (eventsByEnvKey.get(envEntityKey(item.environmentId, item.eventId)) ?? null)
        : null;
    return {
      ...(item.eventId ? { eventId: item.eventId } : {}),
      ...(item.environmentId ? { environmentId: item.environmentId } : {}),
      eventType: item.subtitle,
      title: item.title,
      urgency: item.urgency,
      scopeKind: item.scopeKind,
      scopeId: item.scopeId,
      ...(originalEvent?.scope.kind === "thread" && originalEvent.scope.environmentId !== undefined
        ? { scopeEnvironmentId: originalEvent.scope.environmentId }
        : {}),
      payload: item.payload,
      oneShotAction: pairedAction,
    };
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
      setHorizonHours(effectiveHorizonHours + ruleScale.extendHours);
    }
  };

  const scrollToNow = () => {
    scrollContainerRef.current?.scrollTo({ top: nowScrollTop, behavior: "smooth" });
  };

  const suggestedScopeTokens = Array.from(
    new Set([
      "scope:global",
      ...bots.map((bot) => `scope:${bot.handle}`),
      ...rooms.filter((r) => !r.archived).map((room) => `scope:#${room.slug}`),
      "scope:thread",
    ]),
  );
  const suggestedTypeTokens = ["type:queued", "type:timer", "type:heartbeat", "type:webhook"];
  const suggestedUrgencyTokens = ["urgency:5", "urgency:4", "urgency:3", "urgency:2", "urgency:1"];

  return (
    <div
      {...setting("event-queue")}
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

          {/* Zoom resolution primitive + Now + Schedule event */}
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
                disabled={pixelsPerHour <= TIMELINE_MIN_PIXELS_PER_HOUR + 0.1}
                onClick={() => zoomToPixelsPerHour(pixelsPerHour * 0.72)}
              >
                <ZoomOutIcon className="size-3.5" />
              </Button>
              {EVENT_QUEUE_ZOOM_PRESETS.map((preset) => {
                const active = Math.abs(pixelsPerHour - preset.pixelsPerHour) <= 6;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => zoomToPixelsPerHour(preset.pixelsPerHour)}
                    className={cn(
                      "rounded-md px-2 py-0.5 font-mono text-2xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                      active
                        ? "bg-background font-semibold text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {preset.label}
                  </button>
                );
              })}
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt("Zoom in")}
                disabled={pixelsPerHour >= TIMELINE_MAX_PIXELS_PER_HOUR - 0.1}
                onClick={() => zoomToPixelsPerHour(pixelsPerHour * 1.38)}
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
              disabled={activeEnvironmentId === null || !canEmitEvents}
              onClick={() => {
                setCloneSource(null);
                setScheduleDialogOpen(true);
              }}
            >
              <PlusIcon className="mr-1 size-3.5" />
              <T>Schedule event</T>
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
                  ? gt("Filter: scope:ops type:heartbeat urgency:4…")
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
                  </div>
                </div>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>

      {pausedItems.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/70 bg-muted/35 px-4 py-1.5 text-2xs">
          <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
            <PauseIcon aria-hidden="true" className="size-3" />
            <T>Paused</T>
          </span>
          {pausedItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSelectedItem(item)}
              className="inline-flex max-w-60 items-center gap-1.5 rounded-md border border-border/80 bg-background/80 px-2 py-0.5 text-2xs text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
            >
              <span className="truncate">
                {item.title !== item.subtitle ? item.title : (item.sourceName ?? item.title)}
              </span>
              <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                {item.scopeLabel}
              </span>
            </button>
          ))}
        </div>
      ) : null}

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
        <span className="ml-auto flex items-center gap-2">
          {showMachine ? (
            <span className="inline-flex items-center gap-1 font-mono text-3xs text-muted-foreground">
              <MonitorIcon aria-hidden="true" className="size-3" />
              {gt("{count} machines", { count: environmentIds.length })}
            </span>
          ) : null}
          <span className="font-mono text-3xs text-muted-foreground tabular-nums">
            {gt("{hours}h window · {resolution} grid", {
              hours: effectiveHorizonHours,
              resolution: ruleScale.label,
            })}
            {Math.abs(pixelsPerHour - TIMELINE_DEFAULT_PIXELS_PER_HOUR) > 4
              ? ` · ${(pixelsPerHour / TIMELINE_DEFAULT_PIXELS_PER_HOUR).toFixed(1)}×`
              : ""}
          </span>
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
            {rulerTicks.map((tick) => {
              const overlapsNow = Math.abs(tick.offsetPx - nowOffsetPx) < 18;
              const showTimeLabel = tick.label !== null && !overlapsNow;
              if (!showTimeLabel && tick.dayLabel === null) {
                return null;
              }
              return (
                <div
                  key={tick.key}
                  style={{
                    top: tick.offsetPx,
                    opacity: tick.isMajor || tick.dayLabel ? 1 : ruleScale.minorRuleOpacity,
                  }}
                  className="pointer-events-none absolute inset-x-0 -translate-y-1/2 pr-2.5 text-right"
                >
                  {tick.dayLabel ? (
                    <div className="mb-0.5 text-3xs font-semibold tracking-wide text-primary uppercase">
                      {tick.dayLabel}
                    </div>
                  ) : null}
                  {showTimeLabel ? (
                    <span
                      className={cn(
                        "font-mono tabular-nums",
                        tick.isMajor
                          ? "text-2xs font-medium text-muted-foreground"
                          : "text-3xs text-muted-foreground/65",
                      )}
                    >
                      {tick.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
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

            {/* Dense zoom-adaptive horizontal rules + day boundary highlights */}
            {rulerTicks.map((tick) => (
              <div
                key={`line:${tick.key}`}
                style={{
                  top: tick.offsetPx,
                  opacity: tick.isMajor || tick.dayLabel ? 1 : ruleScale.minorRuleOpacity,
                }}
                className={cn(
                  "pointer-events-none absolute inset-x-0 border-t",
                  tick.dayLabel
                    ? "border-primary/55"
                    : tick.isMajor
                      ? "border-border/80"
                      : "border-border/45",
                )}
              />
            ))}

            {/* Placed timeline events (side-by-side chips) & ECG heartbeat monitor rules */}
            {placedRows.map((row) => {
              if (row.kind === "heartbeat_rule") {
                const first = row.items[0]!;
                const totalPulses = row.items.reduce(
                  (sum, entry) => sum + (entry.occurrenceCount ?? 1),
                  0,
                );
                const subscribers = first.sourceId
                  ? inferSourceSubscriberHandles(first.sourceId, first.environmentId)
                  : [];
                const subscriberLabel =
                  subscribers.length > 0 ? subscribers.join(", ") : first.scopeLabel;
                const relative = formatRelativeFutureTime(first.fireAtMs, nowMs, m);
                const exactWhen = formatExactTooltipTime(first.fireAtMs);
                const opensPicker = row.items.length > 1 || totalPulses > 1;
                return (
                  <Tooltip key={row.key}>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          style={{ top: row.topPx }}
                          aria-label={
                            first.sourceName
                              ? `${first.sourceName} · ${exactWhen}`
                              : `${first.title} · ${exactWhen}`
                          }
                          onClick={() =>
                            opensPicker
                              ? setSelectedGroup(expandTimelineGroupItems(row.items))
                              : setSelectedItem(first)
                          }
                          className="group/hb absolute inset-x-0 z-10 flex h-4 -translate-y-1/2 cursor-pointer items-center px-2 text-info/60 transition-colors hover:text-info focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                        >
                          <svg aria-hidden="true" className="h-4 w-full" fill="none">
                            <path
                              d="M 0 8 H 14 l 2.5 -4 l 3 7.5 l 3 -10 l 3.5 12.5 l 3 -10 l 2.5 4 H 4000"
                              stroke="currentColor"
                              strokeWidth={1.25}
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              vectorEffect="non-scaling-stroke"
                            />
                          </svg>
                          {totalPulses > 1 ? (
                            <span className="pointer-events-none absolute start-11 rounded bg-background px-1 font-mono text-3xs leading-none tabular-nums opacity-85">
                              {totalPulses}×
                            </span>
                          ) : null}
                          <span className="pointer-events-none absolute end-2 hidden rounded bg-background px-1 font-mono text-3xs leading-none opacity-0 transition-opacity duration-150 group-hover/hb:opacity-80 sm:inline">
                            {subscriberLabel}
                          </span>
                        </button>
                      }
                    />
                    <TooltipPopup side="top">
                      <div className="space-y-0.5 text-2xs">
                        <p className="font-medium text-foreground">
                          {first.sourceName ?? first.title}
                          {totalPulses > 1 ? ` · ${totalPulses}×` : ""}
                        </p>
                        <p className="font-mono text-3xs text-muted-foreground tabular-nums">
                          {exactWhen} · {relative}
                        </p>
                        <p className="text-3xs text-muted-foreground">{subscriberLabel}</p>
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                );
              }

              // Side-by-side horizontal lanes for regular events (up to 4 chips per row; overflow only at 5+)
              const maxVisible = row.items.length > 4 ? 3 : 4;
              const visibleItems = row.items.slice(0, maxVisible);
              const overflowCount = row.items.length - visibleItems.length;

              return (
                <div
                  key={row.key}
                  style={{ top: row.topPx }}
                  className="absolute inset-x-3 z-20 flex h-8 -translate-y-1/2 items-center gap-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {visibleItems.map((item) => {
                      const chipCount = item.occurrenceCount ?? 1;
                      const exactWhen = formatExactTooltipTime(item.fireAtMs);
                      const relative = formatRelativeFutureTime(item.fireAtMs, nowMs, m);
                      const displayText =
                        item.contentSummary !== item.title
                          ? item.contentSummary
                          : item.title || item.subtitle;
                      return (
                        <Tooltip key={item.id}>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() =>
                                  chipCount > 1
                                    ? setSelectedGroup(expandTimelineGroupItems([item]))
                                    : setSelectedItem(item)
                                }
                                className={cn(
                                  "group/chip flex h-8 min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-card/95 px-2.5 text-left shadow-2xs backdrop-blur-xs transition-colors hover:border-foreground/30 hover:bg-accent/55 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                                  visibleItems.length === 1 ? "max-w-lg" : "max-w-sm flex-1",
                                )}
                              >
                                <QueueEventIcon
                                  iconName={item.iconName}
                                  className="size-3.5 shrink-0 text-foreground/80"
                                />
                                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                                  {displayText}
                                </span>
                                {chipCount > 1 ? (
                                  <span className="shrink-0 rounded bg-muted px-1 font-mono text-3xs text-foreground/85 tabular-nums">
                                    {chipCount}×
                                  </span>
                                ) : null}
                                <span className="hidden shrink-0 truncate text-2xs text-muted-foreground sm:inline max-w-28">
                                  {item.scopeLabel}
                                </span>
                                <EventUrgencyBadge urgency={item.urgency} className="shrink-0" />
                              </button>
                            }
                          />
                          <TooltipPopup side="top">
                            <div className="max-w-xs space-y-0.5 text-2xs">
                              <p className="font-mono text-3xs text-muted-foreground tabular-nums">
                                {exactWhen} · {relative}
                              </p>
                              <p className="font-medium text-foreground">{displayText}</p>
                              <p className="text-3xs text-muted-foreground">
                                {item.sourceName ?? gt("Ephemeral event")} · {item.scopeLabel}
                              </p>
                              {machineLabel(item.environmentId) ? (
                                <p className="inline-flex items-center gap-1 text-3xs text-muted-foreground">
                                  <MonitorIcon aria-hidden="true" className="size-3" />
                                  {machineLabel(item.environmentId)}
                                </p>
                              ) : null}
                              {ephemeralProvenance(item) ? (
                                <p className="truncate text-3xs text-muted-foreground">
                                  {ephemeralProvenance(item)}
                                </p>
                              ) : null}
                            </div>
                          </TooltipPopup>
                        </Tooltip>
                      );
                    })}
                  </div>

                  {overflowCount > 0 ? (
                    <button
                      type="button"
                      onClick={() => setSelectedGroup(expandTimelineGroupItems(row.items))}
                      className="inline-flex h-8 shrink-0 items-center rounded-lg border border-border/70 bg-card/95 px-2.5 font-mono text-2xs text-muted-foreground shadow-2xs transition-colors hover:border-foreground/30 hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                    >
                      +{overflowCount}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Clean Flat Stack / Occurrence Picker Dialog */}
      <Dialog
        open={selectedGroup !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedGroup(null);
        }}
      >
        <DialogPopup className="max-w-sm">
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
                <ul className="max-h-[55vh] divide-y divide-border/50 overflow-y-auto -mx-2">
                  {selectedGroup.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedGroup(null);
                          setSelectedItem(item);
                        }}
                        className="flex w-full items-center gap-2.5 px-2 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      >
                        <QueueEventIcon
                          iconName={item.iconName}
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-foreground">
                            {item.contentSummary}
                          </p>
                          <p className="truncate text-3xs text-muted-foreground">
                            {item.sourceName ?? gt("Ephemeral")} · {item.scopeLabel}
                          </p>
                        </div>
                        <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                          {new Date(item.fireAtMs).toLocaleTimeString(undefined, {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                        <EventUrgencyBadge urgency={item.urgency} className="shrink-0" />
                      </button>
                    </li>
                  ))}
                </ul>
              </DialogPanel>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      {/* Clean Minimal Event Detail Dialog */}
      <Dialog
        open={selectedItem !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedItem(null);
        }}
      >
        <DialogPopup className="max-w-sm">
          {selectedItem ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  <span className="flex items-center gap-2">
                    <QueueEventIcon
                      iconName={selectedItem.iconName}
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="truncate">
                      {selectedItem.title !== selectedItem.subtitle
                        ? selectedItem.title
                        : (selectedItem.sourceName ?? selectedItem.title)}
                    </span>
                  </span>
                </DialogTitle>
                <p className="flex items-center gap-2 font-mono text-3xs text-muted-foreground">
                  <span>{selectedItem.subtitle}</span>
                  {selectedEventIsPaused ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-sans text-3xs font-medium text-foreground">
                      <T>Paused</T>
                    </span>
                  ) : null}
                </p>
              </DialogHeader>
              <DialogPanel>
                <div className="space-y-3 text-xs">
                  {selectedItem.contentSummary &&
                  selectedItem.contentSummary !== selectedItem.title &&
                  selectedItem.contentSummary !== selectedItem.subtitle ? (
                    <p className="leading-relaxed whitespace-pre-wrap text-foreground/90">
                      {selectedItem.contentSummary}
                    </p>
                  ) : null}

                  <dl className="divide-y divide-border/50 border-t border-border/50 text-2xs">
                    <div className="flex items-center justify-between gap-3 py-2">
                      <dt className="text-muted-foreground">
                        <T>Scheduled for</T>
                      </dt>
                      <dd className="text-right font-mono text-foreground tabular-nums">
                        {formatExactTooltipTime(selectedItem.fireAtMs)}
                        <span className="ml-1.5 font-sans text-3xs text-muted-foreground">
                          ({formatRelativeFutureTime(selectedItem.fireAtMs, nowMs, m)})
                        </span>
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2">
                      <dt className="text-muted-foreground">
                        <T>Delivery</T>
                      </dt>
                      <dd className="flex items-center gap-1.5 text-foreground">
                        <EventUrgencyBadge urgency={selectedItem.urgency} showLabel />
                        <span className="text-muted-foreground">·</span>
                        <span>{selectedItem.scopeLabel}</span>
                      </dd>
                    </div>
                    {showMachine ? (
                      <div className="flex items-center justify-between gap-3 py-2">
                        <dt className="text-muted-foreground">
                          <T>Machine</T>
                        </dt>
                        <dd className="inline-flex items-center gap-1.5 text-foreground">
                          <MonitorIcon
                            aria-hidden="true"
                            className="size-3 text-muted-foreground"
                          />
                          <span>{machineLabel(selectedItem.environmentId) ?? gt("Unknown")}</span>
                        </dd>
                      </div>
                    ) : null}
                    {selectedItem.createdByThreadId || selectedItem.createdByBotId ? (
                      <div className="flex items-center justify-between gap-3 py-2">
                        <dt className="text-muted-foreground">
                          <T>Created by</T>
                        </dt>
                        <dd className="flex min-w-0 flex-wrap items-center justify-end gap-2">
                          {createdByThreadRef ? (
                            <button
                              type="button"
                              onClick={() => {
                                const targetRef = createdByThreadRef;
                                const title = createdByThreadShell?.title?.trim() || null;
                                setSelectedItem(null);
                                openEnvironmentThread({
                                  environmentId: targetRef.environmentId,
                                  threadId: targetRef.threadId,
                                  title,
                                });
                              }}
                              className="inline-flex max-w-52 items-center gap-1 text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                            >
                              <span className="truncate">
                                {createdByThreadShell?.title?.trim() ||
                                  createdByThreadRef.threadId.slice(0, 8)}
                              </span>
                              <ArrowUpRightIcon className="size-3 shrink-0" />
                            </button>
                          ) : null}
                          {selectedItem.createdByBotId ? (
                            createdByBot ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const botEnvironmentId =
                                    selectedItem.createdByEnvironmentId ??
                                    selectedItem.environmentId;
                                  setSelectedItem(null);
                                  void navigate({
                                    to: "/bots",
                                    search: {
                                      ...(selectedItem.createdByBotId
                                        ? { botId: selectedItem.createdByBotId }
                                        : {}),
                                      ...(botEnvironmentId
                                        ? { environmentId: botEnvironmentId }
                                        : {}),
                                    },
                                  });
                                }}
                                className="inline-flex items-center gap-1.5 text-foreground transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                              >
                                <BotAvatar bot={createdByBot} size="sm" />
                                <span className="truncate">{createdByBot.name}</span>
                              </button>
                            ) : (
                              <span className="font-mono text-2xs text-muted-foreground">
                                {selectedItem.createdByBotId}
                              </span>
                            )
                          ) : null}
                        </dd>
                      </div>
                    ) : null}
                    <div className="flex items-center justify-between gap-3 py-2">
                      <dt className="text-muted-foreground">
                        <T>Source</T>
                      </dt>
                      <dd>
                        {selectedItem.sourceId ? (
                          <button
                            type="button"
                            onClick={() => jumpToSource(selectedItem.sourceId!)}
                            className="inline-flex items-center gap-1 text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                          >
                            <span>{selectedItem.sourceName ?? selectedItem.subtitle}</span>
                            <ArrowUpRightIcon className="size-3" />
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-muted-foreground">
                            <CircleDashedIcon className="size-3" />
                            <T>Ephemeral</T>
                          </span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  {selectedItem.payload && Object.keys(selectedItem.payload).length > 0 ? (
                    <pre className="max-h-36 overflow-auto rounded-md bg-muted/40 p-2.5 font-mono text-3xs text-muted-foreground">
                      {JSON.stringify(selectedItem.payload, null, 2)}
                    </pre>
                  ) : null}
                </div>
              </DialogPanel>
              <DialogFooter className="flex-wrap">
                {selectedItem.kind === "queued_event" &&
                selectedItem.eventId &&
                selectedItem.environmentId &&
                pendingEventKeys.has(
                  envEntityKey(selectedItem.environmentId, selectedItem.eventId),
                ) ? (
                  <>
                    {selectedEventCaps?.canEdit !== false ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!canEditSelectedEvent || cancellingId === selectedItem.id}
                        onClick={() => handleSetPaused(selectedItem, !selectedEventIsPaused)}
                      >
                        {selectedEventIsPaused ? (
                          <>
                            <PlayIcon className="mr-1 size-3" />
                            <T>Resume</T>
                          </>
                        ) : (
                          <>
                            <PauseIcon className="mr-1 size-3" />
                            <T>Pause</T>
                          </>
                        )}
                      </Button>
                    ) : null}
                    {selectedEventCaps?.canPullForward !== false ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!canEditSelectedEvent || cancellingId === selectedItem.id}
                        onClick={() => handlePullForward(selectedItem)}
                      >
                        <T>Pull forward</T>
                      </Button>
                    ) : null}
                    {selectedEventCaps?.canEdit !== false ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!canEditSelectedEvent}
                        onClick={() => setEditingItem(selectedItem)}
                      >
                        <PencilIcon className="mr-1 size-3" />
                        <T>Edit</T>
                      </Button>
                    ) : null}
                    {selectedEventCaps?.canCancel !== false ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive-outline"
                        disabled={!canCancelSelectedEvent || cancellingId === selectedItem.id}
                        onClick={() => handleCancelQueuedEvent(selectedItem)}
                      >
                        <T>Cancel event</T>
                      </Button>
                    ) : null}
                  </>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canEmitEvents || activeEnvironmentId === null}
                  onClick={() => {
                    setCloneSource(scheduleCopyOf(selectedItem));
                    setSelectedItem(null);
                    setScheduleDialogOpen(true);
                  }}
                >
                  <CopyIcon className="mr-1 size-3" />
                  <T>Schedule again</T>
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      {/* Remounted per open/copy so "Schedule again" prefills cleanly and the default time stays fresh. */}
      <EventScheduleDialog
        key={
          scheduleDialogOpen
            ? cloneSource
              ? `copy:${cloneSource.eventId ?? cloneSource.eventType}:${cloneSource.title}`
              : "open"
            : "closed"
        }
        open={scheduleDialogOpen}
        onOpenChange={(open) => {
          setScheduleDialogOpen(open);
          if (!open) setCloneSource(null);
        }}
        environmentIds={environmentIds}
        environments={environments}
        botEntries={botEntries}
        roomEntries={botEntries}
        activeEnvironmentId={activeEnvironmentId}
        showMachine={showMachine}
        copyFrom={cloneSource}
      />

      <EventEditDialog
        key={editingItem?.eventId ?? "none"}
        event={editingItemEvent}
        environmentId={editingItem?.environmentId ?? null}
        onClose={() => setEditingItem(null)}
      />
    </div>
  );
}
