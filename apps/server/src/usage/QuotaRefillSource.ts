import {
  type EventSourceForecastItem,
  type EventSourceId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  PROVIDER_DISPLAY_NAMES,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  StreamEventId,
  type ThreadId,
  type UsageLimitSourceSnapshot,
  quotaRefillSourceId,
  quotaResumeListenerId,
} from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  waitingOnAgents,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  resolveProviderUsageTarget,
  resolveUsageLimitResetAt,
  usageWindowsForModel,
} from "@t3tools/shared/usageLimits";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as EventBusService from "../bots/EventBusService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked, forkParkedFiber } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

export { quotaRefillSourceId, quotaResumeListenerId } from "@t3tools/contracts";

const UnspentQuotaArmBaselineSchema = Schema.Struct({
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(Schema.String),
});
const PersistedThreadLoopGuardSchema = Schema.Struct({
  lastRunId: Schema.String,
  lastResetAt: Schema.NullOr(Schema.String),
  count: Schema.Number,
});
const QuotaRuntimeStateJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    unspentArmBaselines: Schema.Record(Schema.String, UnspentQuotaArmBaselineSchema),
    threadLoopGuards: Schema.optional(Schema.Record(Schema.String, PersistedThreadLoopGuardSchema)),
  }),
);
const decodeQuotaRuntimeStateOption = Schema.decodeOption(QuotaRuntimeStateJsonSchema);
const encodeQuotaRuntimeStateOption = Schema.encodeOption(QuotaRuntimeStateJsonSchema);

const spent = (window: ServerProviderUsageWindow) => window.usedPercent >= 100;

/** Minimum forward jump in `resetsAt` to count as a period rollover rather than API clock jitter. */
const MIN_RESET_ADVANCE_MS = 5 * 60 * 1000;
/** Minimum spend before a drop to 0% counts as a reset rather than tiny rolling usage expiring. */
const MIN_UNSPENT_RESET_TO_ZERO_PERCENT = 10;
/** High-water spend threshold where a large drop still indicates a limit came back without seeing 100%. */
const NEAR_EXHAUSTED_PERCENT = 90;
/** Minimum percentage-point drop required at 90-99% so small rolling decay does not trigger a reset. */
const MIN_NEAR_EXHAUSTED_DROP_PERCENT = 25;

const FALLBACK_WINDOW_DURATION_MINS: Readonly<
  Record<ServerProviderUsageWindow["kind"], number | undefined>
> = {
  session: 5 * 60,
  weekly: 7 * 24 * 60,
  monthly: 30 * 24 * 60,
  other: undefined,
};

function minResetAdvanceMs(
  seen: ServerProviderUsageWindow,
  window: ServerProviderUsageWindow,
): number {
  const durationMins =
    window.windowDurationMins ??
    seen.windowDurationMins ??
    FALLBACK_WINDOW_DURATION_MINS[window.kind] ??
    FALLBACK_WINDOW_DURATION_MINS[seen.kind];
  if (durationMins === undefined || !Number.isFinite(durationMins) || durationMins <= 0) {
    return MIN_RESET_ADVANCE_MS;
  }
  return Math.max(MIN_RESET_ADVANCE_MS, Math.floor((durationMins * 60 * 1000) / 2));
}

function sameScopeList(
  previous: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): boolean {
  if (previous === undefined || next === undefined) return previous === next;
  const previousSet = new Set(previous);
  const nextSet = new Set(next);
  if (previousSet.size !== nextSet.size) return false;
  for (const entry of nextSet) {
    if (!previousSet.has(entry)) return false;
  }
  return true;
}

function sameWindowScope(
  seen: ServerProviderUsageWindow,
  window: ServerProviderUsageWindow,
): boolean {
  return (
    sameScopeList(seen.modelIds, window.modelIds) &&
    sameScopeList(seen.providerIds, window.providerIds)
  );
}

function windowResetObserved(
  seen: ServerProviderUsageWindow,
  window: ServerProviderUsageWindow,
): boolean {
  if (spent(window) || !sameWindowScope(seen, window)) return false;
  const drop = seen.usedPercent - window.usedPercent;
  if (spent(seen)) {
    if (drop >= 1) return true;
  } else if (
    (Math.round(window.usedPercent) === 0 &&
      seen.usedPercent >= MIN_UNSPENT_RESET_TO_ZERO_PERCENT) ||
    (seen.usedPercent >= NEAR_EXHAUSTED_PERCENT && drop >= MIN_NEAR_EXHAUSTED_DROP_PERCENT)
  ) {
    return true;
  }
  if (seen.usedPercent < 1 || window.usedPercent > seen.usedPercent) return false;
  const wasReset = seen.resetsAt === undefined ? null : Date.parse(seen.resetsAt);
  const nowReset = window.resetsAt === undefined ? null : Date.parse(window.resetsAt);
  return (
    wasReset !== null &&
    nowReset !== null &&
    Number.isFinite(wasReset) &&
    Number.isFinite(nowReset) &&
    nowReset - wasReset >= minResetAdvanceMs(seen, window)
  );
}

function observedWindowChanges(
  previous: ServerProviderUsageLimits | undefined,
  next: ServerProviderUsageLimits,
): {
  readonly observed: ReadonlyArray<string>;
  readonly invalidated: ReadonlyArray<string>;
} {
  if (
    previous === undefined ||
    previous.unavailable !== undefined ||
    (previous.credentialFingerprint !== undefined &&
      next.credentialFingerprint !== undefined &&
      previous.credentialFingerprint !== next.credentialFingerprint)
  ) {
    return { observed: [], invalidated: [] };
  }
  const before = new Map(previous.windows.map((window) => [window.id, window]));
  const observed: Array<string> = [];
  const invalidated: Array<string> = [];
  for (const window of next.windows) {
    const seen = before.get(window.id);
    if (seen === undefined) continue;
    if (!sameWindowScope(seen, window)) {
      invalidated.push(window.id);
      continue;
    }
    if (windowResetObserved(seen, window)) {
      observed.push(window.id);
    }
  }
  return { observed, invalidated };
}

const mergeLimits = (
  previous: ServerProviderUsageLimits | undefined,
  next: ServerProviderUsageLimits,
): ServerProviderUsageLimits => {
  if (previous === undefined || previous.unavailable !== undefined) return next;
  if (next.unavailable !== undefined) {
    switch (next.unavailable.reason) {
      case "probeFailed":
        return previous;
      case "unsupported":
        return next;
    }
  }
  if (
    previous.credentialFingerprint !== undefined &&
    next.credentialFingerprint !== undefined &&
    previous.credentialFingerprint !== next.credentialFingerprint
  ) {
    return next;
  }
  const reported = new Set(next.windows.map((window) => window.id));
  // Carry forward omitted spent windows even past their old resetsAt so a partial probe
  // omitting a blocked window is never misread as positive evidence that the window refilled.
  const carried = previous.windows.filter((window) => !reported.has(window.id) && spent(window));
  return carried.length === 0 ? next : { ...next, windows: [...next.windows, ...carried] };
};

/**
 * Selects the specific blocking usage window for a rate-limited thread so a shorter window
 * (e.g. 5h session) resetting does not falsely wake a thread blocked on a spent weekly or
 * model-specific window.
 */
export function selectBlockingQuotaWindow(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  failureResetAt: string | null,
  nowMs: number,
): ServerProviderUsageWindow | null {
  if (windows.length === 0) return null;
  const spentWindows = windows.filter(spent);
  if (spentWindows.length > 0) {
    // If multiple windows are spent, the thread cannot run until the latest-resetting spent window refills.
    let latest: ServerProviderUsageWindow | null = null;
    let latestMs = Number.NEGATIVE_INFINITY;
    for (const w of spentWindows) {
      const ms = w.resetsAt ? Date.parse(w.resetsAt) : Number.NEGATIVE_INFINITY;
      if (latest === null || (Number.isFinite(ms) && ms > latestMs)) {
        latest = w;
        latestMs = Number.isFinite(ms) ? ms : latestMs;
      }
    }
    return latest;
  }
  if (failureResetAt !== null) {
    const targetMs = Date.parse(failureResetAt);
    if (Number.isFinite(targetMs)) {
      let closest: ServerProviderUsageWindow | null = null;
      let closestDiff = Number.POSITIVE_INFINITY;
      for (const w of windows) {
        const ms = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
        if (!Number.isFinite(ms)) continue;
        const diff = Math.abs(ms - targetMs);
        if (diff <= 5 * 60_000 && diff < closestDiff) {
          closest = w;
          closestDiff = diff;
        }
      }
      if (closest !== null) return closest;
    }
  }
  if (windows.length === 1) return windows[0] ?? null;
  // Fallback when multiple windows exist and none explicitly shows spent yet: pick earliest future reset.
  let earliest: ServerProviderUsageWindow | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const w of windows) {
    const ms = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
    if (Number.isFinite(ms) && ms > nowMs && ms < earliestMs) {
      earliest = w;
      earliestMs = ms;
    }
  }
  return earliest;
}

