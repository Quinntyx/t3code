import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  Bot,
  BotAccentColor,
  BotCategory,
  BotChatMessage,
  BotNotificationUrgency,
  BotRoom,
  BotThreadLifetime,
  EventListenerAction,
  EventSource,
  ModelSelection,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { PROJECT_ICON_COLORS } from "../../projectIconColors";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function unwrapBotCommandResult<A, E>(
  result: AtomCommandResult<A, E>,
  errorTitle: string,
  resolve: MessageResolver = m,
): A | null {
  if (result._tag === "Success") return result.value;
  if (!isAtomCommandInterrupted(result)) {
    const cause = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: errorTitle,
        description:
          cause instanceof Error
            ? (thrownErrorMessage(cause, resolve) ?? cause.message)
            : String(cause),
      }),
    );
  }
  return null;
}

export const BOT_ACCENT_COLORS = PROJECT_ICON_COLORS;

const ACCENT_BY_VALUE = new Map(PROJECT_ICON_COLORS.map((entry) => [entry.value, entry]));

const MENTION_PILL_BY_COLOR: Record<BotAccentColor, string> = {
  gray: "bg-gray-500/15 text-gray-700 hover:bg-gray-500/25 dark:text-gray-300",
  red: "bg-red-500/15 text-red-700 hover:bg-red-500/25 dark:text-red-300",
  orange: "bg-orange-500/15 text-orange-700 hover:bg-orange-500/25 dark:text-orange-300",
  amber: "bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300",
  yellow: "bg-yellow-500/15 text-yellow-700 hover:bg-yellow-500/25 dark:text-yellow-300",
  lime: "bg-lime-500/15 text-lime-700 hover:bg-lime-500/25 dark:text-lime-300",
  green: "bg-green-500/15 text-green-700 hover:bg-green-500/25 dark:text-green-300",
  emerald: "bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300",
  teal: "bg-teal-500/15 text-teal-700 hover:bg-teal-500/25 dark:text-teal-300",
  cyan: "bg-cyan-500/15 text-cyan-700 hover:bg-cyan-500/25 dark:text-cyan-300",
  sky: "bg-sky-500/15 text-sky-700 hover:bg-sky-500/25 dark:text-sky-300",
  blue: "bg-blue-500/15 text-blue-700 hover:bg-blue-500/25 dark:text-blue-300",
  indigo: "bg-indigo-500/15 text-indigo-700 hover:bg-indigo-500/25 dark:text-indigo-300",
  violet: "bg-violet-500/15 text-violet-700 hover:bg-violet-500/25 dark:text-violet-300",
  purple: "bg-purple-500/15 text-purple-700 hover:bg-purple-500/25 dark:text-purple-300",
  fuchsia: "bg-fuchsia-500/15 text-fuchsia-700 hover:bg-fuchsia-500/25 dark:text-fuchsia-300",
  pink: "bg-pink-500/15 text-pink-700 hover:bg-pink-500/25 dark:text-pink-300",
  rose: "bg-rose-500/15 text-rose-700 hover:bg-rose-500/25 dark:text-rose-300",
};

