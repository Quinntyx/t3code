import {
  BotId,
  EventCreateBotScheduleInput,
  EventListenerId,
  EventSourceId,
  LIFETIME_LISTENER_PREFIX,
  StreamEventId,
  type EventBusSnapshot,
  allowedOneShotActionKindsForScope,
  eventListenerCapabilities,
  isEventSourceCompatibleWithListenerScope,
  isValidIanaTimeZone,
  streamEventCapabilities,
  timeSnoozeListenerId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBotScheduleInput,
  scheduleIntervalMs,
  resolveTriggerEventTitle,
  toggleScheduleWeekday,
} from "./eventBus.ts";

const decodeBotScheduleInput = Schema.decodeUnknownSync(EventCreateBotScheduleInput);

describe("resolveTriggerEventTitle", () => {
  const snapshot: EventBusSnapshot = {
    sources: [
      {
        id: EventSourceId.make("evtsrc:daily"),
        name: "Daily Digest",
        enabled: true,
        scope: { kind: "global" },
        config: { kind: "timer_interval", everyMs: 60_000 },
        defaultUrgency: 3,
        nextFireAt: null,
        lastFiredAt: null,
        fireCount: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    listeners: [],
    upcomingEvents: [
      {
        id: StreamEventId.make("evt:upcoming"),
        sourceId: null,
        eventType: "custom.reminder",
        scope: { kind: "global" },
        urgency: 3,
        title: "Follow up on deploy",
        payload: {},
        deliverAt: "2026-01-01T01:00:00.000Z",
        status: "pending",
        createdAt: "2026-01-01T00:00:00.000Z",
        deliveredAt: null,
      },
    ],
    recentEvents: [
      {
        id: StreamEventId.make("evt:recent-timer"),
        sourceId: EventSourceId.make("evtsrc:daily"),
        eventType: "timer.interval",
        scope: { kind: "global" },
        urgency: 3,
        title: "",
        payload: {},
        deliverAt: "2026-01-01T00:00:00.000Z",
        status: "delivered",
        createdAt: "2026-01-01T00:00:00.000Z",
        deliveredAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };

  it("resolves upcoming titles and falls back to source name on delivered events with empty titles", () => {
    expect(resolveTriggerEventTitle(snapshot, StreamEventId.make("evt:upcoming"))).toBe(
      "Follow up on deploy",
    );
    expect(resolveTriggerEventTitle(snapshot, StreamEventId.make("evt:recent-timer"))).toBe(
      "Daily Digest",
    );
    expect(resolveTriggerEventTitle(snapshot, StreamEventId.make("evt:missing"))).toBeUndefined();
  });

  it("exposes scope/action compatibility and timezone validation helpers", () => {
    expect(allowedOneShotActionKindsForScope("global")).toContain("spawn_thread");
    expect(allowedOneShotActionKindsForScope("bot")).not.toContain("spawn_thread");
    expect(allowedOneShotActionKindsForScope("channel")).not.toContain("spawn_thread");
    expect(
      isEventSourceCompatibleWithListenerScope(
        { kind: "bot", botId: BotId.make("bot:a") },
        { kind: "bot", botId: BotId.make("bot:a") },
      ),
    ).toBe(true);
    expect(
      isEventSourceCompatibleWithListenerScope(
        { kind: "bot", botId: BotId.make("bot:a") },
        { kind: "global" },
      ),
    ).toBe(false);
    expect(isValidIanaTimeZone("America/Chicago")).toBe(true);
    expect(isValidIanaTimeZone("Not/A_Zone")).toBe(false);
  });

  it("builds normalized bot schedules with local timezone and sorted weekdays", () => {
    const days = toggleScheduleWeekday(toggleScheduleWeekday([], 5), 1);
    expect(days).toEqual([1, 5]);
    expect(toggleScheduleWeekday(days, 1)).toEqual([5]);
    expect(scheduleIntervalMs(String(90_001 / 60_000))).toBe(90_001);
    const input = buildBotScheduleInput({
      botId: BotId.make("bot:sched"),
      name: "",
      defaultIntervalName: "Interval timer",
      defaultDailyName: "Daily timer",
      kind: "timer_fixed_time",
      intervalMinutes: "60",
      timeOfDay: "9:05",
      timeZone: "America/Chicago",
      daysOfWeek: [5, 1, 5],
      actionKind: "bot_inbox",
    });
    const decoded = decodeBotScheduleInput(input);
    expect(decoded).toEqual({
      botId: BotId.make("bot:sched"),
      name: "Daily timer",
      schedule: {
        kind: "timer_fixed_time",
        timeOfDay: "09:05",
        timeZone: "America/Chicago",
        weekdays: [1, 5],
        eventType: "timer.fixed_time",
      },
      actionKind: "bot_inbox",
      defaultUrgency: 3,
    });
  });

  it("derives listener and event capabilities consistently across clients", () => {
    expect(
      eventListenerCapabilities({
        id: `${LIFETIME_LISTENER_PREFIX}thread:1`,
        systemKind: null,
      }),
    ).toEqual({
      isLifetime: true,
      canDiscard: true,
      isTimeSnooze: false,
      canEditControls: false,
      canToggle: false,
      canDelete: false,
    });
    expect(
      eventListenerCapabilities({
        id: timeSnoozeListenerId(ThreadId.make("thread:1")),
        systemKind: "time_snooze",
      }),
    ).toEqual({
      isLifetime: false,
      canDiscard: true,
      isTimeSnooze: true,
      canEditControls: false,
      canToggle: false,
      canDelete: true,
    });
    expect(
      eventListenerCapabilities({
        id: EventListenerId.make("evtlis:user:1"),
        systemKind: null,
      }),
    ).toEqual({
      isLifetime: false,
      canDiscard: true,
      isTimeSnooze: false,
      canEditControls: true,
      canToggle: true,
      canDelete: true,
    });
    expect(streamEventCapabilities({ eventType: "thread.lifetime_expired" })).toEqual({
      isLifetime: true,
      isSystemManaged: true,
      canEdit: false,
      canPullForward: false,
      canCancel: false,
    });
    expect(streamEventCapabilities({ eventType: "timer.fixed_time" })).toEqual({
      isLifetime: false,
      isSystemManaged: false,
      canEdit: true,
      canPullForward: true,
      canCancel: true,
    });
  });
});
