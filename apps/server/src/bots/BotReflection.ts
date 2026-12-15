import { type Bot, type BotMemory, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  buildFallbackEpisodeCard,
  buildStage1ExtractionPrompt,
  buildStage2ReflectionPrompt,
  capMemoryMarkdown,
  mergeEpisodesIntoMemoryDeterministically,
  upsertMarkdownSection,
  type Stage1EpisodeCard,
  type Stage1FrictionSignal,
  type Stage1ThreadMessage,
} from "./BotPrompts.ts";
import {
  MAX_THREADS_PER_REFLECTION,
  Stage1JsonSchema,
  Stage2JsonSchema,
  botError,
  formatThreadTimingSummary,
  mapBotError,
  toIsoDateString,
  type BotAssignmentRow,
  type BotMessageRow,
  type BotRuntime,
  type BotServiceApi,
} from "./BotModel.ts";

export function makeBotReflection(rt: BotRuntime) {
  const {
    sql,
    threadManagement,
    projectService,
    textGenerators,
    peerThreadCacheOption,
    mutationPermit,
    nowIso,
    notifyListChanged,
    getBotRow,
    get,
  } = rt;

  const extractStage1Episode = Effect.fn("BotService.extractStage1Episode")(function* (
    bot: Bot,
    extractionInput: Parameters<typeof buildFallbackEpisodeCard>[0],
  ) {
    const foldingSelection = bot.foldingModelSelection ?? bot.modelSelection;
    if (textGenerators._tag === "Some") {
      const runner = yield* textGenerators.value.runner(foldingSelection.instanceId);
      if (runner !== undefined) {
        const generated = yield* runner({
          operation: "generateThreadTitle",
          cwd: ".",
          modelSelection: foldingSelection,
          prompt: buildStage1ExtractionPrompt(extractionInput),
          outputSchema: Stage1JsonSchema,
        }).pipe(Effect.result);
        if (generated._tag === "Success") {
          return {
            ...(extractionInput.environmentId
              ? { environmentId: extractionInput.environmentId }
              : {}),
            threadId: extractionInput.threadId,
            threadTitle: extractionInput.threadTitle,
            projectName: extractionInput.projectName,
            occurredDate: extractionInput.occurredDate,
            userAndDynamic: generated.success.userAndDynamic,
            frictionAndAnnoyances: generated.success.frictionAndAnnoyances,
            unfinishedBusiness: generated.success.unfinishedBusiness,
            episodeSummary: generated.success.episodeSummary,
          } satisfies Stage1EpisodeCard;
        }
      }
    }
    return buildFallbackEpisodeCard(extractionInput);
  });

  const reflectNow: BotServiceApi["reflectNow"] = Effect.fn("BotService.reflectNow")(
    function* (input) {
      const bot = yield* get(input.botId);
      if (bot === null || bot.archived) {
        return yield* botError("Bot not found or archived.", { botId: input.botId });
      }

      const assignments = yield* sql<BotAssignmentRow>`
        SELECT * FROM bot_thread_assignments WHERE bot_id = ${bot.id} ORDER BY assigned_at ASC
      `.pipe(mapBotError("Could not load bot assignments.", bot.id));

      const projects = yield* projectService.snapshot.pipe(
        Effect.map((snap) => new Map(snap.projects.map((p) => [p.id, p.title]))),
        Effect.orElseSucceed(() => new Map<ProjectId, string>()),
      );

      const episodes: Array<Stage1EpisodeCard> = [];
      const foldedMarks: Array<{
        readonly environmentKey: string;
        readonly threadId: ThreadId;
        readonly ordinal: number;
        readonly episodeSummary: string;
      }> = [];

      for (const assignment of assignments) {
        if (episodes.length >= MAX_THREADS_PER_REFLECTION) break;
        const threadId = ThreadId.make(assignment.thread_id);

        // Remote worker threads fold from PeerThreadCache; skip unreachable ones cleanly so
        // they remain unfolded until pending_sync hydrates them on reconnect.
        if (assignment.environment_id !== null) {
          if (peerThreadCacheOption._tag === "None") continue;
          const cachedRead = yield* peerThreadCacheOption.value
            .read({
              environmentId: EnvironmentId.make(assignment.environment_id),
              threadId,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (cachedRead === null || cachedRead.snapshot === null) continue;
          if (cachedRead.snapshot.revision <= assignment.last_folded_run_ordinal) continue;
          const snap = cachedRead.snapshot;
          const occurredDate = snap.updatedAt
            ? toIsoDateString(snap.updatedAt)
            : toIsoDateString(yield* nowIso);
          const card = yield* extractStage1Episode(bot, {
            botName: bot.name,
            environmentId: assignment.environment_id,
            threadId,
            threadTitle: snap.title ?? "Remote worker thread",
            projectName: snap.projectName,
            outcome: assignment.settled_at !== null ? "settled" : "active",
            occurredDate,
            messages: [{ role: "assistant", text: snap.summaryMarkdown, createdAt: snap.cachedAt }],
            frictionSignals: [],
            ...(formatThreadTimingSummary(assignment)
              ? { timingSummary: formatThreadTimingSummary(assignment)! }
              : {}),
          });
          episodes.push(card);
          foldedMarks.push({
            environmentKey: assignment.environment_key,
            threadId,
            ordinal: snap.revision,
            episodeSummary: card.episodeSummary.slice(0, 500),
          });
          continue;
        }

        const records = yield* threadManagement
          .getThreadRecords(threadId, ["runs", "messages", "turnItems"])
          .pipe(Effect.orElseSucceed(() => null));
        if (records === null) continue;

        const completedRuns = records.runs.filter((run) => run.status === "completed");
        const latestOrdinal = completedRuns.reduce(
          (max, run) => (run.ordinal > max ? run.ordinal : max),
          0,
        );
        if (latestOrdinal <= assignment.last_folded_run_ordinal) continue;

        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const messages: Array<Stage1ThreadMessage> = [];
        const frictionSignals: Array<Stage1FrictionSignal> = [];
        for (const msg of records.messages) {
          if (msg.role === "user" || msg.role === "assistant") {
            messages.push({
              role: msg.role,
              text: msg.text,
              createdAt: DateTime.formatIso(msg.createdAt),
            });
          }
        }
        for (const item of records.turnItems) {
          if (item.type === "error") {
            frictionSignals.push({ kind: "error", detail: item.failure.message });
          } else if (item.type === "command_execution" && item.status === "failed") {
            frictionSignals.push({
              kind: "command_failure",
              detail: item.input || "Command failed",
            });
          }
        }

        const latestCompleted = completedRuns[completedRuns.length - 1];
        const ts =
          latestCompleted?.completedAt ??
          latestCompleted?.startedAt ??
          latestCompleted?.requestedAt;
        const occurredDate = ts
          ? toIsoDateString(DateTime.formatIso(ts))
          : toIsoDateString(yield* nowIso);
        const timingSummary = formatThreadTimingSummary(assignment);

        const card = yield* extractStage1Episode(bot, {
          botName: bot.name,
          threadId,
          threadTitle: shell?.title ?? threadId,
          projectName: shell ? (projects.get(shell.projectId) ?? null) : null,
          outcome: shell?.settledAt ? "settled" : assignment.expired_at ? "expired" : "completed",
          occurredDate,
          ...(timingSummary === undefined ? {} : { timingSummary }),
          messages,
          frictionSignals,
        });
        episodes.push(card);
        foldedMarks.push({
          environmentKey: assignment.environment_key,
          threadId,
          ordinal: latestOrdinal,
          episodeSummary: card.episodeSummary.slice(0, 500),
        });
      }

      // Exclude brainstorming chat prior to each channel's explicit last_released_at watermark (no text matching).
      const botRowForCutoff = yield* getBotRow(bot.id).pipe(Effect.orElseSucceed(() => null));
      const dmLastReleasedAt = botRowForCutoff?.dm_last_released_at ?? null;
      const lastReflIso = bot.lastReflectionAt ?? "1970-01-01T00:00:00.000Z";
      const dmCutoffIso =
        dmLastReleasedAt !== null && dmLastReleasedAt > lastReflIso
          ? dmLastReleasedAt
          : lastReflIso;
      const roomReleaseRows = yield* sql<{
        readonly room_id: string;
        readonly last_released_at: string | null;
      }>`
        SELECT room_id, last_released_at FROM bot_room_sessions WHERE bot_id = ${bot.id}
      `.pipe(
        Effect.orElseSucceed(
          () =>
            [] as ReadonlyArray<{
              readonly room_id: string;
              readonly last_released_at: string | null;
            }>,
        ),
      );
      const roomCutoffById = new Map<string, string>();
      for (const r of roomReleaseRows) {
        if (r.last_released_at !== null && r.last_released_at > lastReflIso) {
          roomCutoffById.set(r.room_id, r.last_released_at);
        }
      }

      const recentChatCandidates = yield* sql<BotMessageRow>`
        SELECT * FROM bot_messages
        WHERE (
            (bot_id = ${bot.id} AND room_id IS NULL)
            OR (
              room_id IN (
                SELECT room_id FROM bot_rooms WHERE archived = 0 AND lead_bot_id = ${bot.id}
                UNION
                SELECT m.room_id FROM bot_room_members m
                INNER JOIN bot_rooms r ON r.room_id = m.room_id
                WHERE m.bot_id = ${bot.id} AND r.archived = 0
              )
            )
          )
          AND visibility = 'visible'
          AND kind IN ('user_message', 'bot_message')
          AND created_at > ${lastReflIso}
        ORDER BY created_at DESC
        LIMIT 60
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotMessageRow>));
      const recentChatRows = recentChatCandidates
        .filter((msg) => {
          const cutoff =
            msg.room_id === null ? dmCutoffIso : (roomCutoffById.get(msg.room_id) ?? lastReflIso);
          return msg.created_at > cutoff;
        })
        .slice(0, 20);
      const botNamesForExcerpt = yield* sql<{ readonly bot_id: string; readonly name: string }>`
        SELECT bot_id, name FROM bots
      `.pipe(
        Effect.map((rows) => new Map(rows.map((r) => [r.bot_id, r.name]))),
        Effect.orElseSucceed(() => new Map<string, string>()),
      );
      const recentChatExcerpt = [...recentChatRows]
        .reverse()
        .map((row) => {
          const speaker =
            row.role === "user"
              ? "USER"
              : row.bot_id
                ? (botNamesForExcerpt.get(row.bot_id) ?? row.bot_id)
                : bot.name;
          return `${speaker}: ${row.text.slice(0, 400)}`;
        })
        .join("\n");

      const memoryUpdatedAtSnapshot = bot.memory.updatedAt;
      const preReflectionThreadTokens = new Set<string>();
      for (const match of bot.memory.markdown.matchAll(/\[thread:([^\]]+)\]/g)) {
        preReflectionThreadTokens.add(match[0]);
      }
      const now = yield* nowIso;
      if (episodes.length === 0 && recentChatRows.length < 2) {
        yield* sql`
          UPDATE bots SET last_reflection_at = ${now}, updated_at = ${now} WHERE bot_id = ${bot.id}
        `.pipe(Effect.ignore);
        yield* notifyListChanged;
        const refreshed = (yield* get(bot.id)) ?? bot;
        return { botId: bot.id, foldedThreadCount: 0, bot: refreshed };
      }

      let nextMemory = mergeEpisodesIntoMemoryDeterministically(bot.memory, episodes);
      if (textGenerators._tag === "Some") {
        const runner = yield* textGenerators.value.runner(bot.modelSelection.instanceId);
        if (runner !== undefined) {
          const generated = yield* runner({
            operation: "generateThreadTitle",
            cwd: ".",
            modelSelection: bot.modelSelection,
            prompt: buildStage2ReflectionPrompt({
              bot,
              episodes,
              ...(recentChatExcerpt ? { recentChatExcerpt } : {}),
              nowDate: toIsoDateString(now),
            }),
            outputSchema: Stage2JsonSchema,
          }).pipe(Effect.result);
          if (generated._tag === "Success") {
            nextMemory = {
              markdown: capMemoryMarkdown(generated.success.markdown),
            };
          }
        }
      }

      // Concurrency-safe memory save under mutationPermit preserving concurrent edits & thread pointers.
      yield* mutationPermit
        .withPermits(1)(
          sql.withTransaction(
            Effect.gen(function* () {
              const latestRow = yield* getBotRow(bot.id);
              let finalMarkdown = nextMemory.markdown;
              if (latestRow !== null) {
                if (latestRow.memory_updated_at !== memoryUpdatedAtSnapshot) {
                  const concurrentMemory: BotMemory = {
                    markdown: latestRow.memory_markdown,
                    updatedAt: latestRow.memory_updated_at,
                  };
                  finalMarkdown = mergeEpisodesIntoMemoryDeterministically(
                    concurrentMemory,
                    episodes,
                  ).markdown;
                } else {
                  const extraThreadLines = latestRow.memory_markdown
                    .split("\n")
                    .map((l) => l.trim())
                    .filter((line) => {
                      const match = /\[thread:([^\]]+)\]/.exec(line);
                      return (
                        match !== null &&
                        !preReflectionThreadTokens.has(match[0]) &&
                        !finalMarkdown.includes(match[0])
                      );
                    });
                  if (extraThreadLines.length > 0) {
                    finalMarkdown = upsertMarkdownSection(
                      finalMarkdown,
                      "Thread Index",
                      extraThreadLines,
                    );
                  }
                }
              }

              yield* sql`
              UPDATE bots
              SET memory_markdown = ${finalMarkdown},
                  memory_updated_at = ${now},
                  last_reflection_at = ${now},
                  updated_at = ${now}
              WHERE bot_id = ${bot.id}
            `;
              for (const mark of foldedMarks) {
                yield* sql`
                UPDATE bot_thread_assignments
                SET last_folded_run_ordinal = ${mark.ordinal},
                    last_folded_at = ${now},
                    episode_summary = ${mark.episodeSummary}
                WHERE environment_key = ${mark.environmentKey} AND thread_id = ${mark.threadId} AND bot_id = ${bot.id}
              `;
              }
            }),
          ),
        )
        .pipe(mapBotError("Could not save reflected memory.", bot.id));

      yield* notifyListChanged;
      const refreshed = (yield* get(bot.id)) ?? bot;
      return { botId: bot.id, foldedThreadCount: episodes.length, bot: refreshed };
    },
  );

  return {
    extractStage1Episode,
    reflectNow,
  };
}