const BANNER_BY_COLOR: Record<BotAccentColor, string> = {
  gray: "bg-linear-to-r from-gray-500/25 via-gray-500/10 to-transparent",
  red: "bg-linear-to-r from-red-500/25 via-red-500/10 to-transparent",
  orange: "bg-linear-to-r from-orange-500/25 via-orange-500/10 to-transparent",
  amber: "bg-linear-to-r from-amber-500/25 via-amber-500/10 to-transparent",
  yellow: "bg-linear-to-r from-yellow-500/25 via-yellow-500/10 to-transparent",
  lime: "bg-linear-to-r from-lime-500/25 via-lime-500/10 to-transparent",
  green: "bg-linear-to-r from-green-500/25 via-green-500/10 to-transparent",
  emerald: "bg-linear-to-r from-emerald-500/25 via-emerald-500/10 to-transparent",
  teal: "bg-linear-to-r from-teal-500/25 via-teal-500/10 to-transparent",
  cyan: "bg-linear-to-r from-cyan-500/25 via-cyan-500/10 to-transparent",
  sky: "bg-linear-to-r from-sky-500/25 via-sky-500/10 to-transparent",
  blue: "bg-linear-to-r from-blue-500/25 via-blue-500/10 to-transparent",
  indigo: "bg-linear-to-r from-indigo-500/25 via-indigo-500/10 to-transparent",
  violet: "bg-linear-to-r from-violet-500/25 via-violet-500/10 to-transparent",
  purple: "bg-linear-to-r from-purple-500/25 via-purple-500/10 to-transparent",
  fuchsia: "bg-linear-to-r from-fuchsia-500/25 via-fuchsia-500/10 to-transparent",
  pink: "bg-linear-to-r from-pink-500/25 via-pink-500/10 to-transparent",
  rose: "bg-linear-to-r from-rose-500/25 via-rose-500/10 to-transparent",
};

export function botAccentClasses(color: BotAccentColor) {
  const entry = ACCENT_BY_VALUE.get(color) ?? PROJECT_ICON_COLORS[0]!;
  return {
    dot: entry.swatchClassName,
    text: entry.className,
    badge: `border-border/80 bg-muted/40 ${entry.className}`,
    mentionPill: MENTION_PILL_BY_COLOR[color] ?? MENTION_PILL_BY_COLOR.gray,
    banner: BANNER_BY_COLOR[color] ?? BANNER_BY_COLOR.gray,
  };
}

