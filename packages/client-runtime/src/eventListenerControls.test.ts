import {
  EnvironmentId,
  EventListenerId,
  EventSourceId,
  ThreadId,
  type EventListener,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildEventListenerPatchInput,
  defaultMaxWaitMsForDebounce,
} from "./eventListenerControls.ts";

function makeListener(
  overrides: {
    readonly debounceMs?: number | null;
    readonly maxWaitMs?: number | null;
  } = {},
): EventListener {
  return {
    id: EventListenerId.make("evtlis:test-1"),
    name: "PR alerts",
    enabled: true,
    once: false,
    awaitMode: "working",
    blocking: false,
    pauseBehavior: "buffer",
    debounceMs: overrides.debounceMs ?? null,
    maxWaitMs: overrides.maxWaitMs ?? null,
    bufferedCount: 0,
    owner: { kind: "thread", threadId: ThreadId.make("thread:1") },
    scope: { kind: "thread", threadId: ThreadId.make("thread:1") },
    sourceEnvironmentId: EnvironmentId.make("env:remote"),
    sourceId: EventSourceId.make("evtsrc:remote-1"),
    eventTypePattern: "pr.*",
    minUrgency: 2,
    filters: [],
    action: { kind: "thread_wake", threadId: ThreadId.make("thread:1") },
    runtimeModeCeiling: "auto",
    interactionModeCeiling: "default",
    lastTriggeredAt: null,
    triggerCount: 0,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  };
}

describe("buildEventListenerPatchInput", () => {
  it("preserves Auto (null) maxWaitMs when selecting Auto or switching debounce presets and never emits 0", () => {
    const base = makeListener({ debounceMs: 5_000, maxWaitMs: 20_000 });

    const switched = buildEventListenerPatchInput(base, { debounceMs: 30_000 });
    expect(switched.debounceMs).toBe(30_000);
    expect(switched.maxWaitMs).toBeNull();

    const explicitAuto = buildEventListenerPatchInput(base, { maxWaitMs: null });
    expect(explicitAuto.debounceMs).toBe(5_000);
    expect(explicitAuto.maxWaitMs).toBeNull();

    const keptAuto = buildEventListenerPatchInput(
      makeListener({ debounceMs: 30_000, maxWaitMs: null }),
      {
        pauseBehavior: "drop",
      },
    );
    expect(keptAuto.maxWaitMs).toBeNull();

    const turnedOffByZero = buildEventListenerPatchInput(base, { debounceMs: 0 });
    expect(turnedOffByZero.debounceMs).toBeNull();
    expect(turnedOffByZero.maxWaitMs).toBeNull();

    const turnedOffByNull = buildEventListenerPatchInput(base, { debounceMs: null });
    expect(turnedOffByNull.debounceMs).toBeNull();
    expect(turnedOffByNull.maxWaitMs).toBeNull();
  });

  it("preserves custom maxWaitMs, remote bindings, and mode ceilings when patching other fields", () => {
    const base = makeListener({ debounceMs: 5_000, maxWaitMs: 60_000 });
    const patched = buildEventListenerPatchInput(base, { pauseBehavior: "drop", blocking: true });

    expect(patched.debounceMs).toBe(5_000);
    expect(patched.maxWaitMs).toBe(60_000);
    expect(patched.pauseBehavior).toBe("drop");
    expect(patched.blocking).toBe(true);
    expect(patched.sourceEnvironmentId).toBe(base.sourceEnvironmentId);
    expect(patched.sourceId).toBe(base.sourceId);
    expect(patched.runtimeModeCeiling).toBe("auto");
    expect(patched.interactionModeCeiling).toBe("default");
  });

  it("clamps maxWaitMs to at least debounceMs and at most MAX_LISTENER_MAX_WAIT_MS", () => {
    expect(defaultMaxWaitMsForDebounce(0)).toBeNull();
    expect(defaultMaxWaitMsForDebounce(30_000_000)).toBe(86_400_000);

    const base = makeListener({ debounceMs: 30_000, maxWaitMs: 10_000 });
    const patched = buildEventListenerPatchInput(base, { awaitMode: "snoozed" });
    expect(patched.maxWaitMs).toBe(30_000);
  });
});
