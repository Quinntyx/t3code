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
  ProviderTurnId,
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
  /** Hub rows, and Claude's own figures with their hub for responses that have no row yet. */
  readonly rows: ReadonlyArray<ProxyUsageRow & { readonly sourceId: string | null }>;
  /** By usage limit source id; a hub missing here was removed or turned off. */
  readonly hubs: ReadonlyMap<string, ProxyUsageHubImport>;
}

const NO_PROXY_USAGE: ThreadProxyUsage = { rows: [], hubs: new Map() };

/**
 * A turn ends only after Claude has the hub's last response, and the hub writes that request's row
 * as it answers, so an import beginning this long after the turn ended has seen all of its rows.
 */
export const HUB_ROW_WRITE_GRACE_MS = 1_000;

/**
 * Turns the provider reported usage for. A fork's inherited turns belong to its source's runs.
 * A turn of a tagged Claude process counts response by response instead of through its report:
 * the hub's row when it has arrived, Claude's own figures for that response until then. Hub rows
 * of calls no turn saw, such as helper calls and compaction, always count.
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
  /** When the latest settled turn still waiting for hub rows ended. */
  readonly pendingSinceMs: number | null;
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
  const spanById = new Map(spans.map((span) => [span.turn.id, span]));
  const rows = proxy.rows.filter((row) => row.threadId === records.thread.id);
  // Recorded with the turn's own usage, so it holds even if the turn's responses were never saved.
  const tagged = new Set([
    ...spans.flatMap((span) =>
      span.turn.turnTokenUsage?.meteredByHub === undefined ? [] : [span.turn.id],
    ),
    ...rows.flatMap((row) =>
      row.providerTurnId !== null && spanById.has(row.providerTurnId) ? [row.providerTurnId] : [],
    ),
  ]);
  // A hub row without a response id could be the missing row of a seen response; one such row per
  // missing response, started inside that response's turn, waits for it.
  const unmatched = new Map<ProviderTurnId, number>();
  for (const row of rows) {
    if (row.source === "claude" && row.providerTurnId !== null) {
      unmatched.set(row.providerTurnId, (unmatched.get(row.providerTurnId) ?? 0) + 1);
    }
  }
  const withheld = new Set<(typeof rows)[number]>();
  for (const row of rows) {
    if (row.source !== "hub" || !row.unidentified || row.startedAtMs === null) continue;
    const start = row.startedAtMs;
    const turnId = [...unmatched.keys()].find((id) => {
      const span = spanById.get(id);
      return (
        span !== undefined &&
        (unmatched.get(id) ?? 0) > 0 &&
        start >= span.startedAtMs - HUB_ROW_WRITE_GRACE_MS &&
        start <= span.completedAtMs + HUB_ROW_WRITE_GRACE_MS
      );
    });
    if (turnId === undefined) continue;
    unmatched.set(turnId, unmatched.get(turnId)! - 1);
    withheld.add(row);
  }
  const reported = new Set(
    rows.flatMap((row) => (row.providerTurnId === null ? [] : [row.providerTurnId])),
  );
  let pendingSinceMs: number | null = null;
  for (const row of rows) {
    const span = row.providerTurnId === null ? undefined : spanById.get(row.providerTurnId);
    const rowGroup = row.delegate ? "delegates" : group;
    if (row.source === "claude") {
      // Another thread's run owns this turn, so that thread counts it.
      if (span === undefined) continue;
      incompleteGroups.add(rowGroup);
      const hub = row.sourceId === null ? undefined : proxy.hubs.get(row.sourceId);
      if (
        span.turn.completedAt !== null &&
        hub?.answering === true &&
        (hub.drainedAtMs === null || hub.drainedAtMs < span.completedAtMs + HUB_ROW_WRITE_GRACE_MS)
      ) {
        pendingSinceMs = Math.max(pendingSinceMs ?? 0, span.completedAtMs);
      }
    } else if (withheld.has(row)) {
      incompleteGroups.add(rowGroup);
      continue;
    }
    if (row.incomplete) incompleteGroups.add(rowGroup);
    turns.push({
      group: rowGroup,
      threadId: records.thread.id,
      providerInstanceId: row.providerInstanceId,
      driver: row.driver,
      model: row.model,
      speed: span === undefined || row.delegate ? "standard" : usageSpeed(span.run.modelSelection),
      startedAtMs: row.startedAtMs ?? span!.startedAtMs,
      completedAtMs: row.finishedAtMs ?? span!.completedAtMs,
      totals: row.totals,
    });
  }
  for (const span of spans) {
    const { turn, attempt, run, driver, startedAtMs, completedAtMs } = span;
    const usage = turn.turnTokenUsage;
    if (usage === undefined || usage.usageStatus === "unavailable" || usage.localCommand) continue;
    if (tagged.has(turn.id)) {
      // Its responses were measured but none was saved or linked, so its rows count as unseen calls.
      if (!reported.has(turn.id) && (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > 0) {
        incompleteGroups.add(group);
      }
      continue;
    }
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
  return { turns, incompleteGroups: [...incompleteGroups], pendingSinceMs };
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