export function observeLimitReport(
  previous: ReadonlyMap<ProviderInstanceId, ServerProviderUsageLimits>,
  next: ReadonlyMap<ProviderInstanceId, ServerProviderUsageLimits>,
  _nowMs?: number,
): {
  readonly observedWindows: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly spentWindows: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly invalidatedWindows: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly limits: ReadonlyMap<ProviderInstanceId, ServerProviderUsageLimits>;
} {
  const observedWindows = new Map<ProviderInstanceId, ReadonlyArray<string>>();
  const spentWindows = new Map<ProviderInstanceId, ReadonlyArray<string>>();
  const invalidatedWindows = new Map<ProviderInstanceId, ReadonlyArray<string>>();
  const limits = new Map<ProviderInstanceId, ServerProviderUsageLimits>();
  for (const [instanceId, reported] of next) {
    const current = mergeLimits(previous.get(instanceId), reported);
    limits.set(instanceId, current);
    if (current.unavailable !== undefined) continue;
    const spentIds = current.windows.filter(spent).map((window) => window.id);
    if (spentIds.length > 0) spentWindows.set(instanceId, spentIds);
    const changes = observedWindowChanges(previous.get(instanceId), current);
    if (changes.observed.length > 0) observedWindows.set(instanceId, changes.observed);
    if (changes.invalidated.length > 0) invalidatedWindows.set(instanceId, changes.invalidated);
  }
  return { observedWindows, spentWindows, invalidatedWindows, limits };
}

interface ProviderAccountIdentity {
  readonly fingerprint?: string;
  readonly workspaceId?: string;
  readonly profileId?: string;
  readonly email?: string;
  readonly endpoint?: string;
}

const IDENTITY_FIELDS = ["fingerprint", "workspaceId", "profileId", "email", "endpoint"] as const;

function normalizedIdentityField(
  value: string | null | undefined,
  lowercase = false,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return lowercase ? trimmed.toLowerCase() : trimmed;
}

function providerAccountIdentity(
  provider: Pick<ServerProvider, "auth" | "usageLimits">,
): ProviderAccountIdentity | undefined {
  if (provider.auth?.status === "unauthenticated") return undefined;
  const fingerprint = normalizedIdentityField(provider.usageLimits?.credentialFingerprint);
  const workspaceId = normalizedIdentityField(provider.auth?.workspaceId);
  const profileId = normalizedIdentityField(provider.auth?.profileId);
  const email = normalizedIdentityField(provider.auth?.email, true);
  const endpoint = normalizedIdentityField(provider.auth?.endpoint);
  if (
    fingerprint === undefined &&
    workspaceId === undefined &&
    profileId === undefined &&
    email === undefined &&
    endpoint === undefined
  ) {
    return undefined;
  }
  return {
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(profileId === undefined ? {} : { profileId }),
    ...(email === undefined ? {} : { email }),
    ...(endpoint === undefined ? {} : { endpoint }),
  };
}

function accountIdentitiesMatch(
  previous: ProviderAccountIdentity,
  next: ProviderAccountIdentity,
): boolean {
  let shared = 0;
  for (const field of IDENTITY_FIELDS) {
    const prevValue = previous[field];
    const nextValue = next[field];
    if (prevValue !== undefined && nextValue !== undefined) {
      if (prevValue !== nextValue) return false;
      shared += 1;
    }
  }
  return shared > 0;
}

export function reconcileProviderAccountIdentity(input: {
  readonly prevLimits: ServerProviderUsageLimits | undefined;
  readonly prevId: ProviderAccountIdentity | undefined;
  readonly reported: ServerProviderUsageLimits;
  readonly nextId: ProviderAccountIdentity | undefined;
}): {
  readonly keepBaseline: boolean;
  readonly switched: boolean;
  readonly effectiveId: ProviderAccountIdentity | undefined;
} {
  const { prevLimits, prevId, reported, nextId } = input;
  const hadUsableBaseline = prevLimits !== undefined && prevLimits.unavailable === undefined;
  if (reported.unavailable !== undefined || !hadUsableBaseline) {
    return {
      keepBaseline: reported.unavailable?.reason === "probeFailed" && hadUsableBaseline,
      switched: false,
      effectiveId: nextId ?? prevId,
    };
  }
  const identityBroken =
    (prevId !== undefined && nextId !== undefined && !accountIdentitiesMatch(prevId, nextId)) ||
    (prevId !== undefined) !== (nextId !== undefined);
  if (identityBroken) {
    return { keepBaseline: false, switched: true, effectiveId: nextId };
  }
  return { keepBaseline: true, switched: false, effectiveId: nextId ?? prevId };
}

function providerDisplayLabel(
  provider: Pick<ServerProvider, "driver" | "displayName" | "instanceId">,
): string {
  return (
    provider.displayName?.trim() || PROVIDER_DISPLAY_NAMES[provider.driver] || provider.instanceId
  );
}

interface ProviderHubQuotaAccount {
  readonly key: string;
  readonly label: string;
  readonly limits: ServerProviderUsageLimits;
}

/**
 * The hub accounts a provider instance routes to, narrowed to readable accounts and filtered
 * to the windows that meter `model`. Returns null when the instance is not hub-routed.
 */
function providerHubQuotaAccounts(
  provider: ServerProvider,
  usageSources: ReadonlyArray<UsageLimitSourceSnapshot>,
  model: string | null = null,
): ReadonlyArray<ProviderHubQuotaAccount> | null {
  const target = resolveProviderUsageTarget(usageSources, provider, model);
  if (target.kind !== "hub") return null;
  const readable = new Set(target.readableAccounts);
  const accounts: Array<ProviderHubQuotaAccount> = [];
  for (const hub of target.hubs) {
    for (const account of hub.accounts) {
      if (!readable.has(account)) continue;
      accounts.push({
        key: `${hub.id}:${account.id}`,
        label: account.email ?? account.id,
        limits: account.usageLimits,
      });
    }
  }
  return accounts;
}

function forecastItemForWindow(
  window: ServerProviderUsageWindow,
  nowMs: number,
  summaryPrefix = "",
): EventSourceForecastItem | null {
  if (window.resetsAt === undefined) return null;
  const ms = Date.parse(window.resetsAt);
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  const windowLabel = window.label?.trim() || `${window.kind} window`;
  return {
    eventType: "quota.refilled",
    expectedAt: window.resetsAt,
    confidence: "exact",
    summary: `${summaryPrefix}${windowLabel} resets (${Math.round(window.usedPercent)}% used)`,
    metadata: {
      windowId: window.id,
      kind: window.kind,
      usedPercent: Math.round(window.usedPercent),
      ...(window.modelIds !== undefined ? { modelIds: window.modelIds } : {}),
    },
  };
}

function buildHubQuotaForecast(
  provider: Pick<ServerProvider, "driver" | "auth" | "usageLimits" | "usageRoutes">,
  usageSources: ReadonlyArray<UsageLimitSourceSnapshot>,
  hubAccounts: ReadonlyArray<ProviderHubQuotaAccount>,
  nowMs: number,
): {
  readonly nextFireAt: string | null;
  readonly forecast: ReadonlyArray<EventSourceForecastItem>;
} {
  const items: Array<EventSourceForecastItem> = [];
  for (const account of hubAccounts) {
    const blocking = account.limits.windows.some(spent)
      ? selectBlockingQuotaWindow(account.limits.windows, null, nowMs)
      : null;
    const windows = blocking !== null ? [blocking] : account.limits.windows;
    for (const window of windows) {
      const item = forecastItemForWindow(window, nowMs, `${account.label} `);
      if (item !== null) items.push(item);
    }
  }
  if (items.length === 0) {
    const fallbackReset = resolveUsageLimitResetAt(usageSources, provider, nowMs, null);
    if (fallbackReset !== null && Date.parse(fallbackReset) > nowMs) {
      items.push({
        eventType: "quota.refilled",
        expectedAt: fallbackReset,
        confidence: "estimated",
        summary: "Hub usage pool resets",
      });
    }
  }
  items.sort((a, b) => Date.parse(a.expectedAt) - Date.parse(b.expectedAt));
  return {
    nextFireAt: items[0]?.expectedAt ?? null,
    forecast: items,
  };
}

