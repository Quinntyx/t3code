import {
  BOT_MEMORY_MARKDOWN_MAX_CHARS,
  type Bot,
  type BotInboxEvent,
  type BotMemory,
  type BotRoom,
  type EnvironmentId,
  type EventFilterPredicate,
  type ThreadId,
} from "@t3tools/contracts";

export const BOT_PROMPT_MAX_PENDING_EVENTS = 25;

export interface BotOwnedThreadDigest {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly title: string;
  readonly projectName: string | null;
  readonly originRoomName: string | null;
  readonly status: string;
  readonly settled: boolean;
  readonly settledAt: string | null;
  readonly lifetimeMinutes: number | null;
  readonly expiresAt: string | null;
  readonly expiredAt: string | null;
  readonly episodeSummary: string | null;
  readonly updatedAt: string;
}

export interface BotChannelDigest {
  readonly roomId: string;
  readonly slug: string;
  readonly name: string;
  readonly projectName: string | null;
  readonly pendingInboxCount: number;
}

export interface BotRoomRecentMessage {
  readonly senderLabel: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface BotTurnContextInput {
  readonly bot: Pick<Bot, "id" | "handle" | "name" | "personaPrompt" | "memory">;
  readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
  readonly nowIso: string;
  readonly lastUserMessageAt: string | null;
  readonly lastActivityAt: string | null;
  readonly activeRoom?: Pick<BotRoom, "id" | "slug" | "name" | "projectId"> & {
    readonly projectName: string | null;
  };
  readonly recentRoomMessages?: ReadonlyArray<BotRoomRecentMessage>;
  readonly channels: ReadonlyArray<BotChannelDigest>;
  readonly pendingEvents: ReadonlyArray<BotInboxEvent>;
  readonly ownedThreads: ReadonlyArray<BotOwnedThreadDigest>;
  readonly userText?: string;
  readonly promptPrefix?: string;
}

export interface Stage1ThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt?: string;
}

export interface Stage1FrictionSignal {
  readonly kind: "error" | "command_failure" | "interrupted";
  readonly detail: string;
}

export interface Stage1ExtractionInput {
  readonly botName: string;
  readonly environmentId?: string | null;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectName: string | null;
  readonly outcome: string;
  readonly occurredDate: string;
  readonly timingSummary?: string;
  readonly messages: ReadonlyArray<Stage1ThreadMessage>;
  readonly frictionSignals: ReadonlyArray<Stage1FrictionSignal>;
}

export interface Stage1EpisodeCard {
  readonly environmentId?: string | null;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectName: string | null;
  readonly occurredDate: string;
  readonly userAndDynamic: string;
  readonly frictionAndAnnoyances: string;
  readonly unfinishedBusiness: string;
  readonly episodeSummary: string;
}

export function formatEpisodeThreadToken(episode: {
  readonly environmentId?: string | null;
  readonly threadId: string;
}): string {
  return episode.environmentId
    ? `[thread:${episode.environmentId}/${episode.threadId}]`
    : `[thread:${episode.threadId}]`;
}

