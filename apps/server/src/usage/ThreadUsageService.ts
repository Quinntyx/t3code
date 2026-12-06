import { type ThreadId, type ThreadUsage, ThreadUsageError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProxyUsageLedger from "./ProxyUsageLedger.ts";
import {
  buildThreadUsage,
  delegateThreadIds,
  HUB_ROW_WRITE_GRACE_MS,
  threadRunDurationMs,
  threadRunDurationReadAtMs,
  threadUsageTurns,
} from "./threadUsage.ts";
import * as UsageService from "./UsageService.ts";

const RUNNING_TURN_IMPORT_AGE_MS = 20_000;
const USAGE_FIELDS = ["runs", "attempts", "providerThreads", "providerTurns"] as const;

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly read: (threadId: ThreadId) => Effect.Effect<ThreadUsage, ThreadUsageError>;
  }
>()("t3/usage/ThreadUsageService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const usage = yield* UsageService.UsageService;
  const proxyUsage = yield* ProxyUsageLedger.ProxyUsageLedger;

  const read = Effect.fn("ThreadUsageService.read")(
    function* (threadId: ThreadId) {
      const decodeFamily = yield* threads.readShellSnapshot({
        location: "active",
        familyOf: threadId,
      });
      const family = (yield* decodeFamily).threads;
      const delegates = delegateThreadIds(threadId, family);
      const [[main, mainBeforeReadMs], children, pricing] = yield* Effect.all(
        [
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((beforeReadMs) =>
              threads
                .getThreadRecords(threadId, [...USAGE_FIELDS, "turnItems"], {
                  turnItemTypes: ["compaction"],
                })
                .pipe(Effect.map((records) => [records, beforeReadMs] as const)),
            ),
          ),
          Effect.forEach(delegates, (id) => threads.getThreadRecords(id, USAGE_FIELDS), {
            concurrency: 4,
          }),
          usage.pricingTables,
        ],
        { concurrency: "unbounded" },
      );
      const proxy = yield* proxyUsage.read([threadId, ...delegates]);
      const rowsByThread = Map.groupBy(proxy.rows, (row) => row.threadId);
      const forThread = (id: ThreadId) => ({ rows: rowsByThread.get(id) ?? [], hubs: proxy.hubs });
      const nowMs = yield* Clock.currentTimeMillis;
      const counted = new Set([threadId, ...delegates]);
      const usages = [
        threadUsageTurns("main", main, nowMs, forThread(threadId)),
        ...children.map((records) =>
          threadUsageTurns("delegates", records, nowMs, forThread(records.thread.id)),
        ),
      ];
      const result = buildThreadUsage({
        turns: usages.flatMap((usage) => usage.turns),
        incompleteGroups: usages.flatMap((usage) => usage.incompleteGroups),
        compactedAtMs: main.turnItems.flatMap((item) => {
          const at = item.completedAt ?? item.startedAt;
          return at === null ? [] : [DateTime.toEpochMillis(at)];
        }),
        pricing,
        nowMs,
        active: family.some((thread) => counted.has(thread.id) && thread.activeRunId !== null),
      });
      const pendingSinceMs = usages.reduce<number | null>(
        (latest, usage) =>
          usage.pendingSinceMs === null ? latest : Math.max(latest ?? 0, usage.pendingSinceMs),
        null,
      );
      if (pendingSinceMs !== null) {
        yield* proxyUsage.importAfter(pendingSinceMs + HUB_ROW_WRITE_GRACE_MS);
      }
      // A running hub-metered turn keeps its figures this fresh while the panel reads it.
      if (usages.some((usage) => usage.running)) {
        yield* proxyUsage.importAfter(nowMs - RUNNING_TURN_IMPORT_AGE_MS);
      }
      const pendingImport = usages.some((usage) => usage.awaitingHub);
      return {
        ...result,
        ...(pendingImport ? { pendingImport: true } : {}),
        durationMs: threadRunDurationMs(main, mainBeforeReadMs),
        readAt: DateTime.formatIso(
          DateTime.makeUnsafe(threadRunDurationReadAtMs(main, mainBeforeReadMs)),
        ),
      };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ThreadUsageError({ threadId, cause }))),
  );

  return { read } as const;
});

export const layer = Layer.effect(ThreadUsageService, make);
