import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  GlobeIcon,
  HashIcon,
  RadioIcon,
  TimerIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type EventQueueItemKind,
  type EventQueueScopeFilter,
  type EventQueueTimelineItem,
  formatRelativeFutureTime,
  matchesEventQueueScope,
  parseNowMinuteMs,
  sortEventQueueTimeline,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FALSE_ATOM = Atom.make(false);

type ScopeTabKind = "all" | "global" | "bot" | "channel" | "thread";
type KindFilter = "all" | EventQueueItemKind;

/**
 * Unified chronological Event Queue timeline under the Bots settings category.
 * Shows the next upcoming event at the top and events farthest into the future at the bottom,
 * filtered by a primary scope selector bar at the top, with Scheduled Tasks management folded below.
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
  const { sources, upcomingEvents } = useEnvironmentEvents(activeEnvironmentId);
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

  const [scopeKind, setScopeKind] = useState<ScopeTabKind>("all");
  const [selectedBotId, setSelectedBotId] = useState<string>("__any__");
  const [selectedRoomId, setSelectedRoomId] = useState<string>("__any__");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [showTaskManager, setShowTaskManager] = useState(target.taskId !== undefined);
  const isTaskManagerOpen = showTaskManager || target.taskId !== undefined;
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const scopeFilter: EventQueueScopeFilter =
    scopeKind === "all"
      ? { kind: "all" }
      : scopeKind === "global"
        ? { kind: "global" }
        : scopeKind === "thread"
          ? { kind: "thread" }
          : scopeKind === "bot"
            ? { kind: "bot", botId: selectedBotId === "__any__" ? undefined : selectedBotId }
            : {
                kind: "channel",
                roomId: selectedRoomId === "__any__" ? undefined : selectedRoomId,
              };

  const botsById = new Map(bots.map((b) => [b.id, b]));
  const roomsById = new Map(rooms.map((r) => [r.id, r]));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));

  const rawTimeline: Array<EventQueueTimelineItem> = [];

  for (const evt of upcomingEvents) {
    const fireAtMs = Date.parse(evt.deliverAt);
    if (!Number.isFinite(fireAtMs)) continue;
    const source = evt.sourceId ? (sourcesById.get(evt.sourceId) ?? null) : null;
    rawTimeline.push({
      id: `evt:${evt.id}`,
      kind: "queued_event",
      fireAtIso: evt.deliverAt,
      fireAtMs,
      title: evt.title || evt.eventType,
      subtitle: source ? `${source.name} · ${evt.eventType}` : evt.eventType,
      scopeKind: evt.scope.kind,
      scopeId:
        evt.scope.kind === "bot"
          ? evt.scope.botId
          : evt.scope.kind === "channel"
            ? evt.scope.roomId
            : evt.scope.kind === "thread"
              ? evt.scope.threadId
              : null,
      urgency: evt.urgency,
      eventId: evt.id,
      sourceId: evt.sourceId ?? undefined,
      targetBotIds: source?.targetBotIds ?? null,
    });
  }

  for (const source of sources) {
    if (!source.enabled || !source.nextFireAt) continue;
    const fireAtMs = Date.parse(source.nextFireAt);
    if (!Number.isFinite(fireAtMs)) continue;
    rawTimeline.push({
      id: `src:${source.id}`,
      kind: "timer_source",
      fireAtIso: source.nextFireAt,
      fireAtMs,
      title: source.name,
      subtitle:
        source.config.kind === "timer_interval"
          ? gt("Recurring interval · every {mins}m", {
              mins: Math.max(1, Math.round(source.config.everyMs / 60_000)),
            })
          : gt("Scheduled daily timer"),
      scopeKind: source.scope.kind,
      scopeId:
        source.scope.kind === "bot"
          ? source.scope.botId
          : source.scope.kind === "channel"
            ? source.scope.roomId
            : null,
      sourceId: source.id,
      targetBotIds: source.targetBotIds ?? null,
    });
  }

  for (const task of scheduledTasks) {
    if (!task.enabled || !task.nextRunAt) continue;
    const fireAtMs = Date.parse(task.nextRunAt);
    if (!Number.isFinite(fireAtMs)) continue;
    rawTimeline.push({
      id: `task:${task.id}`,
      kind: "scheduled_task",
      fireAtIso: task.nextRunAt,
      fireAtMs,
      title: task.title,
      subtitle: task.threadId ? gt("Thread automation") : gt("Scheduled automation"),
      scopeKind: task.threadId ? "thread" : "global",
      scopeId: task.threadId,
      taskId: task.id,
    });
  }

  const timelineItems = sortEventQueueTimeline(
    rawTimeline.filter(
      (item) =>
        (kindFilter === "all" || item.kind === kindFilter) &&
        matchesEventQueueScope(item, scopeFilter),
    ),
  );

  const scopeBadgeLabel = (item: EventQueueTimelineItem): string => {
    if (item.scopeKind === "global") return gt("Global");
    if (item.scopeKind === "thread") return gt("Thread");
    if (item.scopeKind === "bot") {
      const bot = item.scopeId ? botsById.get(item.scopeId as never) : undefined;
      return bot ? `@${bot.handle}` : gt("Bot");
    }
    const room = item.scopeId ? roomsById.get(item.scopeId as never) : undefined;
    return room ? `#${room.slug}` : gt("Channel");
  };

  const scopeButtons: ReadonlyArray<{
    readonly id: ScopeTabKind;
    readonly label: string;
    readonly icon: typeof GlobeIcon;
  }> = [
    { id: "all", label: gt("All scopes"), icon: ClockIcon },
    { id: "global", label: gt("Global"), icon: GlobeIcon },
    { id: "bot", label: gt("Bot"), icon: BotIcon },
    { id: "channel", label: gt("Channel"), icon: HashIcon },
    { id: "thread", label: gt("Thread"), icon: CalendarClockIcon },
  ];

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("scheduled-tasks")}
        title={gt("Event queue")}
        variant="plain"
        headerAction={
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
        }
      >
        <p className="mb-3 max-w-2xl text-xs leading-normal text-muted-foreground text-pretty">
          <T>
            Upcoming queued events, recurring timer ticks, and scheduled automations ordered
            chronologically, with next up at the top and farthest in the future at the bottom.
          </T>
        </p>

        {/* Primary Scope Selector & Filter Bar */}
        <div className="mb-4 space-y-2 rounded-xl border border-border/70 bg-card/60 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {scopeButtons.map(({ id, label, icon: Icon }) => {
              const active = scopeKind === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setScopeKind(id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                    active
                      ? "border-primary/40 bg-primary/12 text-foreground"
                      : "border-border/60 bg-background/60 text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3" />
                  <span>{label}</span>
                </button>
              );
            })}

            {scopeKind === "bot" ? (
              <div className="ms-auto min-w-40">
                <Select
                  value={selectedBotId}
                  onValueChange={(value) => {
                    if (value !== null) setSelectedBotId(value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {selectedBotId === "__any__"
                        ? gt("Any bot")
                        : (botsById.get(selectedBotId as never)?.name ?? gt("Any bot"))}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__any__">
                      <T>Any bot</T>
                    </SelectItem>
                    {bots.map((bot) => (
                      <SelectItem key={bot.id} value={bot.id}>
                        {bot.name} (@{bot.handle})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            {scopeKind === "channel" ? (
              <div className="ms-auto min-w-40">
                <Select
                  value={selectedRoomId}
                  onValueChange={(value) => {
                    if (value !== null) setSelectedRoomId(value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {selectedRoomId === "__any__"
                        ? gt("Any channel")
                        : `#${roomsById.get(selectedRoomId as never)?.slug ?? ""}`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__any__">
                      <T>Any channel</T>
                    </SelectItem>
                    {rooms.map((room) => (
                      <SelectItem key={room.id} value={room.id}>
                        #{room.slug}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ["all", gt("All types")],
                  ["queued_event", gt("Queued events")],
                  ["timer_source", gt("Recurring timers")],
                  ["scheduled_task", gt("Scheduled tasks")],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={kindFilter === id}
                  onClick={() => setKindFilter(id)}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-2xs font-medium transition-colors",
                    kindFilter === id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="text-2xs text-muted-foreground">
              {timelineItems.length === 1
                ? gt("1 upcoming item")
                : gt("{count} upcoming items", { count: timelineItems.length })}
            </span>
          </div>
        </div>

        {/* Chronological Scrollable Timeline (soonest at top → farthest at bottom) */}
        {timelineItems.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-card/40 p-6 text-center">
            <ClockIcon className="mx-auto mb-2 size-6 text-muted-foreground/60" />
            <p className="text-sm font-medium text-foreground">
              <T>Nothing queued in this scope</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>
                Future timer ticks, delayed events, and scheduled automations will appear on this
                timeline as they are scheduled.
              </T>
            </p>
          </div>
        ) : (
          <div className="max-h-[30rem] overflow-y-auto rounded-xl border border-border/70 bg-card/50 p-4">
            <ol className="relative space-y-3 border-s border-border/80 ps-5">
              {timelineItems.map((item, index) => {
                const isNextUp = index === 0;
                const relative = formatRelativeFutureTime(item.fireAtMs, nowMs, m);
                return (
                  <li key={item.id} className="relative">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute -start-[25px] top-3 size-2.5 rounded-full ring-4 ring-background",
                        isNextUp
                          ? "bg-primary"
                          : item.kind === "timer_source"
                            ? "bg-info"
                            : item.kind === "scheduled_task"
                              ? "bg-success"
                              : "bg-muted-foreground",
                      )}
                    />
                    <div
                      className={cn(
                        "flex items-start justify-between gap-3 rounded-xl border p-3 transition-colors",
                        isNextUp
                          ? "border-primary/35 bg-primary/5"
                          : "border-border/60 bg-background/80",
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge size="sm" variant={isNextUp ? "info" : "outline"}>
                            {relative}
                          </Badge>
                          <span className="font-mono text-2xs text-muted-foreground">
                            {new Date(item.fireAtIso).toLocaleString()}
                          </span>
                          <Badge size="sm" variant="secondary">
                            {scopeBadgeLabel(item)}
                          </Badge>
                          {item.kind === "timer_source" ? (
                            <Badge size="sm" variant="outline">
                              <TimerIcon className="mr-1 size-2.5" />
                              <T>Timer</T>
                            </Badge>
                          ) : item.kind === "scheduled_task" ? (
                            <Badge size="sm" variant="success">
                              <CalendarClockIcon className="mr-1 size-2.5" />
                              <T>Automation</T>
                            </Badge>
                          ) : (
                            <Badge size="sm" variant="outline">
                              <T>Queued</T>
                            </Badge>
                          )}
                          {item.urgency ? (
                            <Badge
                              size="sm"
                              variant={item.urgency === "interrupt" ? "warning" : "outline"}
                            >
                              {item.urgency}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
                        <p className="truncate text-2xs text-muted-foreground">{item.subtitle}</p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {item.kind === "queued_event" && item.eventId && activeEnvironmentId ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-destructive"
                            disabled={!canCancelEvents || cancellingId === item.id}
                            onClick={() => {
                              setCancellingId(item.id);
                              void cancelEvent({
                                environmentId: activeEnvironmentId,
                                input: { eventId: item.eventId! },
                              })
                                .then((result) => {
                                  if (
                                    unwrapBotCommandResult(result, gt("Could not cancel event")) !==
                                    null
                                  ) {
                                    toastManager.add(
                                      stackedThreadToast({
                                        type: "success",
                                        title: gt("Queued event cancelled"),
                                      }),
                                    );
                                  }
                                })
                                .finally(() => setCancellingId(null));
                            }}
                          >
                            <XIcon className="mr-1 size-3" />
                            <T>Cancel</T>
                          </Button>
                        ) : item.kind === "timer_source" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => {
                              void navigate({
                                to: "/settings/event-sources",
                                search: activeEnvironmentId ? { machine: activeEnvironmentId } : {},
                              });
                            }}
                          >
                            <T>Configure</T>
                          </Button>
                        ) : item.kind === "scheduled_task" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => setShowTaskManager(true)}
                          >
                            <T>Manage</T>
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
      </SettingsSection>

      {/* Collapsible Scheduled Automations Manager (preserves full CRUD, webhook deliveries, and ?taskId deep links) */}
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/50">
        <button
          type="button"
          aria-expanded={isTaskManagerOpen}
          onClick={() => setShowTaskManager((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-accent/40"
        >
          <div>
            <p className="text-sm font-semibold text-foreground">
              <T>Scheduled automations</T>
            </p>
            <p className="text-2xs text-muted-foreground">
              {scheduledTasks.length === 1
                ? gt("1 automation configured. Expand to create, edit, or run manually.")
                : gt("{count} automations configured. Expand to create, edit, or run manually.", {
                    count: scheduledTasks.length,
                  })}
            </p>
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
    </SettingsPageContainer>
  );
}
