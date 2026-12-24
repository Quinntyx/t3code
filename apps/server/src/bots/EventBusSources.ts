import {
  AutomationId,
  DEFAULT_EVENT_URGENCY,
  DEFAULT_INTERRUPT_MIN_URGENCY,
  DEFAULT_WHEN_IDLE_MIN_URGENCY,
  EVENT_TYPE_MAX_CHARS,
  type EventBusError,
  type EventCreateBotScheduleInput,
  EventListenerId,
  type EventSource,
  type EventListenerUpsertInput,
  type EventSourceConfig,
  type EventSourceForecastItem,
  EventSourceId,
  type EventSourceScope,
  type EventSourceUpsertInput,
  type EventUrgency,
  LIFETIME_LISTENER_PREFIX,
  type StreamEvent,
  StreamEventId,
  ThreadId,
  eventSourceCapabilities,
  isReservedSystemEventType,
  isSystemManagedEventSourceId,
  isSystemManagedEventSourceKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { type EventBusGuards, assertEventTypeAllowedForAuthority } from "./EventBusGuards.ts";
import {
  type EventBusRuntime,
  type EventCallerAuthority,
  type EventListenerRow,
  type EventSourceAccessGuard,
  type EventSourceRow,
  type StreamEventRow,
  computeNextFireAt,
  scheduleListenerId,
  decodeScopeColumns,
  decodeSourceConfig,
  decodeUrgencyTier,
  insertStreamEvent,
  encodeScopeColumns,
  encodeSourceConfig,
  encodeSourceForecastOption,
  eventBusError,
  mapEventError,
} from "./EventBusModel.ts";
import type { makeEventBusListeners } from "./EventBusListeners.ts";
import type { EventBusService } from "./EventBusService.ts";

export function makeEventBusSources(
  rt: EventBusRuntime,
  guards: EventBusGuards,
  deps: {
    readonly dispatchSingleEvent: (event: StreamEvent) => Effect.Effect<void, EventBusError>;
    readonly writeListener: ReturnType<typeof makeEventBusListeners>["writeListener"];
    readonly flushBufferedForThread: (
      threadId: ThreadId,
      reason?: "resumed",
    ) => Effect.Effect<void, EventBusError>;
    readonly settleAffectedThreads: (input: {
      readonly reconcileThreadIds?: ReadonlyArray<ThreadId>;
      readonly unblockedThreadIds?: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<void>;
  },
) {
  const {
    sql,
    random,
    managedPolicyOption,
    threadManagementOption,
    peerLinksOption,
    mutationPermit,
    listenerMutationPermit,
    webhookClaimPermit,
    webhookRateWindows,
    sha256HexEffect,
    nowDateTime,
    nowIso,
    notifyChanged,
    makeId,
    buildWebhookUrl,
  } = rt;
  const {
    decodeSourceRow,
    decodeEventRow,
    decodeListenerRow,
    updateThreadListenerWait,
    reconcileThreadWaitProjection,
    releaseThreadWaitsForListeners,
    validateActiveListener,

    assertEventCallerAuthority,
    loadAccessibleAutomation,
  } = guards;
  const { dispatchSingleEvent, writeListener, flushBufferedForThread, settleAffectedThreads } =
    deps;

  const collectBoundThreadSettlement = Effect.fn("EventBusService.collectBoundThreadSettlement")(
    function* (sourceId: EventSourceId, includeUnblocked: boolean) {
      const boundListeners = yield* sql<{
        readonly owner_kind: string;
        readonly owner_id: string;
        readonly blocking: number;
        readonly action_kind: string;
        readonly action_thread_id: string | null;
      }>`
        SELECT owner_kind, owner_id, blocking, action_kind,
               json_extract(action_config_json, '$.threadId') AS action_thread_id
        FROM event_listeners
        WHERE source_id = ${sourceId}
      `.pipe(mapEventError("Could not inspect bound listeners for event source."));
      const reconcileThreadIds = new Set<ThreadId>();
      const unblockedThreadIds = new Set<ThreadId>();
      for (const row of boundListeners) {
        if (row.owner_kind === "thread") {
          reconcileThreadIds.add(ThreadId.make(row.owner_id));
        }
        if (includeUnblocked && row.blocking === 1) {
          if (row.owner_kind === "thread") {
            unblockedThreadIds.add(ThreadId.make(row.owner_id));
          }
          if (
            row.action_kind === "thread_wake" &&
            typeof row.action_thread_id === "string" &&
            row.action_thread_id.length > 0
          ) {
            unblockedThreadIds.add(ThreadId.make(row.action_thread_id));
          }
        }
      }
      return {
        reconcileThreadIds: [...reconcileThreadIds],
        unblockedThreadIds: [...unblockedThreadIds],
      };
    },
  );

  const upsertSourceInternal = Effect.fn("EventBusService.upsertSourceInternal")(function* (
    input: EventSourceUpsertInput,
    guard?: EventSourceAccessGuard,
    purpose: "source" | "preset" | "schedule" = "source",
  ) {
    const nowDt = yield* nowDateTime;
    const now = DateTime.formatIso(nowDt);
    const sourceId = input.id ?? EventSourceId.make(yield* makeId("evtsrc"));
    if (isSystemManagedEventSourceKind(input.config.kind)) {
      return yield* eventBusError(
        `Event source kind '${input.config.kind}' is system-managed and cannot be created or edited directly.`,
      );
    }
    if (isSystemManagedEventSourceId(sourceId) && guard?.authority?.kind !== "system") {
      return yield* eventBusError(
        "System-managed event source IDs cannot be created or edited directly.",
      );
    }
    const configuredEventType =
      "eventType" in input.config && typeof input.config.eventType === "string"
        ? input.config.eventType
        : undefined;
    if (
      configuredEventType !== undefined &&
      isReservedSystemEventType(configuredEventType) &&
      !(purpose === "schedule" && guard?.authority.kind === "system") &&
      !(input.config.kind === "pull_request" && configuredEventType.startsWith("pr."))
    ) {
      return yield* eventBusError(
        `Event type '${configuredEventType}' is reserved for authoritative server lifecycle producers and cannot be configured on '${input.config.kind}' sources.`,
      );
    }
    if (input.config.kind === "webhook" && !sourceId.startsWith("evtsrc:")) {
      return yield* eventBusError("Webhook event source IDs must start with 'evtsrc:'.");
    }
    const existingRows = yield* sql<EventSourceRow>`
      SELECT * FROM event_sources WHERE source_id = ${sourceId}
    `.pipe(mapEventError("Could not load event source."));
    const existing = existingRows[0] ?? null;
    if (existing !== null && existing.quarantined === 1) {
      return yield* eventBusError("Quarantined legacy event source cannot be modified.");
    }
    const existingConfig =
      existing !== null
        ? yield* decodeSourceConfig(existing.config_json).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (
      existing !== null &&
      guard?.authority?.kind !== "system" &&
      existingConfig !== null &&
      !eventSourceCapabilities({ id: existing.source_id, config: existingConfig }).canEdit
    ) {
      return yield* eventBusError(
        `Event source kind '${existingConfig.kind}' cannot be edited directly.`,
      );
    }
    if (guard?.authority !== undefined) {
      yield* assertEventCallerAuthority(
        guard.authority,
        "source_upsert",
        input.scope,
        existing !== null ? { createdByAgent: existing.created_by_agent === 1 } : undefined,
      );
      if (existing !== null) {
        const decodedExisting = yield* decodeSourceRow(existing);
        yield* assertEventCallerAuthority(guard.authority, "source_upsert", decodedExisting.scope, {
          createdByAgent: existing.created_by_agent === 1,
        });
      }
    }
    if (existing !== null && guard?.authorizeExisting !== undefined) {
      const decodedExisting = yield* decodeSourceRow(existing);
      yield* guard.authorizeExisting({
        ...decodedExisting,
        createdByAgent: existing.created_by_agent === 1,
      });
    }

    if (existing !== null && existing.kind !== input.config.kind) {
      return yield* eventBusError(
        `Cannot change event source kind from '${existing.kind}' to '${input.config.kind}'.`,
      );
    }
    const nextAutomationId =
      input.automationId !== undefined ? input.automationId : (existing?.automation_id ?? null);
    const automationRow =
      nextAutomationId !== null
        ? yield* loadAccessibleAutomation(
            AutomationId.make(nextAutomationId),
            guard?.authority ?? { kind: "system" },
          )
        : null;
    const desiredEnabled =
      input.enabled ??
      (existing ? existing.enabled === 1 || existing.automation_suspended === 1 : true);
    const automationEnabled = automationRow === null || automationRow.enabled === 1;
    const enabled = automationEnabled ? desiredEnabled : false;
    const automationSuspended = !automationEnabled && desiredEnabled ? 1 : 0;
    if (input.config.kind === "webhook" && managedPolicyOption._tag === "Some") {
      const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
      if (deniedOrg !== undefined && enabled) {
        return yield* eventBusError(`Webhook event sources are blocked by ${deniedOrg} policy.`);
      }
    }
    const scopeCols = encodeScopeColumns(input.scope);

    // Verify bot/channel/thread scope targets exist and are active, and block scope changes when listeners bind this source.
    if (input.scope.kind === "bot") {
      const botRows = yield* sql<{ readonly archived: number }>`
        SELECT archived FROM bots WHERE bot_id = ${input.scope.botId}
      `.pipe(mapEventError("Could not validate event source bot scope."));
      if (!botRows[0] || botRows[0].archived === 1) {
        return yield* eventBusError("Event source target bot not found or archived.");
      }
    } else if (input.scope.kind === "channel") {
      const roomRows = yield* sql<{ readonly archived: number }>`
        SELECT archived FROM bot_rooms WHERE room_id = ${input.scope.roomId}
      `.pipe(mapEventError("Could not validate event source channel scope."));
      if (!roomRows[0] || roomRows[0].archived === 1) {
        return yield* eventBusError("Event source target channel not found or archived.");
      }
    } else if (input.scope.kind === "thread" && threadManagementOption._tag === "Some") {
      const records = yield* threadManagementOption.value
        .getThreadRecords(input.scope.threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.thread.deletedAt !== null) {
        return yield* eventBusError("Event source target thread not found or deleted.");
      }
    }
    if (
      existing !== null &&
      (existing.scope_kind !== scopeCols.scopeKind || existing.scope_id !== scopeCols.scopeId)
    ) {
      const boundListeners = yield* sql<{ readonly listener_id: string }>`
        SELECT listener_id FROM event_listeners WHERE source_id = ${sourceId} LIMIT 1
      `.pipe(mapEventError("Could not check listeners bound to source."));
      if (boundListeners.length > 0) {
        return yield* eventBusError(
          "Cannot change event source scope while listeners are bound to it.",
        );
      }
    }
    const configJson = yield* encodeSourceConfig(input.config).pipe(
      mapEventError("Could not encode event source config."),
    );
    if (
      purpose === "preset" &&
      existing?.enabled === 1 &&
      existing.scope_kind === scopeCols.scopeKind &&
      existing.scope_id === scopeCols.scopeId &&
      existing.config_json === configJson
    ) {
      return { result: { source: yield* decodeSourceRow(existing) }, settlement: null };
    }
    const hasSameScheduleTiming = (a: EventSourceConfig, b: EventSourceConfig): boolean => {
      if (a.kind !== b.kind) return false;
      if (a.kind === "timer_interval" && b.kind === "timer_interval") {
        return a.everyMs === b.everyMs;
      }
      if (a.kind === "timer_fixed_time" && b.kind === "timer_fixed_time") {
        if (a.timeOfDay !== b.timeOfDay || (a.timeZone ?? null) !== (b.timeZone ?? null)) {
          return false;
        }
        const aDays = [...(a.weekdays ?? [])].toSorted((x, y) => x - y);
        const bDays = [...(b.weekdays ?? [])].toSorted((x, y) => x - y);
        return aDays.length === bDays.length && aDays.every((d, i) => d === bDays[i]);
      }
      return true;
    };
    const nextFireAt = enabled
      ? existing?.enabled === 1 &&
        existing.next_fire_at !== null &&
        existingConfig !== null &&
        hasSameScheduleTiming(existingConfig, input.config)
        ? existing.next_fire_at
        : computeNextFireAt(input.config, nowDt)
      : null;

    let webhookTokenHash =
      input.config.kind === "webhook" ? (existing?.webhook_token_hash ?? null) : null;
    let webhookSecret = input.config.kind === "webhook" ? (existing?.webhook_secret ?? null) : null;
    let mintedWebhookUrl: string | undefined = undefined;
    let returnedSigningSecret: string | undefined = undefined;

    if (input.config.kind === "webhook") {
      if (webhookTokenHash === null) {
        const token = yield* random.uuidV4();
        webhookTokenHash = yield* sha256HexEffect(token);
        mintedWebhookUrl = yield* buildWebhookUrl(sourceId, token);
      }
      if (input.webhookSigningSecret !== undefined) {
        webhookSecret = input.webhookSigningSecret;
        returnedSigningSecret = input.webhookSigningSecret;
      } else if (input.config.signature != null && webhookSecret === null) {
        const secret = yield* random.uuidV4();
        webhookSecret = secret;
        returnedSigningSecret = secret;
      }
    }

    const sourceName = (purpose === "preset" && existing?.name.trim()) || input.name.trim();
    const icon = input.icon !== undefined ? input.icon : (existing?.icon ?? null);
    const defaultUrgency =
      input.defaultUrgency ??
      (existing
        ? decodeUrgencyTier(existing.default_urgency, DEFAULT_EVENT_URGENCY)
        : DEFAULT_EVENT_URGENCY);
    if (existing === null) {
      yield* sql`
        INSERT INTO event_sources (
          source_id, automation_id, automation_suspended, kind, name, icon, enabled, paused_by_archive, quarantined, default_urgency,
          scope_kind, scope_id, config_json, webhook_token_hash, webhook_secret, next_fire_at,
          last_fired_at, fire_count, created_by_agent, created_at, updated_at
        ) VALUES (
          ${sourceId}, ${nextAutomationId}, ${automationSuspended}, ${input.config.kind}, ${sourceName}, ${icon}, ${enabled ? 1 : 0}, 0, 0,
          ${defaultUrgency}, ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${configJson},
          ${webhookTokenHash}, ${webhookSecret}, ${nextFireAt},
          NULL, 0, ${guard?.createdByAgent ? 1 : 0}, ${now}, ${now}
        )
      `.pipe(mapEventError("Could not create event source."));
    } else {
      yield* sql`
        UPDATE event_sources
        SET automation_id = ${nextAutomationId},
            automation_suspended = ${automationSuspended},
            name = ${sourceName},
            icon = ${icon},
            enabled = ${enabled ? 1 : 0},
            paused_by_archive = 0,
            default_urgency = ${defaultUrgency},
            scope_kind = ${scopeCols.scopeKind},
            scope_id = ${scopeCols.scopeId},
            config_json = ${configJson},
            webhook_token_hash = ${webhookTokenHash},
            webhook_secret = ${webhookSecret},
            next_fire_at = ${nextFireAt},
            updated_at = ${now}
        WHERE source_id = ${sourceId}
      `.pipe(mapEventError("Could not update event source."));
      // Keep an existing generated schedule listener connected if the source's eventType changed.
      const prevTimerEventType =
        existingConfig?.kind === "timer_interval"
          ? (existingConfig.eventType ?? "timer.interval")
          : existingConfig?.kind === "timer_fixed_time"
            ? (existingConfig.eventType ?? "timer.fixed_time")
            : null;
      const nextTimerEventType =
        input.config.kind === "timer_interval"
          ? (input.config.eventType ?? "timer.interval")
          : input.config.kind === "timer_fixed_time"
            ? (input.config.eventType ?? "timer.fixed_time")
            : null;
      if (
        prevTimerEventType !== null &&
        nextTimerEventType !== null &&
        prevTimerEventType !== nextTimerEventType
      ) {
        yield* sql`
          UPDATE event_listeners
          SET event_type_pattern = ${nextTimerEventType},
              revision = revision + 1,
              updated_at = ${now}
          WHERE listener_id = ${scheduleListenerId(sourceId)}
            AND source_id = ${sourceId}
            AND event_type_pattern = ${prevTimerEventType}
        `.pipe(mapEventError("Could not sync generated schedule listener event type."));
      }
    }

    const settlement =
      existing === null
        ? null
        : yield* collectBoundThreadSettlement(sourceId, existing.enabled === 1 && !enabled);

    const savedRows = yield* sql<EventSourceRow>`
      SELECT * FROM event_sources WHERE source_id = ${sourceId}
    `.pipe(mapEventError("Could not reload event source."));
    const saved = savedRows[0];
    if (!saved) return yield* eventBusError("Saved event source missing.");
    const source = yield* decodeSourceRow(saved);
    return {
      result: {
        source,
        ...(mintedWebhookUrl === undefined ? {} : { webhookUrl: mintedWebhookUrl }),
        ...(returnedSigningSecret === undefined
          ? {}
          : { webhookSigningSecret: returnedSigningSecret }),
      },
      settlement,
    };
  });

  const saveSourceWithListener = Effect.fn("EventBusService.saveSourceWithListener")(function* (
    input: EventSourceUpsertInput,
    guard: EventSourceAccessGuard,
    purpose: "source" | "preset" | "schedule",
    subscription: (source: EventSource) => EventListenerUpsertInput,
  ) {
    const { result, settlement, listener, afterCommit } = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const saved = yield* upsertSourceInternal(input, guard, purpose);
              const binding = subscription(saved.result.source);
              if (
                !saved.result.source.enabled &&
                binding.awaitMode &&
                binding.awaitMode !== "none"
              ) {
                return yield* eventBusError("Cannot await a disabled event source.");
              }
              const written = yield* writeListener(binding, { authority: guard.authority });
              return { ...saved, ...written };
            }),
          )
          .pipe(
            mapEventError("Could not save event source and listener."),
            Effect.tap(({ projectWait }) => projectWait),
          ),
      ),
    );
    if (settlement) yield* settleAffectedThreads(settlement);
    yield* afterCommit;
    return { ...result, listener };
  });

  const upsertSource: EventBusService["Service"]["upsertSource"] = Effect.fn(
    "EventBusService.upsertSource",
  )(function* (input, guard, autoListen) {
    if (autoListen && input.scope.kind === "thread") {
      const scope = input.scope;
      return yield* saveSourceWithListener(input, guard, "source", (source) => ({
        ...autoListen,
        ...(input.automationId !== undefined ? { automationId: input.automationId } : {}),
        id: EventListenerId.make(`evtlis:auto:${source.id}:${scope.threadId}`),
        name: source.name,
        enabled: true,
        once: false,
        owner: scope,
        scope,
        sourceId: source.id,
        eventTypePattern: source.config.eventType ?? "*",
      }));
    }
    const { result, settlement } = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(upsertSourceInternal(input, guard)),
    );
    yield* notifyChanged;
    if (settlement !== null) {
      yield* settleAffectedThreads(settlement);
    }
    return result;
  });

  const setSourceEnabled: EventBusService["Service"]["setSourceEnabled"] = Effect.fn(
    "EventBusService.setSourceEnabled",
  )(function* (input, guard) {
    const { source, settlement } = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        Effect.gen(function* () {
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);
          const rows = yield* sql<EventSourceRow>`
            SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
          `.pipe(mapEventError("Could not load event source."));
          const existing = rows[0];
          if (!existing) return yield* eventBusError("Event source not found.");
          if (existing.quarantined === 1) {
            return yield* eventBusError("Quarantined legacy event source cannot be modified.");
          }
          const decodedExisting = yield* decodeSourceRow(existing);
          yield* assertEventCallerAuthority(
            guard.authority,
            "source_upsert",
            decodedExisting.scope,
            {
              createdByAgent: existing.created_by_agent === 1,
            },
          );
          if (guard.authorizeExisting !== undefined) {
            yield* guard.authorizeExisting({
              ...decodedExisting,
              createdByAgent: existing.created_by_agent === 1,
            });
          }
          const config = decodedExisting.config;
          if (input.enabled && existing.automation_id) {
            const automation = yield* loadAccessibleAutomation(
              AutomationId.make(existing.automation_id),
              guard.authority,
            );
            if (automation.enabled !== 1) {
              return yield* eventBusError(
                "Automation is paused. Resume it before enabling this event source.",
              );
            }
          }
          const caps = eventSourceCapabilities({ id: existing.source_id, config });
          if (!caps.canToggle && guard.authority.kind !== "system") {
            return yield* eventBusError(
              `Event source kind '${config.kind}' cannot be toggled manually.`,
            );
          }
          if (input.enabled && config.kind === "webhook" && managedPolicyOption._tag === "Some") {
            const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
            if (deniedOrg !== undefined) {
              return yield* eventBusError(
                `Webhook event sources are blocked by ${deniedOrg} policy.`,
              );
            }
          }
          const nextFireAt = input.enabled ? computeNextFireAt(config, nowDt) : null;
          yield* sql`
            UPDATE event_sources
            SET enabled = ${input.enabled ? 1 : 0},
                automation_suspended = 0,
                paused_by_archive = 0,
                next_fire_at = ${nextFireAt},
                updated_at = ${now}
            WHERE source_id = ${input.sourceId}
          `.pipe(mapEventError("Could not toggle event source."));
          const boundSettlement = yield* collectBoundThreadSettlement(
            input.sourceId,
            existing.enabled === 1 && !input.enabled,
          );
          yield* notifyChanged;
          const updated = yield* decodeSourceRow({
            ...existing,
            enabled: input.enabled ? 1 : 0,
            next_fire_at: nextFireAt,
            updated_at: now,
          });
          return { source: updated, settlement: boundSettlement };
        }),
      ),
    );
    yield* settleAffectedThreads(settlement);
    return { source };
  });

  const deleteSource: EventBusService["Service"]["deleteSource"] = Effect.fn(
    "EventBusService.deleteSource",
  )(function* (input, guard) {
    const unblockedThreadIds = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        webhookClaimPermit.withPermits(1)(
          Effect.gen(function* () {
            const existingRows = yield* sql<EventSourceRow>`
              SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
            `.pipe(mapEventError("Could not load event source."));
            const existing = existingRows[0];
            if (existing?.quarantined === 1) {
              return yield* eventBusError("Quarantined legacy event source cannot be deleted.");
            }
            if (existing !== undefined) {
              const existingConfig = yield* decodeSourceConfig(existing.config_json).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (
                existingConfig !== null &&
                guard?.authority?.kind !== "system" &&
                !eventSourceCapabilities({ id: existing.source_id, config: existingConfig })
                  .canDelete
              ) {
                return yield* eventBusError(
                  `Event source kind '${existingConfig.kind}' is managed by the server and cannot be deleted directly.`,
                );
              }
            }
            if (guard !== undefined) {
              if (!existing) return yield* eventBusError("Event source not found.");
              const decodedExisting = yield* decodeSourceRow(existing);
              if (guard.authority !== undefined) {
                yield* assertEventCallerAuthority(
                  guard.authority,
                  "source_delete",
                  decodedExisting.scope,
                  { createdByAgent: existing.created_by_agent === 1 },
                );
              }
              if (guard.authorizeExisting !== undefined) {
                yield* guard.authorizeExisting({
                  ...decodedExisting,
                  createdByAgent: existing.created_by_agent === 1,
                });
              }
            }
            const boundListeners = yield* sql<{
              readonly owner_kind: string;
              readonly owner_id: string;
              readonly listener_id: string;
              readonly blocking: number;
              readonly action_kind: string;
              readonly action_thread_id: string | null;
            }>`
              SELECT owner_kind, owner_id, listener_id, blocking, action_kind,
                     json_extract(action_config_json, '$.threadId') AS action_thread_id
              FROM event_listeners
              WHERE source_id = ${input.sourceId}
            `.pipe(mapEventError("Could not inspect listeners before deleting source."));
            yield* releaseThreadWaitsForListeners(
              boundListeners.filter((row) => row.owner_kind === "thread"),
            );
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    UPDATE event_stream
                    SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
                    WHERE status IN ('pending', 'paused')
                      AND seq = 0
                      AND quarantined = 0
                      AND source_id = ${input.sourceId}
                  `;
                  yield* sql`DELETE FROM event_sources WHERE source_id = ${input.sourceId}`;
                }),
              )
              .pipe(mapEventError("Could not delete event source."));
            const unblocked = new Set<ThreadId>();
            for (const listener of boundListeners) {
              if (listener.blocking === 1) {
                if (listener.owner_kind === "thread") {
                  unblocked.add(ThreadId.make(listener.owner_id));
                }
                if (
                  listener.action_kind === "thread_wake" &&
                  typeof listener.action_thread_id === "string" &&
                  listener.action_thread_id.length > 0
                ) {
                  unblocked.add(ThreadId.make(listener.action_thread_id));
                }
              }
            }
            webhookRateWindows.delete(input.sourceId);
            yield* notifyChanged;
            return [...unblocked];
          }),
        ),
      ),
    );
    for (const threadId of unblockedThreadIds) {
      yield* flushBufferedForThread(threadId, "resumed").pipe(Effect.ignore);
    }
    return { sourceId: input.sourceId };
  });

  const rotateWebhookToken: EventBusService["Service"]["rotateWebhookToken"] = Effect.fn(
    "EventBusService.rotateWebhookToken",
  )(function* (input, options) {
    if (managedPolicyOption._tag === "Some") {
      const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
      if (deniedOrg !== undefined) {
        return yield* eventBusError(`Webhook event sources are blocked by ${deniedOrg} policy.`);
      }
    }
    const now = yield* nowIso;
    const rows = yield* sql<EventSourceRow>`
      SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
    `.pipe(mapEventError("Could not load event source."));
    const existing = rows[0];
    if (!existing || existing.kind !== "webhook" || existing.quarantined === 1) {
      return yield* eventBusError("Webhook event source not found.");
    }
    const decodedExisting = yield* decodeSourceRow(existing);
    yield* assertEventCallerAuthority(options.authority, "source_upsert", decodedExisting.scope, {
      createdByAgent: existing.created_by_agent === 1,
    });
    const token = yield* random.uuidV4();
    const tokenHash = yield* sha256HexEffect(token);
    yield* sql`
      UPDATE event_sources
      SET webhook_token_hash = ${tokenHash}, updated_at = ${now}
      WHERE source_id = ${input.sourceId}
    `.pipe(mapEventError("Could not rotate webhook token."));
    yield* notifyChanged;
    const webhookUrl = yield* buildWebhookUrl(input.sourceId, token);
    const source = yield* decodeSourceRow({ ...existing, updated_at: now });
    return { source, webhookUrl };
  }, mutationPermit.withPermits(1));

  const triggerSourceNow: EventBusService["Service"]["triggerSourceNow"] = Effect.fn(
    "EventBusService.triggerSourceNow",
  )(function* (input, guard) {
    const prepared = yield* mutationPermit.withPermits(1)(
      Effect.gen(function* () {
        const nowDt = yield* nowDateTime;
        const now = DateTime.formatIso(nowDt);
        const rows = yield* sql<EventSourceRow>`
          SELECT * FROM event_sources WHERE source_id = ${input.sourceId}
        `.pipe(mapEventError("Could not load event source."));
        const existing = rows[0];
        if (!existing || existing.quarantined === 1) {
          return yield* eventBusError("Event source not found.");
        }
        const existingConfig = yield* decodeSourceConfig(existing.config_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          existingConfig !== null &&
          !eventSourceCapabilities({ id: existing.source_id, config: existingConfig }).canTrigger
        ) {
          return yield* eventBusError(
            `Event source kind '${existingConfig.kind}' cannot be triggered manually.`,
          );
        }
        if (guard !== undefined) {
          const decodedExisting = yield* decodeSourceRow(existing);
          if (guard.authority !== undefined) {
            yield* assertEventCallerAuthority(
              guard.authority,
              "source_trigger",
              decodedExisting.scope,
              { createdByAgent: existing.created_by_agent === 1 },
            );
          }
          if (guard.authorizeExisting !== undefined) {
            yield* guard.authorizeExisting({
              ...decodedExisting,
              createdByAgent: existing.created_by_agent === 1,
            });
          }
        }
        if (existing.enabled !== 1) {
          return yield* eventBusError("Event source is paused. Enable it before triggering.");
        }
        const config = yield* decodeSourceConfig(existing.config_json).pipe(
          mapEventError("Could not decode event source config."),
        );
        if (config.kind === "webhook" && managedPolicyOption._tag === "Some") {
          const deniedOrg = ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks");
          if (deniedOrg !== undefined) {
            return yield* eventBusError(
              `Webhook event sources are disabled by ${deniedOrg} policy.`,
            );
          }
        }
        const concreteMcpMethod =
          config.kind === "mcp_push" ? config.methodPattern.replace(/\*+/g, "test") : undefined;
        const defaultEventType =
          config.kind === "timer_interval"
            ? "timer.interval"
            : config.kind === "timer_fixed_time"
              ? "timer.fixed_time"
              : config.kind === "webhook"
                ? "webhook.received"
                : config.kind === "pull_request"
                  ? "pr.updated"
                  : config.kind === "thread_watch"
                    ? "thread.updated"
                    : `mcp.push.${concreteMcpMethod}`.slice(0, EVENT_TYPE_MAX_CHARS);
        const eventType = (config.eventType ?? defaultEventType).trim();
        if (eventType.length === 0 || eventType.length > 120) {
          return yield* eventBusError("Derived event type must be between 1 and 120 characters.");
        }
        yield* assertEventTypeAllowedForAuthority(guard?.authority ?? { kind: "user" }, eventType);
        const scope = decodeScopeColumns(existing.scope_kind, existing.scope_id);
        const eventId = StreamEventId.make(yield* makeId("evt"));
        const mcpServerField =
          config.kind === "mcp_push" && config.serverId !== undefined
            ? { serverId: config.serverId }
            : {};
        const payload = {
          sourceId: existing.source_id,
          sourceKind: config.kind,
          ...mcpServerField,
          ...(concreteMcpMethod ? { method: concreteMcpMethod } : {}),
          manualTrigger: true,
          firedAt: now,
        };
        const title = `${existing.name} (manual trigger)`;
        const urgency = decodeUrgencyTier(existing.default_urgency, DEFAULT_EVENT_URGENCY);

        const isWebhook = config.kind === "webhook" || eventType.startsWith("webhook.");
        const event = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE event_sources
                SET last_fired_at = ${now},
                    fire_count = fire_count + 1,
                    updated_at = ${now}
                WHERE source_id = ${input.sourceId}
              `;
              return yield* insertStreamEvent(
                rt,
                {
                  id: eventId,
                  sourceId: input.sourceId,
                  eventType,
                  scope,
                  urgency,
                  title,
                  payload,
                  ...(isWebhook ? { isWebhook: true } : {}),
                },
                now,
              );
            }),
          )
          .pipe(mapEventError("Could not trigger event source."));

        const updatedSource = yield* decodeSourceRow({
          ...existing,
          last_fired_at: now,
          fire_count: existing.fire_count + 1,
          updated_at: now,
        });
        return { event, updatedSource };
      }),
    );

    // Dispatch outside mutationPermit so listener actions can emit/mutate the bus without deadlocking.
    yield* dispatchSingleEvent(prepared.event);
    yield* notifyChanged;
    const reloadedEvent = yield* sql<StreamEventRow>`
      SELECT * FROM event_stream WHERE event_id = ${prepared.event.id}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StreamEventRow>));
    return {
      source: prepared.updatedSource,
      event: reloadedEvent[0] ? decodeEventRow(reloadedEvent[0]) : prepared.event,
    };
  });

  const getSource: EventBusService["Service"]["getSource"] = Effect.fn("EventBusService.getSource")(
    function* (sourceId) {
      const rows = yield* sql<EventSourceRow>`
        SELECT * FROM event_sources WHERE source_id = ${sourceId} AND quarantined = 0
      `.pipe(mapEventError("Could not load event source."));
      const row = rows[0];
      return row ? yield* decodeSourceRow(row) : null;
    },
  );

  const reconcileChannelSources: EventBusService["Service"]["reconcileChannelSources"] = Effect.fn(
    "EventBusService.reconcileChannelSources",
  )(
    function* (roomId, memberBotIds) {
      const memberSet = new Set<string>(memberBotIds);
      const now = yield* nowIso;
      const memberList = [...memberSet];
      const staleChannelBotListeners =
        memberList.length === 0
          ? yield* sql<{ readonly listener_id: string }>`
              SELECT listener_id FROM event_listeners
              WHERE owner_kind = 'bot'
                AND enabled = 1
                AND (
                  (scope_kind = 'channel' AND scope_id = ${roomId})
                  OR (action_kind = 'bot_inbox' AND json_extract(action_config_json, '$.roomId') = ${roomId})
                  OR (action_kind = 'bot_spawn_thread' AND json_extract(action_config_json, '$.originRoomId') = ${roomId})
                )
            `.pipe(mapEventError("Could not inspect channel-targeted bot listeners."))
          : yield* sql<{ readonly listener_id: string }>`
              SELECT listener_id FROM event_listeners
              WHERE owner_kind = 'bot'
                AND enabled = 1
                AND NOT ${sql.in("owner_id", memberList)}
                AND (
                  (scope_kind = 'channel' AND scope_id = ${roomId})
                  OR (action_kind = 'bot_inbox' AND json_extract(action_config_json, '$.roomId') = ${roomId})
                  OR (action_kind = 'bot_spawn_thread' AND json_extract(action_config_json, '$.originRoomId') = ${roomId})
                )
            `.pipe(mapEventError("Could not inspect channel-targeted bot listeners."));
      if (staleChannelBotListeners.length > 0) {
        const staleIds = staleChannelBotListeners.map((item) => item.listener_id);
        yield* sql`
          UPDATE event_listeners
          SET enabled = 0, revision = revision + 1, updated_at = ${now}
          WHERE ${sql.in("listener_id", staleIds)}
        `.pipe(mapEventError("Could not disable removed channel member listeners."));
        yield* notifyChanged;
      }
    },
    (effect) => mutationPermit.withPermits(1)(listenerMutationPermit.withPermits(1)(effect)),
  );

  const listSourcesForScope: EventBusService["Service"]["listSourcesForScope"] = Effect.fn(
    "EventBusService.listSourcesForScope",
  )(function* (scope) {
    const scopeCols = encodeScopeColumns(scope);
    const rows = yield* sql<EventSourceRow>`
            SELECT * FROM event_sources
            WHERE scope_kind = ${scopeCols.scopeKind} AND scope_id IS ${scopeCols.scopeId} AND quarantined = 0
            ORDER BY created_at ASC
          `.pipe(mapEventError("Could not list event sources for scope."));
    return yield* Effect.forEach(rows, decodeSourceRow);
  });

  const saveBotSchedule = Effect.fn("EventBusService.saveBotSchedule")(function* (
    input: EventCreateBotScheduleInput,
    { authority }: { readonly authority: EventCallerAuthority },
    preset?: {
      readonly sourceId: EventSourceId;
      readonly listenerId: EventListenerId;
      readonly listenerName: string;
      readonly scope: EventSourceScope;
    },
  ) {
    const owner = { kind: "bot", botId: input.botId } as const;
    const scope = preset?.scope ?? owner;
    const eventType =
      input.schedule.eventType ??
      (input.schedule.kind === "timer_interval" ? "timer.interval" : "timer.fixed_time");
    return yield* saveSourceWithListener(
      {
        ...(preset && { id: preset.sourceId }),
        name: input.name,
        enabled: true,
        ...(input.defaultUrgency !== undefined && {
          defaultUrgency: input.defaultUrgency,
        }),
        scope,
        config: { ...input.schedule, eventType },
      },
      { authority, createdByAgent: !preset && authority.kind === "agent" },
      preset ? "preset" : "schedule",
      (source) => ({
        id: preset?.listenerId ?? scheduleListenerId(source.id),
        name: preset?.listenerName ?? input.name.trim(),
        enabled: true,
        once: false,
        owner,
        scope,
        sourceId: source.id,
        eventTypePattern: preset ? eventType : "*",
        filters: [],
        action:
          input.actionKind === "bot_dream"
            ? { kind: "bot_dream", botId: input.botId }
            : {
                kind: "bot_inbox",
                botId: input.botId,
                whenIdleMinUrgency: DEFAULT_WHEN_IDLE_MIN_URGENCY,
                interruptMinUrgency: DEFAULT_INTERRUPT_MIN_URGENCY,
                ...(input.modelOverride === undefined
                  ? {}
                  : { modelOverride: input.modelOverride }),
              },
        runtimeModeCeiling: "full-access",
      }),
    );
  });

  const attachHeartbeatPreset: EventBusService["Service"]["attachHeartbeatPreset"] = Effect.fn(
    "EventBusService.attachHeartbeatPreset",
  )(function* ({ botId, everyMinutes, modelOverride }, options) {
    // A cadence is shared across bots; each bot has a separate subscription.
    return yield* saveBotSchedule(
      {
        botId,
        name: `Heartbeat (${everyMinutes}m)`,
        actionKind: "bot_inbox",
        defaultUrgency: DEFAULT_EVENT_URGENCY,
        schedule: {
          kind: "timer_interval",
          everyMs: everyMinutes * 60_000,
          eventType: "timer.heartbeat",
        },
        ...(modelOverride === undefined ? {} : { modelOverride }),
      },
      options,
      {
        scope: { kind: "global" },
        sourceId: EventSourceId.make(`evtsrc:heartbeat:${everyMinutes}m`),
        listenerId: EventListenerId.make(`evtlis:heartbeat:${botId}`),
        listenerName: `Heartbeat check-in (${everyMinutes}m)`,
      },
    );
  });

  const attachDreamingPreset: EventBusService["Service"]["attachDreamingPreset"] = Effect.fn(
    "EventBusService.attachDreamingPreset",
  )(function* ({ botId, timeOfDay }, options) {
    return yield* saveBotSchedule(
      {
        botId,
        name: `Daily Dreaming (${timeOfDay})`,
        actionKind: "bot_dream",
        schedule: { kind: "timer_fixed_time", timeOfDay, eventType: "timer.dream" },
      },
      options,
      {
        scope: { kind: "bot", botId },
        sourceId: EventSourceId.make(`evtsrc:dream:${botId}`),
        listenerId: EventListenerId.make(`evtlis:dream:${botId}`),
        listenerName: `Daily memory dreaming (${timeOfDay})`,
      },
    );
  });

  const createBotSchedule: EventBusService["Service"]["createBotSchedule"] = Effect.fn(
    "EventBusService.createBotSchedule",
  )(function* (input, options) {
    return yield* saveBotSchedule(input, options);
  });

  const cleanupScope: EventBusService["Service"]["cleanupScope"] = Effect.fn(
    "EventBusService.cleanupScope",
  )(
    function* (scope) {
      if (scope.kind === "global") return;
      const { scopeKind, scopeId } = encodeScopeColumns(scope);
      const inScope = sql`(scope_kind = ${scopeKind} AND scope_id = ${scopeId})`;
      const scopedSources = sql`source_id IN (SELECT source_id FROM event_sources WHERE ${inScope})`;
      const activeSources = sql`source_id IN (
        SELECT source_id FROM event_sources WHERE ${inScope} AND quarantined = 0
      )`;
      let pendingEvents = sql`${inScope} OR ${activeSources}`;
      let waitListeners;
      let removedListeners;
      switch (scope.kind) {
        case "bot": {
          const lifetimeListener = sql`scope_kind = 'thread' AND listener_id IN (
            SELECT CASE WHEN environment_key = '' THEN ${LIFETIME_LISTENER_PREFIX} || thread_id
              ELSE ${LIFETIME_LISTENER_PREFIX} || environment_key || ':' || thread_id END
            FROM bot_thread_assignments WHERE bot_id = ${scope.botId}
          )`;
          waitListeners = sql`${inScope} OR ${scopedSources} OR (${lifetimeListener})`;
          removedListeners = sql`(owner_kind = 'bot' AND owner_id = ${scope.botId}) OR ${waitListeners}`;
          pendingEvents = sql`${inScope} OR ${scopedSources} OR (
            scope_kind = 'thread' AND event_type = 'thread.lifetime_expired'
            AND EXISTS (
              SELECT 1 FROM bot_thread_assignments bta
              WHERE bta.bot_id = ${scope.botId} AND (
                (bta.environment_key = '' AND event_stream.scope_id = bta.thread_id)
                OR (bta.environment_key != '' AND event_stream.scope_id = bta.environment_key || char(0) || bta.thread_id)
                OR (bta.thread_id = event_stream.scope_id AND bta.environment_key = COALESCE(event_stream.created_by_environment_id, ''))
              )
            )
          )`;
          break;
        }
        case "channel":
          waitListeners = sql`${inScope} OR ${scopedSources}`;
          removedListeners = sql`${inScope} OR (owner_kind = 'room' AND owner_id = ${scope.roomId})
            OR (action_kind = 'room_message' AND json_extract(action_config_json, '$.roomId') = ${scope.roomId})`;
          break;
        case "thread":
          waitListeners = sql`owner_id = ${scope.threadId}`;
          removedListeners = sql`(owner_kind = 'thread' AND ${waitListeners})
            OR (${inScope} AND source_environment_id IS NULL) OR ${activeSources}`;
          break;
      }
      const affected = yield* sql<{
        readonly owner_kind: string;
        readonly owner_id: string;
        readonly listener_id: string;
      }>`
        SELECT owner_kind, owner_id, listener_id FROM event_listeners
        WHERE owner_kind = 'thread' AND (${waitListeners})
      `.pipe(mapEventError(`Could not inspect thread listeners during ${scopeKind} cleanup.`));
      yield* releaseThreadWaitsForListeners(affected);
      const deleted = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
          DELETE FROM event_listeners WHERE quarantined = 0 AND (${removedListeners})
        `;
            if (scope.kind === "channel") {
              const now = yield* nowIso;
              yield* sql`
            UPDATE event_listeners SET enabled = 0, revision = revision + 1, updated_at = ${now}
            WHERE owner_kind = 'bot' AND enabled = 1 AND (
              (action_kind = 'bot_inbox' AND json_extract(action_config_json, '$.roomId') = ${scope.roomId})
              OR (action_kind = 'bot_spawn_thread' AND json_extract(action_config_json, '$.originRoomId') = ${scope.roomId})
            )
          `;
            }
            yield* sql`
          UPDATE event_stream SET status = 'cancelled', next_retry_at = NULL, raw_webhook_request_json = NULL
          WHERE status IN ('pending', 'paused') AND seq = 0 AND quarantined = 0 AND (${pendingEvents})
        `;
            return yield* sql<{ readonly source_id: string }>`
          DELETE FROM event_sources WHERE quarantined = 0 AND ${inScope} RETURNING source_id
        `;
          }),
        )
        .pipe(mapEventError(`Could not clean up ${scopeKind} scope.`));
      for (const row of deleted) webhookRateWindows.delete(row.source_id);
      yield* notifyChanged;
    },
    (effect) =>
      mutationPermit.withPermits(1)(
        listenerMutationPermit.withPermits(1)(webhookClaimPermit.withPermits(1)(effect)),
      ),
  );

  const onThreadLifecycle: EventBusService["Service"]["onThreadLifecycle"] = Effect.fn(
    "EventBusService.onThreadLifecycle",
  )(function* (threadId: ThreadId, lifecycle: "deleted" | "archived" | "unarchived") {
    if (lifecycle === "deleted") {
      yield* cleanupScope({ kind: "thread", threadId });
      return;
    }
    yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        Effect.gen(function* () {
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);
          if (lifecycle === "archived") {
            const activeListeners = yield* sql<{
              readonly owner_kind: string;
              readonly owner_id: string;
              readonly listener_id: string;
            }>`
              SELECT owner_kind, owner_id, listener_id FROM event_listeners
              WHERE enabled = 1
                AND quarantined = 0
                -- Worker deadlines keep running while archived, just like their expiry events.
                AND listener_id NOT LIKE ${LIFETIME_LISTENER_PREFIX + "%"}
                AND (
                  (owner_kind = 'thread' AND owner_id = ${threadId})
                  OR (scope_kind = 'thread' AND scope_id = ${threadId} AND source_environment_id IS NULL)
                )
            `.pipe(mapEventError("Could not inspect thread listeners for archive."));
            yield* releaseThreadWaitsForListeners(
              activeListeners.filter((row) => row.owner_kind === "thread"),
            );
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    UPDATE event_sources
                    SET enabled = 0, next_fire_at = NULL, paused_by_archive = 1, updated_at = ${now}
                    WHERE scope_kind = 'thread'
                      AND scope_id = ${threadId}
                      AND enabled = 1
                      AND quarantined = 0
                  `;
                  if (activeListeners.length > 0) {
                    yield* sql`
                      UPDATE event_listeners
                      SET enabled = 0, paused_by_archive = 1, revision = revision + 1, updated_at = ${now}
                      WHERE ${sql.in(
                        "listener_id",
                        activeListeners.map((row) => row.listener_id),
                      )}
                    `;
                  }
                  yield* sql`
                    UPDATE event_stream
                    SET status = 'paused', paused_by_archive = 1, next_retry_at = NULL
                    WHERE scope_kind = 'thread'
                      AND scope_id = ${threadId}
                      AND status = 'pending'
                      AND seq = 0
                      AND quarantined = 0
                      AND event_type != 'thread.lifetime_expired'
                  `;
                }),
              )
              .pipe(mapEventError("Could not pause archived thread events."));
            yield* notifyChanged;
            return;
          }

          // lifecycle === "unarchived"
          const pausedSources = yield* sql<EventSourceRow>`
            SELECT * FROM event_sources
            WHERE scope_kind = 'thread'
              AND scope_id = ${threadId}
              AND enabled = 0
              AND paused_by_archive = 1
              AND quarantined = 0
          `.pipe(mapEventError("Could not load archive-paused thread sources."));
          const pausedListeners = yield* sql<EventListenerRow>`
            SELECT * FROM event_listeners
            WHERE enabled = 0
              AND paused_by_archive = 1
              AND quarantined = 0
              AND (
                (owner_kind = 'thread' AND owner_id = ${threadId})
                OR (scope_kind = 'thread' AND scope_id = ${threadId} AND source_environment_id IS NULL)
              )
          `.pipe(mapEventError("Could not load archive-paused thread listeners."));

          const sourcesToRestore: Array<{
            readonly sourceId: string;
            readonly nextFireAt: string | null;
          }> = [];
          for (const sourceRow of pausedSources) {
            const config = yield* decodeSourceConfig(sourceRow.config_json).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (config === null) continue;
            if (config.kind === "webhook" && managedPolicyOption._tag === "Some") {
              if (ManagedPolicy.deniedBy(managedPolicyOption.value, "webhookTasks") !== undefined) {
                continue;
              }
            }
            sourcesToRestore.push({
              sourceId: sourceRow.source_id,
              nextFireAt: computeNextFireAt(config, nowDt),
            });
          }

          const listenersToRestore: Array<string> = [];
          const listenersToMarkUnlinked: Array<string> = [];
          for (const listenerRow of pausedListeners) {
            const decoded = yield* decodeListenerRow(listenerRow).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (decoded === null) continue;
            if (decoded.sourceEnvironmentId !== undefined && peerLinksOption._tag === "Some") {
              const peerLinkOpt = yield* peerLinksOption.value
                .get(decoded.sourceEnvironmentId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isNone(peerLinkOpt)) {
                listenersToMarkUnlinked.push(decoded.id);
                continue;
              }
            }
            const allowed = yield* validateActiveListener(decoded, "plan").pipe(Effect.result);
            if (allowed._tag === "Failure") continue;
            listenersToRestore.push(decoded.id);
          }

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                for (const item of sourcesToRestore) {
                  yield* sql`
                    UPDATE event_sources
                    SET enabled = 1,
                        paused_by_archive = 0,
                        next_fire_at = ${item.nextFireAt},
                        updated_at = ${now}
                    WHERE source_id = ${item.sourceId}
                  `;
                }
                if (listenersToRestore.length > 0) {
                  yield* sql`
                    UPDATE event_listeners
                    SET enabled = 1, paused_by_archive = 0, revision = revision + 1, updated_at = ${now}
                    WHERE ${sql.in("listener_id", listenersToRestore)}
                  `;
                }
                if (listenersToMarkUnlinked.length > 0) {
                  yield* sql`
                    UPDATE event_listeners
                    SET enabled = 0, paused_by_archive = 0, paused_by_unlink = 1, revision = revision + 1, updated_at = ${now}
                    WHERE ${sql.in("listener_id", listenersToMarkUnlinked)}
                  `;
                }
                yield* sql`
                  UPDATE event_stream
                  SET status = 'pending', paused_by_archive = 0
                  WHERE scope_kind = 'thread'
                    AND scope_id = ${threadId}
                    AND status = 'paused'
                    AND paused_by_archive = 1
                    AND quarantined = 0
                `;
              }),
            )
            .pipe(mapEventError("Could not restore unarchived thread events."));
          if (listenersToRestore.length > 0) {
            yield* reconcileThreadWaitProjection(threadId);
          }
          yield* notifyChanged;
        }),
      ),
    );
  });

  const hasActiveThreadSchedule: EventBusService["Service"]["hasActiveThreadSchedule"] = Effect.fn(
    "EventBusService.hasActiveThreadSchedule",
  )(function* (threadIds) {
    if (threadIds.length === 0) return false;
    const wanted = new Set(threadIds);
    const sourceRows = yield* sql<{ readonly scope_id: string | null }>`
      SELECT scope_id FROM event_sources
      WHERE enabled = 1 AND quarantined = 0 AND scope_kind = 'thread' AND scope_id IS NOT NULL
    `.pipe(mapEventError("Could not query active thread event sources."));
    if (sourceRows.some((row) => row.scope_id !== null && wanted.has(row.scope_id))) {
      return true;
    }
    const listenerRows = yield* sql<{
      readonly owner_kind: string;
      readonly owner_id: string;
      readonly scope_kind: string;
      readonly scope_id: string | null;
    }>`
      SELECT owner_kind, owner_id, scope_kind, scope_id FROM event_listeners
      WHERE enabled = 1
        AND quarantined = 0
        AND (
          (scope_kind = 'thread' AND scope_id IS NOT NULL)
          OR owner_kind = 'thread'
        )
    `.pipe(mapEventError("Could not query active thread event listeners."));
    if (
      listenerRows.some(
        (row) =>
          (row.scope_kind === "thread" && row.scope_id !== null && wanted.has(row.scope_id)) ||
          (row.owner_kind === "thread" && wanted.has(row.owner_id)),
      )
    ) {
      return true;
    }
    const eventRows = yield* sql<{ readonly scope_id: string | null }>`
      SELECT scope_id FROM event_stream
      WHERE status IN ('pending', 'paused')
        AND quarantined = 0
        AND scope_kind = 'thread'
        AND scope_id IS NOT NULL
    `.pipe(mapEventError("Could not query pending thread events."));
    return eventRows.some((row) => row.scope_id !== null && wanted.has(row.scope_id));
  });

  const syncSystemSource = Effect.fn("EventBusService.syncSystemSource")(function* (input: {
    readonly id: EventSourceId;
    readonly name: string;
    readonly icon?: string | null;
    readonly enabled: boolean;
    readonly scope: EventSourceScope;
    readonly config: EventSourceConfig;
    readonly defaultUrgency?: EventUrgency;
    readonly nextFireAt: string | null;
    readonly forecast?: ReadonlyArray<EventSourceForecastItem>;
    readonly onlyIf?: (existing: EventSource | null) => boolean;
  }) {
    const { source, settlement } = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const scopeCols = encodeScopeColumns(input.scope);
          const configJson = yield* encodeSourceConfig(input.config).pipe(
            mapEventError("Could not encode system event source config."),
          );
          const forecastEncoded =
            input.forecast !== undefined && input.forecast.length > 0
              ? encodeSourceForecastOption(input.forecast)
              : { _tag: "None" as const };
          const forecastJson = forecastEncoded._tag === "Some" ? forecastEncoded.value : null;
          const defaultUrgency = input.defaultUrgency ?? DEFAULT_EVENT_URGENCY;
          const icon = input.icon ?? null;
          const sourceName = input.name.trim();

          const existingRows = yield* sql<EventSourceRow>`
            SELECT * FROM event_sources WHERE source_id = ${input.id}
          `.pipe(mapEventError("Could not load system event source."));
          const existing = existingRows[0] ?? null;

          if (input.onlyIf !== undefined) {
            const decodedExisting = existing !== null ? yield* decodeSourceRow(existing) : null;
            if (!input.onlyIf(decodedExisting)) {
              if (decodedExisting !== null) {
                return { source: decodedExisting, settlement: null };
              }
              return yield* eventBusError("Conditional system event source update did not match.");
            }
          }

          if (
            existing !== null &&
            existing.quarantined !== 1 &&
            existing.kind === input.config.kind &&
            existing.name === sourceName &&
            existing.icon === icon &&
            existing.enabled === (input.enabled ? 1 : 0) &&
            existing.default_urgency === defaultUrgency &&
            existing.scope_kind === scopeCols.scopeKind &&
            existing.scope_id === scopeCols.scopeId &&
            existing.config_json === configJson &&
            existing.next_fire_at === input.nextFireAt &&
            (existing.forecast_json ?? null) === forecastJson
          ) {
            return { source: yield* decodeSourceRow(existing), settlement: null };
          }

          if (existing === null) {
            yield* sql`
              INSERT INTO event_sources (
                source_id, kind, name, icon, enabled, paused_by_archive, quarantined, default_urgency,
                scope_kind, scope_id, config_json, webhook_token_hash, webhook_secret,
                next_fire_at, forecast_json, last_fired_at, fire_count, created_by_agent, created_at, updated_at
              ) VALUES (
                ${input.id}, ${input.config.kind}, ${sourceName}, ${icon}, ${input.enabled ? 1 : 0}, 0, 0,
                ${defaultUrgency}, ${scopeCols.scopeKind}, ${scopeCols.scopeId}, ${configJson},
                NULL, NULL, ${input.nextFireAt}, ${forecastJson}, NULL, 0, 0, ${now}, ${now}
              )
            `.pipe(mapEventError("Could not create system event source."));
          } else {
            yield* sql`
              UPDATE event_sources
              SET kind = ${input.config.kind},
                  name = ${sourceName},
                  icon = ${icon},
                  enabled = ${input.enabled ? 1 : 0},
                  paused_by_archive = 0,
                  quarantined = 0,
                  default_urgency = ${defaultUrgency},
                  scope_kind = ${scopeCols.scopeKind},
                  scope_id = ${scopeCols.scopeId},
                  config_json = ${configJson},
                  next_fire_at = ${input.nextFireAt},
                  forecast_json = ${forecastJson},
                  updated_at = ${now}
              WHERE source_id = ${input.id}
            `.pipe(mapEventError("Could not update system event source."));
          }

          // Refresh predicted wake timestamps on threads waiting on this system source,
          // without clobbering thread-specific resetAt deadlines on quota_resume listeners.
          if (existing !== null && existing.next_fire_at !== input.nextFireAt) {
            const boundWaiting = yield* sql<{
              readonly listener_id: string;
              readonly owner_id: string;
              readonly await_mode: string;
              readonly system_kind: string | null;
            }>`
              SELECT listener_id, owner_id, await_mode, system_kind
              FROM event_listeners
              WHERE source_id = ${input.id}
                AND enabled = 1
                AND quarantined = 0
                AND owner_kind = 'thread'
                AND await_mode IN ('working', 'snoozed')
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<never>));
            for (const row of boundWaiting) {
              if (row.system_kind === "quota_resume") continue;
              const mode = row.await_mode === "working" ? "working" : "snoozed";
              yield* updateThreadListenerWait(
                ThreadId.make(row.owner_id),
                [EventListenerId.make(row.listener_id)],
                mode,
                { nextFireAt: input.nextFireAt },
              ).pipe(Effect.ignore);
            }
          }

          const boundSettlement =
            existing !== null && existing.enabled !== (input.enabled ? 1 : 0)
              ? yield* collectBoundThreadSettlement(
                  input.id,
                  existing.enabled === 1 && !input.enabled,
                )
              : null;

          yield* notifyChanged;
          const savedRows = yield* sql<EventSourceRow>`
            SELECT * FROM event_sources WHERE source_id = ${input.id}
          `.pipe(mapEventError("Could not reload system event source."));
          const saved = savedRows[0];
          if (!saved) return yield* eventBusError("Saved system event source missing.");
          return { source: yield* decodeSourceRow(saved), settlement: boundSettlement };
        }),
      ),
    );
    if (settlement !== null) {
      yield* settleAffectedThreads(settlement);
    }
    return source;
  });

  const getSourceRuntimeState = Effect.fn("EventBusService.getSourceRuntimeState")(function* (
    sourceId: EventSourceId,
  ) {
    const rows = yield* sql<{ readonly runtime_state_json: string | null }>`
      SELECT runtime_state_json FROM event_sources WHERE source_id = ${sourceId} LIMIT 1
    `.pipe(mapEventError("Could not load event source runtime state."));
    return rows[0]?.runtime_state_json ?? null;
  });

  const setSourceRuntimeState = Effect.fn("EventBusService.setSourceRuntimeState")(function* (
    sourceId: EventSourceId,
    runtimeStateJson: string | null,
  ) {
    yield* sql`
      UPDATE event_sources
      SET runtime_state_json = ${runtimeStateJson}
      WHERE source_id = ${sourceId}
    `.pipe(mapEventError("Could not persist event source runtime state."));
  });

  const listSourcesByKind: EventBusService["Service"]["listSourcesByKind"] = Effect.fn(
    "EventBusService.listSourcesByKind",
  )(function* (kind, options) {
    const enabledOnly = options?.enabledOnly ?? true;
    const rows = enabledOnly
      ? yield* sql<EventSourceRow>`
          SELECT * FROM event_sources
          WHERE kind = ${kind}
            AND enabled = 1
            AND quarantined = 0
            AND paused_by_archive = 0
          ORDER BY created_at ASC
        `.pipe(mapEventError("Could not list event sources by kind."))
      : yield* sql<EventSourceRow>`
          SELECT * FROM event_sources
          WHERE kind = ${kind}
            AND quarantined = 0
          ORDER BY created_at ASC
        `.pipe(mapEventError("Could not list event sources by kind."));
    return yield* Effect.forEach(rows, decodeSourceRow);
  });

  return {
    upsertSource,
    syncSystemSource,
    getSourceRuntimeState,
    setSourceRuntimeState,
    setSourceEnabled,
    deleteSource,
    rotateWebhookToken,
    triggerSourceNow,
    getSource,
    listSourcesByKind,
    reconcileChannelSources,
    listSourcesForScope,
    attachHeartbeatPreset,
    attachDreamingPreset,
    createBotSchedule,
    cleanupScope,
    onThreadLifecycle,
    hasActiveThreadSchedule,
  };
}