const MENTION_BOUNDARY = /[\s([{>.,!?:;"'*~_-]/;
const HANDLE_CHARS = /[A-Za-z0-9_-]/;
const BOT_MENTION_URL_PREFIX = "t3-context://v1/bot-mention/";

/** Find the closing index (exclusive) of a CommonMark backtick code span starting at `start`. */
function findInlineCodeSpanEnd(text: string, start: number): number | null {
  let runLen = 0;
  while (start + runLen < text.length && text[start + runLen] === "`") runLen += 1;
  let cursor = start + runLen;
  while (cursor < text.length) {
    if (text[cursor] === "`") {
      let closeLen = 0;
      while (cursor + closeLen < text.length && text[cursor + closeLen] === "`") closeLen += 1;
      if (closeLen === runLen) return cursor + closeLen;
      cursor += closeLen;
      continue;
    }
    cursor += 1;
  }
  return null;
}

/** Find the closing index (exclusive) of a Markdown link `[label](dest)` starting at `[` (`start`). */
function findMarkdownLinkEnd(text: string, start: number): number | null {
  if (text[start] !== "[") return null;
  let cursor = start + 1;
  let bracketDepth = 1;
  while (cursor < text.length && bracketDepth > 0) {
    const ch = text[cursor]!;
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findInlineCodeSpanEnd(text, cursor);
      if (codeEnd !== null) {
        cursor = codeEnd;
        continue;
      }
      while (cursor < text.length && text[cursor] === "`") cursor += 1;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    cursor += 1;
  }
  if (bracketDepth !== 0 || text[cursor] !== "(") return null;
  let parenDepth = 0;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) return cursor + 1;
    }
    cursor += 1;
  }
  return null;
}

/**
 * Rewrites known `@handle` mentions into `t3-context://v1/bot-mention/...` markdown links,
 * leaving code fences, single/multi-backtick and multiline code spans, markdown links (both labels
 * and destinations), and emails untouched.
 */
export function injectBotMentionLinks(
  text: string,
  botsByHandle: ReadonlyMap<string, Pick<Bot, "handle">>,
): string {
  if (botsByHandle.size === 0 || !text.includes("@")) return text;
  let out = "";
  let index = 0;
  let atLineStart = true;
  let prevLineBlankOrIndentedCode = true;
  let fenceChar = "";
  let fenceLen = 0;

  while (index < text.length) {
    if (atLineStart) {
      const lineEnd = text.indexOf("\n", index);
      const line = lineEnd === -1 ? text.slice(index) : text.slice(index, lineEnd);
      const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceChar !== "") {
        // Inside a fenced block: emit entire line verbatim; close only on matching fence.
        if (
          fenceMatch &&
          fenceMatch[1]![0] === fenceChar &&
          fenceMatch[1]!.length >= fenceLen &&
          fenceMatch[2]!.trim() === ""
        ) {
          fenceChar = "";
          fenceLen = 0;
        }
        out += lineEnd === -1 ? line : `${line}\n`;
        index = lineEnd === -1 ? text.length : lineEnd + 1;
        atLineStart = true;
        prevLineBlankOrIndentedCode = true;
        continue;
      }
      if (fenceMatch && !(fenceMatch[1]![0] === "`" && fenceMatch[2]!.includes("`"))) {
        fenceChar = fenceMatch[1]![0]!;
        fenceLen = fenceMatch[1]!.length;
        out += lineEnd === -1 ? line : `${line}\n`;
        index = lineEnd === -1 ? text.length : lineEnd + 1;
        atLineStart = true;
        prevLineBlankOrIndentedCode = false;
        continue;
      }
      // CommonMark indented code block (4 spaces or a tab after a blank line / start of block).
      if (prevLineBlankOrIndentedCode && /^(?: {4}|\t)/.test(line)) {
        out += lineEnd === -1 ? line : `${line}\n`;
        index = lineEnd === -1 ? text.length : lineEnd + 1;
        atLineStart = true;
        prevLineBlankOrIndentedCode = true;
        continue;
      }
      prevLineBlankOrIndentedCode = line.trim().length === 0;
    }

    const char = text[index]!;
    if (char === "\n") {
      out += char;
      index += 1;
      atLineStart = true;
      continue;
    }
    atLineStart = false;

    if (char === "`") {
      const codeEnd = findInlineCodeSpanEnd(text, index);
      if (codeEnd !== null) {
        out += text.slice(index, codeEnd);
        index = codeEnd;
        continue;
      }
      // Unmatched backtick run is literal text in CommonMark.
      while (index < text.length && text[index] === "`") {
        out += "`";
        index += 1;
      }
      continue;
    }

    if (char === "[") {
      const linkEnd = findMarkdownLinkEnd(text, index);
      if (linkEnd !== null) {
        out += text.slice(index, linkEnd);
        index = linkEnd;
        continue;
      }
      out += char;
      index += 1;
      continue;
    }

    if (char !== "@") {
      out += char;
      index += 1;
      continue;
    }

    const previous = index > 0 ? text[index - 1]! : "";
    if (previous !== "" && !MENTION_BOUNDARY.test(previous)) {
      out += char;
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < text.length && HANDLE_CHARS.test(text[end]!)) end += 1;
    const handle = text.slice(index + 1, end);
    const mentioned = handle.length > 0 ? botsByHandle.get(handle.toLowerCase()) : undefined;
    if (!mentioned) {
      out += char;
      index += 1;
      continue;
    }
    out += `[@${mentioned.handle}](${BOT_MENTION_URL_PREFIX}${mentioned.handle})`;
    index = end;
  }

  return out;
}

/** Default listener event-type pattern matching what an event source actually emits. */
export function defaultEventPatternForSource(source: EventSource | null): string {
  if (source === null) return "*";
  const custom = source.config.eventType?.trim();
  if (custom) return custom;
  switch (source.config.kind) {
    case "webhook":
      return "webhook.received";
    case "timer_interval":
      return "timer.interval";
    case "timer_fixed_time":
      return "timer.fixed_time";
    case "mcp_push":
      return "mcp.push.*";
    case "thread":
      return "thread.*";
  }
}

