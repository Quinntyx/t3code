import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ThreadUsage,
  ThreadUsageGroup,
  ThreadUsageModel,
  UsageTokenTotals,
} from "@t3tools/contracts";
import {
  EMPTY_TOTALS,
  normalizeUsageTokens,
  totalTokens,
  type UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

import type { ProxyUsageHubImport } from "./ProxyUsageLedger.ts";
import type { ProxyUsageRow } from "./proxyUsage.ts";
import { priceUsage, type RateTable } from "./usagePricing.ts";

const MINUTE_MS = 60_000;
const BUCKET_STEPS_MS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1_440, 2_880, 10_080].map(
  (minutes) => minutes * MINUTE_MS,
);
const MAX_BUCKETS = 48;

export interface ThreadUsageTurn {
  readonly group: ThreadUsageGroup;
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly speed: UsageSpeed;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly totals: UsageTokenTotals;
}

export interface ThreadUsagePricing {
  readonly rates: RateTable;
  readonly overrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
}

export interface ThreadUsageRecords {
  readonly thread: Pick<OrchestrationV2AppThread, "id">;
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "id" | "threadId" | "modelSelection" | "status" | "startedAt" | "completedAt"
    >
  >;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "id" | "runId" | "providerInstanceId">
  >;
  readonly providerThreads: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "driver">>;
  readonly providerTurns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      | "id"
      | "providerThreadId"
      | "runAttemptId"
      | "startedAt"
      | "completedAt"
      | "turnTokenUsage"
      | "model"
    >
  >;
}

const isActiveRunStatus = (status: ThreadUsageRecords["runs"][number]["status"]): boolean =>
  status === "starting" || status === "running" || status === "waiting";

export function threadRunDurationMs(
  records: Pick<ThreadUsageRecords, "thread" | "runs">,
  nowMs: number,
): number {
  return records.runs.reduce((total, run) => {
    if (run.threadId !== records.thread.id || run.startedAt === null) return total;
    const endMs =
      run.completedAt !== null
        ? DateTime.toEpochMillis(run.completedAt)
        : isActiveRunStatus(run.status)
          ? nowMs
          : null;
    // workStartedAt can carry an earlier run's start across a continuation.
    return endMs === null
      ? total
      : total + Math.max(0, endMs - DateTime.toEpochMillis(run.startedAt));
  }, 0);
}

/**
 * Timestamp paired with `threadRunDurationMs(records, beforeReadMs)`: stays at `beforeReadMs` while
 * any run in `records` is still active (never past a later completion), and advances to at least
 * the latest recorded `completedAt` once all runs are closed.
 */
export function threadRunDurationReadAtMs(
  records: Pick<ThreadUsageRecords, "thread" | "runs">,
  beforeReadMs: number,
): number {
  let latestCompletedAtMs = beforeReadMs;
  for (const run of records.runs) {
    if (run.threadId !== records.thread.id || run.startedAt === null) continue;
    if (run.completedAt === null) {
      if (isActiveRunStatus(run.status)) return beforeReadMs;
      continue;
    }
    const completedAtMs = DateTime.toEpochMillis(run.completedAt);
    if (completedAtMs > latestCompletedAtMs) latestCompletedAtMs = completedAtMs;
  }
  return latestCompletedAtMs;
}

function usageSpeed(selection: ModelSelection): UsageSpeed {
  if (getModelSelectionBooleanOptionValue(selection, "fastMode") === true) return "fast";
  const tier = getModelSelectionStringOptionValue(selection, "serviceTier");
  if (tier === "priority" || tier === "fast") return "fast";
  return tier === "ultrafast" ? "ultrafast" : "standard";
}

/** Subagent threads below `threadId`, at any depth. Forks are their own threads, not delegates. */
export function delegateThreadIds(
  threadId: ThreadId,
  family: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage">>,
): ReadonlyArray<ThreadId> {
  const children = new Map<ThreadId, ThreadId[]>();
  for (const thread of family) {
    const { parentThreadId, relationshipToParent } = thread.lineage;
    if (parentThreadId === null || relationshipToParent !== "subagent") continue;
    children.set(parentThreadId, [...(children.get(parentThreadId) ?? []), thread.id]);
  }
  const found: ThreadId[] = [];
  const pending = [...(children.get(threadId) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === threadId || found.includes(next)) continue;
    found.push(next);
    pending.push(...(children.get(next) ?? []));
  }
  return found;
}

