import {
  DEFAULT_EVENT_URGENCY,
  EVENT_TYPE_MAX_CHARS,
  type EventBusError,
  EventSourceId,
  type StreamEvent,
  StreamEventId,
  isReservedSystemEventType,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Mac from "effect/crypto/Mac";
import * as Metric from "effect/Metric";

import * as Metrics from "../observability/Metrics.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { findFailedWebhookFilter } from "../webhooks/webhookFilter.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "../webhooks/webhookTemplate.ts";
import { constantTimeEquals, verifyWebhookSignature } from "../webhooks/webhookVerification.ts";
import { matchesEventPattern } from "./BotPrompts.ts";
import {
  type EventBusRuntime,
  type EventSourceRow,
  WEBHOOK_MAX_QUEUED_PER_SOURCE,
  WEBHOOK_RATE_LIMIT_PER_MINUTE,
  WEBHOOK_RATE_WINDOW_MS,
  clampEventTitle,
  decodeScopeColumns,
  decodeSourceConfig,
  decodeUrgencyTier,
  encodePayloadJsonSafe,
  insertStreamEvent,
  encodeRawWebhookRequestOption,
  encodeScopeColumns,
  parseWebhookJsonBody,
  redactWebhookPath,
} from "./EventBusModel.ts";
import type { EventBusService } from "./EventBusService.ts";

export function makeEventBusWebhooks(
  rt: EventBusRuntime,
  deps: {
    readonly dispatchSingleEvent: (event: StreamEvent) => Effect.Effect<void, EventBusError>;
    readonly emit: EventBusService["Service"]["emit"];
  },
) {
  const {
    sql,
    digest,
    mac,
    managedPolicyOption,
    webhookClaimPermit,
    webhookRateWindows,
    sha256HexEffect,
    nowDateTime,
    notifyChanged,
    makeId,
  } = rt;
  const { dispatchSingleEvent, emit } = deps;

  const hasWebhookSource: EventBusService["Service"]["hasWebhookSource"] = (sourceId) =>
    sql<{ readonly source_id: string }>`
      SELECT source_id FROM event_sources
      WHERE source_id = ${sourceId} AND kind = 'webhook' AND quarantined = 0
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const handleWebhook: EventBusService["Service"]["handleWebhook"] = Effect.fn(
    "EventBusService.handleWebhook",
  )(function* (request) {
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      if (typeof v === "string") {
        normalizedHeaders[k.toLowerCase()] = v;
      }
    }
    const tokenHash = yield* sha256HexEffect(request.token);
    const bodyText = new TextDecoder().decode(request.rawBody);
    const safePath = redactWebhookPath(request.path, request.sourceId, request.token);
    const webhookRequest: WebhookRequest = {
      method: request.method,
      path: safePath,
      query: request.query ?? "",
      headers: normalizedHeaders,
      bodyText,
    };
    const parsedBody = parseWebhookJsonBody(bodyText);
    const title = typeof parsedBody.title === "string" ? clampEventTitle(parsedBody.title) : "";
    const safeHeaders = redactHeaders(normalizedHeaders);
    const safeQuery = redactQuery(webhookRequest.query);
    const isJsonObjectBody = Object.keys(parsedBody).length > 0 || bodyText.trim().startsWith("{");
    const payload = {
      ...parsedBody,
      method: request.method,
      path: webhookRequest.path,
      query: safeQuery,
      headers: safeHeaders,
      body: parsedBody,
      // Avoid duplicating JSON bodies a third time; keep raw bodyText only for non-JSON payloads.
      ...(isJsonObjectBody ? {} : { bodyText: bodyText.slice(0, 16_384) }),
    };
    const payloadJson = encodePayloadJsonSafe(payload);
    const rawWebhookEncoded = encodeRawWebhookRequestOption(webhookRequest);
    const rawWebhookRequestJson =
      rawWebhookEncoded._tag === "Some" ? rawWebhookEncoded.value : null;

    const computeDedupeKey = Effect.fn("EventBusService.computeDedupeKey")(function* (
      template: string | undefined,
    ) {
      if (template === undefined) return "";
      const rendered = renderWebhookPrompt(template, webhookRequest, "", true);
      if (rendered.missing.length > 0 || rendered.prompt === "") return "";
      return yield* sha256HexEffect(rendered.prompt);
    });

    const verifyWebhookRowDelivery = Effect.fn("EventBusService.verifyWebhookRowDelivery")(
      function* (targetRow: EventSourceRow, nowDt: DateTime.Utc) {
        const targetConfig = yield* decodeSourceConfig(targetRow.config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (targetConfig === null || targetConfig.kind !== "webhook") {
          return {
            ok: false as const,
            status: 500,
            error: "Invalid webhook source config.",
            outcome: "error",
          };
        }
        if (targetConfig.signature != null) {
          if (targetRow.webhook_secret === null) {
            return {
              ok: false as const,
              status: 401,
              error: "Webhook signing secret missing.",
              outcome: "rejected_signature",
            };
          }
          const sigValid = yield* verifyWebhookSignature({
            signature: {
              header: targetConfig.signature.header,
              prefix: targetConfig.signature.prefix ?? "",
              encoding: targetConfig.signature.encoding,
            },
            secret: targetRow.webhook_secret,
            headers: normalizedHeaders,
            body: request.rawBody,
          }).pipe(
            Effect.provideService(Mac.Mac, mac),
            Effect.orElseSucceed(() => false),
          );
          if (!sigValid) {
            return {
              ok: false as const,
              status: 401,
              error: "Invalid webhook signature.",
              outcome: "rejected_signature",
            };
          }
        }
        if (targetConfig.maxDeliveryAgeMinutes != null && request.relayReceivedAt !== undefined) {
          const receivedDt = DateTime.make(request.relayReceivedAt);
          if (receivedDt._tag === "Some") {
            const ageMs = DateTime.toEpochMillis(nowDt) - DateTime.toEpochMillis(receivedDt.value);
            if (ageMs > targetConfig.maxDeliveryAgeMinutes * 60_000) {
              return {
                ok: false as const,
                status: 410,
                error: "Webhook delivery expired.",
                outcome: "expired",
              };
            }
          }
        }
        return {
          ok: true as const,
          eventType: targetConfig.eventType ?? "webhook.received",
          config: targetConfig,
        };
      },
    );

    if (request.relayReceivedAt !== undefined) {
      const heldDt = DateTime.make(request.relayReceivedAt);
      if (heldDt._tag === "Some") {
        const arrivalNow = yield* nowDateTime;
        const delayMs = Math.max(
          0,
          DateTime.toEpochMillis(arrivalNow) - DateTime.toEpochMillis(heldDt.value),
        );
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(delayMs)).pipe(
          Effect.ignore,
        );
      }
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (managedPolicyOption._tag === "Some") {
        const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
        if (deniedOrg !== undefined) {
          return {
            ok: false as const,
            status: 403,
            error: `Webhook event sources are disabled by ${deniedOrg} policy.`,
            outcome: "blocked_by_policy",
          };
        }
      }

      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources
        WHERE source_id = ${request.sourceId} AND kind = 'webhook' AND quarantined = 0
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventSourceRow>));
      const row = rows[0];
      if (!row || row.enabled !== 1 || row.webhook_token_hash === null) {
        return {
          ok: false as const,
          status: 404,
          error: "Webhook event source not found.",
          outcome: row && row.enabled !== 1 ? "disabled" : "not_found",
        };
      }

      const tokenMatches = yield* constantTimeEquals(tokenHash, row.webhook_token_hash).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.orElseSucceed(() => false),
      );
      if (!tokenMatches) {
        return {
          ok: false as const,
          status: 401,
          error: "Invalid webhook token.",
          outcome: "rejected_token",
        };
      }

      const nowDt = yield* nowDateTime;
      const primaryVerified = yield* verifyWebhookRowDelivery(row, nowDt);
      if (!primaryVerified.ok) {
        return primaryVerified;
      }
      if (isReservedSystemEventType(primaryVerified.eventType)) {
        return {
          ok: false as const,
          status: 400,
          error: `Event type '${primaryVerified.eventType}' is reserved for server lifecycle producers and cannot be emitted by webhooks.`,
          outcome: "rejected_event_type",
        };
      }

      const failedFilter = findFailedWebhookFilter(
        primaryVerified.config.filters ?? [],
        webhookRequest,
      );
      if (failedFilter !== null) {
        return { ok: true as const, eventId: null, outcome: "filtered" as const };
      }

      const replayKey = yield* computeDedupeKey(primaryVerified.config.dedupe?.replayKey);
      const coalesceKey = yield* computeDedupeKey(primaryVerified.config.dedupe?.coalesceKey);
      const coalesceWindowSeconds = primaryVerified.config.dedupe?.coalesceWindowSeconds ?? 120;

      const now = DateTime.formatIso(nowDt);
      const nowMs = DateTime.toEpochMillis(nowDt);
      const replayExpiryCutoff = DateTime.formatIso(
        DateTime.subtractDuration(nowDt, Duration.days(7)),
      );
      const candidateEventId = StreamEventId.make(yield* makeId("evt"));
      const targetSourceId = EventSourceId.make(row.source_id);
      const targetScope = decodeScopeColumns(row.scope_kind, row.scope_id);
      const targetScopeCols = encodeScopeColumns(targetScope);
      const deliverAt =
        coalesceKey !== ""
          ? DateTime.formatIso(DateTime.addDuration(nowDt, Duration.seconds(coalesceWindowSeconds)))
          : now;

      // Atomically re-verify the live source row against the verified snapshot, enforce dedupe,
      // rate/backlog bounds, coalescing, and receipt persistence so receipts always point to real events.
      const claimed = yield* webhookClaimPermit
        .withPermits(1)(
          Effect.gen(function* () {
            const txResult = yield* sql.withTransaction(
              Effect.gen(function* () {
                if (managedPolicyOption._tag === "Some") {
                  const deniedOrg = ManagedPolicy.deniedBy(
                    managedPolicyOption.value,
                    "webhookTasks",
                  );
                  if (deniedOrg !== undefined) {
                    return {
                      outcome: "rejected" as const,
                      status: 403,
                      error: `Webhook event sources are disabled by ${deniedOrg} policy.`,
                      reason: "blocked_by_policy",
                    };
                  }
                }
                const liveRows = yield* sql<EventSourceRow>`
                  SELECT * FROM event_sources
                  WHERE source_id = ${request.sourceId} AND kind = 'webhook' AND quarantined = 0
                `;
                const liveRow = liveRows[0];
                if (!liveRow || liveRow.enabled !== 1 || liveRow.webhook_token_hash === null) {
                  return {
                    outcome: "rejected" as const,
                    status: 404,
                    error: "Webhook event source not found.",
                    reason: liveRow && liveRow.enabled !== 1 ? "disabled" : "not_found",
                  };
                }
                if (
                  liveRow.webhook_token_hash !== row.webhook_token_hash ||
                  liveRow.webhook_secret !== row.webhook_secret ||
                  liveRow.config_json !== row.config_json ||
                  liveRow.scope_kind !== row.scope_kind ||
                  liveRow.scope_id !== row.scope_id
                ) {
                  return { outcome: "stale" as const };
                }

                const relayDeliveryKey =
                  request.relayDeliveryId !== undefined
                    ? `relay:${request.relayDeliveryId}`
                    : undefined;
                const recordReceipts = Effect.fn("EventBusService.recordWebhookReceipts")(
                  function* (resolvedEventId: StreamEventId) {
                    if (relayDeliveryKey !== undefined) {
                      yield* sql`
                        INSERT OR IGNORE INTO webhook_deliveries (source_id, relay_delivery_id, event_id, received_at)
                        VALUES (${request.sourceId}, ${relayDeliveryKey}, ${resolvedEventId}, ${now})
                      `;
                    }
                    if (replayKey !== "") {
                      const replayDeliveryKey = `replay:${replayKey}`;
                      yield* sql`
                        INSERT OR REPLACE INTO webhook_deliveries (source_id, relay_delivery_id, event_id, received_at)
                        VALUES (${request.sourceId}, ${replayDeliveryKey}, ${resolvedEventId}, ${now})
                      `;
                    }
                  },
                );

                if (relayDeliveryKey !== undefined) {
                  const existingClaim = yield* sql<{ readonly event_id: string }>`
                    SELECT event_id FROM webhook_deliveries
                    WHERE source_id = ${request.sourceId} AND relay_delivery_id = ${relayDeliveryKey}
                  `;
                  if (existingClaim[0]) {
                    return {
                      outcome: "duplicate" as const,
                      eventId: StreamEventId.make(existingClaim[0].event_id),
                    };
                  }
                }

                if (replayKey !== "") {
                  const replayDeliveryKey = `replay:${replayKey}`;
                  yield* sql`
                    DELETE FROM webhook_deliveries
                    WHERE source_id = ${request.sourceId}
                      AND relay_delivery_id = ${replayDeliveryKey}
                      AND received_at <= ${replayExpiryCutoff}
                  `;
                  const existingReplay = yield* sql<{ readonly event_id: string }>`
                    SELECT event_id FROM webhook_deliveries
                    WHERE source_id = ${request.sourceId}
                      AND relay_delivery_id = ${replayDeliveryKey}
                      AND received_at > ${replayExpiryCutoff}
                  `;
                  if (existingReplay[0]) {
                    const existingEventId = StreamEventId.make(existingReplay[0].event_id);
                    if (relayDeliveryKey !== undefined) {
                      yield* sql`
                        INSERT OR IGNORE INTO webhook_deliveries (source_id, relay_delivery_id, event_id, received_at)
                        VALUES (${request.sourceId}, ${relayDeliveryKey}, ${existingEventId}, ${now})
                      `;
                    }
                    return {
                      outcome: "duplicate" as const,
                      eventId: existingEventId,
                    };
                  }
                }

                const recentHits = (webhookRateWindows.get(targetSourceId) ?? []).filter(
                  (ts) => nowMs - ts < WEBHOOK_RATE_WINDOW_MS,
                );
                webhookRateWindows.set(targetSourceId, recentHits);
                if (recentHits.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
                  return {
                    outcome: "rejected" as const,
                    status: 429,
                    error: "Webhook rate limit exceeded.",
                    reason: "rate_limited",
                  };
                }

                if (coalesceKey !== "") {
                  const pendingCoalesced = yield* sql<{ readonly event_id: string }>`
                          SELECT event_id FROM event_stream
                          WHERE source_id = ${targetSourceId}
                            AND event_type = ${primaryVerified.eventType}
                            AND scope_kind = ${targetScopeCols.scopeKind}
                            AND scope_id IS ${targetScopeCols.scopeId}
                            AND coalesce_key = ${coalesceKey}
                            AND status = 'pending'
                            AND seq = 0
                            AND quarantined = 0
                            AND deliver_at > ${now}
                          LIMIT 1
                        `;
                  if (pendingCoalesced[0]) {
                    const coalescedEventId = StreamEventId.make(pendingCoalesced[0].event_id);
                    const updatedCoalesced = yield* sql<{ readonly event_id: string }>`
                      UPDATE event_stream
                      SET payload_json = ${payloadJson},
                          title = ${title},
                          raw_webhook_request_json = ${rawWebhookRequestJson}
                      WHERE event_id = ${coalescedEventId}
                        AND status = 'pending'
                        AND seq = 0
                        AND quarantined = 0
                      RETURNING event_id
                    `;
                    if (updatedCoalesced.length > 0) {
                      yield* recordReceipts(coalescedEventId);
                      return {
                        outcome: "coalesced" as const,
                        eventId: coalescedEventId,
                      };
                    }
                  }
                }

                const backlogRows = yield* sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM event_stream
                  WHERE source_id = ${targetSourceId} AND status = 'pending'
                `;
                if ((backlogRows[0]?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_SOURCE) {
                  return {
                    outcome: "rejected" as const,
                    status: 429,
                    error: "Webhook source pending backlog limit reached.",
                    reason: "queue_full",
                  };
                }

                const isImmediateWebhook = deliverAt <= now;
                if (isImmediateWebhook) {
                  yield* sql`
                    UPDATE event_sources
                    SET last_fired_at = ${now}, fire_count = fire_count + 1, updated_at = ${now}
                    WHERE source_id = ${targetSourceId}
                  `;
                }

                const urgency = decodeUrgencyTier(liveRow.default_urgency, DEFAULT_EVENT_URGENCY);
                const createdEvent = yield* insertStreamEvent(
                  rt,
                  {
                    id: candidateEventId,
                    isWebhook: true,
                    sourceId: targetSourceId,
                    eventType: primaryVerified.eventType,
                    scope: targetScope,
                    urgency,
                    title,
                    payload,
                  },
                  now,
                  {
                    deliverAt,
                    coalesceKey: coalesceKey || null,
                    rawRequest: rawWebhookRequestJson,
                  },
                );
                yield* recordReceipts(candidateEventId);

                return {
                  outcome: "accepted" as const,
                  event: createdEvent,
                  dispatchNow: coalesceKey === "",
                };
              }),
            );
            if (txResult.outcome === "accepted" || txResult.outcome === "coalesced") {
              const hits = webhookRateWindows.get(targetSourceId) ?? [];
              hits.push(nowMs);
              webhookRateWindows.set(targetSourceId, hits);
            }
            return txResult;
          }),
        )
        .pipe(Effect.result);

      if (claimed._tag === "Failure") {
        return {
          ok: false as const,
          status: 500,
          error: "Could not persist webhook event.",
          outcome: "error",
        };
      }
      if (claimed.success.outcome === "stale") {
        continue;
      }
      if (claimed.success.outcome === "rejected") {
        return {
          ok: false as const,
          status: claimed.success.status,
          error: claimed.success.error,
          outcome: claimed.success.reason,
        };
      }
      if (claimed.success.outcome === "duplicate" || claimed.success.outcome === "coalesced") {
        if (claimed.success.outcome === "coalesced") {
          yield* notifyChanged;
        }
        return {
          ok: true as const,
          eventId: claimed.success.eventId,
          outcome: claimed.success.outcome,
        };
      }

      if (claimed.success.dispatchNow) {
        yield* dispatchSingleEvent(claimed.success.event).pipe(Effect.ignore);
      } else {
        yield* notifyChanged;
      }
      return {
        ok: true as const,
        eventId: claimed.success.event.id,
        outcome: "accepted" as const,
      };
    }

    return {
      ok: false as const,
      status: 409,
      error: "Webhook event source changed during delivery; retry.",
      outcome: "conflict",
    };
  });

  const handleMcpPushNotification: EventBusService["Service"]["handleMcpPushNotification"] =
    Effect.fn("EventBusService.handleMcpPushNotification")(function* (notification) {
      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE enabled = 1 AND quarantined = 0 AND kind = 'mcp_push'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<EventSourceRow>));

      for (const row of rows) {
        const config = yield* decodeSourceConfig(row.config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (config === null || config.kind !== "mcp_push") continue;
        if (config.serverId != null && config.serverId !== notification.serverId) continue;
        if (!matchesEventPattern(config.methodPattern, notification.method)) continue;

        // Immediate emit() atomically increments `fire_count` and updates `last_fired_at` for
        // the bound sourceId; do not increment twice here.
        yield* emit(
          {
            sourceId: EventSourceId.make(row.source_id),
            eventType: (config.eventType ?? `mcp.push.${notification.method}`).slice(
              0,
              EVENT_TYPE_MAX_CHARS,
            ),
            scope: decodeScopeColumns(row.scope_kind, row.scope_id),
            urgency: decodeUrgencyTier(row.default_urgency, DEFAULT_EVENT_URGENCY),
            title: clampEventTitle(`MCP push (${notification.serverId}): ${notification.method}`),
            payload: {
              serverId: notification.serverId,
              method: notification.method,
              params: notification.params ?? null,
            },
          },
          { authority: { kind: "source", sourceKind: "mcp_push" } },
        ).pipe(Effect.ignore);
      }
    });

  return {
    hasWebhookSource,
    handleWebhook,
    handleMcpPushNotification,
  };
}
