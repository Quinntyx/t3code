import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BotMessageId,
  EVENT_LISTENER_NAME_MAX_CHARS,
  type Bot,
  type BotAccentColor,
  type BotAccentColorName,
  type BotCategory,
  type BotChatMessage,
  type BotNotificationUrgency,
  type BotRoom,
  type BotThreadLifetime,
  type EventListenerAction,
  type EventSource,
  type EventUrgency,
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type StreamEvent,
  resolveBotWakeBehavior,
} from "@t3tools/contracts";
import { botSentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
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

const ACCENT_BY_VALUE = new Map<string, (typeof PROJECT_ICON_COLORS)[number]>(
  PROJECT_ICON_COLORS.map((entry) => [entry.value, entry]),
);

const HEX_BY_COLOR_NAME: Record<BotAccentColorName, string> = {
  gray: "#71717a",
  red: "#ef4444",
  orange: "#f97316",
  amber: "#f59e0b",
  yellow: "#eab308",
  lime: "#84cc16",
  green: "#22c55e",
  emerald: "#10b981",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  sky: "#0ea5e9",
  blue: "#3b82f6",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  purple: "#a855f7",
  fuchsia: "#d946ef",
  pink: "#ec4899",
  rose: "#f43f5e",
};

export function resolveBotAccentHex(color: BotAccentColor): string {
  if (color.startsWith("#") && /^#[0-9a-fA-F]{6}$/.test(color)) {
    return color.toLowerCase();
  }
  return HEX_BY_COLOR_NAME[color as BotAccentColorName] ?? HEX_BY_COLOR_NAME.sky;
}

function hexToRgbTuple(hex: string): readonly [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const numeric = Number.parseInt(clean, 16);
  if (!Number.isFinite(numeric)) return [14, 165, 233];
  return [(numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255];
}

const TEXT_HEX_BY_COLOR_NAME: Record<
  BotAccentColorName,
  { readonly light: string; readonly dark: string }
> = {
  gray: { light: "#3f3f46", dark: "#a1a1aa" },
  red: { light: "#b91c1c", dark: "#f87171" },
  orange: { light: "#c2410c", dark: "#fb923c" },
  amber: { light: "#a16207", dark: "#fbbf24" },
  yellow: { light: "#854d0e", dark: "#facc15" },
  lime: { light: "#4d7c0f", dark: "#a3e635" },
  green: { light: "#15803d", dark: "#4ade80" },
  emerald: { light: "#047857", dark: "#34d399" },
  teal: { light: "#0f766e", dark: "#2dd4bf" },
  cyan: { light: "#0e7490", dark: "#22d3ee" },
  sky: { light: "#0369a1", dark: "#38bdf8" },
  blue: { light: "#1d4ed8", dark: "#60a5fa" },
  indigo: { light: "#4338ca", dark: "#818cf8" },
  violet: { light: "#6d28d9", dark: "#a78bfa" },
  purple: { light: "#7e22ce", dark: "#c084fc" },
  fuchsia: { light: "#a21caf", dark: "#e879f9" },
  pink: { light: "#be185d", dark: "#f472b6" },
  rose: { light: "#be123c", dark: "#fb7185" },
};

export function botAccentInlineStyles(color: BotAccentColor) {
  const hex = resolveBotAccentHex(color);
  const [r, g, b] = hexToRgbTuple(hex);
  const rgba = (alpha: number) => `rgba(${r}, ${g}, ${b}, ${alpha})`;
  const textHex = TEXT_HEX_BY_COLOR_NAME[color as BotAccentColorName];
  return {
    hex,
    dotStyle: { backgroundColor: hex },
    // Named accents darken in light mode so names stay legible; custom hexes keep their own color.
    textStyle: {
      color: textHex ? `light-dark(${textHex.light}, ${textHex.dark})` : hex,
    },
    bannerSolidStyle: {
      backgroundImage: `linear-gradient(135deg, ${rgba(0.62)} 0%, ${rgba(0.36)} 55%, ${rgba(0.18)} 100%)`,
    },
    cardSurfaceStyle: {
      backgroundImage: `linear-gradient(180deg, ${rgba(0.16)} 0%, ${rgba(0.06)} 45%, transparent 100%)`,
    },
    mentionPillStyle: {
      backgroundColor: rgba(0.18),
      color: textHex ? `light-dark(${textHex.light}, ${textHex.dark})` : hex,
    },
  };
}

const MENTION_PILL_BY_COLOR: Record<BotAccentColorName, string> = {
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

const BANNER_BY_COLOR: Record<BotAccentColorName, string> = {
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

const CARD_SURFACE_BY_COLOR: Record<BotAccentColorName, string> = {
  gray: "bg-linear-to-b from-gray-500/12 via-gray-500/6 to-popover",
  red: "bg-linear-to-b from-red-500/14 via-red-500/6 to-popover",
  orange: "bg-linear-to-b from-orange-500/14 via-orange-500/6 to-popover",
  amber: "bg-linear-to-b from-amber-500/14 via-amber-500/6 to-popover",
  yellow: "bg-linear-to-b from-yellow-500/14 via-yellow-500/6 to-popover",
  lime: "bg-linear-to-b from-lime-500/14 via-lime-500/6 to-popover",
  green: "bg-linear-to-b from-green-500/14 via-green-500/6 to-popover",
  emerald: "bg-linear-to-b from-emerald-500/14 via-emerald-500/6 to-popover",
  teal: "bg-linear-to-b from-teal-500/14 via-teal-500/6 to-popover",
  cyan: "bg-linear-to-b from-cyan-500/14 via-cyan-500/6 to-popover",
  sky: "bg-linear-to-b from-sky-500/14 via-sky-500/6 to-popover",
  blue: "bg-linear-to-b from-blue-500/14 via-blue-500/6 to-popover",
  indigo: "bg-linear-to-b from-indigo-500/14 via-indigo-500/6 to-popover",
  violet: "bg-linear-to-b from-violet-500/14 via-violet-500/6 to-popover",
  purple: "bg-linear-to-b from-purple-500/14 via-purple-500/6 to-popover",
  fuchsia: "bg-linear-to-b from-fuchsia-500/14 via-fuchsia-500/6 to-popover",
  pink: "bg-linear-to-b from-pink-500/14 via-pink-500/6 to-popover",
  rose: "bg-linear-to-b from-rose-500/14 via-rose-500/6 to-popover",
};

const BANNER_SOLID_BY_COLOR: Record<BotAccentColorName, string> = {
  gray: "bg-linear-to-br from-gray-500/45 via-gray-500/30 to-gray-500/15",
  red: "bg-linear-to-br from-red-500/50 via-red-500/32 to-red-500/15",
  orange: "bg-linear-to-br from-orange-500/50 via-orange-500/32 to-orange-500/15",
  amber: "bg-linear-to-br from-amber-500/50 via-amber-500/32 to-amber-500/15",
  yellow: "bg-linear-to-br from-yellow-500/50 via-yellow-500/32 to-yellow-500/15",
  lime: "bg-linear-to-br from-lime-500/50 via-lime-500/32 to-lime-500/15",
  green: "bg-linear-to-br from-green-500/50 via-green-500/32 to-green-500/15",
  emerald: "bg-linear-to-br from-emerald-500/50 via-emerald-500/32 to-emerald-500/15",
  teal: "bg-linear-to-br from-teal-500/50 via-teal-500/32 to-teal-500/15",
  cyan: "bg-linear-to-br from-cyan-500/50 via-cyan-500/32 to-cyan-500/15",
  sky: "bg-linear-to-br from-sky-500/50 via-sky-500/32 to-sky-500/15",
  blue: "bg-linear-to-br from-blue-500/50 via-blue-500/32 to-blue-500/15",
  indigo: "bg-linear-to-br from-indigo-500/50 via-indigo-500/32 to-indigo-500/15",
  violet: "bg-linear-to-br from-violet-500/50 via-violet-500/32 to-violet-500/15",
  purple: "bg-linear-to-br from-purple-500/50 via-purple-500/32 to-purple-500/15",
  fuchsia: "bg-linear-to-br from-fuchsia-500/50 via-fuchsia-500/32 to-fuchsia-500/15",
  pink: "bg-linear-to-br from-pink-500/50 via-pink-500/32 to-pink-500/15",
  rose: "bg-linear-to-br from-rose-500/50 via-rose-500/32 to-rose-500/15",
};

export function botAccentClasses(color: BotAccentColor) {
  const name = color in MENTION_PILL_BY_COLOR ? (color as BotAccentColorName) : null;
  const entry = (name ? ACCENT_BY_VALUE.get(name) : null) ?? PROJECT_ICON_COLORS[0]!;
  return {
    dot: entry.swatchClassName,
    text: entry.className,
    badge: `border-border/80 bg-muted/40 ${entry.className}`,
    mentionPill: name ? MENTION_PILL_BY_COLOR[name] : MENTION_PILL_BY_COLOR.gray,
    banner: name ? BANNER_BY_COLOR[name] : BANNER_BY_COLOR.gray,
    bannerSolid: name ? BANNER_SOLID_BY_COLOR[name] : BANNER_SOLID_BY_COLOR.gray,
    cardSurface: name ? CARD_SURFACE_BY_COLOR[name] : CARD_SURFACE_BY_COLOR.gray,
  };
}

const NO_BOT_MENTION_EXTENSIONS: MarkdownExtensions = {};
const botMentionExtensionsCache = new Map<string, MarkdownExtensions>();

/**
 * Returns a stable `MarkdownExtensions` object for known bot handles so `ChatMarkdown` autolinks
 * `@handle` mentions from parsed HAST text nodes (never touching code blocks, inline code, URLs,
 * or links) while reusing its WeakMap parse cache across renders.
 */
export function botMentionMarkdownExtensions(
  bots: ReadonlyArray<Pick<Bot, "handle">>,
): MarkdownExtensions {
  if (bots.length === 0) return NO_BOT_MENTION_EXTENSIONS;
  const handles = [...new Set(bots.map((bot) => bot.handle))].sort();
  const key = handles.join("\u0000");
  let cached = botMentionExtensionsCache.get(key);
  if (cached === undefined) {
    cached = { botMentionHandles: handles };
    botMentionExtensionsCache.set(key, cached);
  }
  return cached;
}

/**
 * Selects the next bounded batch of unhydrated `send_bot_message` IDs referenced in a trace
 * projection, excluding IDs already present in chat or already fetched in earlier batches.
 */
export function selectNextMissingTraceMessageIds(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> | undefined,
  knownIds: ReadonlySet<string>,
  attemptedIds: ReadonlySet<string>,
  batchSize = 200,
  maxWindowIds = 400,
): ReadonlyArray<BotMessageId> {
  if (!turnItems || turnItems.length === 0 || batchSize <= 0 || maxWindowIds <= 0) return [];
  // Bound hydration to the most recent unique message refs (newest first) so the eligible
  // set never exceeds the per-bot cache/attempted capacity and cannot rotate indefinitely.
  const seenWindow = new Set<string>();
  const missing: Array<string> = [];
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!;
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const ref = botSentMessageFromToolItem(item);
    if (!ref || seenWindow.has(ref.messageId)) continue;
    seenWindow.add(ref.messageId);
    if (!knownIds.has(ref.messageId) && !attemptedIds.has(ref.messageId)) {
      missing.push(ref.messageId);
    }
    if (seenWindow.size >= maxWindowIds) break;
  }
  return missing
    .sort()
    .slice(0, batchSize)
    .map((id) => BotMessageId.make(id));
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
    case "quota_refill":
      return "quota.refilled";
    case "peer_link":
      return "peer.*";
    case "pull_request":
      return "pr.*";
    case "thread_watch":
      return "thread.*";
  }
}

/** Formats an auto-generated listener name bounded to `EVENT_LISTENER_NAME_MAX_CHARS`. */
export function formatAutoListenerName(sourceName: string, targetLabel: string): string {
  const suffix = ` → ${targetLabel.trim()}`;
  const maxPrefix = Math.max(1, EVENT_LISTENER_NAME_MAX_CHARS - suffix.length);
  const trimmedSource = sourceName.trim();
  const prefix =
    trimmedSource.length <= maxPrefix
      ? trimmedSource
      : `${trimmedSource.slice(0, Math.max(1, maxPrefix - 1)).trimEnd()}…`;
  return `${prefix}${suffix}`.slice(0, EVENT_LISTENER_NAME_MAX_CHARS);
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

/**
 * Renders the bot inbox cutoffs as the tier bands they produce, e.g.
 * "1–2 silent · 3–4 when idle · 5 interrupt". Null cutoffs leave their band closed.
 */
export function formatBotInboxThresholds(
  action: {
    readonly whenIdleMinUrgency?: EventUrgency | null | undefined;
    readonly interruptMinUrgency?: EventUrgency | null | undefined;
    readonly urgency?: BotNotificationUrgency | undefined;
  },
  resolve: MessageResolver = m,
): string {
  const bands: Array<{
    readonly from: EventUrgency;
    readonly to: EventUrgency;
    readonly behavior: BotNotificationUrgency;
  }> = [];
  for (const tier of [1, 2, 3, 4, 5] as const) {
    const behavior = resolveBotWakeBehavior(tier, action);
    const last = bands.at(-1);
    if (last !== undefined && last.behavior === behavior && last.to === tier - 1) {
      bands[bands.length - 1] = { ...last, to: tier };
    } else {
      bands.push({ from: tier, to: tier, behavior });
    }
  }
  return bands
    .map(
      (band) =>
        `${band.from === band.to ? band.from : `${band.from}–${band.to}`} ${formatListenerUrgencyLabel(band.behavior, resolve)}`,
    )
    .join(" · ");
}

export function formatListenerActionLabel(
  action: EventListenerAction,
  resolve: MessageResolver = m,
): string {
  switch (action.kind) {
    case "bot_inbox":
      return `${resolve(msg("Wake bot"))} · ${formatBotInboxThresholds(action, resolve)}`;
    case "bot_dream":
      return resolve(msg("Dream memory"));
    case "bot_spawn_thread":
      return resolve(msg("Spawn worker thread"));
    case "spawn_thread":
      return resolve(msg("Spawn thread"));
    case "room_message":
      return resolve(msg("Posts to channel"));
    case "thread_wake":
      return resolve(msg("Wake thread"));
    case "thread_unsnooze":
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
    readonly projectActivitySummary?: string | null | undefined;
  },
  resolve: MessageResolver = m,
): BotInlineStatus {
  const { bot, expiredThreadCount, activeListenerCount, projectActivitySummary } = input;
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
  if (projectActivitySummary) {
    return {
      label: projectActivitySummary,
      tone: bot.presence === "working" ? "working" : "active",
    };
  }
  if (bot.presence === "working" && bot.activeThreadCount > 0) {
    return {
      label: resolve(msg("Working · {count} open", { count: bot.activeThreadCount })),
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
          ? resolve(msg("{count} open thread", { count: bot.activeThreadCount }))
          : resolve(msg("{count} open threads", { count: bot.activeThreadCount })),
      tone: "active",
    };
  }
  if (bot.pendingSilentCount > 0) {
    return {
      label: formatQueuedUpdateCount(bot.pendingSilentCount, resolve),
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

export function formatQueuedUpdateCount(count: number, resolve: MessageResolver = m): string {
  return count === 1
    ? resolve(msg("{count} queued update"), { count })
    : resolve(msg("{count} queued updates"), { count });
}

export function sanitizeChannelSlugInput(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-_]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 48);
}

export interface GroupedBotMessage<
  T extends Pick<BotChatMessage, "id" | "role" | "botId" | "kind" | "createdAt">,
> {
  readonly message: T;
  readonly isGroupStart: boolean;
  readonly isGroupEnd: boolean;
}

const MESSAGE_GROUP_WINDOW_MS = 5 * 60_000;

function isGroupableMessageKind(kind: BotChatMessage["kind"]): boolean {
  return kind === "user_message" || kind === "bot_message";
}

export function groupBotMessages<
  T extends Pick<BotChatMessage, "id" | "role" | "botId" | "kind" | "createdAt">,
>(
  messages: ReadonlyArray<T>,
  windowMs = MESSAGE_GROUP_WINDOW_MS,
): ReadonlyArray<GroupedBotMessage<T>> {
  return messages.map((message, index) => {
    const prev = index > 0 ? messages[index - 1]! : null;
    const next = index < messages.length - 1 ? messages[index + 1]! : null;
    const canJoin = (a: T, b: T): boolean => {
      if (!isGroupableMessageKind(a.kind) || !isGroupableMessageKind(b.kind)) return false;
      if (a.role !== b.role) return false;
      if (a.role === "bot" && a.botId !== b.botId) return false;
      const aMs = Date.parse(a.createdAt);
      const bMs = Date.parse(b.createdAt);
      if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return false;
      return Math.abs(bMs - aMs) <= windowMs;
    };
    const continuesPrev = prev !== null && canJoin(prev, message);
    const continuedByNext = next !== null && canJoin(message, next);
    return {
      message,
      isGroupStart: !continuesPrev,
      isGroupEnd: !continuedByNext,
    };
  });
}

export function formatBotModelDisplayName(
  modelSelection: { readonly instanceId?: string | null; readonly model: string },
  providers?: ReadonlyArray<{
    readonly instanceId?: string;
    readonly provider?: string;
    readonly models?: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>,
): string {
  const slug = modelSelection.model.trim();
  if (providers && providers.length > 0) {
    const byInstance = modelSelection.instanceId
      ? providers.find((p) => p.instanceId === modelSelection.instanceId)
      : undefined;
    const matchedInInstance = byInstance?.models?.find((entry) => entry.slug === slug);
    if (matchedInInstance?.name) return matchedInInstance.name;
    for (const provider of providers) {
      const matched = provider.models?.find((entry) => entry.slug === slug);
      if (matched?.name) return matched.name;
    }
  }
  const bare = slug.includes("/") ? (slug.split("/").pop() ?? slug) : slug;
  const cleaned = bare
    .replace(/^(claude|anthropic|openai|google)-/i, "")
    .replace(/-(\d+)-(\d+)(?=-|$)/g, " $1.$2")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return slug;
  return cleaned
    .split(/\s+/)
    .map((word) => {
      if (/^gpt$/i.test(word)) return "GPT";
      if (/^o\d/i.test(word)) return word.toLowerCase();
      if (/^\d/.test(word)) return word;
      return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;
    })
    .join(" ");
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

/**
 * Detects an active `%title` thread mention being typed immediately before the caret. Thread
 * queries may contain spaces so titles stay typeable.
 */
export function detectActiveThreadMentionQuery(
  text: string,
  caretIndex: number,
): ActiveMentionQuery | null {
  const safeCaret = Math.max(0, Math.min(caretIndex, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(^|[\s([{-])%([\p{L}\p{N}_ :.-]{0,48})$/u.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  return {
    query: query.toLowerCase(),
    startIndex: safeCaret - query.length - 1,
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
  if (sortedCategories.length === 0) return [];
  const defaultDmCategoryId = sortedCategories[0]?.id ?? null;
  const defaultChannelsCategoryId = sortedCategories[1]?.id ?? defaultDmCategoryId;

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

export interface SidebarReorderRow {
  readonly key: string;
  readonly categoryId: string | null;
}

/** Map key for rows with no category; mirrors the sidebar's uncategorized section key. */
export const UNCATEGORIZED_SIDEBAR_KEY = "none";

/**
 * Computes the new per-category row order for a sidebar drag. Same-category moves use
 * remove-then-insert semantics so dragging down lands where the user aimed instead of a
 * spliced-index no-op, while cross-category moves insert at the hovered row (or append to
 * an empty section).
 */
export function reorderSidebarRows<Row extends SidebarReorderRow>(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly activeKey: string;
  readonly overKey: string | null;
  readonly targetCategoryId: string | null | undefined;
  readonly compare?: ((a: Row, b: Row) => number) | undefined;
}): ReadonlyMap<string, ReadonlyArray<Row>> | null {
  const { rows, activeKey, overKey, targetCategoryId, compare } = input;
  if (targetCategoryId === undefined) return null;
  const activeRow = rows.find((row) => row.key === activeKey);
  if (activeRow === undefined) return null;

  const lists = new Map<string, Array<Row>>();
  for (const row of rows) {
    const key = row.categoryId ?? UNCATEGORIZED_SIDEBAR_KEY;
    const list = lists.get(key) ?? [];
    list.push(row);
    lists.set(key, list);
  }
  if (compare !== undefined) {
    for (const list of lists.values()) list.sort(compare);
  }

  const sourceKey = activeRow.categoryId ?? UNCATEGORIZED_SIDEBAR_KEY;
  const targetKey = targetCategoryId ?? UNCATEGORIZED_SIDEBAR_KEY;
  const sourceList = lists.get(sourceKey);
  if (sourceList === undefined) return null;
  let targetList = lists.get(targetKey);
  if (targetList === undefined) {
    // An empty category still needs a drop slot, so it appears only when rows land in it.
    targetList = [];
    lists.set(targetKey, targetList);
  }
  const sourceIndex = sourceList.findIndex((row) => row.key === activeKey);
  if (sourceIndex === -1) return null;
  const overIndex = overKey === null ? -1 : targetList.findIndex((row) => row.key === overKey);
  if (sourceKey === targetKey && (overIndex === -1 || overIndex === sourceIndex)) return lists;

  const [moved] = sourceList.splice(sourceIndex, 1);
  if (moved !== undefined) {
    targetList.splice(overIndex === -1 ? targetList.length : overIndex, 0, moved);
  }
  return lists;
}

/**
 * Assignments arrive as a list so equal thread IDs on different machines stay distinct; the
 * per-thread map is only a fallback for older snapshots.
 */
export function resolveThreadAssignments(
  threadAssignments: ReadonlyArray<BotThreadLifetime> | undefined,
  threadLifetimes: Readonly<Record<string, BotThreadLifetime>>,
): ReadonlyArray<BotThreadLifetime> {
  return threadAssignments ?? Object.values(threadLifetimes);
}

export interface BotProfileAnchor {
  readonly rect: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly width: number;
    readonly height: number;
  };
  readonly preferredSide?: "left" | "right";
}

export function formatThinkingIndicatorLabel(
  botNames: ReadonlyArray<string>,
  resolve: MessageResolver = m,
): string | null {
  if (botNames.length === 0) return null;
  if (botNames.length === 1) {
    return resolve(msg("{name} is thinking…"), { name: botNames[0]! });
  }
  if (botNames.length === 2) {
    return resolve(msg("{first} and {second} are thinking…"), {
      first: botNames[0]!,
      second: botNames[1]!,
    });
  }
  return resolve(msg("{count} bots are thinking…"), { count: botNames.length });
}

export interface BotProjectThreadEntry {
  readonly projectName: string | null;
  readonly isRunning: boolean;
  readonly isWaiting: boolean;
}

/**
 * Formats a Discord-style condensed project activity stack:
 * e.g. "Working on t3code" or "Working on t3code and 2 more".
 */
export function formatProjectActivitySummary(
  entries: ReadonlyArray<BotProjectThreadEntry>,
  resolve: MessageResolver = m,
): string | null {
  if (entries.length === 0) return null;
  const projectPriority = new Map<string, number>();
  for (const entry of entries) {
    const name = entry.projectName?.trim() || resolve(msg("workspace"));
    const rank = entry.isWaiting ? 3 : entry.isRunning ? 2 : 1;
    const prev = projectPriority.get(name) ?? 0;
    if (rank > prev) projectPriority.set(name, rank);
  }
  const sortedProjects = [...projectPriority.entries()].toSorted((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });
  const topProject = sortedProjects[0]![0];
  const anyWaiting = entries.some((entry) => entry.isWaiting);
  const anyRunning = entries.some((entry) => entry.isRunning);
  const otherProjectCount = sortedProjects.length - 1;

  if (otherProjectCount > 0) {
    if (anyWaiting) {
      return resolve(msg("Waiting on {project} and {count} more"), {
        project: topProject,
        count: otherProjectCount,
      });
    }
    if (anyRunning) {
      return resolve(msg("Working on {project} and {count} more"), {
        project: topProject,
        count: otherProjectCount,
      });
    }
    return resolve(msg("Open on {project} and {count} more"), {
      project: topProject,
      count: otherProjectCount,
    });
  }
  if (anyWaiting) {
    return resolve(msg("Waiting on {project}"), { project: topProject });
  }
  if (anyRunning) {
    return resolve(msg("Working on {project}"), { project: topProject });
  }
  return resolve(msg("Open on {project}"), { project: topProject });
}

export function formatBotThoughtBubble(
  bot: Pick<Bot, "presence" | "activeThreadCount" | "pendingSilentCount" | "hasActiveHeartbeat">,
  activeListenerCount: number,
  resolve: MessageResolver = m,
  projectActivitySummary?: string | null,
): string {
  if (projectActivitySummary) return projectActivitySummary;
  if (bot.presence === "working") {
    return bot.activeThreadCount > 0
      ? resolve(msg("Thinking · {count} active"), { count: bot.activeThreadCount })
      : resolve(msg("Thinking…"));
  }
  if (bot.presence === "needs_attention") {
    return resolve(msg("Needs a quick look"));
  }
  if (bot.activeThreadCount === 1) {
    return resolve(msg("1 worker thread running"));
  }
  if (bot.activeThreadCount > 1) {
    return resolve(msg("{count} worker threads"), { count: bot.activeThreadCount });
  }
  if (bot.pendingSilentCount > 0) {
    return formatQueuedUpdateCount(bot.pendingSilentCount, resolve);
  }
  if (activeListenerCount > 0) {
    return activeListenerCount === 1
      ? resolve(msg("Listening to 1 source"))
      : resolve(msg("Listening to {count} sources"), { count: activeListenerCount });
  }
  return bot.hasActiveHeartbeat ? resolve(msg("Standing by")) : resolve(msg("Ready to chat"));
}

export type EventQueueScopeFilter =
  | { readonly kind: "all" }
  | { readonly kind: "global" }
  | { readonly kind: "bot"; readonly botId?: string | undefined }
  | { readonly kind: "channel"; readonly roomId?: string | undefined }
  | { readonly kind: "thread" };

export type EventQueueItemKind = "queued_event" | "timer_source";

export const EVENT_SOURCE_ICON_PRESETS = [
  "heart-pulse",
  "timer",
  "calendar-clock",
  "webhook",
  "radio",
  "git-branch",
  "bell",
  "moon",
  "zap",
  "shield-alert",
  "terminal",
  "bug",
  "rocket",
  "mail",
  "database",
  "activity",
] as const;

export function formatEventSourceDisplayName(
  source: Pick<EventSource, "name" | "config">,
  resolve: MessageResolver = m,
): string {
  const trimmed = source.name.trim();
  if (trimmed.length > 0) return trimmed;
  if (source.config.kind === "timer_interval") {
    return source.config.eventType?.trim() || resolve(msg("Interval timer"));
  }
  if (source.config.kind === "timer_fixed_time") {
    return source.config.eventType?.trim() || resolve(msg("Daily timer"));
  }
  if (source.config.kind === "webhook") {
    return source.config.eventType?.trim() || resolve(msg("Webhook"));
  }
  if (source.config.kind === "quota_refill") {
    return source.config.eventType?.trim() || resolve(msg("Quota refill"));
  }
  if (source.config.kind === "peer_link") {
    return source.config.eventType?.trim() || resolve(msg("Peer link"));
  }
  if (source.config.kind === "pull_request") {
    return (
      source.config.eventType?.trim() ||
      resolve(msg("PR #{number}"), { number: source.config.number })
    );
  }
  if (source.config.kind === "thread_watch") {
    return (
      source.config.eventType?.trim() ||
      source.config.targetTitle?.trim() ||
      resolve(msg("Thread watch"))
    );
  }
  return source.config.eventType?.trim() || source.config.methodPattern;
}

function buildBaseEventSourceOptionLabel(
  source: Pick<EventSource, "name" | "config" | "scope">,
  bots: ReadonlyArray<Pick<Bot, "id" | "handle">>,
  rooms: ReadonlyArray<Pick<BotRoom, "id" | "slug">>,
  resolve: MessageResolver = m,
): string {
  const trimmed = source.name.trim();
  if (trimmed.length > 0) return trimmed;
  const base = formatEventSourceDisplayName(source, resolve);
  const details: Array<string> = [];
  if (source.config.kind === "timer_interval") {
    const mins = Math.max(1, Math.round(source.config.everyMs / 60_000));
    details.push(
      mins >= 60 && mins % 60 === 0
        ? resolve(msg("Every {hours}h"), { hours: mins / 60 })
        : resolve(msg("Every {mins}m"), { mins }),
    );
  } else if (source.config.kind === "timer_fixed_time") {
    details.push(`${source.config.timeOfDay} UTC`);
  }
  if (source.scope.kind === "bot") {
    const botId = source.scope.botId;
    const bot = bots.find((candidate) => candidate.id === botId);
    if (bot) details.push(`@${bot.handle}`);
  } else if (source.scope.kind === "channel") {
    const roomId = source.scope.roomId;
    const room = rooms.find((candidate) => candidate.id === roomId);
    if (room) details.push(`#${room.slug}`);
  } else {
    details.push(resolve(msg("Global")));
  }
  return details.length > 0 ? `${base} (${details.join(" · ")})` : base;
}

/**
 * Formats an unambiguous label for source dropdowns so multiple unnamed sources
 * stay distinguishable.
 */
export function formatEventSourceOptionLabel(
  source: Pick<EventSource, "id" | "name" | "config" | "scope">,
  bots: ReadonlyArray<Pick<Bot, "id" | "handle">>,
  rooms: ReadonlyArray<Pick<BotRoom, "id" | "slug">>,
  resolve: MessageResolver = m,
  allSources?: ReadonlyArray<Pick<EventSource, "id" | "name" | "config" | "scope">>,
): string {
  const label = buildBaseEventSourceOptionLabel(source, bots, rooms, resolve);
  if (!allSources || allSources.length <= 1) return label;
  const collides = allSources.some(
    (other) =>
      other.id !== source.id &&
      buildBaseEventSourceOptionLabel(other, bots, rooms, resolve) === label,
  );
  if (!collides) return label;
  const suffix = source.id.slice(-4);
  return `${label} · #${suffix}`;
}

export function defaultEventSourceIconName(source: Pick<EventSource, "icon" | "config">): string {
  if (source.icon) return source.icon;
  if (source.config.kind === "timer_interval") {
    const evt = source.config.eventType?.toLowerCase() ?? "";
    if (evt.includes("heartbeat")) return "heart-pulse";
    return "timer";
  }
  if (source.config.kind === "timer_fixed_time") {
    const evt = source.config.eventType?.toLowerCase() ?? "";
    if (evt.includes("dream")) return "moon";
    return "calendar-clock";
  }
  if (source.config.kind === "webhook") return "webhook";
  if (source.config.kind === "quota_refill") return "gauge";
  if (source.config.kind === "peer_link") return "link-2";
  if (source.config.kind === "pull_request") return "git-pull-request";
  if (source.config.kind === "thread_watch") return "eye";
  return "radio";
}

export function isHeartbeatEventType(eventType: string | null | undefined, name?: string): boolean {
  const lower = (eventType ?? "").toLowerCase();
  if (lower.includes("heartbeat")) return true;
  if (name && name.toLowerCase().includes("heartbeat")) return true;
  return false;
}

export function isSourceDerivedEventTitle(
  title: string,
  eventType: string,
  sourceName?: string | null,
): boolean {
  const trimmed = title.trim();
  if (trimmed.length === 0) return true;
  const lower = trimmed.toLowerCase();
  if (lower === eventType.toLowerCase()) return true;
  const normalizedSource = sourceName?.trim().toLowerCase() ?? "";
  if (
    normalizedSource.length > 0 &&
    (lower === normalizedSource || lower === `webhook: ${normalizedSource}`)
  ) {
    return true;
  }
  return false;
}

export function summarizeEventContent(
  event: Pick<StreamEvent, "title" | "eventType" | "payload">,
  sourceName?: string | null,
): string {
  const payload = event.payload;
  const candidateKeys = ["summary", "message", "body", "prompt", "text", "description"] as const;
  for (const key of candidateKeys) {
    const raw = payload[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  const title = event.title.trim();
  if (!isSourceDerivedEventTitle(title, event.eventType, sourceName)) {
    return title;
  }
  const compactPairs: Array<string> = [];
  for (const [k, v] of Object.entries(payload)) {
    if (
      v === null ||
      v === undefined ||
      k === "sourceId" ||
      k === "sourceKind" ||
      k === "firedAt"
    ) {
      continue;
    }
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      compactPairs.push(`${k}=${String(v)}`);
    }
    if (compactPairs.length >= 3) break;
  }
  if (compactPairs.length > 0) return compactPairs.join(" · ");
  return event.eventType;
}

export interface EventQueueTimelineItem {
  readonly id: string;
  readonly kind: EventQueueItemKind;
  readonly eventCategory: "heartbeat" | "timer" | "queued" | "webhook";
  readonly fireAtIso: string;
  readonly fireAtMs: number;
  readonly title: string;
  readonly contentSummary: string;
  readonly subtitle: string;
  readonly iconName: string;
  readonly compact: boolean;
  readonly scopeKind: "global" | "bot" | "channel" | "thread";
  readonly scopeId: string | null;
  readonly scopeToken: string;
  readonly scopeLabel: string;
  readonly sourceName: string | null;
  readonly sourceDisplayName?: string | null | undefined;
  readonly urgency: EventUrgency;
  readonly eventId?: import("@t3tools/contracts").StreamEventId | undefined;
  readonly sourceId?: import("@t3tools/contracts").EventSourceId | undefined;
  readonly environmentId?: import("@t3tools/contracts").EnvironmentId | undefined;
  readonly createdByThreadId?: import("@t3tools/contracts").ThreadId | null | undefined;
  readonly createdByBotId?: import("@t3tools/contracts").BotId | null | undefined;
  readonly createdByEnvironmentId?: import("@t3tools/contracts").EnvironmentId | null | undefined;
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  readonly occurrenceCount?: number | undefined;
  readonly occurrenceStepMs?: number | undefined;
}

export interface EventQueueFilterToken {
  readonly raw: string;
  readonly key: "scope" | "type" | "urgency" | "source" | "text";
  readonly value: string;
}

/**
 * Parses a GitHub/Linear-style search filter query such as
 * `scope:ops type:heartbeat urgency:4 source:"GitHub Deploy" staging`.
 */
export function parseEventQueueFilterDsl(query: string): ReadonlyArray<EventQueueFilterToken> {
  const tokens: Array<EventQueueFilterToken> = [];
  const regex = /(?:([a-zA-Z]+):)?(?:"([^"]*)"|(\S+))/g;
  for (const match of query.matchAll(regex)) {
    const rawKey = match[1]?.toLowerCase();
    const val = (match[2] ?? match[3] ?? "").trim();
    if (!val) continue;
    if (rawKey === "scope" || rawKey === "type" || rawKey === "urgency" || rawKey === "source") {
      tokens.push({ raw: match[0], key: rawKey, value: val.toLowerCase() });
    } else {
      tokens.push({ raw: match[0], key: "text", value: match[0].toLowerCase() });
    }
  }
  return tokens;
}

export function matchesEventQueueFilterDsl(
  item: Pick<
    EventQueueTimelineItem,
    | "scopeKind"
    | "scopeToken"
    | "scopeLabel"
    | "kind"
    | "eventCategory"
    | "urgency"
    | "sourceId"
    | "sourceName"
    | "sourceDisplayName"
    | "title"
    | "contentSummary"
  >,
  tokens: ReadonlyArray<EventQueueFilterToken>,
): boolean {
  for (const token of tokens) {
    if (token.key === "scope") {
      const want = token.value.replace(/^@/, "");
      const itemScopeToken = item.scopeToken.toLowerCase().replace(/^@/, "");
      const itemScopeLabel = item.scopeLabel.toLowerCase().replace(/^@/, "");
      const matchesKind =
        (want === "global" && item.scopeKind === "global") ||
        (want === "bot" && item.scopeKind === "bot") ||
        (want === "channel" && item.scopeKind === "channel") ||
        (want === "thread" && item.scopeKind === "thread");
      if (!matchesKind && itemScopeToken !== want && itemScopeLabel !== want) {
        return false;
      }
      continue;
    }
    if (token.key === "type") {
      const want = token.value;
      const matches =
        want === item.eventCategory ||
        (want === "queued" && item.kind === "queued_event") ||
        (want === "timer" && item.kind === "timer_source");
      if (!matches) return false;
      continue;
    }
    if (token.key === "urgency") {
      const tier = Number(token.value);
      if (!Number.isInteger(tier) || tier < 1 || tier > 5 || item.urgency !== tier) return false;
      continue;
    }
    if (token.key === "source") {
      const want = token.value;
      if (want === "ephemeral" || want === "none") {
        if (item.sourceId !== undefined) return false;
      } else {
        const matchesName = item.sourceName?.toLowerCase().includes(want) ?? false;
        const matchesDisplay = item.sourceDisplayName?.toLowerCase().includes(want) ?? false;
        const matchesId = item.sourceId?.toLowerCase().includes(want) ?? false;
        if (!matchesName && !matchesDisplay && !matchesId) return false;
      }
      continue;
    }
    const haystack =
      `${item.title} ${item.contentSummary} ${item.sourceName ?? ""} ${item.sourceDisplayName ?? ""} ${item.sourceId ?? ""} ${item.scopeLabel}`.toLowerCase();
    if (!haystack.includes(token.value)) return false;
  }
  return true;
}

export const TIMELINE_TOP_PADDING_PX = 18;
export const TIMELINE_PAST_BUFFER_HOURS = 24;
export const TIMELINE_MIN_PIXELS_PER_HOUR = 18;
export const TIMELINE_DEFAULT_PIXELS_PER_HOUR = 180;
export const TIMELINE_MAX_PIXELS_PER_HOUR = 1200;
const TIMELINE_EVENT_ROW_HEIGHT_PX = 36;
const TIMELINE_HEARTBEAT_RULE_HEIGHT_PX = 18;

export const EVENT_QUEUE_ZOOM_PRESETS = [
  { id: "15m", label: "15m", pixelsPerHour: 480 },
  { id: "30m", label: "30m", pixelsPerHour: 288 },
  { id: "1h", label: "1h", pixelsPerHour: 180 },
  { id: "4h", label: "4h", pixelsPerHour: 72 },
  { id: "1d", label: "1d", pixelsPerHour: 32 },
] as const;

export interface TimelineRuleScale {
  readonly label: string;
  readonly tickMinutes: number;
  readonly majorTickMinutes: number;
  readonly extendHours: number;
  readonly minorRuleOpacity: number;
}

function clampTimelinePixelsPerHour(pixelsPerHour: number): number {
  if (!Number.isFinite(pixelsPerHour)) return TIMELINE_DEFAULT_PIXELS_PER_HOUR;
  return Math.max(
    TIMELINE_MIN_PIXELS_PER_HOUR,
    Math.min(TIMELINE_MAX_PIXELS_PER_HOUR, pixelsPerHour),
  );
}

/**
 * Computes the next continuous timeline scale from a Ctrl/Cmd+wheel or trackpad pinch delta.
 */
export function applyTimelineWheelZoom(currentPixelsPerHour: number, deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return clampTimelinePixelsPerHour(currentPixelsPerHour);
  }
  const clampedDelta = Math.max(-120, Math.min(120, deltaY));
  const factor = Math.exp(-clampedDelta * 0.0028);
  return clampTimelinePixelsPerHour(currentPixelsPerHour * factor);
}

/**
 * Resolves which horizontal rule tier is active at a continuous zoom depth (`pixelsPerHour`).
 * New finer rules pop in cleanly at fixed zoom thresholds (`28`, `64`, `140`, `320`, `720` px/h)
 * with a short opacity ramp so transitions feel crisp while scrolling.
 */
export function resolveTimelineRuleScale(pixelsPerHour: number): TimelineRuleScale {
  const px = clampTimelinePixelsPerHour(pixelsPerHour);
  const ramp = (threshold: number, span: number) =>
    Math.max(0.45, Math.min(1, 0.45 + ((px - threshold) / span) * 0.55));
  if (px >= 720) {
    return {
      label: "1m",
      tickMinutes: 1,
      majorTickMinutes: 5,
      extendHours: 12,
      minorRuleOpacity: ramp(720, 140),
    };
  }
  if (px >= 320) {
    return {
      label: "5m",
      tickMinutes: 5,
      majorTickMinutes: 15,
      extendHours: 24,
      minorRuleOpacity: ramp(320, 80),
    };
  }
  if (px >= 140) {
    return {
      label: "15m",
      tickMinutes: 15,
      majorTickMinutes: 60,
      extendHours: 48,
      minorRuleOpacity: ramp(140, 40),
    };
  }
  if (px >= 64) {
    return {
      label: "30m",
      tickMinutes: 30,
      majorTickMinutes: 120,
      extendHours: 120,
      minorRuleOpacity: ramp(64, 24),
    };
  }
  if (px >= 28) {
    return {
      label: "1h",
      tickMinutes: 60,
      majorTickMinutes: 360,
      extendHours: 240,
      minorRuleOpacity: ramp(28, 12),
    };
  }
  return {
    label: "2h",
    tickMinutes: 120,
    majorTickMinutes: 360,
    extendHours: 336,
    minorRuleOpacity: 1,
  };
}

export interface EventQueueRulerTick {
  readonly key: string;
  readonly timestampMs: number;
  readonly offsetPx: number;
  readonly label: string | null;
  readonly isMajor: boolean;
  readonly dayLabel: string | null;
}

export function computeTimelineAnchorTimeMs(
  scrollTop: number,
  anchorViewportY: number,
  timelineStartMs: number,
  pixelsPerHour: number,
): number {
  const anchorPx = Math.max(0, scrollTop + anchorViewportY - TIMELINE_TOP_PADDING_PX);
  return timelineStartMs + (anchorPx / pixelsPerHour) * 3_600_000;
}

export function computeZoomTargetScrollTop(
  anchorMs: number,
  timelineStartMs: number,
  pixelsPerHour: number,
  anchorViewportY: number,
): number {
  const anchorPx =
    TIMELINE_TOP_PADDING_PX + ((anchorMs - timelineStartMs) / 3_600_000) * pixelsPerHour;
  return Math.max(0, Math.round(anchorPx - anchorViewportY));
}

interface TimelineZoomTransitionState {
  readonly renderedPixelsPerHour: number;
  readonly targetPixelsPerHour: number;
  readonly pendingAnchorMs: number | null;
  readonly pendingAnchorViewportY: number | null;
}

/**
 * Plans a continuous zoom change anchored to `anchorViewportY` against the actually rendered scale
 * so rapid Ctrl+wheel / trackpad pinch bursts reuse the first captured anchor without drifting.
 */
export function planContinuousTimelineZoom(
  state: TimelineZoomTransitionState,
  nextPixelsPerHour: number,
  scrollTop: number,
  clientHeight: number,
  anchorViewportY: number,
  timelineStartMs: number,
  originNowMs: number,
): {
  readonly nextState: TimelineZoomTransitionState;
  readonly nextPixelsPerHour: number;
  readonly requiredHorizonHours: number;
} | null {
  const clampedNext = clampTimelinePixelsPerHour(nextPixelsPerHour);
  if (Math.abs(clampedNext - state.targetPixelsPerHour) < 0.05) return null;
  const effectiveAnchorY = state.pendingAnchorViewportY ?? anchorViewportY;
  const anchorMs =
    state.pendingAnchorMs ??
    computeTimelineAnchorTimeMs(
      scrollTop,
      effectiveAnchorY,
      timelineStartMs,
      state.renderedPixelsPerHour,
    );
  const anchorHours = Math.max(0, Math.ceil((anchorMs - originNowMs) / 3_600_000));
  const ruleScale = resolveTimelineRuleScale(clampedNext);
  const viewportHours = Math.ceil((Math.max(clientHeight, 600) / clampedNext) * 3);
  const revertedToRenderedScale = Math.abs(clampedNext - state.renderedPixelsPerHour) < 0.05;
  return {
    nextState: {
      renderedPixelsPerHour: state.renderedPixelsPerHour,
      targetPixelsPerHour: clampedNext,
      pendingAnchorMs: revertedToRenderedScale ? null : anchorMs,
      pendingAnchorViewportY: revertedToRenderedScale ? null : effectiveAnchorY,
    },
    nextPixelsPerHour: clampedNext,
    requiredHorizonHours: anchorHours + Math.max(ruleScale.extendHours, viewportHours),
  };
}

/**
 * Returns epoch-aligned slot durations for side-by-side event rows (>= 36px) and
 * thin heartbeat monitor rules (>= 18px) aligned to the fixed rule pop-in thresholds.
 */
export function timelineSlotDurationsMs(pixelsPerHour: number): {
  readonly fullSlotMs: number;
  readonly compactSlotMs: number;
} {
  if (pixelsPerHour >= 720) {
    return { fullSlotMs: 180_000, compactSlotMs: 60_000 };
  }
  if (pixelsPerHour >= 320) {
    return { fullSlotMs: 300_000, compactSlotMs: 150_000 };
  }
  if (pixelsPerHour >= 140) {
    return { fullSlotMs: 900_000, compactSlotMs: 600_000 };
  }
  if (pixelsPerHour >= 64) {
    return { fullSlotMs: 1_800_000, compactSlotMs: 1_800_000 };
  }
  if (pixelsPerHour >= 28) {
    return { fullSlotMs: 3_600_000, compactSlotMs: 3_600_000 };
  }
  return { fullSlotMs: 7_200_000, compactSlotMs: 7_200_000 };
}

export interface ExpandedSourceOccurrence {
  readonly fireAtMs: number;
  readonly count: number;
  readonly stepMs?: number | undefined;
}

/**
 * Projects timer occurrences in `[windowStartMs, windowEndMs]` using UTC fixed-time math (`Schedule.ts`)
 * and schedule-anchored analytical bucketing so dense intervals never shift or truncate on scroll.
 */
export function expandSourceOccurrences(
  source: Pick<EventSource, "enabled" | "nextFireAt" | "config">,
  windowStartMs: number,
  windowEndMs: number,
  coalesceBucketMs = 0,
): ReadonlyArray<ExpandedSourceOccurrence> {
  if (!source.enabled || !source.nextFireAt || windowEndMs < windowStartMs) return [];
  const firstMs = Date.parse(source.nextFireAt);
  if (!Number.isFinite(firstMs) || firstMs > windowEndMs) return [];

  if (source.config.kind === "timer_interval") {
    const stepMs = Math.max(60_000, source.config.everyMs);

    // Schedule-anchored analytical bucketing: every bucket index `b` has a fixed start time
    // and fixed count independent of the visible scroll window boundaries.
    if (coalesceBucketMs > stepMs) {
      const occurrencesPerBucket = Math.max(1, Math.ceil(coalesceBucketMs / stepMs));
      const bucketSpanMs = occurrencesPerBucket * stepMs;
      const lastOffsetInBucket = (occurrencesPerBucket - 1) * stepMs;
      const firstBucket =
        windowStartMs <= firstMs
          ? 0
          : Math.max(0, Math.ceil((windowStartMs - firstMs - lastOffsetInBucket) / bucketSpanMs));
      const results: Array<ExpandedSourceOccurrence> = [];
      for (let bucket = firstBucket; ; bucket += 1) {
        const bucketStartMs = firstMs + bucket * bucketSpanMs;
        if (bucketStartMs > windowEndMs) break;
        if (bucketStartMs + lastOffsetInBucket >= windowStartMs) {
          results.push({ fireAtMs: bucketStartMs, count: occurrencesPerBucket, stepMs });
        }
      }
      return results;
    }

    let firstInWindow = firstMs;
    if (firstInWindow < windowStartMs) {
      const stepsBehind = Math.ceil((windowStartMs - firstInWindow) / stepMs);
      firstInWindow += stepsBehind * stepMs;
    }
    if (firstInWindow > windowEndMs) return [];

    const results: Array<ExpandedSourceOccurrence> = [];
    let cursor = firstInWindow;
    while (cursor <= windowEndMs) {
      results.push({ fireAtMs: cursor, count: 1 });
      cursor += stepMs;
    }
    return results;
  }

  if (source.config.kind === "timer_fixed_time") {
    const allowedDays =
      source.config.weekdays && source.config.weekdays.length > 0
        ? new Set(source.config.weekdays)
        : null;
    const [hoursStr, minutesStr] = source.config.timeOfDay.split(":");
    const hours = Number(hoursStr);
    const minutes = Number(minutesStr);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
      return firstMs >= windowStartMs && firstMs <= windowEndMs
        ? [{ fireAtMs: firstMs, count: 1 }]
        : [];
    }

    const results: Array<ExpandedSourceOccurrence> = [];
    if (firstMs >= windowStartMs && firstMs <= windowEndMs) {
      results.push({ fireAtMs: firstMs, count: 1 });
    }

    const startAfterFirstMs = Math.max(firstMs + 60_000, windowStartMs);
    const cursor = new Date(startAfterFirstMs);
    cursor.setUTCHours(hours, minutes, 0, 0);
    if (cursor.getTime() < startAfterFirstMs) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    while (cursor.getTime() <= windowEndMs) {
      const ts = cursor.getTime();
      if (ts > firstMs && (!allowedDays || allowedDays.has(cursor.getUTCDay()))) {
        results.push({ fireAtMs: ts, count: 1 });
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return results;
  }

  return firstMs >= windowStartMs && firstMs <= windowEndMs
    ? [{ fireAtMs: firstMs, count: 1 }]
    : [];
}

/**
 * Expands any analytically bucketed timeline items into individual inspectable occurrences
 * for the stack picker dialog while keeping non-bucketed items untouched.
 */
export function expandTimelineGroupItems(
  items: ReadonlyArray<EventQueueTimelineItem>,
  maxPerBucket = 1000,
): ReadonlyArray<EventQueueTimelineItem> {
  const expanded: Array<EventQueueTimelineItem> = [];
  for (const item of items) {
    if (item.occurrenceCount && item.occurrenceCount > 1 && item.occurrenceStepMs) {
      const limit = Math.min(item.occurrenceCount, maxPerBucket);
      for (let idx = 0; idx < limit; idx += 1) {
        const ts = item.fireAtMs + idx * item.occurrenceStepMs;
        expanded.push({
          ...item,
          id: `${item.id}:occ:${idx}`,
          fireAtMs: ts,
          fireAtIso: new Date(ts).toISOString(),
          occurrenceCount: 1,
          occurrenceStepMs: undefined,
        });
      }
    } else {
      expanded.push(item);
    }
  }
  return expanded.toSorted((a, b) => a.fireAtMs - b.fireAtMs);
}

/**
 * Builds dense local-clock horizontal rules and left-ruler ticks across `[windowStartMs, windowEndMs]`.
 * Steps in real elapsed time for <= 60m grids (preserving repeated fall-back hours and half-hour DST)
 * while aligning major labels and day boundaries to local wall-clock time.
 */
export function buildTimelineRulerTicks(
  timelineStartMs: number,
  windowStartMs: number,
  windowEndMs: number,
  pixelsPerHour: number,
  tickMinutes: number,
  majorTickMinutes = Math.max(60, tickMinutes),
): ReadonlyArray<EventQueueRulerTick> {
  const clampedStartMs = Math.max(timelineStartMs, windowStartMs);
  if (windowEndMs < clampedStartMs) return [];

  const ticks: Array<EventQueueRulerTick> = [];
  const formatDayLabel = (d: Date) =>
    d.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });

  if (tickMinutes <= 60) {
    const stepMs = Math.max(1, tickMinutes) * 60_000;
    let cursorMs: number;
    if (tickMinutes === 60) {
      const startMs = Math.ceil(clampedStartMs / 60_000) * 60_000;
      const probe = new Date(startMs);
      const mins = probe.getMinutes();
      cursorMs = mins === 0 ? startMs : startMs + (60 - mins) * 60_000;
      while (new Date(cursorMs).getMinutes() !== 0) {
        cursorMs += 30 * 60_000;
      }
    } else {
      const firstTick = new Date(clampedStartMs);
      firstTick.setSeconds(0, 0);
      const mins = firstTick.getMinutes();
      const rem = mins % tickMinutes;
      if (rem !== 0) firstTick.setMinutes(mins + (tickMinutes - rem));
      cursorMs = firstTick.getTime();
    }

    const tickSpacingPx = (tickMinutes / 60) * pixelsPerHour;
    while (cursorMs <= windowEndMs && ticks.length < 2000) {
      const d = new Date(cursorMs);
      const minsOfDay = d.getHours() * 60 + d.getMinutes();
      const isMidnight = d.getHours() === 0 && d.getMinutes() === 0;
      const isMajor = isMidnight || minsOfDay % majorTickMinutes === 0;
      let label: string | null;
      if (isMajor) {
        label = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      } else if (tickMinutes < 30) {
        // Sub-half-hour rules (:01, :05, :15, :30, :45) show labels once spacing >= 16px
        label = tickSpacingPx >= 16 ? `:${String(d.getMinutes()).padStart(2, "0")}` : null;
      } else if (tickMinutes === 30) {
        // 30m rules: label on full hours, clean hairline on :30
        label =
          d.getMinutes() === 0
            ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
            : null;
      } else {
        // 1h rules: label every 2h, clean hairline on odd hours
        label =
          d.getHours() % 2 === 0
            ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
            : null;
      }
      ticks.push({
        key: String(cursorMs),
        timestampMs: cursorMs,
        offsetPx:
          TIMELINE_TOP_PADDING_PX +
          Math.round(((cursorMs - timelineStartMs) / 3_600_000) * pixelsPerHour),
        label,
        isMajor,
        dayLabel: isMidnight ? formatDayLabel(d) : null,
      });
      cursorMs += stepMs;
      if (tickMinutes === 60) {
        while (new Date(cursorMs).getMinutes() !== 0) {
          cursorMs += 30 * 60_000;
        }
      }
    }
    return ticks;
  }

  const hourStep = Math.max(1, Math.round(tickMinutes / 60));
  const majorHourStep = Math.max(hourStep, Math.round(majorTickMinutes / 60));
  const firstTick = new Date(clampedStartMs);
  firstTick.setSeconds(0, 0);
  if (firstTick.getMinutes() > 0) {
    firstTick.setMinutes(0);
    firstTick.setHours(firstTick.getHours() + 1);
  }
  const remH = firstTick.getHours() % hourStep;
  if (remH !== 0) firstTick.setHours(firstTick.getHours() + (hourStep - remH));

  const year = firstTick.getFullYear();
  const month = firstTick.getMonth();
  let day = firstTick.getDate();
  let hour = firstTick.getHours();
  let lastEmittedMs = -Infinity;

  while (ticks.length < 2000) {
    const d = new Date(year, month, day, hour, 0, 0, 0);
    const ts = d.getTime();
    if (ts > windowEndMs) break;
    if (ts >= clampedStartMs && ts > lastEmittedMs) {
      lastEmittedMs = ts;
      const isMidnight = d.getHours() === 0 && d.getMinutes() === 0;
      const isMajor = isMidnight || d.getHours() % majorHourStep === 0;
      ticks.push({
        key: String(ts),
        timestampMs: ts,
        offsetPx:
          TIMELINE_TOP_PADDING_PX +
          Math.round(((ts - timelineStartMs) / 3_600_000) * pixelsPerHour),
        label: isMajor
          ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
          : null,
        isMajor,
        dayLabel: isMidnight ? formatDayLabel(d) : null,
      });
    }
    hour += hourStep;
    if (hour >= 24) {
      day += Math.floor(hour / 24);
      hour %= 24;
    }
  }
  return ticks;
}

export type PlacedTimelineRow =
  | {
      readonly kind: "event_row";
      readonly key: string;
      readonly topPx: number;
      readonly items: ReadonlyArray<EventQueueTimelineItem>;
    }
  | {
      readonly kind: "heartbeat_rule";
      readonly key: string;
      readonly topPx: number;
      readonly items: ReadonlyArray<EventQueueTimelineItem>;
    };

/**
 * Places non-heartbeat events into side-by-side horizontal rows on deterministic epoch-aligned
 * time slots, and renders heartbeats as independent thin ECG monitor rules so heartbeats never
 * clutter or force stacking on normal events.
 */
export function layoutTimelineItems(
  items: ReadonlyArray<EventQueueTimelineItem>,
  timelineStartMs: number,
  pixelsPerHour: number,
  minTopTimestampMs = timelineStartMs,
): ReadonlyArray<PlacedTimelineRow> {
  const sorted = [...items].toSorted((a, b) => a.fireAtMs - b.fireAtMs);
  const heartbeatItems = sorted.filter((item) => item.compact);
  const regularItems = sorted.filter((item) => !item.compact);
  const rows: Array<PlacedTimelineRow> = [];

  const clampMs = Math.max(timelineStartMs, minTopTimestampMs);
  const { fullSlotMs, compactSlotMs } = timelineSlotDurationsMs(pixelsPerHour);

  const toTopPx = (ts: number) =>
    TIMELINE_TOP_PADDING_PX +
    Math.round(((Math.max(clampMs, ts) - timelineStartMs) / 3_600_000) * pixelsPerHour);

  const firstFullSlot = Math.floor(clampMs / fullSlotMs);
  const firstFullTop = toTopPx(clampMs);
  const mergeSecondFullSlot =
    toTopPx((firstFullSlot + 1) * fullSlotMs) - firstFullTop < TIMELINE_EVENT_ROW_HEIGHT_PX;

  const fullSlotMap = new Map<
    number,
    {
      readonly slotIdx: number;
      readonly topPx: number;
      readonly items: Array<EventQueueTimelineItem>;
    }
  >();
  for (const item of regularItems) {
    const effectiveMs = Math.max(clampMs, item.fireAtMs);
    let slotIdx = Math.floor(effectiveMs / fullSlotMs);
    if (mergeSecondFullSlot && slotIdx === firstFullSlot + 1) {
      slotIdx = firstFullSlot;
    }
    const existing = fullSlotMap.get(slotIdx);
    if (existing) {
      existing.items.push(item);
    } else {
      fullSlotMap.set(slotIdx, {
        slotIdx,
        topPx: slotIdx === firstFullSlot ? firstFullTop : toTopPx(slotIdx * fullSlotMs),
        items: [item],
      });
    }
  }
  const fullGroups = [...fullSlotMap.values()]
    .toSorted((a, b) => a.slotIdx - b.slotIdx)
    .map((group) => {
      group.items.sort((a, b) => a.fireAtMs - b.fireAtMs);
      return {
        slotIdx: group.slotIdx,
        slotTopPx: group.topPx,
        topPx: toTopPx(group.items[0]!.fireAtMs),
        items: group.items,
      };
    });
  for (let i = fullGroups.length - 2; i >= 0; i -= 1) {
    const cur = fullGroups[i]!;
    const next = fullGroups[i + 1]!;
    if (next.topPx - cur.topPx < TIMELINE_EVENT_ROW_HEIGHT_PX) {
      cur.topPx = Math.max(cur.slotTopPx, next.topPx - TIMELINE_EVENT_ROW_HEIGHT_PX);
    }
  }

  for (const group of fullGroups) {
    rows.push({
      kind: "event_row",
      key:
        group.items.length === 1
          ? group.items[0]!.id
          : `row:${group.slotIdx}:${group.items.length}`,
      topPx: group.topPx,
      items: group.items,
    });
  }

  const firstHeartbeatSlot = Math.floor(clampMs / compactSlotMs);
  const firstHeartbeatTop = toTopPx(clampMs);
  const mergeSecondHeartbeatSlot =
    toTopPx((firstHeartbeatSlot + 1) * compactSlotMs) - firstHeartbeatTop <
    TIMELINE_HEARTBEAT_RULE_HEIGHT_PX;

  const heartbeatSlotMap = new Map<
    number,
    {
      readonly slotIdx: number;
      readonly topPx: number;
      readonly items: Array<EventQueueTimelineItem>;
    }
  >();
  for (const item of heartbeatItems) {
    const effectiveMs = Math.max(clampMs, item.fireAtMs);
    let slotIdx = Math.floor(effectiveMs / compactSlotMs);
    if (mergeSecondHeartbeatSlot && slotIdx === firstHeartbeatSlot + 1) {
      slotIdx = firstHeartbeatSlot;
    }
    const existing = heartbeatSlotMap.get(slotIdx);
    if (existing) {
      existing.items.push(item);
    } else {
      heartbeatSlotMap.set(slotIdx, {
        slotIdx,
        topPx:
          slotIdx === firstHeartbeatSlot ? firstHeartbeatTop : toTopPx(slotIdx * compactSlotMs),
        items: [item],
      });
    }
  }

  const heartbeatGroups = [...heartbeatSlotMap.values()]
    .toSorted((a, b) => a.slotIdx - b.slotIdx)
    .map((cluster) => {
      cluster.items.sort((a, b) => a.fireAtMs - b.fireAtMs);
      return {
        slotIdx: cluster.slotIdx,
        slotTopPx: cluster.topPx,
        topPx: toTopPx(cluster.items[0]!.fireAtMs),
        items: cluster.items,
      };
    });
  for (let i = heartbeatGroups.length - 2; i >= 0; i -= 1) {
    const cur = heartbeatGroups[i]!;
    const next = heartbeatGroups[i + 1]!;
    if (next.topPx - cur.topPx < TIMELINE_HEARTBEAT_RULE_HEIGHT_PX) {
      cur.topPx = Math.max(cur.slotTopPx, next.topPx - TIMELINE_HEARTBEAT_RULE_HEIGHT_PX);
    }
  }

  for (const cluster of heartbeatGroups) {
    rows.push({
      kind: "heartbeat_rule",
      key: `hb:${cluster.slotIdx}:${cluster.items.length}`,
      topPx: cluster.topPx,
      items: cluster.items,
    });
  }

  return rows.toSorted((a, b) => a.topPx - b.topPx);
}

export function formatRelativeFutureTime(
  fireAtMs: number,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const diffMs = fireAtMs - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return resolve(msg("Due now"));
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return resolve(msg("in {mins}m"), { mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0
      ? resolve(msg("in {hours}h {mins}m"), { hours, mins: remMins })
      : resolve(msg("in {hours}h"), { hours });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? resolve(msg("in {days}d {hours}h"), { days, hours: remHours })
    : resolve(msg("in {days}d"), { days });
}

export function matchesEventQueueScope(
  item: Pick<EventQueueTimelineItem, "scopeKind" | "scopeId">,
  filter: EventQueueScopeFilter,
): boolean {
  if (filter.kind === "all") return true;
  if (filter.kind === "global") return item.scopeKind === "global";
  if (filter.kind === "thread") return item.scopeKind === "thread";
  if (filter.kind === "bot") {
    if (!filter.botId) return item.scopeKind === "bot";
    return item.scopeKind === "bot" && item.scopeId === filter.botId;
  }
  if (!filter.roomId) return item.scopeKind === "channel";
  return item.scopeKind === "channel" && item.scopeId === filter.roomId;
}

export function sortEventQueueTimeline(
  items: ReadonlyArray<EventQueueTimelineItem>,
): ReadonlyArray<EventQueueTimelineItem> {
  return [...items].sort((left, right) => {
    if (left.fireAtMs !== right.fireAtMs) return left.fireAtMs - right.fireAtMs;
    return left.title.localeCompare(right.title);
  });
}
