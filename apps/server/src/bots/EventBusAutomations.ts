import {
  AutomationId,
  type AutomationCreateInput,
  type AutomationMutationResult,
  type AutomationSetEnabledInput,
  type EventListenerOwner,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { type EventBusGuards } from "./EventBusGuards.ts";
import {
  type AutomationRow,
  type EventBusRuntime,
  computeNextFireAt,
  decodeSourceConfig,
  eventBusError,
  mapEventError,
  ownerIdOf,
} from "./EventBusModel.ts";
import type { EventBusService } from "./EventBusService.ts";

export function makeEventBusAutomations(rt: EventBusRuntime, guards: EventBusGuards) {
  const {
    sql,
    mutationPermit,
    listenerMutationPermit,
    makeId,
    nowIso,
    nowDateTime,
    notifyChanged,
  } = rt;
  const { decodeAutomationRow, loadAccessibleAutomation, reconcileThreadWaitProjection } = guards;

  const createAutomation: EventBusService["Service"]["createAutomation"] = Effect.fn(
    "EventBusService.createAutomation",
  )(function* (input: AutomationCreateInput, options) {
    const owner =
      options.authority.kind === "agent"
        ? options.authority.owner
        : (options.owner ?? ({ kind: "global" } as const));
    const id = AutomationId.make(yield* makeId("evtauto"));
    const now = yield* nowIso;
    const enabled = input.enabled ?? true;
    const result = yield* mutationPermit.withPermits(1)(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO event_automations (
            automation_id, name, enabled, owner_kind, owner_id, created_by_agent, created_at, updated_at
          ) VALUES (
            ${id}, ${input.name.trim()}, ${enabled ? 1 : 0}, ${owner.kind}, ${ownerIdOf(owner)},
            ${options.createdByAgent === true ? 1 : 0}, ${now}, ${now}
          )
        `.pipe(mapEventError("Could not create automation."));
        yield* notifyChanged;
        const rows = yield* sql<AutomationRow>`
          SELECT * FROM event_automations WHERE automation_id = ${id}
        `.pipe(mapEventError("Could not load automation."));
        const row = rows[0];
        if (!row) return yield* eventBusError("Created automation missing.");
        return { automation: decodeAutomationRow(row) } satisfies AutomationMutationResult;
      }),
    );
    return result;
  });

  const setAutomationEnabled: EventBusService["Service"]["setAutomationEnabled"] = Effect.fn(
    "EventBusService.setAutomationEnabled",
  )(function* (input: AutomationSetEnabledInput, options) {
    const result = yield* mutationPermit.withPermits(1)(
      listenerMutationPermit.withPermits(1)(
        Effect.gen(function* () {
          const row = yield* loadAccessibleAutomation(input.automationId, options.authority);
          if (row.enabled === (input.enabled ? 1 : 0)) {
            return {
              automation: decodeAutomationRow(row),
              affectedThreadIds: new Set<string>(),
            };
          }
          const nowDt = yield* nowDateTime;
          const now = DateTime.formatIso(nowDt);
          const affectedThreadIds = new Set<string>();
          const threadRows = yield* sql<{ readonly owner_id: string }>`
            SELECT DISTINCT owner_id FROM event_listeners
            WHERE automation_id = ${input.automationId} AND owner_kind = 'thread'
          `.pipe(mapEventError("Could not inspect automation listeners."));
          for (const threadRow of threadRows) affectedThreadIds.add(threadRow.owner_id);

          if (input.enabled) {
            const suspendedSources = yield* sql<{
              readonly source_id: string;
              readonly config_json: string;
            }>`
              SELECT source_id, config_json FROM event_sources
              WHERE automation_id = ${input.automationId} AND automation_suspended = 1
            `.pipe(mapEventError("Could not load suspended automation sources."));
            for (const source of suspendedSources) {
              const config = yield* decodeSourceConfig(source.config_json).pipe(
                Effect.orElseSucceed(() => null),
              );
              const nextFireAt = config !== null ? computeNextFireAt(config, nowDt) : null;
              yield* sql`
                UPDATE event_sources
                SET enabled = 1,
                    automation_suspended = 0,
                    next_fire_at = ${nextFireAt},
                    updated_at = ${now}
                WHERE source_id = ${source.source_id}
              `.pipe(mapEventError("Could not resume automation source."));
            }
            yield* sql`
              UPDATE event_listeners
              SET enabled = 1,
                  user_paused = 0,
                  automation_suspended = 0,
                  revision = revision + 1,
                  updated_at = ${now}
              WHERE automation_id = ${input.automationId} AND automation_suspended = 1
            `.pipe(mapEventError("Could not resume automation listeners."));
          } else {
            yield* sql`
              UPDATE event_sources
              SET enabled = 0,
                  automation_suspended = 0,
                  next_fire_at = NULL,
                  updated_at = ${now}
              WHERE automation_id = ${input.automationId} AND enabled = 0
            `.pipe(mapEventError("Could not pause automation sources."));
            yield* sql`
              UPDATE event_sources
              SET automation_suspended = 1,
                  enabled = 0,
                  next_fire_at = NULL,
                  updated_at = ${now}
              WHERE automation_id = ${input.automationId} AND enabled = 1
            `.pipe(mapEventError("Could not pause automation sources."));
            yield* sql`
              UPDATE event_listeners
              SET enabled = 0,
                  user_paused = 1,
                  automation_suspended = 1,
                  revision = revision + 1,
                  updated_at = ${now}
              WHERE automation_id = ${input.automationId} AND enabled = 1
            `.pipe(mapEventError("Could not pause automation listeners."));
          }

          yield* sql`
            UPDATE event_automations
            SET enabled = ${input.enabled ? 1 : 0}, updated_at = ${now}
            WHERE automation_id = ${input.automationId}
          `.pipe(mapEventError("Could not update automation."));
          yield* notifyChanged;
          const updatedRows = yield* sql<AutomationRow>`
            SELECT * FROM event_automations WHERE automation_id = ${input.automationId}
          `.pipe(mapEventError("Could not reload automation."));
          const updated = updatedRows[0];
          if (!updated) return yield* eventBusError("Updated automation missing.");
          return {
            automation: decodeAutomationRow(updated),
            affectedThreadIds,
          };
        }),
      ),
    );
    for (const threadId of result.affectedThreadIds) {
      yield* reconcileThreadWaitProjection(ThreadId.make(threadId)).pipe(Effect.ignore);
    }
    return { automation: result.automation } satisfies AutomationMutationResult;
  });

  const listAutomationsForOwner: EventBusService["Service"]["listAutomationsForOwner"] = Effect.fn(
    "EventBusService.listAutomationsForOwner",
  )(function* (owner: EventListenerOwner) {
    const rows = yield* sql<AutomationRow>`
      SELECT * FROM event_automations
      WHERE owner_kind = ${owner.kind} AND owner_id = ${ownerIdOf(owner)}
      ORDER BY created_at ASC
    `.pipe(mapEventError("Could not list automations."));
    return rows.map(decodeAutomationRow);
  });

  return {
    createAutomation,
    setAutomationEnabled,
    listAutomationsForOwner,
  };
}