export function buildQuotaForecast(
  provider: Pick<ServerProvider, "driver" | "auth" | "usageLimits" | "usageRoutes">,
  usageSources: ReadonlyArray<UsageLimitSourceSnapshot>,
  nowMs: number,
): {
  readonly nextFireAt: string | null;
  readonly forecast: ReadonlyArray<EventSourceForecastItem>;
} {
  const items: Array<EventSourceForecastItem> = [];
  const limits = provider.usageLimits;
  if (limits !== undefined && limits.unavailable === undefined) {
    for (const window of limits.windows) {
      const item = forecastItemForWindow(window, nowMs);
      if (item !== null) items.push(item);
    }
  }
  if (items.length === 0) {
    const fallbackReset = resolveUsageLimitResetAt(usageSources, provider, nowMs, null);
    if (fallbackReset !== null && Date.parse(fallbackReset) > nowMs) {
      items.push({
        eventType: "quota.refilled",
        expectedAt: fallbackReset,
        confidence: "estimated",
        summary: "Hub usage pool resets",
      });
    }
  }
  items.sort((a, b) => Date.parse(a.expectedAt) - Date.parse(b.expectedAt));
  return {
    nextFireAt: items[0]?.expectedAt ?? null,
    forecast: items,
  };
}

const isUsageLimitSignal = (event: OrchestrationV2DomainEvent) =>
  (event.type === "turn-item.updated" &&
    event.payload.type === "error" &&
    event.payload.failure.class === "usage_limit") ||
  (event.type === "turn-item.updated" &&
    event.payload.type === "subagent" &&
    !isOrchestrationV2WorkActive(event.payload.status)) ||
  (event.type === "run.updated" && event.payload.status === "failed") ||
  (event.type === "runtime-request.updated" && event.payload.status !== "pending");

