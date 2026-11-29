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
  BotRoom,
  BotThreadLifetime,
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

export function botAccentClasses(color: BotAccentColor) {
  const entry = ACCENT_BY_VALUE.get(color) ?? PROJECT_ICON_COLORS[0]!;
  return {
    dot: entry.swatchClassName,
    text: entry.className,
    badge: `border-border/80 bg-muted/40 ${entry.className}`,
  };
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

export function filterVisibleBotMessages(
  messages: ReadonlyArray<BotChatMessage>,
  showMonologue: boolean,
): ReadonlyArray<BotChatMessage> {
  if (showMonologue) return messages;
  return messages.filter((message) => message.visibility === "visible");
}

export interface BotLifetimeDisplay {
  readonly label: string;
  readonly tone: "active" | "urgent" | "expired" | "settled";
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