function formatListenerUrgencyLabel(
  urgency: BotNotificationUrgency,
  resolve: MessageResolver = m,
): string {
  switch (urgency) {
    case "silent":
      return resolve(msg("Silent"));
    case "when_idle":
      return resolve(msg("When idle"));
    case "interrupt":
      return resolve(msg("Interrupt"));
  }
}

export function formatListenerActionLabel(
  action: EventListenerAction,
  resolve: MessageResolver = m,
): string {
  switch (action.kind) {
    case "bot_inbox":
      return `${resolve(msg("Wake bot"))} · ${formatListenerUrgencyLabel(action.urgency, resolve)}`;
    case "bot_dream":
      return resolve(msg("Dream memory"));
    case "bot_spawn_thread":
      return resolve(msg("Spawn worker thread"));
    case "room_message":
      return resolve(msg("Posts to channel"));
    case "thread_wake":
      return resolve(msg("Wake thread"));
    case "thread_interrupt":
      return resolve(msg("Interrupt thread"));
  }
}

export type BotPresenceDotKind = "working" | "active" | "reactive" | "attention";

/**
 * Maps bot runtime state to the Discord-style bottom-right avatar presence dot:
 * working (amber), active heartbeat (green), attention (red), or reactive-only (hollow ring).
 */
export function resolveBotPresenceStatus(
  bot: Pick<Bot, "presence" | "hasActiveHeartbeat">,
): BotPresenceDotKind {
  if (bot.presence === "working") return "working";
  if (bot.presence === "needs_attention" || bot.presence === "error") return "attention";
  if (bot.presence === "idle" || bot.hasActiveHeartbeat) return "active";
  return "reactive";
}

const HIDDEN_IN_CHAT_VIEW_KINDS = new Set<BotChatMessage["kind"]>([
  "dream_summary",
  "thread_dispatch",
]);

export function filterVisibleBotMessages(
  messages: ReadonlyArray<BotChatMessage>,
  showMonologue: boolean,
): ReadonlyArray<BotChatMessage> {
  if (showMonologue) return messages;
  return messages.filter(
    (message) => message.visibility === "visible" && !HIDDEN_IN_CHAT_VIEW_KINDS.has(message.kind),
  );
}

export type BotInlineStatusTone = "attention" | "working" | "active" | "idle";

export interface BotInlineStatus {
  readonly label: string;
  readonly tone: BotInlineStatusTone;
}

/**
 * Single-line status used in the bot header and lists. Attention states win over activity,
 * and an expiring thread outranks presence because it needs the user's hand.
 */
export function deriveBotInlineStatus(
  input: {
    readonly bot: Bot;
    readonly expiredThreadCount: number;
    readonly activeListenerCount: number;
  },
  resolve: MessageResolver = m,
): BotInlineStatus {
  const { bot, expiredThreadCount, activeListenerCount } = input;
  if (bot.presence === "error") {
    return { label: resolve(msg("Error")), tone: "attention" };
  }
  if (expiredThreadCount > 0) {
    return {
      label:
        expiredThreadCount === 1
          ? resolve(msg("{count} expired thread", { count: expiredThreadCount }))
          : resolve(msg("{count} expired threads", { count: expiredThreadCount })),
      tone: "attention",
    };
  }
  if (bot.presence === "needs_attention") {
    return { label: resolve(msg("Needs attention")), tone: "attention" };
  }
  if (bot.presence === "working" && bot.activeThreadCount > 0) {
    return {
      label: resolve(msg("Working · {count} active", { count: bot.activeThreadCount })),
      tone: "working",
    };
  }
  if (bot.presence === "working") {
    return { label: resolve(msg("Working")), tone: "working" };
  }
  if (bot.activeThreadCount > 0) {
    return {
      label:
        bot.activeThreadCount === 1
          ? resolve(msg("{count} active thread", { count: bot.activeThreadCount }))
          : resolve(msg("{count} active threads", { count: bot.activeThreadCount })),
      tone: "active",
    };
  }
  if (bot.pendingSilentCount > 0) {
    return {
      label:
        bot.pendingSilentCount === 1
          ? resolve(msg("{count} queued update", { count: bot.pendingSilentCount }))
          : resolve(msg("{count} queued updates", { count: bot.pendingSilentCount })),
      tone: "active",
    };
  }
  if (activeListenerCount > 0) {
    return {
      label:
        activeListenerCount === 1
          ? resolve(msg("{count} active listener", { count: activeListenerCount }))
          : resolve(msg("{count} active listeners", { count: activeListenerCount })),
      tone: "idle",
    };
  }
  return { label: resolve(msg("Idle")), tone: "idle" };
}

