import {
  type EventListener,
  type EventListenerAwaitMode,
  type EventListenerPauseBehavior,
  MAX_LISTENER_MAX_WAIT_MS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const MAX_BUFFERED_DELIVERIES_PER_LISTENER = 500;

export type DeliveryTrigger = "live" | "flush_debounce" | "flush_resumed" | "flush_retry";

export interface DeliveryDecisionInput {
  readonly listener: {
    readonly enabled: boolean;
    readonly userPaused: boolean;
    readonly pausedByArchive: boolean;
    readonly pausedByUnlink: boolean;
    readonly quarantined: boolean;
    readonly once: boolean;
    readonly blocking: boolean;
    readonly pauseBehavior: EventListenerPauseBehavior;
    readonly debounceMs: number | null;
    readonly maxWaitMs: number | null;
    readonly debounceStartedAt: string | null;
    readonly actionKind: EventListener["action"]["kind"];
    readonly systemKind?: EventListener["systemKind"];
  };
  readonly trigger: DeliveryTrigger;
  readonly otherBlockersActive: boolean;
  readonly hasMatchedEvents: boolean;
  readonly hasGap: boolean;
  readonly nowMs: number;
  readonly nowIso: string;
}

export type DeliveryDecision =
  | { readonly kind: "drop" }
  | { readonly kind: "buffer_paused" }
  | { readonly kind: "buffer_blocked"; readonly disarmSelf: boolean }
  | { readonly kind: "buffer_debounce"; readonly startedAt: string; readonly flushAt: string }
  | {
      readonly kind: "execute";
      readonly consolidateThreadBlocked: boolean;
      readonly isGapOnly: boolean;
    };

/**
 * Pure, unified delivery admission state machine shared across local single-event,
 * local batch, remote peer pull, and buffered listener flush paths.
 */
export function decideListenerDelivery(input: DeliveryDecisionInput): DeliveryDecision {
  const { listener, trigger, otherBlockersActive, hasMatchedEvents, hasGap, nowMs, nowIso } = input;

  if (listener.quarantined || listener.pausedByArchive || listener.pausedByUnlink) {
    return { kind: "drop" };
  }

  if (!hasMatchedEvents && !hasGap) {
    return { kind: "drop" };
  }

  const isGapOnly = !hasMatchedEvents && hasGap;
  // A history/retention gap with no matching events must NEVER consume a one-shot listener
  // or thread_watch (PeerEventSync records gap metadata on the cursor).
  if (isGapOnly && (listener.once || listener.systemKind === "thread_watch")) {
    return { kind: "drop" };
  }

  if (!listener.enabled) {
    if (trigger === "live" && listener.userPaused && listener.pauseBehavior === "buffer") {
      return { kind: "buffer_paused" };
    }
    return { kind: "drop" };
  }

  // ANDed blocking gate for thread_wake (thread_interrupt always bypasses blocking).
  if (listener.actionKind === "thread_wake" && otherBlockersActive) {
    // Disarm this gate ONLY when real matching events arrived (never on a gap-only notice!).
    return {
      kind: "buffer_blocked",
      disarmSelf: listener.blocking && hasMatchedEvents,
    };
  }

  // Honor debounceMs / maxWaitMs for live arrivals even when this listener is also the final
  // blocking gate, so blocking + debounced listeners batch their window before firing.
  const debounceMs = listener.debounceMs ?? 0;
  if (trigger === "live" && debounceMs > 0) {
    const startedAt = listener.debounceStartedAt ?? nowIso;
    const startedMs = Date.parse(startedAt);
    const maxWaitMs = listener.maxWaitMs ?? Math.min(debounceMs * 4, MAX_LISTENER_MAX_WAIT_MS);
    const flushMs = Number.isFinite(startedMs)
      ? Math.min(nowMs + debounceMs, startedMs + maxWaitMs)
      : nowMs + debounceMs;
    return {
      kind: "buffer_debounce",
      startedAt,
      flushAt: DateTime.formatIso(DateTime.makeUnsafe(flushMs)),
    };
  }

  return {
    kind: "execute",
    consolidateThreadBlocked:
      listener.actionKind === "thread_wake" &&
      listener.blocking &&
      !otherBlockersActive &&
      hasMatchedEvents,
    isGapOnly,
  };
}

export type ThreadLifecycleTrigger = "unsnoozed" | "settled" | "stopped" | "manual_message";

export function decideListenerLifecycleAction(
  {
    systemKind,
    awaitMode,
  }: {
    readonly systemKind: EventListener["systemKind"];
    readonly awaitMode: EventListenerAwaitMode;
  },
  trigger: ThreadLifecycleTrigger,
) {
  if (systemKind === "time_snooze" && trigger === "stopped") return "keep";
  if (systemKind === "time_snooze" || systemKind === "quota_resume") return "cancel_timer";
  if (systemKind === "pull_request_watch" || systemKind === "thread_watch") {
    if (trigger === "settled" || trigger === "stopped") return "remove_watch";
    if (trigger === "manual_message") return "keep";
  }
  if (trigger === "manual_message" && awaitMode !== "snoozed") return "keep";
  return awaitMode === "none" ? "keep" : "clear_await";
}
