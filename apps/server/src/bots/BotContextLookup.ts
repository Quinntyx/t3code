import { BotId, BotRoomId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { buildBotSystemPromptAddendum, buildWorkerThreadBotContext } from "./BotPrompts.ts";

export interface BotAppContextEntry {
  readonly key: string;
  readonly text: string;
}

interface BotPromptRow {
  readonly bot_id: string;
  readonly handle: string;
  readonly name: string;
  readonly persona_prompt: string;
  readonly memory_core: string;
  readonly memory_itches: string;
  readonly memory_journal: string;
  readonly memory_thread_index: string;
  readonly memory_updated_at: string | null;
}

interface WorkerAssignmentContextRow {
  readonly bot_id: string;
  readonly bot_name: string;
  readonly bot_handle: string;
  readonly origin_room_id: string | null;
  readonly origin_room_slug: string | null;
  readonly origin_room_name: string | null;
  readonly lifetime_minutes: number | null;
  readonly expires_at: string | null;
}

/**
 * Leaf lookup over `BotDatabase` used by `ProviderSessionManager` when starting a turn.
 * Depends only on `BotDatabase` (never `BotService` or `Orchestrator`) so there is no layer cycle.
 */
export const loadBotAppContextEntries = Effect.fn("BotContextLookup.loadBotAppContextEntries")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
  ): Effect.fn.Return<readonly BotAppContextEntry[]> {
    // 1. Check if this thread is a persistent Bot DM or Room session.
    const dmBotRows = yield* sql<BotPromptRow>`
      SELECT bot_id, handle, name, persona_prompt,
             memory_core, memory_itches, memory_journal, memory_thread_index, memory_updated_at
      FROM bots
      WHERE dm_thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as readonly BotPromptRow[]));

    const botRow =
      dmBotRows[0] ??
      (yield* sql<BotPromptRow>`
        SELECT b.bot_id, b.handle, b.name, b.persona_prompt,
               b.memory_core, b.memory_itches, b.memory_journal, b.memory_thread_index, b.memory_updated_at
        FROM bot_room_sessions s
        JOIN bots b ON b.bot_id = s.bot_id
        WHERE s.provider_thread_id = ${threadId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as readonly BotPromptRow[])))[0];

    if (botRow !== undefined) {
      return [
        {
          key: `t3_bot_context:${botRow.bot_id}`,
          text: buildBotSystemPromptAddendum({
            id: BotId.make(botRow.bot_id),
            handle: botRow.handle,
            name: botRow.name,
            personaPrompt: botRow.persona_prompt,
          }),
        },
      ];
    }

    // 2. Otherwise check if this thread is an isolated worker thread owned by a Bot.
    const workerRows = yield* sql<WorkerAssignmentContextRow>`
      SELECT a.bot_id,
             b.name AS bot_name,
             b.handle AS bot_handle,
             a.origin_room_id,
             r.slug AS origin_room_slug,
             r.name AS origin_room_name,
             a.lifetime_minutes,
             a.expires_at
      FROM bot_thread_assignments a
      JOIN bots b ON b.bot_id = a.bot_id
      LEFT JOIN bot_rooms r ON r.room_id = a.origin_room_id
      WHERE a.thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as readonly WorkerAssignmentContextRow[]));
    const worker = workerRows[0];
    if (worker === undefined) {
      return [];
    }

    return [
      {
        key: `t3_bot_worker_context:${threadId}`,
        text: buildWorkerThreadBotContext({
          botId: BotId.make(worker.bot_id),
          botName: worker.bot_name,
          botHandle: worker.bot_handle,
          originRoom:
            worker.origin_room_id !== null &&
            worker.origin_room_slug !== null &&
            worker.origin_room_name !== null
              ? {
                  id: BotRoomId.make(worker.origin_room_id),
                  slug: worker.origin_room_slug,
                  name: worker.origin_room_name,
                }
              : null,
          lifetimeMinutes: worker.lifetime_minutes,
          expiresAt: worker.expires_at,
        }),
      },
    ];
  },
);
