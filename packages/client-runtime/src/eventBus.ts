import type {
  BotId,
  EventBusSnapshot,
  EventCreateBotScheduleInput,
  EventUrgency,
  StreamEventId,
} from "@t3tools/contracts";

/**
 * Resolves a human-readable display title for an event that triggered a message or queued run.
 * Searches both upcoming and recent delivered events, falling back to the originating source name
 * when a recurring source event carries an empty title.
 */
export function resolveTriggerEventTitle(
  snapshot: EventBusSnapshot | null | undefined,
  triggerEventId: StreamEventId | undefined,
): string | undefined {
  if (!snapshot || !triggerEventId) return undefined;
  const matched =
    snapshot.upcomingEvents.find((event) => event.id === triggerEventId) ??
    snapshot.recentEvents?.find((event) => event.id === triggerEventId);
  if (!matched) return undefined;
  const trimmedTitle = matched.title.trim();
  if (trimmedTitle.length > 0) return trimmedTitle;
  if (matched.sourceId !== null) {
    const sourceName = snapshot.sources
      .find((source) => source.id === matched.sourceId)
      ?.name.trim();
    if (sourceName && sourceName.length > 0) return sourceName;
  }
  return matched.eventType;
}

export function getClientLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function toggleScheduleWeekday(
  daysOfWeek: ReadonlyArray<number>,
  day: number,
): ReadonlyArray<number> {
  if (daysOfWeek.includes(day)) {
    return daysOfWeek.filter((item) => item !== day);
  }
  return [...daysOfWeek, day].sort((a, b) => a - b);
}

export interface BotScheduleDraft {
  readonly botId: BotId;
  readonly name: string;
  readonly defaultIntervalName: string;
  readonly defaultDailyName: string;
  readonly kind: "timer_interval" | "timer_fixed_time";
  readonly intervalMinutes: string;
  readonly timeOfDay: string;
  readonly timeZone: string;
  readonly daysOfWeek: ReadonlyArray<number>;
  readonly actionKind: "bot_inbox" | "bot_dream";
  readonly defaultUrgency?: EventUrgency;
}

export function scheduleIntervalMs(minutes: string, fallback = 60): number {
  return Math.round(Math.max(1, Math.min(10080, Number(minutes) || fallback)) * 60_000);
}

export function buildBotScheduleInput(draft: BotScheduleDraft): EventCreateBotScheduleInput {
  const trimmedName =
    draft.name.trim() ||
    (draft.kind === "timer_interval" ? draft.defaultIntervalName : draft.defaultDailyName);
  const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(draft.timeOfDay.trim());
  const hour = Math.max(0, Math.min(23, Number(timeMatch?.[1] ?? 9)));
  const minute = Math.max(0, Math.min(59, Number(timeMatch?.[2] ?? 0)));
  const normalizedTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const eventType = draft.kind === "timer_interval" ? "timer.interval" : "timer.fixed_time";
  const uniqueSortedDays = [...new Set(draft.daysOfWeek.filter((d) => d >= 0 && d <= 6))].sort(
    (a, b) => a - b,
  );
  return {
    botId: draft.botId,
    name: trimmedName,
    schedule:
      draft.kind === "timer_interval"
        ? { kind: "timer_interval", everyMs: scheduleIntervalMs(draft.intervalMinutes), eventType }
        : {
            kind: "timer_fixed_time",
            timeOfDay: normalizedTime,
            timeZone: draft.timeZone.trim() || "UTC",
            ...(uniqueSortedDays.length > 0 ? { weekdays: uniqueSortedDays } : {}),
            eventType,
          },
    actionKind: draft.actionKind,
    defaultUrgency: draft.defaultUrgency ?? 3,
  };
}
