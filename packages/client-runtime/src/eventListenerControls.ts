import {
  type EventListener,
  type EventListenerAwaitMode,
  type EventListenerPauseBehavior,
  type EventListenerUpsertInput,
  MAX_LISTENER_MAX_WAIT_MS,
} from "@t3tools/contracts";

export interface EventListenerControlPatch {
  readonly pauseBehavior?: EventListenerPauseBehavior;
  readonly debounceMs?: number | null;
  readonly maxWaitMs?: number | null;
  readonly awaitMode?: EventListenerAwaitMode;
  readonly blocking?: boolean;
}

export function defaultMaxWaitMsForDebounce(debounceMs: number | null): number | null {
  if (debounceMs === null || debounceMs <= 0) return null;
  return Math.min(debounceMs * 4, MAX_LISTENER_MAX_WAIT_MS);
}

/**
 * Shared client helper (used by web and mobile) for building an `EventListenerUpsertInput`
 * patch from an existing listener while preserving remote bindings, ceilings, and consistent
 * debounce / maxWaitMs normalization (never emitting `debounceMs: 0` or `maxWaitMs: 0`).
 */
export function buildEventListenerPatchInput(
  listener: EventListener,
  patch: EventListenerControlPatch,
): EventListenerUpsertInput {
  const rawDebounceMs =
    patch.debounceMs !== undefined ? patch.debounceMs : (listener.debounceMs ?? null);
  const nextDebounceMs = rawDebounceMs !== null && rawDebounceMs > 0 ? rawDebounceMs : null;

  let nextMaxWaitMs: number | null;
  if (nextDebounceMs === null) {
    nextMaxWaitMs = null;
  } else if (patch.maxWaitMs !== undefined) {
    nextMaxWaitMs =
      patch.maxWaitMs !== null && patch.maxWaitMs > 0
        ? Math.max(nextDebounceMs, Math.min(patch.maxWaitMs, MAX_LISTENER_MAX_WAIT_MS))
        : null;
  } else if (patch.debounceMs !== undefined) {
    // Switching debounce presets returns maxWaitMs to Auto (null -> 4x debounce) so the UI
    // reflects the dynamic Auto preset instead of baking a stale concrete millisecond value.
    nextMaxWaitMs = null;
  } else {
    nextMaxWaitMs =
      listener.maxWaitMs !== undefined && listener.maxWaitMs !== null && listener.maxWaitMs > 0
        ? Math.max(nextDebounceMs, Math.min(listener.maxWaitMs, MAX_LISTENER_MAX_WAIT_MS))
        : null;
  }

  return {
    id: listener.id,
    name: listener.name,
    enabled: listener.enabled,
    once: listener.once,
    awaitMode: patch.awaitMode ?? listener.awaitMode ?? "none",
    blocking: patch.blocking ?? listener.blocking ?? false,
    pauseBehavior: patch.pauseBehavior ?? listener.pauseBehavior ?? "buffer",
    debounceMs: nextDebounceMs,
    maxWaitMs: nextMaxWaitMs,
    owner: listener.owner,
    scope: listener.scope,
    ...(listener.sourceEnvironmentId !== undefined
      ? { sourceEnvironmentId: listener.sourceEnvironmentId }
      : {}),
    sourceId: listener.sourceId,
    eventTypePattern: listener.eventTypePattern,
    ...(listener.minUrgency !== undefined ? { minUrgency: listener.minUrgency } : {}),
    filters: listener.filters,
    action: listener.action,
    ...(listener.runtimeModeCeiling !== undefined
      ? { runtimeModeCeiling: listener.runtimeModeCeiling }
      : {}),
    ...(listener.interactionModeCeiling !== undefined
      ? { interactionModeCeiling: listener.interactionModeCeiling }
      : {}),
  };
}