export interface BotLifetimeDisplay {
  readonly label: string;
  readonly tone: "active" | "urgent" | "expired" | "settled";
}

/**
 * Parses `useNowMinute()` (`YYYY-MM-DDTHH:mm` UTC without trailing `Z`) as a UTC epoch timestamp
 * so countdowns stay accurate in negative/positive local timezones.
 */
export function parseNowMinuteMs(minuteIso: string): number {
  const normalized = /(?:Z|[+-]\d{2}:\d{2})$/.test(minuteIso) ? minuteIso : `${minuteIso}Z`;
  return Date.parse(normalized);
}

export function formatBotLifetimeDisplay(
  lifetime: BotThreadLifetime | null,
  nowMs: number,
  resolve: MessageResolver = m,
): BotLifetimeDisplay | null {
  if (lifetime === null) return null;
  if (lifetime.settledAt !== null) return null;
  if (lifetime.expiredAt !== null) {
    return { label: resolve(msg("Expired")), tone: "expired" };
  }
  if (lifetime.expiresAt === null) return null;
  const expiresMs = Date.parse(lifetime.expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { label: resolve(msg("Expired")), tone: "expired" };
  }
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const tone = totalMinutes <= 5 ? "urgent" : "active";
  if (totalMinutes < 60) {
    return { label: resolve(msg("{minutes}m left", { minutes: totalMinutes })), tone };
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return {
    label:
      mins > 0
        ? resolve(msg("{hours}h {minutes}m left", { hours, minutes: mins }))
        : resolve(msg("{hours}h left", { hours })),
    tone,
  };
}

export function formatContextReleaseCountdown(
  releaseAfterIso: string | null,
  nowMs: number,
  resolve: MessageResolver = m,
): string | null {
  if (!releaseAfterIso) return null;
  const targetMs = Date.parse(releaseAfterIso);
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return resolve(msg("Fresh context next turn"));
  const mins = Math.max(1, Math.ceil(remainingMs / 60_000));
  return resolve(msg("Context resets in {minutes}m", { minutes: mins }));
}

export interface ActiveMentionQuery {
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

/**
 * Detects an active `@handle` mention being typed immediately before the caret.
 */
export function detectActiveMentionQuery(
  text: string,
  caretIndex: number,
): ActiveMentionQuery | null {
  const safeCaret = Math.max(0, Math.min(caretIndex, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(^|[\s([{-])@([a-zA-Z0-9_-]{0,32})$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  const atOffset = safeCaret - query.length - 1;
  return {
    query: query.toLowerCase(),
    startIndex: atOffset,
    endIndex: safeCaret,
  };
}

export function insertMentionHandle(
  text: string,
  active: ActiveMentionQuery,
  handle: string,
): { readonly nextText: string; readonly nextCaret: number } {
  const inserted = `@${handle} `;
  const nextText = `${text.slice(0, active.startIndex)}${inserted}${text.slice(active.endIndex)}`;
  return {
    nextText,
    nextCaret: active.startIndex + inserted.length,
  };
}

export interface SidebarCategoryGroup {
  readonly category: BotCategory;
  readonly bots: ReadonlyArray<Bot>;
  readonly rooms: ReadonlyArray<BotRoom>;
}

/**
 * Groups bots and rooms into Discord Favorites sidebar categories, applying optional search filtering.
 */
export function groupBotsAndRoomsByCategory(input: {
  readonly categories: ReadonlyArray<BotCategory>;
  readonly bots: ReadonlyArray<Bot>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly searchQuery: string;
}): ReadonlyArray<SidebarCategoryGroup> {
  const q = input.searchQuery.trim().toLowerCase();
  const matchesBot = (bot: Bot) =>
    q.length === 0 ||
    bot.name.toLowerCase().includes(q) ||
    bot.handle.toLowerCase().includes(q) ||
    bot.description.toLowerCase().includes(q);
  const matchesRoom = (room: BotRoom) =>
    q.length === 0 ||
    room.name.toLowerCase().includes(q) ||
    room.slug.toLowerCase().includes(q) ||
    room.description.toLowerCase().includes(q);

  const visibleBots = input.bots.filter((bot) => !bot.archived && matchesBot(bot));
  const visibleRooms = input.rooms.filter((room) => !room.archived && matchesRoom(room));

  const sortedCategories = [...input.categories].toSorted((a, b) => a.position - b.position);
  if (sortedCategories.length === 0) {
    const fallbackGroups: Array<SidebarCategoryGroup> = [];
    if (visibleBots.length > 0) {
      fallbackGroups.push({
        category: {
          id: "cat:dms" as BotCategory["id"],
          name: "DMs",
          position: 0,
          collapsed: false,
          createdAt: "",
          updatedAt: "",
        },
        bots: visibleBots,
        rooms: [],
      });
    }
    if (visibleRooms.length > 0) {
      fallbackGroups.push({
        category: {
          id: "cat:channels" as BotCategory["id"],
          name: "Channels",
          position: 1,
          collapsed: false,
          createdAt: "",
          updatedAt: "",
        },
        bots: [],
        rooms: visibleRooms,
      });
    }
    return fallbackGroups;
  }
  const defaultDmCategoryId =
    sortedCategories.find((c) => c.id === "cat:dms")?.id ?? sortedCategories[0]?.id ?? null;
  const defaultChannelsCategoryId =
    sortedCategories.find((c) => c.id === "cat:channels")?.id ??
    sortedCategories[1]?.id ??
    defaultDmCategoryId;

  const botsByCategory = new Map<string, Array<Bot>>();
  const roomsByCategory = new Map<string, Array<BotRoom>>();
  const knownIds = new Set(sortedCategories.map((c) => c.id));

  for (const bot of visibleBots) {
    const targetId =
      bot.categoryId && knownIds.has(bot.categoryId) ? bot.categoryId : defaultDmCategoryId;
    if (!targetId) continue;
    const list = botsByCategory.get(targetId) ?? [];
    list.push(bot);
    botsByCategory.set(targetId, list);
  }
  for (const room of visibleRooms) {
    const targetId =
      room.categoryId && knownIds.has(room.categoryId)
        ? room.categoryId
        : defaultChannelsCategoryId;
    if (!targetId) continue;
    const list = roomsByCategory.get(targetId) ?? [];
    list.push(room);
    roomsByCategory.set(targetId, list);
  }

  return sortedCategories
    .map((category) => ({
      category,
      bots: botsByCategory.get(category.id) ?? [],
      rooms: roomsByCategory.get(category.id) ?? [],
    }))
    .filter((group) => q.length === 0 || group.bots.length > 0 || group.rooms.length > 0);
}

export function reorderFallbackModels(
  models: ReadonlyArray<ModelSelection>,
  fromIndex: number,
  toIndex: number,
): ReadonlyArray<ModelSelection> {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= models.length ||
    toIndex >= models.length
  ) {
    return models;
  }
  const next = [...models];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}
