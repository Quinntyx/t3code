import {
  EnvironmentId,
  type EventGroup,
  type EventGroupGap,
  type EventGroupReason,
  type EventListener,
  EventListenerId,
  type StreamEvent,
  StreamEventId,
  ThreadId,
  threadWatchSourceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type { WebhookRequest } from "../webhooks/webhookTemplate.ts";
import { matchesEventFilters, matchesEventPattern } from "./BotPrompts.ts";
import type { EventBusGuards } from "./EventBusGuards.ts";
import {
  type EventBusActionOutcome,
  type EventBusRuntime,
  type EventListenerRow,
  type StreamEventRow,
  buildEventFilterContext,
  decodeEventGroupGapOption,
  decodeRawWebhookRequestOption,
  decodeStreamEventOption,
  encodeEventGroupGapOption,
  encodeStreamEventOption,
  eventMatchesListener,
  mapEventError,
} from "./EventBusModel.ts";
import {
  type DeliveryTrigger,
  MAX_BUFFERED_DELIVERIES_PER_LISTENER,
  decideListenerDelivery,
} from "./EventBusPolicies.ts";

export const remoteGapEvent = (
  listener: EventListener,
  gap: EventGroupGap | undefined,
  now: string,
): StreamEvent => ({
  id: StreamEventId.make(`evt:gap:${listener.id}:${now}`),
  sourceId: listener.sourceId,
  eventType: gap?.kind === "log_reset" ? "peer.event_log_reset" : "peer.event_retention_gap",
  scope: listener.scope,
  urgency: 3,
  createdByEnvironmentId: listener.sourceEnvironmentId ?? null,
  title: gap?.kind === "log_reset" ? "Remote peer event log reset" : "Remote peer retention gap",
  payload: gap ? { ...gap } : {},
  deliverAt: now,
  status: "delivered",
  createdAt: now,
  deliveredAt: now,
});

export function buildEventGroup(
  buffered: ReadonlyArray<BufferedThreadWakeEntry>,
  reason: EventGroupReason,
  options: {
    readonly gap?: EventGroupGap | undefined;
    readonly fallbackNow: string;
    readonly live?: ReadonlyArray<StreamEvent>;
    readonly remoteLogId?: string;
  },
): EventGroup {
  // Remote rows may share an event id across log resets.
  const events = new Map<string, StreamEvent>();
  let gap = options.gap;
  const key = (event: StreamEvent, logId?: string) =>
    logId === undefined
      ? `local:${event.id}`
      : `remote:${event.createdByEnvironmentId ?? ""}:${logId}:${event.seq || event.id}`;
  for (const { event, remoteLogId, gap: entryGap } of buffered) {
    events.set(key(event, remoteLogId), event);
    gap ??= entryGap;
  }
  for (const event of options.live ?? []) events.set(key(event, options.remoteLogId), event);
  const ordered = [...events.values()].sort((a, b) => {
    // Within the same environment's sequenced log, order by seq so remote clock skew cannot reorder events.
    if (
      (a.seq ?? 0) > 0 &&
      (b.seq ?? 0) > 0 &&
      (a.createdByEnvironmentId ?? null) === (b.createdByEnvironmentId ?? null)
    ) {
      return (a.seq ?? 0) - (b.seq ?? 0);
    }
    const cmp = a.createdAt.localeCompare(b.createdAt);
    if (cmp !== 0) return cmp;
    return (a.seq ?? 0) - (b.seq ?? 0);
  });
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const now = options.fallbackNow;
  return {
    events: ordered,
    windowStart: first?.createdAt ?? now,
    windowEnd: last?.createdAt ?? now,
    totalCount: ordered.length,
    reason,
    ...(gap !== undefined ? { gap } : {}),
  };
}

export interface BufferedThreadWakeEntry {
  readonly event: StreamEvent;
  readonly listenerId: EventListenerId;
  readonly rawWebhookRequestJson: string | null;
  readonly remoteDeliveryId?: string;
  readonly remoteLogId?: string;
  readonly retryKey?: string | null;
  readonly gap?: EventGroupGap;
}
export interface RemoteBufferRow {
  readonly delivery_id: string;
  readonly listener_id: string;
  readonly remote_log_id: string;
  readonly event_json: string;
  readonly gap_json: string | null;
  readonly retry_key: string | null;
}
function decodeRemoteEntries(rows: readonly RemoteBufferRow[]): BufferedThreadWakeEntry[] {
  const remoteEntries: BufferedThreadWakeEntry[] = [];
  for (const row of rows) {
    const decodedEvent = decodeStreamEventOption(row.event_json);
    if (decodedEvent._tag !== "Some") continue;
    const decodedGap =
      typeof row.gap_json === "string" && row.gap_json.length > 0
        ? decodeEventGroupGapOption(row.gap_json)
        : { _tag: "None" as const };
    remoteEntries.push({
      event: decodedEvent.value,
      listenerId: EventListenerId.make(row.listener_id),
      rawWebhookRequestJson: null,
      remoteDeliveryId: row.delivery_id,
      remoteLogId: row.remote_log_id,
      retryKey: row.retry_key,
      ...(decodedGap._tag === "Some" ? { gap: decodedGap.value } : {}),
    });
  }
  return remoteEntries;
}
const gapCarrier = (entry: BufferedThreadWakeEntry) =>
  entry.gap !== undefined && entry.event.id.startsWith("evt:gap:");

interface BufferedWakeGroup {
  readonly consolidatedBuffered: ReadonlyArray<BufferedThreadWakeEntry>;
  readonly consolidatedSnapshots: ReadonlyMap<EventListenerId, ListenerSettlementSnapshot>;
  readonly overflowGap: EventGroupGap | undefined;
  readonly hasRemainingSiblingGroups: boolean;
}
const noBufferedWakes: BufferedWakeGroup = {
  consolidatedBuffered: [],
  consolidatedSnapshots: new Map(),
  overflowGap: undefined,
  hasRemainingSiblingGroups: false,
};
interface ListenerSettlementSnapshot {
  readonly listener: EventListener;
  readonly dbRevision: number;
}

export function makeEventBusDeliveryState(rt: EventBusRuntime, guards: EventBusGuards) {
  const { sql, localEnvironmentId, managedPolicyOption, makeId, notifyChanged } = rt;
  const {
    activeListenerSourceSql,
    decodeEventRow,
    decodeListenerRow,
    cleanupDrainedEvents,
    validateActiveListener,
  } = guards;

  // A thread wake can consume several listeners while its executor runs outside the mutation permit.
  const inFlight = new Set<EventListenerId>();
  const deliveryClaim = () => {
    const held = new Set<EventListenerId>();
    return {
      available: (id: EventListenerId) => !inFlight.has(id) || held.has(id),
      take(id: EventListenerId) {
        if (inFlight.has(id)) return held.has(id);
        inFlight.add(id);
        held.add(id);
        return true;
      },
      release: Effect.sync(() => {
        for (const id of held) inFlight.delete(id);
        held.clear();
      }),
    };
  };

  const hasOtherActiveBlockersForThread = Effect.fn(
    "EventBusService.hasOtherActiveBlockersForThread",
  )(function* (threadId: ThreadId, excludeListenerId?: EventListenerId) {
    const rows = yield* sql`
      SELECT 1 FROM event_listeners l
      WHERE l.enabled = 1 AND l.quarantined = 0 AND l.paused_by_archive = 0 AND l.blocking = 1
        AND ${activeListenerSourceSql("l")}
        AND ((l.owner_kind = 'thread' AND l.owner_id = ${threadId})
          OR (l.action_kind = 'thread_wake' AND json_extract(l.action_config_json, '$.threadId') = ${threadId}))
        AND l.listener_id IS NOT ${excludeListenerId ?? null}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    return rows.length > 0;
  });
  const webhookDenied = () =>
    managedPolicyOption._tag === "Some" &&
    ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks") !== undefined;
  const admitsEntry = (listener: EventListener, entry: BufferedThreadWakeEntry) => {
    const { event } = entry;
    if (
      !entry.remoteDeliveryId &&
      (event.isWebhook ||
        event.eventType.startsWith("webhook.") ||
        entry.rawWebhookRequestJson !== null) &&
      webhookDenied()
    )
      return false;
    return gapCarrier(entry) || eventMatchesListener(listener, event);
  };
  const verifyEventSourceLive = Effect.fn("EventBusService.verifyEventSourceLive")(function* (
    row: {
      readonly event_id: string;
      readonly seq?: number | null | undefined;
      readonly source_id: string | null;
      readonly is_webhook?: number | null | undefined;
      readonly event_type: string;
    },
    scopeCols: { readonly scopeKind: string; readonly scopeId: string | null },
    now: string,
  ) {
    const webhookPolicyDenied = webhookDenied();
    const isWebhookEvent = row.is_webhook === 1 || row.event_type.startsWith("webhook.");
    const finalizeSkippedSourceEvent = () =>
      (row.seq ?? 0) === 0
        ? sql`
            UPDATE event_stream
            SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
            WHERE event_id = ${row.event_id} AND status = 'pending' AND seq = 0
          `.pipe(Effect.ignore)
        : // Never cancel or hide an already-published (seq > 0) peer log record; only halt local retries.
          sql`
            UPDATE event_stream
            SET status = 'delivered',
                delivered_at = ${now},
                next_retry_at = NULL,
                raw_webhook_request_json = NULL
            WHERE event_id = ${row.event_id} AND status = 'pending'
          `.pipe(Effect.ignore);
    if (row.source_id === null) {
      if (isWebhookEvent && webhookPolicyDenied) {
        yield* finalizeSkippedSourceEvent();
        yield* notifyChanged;
        return { cancelled: true as const };
      }
      return { cancelled: false as const };
    }
    const sourceRows = yield* sql<{
      readonly enabled: number;
      readonly quarantined: number;
      readonly kind: string;
      readonly scope_kind: string;
      readonly scope_id: string | null;
    }>`
      SELECT enabled, quarantined, kind, scope_kind, scope_id
      FROM event_sources
      WHERE source_id = ${row.source_id}
    `.pipe(mapEventError("Could not verify event source status."));
    const sourceRow = sourceRows[0];
    const blockedByWebhookPolicy =
      (isWebhookEvent || sourceRow?.kind === "webhook") && webhookPolicyDenied;
    const scopeMoved =
      sourceRow !== undefined &&
      (sourceRow.scope_kind !== scopeCols.scopeKind || sourceRow.scope_id !== scopeCols.scopeId);
    const isSequencedWatchRetry =
      (row.seq ?? 0) > 0 &&
      sourceRow !== undefined &&
      (sourceRow.kind === "thread_watch" || sourceRow.kind === "pull_request");
    if (
      !sourceRow ||
      (sourceRow.enabled !== 1 && !isSequencedWatchRetry) ||
      sourceRow.quarantined === 1 ||
      blockedByWebhookPolicy ||
      scopeMoved
    ) {
      yield* finalizeSkippedSourceEvent();
      yield* notifyChanged;
      return { cancelled: true as const };
    }
    return { cancelled: false as const };
  });

  const isOverriddenBySpecificBotListener = Effect.fn(
    "EventBusService.isOverriddenBySpecificBotListener",
  )(function* (
    liveListener: EventListener,
    event: StreamEvent,
    scopeCols: { readonly scopeKind: string; readonly scopeId: string | null },
  ) {
    if (
      liveListener.owner.kind !== "bot" ||
      liveListener.sourceId !== null ||
      (event.sourceId === null && event.createdByThreadId == null) ||
      liveListener.isCatchAllThreadListener !== true
    ) {
      return false;
    }
    const otherBotListeners =
      scopeCols.scopeId === null
        ? yield* sql<EventListenerRow>`
            SELECT * FROM event_listeners
            WHERE owner_kind = 'bot'
              AND owner_id = ${liveListener.owner.botId}
              AND enabled = 1
              AND quarantined = 0
              AND paused_by_archive = 0
              AND scope_kind = ${scopeCols.scopeKind}
              AND scope_id IS NULL
              AND listener_id <> ${liveListener.id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>))
        : yield* sql<EventListenerRow>`
            SELECT * FROM event_listeners
            WHERE owner_kind = 'bot'
              AND owner_id = ${liveListener.owner.botId}
              AND enabled = 1
              AND quarantined = 0
              AND paused_by_archive = 0
              AND scope_kind = ${scopeCols.scopeKind}
              AND scope_id = ${scopeCols.scopeId}
              AND listener_id <> ${liveListener.id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
    const filterTarget = buildEventFilterContext(event);
    for (const otherRow of otherBotListeners) {
      const other = yield* decodeListenerRow(otherRow).pipe(Effect.orElseSucceed(() => null));
      if (other === null || !other.enabled) continue;
      if (other.sourceId !== null && other.sourceId !== event.sourceId) continue;
      const isExplicitMatch =
        (event.sourceId !== null && other.sourceId === event.sourceId) ||
        (event.createdByThreadId != null &&
          other.filters.some((f) => f.fieldPath === "createdByThreadId"));
      if (
        isExplicitMatch &&
        event.urgency >= (other.minUrgency ?? 1) &&
        matchesEventPattern(other.eventTypePattern, event.eventType) &&
        matchesEventFilters(filterTarget, other.filters)
      ) {
        return true;
      }
    }
    return false;
  });

  const disablePairedRemoteThreadWatchSource = Effect.fn(
    "EventBusService.disablePairedRemoteThreadWatchSource",
  )(function* (
    listener: {
      readonly systemKind?: string | null | undefined;
      readonly owner: { readonly kind: string; readonly threadId?: ThreadId | undefined };
      readonly sourceEnvironmentId?: EnvironmentId | null | undefined;
      readonly scope: { readonly kind: string; readonly threadId?: ThreadId | undefined };
    },
    now: string,
  ) {
    if (
      listener.systemKind === "thread_watch" &&
      listener.owner.kind === "thread" &&
      listener.owner.threadId !== undefined &&
      listener.sourceEnvironmentId &&
      listener.scope.kind === "thread" &&
      listener.scope.threadId !== undefined
    ) {
      const pairedSourceId = threadWatchSourceId(
        listener.owner.threadId,
        listener.scope.threadId,
        listener.sourceEnvironmentId,
      );
      yield* sql`
        UPDATE event_sources
        SET enabled = 0, updated_at = ${now}
        WHERE source_id = ${pairedSourceId}
      `.pipe(Effect.ignore);
    }
  });

  const decideForRow = (input: {
    readonly liveRow: EventListenerRow;
    readonly liveListener: EventListener;
    readonly trigger: DeliveryTrigger;
    readonly otherBlockersActive: boolean;
    readonly hasMatchedEvents: boolean;
    readonly hasGap: boolean;
    readonly nowMs: number;
    readonly nowIso: string;
  }) =>
    decideListenerDelivery({
      listener: {
        enabled: input.liveRow.enabled === 1 && input.liveListener.enabled,
        userPaused: input.liveRow.user_paused === 1,
        pausedByArchive: input.liveRow.paused_by_archive === 1,
        pausedByUnlink: input.liveRow.paused_by_unlink === 1,
        quarantined: input.liveRow.quarantined === 1,
        once: input.liveListener.once,
        blocking: input.liveListener.blocking === true,
        pauseBehavior: input.liveListener.pauseBehavior ?? "buffer",
        debounceMs: input.liveListener.debounceMs ?? null,
        maxWaitMs: input.liveListener.maxWaitMs ?? null,
        debounceStartedAt: input.liveRow.debounce_started_at ?? null,
        actionKind: input.liveListener.action.kind,
        systemKind: input.liveListener.systemKind ?? null,
      },
      trigger: input.trigger,
      otherBlockersActive: input.otherBlockersActive,
      hasMatchedEvents: input.hasMatchedEvents,
      hasGap: input.hasGap,
      nowMs: input.nowMs,
      nowIso: input.nowIso,
    });

  const disarmEarlierBlocker = Effect.fn("EventBusService.disarmEarlierBlocker")(function* (
    liveListener: EventListener,
    claimedDbRevision: number,
    now: string,
  ) {
    const updatedRows = yield* sql<{ readonly revision: number }>`
      UPDATE event_listeners
      SET blocking = 0,
          enabled = ${liveListener.once ? 0 : 1},
          user_paused = 0,
          await_mode = ${liveListener.once ? "none" : (liveListener.awaitMode ?? "none")},
          debounce_started_at = NULL,
          debounce_flush_at = NULL,
          flush_retry_at = NULL,
          flush_attempts = 0,
          revision = revision + 1,
          updated_at = ${now}
      WHERE listener_id = ${liveListener.id}
        AND revision = ${claimedDbRevision}
      RETURNING revision
    `.pipe(mapEventError("Could not disarm blocking listener."));
    if (updatedRows.length === 0) {
      return { updated: false as const, revision: claimedDbRevision };
    }
    if (liveListener.once) {
      yield* disablePairedRemoteThreadWatchSource(liveListener, now);
    }
    return { updated: true as const, revision: updatedRows[0]!.revision };
  });

  const insertLocalBufferedDeliveries = Effect.fn("EventBusService.insertLocalBufferedDeliveries")(
    function* (
      listenerId: EventListenerId,
      eventIds: ReadonlyArray<StreamEventId>,
      bufferReason: "paused" | "blocked" | "debounce",
      now: string,
    ) {
      for (const eventId of eventIds) {
        yield* sql`
          INSERT OR IGNORE INTO event_deliveries (
            event_id, listener_id, outcome, status, buffer_reason, buffered_at, delivered_at
          ) VALUES (${eventId}, ${listenerId}, 'buffered', 'buffered', ${bufferReason}, ${now}, ${now})
        `.pipe(mapEventError("Could not persist buffered event delivery."));
      }
      // Enforce per-listener buffer ceiling so paused/blocked listeners never grow unboundedly.
      const overflowRows = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM event_deliveries
        WHERE listener_id = ${listenerId} AND status = 'buffered'
        ORDER BY (retry_key IS NOT NULL) DESC, buffered_at DESC, rowid DESC
        LIMIT -1 OFFSET ${MAX_BUFFERED_DELIVERIES_PER_LISTENER}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly event_id: string }>));
      if (overflowRows.length > 0) {
        const overflowIds = overflowRows.map((row) => StreamEventId.make(row.event_id));
        yield* sql`
          UPDATE event_deliveries
          SET status = 'dropped', outcome = 'buffer_overflow', delivered_at = ${now}
          WHERE listener_id = ${listenerId}
            AND status = 'buffered'
            AND ${sql.in("event_id", overflowIds)}
        `.pipe(Effect.ignore);
        yield* cleanupDrainedEvents(overflowIds);
      }
    },
  );

  const loadLocalBufferOverflowGap = Effect.fn("EventBusService.loadLocalBufferOverflowGap")(
    function* (
      listenerIds: ReadonlyArray<EventListenerId>,
    ): Effect.fn.Return<EventGroupGap | undefined> {
      const uniqueIds = [...new Set(listenerIds)];
      if (uniqueIds.length === 0) return undefined;
      const rows = yield* sql<{ readonly max_seq: number | null; readonly cnt: number }>`
        SELECT MAX(COALESCE(s.seq, 0)) AS max_seq, COUNT(*) AS cnt
        FROM event_deliveries d
        LEFT JOIN event_stream s ON s.event_id = d.event_id
        WHERE d.status = 'dropped'
          AND d.outcome = 'buffer_overflow'
          AND ${sql.in("d.listener_id", uniqueIds)}
      `.pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<{ readonly max_seq: number | null; readonly cnt: number }>,
        ),
      );
      const count = rows[0]?.cnt ?? 0;
      if (count <= 0) return undefined;
      const maxSeq = rows[0]?.max_seq ?? 0;
      return {
        kind: "retention_gap",
        sourceEnvironmentId: localEnvironmentId ?? EnvironmentId.make("local"),
        previousLogId: null,
        currentLogId: "",
        missedBeforeSeq: maxSeq > 0 ? maxSeq + 1 : 1,
      };
    },
  );

  const clearLocalBufferOverflowGaps = Effect.fn("EventBusService.clearLocalBufferOverflowGaps")(
    function* (listenerIds: ReadonlyArray<EventListenerId>) {
      const uniqueIds = [...new Set(listenerIds)];
      if (uniqueIds.length === 0) return;
      yield* sql`
        UPDATE event_deliveries
        SET outcome = 'ignored'
        WHERE status = 'dropped'
          AND outcome = 'buffer_overflow'
          AND ${sql.in("listener_id", uniqueIds)}
      `.pipe(Effect.ignore);
    },
  );

  const threadWakeContractKey = (listener: EventListener): string =>
    listener.action.kind === "thread_wake"
      ? `${listener.action.freshContext === true ? "fresh" : "reuse"}:${listener.action.promptTemplate ?? ""}`
      : listener.action.kind;

  const liveRemotePrefix = "remote:";
  const buildRemoteDeliveryKey = (input: {
    readonly sourceEnvironmentId: EnvironmentId | null;
    readonly remoteLogId: string | null;
    readonly events: ReadonlyArray<StreamEvent>;
    readonly gap?: EventGroupGap | undefined;
  }): string => {
    const envPart = input.sourceEnvironmentId ?? "unknown-env";
    const logPart = input.remoteLogId ?? "unknown-log";
    if (input.events.length > 0) {
      const seqs = input.events.map((evt) =>
        typeof evt.seq === "number" && evt.seq > 0 ? String(evt.seq) : evt.id,
      );
      const first = seqs[0]!;
      const last = seqs[seqs.length - 1]!;
      return `${liveRemotePrefix}${envPart}:${logPart}:${first === last ? first : `${first}-${last}`}:${seqs.length}`;
    }
    return `remote-gap:${envPart}:${logPart}:${input.gap?.kind ?? "gap"}:${input.gap?.missedBeforeSeq ?? 0}`;
  };

  const bufferedAction = (entries: readonly BufferedThreadWakeEntry[], group: EventGroup) => {
    const first = entries.find((entry) => entry.remoteDeliveryId !== undefined);
    const deliveryKey =
      first?.retryKey ?? (first ? `remote-buf:${first.remoteDeliveryId}` : undefined);
    // Live peer pulls use the newest event; a retry must keep that trigger after moving to the buffer.
    const event = deliveryKey?.startsWith(liveRemotePrefix)
      ? group.events.at(-1)!
      : group.events[0]!;
    const rawWebhookRequests = new Map<StreamEventId, WebhookRequest>();
    let rawWebhookRequest: WebhookRequest | undefined;
    for (const entry of entries) {
      if (entry.rawWebhookRequestJson === null) continue;
      const decoded = decodeRawWebhookRequestOption(entry.rawWebhookRequestJson);
      if (decoded._tag === "Some") {
        rawWebhookRequests.set(entry.event.id, decoded.value);
        rawWebhookRequest = decoded.value;
      }
    }
    return {
      event,
      group,
      ...(deliveryKey ? { deliveryKey } : {}),
      ...(rawWebhookRequest !== undefined ? { rawWebhookRequest } : {}),
      ...(rawWebhookRequests.size > 0 ? { rawWebhookRequests } : {}),
    };
  };
  // An action may already have stored the payload under its idempotency key before asking for a retry.
  const pinBufferedBatch = Effect.fn("EventBusService.pinBufferedBatch")(function* (
    entries: readonly BufferedThreadWakeEntry[],
    key: string,
  ) {
    const local = entries.filter((entry) => !entry.remoteDeliveryId);
    for (const [listenerId, rows] of Map.groupBy(local, (entry) => entry.listenerId)) {
      const eventIds = rows.map((row) => row.event.id);
      yield* sql`
        UPDATE event_deliveries SET retry_key = ${key}
        WHERE listener_id = ${listenerId} AND status = 'buffered' AND ${sql.in("event_id", eventIds)}
      `.pipe(mapEventError("Could not preserve retry batch."));
    }
    const ids = entries.flatMap((entry) =>
      entry.remoteDeliveryId ? [entry.remoteDeliveryId] : [],
    );
    if (ids.length) {
      yield* sql`
        UPDATE event_remote_buffered_deliveries SET retry_key = ${key}
        WHERE ${sql.in("delivery_id", ids)}
      `.pipe(mapEventError("Could not preserve retry batch."));
    }
  });

  const recordRemoteReceipts = Effect.fn("EventBusService.recordRemoteReceipts")(function* (input: {
    readonly sourceEnvironmentId: EnvironmentId | null;
    readonly remoteLogId: string | null;
    readonly listenerId: EventListenerId;
    readonly events: ReadonlyArray<StreamEvent>;
    readonly now: string;
  }) {
    if (
      input.sourceEnvironmentId === null ||
      input.remoteLogId === null ||
      input.remoteLogId.length === 0
    ) {
      return;
    }
    for (const evt of input.events) {
      if (typeof evt.seq === "number" && evt.seq > 0) {
        yield* sql`
          INSERT OR IGNORE INTO event_remote_receipts (
            source_environment_id, log_id, seq, listener_id, delivered_at
          ) VALUES (
            ${input.sourceEnvironmentId}, ${input.remoteLogId}, ${evt.seq}, ${input.listenerId}, ${input.now}
          )
        `;
      }
    }
  });

  const insertRemoteBufferedDeliveries = Effect.fn(
    "EventBusService.insertRemoteBufferedDeliveries",
  )(function* (
    listener: EventListener,
    events: ReadonlyArray<StreamEvent>,
    gap: EventGroupGap | undefined,
    bufferReason: "paused" | "blocked" | "debounce",
    now: string,
    remoteOrigin?: {
      readonly retryKey?: string;
      readonly sourceEnvironmentId: EnvironmentId | null;
      readonly remoteLogId: string | null;
    },
  ) {
    const eventsToBuffer = events.length ? events : [remoteGapEvent(listener, gap, now)];
    const encodedGapOpt =
      gap !== undefined ? encodeEventGroupGapOption(gap) : { _tag: "None" as const };
    const gapJson = encodedGapOpt._tag === "Some" ? encodedGapOpt.value : null;
    const targetThreadId = listener.action.kind === "thread_wake" ? listener.action.threadId : "";
    const originEnvId = remoteOrigin?.sourceEnvironmentId ?? listener.sourceEnvironmentId ?? null;
    const originLogId = remoteOrigin?.remoteLogId ?? null;
    const sourceEnvKey = originEnvId ?? "";
    const remoteLogKey = originLogId ?? "";
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < eventsToBuffer.length; i++) {
            const evt = eventsToBuffer[i]!;
            const encodedEvtOpt = encodeStreamEventOption(evt);
            if (encodedEvtOpt._tag !== "Some") continue;
            const deliveryId = yield* makeId("rembuf");
            const evtSeq = typeof evt.seq === "number" && evt.seq > 0 ? evt.seq : 0;
            yield* sql`
              INSERT OR IGNORE INTO event_remote_buffered_deliveries (
                delivery_id, listener_id, thread_id, source_environment_id, remote_log_id,
                remote_seq, event_id, event_json, gap_json, buffer_reason, buffered_at, retry_key
              ) VALUES (
                ${deliveryId}, ${listener.id}, ${targetThreadId}, ${sourceEnvKey}, ${remoteLogKey},
                ${evtSeq}, ${evt.id}, ${encodedEvtOpt.value}, ${i === 0 ? gapJson : null},
                ${bufferReason}, ${now}, ${remoteOrigin?.retryKey ?? null}
              )
            `;
          }
          // Record remote receipts atomically with buffered acceptance so a cursor-write failure
          // or race after flushing the buffer can never replay the same remote (logId, seq).
          yield* recordRemoteReceipts({
            sourceEnvironmentId: originEnvId,
            remoteLogId: originLogId,
            listenerId: listener.id,
            events,
            now,
          });
          const overflowRows = yield* sql<{
            readonly delivery_id: string;
            readonly remote_seq: number | null;
          }>`
            SELECT delivery_id, remote_seq
            FROM event_remote_buffered_deliveries
            WHERE listener_id = ${listener.id}
            ORDER BY (retry_key IS NOT NULL) DESC, buffered_at DESC, rowid DESC
            LIMIT -1 OFFSET ${MAX_BUFFERED_DELIVERIES_PER_LISTENER}
          `;
          if (overflowRows.length > 0) {
            const overflowIds = overflowRows.map((row) => row.delivery_id);
            const maxDroppedSeq = overflowRows.reduce(
              (max, row) => Math.max(max, row.remote_seq ?? 0),
              0,
            );
            yield* sql`
              DELETE FROM event_remote_buffered_deliveries
              WHERE ${sql.in("delivery_id", overflowIds)}
            `;
            // Stamp an explicit retention_gap on the oldest surviving buffered row so the
            // resumed EventGroup surfaces buffer overflow instead of silently losing events.
            const oldestSurviving = yield* sql<{
              readonly delivery_id: string;
              readonly gap_json: string | null;
            }>`
              SELECT delivery_id, gap_json
              FROM event_remote_buffered_deliveries
              WHERE listener_id = ${listener.id}
                AND retry_key IS NULL
              ORDER BY buffered_at ASC, rowid ASC
              LIMIT 1
            `;
            const surviving = oldestSurviving[0];
            if (surviving !== undefined && surviving.gap_json === null && originEnvId !== null) {
              const overflowGapOpt = encodeEventGroupGapOption({
                kind: "retention_gap",
                sourceEnvironmentId: originEnvId,
                previousLogId: originLogId,
                currentLogId: originLogId ?? "",
                missedBeforeSeq: maxDroppedSeq > 0 ? maxDroppedSeq + 1 : 1,
              });
              if (overflowGapOpt._tag === "Some") {
                yield* sql`
                  UPDATE event_remote_buffered_deliveries
                  SET gap_json = ${overflowGapOpt.value}
                  WHERE delivery_id = ${surviving.delivery_id}
                `;
              }
            }
          }
        }),
      )
      .pipe(mapEventError("Could not persist remote buffered delivery."));
  });

  const loadBufferedThreadWakeEntries = Effect.fn("EventBusService.loadBufferedThreadWakeEntries")(
    function* (threadId: ThreadId): Effect.fn.Return<ReadonlyArray<BufferedThreadWakeEntry>> {
      // Strictly load ONLY blocker-held buffered deliveries (never manually-paused or debouncing rows!).
      const rows = yield* sql<
        StreamEventRow & {
          readonly delivery_listener_id: string;
          readonly retry_key: string | null;
        }
      >`
        SELECT s.*, d.listener_id AS delivery_listener_id, d.retry_key
        FROM event_deliveries d
        INNER JOIN event_stream s ON s.event_id = d.event_id
        INNER JOIN event_listeners l ON l.listener_id = d.listener_id
        WHERE d.status = 'buffered'
          AND (d.buffer_reason = 'blocked' OR (d.buffer_reason IS NULL AND l.enabled = 1))
          AND l.quarantined = 0
          AND l.paused_by_archive = 0
          AND l.user_paused = 0
          AND l.paused_by_unlink = 0
          AND l.action_kind = 'thread_wake'
          AND (
            (l.owner_kind = 'thread' AND l.owner_id = ${threadId})
            OR json_extract(l.action_config_json, '$.threadId') = ${threadId}
          )
        ORDER BY s.created_at ASC, s.seq ASC
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
      const localEntries: Array<BufferedThreadWakeEntry> = rows.map((row) => ({
        event: decodeEventRow(row),
        listenerId: EventListenerId.make(row.delivery_listener_id),
        rawWebhookRequestJson: row.raw_webhook_request_json ?? null,
        retryKey: row.retry_key,
      }));

      const remoteRows = yield* sql<RemoteBufferRow>`
        SELECT r.delivery_id, r.listener_id, r.remote_log_id, r.event_json, r.gap_json, r.retry_key
        FROM event_remote_buffered_deliveries r
        INNER JOIN event_listeners l ON l.listener_id = r.listener_id
        WHERE r.thread_id = ${threadId}
          AND r.buffer_reason = 'blocked'
          AND l.quarantined = 0
          AND l.paused_by_archive = 0
          AND l.user_paused = 0
          AND l.paused_by_unlink = 0
        ORDER BY r.buffered_at ASC
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
      const remoteEntries = decodeRemoteEntries(remoteRows);

      return [...localEntries, ...remoteEntries].toSorted((a, b) =>
        a.event.createdAt.localeCompare(b.event.createdAt),
      );
    },
  );

  // Only combine wakes whose prompt and context settings match the carrier listener.
  const loadValidatedBufferedThreadWakeEntries = Effect.fn(
    "EventBusService.loadValidatedBufferedThreadWakeEntries",
  )(function* (
    threadId: ThreadId,
    now: string,
    claim: ReturnType<typeof deliveryClaim>,
    primaryListener?: EventListener,
  ): Effect.fn.Return<BufferedWakeGroup> {
    const entries = yield* loadBufferedThreadWakeEntries(threadId);
    if (!entries.length) return noBufferedWakes;

    const distinctListenerIds = [...new Set(entries.map((entry) => entry.listenerId))];
    const listenerRows = yield* sql<EventListenerRow>`
      SELECT * FROM event_listeners WHERE ${sql.in("listener_id", distinctListenerIds)}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventListenerRow>));
    const validListeners = new Map<EventListenerId, ListenerSettlementSnapshot>();
    const pausedListenerIds = new Set<EventListenerId>();

    for (const row of listenerRows) {
      if (row.quarantined === 1) continue;
      const lid = EventListenerId.make(row.listener_id);
      if (row.user_paused === 1 || row.paused_by_unlink === 1 || row.paused_by_archive === 1) {
        pausedListenerIds.add(lid);
        continue;
      }
      const decoded = yield* decodeListenerRow(row).pipe(Effect.orElseSucceed(() => null));
      if (decoded === null) continue;
      if (!(yield* Effect.isSuccess(validateActiveListener(decoded, "default")))) continue;
      validListeners.set(lid, { listener: decoded, dbRevision: row.revision ?? 1 });
    }

    const droppedEntries: Array<BufferedThreadWakeEntry> = [];
    const matchedValidEntries: Array<BufferedThreadWakeEntry> = [];
    for (const entry of entries) {
      if (pausedListenerIds.has(entry.listenerId)) {
        continue;
      }
      const listener = validListeners.get(entry.listenerId)?.listener;
      if (listener && admitsEntry(listener, entry)) {
        matchedValidEntries.push(entry);
      } else {
        droppedEntries.push(entry);
      }
    }

    if (droppedEntries.length)
      yield* settleBufferedEntries(droppedEntries, "delivered", "ignored", now);

    const consolidatedSnapshots = new Map<EventListenerId, ListenerSettlementSnapshot>();
    const selectedEntries: BufferedThreadWakeEntry[] = [];
    let targetKey = primaryListener && threadWakeContractKey(primaryListener);
    const retryKey = primaryListener
      ? undefined
      : matchedValidEntries.find((entry) => entry.retryKey)?.retryKey;
    let hasRemainingSiblingGroups = false;
    for (const entry of matchedValidEntries) {
      if ((entry.retryKey ?? undefined) !== retryKey) {
        hasRemainingSiblingGroups = true;
        continue;
      }
      const { listenerId } = entry;
      if (!claim.available(listenerId)) continue;
      const snapshot = validListeners.get(listenerId)!;
      const key = threadWakeContractKey(snapshot.listener);
      targetKey ??= key;
      if (key !== targetKey && listenerId !== primaryListener?.id) {
        hasRemainingSiblingGroups = true;
        continue;
      }
      claim.take(listenerId);
      selectedEntries.push(entry);
      consolidatedSnapshots.set(listenerId, snapshot);
    }
    if (!selectedEntries.length) return noBufferedWakes;
    const overflowGap = yield* loadLocalBufferOverflowGap([...consolidatedSnapshots.keys()]);
    return {
      consolidatedBuffered: selectedEntries,
      consolidatedSnapshots,
      overflowGap,
      hasRemainingSiblingGroups,
    };
  });
  const consolidateWakes = (
    claim: ReturnType<typeof deliveryClaim>,
    listener: EventListener,
    now: string,
    consolidate: boolean,
  ) =>
    consolidate && listener.action.kind === "thread_wake"
      ? loadValidatedBufferedThreadWakeEntries(listener.action.threadId, now, claim, listener)
      : Effect.succeed(noBufferedWakes);
  const settleBufferedEntries = Effect.fn("EventBusService.settleBufferedEntries")(function* (
    entries: ReadonlyArray<BufferedThreadWakeEntry>,
    status: "delivered" | "dropped" | "failed",
    outcome: string,
    now: string,
  ) {
    const localEventIds: Array<StreamEventId> = [];
    for (const { event, listenerId, remoteDeliveryId } of entries) {
      if (remoteDeliveryId !== undefined) {
        yield* sql`
          DELETE FROM event_remote_buffered_deliveries WHERE delivery_id = ${remoteDeliveryId}
        `.pipe(Effect.ignore);
      } else {
        localEventIds.push(event.id);
        yield* sql`
          UPDATE event_deliveries
          SET status = ${status}, outcome = ${outcome}, delivered_at = ${now}
          WHERE event_id = ${event.id} AND listener_id = ${listenerId} AND status = 'buffered'
        `.pipe(Effect.ignore);
      }
    }
    return yield* cleanupDrainedEvents(localEventIds);
  });

  /**
   * Single unified post-execution settlement helper shared by local immediate dispatch,
   * listener buffer flushes, thread unblock flushes, and remote peer delivery.
   * Must be called inside `listenerMutationPermit`.
   */
  const finalizeDeliveredListeners = Effect.fn("EventBusService.finalizeDeliveredListeners")(
    function* (input: {
      readonly primary?: {
        readonly listener: EventListener;
        readonly claimedDbRevision: number;
        readonly clearDebounceIfMatch?: string | null | undefined;
        readonly clearFlushRetry?: boolean | undefined;
        readonly isGapOnly?: boolean | undefined;
      };
      readonly deliveredEntries: ReadonlyArray<BufferedThreadWakeEntry>;
      readonly consolidatedSnapshots: ReadonlyMap<EventListenerId, ListenerSettlementSnapshot>;
      readonly outcome: Exclude<EventBusActionOutcome, "retry">;
      readonly now: string;
    }) {
      const affectedThreadIds = new Set<ThreadId>();
      const unblockedThreadIds = new Set<ThreadId>();
      let primaryPostRevision = input.primary?.claimedDbRevision;

      if (input.deliveredEntries.length) {
        const drainedSettlement = yield* settleBufferedEntries(
          input.deliveredEntries,
          "delivered",
          input.outcome,
          input.now,
        );
        for (const tid of drainedSettlement.reconcileThreadIds) affectedThreadIds.add(tid);
        for (const tid of drainedSettlement.unblockedThreadIds) unblockedThreadIds.add(tid);
      }

      const settleSnapshot = Effect.fnUntraced(function* (
        snap: ListenerSettlementSnapshot,
        opts?: {
          readonly clearDebounceIfMatch?: string | null | undefined;
          readonly clearFlushRetry?: boolean | undefined;
          readonly isPrimary?: boolean | undefined;
          readonly isGapOnly?: boolean | undefined;
        },
      ) {
        const { listener, dbRevision } = snap;
        if (input.outcome === "handled" || input.outcome === "silent") {
          if (listener.once && opts?.isGapOnly !== true) {
            const updatedRows = yield* sql<{ readonly revision: number }>`
                UPDATE event_listeners
                SET last_triggered_at = ${input.outcome === "handled" ? input.now : listener.lastTriggeredAt},
                    trigger_count = trigger_count + ${input.outcome === "handled" ? 1 : 0},
                    enabled = 0,
                    user_paused = 0,
                    blocking = 0,
                    await_mode = 'none',
                    flush_retry_at = NULL,
                    flush_attempts = 0,
                    revision = revision + 1,
                    updated_at = ${input.now}
                WHERE listener_id = ${listener.id}
                  AND revision = ${dbRevision}
                RETURNING revision
              `.pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly revision: number }>),
            );
            if (updatedRows.length > 0) {
              if (opts?.isPrimary === true) {
                primaryPostRevision = updatedRows[0]!.revision;
              }
              yield* disablePairedRemoteThreadWatchSource(listener, input.now);
              if (listener.owner.kind === "thread") {
                affectedThreadIds.add(listener.owner.threadId);
                if (listener.blocking) {
                  unblockedThreadIds.add(listener.owner.threadId);
                }
              }
              if (listener.blocking && listener.action.kind === "thread_wake") {
                unblockedThreadIds.add(listener.action.threadId);
              }
            }
          } else {
            // A gap-only delivery (zero matching events) must NEVER disarm a repeating blocking gate.
            const clearBlocking = listener.blocking && opts?.isGapOnly !== true;
            const updatedRows = yield* sql<{ readonly revision: number }>`
                UPDATE event_listeners
                SET last_triggered_at = ${input.outcome === "handled" ? input.now : listener.lastTriggeredAt},
                    trigger_count = trigger_count + ${input.outcome === "handled" ? 1 : 0},
                    blocking = ${clearBlocking ? 0 : listener.blocking ? 1 : 0},
                    flush_retry_at = NULL,
                    flush_attempts = 0,
                    revision = revision + ${clearBlocking ? 1 : 0},
                    updated_at = ${input.now}
                WHERE listener_id = ${listener.id}
                  AND revision = ${dbRevision}
                RETURNING revision
              `.pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly revision: number }>),
            );
            if (updatedRows.length > 0) {
              if (clearBlocking) {
                if (opts?.isPrimary === true) {
                  primaryPostRevision = updatedRows[0]!.revision;
                }
                if (listener.owner.kind === "thread") {
                  unblockedThreadIds.add(listener.owner.threadId);
                }
                if (listener.action.kind === "thread_wake") {
                  unblockedThreadIds.add(listener.action.threadId);
                }
              }
              if (listener.owner.kind === "thread" && input.outcome === "silent") {
                affectedThreadIds.add(listener.owner.threadId);
              }
            }
          }
        } else if (opts?.clearFlushRetry === true) {
          yield* sql`
              UPDATE event_listeners
              SET flush_retry_at = NULL, flush_attempts = 0
              WHERE listener_id = ${listener.id}
            `.pipe(Effect.ignore);
        }

        if (opts?.clearDebounceIfMatch !== undefined) {
          yield* sql`
                UPDATE event_listeners
                SET debounce_started_at = NULL, debounce_flush_at = NULL
                WHERE listener_id = ${listener.id}
                  AND debounce_flush_at IS ${opts.clearDebounceIfMatch}
                  AND NOT EXISTS (
                    SELECT 1 FROM event_deliveries d
                    WHERE d.listener_id = ${listener.id}
                      AND d.status = 'buffered'
                      AND (d.buffer_reason = 'debounce' OR d.buffer_reason IS NULL)
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM event_remote_buffered_deliveries r
                    WHERE r.listener_id = ${listener.id}
                      AND r.buffer_reason = 'debounce'
                  )
              `.pipe(Effect.ignore);
        }
      });

      const primaryId = input.primary?.listener.id;
      if (input.primary !== undefined) {
        yield* settleSnapshot(
          {
            listener: input.primary.listener,
            dbRevision: input.primary.claimedDbRevision,
          },
          {
            clearDebounceIfMatch: input.primary.clearDebounceIfMatch,
            clearFlushRetry: input.primary.clearFlushRetry,
            isPrimary: true,
            isGapOnly: input.primary.isGapOnly,
          },
        );
      }

      for (const [listenerId, snap] of input.consolidatedSnapshots) {
        if (listenerId === primaryId) continue;
        yield* settleSnapshot(snap, {
          clearFlushRetry: true,
          isGapOnly: !input.deliveredEntries.some(
            (entry) => entry.listenerId === listenerId && !gapCarrier(entry),
          ),
        });
      }

      return { affectedThreadIds, unblockedThreadIds, primaryPostRevision };
    },
  );

  return {
    deliveryClaim,
    hasOtherActiveBlockersForThread,
    admitsEntry,
    gapCarrier,
    decodeRemoteEntries,
    verifyEventSourceLive,
    isOverriddenBySpecificBotListener,
    disablePairedRemoteThreadWatchSource,
    consolidateWakes,
    decideForRow,
    disarmEarlierBlocker,
    insertLocalBufferedDeliveries,
    loadLocalBufferOverflowGap,
    clearLocalBufferOverflowGaps,
    buildRemoteDeliveryKey,
    bufferedAction,
    pinBufferedBatch,
    recordRemoteReceipts,
    insertRemoteBufferedDeliveries,
    loadValidatedBufferedThreadWakeEntries,
    settleBufferedEntries,
    finalizeDeliveredListeners,
  };
}

export type EventBusDeliveryState = ReturnType<typeof makeEventBusDeliveryState>;