const logUnlessInterrupted = (message: string) => (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning(message, { cause });

interface QuotaTrackerState {
  readonly seen: ReadonlyMap<ProviderInstanceId, ServerProviderUsageLimits>;
  readonly seenHubAccounts: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyMap<string, ServerProviderUsageLimits>
  >;
  readonly seenWindowIds: ReadonlyMap<ProviderInstanceId, ReadonlySet<string>>;
  readonly lastRefilledAtByWindow: ReadonlyMap<string, number>;
  readonly identities: ReadonlyMap<ProviderInstanceId, ProviderAccountIdentity>;
  readonly syncedSourceIds: ReadonlySet<EventSourceId>;
  readonly emittedExpiryKeys: ReadonlySet<string>;
}

const isUsableHubAccount = (limits: ServerProviderUsageLimits) =>
  limits.unavailable === undefined && limits.windows.length > 0 && !limits.windows.some(spent);

const MAX_CONSECUTIVE_ZERO_PROGRESS_RESUMES = 2;

export const make = Effect.gen(function* () {
  const eventBus = yield* EventBusService.EventBusService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const usageSources = yield* UsageLimitSources.UsageLimitSources;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;

  const stateRef = yield* Ref.make<QuotaTrackerState>({
    seen: new Map(),
    seenHubAccounts: new Map(),
    seenWindowIds: new Map(),
    lastRefilledAtByWindow: new Map(),
    identities: new Map(),
    syncedSourceIds: new Set(),
    emittedExpiryKeys: new Set(),
  });
  // Zero-progress loop guard: tracks consecutive quota-resume arms per thread until a run completes.
  const loopGuardRef = yield* Ref.make<
    ReadonlyMap<
      ThreadId,
      { readonly lastRunId: RunId; readonly lastResetAt: string | null; readonly count: number }
    >
  >(new Map());
  const syncPermit = yield* Semaphore.make(1);

  const syncProviders = Effect.fn("QuotaRefillSource.syncProviders")(function* (
    providerList: ReadonlyArray<ServerProvider>,
    usageSourceList: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const nowDt = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowDt);
    const nowIso = DateTime.formatIso(nowDt);

    const nextLimits = new Map<ProviderInstanceId, ServerProviderUsageLimits>();
    const nextIdentities = new Map<ProviderInstanceId, ProviderAccountIdentity>();
    const activeSourceIds = new Set<EventSourceId>();
    const toEmit: Array<{
      readonly provider: ServerProvider;
      readonly windowIds: ReadonlyArray<string>;
      readonly newExpiryKeys: ReadonlyArray<string>;
      readonly refilledBaselineKeys: ReadonlyArray<string>;
    }> = [];
    const nextSeenHubAccounts = new Map<
      ProviderInstanceId,
      ReadonlyMap<string, ServerProviderUsageLimits>
    >();
    const providerHubAccounts = new Map<
      ProviderInstanceId,
      ReadonlyArray<ProviderHubQuotaAccount> | null
    >();
    const clearBaselineKeysByInstance = new Map<ProviderInstanceId, Set<string>>();
    const addClearBaselineKey = (instanceId: ProviderInstanceId, key: string) => {
      const keys = clearBaselineKeysByInstance.get(instanceId) ?? new Set<string>();
      keys.add(key);
      clearBaselineKeysByInstance.set(instanceId, keys);
    };

    const currentState = yield* Ref.get(stateRef);
    const previousSeen = new Map<ProviderInstanceId, ServerProviderUsageLimits>();
    const effectiveIdentities = new Map<ProviderInstanceId, ProviderAccountIdentity>();
    const switchedInstances = new Set<ProviderInstanceId>();

    for (const provider of providerList) {
      providerHubAccounts.set(
        provider.instanceId,
        providerHubQuotaAccounts(provider, usageSourceList),
      );
      if (provider.auth?.status === "unauthenticated" || provider.usageLimits === undefined) {
        continue;
      }
      const nextId = providerAccountIdentity(provider);
      const reconciled = reconcileProviderAccountIdentity({
        prevLimits: currentState.seen.get(provider.instanceId),
        prevId: currentState.identities.get(provider.instanceId),
        reported: provider.usageLimits,
        nextId,
      });
      if (reconciled.effectiveId !== undefined) {
        effectiveIdentities.set(provider.instanceId, reconciled.effectiveId);
      }
      if (reconciled.switched) switchedInstances.add(provider.instanceId);
      if (reconciled.keepBaseline) {
        const prev = currentState.seen.get(provider.instanceId);
        if (prev !== undefined) previousSeen.set(provider.instanceId, prev);
      }
      nextLimits.set(provider.instanceId, provider.usageLimits);
      if (nextId !== undefined) nextIdentities.set(provider.instanceId, nextId);
    }

    const report = observeLimitReport(previousSeen, nextLimits, nowMs);
    const nextEmittedExpiryKeys = new Set(currentState.emittedExpiryKeys);

    for (const provider of providerList) {
      const sourceId = quotaRefillSourceId(provider.instanceId);
      const hubAccounts = providerHubAccounts.get(provider.instanceId) ?? null;
      const hasLocalLiveLimits =
        provider.enabled !== false &&
        provider.auth?.status !== "unauthenticated" &&
        provider.usageLimits !== undefined &&
        provider.usageLimits.unavailable === undefined;
      const hasHubLiveLimits =
        provider.enabled !== false && hubAccounts !== null && hubAccounts.length > 0;
      const useHubForProvider = hasHubLiveLimits && !hasLocalLiveLimits;
      const hasLiveLimits = hasLocalLiveLimits || hasHubLiveLimits;
      if (!hasLiveLimits) {
        if (provider.enabled !== false && hubAccounts !== null) {
          const previousHub = currentState.seenHubAccounts.get(provider.instanceId);
          if (previousHub !== undefined) {
            nextSeenHubAccounts.set(provider.instanceId, previousHub);
          }
        }
        if (currentState.syncedSourceIds.has(sourceId)) {
          yield* eventBus
            .syncSystemSource({
              id: sourceId,
              name: `${providerDisplayLabel(provider)} quota refill`,
              icon: "gauge",
              enabled: false,
              scope: { kind: "global" },
              config: { kind: "quota_refill", providerInstanceId: provider.instanceId },
              defaultUrgency: 3,
              nextFireAt: null,
              forecast: [],
            })
            .pipe(Effect.ignore);
        }
        continue;
      }

      activeSourceIds.add(sourceId);
      const { nextFireAt, forecast } = hasLocalLiveLimits
        ? buildQuotaForecast(provider, usageSourceList, nowMs)
        : buildHubQuotaForecast(provider, usageSourceList, hubAccounts!, nowMs);
      yield* eventBus
        .syncSystemSource({
          id: sourceId,
          name: `${providerDisplayLabel(provider)} quota refill`,
          icon: "gauge",
          enabled: true,
          scope: { kind: "global" },
          config: { kind: "quota_refill", providerInstanceId: provider.instanceId },
          defaultUrgency: 3,
          nextFireAt,
          forecast,
        })
        .pipe(Effect.ignore);

      if (useHubForProvider && hubAccounts !== null) {
        const previousHub = currentState.seenHubAccounts.get(provider.instanceId);
        const currentHubSeen = new Map<string, ServerProviderUsageLimits>();
        const mergedHubAccounts: Array<{
          readonly account: ProviderHubQuotaAccount;
          readonly limits: ServerProviderUsageLimits;
        }> = [];
        const hubObservedWindowIds = new Set<string>();
        const hubExpiryKeys: Array<string> = [];
        const hubRefilledBaselineKeys = new Set<string>();

        for (const account of hubAccounts) {
          const prev = previousHub?.get(account.key);
          const merged = mergeLimits(prev, account.limits);
          currentHubSeen.set(account.key, merged);
          mergedHubAccounts.push({ account, limits: merged });
          if (prev === undefined || prev.unavailable !== undefined) continue;
          const observed = observedWindowChanges(prev, merged).observed;
          const currentWindowIds = new Set(merged.windows.map((window) => window.id));
          const currentSpentIds = new Set(merged.windows.filter(spent).map((window) => window.id));
          const expiredIds: Array<string> = [];
          for (const prevWindow of prev.windows) {
            if (!spent(prevWindow) || prevWindow.resetsAt === undefined) continue;
            const resetMs = Date.parse(prevWindow.resetsAt);
            const expiryKey = `${provider.instanceId}:${account.key}:${prevWindow.id}:${prevWindow.resetsAt}`;
            if (
              Number.isFinite(resetMs) &&
              resetMs <= nowMs &&
              currentWindowIds.has(prevWindow.id) &&
              !currentSpentIds.has(prevWindow.id) &&
              !nextEmittedExpiryKeys.has(expiryKey)
            ) {
              hubExpiryKeys.push(expiryKey);
              expiredIds.push(prevWindow.id);
            }
          }
          const accountRefilledIds = [...new Set([...observed, ...expiredIds])];
          if (accountRefilledIds.length > 0 && isUsableHubAccount(merged)) {
            for (const windowId of accountRefilledIds) {
              hubObservedWindowIds.add(windowId);
            }
            for (const window of merged.windows) {
              hubRefilledBaselineKeys.add(`${account.key}:${window.id}`);
            }
          } else {
            for (const windowId of accountRefilledIds) {
              addClearBaselineKey(provider.instanceId, `${account.key}:${windowId}`);
            }
          }
        }
        for (const { account, limits } of mergedHubAccounts) {
          for (const window of limits.windows) {
            if (spent(window)) {
              addClearBaselineKey(provider.instanceId, `${account.key}:${window.id}`);
            }
          }
        }

        const hasUnseenHub =
          previousHub === undefined ||
          hubAccounts.some((account) => {
            const prev = previousHub.get(account.key);
            if (prev === undefined) return true;
            const prevIds = new Set(prev.windows.map((window) => window.id));
            return account.limits.windows.some((window) => !prevIds.has(window.id));
          });
        if (previousHub === undefined || hasUnseenHub) {
          const persistedRuntimeJson = yield* eventBus
            .getSourceRuntimeState(sourceId)
            .pipe(Effect.orElseSucceed(() => null));
          const persistedRuntime =
            persistedRuntimeJson !== null
              ? decodeQuotaRuntimeStateOption(persistedRuntimeJson)
              : Option.none();
          const unspentBaselines = Option.isSome(persistedRuntime)
            ? persistedRuntime.value.unspentArmBaselines
            : {};
          const activeResumeListeners = yield* eventBus
            .listActiveListenersBySource(sourceId)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
          for (const listener of activeResumeListeners) {
            if (listener.systemKind !== "quota_resume") continue;
            const windowFilter = listener.filters.find(
              (filter) => filter.fieldPath === "windowIds" && typeof filter.equals === "string",
            );
            const targetWindowId =
              windowFilter !== undefined && typeof windowFilter.equals === "string"
                ? windowFilter.equals
                : null;
            for (const { account, limits } of mergedHubAccounts) {
              if (!isUsableHubAccount(limits)) continue;
              if (
                targetWindowId !== null &&
                !limits.windows.some((window) => window.id === targetWindowId)
              ) {
                continue;
              }
              const accountBaselines = Object.entries(unspentBaselines).filter(([key]) =>
                key.startsWith(`${account.key}:`),
              );
              if (accountBaselines.length === 0) {
                for (const window of limits.windows) {
                  hubObservedWindowIds.add(window.id);
                }
                continue;
              }
              let resetObserved = false;
              for (const [key, baseline] of accountBaselines) {
                const windowId = key.slice(account.key.length + 1);
                if (targetWindowId !== null && windowId !== targetWindowId) continue;
                const currentWindow = limits.windows.find((window) => window.id === windowId);
                if (currentWindow === undefined) continue;
                const baselineResetMs =
                  baseline.resetsAt !== undefined ? Date.parse(baseline.resetsAt) : Number.NaN;
                resetObserved =
                  windowResetObserved(
                    {
                      ...currentWindow,
                      usedPercent: baseline.usedPercent,
                      ...(baseline.resetsAt !== undefined ? { resetsAt: baseline.resetsAt } : {}),
                    },
                    currentWindow,
                  ) ||
                  (Number.isFinite(baselineResetMs) && baselineResetMs <= nowMs);
                if (resetObserved) break;
              }
              if (resetObserved) {
                for (const window of limits.windows) {
                  if (targetWindowId === null || window.id === targetWindowId) {
                    hubObservedWindowIds.add(window.id);
                  }
                }
              }
            }
          }
        }

        nextSeenHubAccounts.set(provider.instanceId, currentHubSeen);
        const refilledWindowIds = [...hubObservedWindowIds];
        if (refilledWindowIds.length > 0) {
          toEmit.push({
            provider,
            windowIds: refilledWindowIds,
            newExpiryKeys: hubExpiryKeys,
            refilledBaselineKeys: [...hubRefilledBaselineKeys],
          });
        }
      }

      if (!switchedInstances.has(provider.instanceId) && hasLocalLiveLimits) {
        const observed = report.observedWindows.get(provider.instanceId) ?? [];
        const currentWindowIds = new Set(provider.usageLimits.windows.map((w) => w.id));
        // Also emit once when a previously spent window's reset clock passes and the latest live
        // reading explicitly reports that window as no longer spent.
        const prevLimits = previousSeen.get(provider.instanceId);
        const expiredSpentWindowIds: Array<string> = [];
        const providerExpiryKeys: Array<string> = [];
        if (prevLimits !== undefined && prevLimits.unavailable === undefined) {
          const currentSpentIds = new Set(report.spentWindows.get(provider.instanceId) ?? []);
          for (const prevWindow of prevLimits.windows) {
            if (!spent(prevWindow) || prevWindow.resetsAt === undefined) continue;
            const resetMs = Date.parse(prevWindow.resetsAt);
            const expiryKey = `${provider.instanceId}:${prevWindow.id}:${prevWindow.resetsAt}`;
            if (
              Number.isFinite(resetMs) &&
              resetMs <= nowMs &&
              currentWindowIds.has(prevWindow.id) &&
              !currentSpentIds.has(prevWindow.id) &&
              !nextEmittedExpiryKeys.has(expiryKey)
            ) {
              providerExpiryKeys.push(expiryKey);
              expiredSpentWindowIds.push(prevWindow.id);
            }
          }
        }
        // Startup / reconnect recovery: track per-window observation baselines so even if the
        // first live reading after restart is partial and omits a blocked window (e.g. `weekly`),
        // a later reading that first observes that window unspent still recovers the snooze.
        const recoveredWindowIds: Array<string> = [];
        const priorSeenWindows = currentState.seenWindowIds.get(provider.instanceId);
        const hasUnseenWindow =
          priorSeenWindows === undefined ||
          provider.usageLimits.windows.some((w) => !priorSeenWindows.has(w.id));
        if ((prevLimits === undefined || hasUnseenWindow) && provider.usageLimits !== undefined) {
          const currentSpentIds = new Set(report.spentWindows.get(provider.instanceId) ?? []);
          const currentById = new Map(provider.usageLimits.windows.map((w) => [w.id, w] as const));
          const persistedRuntimeJson = yield* eventBus
            .getSourceRuntimeState(sourceId)
            .pipe(Effect.orElseSucceed(() => null));
          const persistedRuntime =
            persistedRuntimeJson !== null
              ? decodeQuotaRuntimeStateOption(persistedRuntimeJson)
              : Option.none();
          const unspentBaselines = Option.isSome(persistedRuntime)
            ? persistedRuntime.value.unspentArmBaselines
            : {};
          const activeResumeListeners = yield* eventBus
            .listActiveListenersBySource(sourceId)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
          for (const listener of activeResumeListeners) {
            if (listener.systemKind !== "quota_resume") continue;
            const windowFilter = listener.filters.find(
              (f) => f.fieldPath === "windowIds" && typeof f.equals === "string",
            );
            if (windowFilter !== undefined && typeof windowFilter.equals === "string") {
              const targetWindowId = windowFilter.equals;
              if (
                !(priorSeenWindows?.has(targetWindowId) ?? false) &&
                currentWindowIds.has(targetWindowId) &&
                !currentSpentIds.has(targetWindowId)
              ) {
                const unspentBaseline = unspentBaselines[targetWindowId];
                const currentWindow = currentById.get(targetWindowId);
                if (unspentBaseline !== undefined && currentWindow !== undefined) {
                  // Listeners armed on an unspent window only recover on restart if the window
                  // actually observed a reset drop/advance or its persisted resetsAt passed.
                  const baselineResetMs =
                    unspentBaseline.resetsAt !== undefined
                      ? Date.parse(unspentBaseline.resetsAt)
                      : Number.NaN;
                  const resetObserved =
                    windowResetObserved(
                      {
                        ...currentWindow,
                        usedPercent: unspentBaseline.usedPercent,
                        ...(unspentBaseline.resetsAt !== undefined
                          ? { resetsAt: unspentBaseline.resetsAt }
                          : {}),
                      },
                      currentWindow,
                    ) ||
                    (Number.isFinite(baselineResetMs) && baselineResetMs <= nowMs);
                  if (resetObserved) {
                    recoveredWindowIds.push(targetWindowId);
                  }
                } else {
                  recoveredWindowIds.push(targetWindowId);
                }
              }
            } else if (
              prevLimits === undefined &&
              currentWindowIds.size > 0 &&
              currentSpentIds.size === 0
            ) {
              for (const id of currentWindowIds) {
                recoveredWindowIds.push(id);
              }
            }
          }
        }
        const refilledWindowIds = [
          ...new Set([...observed, ...expiredSpentWindowIds, ...recoveredWindowIds]),
        ];
        if (refilledWindowIds.length > 0) {
          toEmit.push({
            provider,
            windowIds: refilledWindowIds,
            newExpiryKeys: providerExpiryKeys,
            refilledBaselineKeys: [],
          });
        }
      }
    }

    // Disable sources for providers that were removed from ProviderRegistry.
    for (const oldSourceId of currentState.syncedSourceIds) {
      if (activeSourceIds.has(oldSourceId)) continue;
      const existing = yield* eventBus
        .getSource(oldSourceId)
        .pipe(Effect.orElseSucceed(() => null));
      if (existing !== null && existing.enabled) {
        yield* eventBus
          .syncSystemSource({
            id: existing.id,
            name: existing.name,
            icon: existing.icon ?? "gauge",
            enabled: false,
            scope: existing.scope,
            config: existing.config,
            defaultUrgency: existing.defaultUrgency,
            nextFireAt: null,
            forecast: [],
          })
          .pipe(Effect.ignore);
      }
    }

    // Durable publication MUST precede advancing observation state so a failed append retries
    // on the next sync instead of losing a genuine quota refill.
    const failedInstances = new Set<ProviderInstanceId>();
    const nextLastRefilledAtByWindow = new Map<string, number>();
    for (const [windowKey, refilledMs] of currentState.lastRefilledAtByWindow) {
      const separatorIdx = windowKey.indexOf(":");
      const instancePrefix = separatorIdx === -1 ? windowKey : windowKey.slice(0, separatorIdx);
      if (!switchedInstances.has(instancePrefix as ProviderInstanceId)) {
        nextLastRefilledAtByWindow.set(windowKey, refilledMs);
      }
    }
    for (const { provider, windowIds, newExpiryKeys, refilledBaselineKeys } of toEmit) {
      const label = providerDisplayLabel(provider);
      const emitResult = yield* eventBus
        .emit(
          {
            sourceId: quotaRefillSourceId(provider.instanceId),
            eventType: "quota.refilled",
            scope: { kind: "global" },
            urgency: 3,
            title: `${label} quota refilled`,
            payload: {
              providerInstanceId: provider.instanceId,
              windowIds,
              observedAt: nowIso,
            },
          },
          { authority: { kind: "system" } },
        )
        .pipe(Effect.result);
      if (emitResult._tag === "Failure") {
        failedInstances.add(provider.instanceId);
        yield* Effect.logWarning("quota refill publication failed; keeping prior baseline", {
          providerInstanceId: provider.instanceId,
          windowIds,
          error: emitResult.failure.message,
        });
      } else {
        for (const windowId of windowIds) {
          nextLastRefilledAtByWindow.set(`${provider.instanceId}:${windowId}`, nowMs);
        }
        for (const key of newExpiryKeys) {
          nextEmittedExpiryKeys.add(key);
        }
        // Clear any stale unspent-window arm baselines for windows that just refilled.
        const refilledSourceId = quotaRefillSourceId(provider.instanceId);
        const existingRuntimeJson = yield* eventBus
          .getSourceRuntimeState(refilledSourceId)
          .pipe(Effect.orElseSucceed(() => null));
        const existingRuntime =
          existingRuntimeJson !== null
            ? decodeQuotaRuntimeStateOption(existingRuntimeJson)
            : Option.none();
        if (Option.isSome(existingRuntime)) {
          const remainingBaselines = { ...existingRuntime.value.unspentArmBaselines };
          let removedAny = false;
          for (const windowId of windowIds) {
            if (windowId in remainingBaselines) {
              delete remainingBaselines[windowId];
              removedAny = true;
            }
          }
          for (const key of refilledBaselineKeys) {
            if (key in remainingBaselines) {
              delete remainingBaselines[key];
              removedAny = true;
            }
          }
          if (removedAny) {
            const encodedOpt = encodeQuotaRuntimeStateOption({
              unspentArmBaselines: remainingBaselines,
              ...(existingRuntime.value.threadLoopGuards !== undefined
                ? { threadLoopGuards: existingRuntime.value.threadLoopGuards }
                : {}),
            });
            if (Option.isSome(encodedOpt)) {
              yield* eventBus
                .setSourceRuntimeState(refilledSourceId, encodedOpt.value)
                .pipe(Effect.ignore);
            }
          }
        }
      }
    }

    // Clear stale unspent-window baselines for any window currently observed as spent (100%)
    // so a later spent -> refilled restart recovery never compares against an older unspent cycle.
    for (const [instanceId, spentIds] of report.spentWindows) {
      if (spentIds.length === 0) continue;
      for (const windowId of spentIds) {
        addClearBaselineKey(instanceId, windowId);
      }
    }
    for (const [instanceId, clearKeys] of clearBaselineKeysByInstance) {
      if (clearKeys.size === 0) continue;
      const spentSourceId = quotaRefillSourceId(instanceId);
      const existingRuntimeJson = yield* eventBus
        .getSourceRuntimeState(spentSourceId)
        .pipe(Effect.orElseSucceed(() => null));
      const existingRuntime =
        existingRuntimeJson !== null
          ? decodeQuotaRuntimeStateOption(existingRuntimeJson)
          : Option.none();
      if (Option.isSome(existingRuntime)) {
        const remainingBaselines = { ...existingRuntime.value.unspentArmBaselines };
        let removedAny = false;
        for (const key of clearKeys) {
          if (key in remainingBaselines) {
            delete remainingBaselines[key];
            removedAny = true;
          }
        }
        if (removedAny) {
          const encodedOpt = encodeQuotaRuntimeStateOption({
            unspentArmBaselines: remainingBaselines,
            ...(existingRuntime.value.threadLoopGuards !== undefined
              ? { threadLoopGuards: existingRuntime.value.threadLoopGuards }
              : {}),
          });
          if (Option.isSome(encodedOpt)) {
            yield* eventBus
              .setSourceRuntimeState(spentSourceId, encodedOpt.value)
              .pipe(Effect.ignore);
          }
        }
      }
    }

    const committedSeen = new Map(report.limits);
    for (const failedId of failedInstances) {
      const prev = previousSeen.get(failedId);
      if (prev !== undefined) {
        committedSeen.set(failedId, prev);
      } else {
        committedSeen.delete(failedId);
      }
    }

    const committedSeenHubAccounts = new Map(nextSeenHubAccounts);
    for (const failedId of failedInstances) {
      const prev = currentState.seenHubAccounts.get(failedId);
      if (prev !== undefined) {
        committedSeenHubAccounts.set(failedId, prev);
      } else {
        committedSeenHubAccounts.delete(failedId);
      }
    }

    const committedSeenWindowIds = new Map<ProviderInstanceId, ReadonlySet<string>>();
    for (const [instanceId, ids] of currentState.seenWindowIds) {
      if (!switchedInstances.has(instanceId)) {
        committedSeenWindowIds.set(instanceId, ids);
      }
    }
    for (const [instanceId, limits] of committedSeen) {
      if (failedInstances.has(instanceId) || limits.unavailable !== undefined) continue;
      const merged = new Set(committedSeenWindowIds.get(instanceId) ?? []);
      for (const window of limits.windows) {
        merged.add(window.id);
      }
      committedSeenWindowIds.set(instanceId, merged);
    }

    yield* Ref.set(stateRef, {
      seen: committedSeen,
      seenHubAccounts: committedSeenHubAccounts,
      seenWindowIds: committedSeenWindowIds,
      lastRefilledAtByWindow: nextLastRefilledAtByWindow,
      identities: effectiveIdentities,
      syncedSourceIds: activeSourceIds,
      emittedExpiryKeys: nextEmittedExpiryKeys,
    });
  }, syncPermit.withPermits(1));

  const handleUsageLimitThread = Effect.fn("QuotaRefillSource.handleUsageLimitThread")(function* (
    threadId: ThreadId,
  ) {
    const nowDt = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowDt);

    // 1. Reconcile missing failure.resetAt from live UsageLimitSources / provider snapshots.
    const missingResetFailures = yield* projections
      .getUsageLimitFailuresWithoutReset(threadId)
      .pipe(Effect.orElseSucceed(() => []));
    let usageSourceList = yield* usageSources.current;
    for (const { run, item } of missingResetFailures) {
      yield* Effect.gen(function* () {
        const instance = yield* instances.getInstance(run.providerInstanceId);
        if (instance === undefined) return;
        const snapshot = yield* instance.snapshot.getSnapshot;
        const resetAt = resolveUsageLimitResetAt(
          usageSourceList,
          snapshot,
          nowMs,
          run.modelSelection.model,
        );
        if (resetAt === null) return;
        yield* eventSink.writeWithEffects({
          fillUsageLimitResetAtOnly: true,
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: item.threadId }),
              type: "turn-item.updated",
              threadId: item.threadId,
              runId: run.id,
              nodeId: item.nodeId ?? undefined,
              driver: instance.driverKind,
              providerInstanceId: run.providerInstanceId,
              occurredAt: nowDt,
              payload: { ...item, failure: { ...item.failure, resetAt } },
            },
          ],
          effects: [],
        });
      }).pipe(Effect.ignore);
    }

    // 2. Check autoResumeLimitedThreads setting.
    const preferences = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!preferences?.autoResumeLimitedThreads) return;

    const records = yield* threads
      .getThreadRecords(threadId, ["runs", "turnItems", "runtimeRequests", "providerThreads"])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return;
    const thread = records.thread;
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      records.runtimeRequests.some((req) => req.status === "pending")
    ) {
      return;
    }
    if (thread.lineage.parentThreadId !== null) {
      const parentRecords = yield* threads
        .getThreadRecords(thread.lineage.parentThreadId, ["subagents"])
        .pipe(Effect.orElseSucceed(() => null));
      if (parentRecords !== null) {
        const parent = parentRecords.thread;
        if (
          parent.deletedAt !== null ||
          parent.archivedAt !== null ||
          parent.settledOverride === "settled"
        ) {
          return;
        }
        const task = parentRecords.subagents.find((entry) => entry.childThreadId === threadId);
        if (
          task !== undefined &&
          (task.status === "cancelled" ||
            task.status === "interrupted" ||
            task.cancelledRunId !== undefined)
        ) {
          return;
        }
      }
    }
    const latestExecuted = records.runs
      .filter(
        (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
      )
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
    if (latestExecuted === undefined || latestExecuted.status !== "failed") return;
    if (latestExecuted.providerInstanceId !== thread.providerInstanceId) return;
    if (
      records.turnItems.some(
        (item) => item.type === "run_interrupt_request" && item.runId === latestExecuted.id,
      )
    ) {
      return;
    }
    const sourceId = quotaRefillSourceId(latestExecuted.providerInstanceId);
    const providerList = yield* providers.getProviders;
    const provider = providerList.find((p) => p.instanceId === latestExecuted.providerInstanceId);
    const localHasUsableLimits =
      provider !== undefined &&
      provider.usageLimits !== undefined &&
      provider.usageLimits.unavailable === undefined;
    if (provider !== undefined && !localHasUsableLimits) {
      const usageSourcesRefresh = (usageSources as { readonly refresh?: Effect.Effect<void> })
        .refresh;
      if (usageSourcesRefresh !== undefined) {
        yield* usageSourcesRefresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        usageSourceList = yield* usageSources.current;
      }
    }
    const hubQuotaAccounts =
      provider !== undefined && !localHasUsableLimits
        ? providerHubQuotaAccounts(provider, usageSourceList, latestExecuted.modelSelection.model)
        : null;
    const useHubQuota = hubQuotaAccounts !== null && hubQuotaAccounts.length > 0;

    const existingResumeListener = yield* eventBus
      .getListener(quotaResumeListenerId(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (existingResumeListener?.enabled === true) {
      // A fallback timer from an older run was keyed to one account's reset cycle.
      // Re-arm hub-routed threads on the shared hub source instead.
      if (!(useHubQuota && existingResumeListener.sourceId !== sourceId)) return;
    }
    if (latestExecuted.completedAt !== null) {
      const completedMs = DateTime.toEpochMillis(latestExecuted.completedAt);
      if (
        thread.lastSnoozeWakeAt != null &&
        DateTime.toEpochMillis(thread.lastSnoozeWakeAt) >= completedMs
      ) {
        return;
      }
    }

    const pendingTasks = derivePendingBackgroundWork({
      latestRun: latestExecuted,
      providerThreads: records.providerThreads,
      turnItems: records.turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
      runs: records.runs,
      pullRequests: thread.pullRequests,
      awaitedEventListeners: thread.awaitedEventListeners,
      awaitedEventListenerIds: thread.awaitedEventListenerIds,
    });
    if (waitingOnAgents({ pendingBackgroundTasks: pendingTasks })) return;

    const failure = latestRootProviderFailure(latestExecuted, records.turnItems);
    if (failure?.class !== "usage_limit") return;

    const runCompletedMs = DateTime.toEpochMillis(
      latestExecuted.completedAt ?? latestExecuted.requestedAt,
    );
    const resetAt = failure.resetAt ?? null;
    const resetMs = resetAt === null ? Number.NaN : Date.parse(resetAt);
    const hasValidFutureReset =
      Number.isFinite(resetMs) && resetMs > runCompletedMs && resetMs > nowMs;

    const existingRuntimeJson = yield* eventBus
      .getSourceRuntimeState(sourceId)
      .pipe(Effect.orElseSucceed(() => null));
    const existingRuntimeDecoded =
      existingRuntimeJson !== null
        ? decodeQuotaRuntimeStateOption(existingRuntimeJson)
        : Option.none();
    const persistedGuard = Option.isSome(existingRuntimeDecoded)
      ? existingRuntimeDecoded.value.threadLoopGuards?.[threadId]
      : undefined;

    // Durable + in-memory zero-progress & opt-out loop guard: never re-arm the same failed run
    // (including across server restarts after user dismiss/unsnooze) or exceed max retries in one window.
    const priorGuard =
      (yield* Ref.get(loopGuardRef)).get(threadId) ??
      (persistedGuard !== undefined
        ? {
            lastRunId: persistedGuard.lastRunId as RunId,
            lastResetAt: persistedGuard.lastResetAt,
            count: persistedGuard.count,
          }
        : undefined);
    const upgradingExistingListener = existingResumeListener?.enabled === true;
    const upgradingSameRun =
      upgradingExistingListener && priorGuard?.lastRunId === latestExecuted.id;
    if (priorGuard !== undefined) {
      if (priorGuard.lastRunId === latestExecuted.id && !upgradingExistingListener) return;
      if (
        priorGuard.count >= MAX_CONSECUTIVE_ZERO_PROGRESS_RESUMES &&
        (resetAt === null || priorGuard.lastResetAt === resetAt)
      ) {
        return;
      }
    }

    const persistLoopGuardAndBaseline = Effect.fn("QuotaRefillSource.persistLoopGuardAndBaseline")(
      function* (input: {
        readonly runId: RunId;
        readonly resetAt: string | null;
        readonly count: number;
        readonly unspentWindow?: ServerProviderUsageWindow | undefined;
        readonly unspentWindows?: ReadonlyArray<{
          readonly key: string;
          readonly window: ServerProviderUsageWindow;
        }>;
        readonly clearUnspentWindowId?: string | undefined;
        readonly clearWindowKeys?: ReadonlyArray<string>;
      }) {
        yield* Ref.update(loopGuardRef, (map) => {
          const next = new Map(map);
          next.set(threadId, {
            lastRunId: input.runId,
            lastResetAt: input.resetAt,
            count: input.count,
          });
          return next;
        });
        const latestJson = yield* eventBus
          .getSourceRuntimeState(sourceId)
          .pipe(Effect.orElseSucceed(() => null));
        const latestDecoded =
          latestJson !== null ? decodeQuotaRuntimeStateOption(latestJson) : Option.none();
        const nextBaselines = {
          ...(Option.isSome(latestDecoded) ? latestDecoded.value.unspentArmBaselines : {}),
          ...(input.unspentWindow !== undefined
            ? {
                [input.unspentWindow.id]: {
                  usedPercent: input.unspentWindow.usedPercent,
                  ...(input.unspentWindow.resetsAt !== undefined
                    ? { resetsAt: input.unspentWindow.resetsAt }
                    : {}),
                },
              }
            : {}),
        };
        for (const entry of input.unspentWindows ?? []) {
          nextBaselines[entry.key] = {
            usedPercent: entry.window.usedPercent,
            ...(entry.window.resetsAt !== undefined ? { resetsAt: entry.window.resetsAt } : {}),
          };
        }
        if (input.clearUnspentWindowId !== undefined) {
          delete nextBaselines[input.clearUnspentWindowId];
        }
        for (const key of input.clearWindowKeys ?? []) {
          delete nextBaselines[key];
        }
        const nextThreadLoopGuards = {
          ...(Option.isSome(latestDecoded) ? (latestDecoded.value.threadLoopGuards ?? {}) : {}),
          [threadId]: {
            lastRunId: input.runId,
            lastResetAt: input.resetAt,
            count: input.count,
          },
        };
        const encodedOpt = encodeQuotaRuntimeStateOption({
          unspentArmBaselines: nextBaselines,
          threadLoopGuards: nextThreadLoopGuards,
        });
        if (Option.isSome(encodedOpt)) {
          yield* eventBus.setSourceRuntimeState(sourceId, encodedOpt.value).pipe(Effect.ignore);
        }
      },
    );

    const modelWindows = localHasUsableLimits
      ? usageWindowsForModel(
          { driver: provider.driver, usageLimits: provider.usageLimits },
          latestExecuted.modelSelection.model,
        )
      : [];
    const hasLiveUsageWindow = modelWindows.length > 0;

    const blockingWindow =
      hasLiveUsageWindow && provider !== undefined
        ? selectBlockingQuotaWindow(modelWindows, resetAt, nowMs)
        : null;

    // Hub-routed provider: resume as soon as ANY routed account has quota, not when one
    // account's reset cycle (or a proxy error's reset timestamp) finally lands.
    if (useHubQuota && provider !== undefined && hubQuotaAccounts !== null) {
      const label = providerDisplayLabel(provider);
      const accounts = hubQuotaAccounts.filter((account) => account.limits.windows.length > 0);
      if (accounts.length > 0) {
        const usableAccounts = accounts.filter((account) => isUsableHubAccount(account.limits));
        const { nextFireAt, forecast } = buildHubQuotaForecast(
          provider,
          usageSourceList,
          accounts,
          nowMs,
        );
        let earliestPoolResetMs = Number.POSITIVE_INFINITY;
        for (const account of accounts) {
          const accountBlocking =
            selectBlockingQuotaWindow(account.limits.windows, resetAt, nowMs) ?? null;
          if (accountBlocking?.resetsAt === undefined) continue;
          const candidateMs = Date.parse(accountBlocking.resetsAt);
          if (Number.isFinite(candidateMs) && candidateMs < earliestPoolResetMs) {
            earliestPoolResetMs = candidateMs;
          }
        }
        const poolResetAt = Number.isFinite(earliestPoolResetMs)
          ? DateTime.formatIso(DateTime.makeUnsafe(earliestPoolResetMs))
          : null;
        const listenerNextFireAt =
          usableAccounts.length > 0
            ? (poolResetAt ?? nextFireAt)
            : (poolResetAt ?? (hasValidFutureReset ? resetAt : nextFireAt));
        yield* eventBus
          .syncSystemSource({
            id: sourceId,
            name: `${label} quota refill`,
            icon: "gauge",
            enabled: true,
            scope: { kind: "global" },
            config: { kind: "quota_refill", providerInstanceId: provider.instanceId },
            defaultUrgency: 3,
            nextFireAt,
            forecast,
          })
          .pipe(Effect.ignore);
        const upserted = yield* eventBus
          .upsertListener(
            {
              id: quotaResumeListenerId(threadId),
              name: `Resume after ${label} quota refill`,
              enabled: true,
              once: true,
              awaitMode: "snoozed",
              blocking: true,
              owner: { kind: "thread", threadId },
              scope: { kind: "global" },
              sourceId,
              eventTypePattern: "quota.refilled",
              filters: [],
              action: {
                kind: "thread_wake",
                threadId,
                promptTemplate: "Continue where you left off.",
              },
              runtimeModeCeiling: thread.runtimeMode,
              interactionModeCeiling: thread.interactionMode,
            },
            {
              systemKind: "quota_resume",
              pairedEventId: null,
              nextFireAt: listenerNextFireAt,
              authority: { kind: "system" },
            },
          )
          .pipe(Effect.result);
        if (upserted._tag === "Success") {
          const unspentWindows = usableAccounts.flatMap((account) =>
            account.limits.windows.map((window) => ({
              key: `${account.key}:${window.id}`,
              window,
            })),
          );
          const clearWindowKeys = accounts.flatMap((account) =>
            account.limits.windows.filter(spent).map((window) => `${account.key}:${window.id}`),
          );
          yield* persistLoopGuardAndBaseline({
            runId: latestExecuted.id,
            resetAt,
            count: upgradingSameRun ? (priorGuard?.count ?? 1) : (priorGuard?.count ?? 0) + 1,
            unspentWindows,
            clearWindowKeys,
          });
          if (usableAccounts.length > 0) {
            const windowIds = [
              ...new Set(
                usableAccounts.flatMap((account) =>
                  account.limits.windows.map((window) => window.id),
                ),
              ),
            ];
            yield* eventBus
              .emit(
                {
                  sourceId,
                  eventType: "quota.refilled",
                  scope: { kind: "global" },
                  urgency: 3,
                  title: `${label} quota refilled`,
                  payload: {
                    providerInstanceId: provider.instanceId,
                    windowIds,
                    recoveredAfterArm: true,
                  },
                },
                { authority: { kind: "system" } },
              )
              .pipe(Effect.ignore);
          }
        }
        return;
      }
    }

    // Case 1: Spent or observable non-zero Usage window (with no future resetAt) -> bind once:true
    // listener on `blockingWindow.id`; 0%-used windows without a future resetAt fall through to Case 3.
    const canObserveWindowReset =
      blockingWindow !== null && (spent(blockingWindow) || blockingWindow.usedPercent >= 1);
    if (
      blockingWindow !== null &&
      provider !== undefined &&
      canObserveWindowReset &&
      (spent(blockingWindow) || !hasValidFutureReset)
    ) {
      const label = providerDisplayLabel(provider);
      const { nextFireAt, forecast } = buildQuotaForecast(provider, usageSourceList, nowMs);
      const blockingWindowResetAt =
        blockingWindow.resetsAt !== undefined &&
        Number.isFinite(Date.parse(blockingWindow.resetsAt)) &&
        Date.parse(blockingWindow.resetsAt) > nowMs
          ? blockingWindow.resetsAt
          : null;
      yield* eventBus
        .syncSystemSource({
          id: sourceId,
          name: `${label} quota refill`,
          icon: "gauge",
          enabled: true,
          scope: { kind: "global" },
          config: { kind: "quota_refill", providerInstanceId: provider.instanceId },
          defaultUrgency: 3,
          nextFireAt,
          forecast,
        })
        .pipe(Effect.ignore);
      const upserted = yield* eventBus
        .upsertListener(
          {
            id: quotaResumeListenerId(threadId),
            name: `Resume after ${label} quota refill`,
            enabled: true,
            once: true,
            awaitMode: "snoozed",
            blocking: true,
            owner: { kind: "thread", threadId },
            scope: { kind: "global" },
            sourceId,
            eventTypePattern: "quota.refilled",
            filters: [{ fieldPath: "windowIds", equals: blockingWindow.id }],
            action: {
              kind: "thread_wake",
              threadId,
              promptTemplate: "Continue where you left off.",
            },
            runtimeModeCeiling: thread.runtimeMode,
            interactionModeCeiling: thread.interactionMode,
          },
          {
            systemKind: "quota_resume",
            pairedEventId: null,
            nextFireAt: hasValidFutureReset ? resetAt : (blockingWindowResetAt ?? nextFireAt),
            authority: { kind: "system" },
          },
        )
        .pipe(Effect.result);
      if (upserted._tag === "Success") {
        // Persist unspent-window arm baselines and durable thread loop guard together so restarts
        // neither misread an unspent window as refilled nor re-arm dismissed/exhausted runs.
        yield* persistLoopGuardAndBaseline({
          runId: latestExecuted.id,
          resetAt,
          count: upgradingSameRun ? (priorGuard?.count ?? 1) : (priorGuard?.count ?? 0) + 1,
          ...(!spent(blockingWindow)
            ? { unspentWindow: blockingWindow }
            : { clearUnspentWindowId: blockingWindow.id }),
        });
        // Arm-vs-refill race recovery: only recover immediately when THIS exact blocking window
        // refilled after the run failed (never on a different window's refill on the same provider).
        const trackerState = yield* Ref.get(stateRef);
        const windowLastRefilledMs = trackerState.lastRefilledAtByWindow.get(
          `${provider.instanceId}:${blockingWindow.id}`,
        );
        if (
          !spent(blockingWindow) &&
          windowLastRefilledMs !== undefined &&
          windowLastRefilledMs >= runCompletedMs
        ) {
          yield* eventBus
            .emit(
              {
                sourceId,
                eventType: "quota.refilled",
                scope: { kind: "global" },
                urgency: 3,
                title: `${label} quota refilled`,
                payload: {
                  providerInstanceId: provider.instanceId,
                  windowIds: [blockingWindow.id],
                  recoveredAfterArm: true,
                },
              },
              { authority: { kind: "system" } },
            )
            .pipe(Effect.ignore);
        }
      }
      return;
    }

    // Case 2: No live Usage-panel window, but error carried a valid future resetAt -> one-shot timer fallback.
    // Register the uniquely keyed wake listener BEFORE emitting the future event so a near-due
    // resetAt can never fire and settle before its listener exists.
    if (hasValidFutureReset && resetAt !== null) {
      const fallbackEventId = StreamEventId.make(
        `evt:quota_fallback:${threadId}:${latestExecuted.id}:${resetAt}`,
      );
      const listenerId = quotaResumeListenerId(threadId);
      const upserted = yield* eventBus
        .upsertListener(
          {
            id: listenerId,
            name: "Resume after quota reset",
            enabled: true,
            once: true,
            awaitMode: "snoozed",
            blocking: true,
            owner: { kind: "thread", threadId },
            scope: { kind: "thread", threadId },
            sourceId: null,
            eventTypePattern: "quota.refilled",
            filters: [{ fieldPath: "eventId", equals: fallbackEventId }],
            action: {
              kind: "thread_wake",
              threadId,
              promptTemplate: "Continue where you left off.",
            },
            runtimeModeCeiling: thread.runtimeMode,
            interactionModeCeiling: thread.interactionMode,
          },
          {
            systemKind: "quota_resume",
            pairedEventId: fallbackEventId,
            nextFireAt: resetAt,
            authority: { kind: "system" },
          },
        )
        .pipe(Effect.result);
      if (upserted._tag === "Success") {
        const emitted = yield* eventBus
          .emit(
            {
              eventType: "quota.refilled",
              scope: { kind: "thread", threadId },
              urgency: 3,
              title: "Quota reset timer",
              deliverAt: resetAt,
              payload: {
                providerInstanceId: latestExecuted.providerInstanceId,
                resetAt,
                fallbackTimer: true,
              },
            },
            {
              authority: { kind: "system" },
              eventId: fallbackEventId,
              requireFutureDeliverAt: true,
            },
          )
          .pipe(Effect.result);
        if (emitted._tag === "Success") {
          // Ensure a quota_refill source row exists for durable loop-guard storage on fallback
          // timers ONLY when missing, so live forecast/nextFireAt/enabled state is never clobbered.
          const hasLiveLimits =
            provider !== undefined &&
            provider.enabled !== false &&
            provider.auth?.status !== "unauthenticated" &&
            provider.usageLimits !== undefined &&
            provider.usageLimits.unavailable === undefined;
          yield* eventBus
            .syncSystemSource({
              id: sourceId,
              name: `${provider !== undefined ? providerDisplayLabel(provider) : latestExecuted.providerInstanceId} quota refill`,
              icon: "gauge",
              enabled: hasLiveLimits,
              scope: { kind: "global" },
              config: {
                kind: "quota_refill",
                providerInstanceId: latestExecuted.providerInstanceId,
              },
              defaultUrgency: 3,
              nextFireAt: null,
              onlyIf: (existing) => existing === null,
            })
            .pipe(Effect.ignore);
          yield* persistLoopGuardAndBaseline({
            runId: latestExecuted.id,
            resetAt,
            count: (priorGuard?.count ?? 0) + 1,
          });
        } else {
          yield* eventBus
            .deleteListener({ listenerId }, { authority: { kind: "system" } })
            .pipe(Effect.ignore);
        }
      }
      return;
    }

    // Case 3: Neither live Usage-panel window nor resetAt -> leave thread failed for manual resume.
  }, syncPermit.withPermits(1));

  const refreshAll = Effect.gen(function* () {
    const [providerList, usageSourceList] = yield* Effect.all([
      providers.getProviders,
      usageSources.current,
    ]);
    yield* syncProviders(providerList, usageSourceList);
  });

  const recoverFailedUsageLimitThreads = Effect.gen(function* () {
    const snapshot = yield* projections.getShellSnapshot();
    for (const shell of snapshot.threads) {
      if (
        shell.status !== "failed" ||
        shell.archivedAt !== null ||
        shell.settledAt !== null ||
        shell.deletedAt !== null
      ) {
        continue;
      }
      yield* handleUsageLimitThread(shell.id).pipe(
        Effect.catchCause(
          logUnlessInterrupted("usage.quota-refill-source.startup-recovery-failed"),
        ),
      );
    }
  });

  // Initial sync on startup; fork crash-recovery scan into the background so server startup
  // is never blocked walking failed threads.
  yield* refreshAll.pipe(
    Effect.catchCause(logUnlessInterrupted("usage.quota-refill-source.initial-sync-failed")),
  );
  const recoveryFiber = yield* forkParkedFiber(
    recoverFailedUsageLimitThreads.pipe(
      Effect.catchCause(logUnlessInterrupted("usage.quota-refill-source.startup-recovery-failed")),
    ),
  );

  // Watch ProviderRegistry changes.
  yield* forkParked(
    Stream.runForEach(providers.streamChanges, (providerList) =>
      Effect.gen(function* () {
        const usageSourceList = yield* usageSources.current;
        yield* syncProviders(providerList, usageSourceList);
      }).pipe(
        Effect.catchCause(logUnlessInterrupted("usage.quota-refill-source.provider-sync-failed")),
      ),
    ),
  );

  // Watch UsageLimitSources changes.
  yield* forkParked(
    Stream.runForEach(usageSources.streamChanges, (usageSourceList) =>
      Effect.gen(function* () {
        const providerList = yield* providers.getProviders;
        yield* syncProviders(providerList, usageSourceList);
      }).pipe(
        Effect.catchCause(
          logUnlessInterrupted("usage.quota-refill-source.usage-sources-sync-failed"),
        ),
      ),
    ),
  );

  // Watch thread domain events for usage_limit failures and completed runs (to clear zero-progress guard).
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      Effect.gen(function* () {
        if (
          event.type === "run.updated" &&
          (event.payload.status === "completed" ||
            (event.payload.status === "cancelled" && event.payload.startedAt !== null))
        ) {
          yield* Ref.update(loopGuardRef, (current) => {
            if (!current.has(event.threadId)) return current;
            const next = new Map(current);
            next.delete(event.threadId);
            return next;
          });
          const runSourceId = quotaRefillSourceId(event.payload.providerInstanceId);
          // Serialize runtime_state_json read-modify-write under syncPermit so clearing a
          // completed thread's loop guard never clobbers a concurrent arm or baseline update.
          yield* syncPermit.withPermits(1)(
            Effect.gen(function* () {
              const existingJson = yield* eventBus
                .getSourceRuntimeState(runSourceId)
                .pipe(Effect.orElseSucceed(() => null));
              const decoded =
                existingJson !== null ? decodeQuotaRuntimeStateOption(existingJson) : Option.none();
              if (
                Option.isSome(decoded) &&
                decoded.value.threadLoopGuards !== undefined &&
                event.threadId in decoded.value.threadLoopGuards
              ) {
                const { [event.threadId]: _removed, ...restGuards } =
                  decoded.value.threadLoopGuards;
                const encodedOpt = encodeQuotaRuntimeStateOption({
                  unspentArmBaselines: decoded.value.unspentArmBaselines,
                  threadLoopGuards: restGuards,
                });
                if (Option.isSome(encodedOpt)) {
                  yield* eventBus
                    .setSourceRuntimeState(runSourceId, encodedOpt.value)
                    .pipe(Effect.ignore);
                }
              }
            }),
          );
        }
        if (isUsageLimitSignal(event)) {
          yield* handleUsageLimitThread(event.threadId);
        }
      }).pipe(
        Effect.catchCause(logUnlessInterrupted("usage.quota-refill-source.domain-event-failed")),
      ),
    ),
  );

  return {
    refreshAll,
    handleUsageLimitThread,
    recoveryDone: Fiber.await(recoveryFiber).pipe(Effect.asVoid),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const worker = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("quota-refill-source", worker.refreshAll);
  }),
);