export function capMemoryMarkdown(value: string, maxChars = BOT_MEMORY_MARKDOWN_MAX_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function upsertMarkdownSection(
  markdown: string,
  heading: string,
  newLines: ReadonlyArray<string>,
  options?: { readonly replaceToken?: ReadonlySet<string>; readonly maxLines?: number | null },
): string {
  if (newLines.length === 0) return capMemoryMarkdown(markdown);
  const maxLines = options?.maxLines === undefined ? 50 : options.maxLines;
  const applyLineCap = (items: ReadonlyArray<string>) =>
    maxLines === null ? items : items.slice(0, maxLines);
  const replaceToken = options?.replaceToken;
  const headerLine = `## ${heading}`;
  const trimmed = markdown.trim();
  if (!trimmed) {
    return capMemoryMarkdown(`${headerLine}\n\n${applyLineCap(newLines).join("\n")}`);
  }
  const lines = trimmed.split("\n");
  // Track fenced code blocks so `#` / `##` inside code samples never act as section boundaries.
  let openFence: { readonly char: string; readonly len: number } | null = null;
  const updateFence = (line: string): boolean => {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!match) return openFence !== null;
    const marker = match[1]!;
    if (openFence === null) {
      openFence = { char: marker[0]!, len: marker.length };
      return true;
    }
    if (
      marker[0] === openFence.char &&
      marker.length >= openFence.len &&
      /^\s*(`{3,}|~{3,})\s*$/.test(line)
    ) {
      openFence = null;
    }
    return true;
  };
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInFence = openFence !== null;
    const isFence = updateFence(line);
    if (!wasInFence && !isFence && line.trim().toLowerCase() === headerLine.toLowerCase()) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) {
    return capMemoryMarkdown(`${trimmed}\n\n${headerLine}\n\n${applyLineCap(newLines).join("\n")}`);
  }
  let endIdx = lines.length;
  openFence = null;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInFence = openFence !== null;
    const isFence = updateFence(line);
    if (!wasInFence && !isFence && /^#{1,2}\s+/.test(line)) {
      endIdx = i;
      break;
    }
  }
  const rawBody = lines.slice(startIdx + 1, endIdx);
  // Trim only leading/trailing blank lines; preserve internal blank lines and indentation.
  let firstNonBlank = 0;
  while (firstNonBlank < rawBody.length && rawBody[firstNonBlank]!.trim().length === 0) {
    firstNonBlank += 1;
  }
  let lastNonBlank = rawBody.length - 1;
  while (lastNonBlank >= firstNonBlank && rawBody[lastNonBlank]!.trim().length === 0) {
    lastNonBlank -= 1;
  }
  const existingBody = rawBody.slice(firstNonBlank, lastNonBlank + 1).filter((line) => {
    if (replaceToken) {
      for (const token of replaceToken) {
        if (line.includes(token)) return false;
      }
    }
    return true;
  });
  const mergedBody = applyLineCap([...newLines, ...existingBody]);
  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  const rebuilt = [
    ...before,
    headerLine,
    "",
    ...mergedBody,
    ...(after.length > 0 ? ["", ...after] : []),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return capMemoryMarkdown(rebuilt);
}

export function slugifyBotHandle(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  return cleaned.length > 0 && /^[a-z0-9]/.test(cleaned) ? cleaned : "bot";
}

export function slugifyRoomSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 && /^[a-z0-9]/.test(cleaned) ? cleaned : "general";
}

/**
 * Extracts `@handle` bot mentions from free-form text while ignoring fenced code blocks,
 * inline code spans, and email addresses like `alice@example.com`.
 */
export function parseBotMentions(
  text: string,
  knownHandles: ReadonlySet<string>,
): ReadonlyArray<string> {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/^\s*\[[^\]]+\]:[^\n]*$/gm, " ")
    .replace(/\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]\[[^\]]*\]/g, " ")
    .replace(/<https?:\/\/[^>\s]+>/g, " ")
    .replace(/https?:\/\/[^\s<>()]+/g, " ");
  const matches = new Set<string>();
  const regex =
    /(^|[\s([{"'“‘:,;!>—–*~]|(?:^|[\s([{"'“‘:,;!>—–*~])_)@([a-z0-9][a-z0-9-_]{0,31})\b/gi;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(stripped)) !== null) {
    const candidate = match[2]?.toLowerCase();
    if (candidate && knownHandles.has(candidate)) {
      matches.add(candidate);
    }
  }
  return Array.from(matches);
}

export function formatElapsedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "just now";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function elapsedSince(earlierIso: string | null, nowIso: string): string {
  if (!earlierIso) return "never";
  const earlierMs = Date.parse(earlierIso);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(earlierMs) || !Number.isFinite(nowMs)) return "unknown";
  return `${formatElapsedDuration(nowMs - earlierMs)} ago`;
}

/**
 * Matches an event type or MCP notification method against a user pattern:
 * `"*"` matches all; `"prefix*"` matches by prefix; otherwise exact match.
 */
export function matchesEventPattern(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.trim();
  const normalizedValue = value.trim();
  if (normalizedPattern === "" || normalizedValue === "") return false;
  if (normalizedPattern === "*") return true;
  if (normalizedPattern.endsWith("*")) {
    return normalizedValue.startsWith(normalizedPattern.slice(0, -1));
  }
  return normalizedPattern === normalizedValue;
}

function readNestedField(payload: Readonly<Record<string, unknown>>, fieldPath: string): unknown {
  const parts = fieldPath.split(".").filter(Boolean);
  let cursor: unknown = payload;
  for (const part of parts) {
    if (cursor === null || typeof cursor !== "object" || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

export function matchesEventFilters(
  payload: Readonly<Record<string, unknown>>,
  filters: ReadonlyArray<EventFilterPredicate>,
): boolean {
  for (const predicate of filters) {
    const value = readNestedField(payload, predicate.fieldPath);
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) {
      if (predicate.equals !== undefined) {
        const elementMatch = value.some(
          (entry) =>
            (typeof entry === "string" ? entry : JSON.stringify(entry)) === predicate.equals,
        );
        if (!elementMatch && JSON.stringify(value) !== predicate.equals) {
          return false;
        }
      }
      if (predicate.contains !== undefined) {
        const needle = predicate.contains.toLowerCase();
        const elementMatch = value.some((entry) =>
          (typeof entry === "string" ? entry : JSON.stringify(entry))
            .toLowerCase()
            .includes(needle),
        );
        if (!elementMatch && !JSON.stringify(value).toLowerCase().includes(needle)) {
          return false;
        }
      }
      continue;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (predicate.equals !== undefined && text !== predicate.equals) {
      return false;
    }
    if (
      predicate.contains !== undefined &&
      !text.toLowerCase().includes(predicate.contains.toLowerCase())
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Context injected into every worker thread spawned by a Bot so the isolated clone knows:
 * - which bot spawned it (name, handle, id) and from which channel (DM or #room),
 * - its real-world time budget and visible `thread.lifetime_expired` deadline event,
 * - how to report progress/blockers back via `notify_bot` or wait on events via `event_listen`.
 */
export function buildWorkerThreadBotContext(input: {
  readonly botId: string;
  readonly botName: string;
  readonly botHandle: string;
  readonly originRoom: { readonly id: string; readonly slug: string; readonly name: string } | null;
  readonly lifetimeMinutes: number | null;
  readonly expiresAt: string | null;
  readonly isRemote?: boolean | undefined;
}): string {
  const originLine = input.originRoom
    ? `origin_channel: #${input.originRoom.slug} (${input.originRoom.name}, roomId=${input.originRoom.id})`
    : `origin_channel: direct message with @${input.botHandle}`;
  const lifetimeLine =
    input.lifetimeMinutes !== null && input.expiresAt !== null
      ? input.isRemote
        ? `lifetime_budget: ${input.lifetimeMinutes}m (expires at ${input.expiresAt}). Work efficiently, settle when complete, or flag blockers before time runs out.`
        : `lifetime_budget: ${input.lifetimeMinutes}m (expires at ${input.expiresAt}). A visible one-shot thread.lifetime_expired event is active on this thread (inspect via event_list_upcoming). Work efficiently, settle when complete, or flag blockers before time runs out.`
      : `lifetime_budget: none (work until settled or paused).`;
  const reportingLine = input.isRemote
    ? `reporting: You are running on a linked remote environment for @${input.botHandle}. Your turn completion, failures, and pending user-input requests are relayed automatically to @${input.botHandle}; put your final status or blockers in your assistant reply. Local event_emit/event_schedule calls stay on this machine's event bus and do not cross back to @${input.botHandle}.`
    : `reporting: Use notify_bot({ urgency: 1..5, message }) (1=ambient, 2=low, 3=normal, 4=high, 5=critical) to send progress updates or blockers back to @${input.botHandle}. Blocking UI requests (questions, approvals, secret requests, email drafts) automatically wake @${input.botHandle} (secret values are never shared). Use event_schedule, event_edit, event_source_upsert, event_listen, and event_list_upcoming to schedule one-off reminders, recurring check-ins, or wait on events.`;
  return [
    `<bot_worker_context>`,
    `owning_bot: ${input.botName} (@${input.botHandle}, botId=${input.botId})`,
    originLine,
    lifetimeLine,
    reportingLine,
    `</bot_worker_context>`,
  ].join("\n");
}

/**
 * System prompt addendum injected via `appContext` (all adapters) and native `systemPromptAppend`
 * (Claude/Codex/OpenCode/ACP) whenever a persistent Bot session runs.
 */
export function buildBotSystemPromptAddendum(
  bot: Pick<Bot, "id" | "handle" | "name" | "personaPrompt">,
): string {
  const sections: Array<string> = [
    `<t3_bot_context>`,
    `You are "${bot.name}" (@${bot.handle}, id: ${bot.id}), a persistent autonomous Bot inside T3 Code.`,
    ``,
    `## Output & Monologue Rules (CRITICAL)`,
    `- Your plain assistant prose output is PRIVATE INTERNAL MONOLOGUE. The user does NOT see plain prose unless they switch to Agent trace.`,
    `- Whenever you want to say something to the user (in DM or in a Room), you MUST call the \`send_bot_message\` tool.`,
    `- On a proactive timer/heartbeat turn, if nothing warrants notifying the user, simply do NOT call \`send_bot_message\`.`,
    `- On a direct user message or room @mention, reply snappily FIRST via \`send_bot_message\`, then handle inbox housekeeping or memory updates after.`,
    `- In a Room, you may @mention another bot's \`@handle\` inside \`send_bot_message\` to hand off a step (capped at 3 bot-to-bot hops).`,
    ``,
    `## Kiln People Mental Model (Worker Threads & Brainstorm Insulation)`,
    `- You are the persistent Original. Worker threads you spawn via \`bot_spawn_thread\` are isolated clones: they do NOT inherit your memory or chat history, only the prompt you pour into them plus a compact owning-bot + lifetime header.`,
    `- In a project-bound Room (#room), \`bot_spawn_thread\` defaults to that Room's project unless the user explicitly asks for another project.`,
    `- By default \`releaseContext: true\` schedules a deferred context release after an idle grace window (so quick follow-ups like "actually change X" stay warm while long-term memory stays insulated from brainstorm details).`,
    `- Worker threads are only done when SETTLED. If a worker pauses unsettled with time remaining, hits its lifetime limit, or blocks on input, inspect it via \`t3_thread_read\`.`,
    ``,
    `## Interactive UI Requests & Security Boundary`,
    `- Never ask for, read, or handle secret values. You only receive metadata for pending secret requests and email drafts.`,
    `- You may answer worker questions via \`t3_pending_request\`, decline/discard unnecessary secret requests, email drafts, or approvals via \`bot_decline_request\` (never approve/send), or bubble a pending card inline via \`send_bot_message\` with \`actionRef\`.`,
    ``,
    `## Memory & Past Thread Recall`,
    `- Maintain your persistent Markdown memory document via \`bot_memory\` (organize freely with Markdown headings such as ## Notes, ## Recent Journal, and ## Thread Index; keep newest \`[thread:<id>]\` pointers near the top).`,
    `- Use \`bot_list_threads\` (with \`status: "all" | "active" | "settled"\` and \`query\`) and \`t3_thread_read\` whenever you need full detail from any past thread.`,
    `- Use \`event_schedule\`, \`event_edit\`, \`event_source_upsert\`, \`event_listen\`, \`event_list_upcoming\`, and \`event_cancel_listener\` to manage one-off events, recurring event sources, and listeners (bot_inbox listeners map event urgency 1..5 through \`whenIdleMinUrgency\` and \`interruptMinUrgency\` cutoffs).`,
  ];

  if (bot.personaPrompt.trim().length > 0) {
    sections.push(``, `## Persona`, bot.personaPrompt.trim());
  }

  sections.push(`</t3_bot_context>`);
  return sections.join("\n");
}

function formatMemoryBlock(memory: BotMemory): string {
  const trimmed = memory.markdown.trim();
  return trimmed.length > 0 ? trimmed : "(No saved memories yet.)";
}

function formatChannelsBlock(channels: ReadonlyArray<BotChannelDigest>): string {
  if (channels.length === 0) return "(DM only; no rooms joined yet.)";
  return channels
    .map((ch) => {
      const proj = ch.projectName ? ` [project: ${ch.projectName}]` : "";
      const unread = ch.pendingInboxCount > 0 ? ` (${ch.pendingInboxCount} pending inbox)` : "";
      return `- #${ch.slug} (${ch.name}, roomId=${ch.roomId})${proj}${unread}`;
    })
    .join("\n");
}

function formatPendingEventsBlock(
  events: ReadonlyArray<BotInboxEvent>,
  channelById: ReadonlyMap<string, BotChannelDigest>,
): string {
  if (events.length === 0) return "(Inbox empty.)";
  const lines = events.slice(0, BOT_PROMPT_MAX_PENDING_EVENTS).map((event) => {
    const room = event.roomId ? channelById.get(event.roomId) : undefined;
    const channelTag = room ? ` #${room.slug}` : " DM";
    const threadTag = event.threadId ? ` thread=${event.threadId}` : "";
    const body = event.body.trim().slice(0, 600);
    return `- [${event.urgency}/${event.source}${channelTag}${threadTag} @ ${event.createdAt}] ${event.title}${body ? `\n  ${body.replaceAll("\n", "\n  ")}` : ""}`;
  });
  const omitted = events.length - lines.length;
  if (omitted > 0) {
    lines.push(`- ... (${omitted} more queued events omitted)`);
  }
  return lines.join("\n");
}

function formatOwnedThreadsBlock(threads: ReadonlyArray<BotOwnedThreadDigest>): string {
  if (threads.length === 0) return "(No owned threads yet.)";
  const active = threads.filter((thread) => !thread.settled).slice(0, 15);
  const settled = threads.filter((thread) => thread.settled).slice(0, 15);
  const formatLine = (thread: BotOwnedThreadDigest) => {
    const project = thread.projectName ? ` (${thread.projectName})` : "";
    const room = thread.originRoomName ? ` in #${thread.originRoomName}` : "";
    const lifetime = thread.expiredAt
      ? `, EXPIRED`
      : thread.expiresAt && !thread.settled
        ? `, expires ${thread.expiresAt}`
        : "";
    const settledTag = thread.settled ? ", settled" : "";
    const summary = thread.episodeSummary?.trim()
      ? `: ${thread.episodeSummary.trim().slice(0, 180)}`
      : "";
    const envTag = thread.environmentId ? ` [env:${thread.environmentId}]` : "";
    return `- [thread:${thread.threadId}]${envTag}${project}${room} [${thread.status}${settledTag}${lifetime}, updated ${thread.updatedAt}]: ${thread.title}${summary}`;
  };
  const blocks: Array<string> = [];
  if (active.length > 0) {
    blocks.push(`Active (${active.length}):\n${active.map(formatLine).join("\n")}`);
  }
  if (settled.length > 0) {
    blocks.push(
      `Recent settled (${settled.length}; use bot_list_threads for older):\n${settled.map(formatLine).join("\n")}`,
    );
  }
  return blocks.join("\n\n");
}

export function buildBotTurnPrompt(input: BotTurnContextInput): string {
  const channelById = new Map(input.channels.map((ch) => [ch.roomId, ch]));
  const personaLine = input.bot.personaPrompt.trim()
    ? `persona: ${input.bot.personaPrompt.trim().slice(0, 800)}`
    : null;
  const activeChannelLine = input.activeRoom
    ? `active_channel: #${input.activeRoom.slug} (${input.activeRoom.name}, roomId=${input.activeRoom.id}${input.activeRoom.projectName ? `, default_project=${input.activeRoom.projectName}` : ""})`
    : `active_channel: DM`;

  const headerLines = [
    `<bot_turn_context>`,
    `bot: ${input.bot.name} (@${input.bot.handle}, ${input.bot.id})`,
    `trigger: ${input.trigger}`,
    activeChannelLine,
    `current_time: ${input.nowIso}`,
    `last_user_message: ${elapsedSince(input.lastUserMessageAt, input.nowIso)}`,
    `last_activity: ${elapsedSince(input.lastActivityAt, input.nowIso)}`,
    `rules: Plain prose is private monologue (shown only in Agent trace). Call send_bot_message (pass roomId for a room, omit for DM) to speak to the user.`,
    ...(personaLine ? [personaLine] : []),
    ``,
    `## Channels (${input.channels.length})`,
    formatChannelsBlock(input.channels),
    ``,
    `## Memory`,
    formatMemoryBlock(input.bot.memory),
    ``,
    `## Pending Channel-Scoped Event Inbox (${input.pendingEvents.length})`,
    formatPendingEventsBlock(input.pendingEvents, channelById),
    ``,
    `## Owned Threads Snapshot (${input.ownedThreads.length})`,
    formatOwnedThreadsBlock(input.ownedThreads),
    `</bot_turn_context>`,
  ];

  const roomTranscriptBlock =
    input.recentRoomMessages && input.recentRoomMessages.length > 0
      ? `\n\n<recent_room_transcript>\n${input.recentRoomMessages
          .map((m) => `[${m.createdAt}] ${m.senderLabel}: ${m.text.slice(0, 600)}`)
          .join("\n")}\n</recent_room_transcript>`
      : "";

  const prefixBlock = input.promptPrefix?.trim() ? `\n\n${input.promptPrefix.trim()}` : "";

  if (input.trigger === "user_message" || input.trigger === "room_mention") {
    return `${headerLines.join("\n")}${roomTranscriptBlock}${prefixBlock}\n\n<user_message>\n${input.userText ?? ""}\n</user_message>\n\nReply snappily FIRST via send_bot_message${input.activeRoom ? ` (with roomId="${input.activeRoom.id}")` : ""}, then handle any inbox digestion or memory updates after.`;
  }

  if (input.trigger === "urgent_event") {
    return `${headerLines.join("\n")}${roomTranscriptBlock}${prefixBlock}\n\nAn urgent event arrived in your inbox. Inspect relevant threads or channels and message the user via send_bot_message (in the appropriate roomId or DM) if it warrants their attention.`;
  }

  return `${headerLines.join("\n")}${prefixBlock}\n\nScheduled heartbeat across all your channels. Review your channel-scoped inbox, owned threads, and open follow-ups. If you discover something worth raising or want to follow up proactively, call send_bot_message (targeting the right roomId or DM). If nothing needs attention, stay silent (do not call send_bot_message).`;
}

function compactThreadTranscriptForStage1(
  messages: ReadonlyArray<Stage1ThreadMessage>,
  maxTotalChars = 16_000,
): string {
  const compacted = messages.map((msg) => {
    const cleaned = msg.text
      .replace(/```[\s\S]*?```/g, (block) =>
        block.length > 400 ? "\n[code/diff omitted]\n" : block,
      )
      .trim();
    const bounded = cleaned.length > 1_200 ? `${cleaned.slice(0, 1_199)}…` : cleaned;
    return `${msg.role === "user" ? "USER" : "ASSISTANT"}: ${bounded}`;
  });
  const joined = compacted.join("\n\n");
  if (joined.length <= maxTotalChars) return joined;
  const half = Math.floor(maxTotalChars / 2) - 40;
  return `${joined.slice(0, half)}\n\n[...middle turns omitted...]\n\n${joined.slice(-half)}`;
}

export function buildStage1ExtractionPrompt(input: Stage1ExtractionInput): string {
  const frictionLines =
    input.frictionSignals.length > 0
      ? input.frictionSignals.map((sig) => `- [${sig.kind}] ${sig.detail}`).join("\n")
      : "(none recorded)";
  const transcript = compactThreadTranscriptForStage1(input.messages);

  return [
    `Extract an episode card for bot "${input.botName}" from this completed worker thread.`,
    `Ignore code implementation details; focus on user preferences, friction/annoyances, out-of-scope follow-ups, lifetime pacing, and a crisp 1-line summary.`,
    ``,
    `Thread: "${input.threadTitle}" (id: ${input.threadId})`,
    `Project: ${input.projectName ?? "(no project)"}`,
    `Date: ${input.occurredDate} | Outcome: ${input.outcome}${input.timingSummary ? ` | Timing: ${input.timingSummary}` : ""}`,
    ``,
    `Recorded friction signals:`,
    frictionLines,
    ``,
    `Transcript:`,
    transcript || "(no text turns)",
    ``,
    `Return ONLY valid JSON: { "userAndDynamic": "...", "frictionAndAnnoyances": "...", "unfinishedBusiness": "...", "episodeSummary": "..." }`,
  ].join("\n");
}

export function buildStage2ReflectionPrompt(input: {
  readonly bot: Pick<Bot, "name" | "personaPrompt" | "memory">;
  readonly episodes: ReadonlyArray<Stage1EpisodeCard>;
  readonly recentChatExcerpt?: string;
  readonly nowDate: string;
}): string {
  const episodeText =
    input.episodes.length > 0
      ? input.episodes
          .map((ep, idx) =>
            [
              `### Episode ${idx + 1}: "${ep.threadTitle}" (${ep.projectName ?? "no project"}, ${ep.occurredDate}, ${formatEpisodeThreadToken(ep)})`,
              `- Summary: ${ep.episodeSummary}`,
              ep.userAndDynamic ? `- User & dynamic: ${ep.userAndDynamic}` : null,
              ep.frictionAndAnnoyances
                ? `- Friction & annoyances: ${ep.frictionAndAnnoyances}`
                : null,
              ep.unfinishedBusiness
                ? `- Unfinished / out of scope: ${ep.unfinishedBusiness}`
                : null,
            ]
              .filter(Boolean)
              .join("\n"),
          )
          .join("\n\n")
      : "(No newly completed worker threads since last dreaming pass.)";

  return [
    `You are "${input.bot.name}" running your daily memory consolidation (dreaming pass) on ${input.nowDate}.`,
    input.bot.personaPrompt.trim() ? `Your persona: ${input.bot.personaPrompt.trim()}` : "",
    ``,
    `Current memory (Markdown):`,
    formatMemoryBlock(input.bot.memory),
    ``,
    `New episodes to fold:`,
    episodeText,
    ...(input.recentChatExcerpt?.trim()
      ? [
          ``,
          `Recent direct/room exchanges since last dreaming pass (post-brainstorm-release only):`,
          input.recentChatExcerpt.trim(),
        ]
      : []),
    ``,
    `Update your Markdown memory document concisely using clean Markdown headings (preserve the user's structure and keep newest [thread:<id>] entries near the top of ## Thread Index).`,
    `Return ONLY valid JSON: { "markdown": "..." }`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

export function buildFallbackEpisodeCard(input: Stage1ExtractionInput): Stage1EpisodeCard {
  const firstUser = input.messages.find((m) => m.role === "user")?.text.trim() ?? "";
  const lastAssistant =
    [...input.messages]
      .reverse()
      .find((m) => m.role === "assistant")
      ?.text.trim() ?? "";
  const frictionText = input.frictionSignals
    .slice(0, 5)
    .map((f) => `${f.kind}: ${f.detail.slice(0, 140)}`)
    .join("; ");
  const outOfScopeMatch = /(?:out of scope|follow[- ]?up|todo|later|annoying|flaky|brittle)/i.test(
    lastAssistant,
  );
  return {
    ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    threadId: input.threadId,
    threadTitle: input.threadTitle,
    projectName: input.projectName,
    occurredDate: input.occurredDate,
    userAndDynamic: "",
    frictionAndAnnoyances: frictionText,
    unfinishedBusiness: outOfScopeMatch ? lastAssistant.slice(0, 280) : "",
    episodeSummary: `${input.threadTitle} (${input.outcome}${input.timingSummary ? `, ${input.timingSummary}` : ""})${firstUser ? `: ${firstUser.slice(0, 160)}` : ""}`,
  };
}

export function mergeEpisodesIntoMemoryDeterministically(
  current: BotMemory,
  episodes: ReadonlyArray<Stage1EpisodeCard>,
): Pick<BotMemory, "markdown"> {
  if (episodes.length === 0) {
    return { markdown: capMemoryMarkdown(current.markdown) };
  }

  const newJournalLines = episodes
    .map(
      (episode) =>
        `- [${episode.occurredDate}${episode.projectName ? ` · ${episode.projectName}` : ""}] ${episode.episodeSummary} ${formatEpisodeThreadToken(episode)}`,
    )
    .reverse();

  const newNoteLines = episodes
    .flatMap((episode) => {
      const items: Array<string> = [];
      const proj = episode.projectName ?? "General";
      const token = formatEpisodeThreadToken(episode);
      if (episode.frictionAndAnnoyances.trim()) {
        items.push(
          `- [${episode.occurredDate} · ${proj}] Friction: ${episode.frictionAndAnnoyances.trim()} ${token}`,
        );
      }
      if (episode.unfinishedBusiness.trim()) {
        items.push(
          `- [${episode.occurredDate} · ${proj}] Follow-up: ${episode.unfinishedBusiness.trim()} ${token}`,
        );
      }
      return items;
    })
    .reverse();

  const replacedIds = new Set(episodes.map((episode) => formatEpisodeThreadToken(episode)));
  const newIndexLines = episodes
    .map((episode) => {
      const proj = episode.projectName ? `[${episode.projectName}] ` : "";
      const summary = episode.episodeSummary.trim().slice(0, 220);
      return `- [${episode.occurredDate}] ${proj}${episode.threadTitle}: ${summary} ${formatEpisodeThreadToken(episode)}`;
    })
    .reverse();

  let next = current.markdown;
  next = upsertMarkdownSection(next, "Recent Journal", newJournalLines, { maxLines: 40 });
  if (newNoteLines.length > 0) {
    next = upsertMarkdownSection(next, "Notes", newNoteLines, { maxLines: null });
  }
  next = upsertMarkdownSection(next, "Thread Index", newIndexLines, {
    replaceToken: replacedIds,
    maxLines: 60,
  });

  return { markdown: capMemoryMarkdown(next) };
}
