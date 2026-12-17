import { describe, expect, it } from "vite-plus/test";

import {
  decideListenerDelivery,
  decideListenerLifecycleAction,
  type DeliveryDecisionInput,
} from "./EventBusPolicies.ts";

const NOW_ISO = "2026-12-06T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function baseDelivery(
  overrides: Omit<Partial<DeliveryDecisionInput>, "listener"> & {
    readonly listener?: Partial<DeliveryDecisionInput["listener"]>;
  } = {},
): DeliveryDecisionInput {
  return {
    trigger: overrides.trigger ?? "live",
    otherBlockersActive: overrides.otherBlockersActive ?? false,
    hasMatchedEvents: overrides.hasMatchedEvents ?? true,
    hasGap: overrides.hasGap ?? false,
    nowMs: overrides.nowMs ?? NOW_MS,
    nowIso: overrides.nowIso ?? NOW_ISO,
    listener: {
      enabled: true,
      userPaused: false,
      pausedByArchive: false,
      pausedByUnlink: false,
      quarantined: false,
      once: false,
      blocking: false,
      pauseBehavior: "buffer",
      debounceMs: null,
      maxWaitMs: null,
      debounceStartedAt: null,
      actionKind: "thread_wake",
      systemKind: null,
      ...overrides.listener,
    },
  };
}

describe("decideListenerDelivery", () => {
  it("honors debounceMs even when the listener is the final blocking gate", () => {
    const decision = decideListenerDelivery(
      baseDelivery({
        listener: { blocking: true, debounceMs: 5_000, maxWaitMs: 20_000 },
        otherBlockersActive: false,
      }),
    );
    expect(decision).toEqual({
      kind: "buffer_debounce",
      startedAt: NOW_ISO,
      flushAt: "2026-12-06T00:00:05.000Z",
    });
  });

  it("transitions expired debounce into buffer_blocked and disarms self when another blocker is active", () => {
    const decision = decideListenerDelivery(
      baseDelivery({
        trigger: "flush_debounce",
        listener: { blocking: true, debounceMs: 5_000 },
        otherBlockersActive: true,
      }),
    );
    expect(decision).toEqual({ kind: "buffer_blocked", disarmSelf: true });
  });

  it("consolidates sibling blocked wakes when a buffered final blocker flushes", () => {
    const decision = decideListenerDelivery(
      baseDelivery({
        trigger: "flush_resumed",
        listener: { blocking: true },
        otherBlockersActive: false,
      }),
    );
    expect(decision).toEqual({
      kind: "execute",
      consolidateThreadBlocked: true,
      isGapOnly: false,
    });
  });

  it("never consumes once/thread_watch or disarms blocking gates on gap-only pulls", () => {
    expect(
      decideListenerDelivery(
        baseDelivery({
          listener: { once: true, systemKind: "thread_watch" },
          hasMatchedEvents: false,
          hasGap: true,
        }),
      ),
    ).toEqual({ kind: "drop" });

    expect(
      decideListenerDelivery(
        baseDelivery({
          listener: { once: false, blocking: true },
          otherBlockersActive: true,
          hasMatchedEvents: false,
          hasGap: true,
        }),
      ),
    ).toEqual({ kind: "buffer_blocked", disarmSelf: false });

    expect(
      decideListenerDelivery(
        baseDelivery({
          listener: { once: false, blocking: true },
          otherBlockersActive: false,
          hasMatchedEvents: false,
          hasGap: true,
        }),
      ),
    ).toEqual({
      kind: "execute",
      consolidateThreadBlocked: false,
      isGapOnly: true,
    });
  });

  it("drops pausedByUnlink listeners without pause-buffering", () => {
    expect(
      decideListenerDelivery(
        baseDelivery({
          listener: { enabled: false, pausedByUnlink: true, userPaused: false },
        }),
      ),
    ).toEqual({ kind: "drop" });
  });
});

describe("decideListenerLifecycleAction", () => {
  const triggers = ["unsnoozed", "settled", "stopped", "manual_message"] as const;
  it("clears wait state without disarming independent gates", () => {
    const working = { awaitMode: "working", blocking: true, systemKind: null } as const;
    const snoozed = { ...working, awaitMode: "snoozed" } as const;
    for (const trigger of triggers) {
      expect(decideListenerLifecycleAction(snoozed, trigger)).toBe("clear_await");
      expect(decideListenerLifecycleAction(working, trigger)).toBe(
        trigger === "manual_message" ? "keep" : "clear_await",
      );
    }
  });

  it("cancels paired timers even after the await state has drifted, except a stopped time snooze", () => {
    for (const trigger of triggers) {
      expect(
        decideListenerLifecycleAction({ awaitMode: "none", systemKind: "quota_resume" }, trigger),
      ).toBe("cancel_timer");
      expect(
        decideListenerLifecycleAction({ awaitMode: "none", systemKind: "time_snooze" }, trigger),
      ).toBe(trigger === "stopped" ? "keep" : "cancel_timer");
    }
  });

  it("removes watches only on stop and settle", () => {
    for (const systemKind of ["pull_request_watch", "thread_watch"] as const) {
      const watch = { systemKind, awaitMode: "working" } as const;
      expect(decideListenerLifecycleAction(watch, "stopped")).toBe("remove_watch");
      expect(decideListenerLifecycleAction(watch, "settled")).toBe("remove_watch");
      expect(decideListenerLifecycleAction(watch, "manual_message")).toBe("keep");
      expect(decideListenerLifecycleAction(watch, "unsnoozed")).toBe("clear_await");
    }
  });
});
