import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_EVENT_URGENCY,
  DEFAULT_INTERRUPT_MIN_URGENCY,
  DEFAULT_WHEN_IDLE_MIN_URGENCY,
  normalizeLegacyUrgencyToTier,
  resolveBotInboxThresholds,
  resolveBotWakeBehavior,
} from "./eventBus.ts";

describe("two-tier event urgency helpers", () => {
  it("resolves default and explicit null bot_inbox thresholds without conflating null with undefined", () => {
    expect(resolveBotInboxThresholds({})).toEqual({
      whenIdleMinUrgency: DEFAULT_WHEN_IDLE_MIN_URGENCY,
      interruptMinUrgency: DEFAULT_INTERRUPT_MIN_URGENCY,
    });

    expect(
      resolveBotInboxThresholds({
        whenIdleMinUrgency: null,
        interruptMinUrgency: null,
      }),
    ).toEqual({
      whenIdleMinUrgency: null,
      interruptMinUrgency: null,
    });

    expect(
      resolveBotInboxThresholds({
        whenIdleMinUrgency: 2,
        interruptMinUrgency: 4,
      }),
    ).toEqual({
      whenIdleMinUrgency: 2,
      interruptMinUrgency: 4,
    });
  });

  it("maps legacy bot_inbox urgency strings onto threshold cutoffs", () => {
    expect(resolveBotInboxThresholds({ urgency: "silent" })).toEqual({
      whenIdleMinUrgency: null,
      interruptMinUrgency: null,
    });
    expect(resolveBotInboxThresholds({ urgency: "when_idle" })).toEqual({
      whenIdleMinUrgency: 3,
      interruptMinUrgency: 5,
    });
    expect(resolveBotInboxThresholds({ urgency: "interrupt" })).toEqual({
      whenIdleMinUrgency: 1,
      interruptMinUrgency: 1,
    });
  });

  it("maps integer event urgency 1..5 to silent / when_idle / interrupt via cutoffs", () => {
    const defaults = resolveBotInboxThresholds({});
    expect(resolveBotWakeBehavior(1, defaults)).toBe("silent");
    expect(resolveBotWakeBehavior(2, defaults)).toBe("silent");
    expect(resolveBotWakeBehavior(3, defaults)).toBe("when_idle");
    expect(resolveBotWakeBehavior(4, defaults)).toBe("when_idle");
    expect(resolveBotWakeBehavior(5, defaults)).toBe("interrupt");

    // Interrupt cutoff takes precedence even when whenIdleMinUrgency is null.
    const interruptOnly = { whenIdleMinUrgency: null, interruptMinUrgency: 4 as const };
    expect(resolveBotWakeBehavior(3, interruptOnly)).toBe("silent");
    expect(resolveBotWakeBehavior(4, interruptOnly)).toBe("interrupt");

    // Both null -> always silent.
    const alwaysSilent = { whenIdleMinUrgency: null, interruptMinUrgency: null };
    expect(resolveBotWakeBehavior(5, alwaysSilent)).toBe("silent");
  });

  it("normalizes legacy urgency strings and integers to 1..5 tiers", () => {
    expect(normalizeLegacyUrgencyToTier("silent")).toBe(2);
    expect(normalizeLegacyUrgencyToTier("when_idle")).toBe(3);
    expect(normalizeLegacyUrgencyToTier("interrupt")).toBe(5);
    expect(normalizeLegacyUrgencyToTier("4")).toBe(4);
    expect(normalizeLegacyUrgencyToTier(1)).toBe(1);
    expect(normalizeLegacyUrgencyToTier("unknown")).toBe(DEFAULT_EVENT_URGENCY);
    expect(normalizeLegacyUrgencyToTier(null)).toBe(DEFAULT_EVENT_URGENCY);
  });
});