export interface ThreadProxyUsage {
  readonly rows: ReadonlyArray<ProxyUsageRow>;
  /** By usage limit source id; a hub missing here was removed or turned off. */
  readonly hubs: ReadonlyMap<string, ProxyUsageHubImport>;
}

const NO_PROXY_USAGE: ThreadProxyUsage = { rows: [], hubs: new Map() };

/**
 * A turn ends only after Claude has the hub's last response, and the hub writes that request's row
 * as it answers, so an import beginning this long after the turn ended holds all of its rows.
 */
export const HUB_ROW_WRITE_GRACE_MS = 1_000;

/**
 * Turns the provider reported usage for. A fork's inherited turns belong to its source's runs.
 * A turn of a tagged Claude process counts through the thread's hub rows instead of its report,
 * and reads as a floor until an import that began after it ended has its rows.
 */
export function threadUsageTurns(
  group: ThreadUsageGroup,
  records: ThreadUsageRecords,
  nowMs: number,
  proxy: ThreadProxyUsage = NO_PROXY_USAGE,
): {
  readonly turns: ReadonlyArray<ThreadUsageTurn>;
  /** Groups with usage a provider could not measure, kept apart from rows so it never counts. */
  readonly incompleteGroups: ReadonlyArray<ThreadUsageGroup>;
  /** When the latest settled hub-metered turn whose rows may still be on the hub ended. */
  readonly pendingSinceMs: number | null;
  /** A settled hub-metered turn waits on a hub T3 still imports, answering or not. */
  readonly awaitingHub: boolean;
  /** A hub-metered turn is still running, so its rows keep arriving. */
  readonly running: boolean;
} {
  const runs = new Map(records.runs.map((run) => [run.id, run]));
  const attempts = new Map(records.attempts.map((attempt) => [attempt.id, attempt]));
  const drivers = new Map(records.providerThreads.map((thread) => [thread.id, thread.driver]));
  const turns: ThreadUsageTurn[] = [];
  const incompleteGroups = new Set<ThreadUsageGroup>();
  const spans = records.providerTurns.flatMap((turn) => {
    const attempt = turn.runAttemptId === null ? undefined : attempts.get(turn.runAttemptId);
    const run = attempt === undefined ? undefined : runs.get(attempt.runId);
    const driver = drivers.get(turn.providerThreadId);
    if (attempt === undefined || run?.threadId !== records.thread.id || driver === undefined) {
      return [];
    }
    const completedAtMs =
      turn.completedAt === null ? nowMs : DateTime.toEpochMillis(turn.completedAt);
    const startedAtMs =
      turn.startedAt === null ? completedAtMs : DateTime.toEpochMillis(turn.startedAt);
    return [{ turn, attempt, run, driver, startedAtMs, completedAtMs }];
  });
  const hubSpans = spans.filter((span) => span.turn.turnTokenUsage?.meteredByHub !== undefined);
  let pendingSinceMs: number | null = null;
  let awaitingHub = false;
  let running = false;
  for (const span of hubSpans) {
    const hub = proxy.hubs.get(span.turn.turnTokenUsage!.meteredByHub!);
    const imported =
      span.turn.completedAt !== null &&
      hub !== undefined &&
      hub.drainedAtMs !== null &&
      hub.drainedAtMs >= span.completedAtMs + HUB_ROW_WRITE_GRACE_MS;
    if (imported) continue;
    // Native subagents' rows arrive under the same tag, so both totals are floors meanwhile.
    incompleteGroups.add(group);
    incompleteGroups.add("delegates");
    if (span.turn.completedAt === null) {
      running = true;
      continue;
    }
    // A hub since removed or turned off will not deliver more, but the total stays a floor.
    if (hub?.present !== true) continue;
    awaitingHub = true;
    if (hub.answering) pendingSinceMs = Math.max(pendingSinceMs ?? 0, span.completedAtMs);
  }
  // Claude's fast mode is a request option the hub does not record, so a main-agent request inside
  // a fast run's turn is priced as that run was.
  const fastSpans = hubSpans.filter((span) => usageSpeed(span.run.modelSelection) !== "standard");
  for (const row of proxy.rows) {
    if (row.threadId !== records.thread.id) continue;
    const rowGroup = row.delegate ? "delegates" : group;
    if (row.incomplete) incompleteGroups.add(rowGroup);
    const fast = row.delegate
      ? undefined
      : fastSpans.find(
          (span) =>
            span.attempt.providerInstanceId === row.providerInstanceId &&
            row.startedAtMs >= span.startedAtMs &&
            row.startedAtMs <= span.completedAtMs,
        );
    turns.push({
      group: rowGroup,
      threadId: records.thread.id,
      providerInstanceId: row.providerInstanceId,
      driver: row.driver,
      model: row.model,
      speed: fast === undefined ? "standard" : usageSpeed(fast.run.modelSelection),
      startedAtMs: row.startedAtMs,
      completedAtMs: row.finishedAtMs,
      totals: row.totals,
    });
  }
  for (const span of spans) {
    const { turn, attempt, run, driver, startedAtMs, completedAtMs } = span;
    const usage = turn.turnTokenUsage;
    if (usage === undefined || usage.usageStatus === "unavailable" || usage.localCommand) continue;
    if (usage.meteredByHub !== undefined) continue;
    const mainModel =
      usage.models?.length === 1 ? usage.models[0]! : (turn.model ?? run.modelSelection.model);
    const speed = usageSpeed(run.modelSelection);
    // Unmeasured usage beyond the main agent belongs with the delegates, as measured usage does.
    if (usage.otherUsageStatus !== undefined) incompleteGroups.add("delegates");
    // Running turns stay partial until they settle; a settled partial turn's main counts are a floor.
    if (
      usage.usageStatus === "partial" &&
      turn.completedAt !== null &&
      (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
    ) {
      incompleteGroups.add(group);
    }
    const entries = [
      ...(usage.mainAgentUsage ?? [{ ...usage, model: mainModel }]).map((main) => ({
        ...main,
        group,
        speed,
      })),
      ...(usage.subagentUsage ?? []).map((subagent) => ({
        ...subagent,
        group: "delegates" as const,
        speed: "standard" as const,
      })),
    ];
    for (const entry of entries) {
      const totals = normalizeUsageTokens(entry, "inclusive");
      if (totalTokens(totals) === 0) continue;
      turns.push({
        group: entry.group,
        threadId: records.thread.id,
        providerInstanceId: attempt.providerInstanceId,
        driver,
        model: entry.model,
        speed: entry.speed,
        startedAtMs,
        completedAtMs,
        totals,
      });
    }
  }
  return { turns, incompleteGroups: [...incompleteGroups], pendingSinceMs, awaitingHub, running };
}

const addTotals = (left: UsageTokenTotals, right: UsageTokenTotals): UsageTokenTotals => ({
  uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
  cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
  cacheCreationTokens: left.cacheCreationTokens + right.cacheCreationTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  reasoningTokens: left.reasoningTokens + right.reasoningTokens,
});

function bucketStep(spanMs: number): number {
  return (
    BUCKET_STEPS_MS.find((step) => Math.ceil(spanMs / step) <= MAX_BUCKETS) ??
    Math.ceil(spanMs / MAX_BUCKETS / MINUTE_MS) * MINUTE_MS
  );
}

/**
 * Spreads each turn's tokens over the wall-clock time it ran, so delegates working in parallel
 * show side by side. The window ends now while anything in it is running.
 */
export function buildThreadUsage(input: {
  readonly turns: ReadonlyArray<ThreadUsageTurn>;
  readonly incompleteGroups?: ReadonlyArray<ThreadUsageGroup>;
  readonly compactedAtMs: ReadonlyArray<number>;
  readonly pricing: ThreadUsagePricing;
  readonly nowMs: number;
  readonly active: boolean;
}): ThreadUsage {
  const { turns, pricing } = input;
  const models = new Map<
    string,
    {
      readonly model: Omit<ThreadUsageModel, "threads" | "tokens" | "totalTokens" | "costUsd">;
      readonly threads: Set<ThreadId>;
      tokens: UsageTokenTotals;
      costUsd: number | null;
    }
  >();
  for (const turn of turns) {
    const key = [turn.group, turn.providerInstanceId, turn.model].join("\u0000");
    const entry = models.get(key) ?? {
      model: {
        group: turn.group,
        providerInstanceId: turn.providerInstanceId,
        driver: turn.driver,
        model: turn.model,
      },
      threads: new Set<ThreadId>(),
      tokens: { ...EMPTY_TOTALS },
      costUsd: null,
    };
    const priced = priceUsage(
      pricing.rates,
      {
        model: pricing.modelAliases.get(turn.model) ?? turn.model,
        totals: turn.totals,
        speed: turn.speed,
        reportedCostUsd: null,
      },
      pricing.overrides,
    );
    entry.threads.add(turn.threadId);
    entry.tokens = addTotals(entry.tokens, turn.totals);
    if (priced.costSource !== "unpriced") entry.costUsd = (entry.costUsd ?? 0) + priced.costUsd;
    models.set(key, entry);
  }

  const incompleteGroups = new Set(input.incompleteGroups);
  const compactedAt = input.compactedAtMs.toSorted((a, b) => a - b);
  const starts = [...turns.map((turn) => turn.startedAtMs), ...compactedAt];
  if (turns.length === 0 || starts.length === 0) {
    return {
      startedAt: null,
      bucketMs: MINUTE_MS,
      models: [],
      series: [],
      compactedAt: [],
      ...(incompleteGroups.size === 0 ? {} : { incompleteGroups: [...incompleteGroups] }),
    };
  }
  const firstMs = starts.reduce((min, ms) => Math.min(min, ms), Number.POSITIVE_INFINITY);
  const lastMs = [...turns.map((turn) => turn.completedAtMs), ...compactedAt].reduce(
    (max, ms) => Math.max(max, ms),
    input.active ? input.nowMs : firstMs,
  );
  const bucketMs = bucketStep(Math.max(1, lastMs - firstMs));
  const startMs = Math.floor(firstMs / bucketMs) * bucketMs;
  const bucketCount = Math.max(2, Math.ceil((lastMs - startMs + 1) / bucketMs));
  const indexAt = (ms: number) =>
    Math.min(bucketCount - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)));

  const series = new Map<string, { readonly turn: ThreadUsageTurn; readonly buckets: number[] }>();
  for (const turn of turns) {
    const key = [turn.providerInstanceId, turn.model].join("\u0000");
    const entry = series.get(key) ?? {
      turn,
      buckets: Array.from({ length: bucketCount }, () => 0),
    };
    const tokens = totalTokens(turn.totals);
    const durationMs = turn.completedAtMs - turn.startedAtMs;
    if (durationMs <= 0) {
      entry.buckets[indexAt(turn.completedAtMs)]! += tokens;
    } else {
      for (let index = indexAt(turn.startedAtMs); index <= indexAt(turn.completedAtMs); index++) {
        const bucketStart = startMs + index * bucketMs;
        const overlapMs =
          Math.min(turn.completedAtMs, bucketStart + bucketMs) -
          Math.max(turn.startedAtMs, bucketStart);
        if (overlapMs > 0) entry.buckets[index]! += (tokens * overlapMs) / durationMs;
      }
    }
    series.set(key, entry);
  }

  return {
    startedAt: DateTime.formatIso(DateTime.makeUnsafe(startMs)),
    bucketMs,
    models: [...models.values()].map(({ model, threads, tokens, costUsd }) => ({
      ...model,
      threads: threads.size,
      tokens,
      totalTokens: totalTokens(tokens),
      costUsd,
    })),
    series: [...series.values()].map(({ turn, buckets }) => ({
      providerInstanceId: turn.providerInstanceId,
      driver: turn.driver,
      model: turn.model,
      buckets: buckets.map(Math.round),
    })),
    compactedAt: compactedAt.map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms))),
    ...(incompleteGroups.size === 0 ? {} : { incompleteGroups: [...incompleteGroups] }),
  };
}
