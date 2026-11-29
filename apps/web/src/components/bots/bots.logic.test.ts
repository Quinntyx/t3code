import {
  BotCategoryId,
  BotId,
  BotRoomId,
  ProviderInstanceId,
  type Bot,
  type BotCategory,
  type BotRoom,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import {
  detectActiveMentionQuery,
  filterVisibleBotMessages,
  formatBotLifetimeDisplay,
  formatContextReleaseCountdown,
  groupBotsAndRoomsByCategory,
  insertMentionHandle,
  resolveBotPresenceStatus,
} from "./bots.logic";

const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  id: BotId.make("bot:1"),
  handle: "ops",
  name: "Ops Bot",
  description: "Watches deploys",
  avatarEmoji: "🤖",
  accentColor: "sky",
  categoryId: BotCategoryId.make("cat:dms"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
  fallbackModelSelections: [],
  foldingModelSelection: null,
  personaPrompt: "",
  runtimeMode: "full-access",
  defaultThreadLifetimeMinutes: 45,
  contextReleaseGraceMinutes: 15,
  dmThreadId: null,
  dmContextReleaseAfter: null,
  hasActiveHeartbeat: false,
  hasActiveDreaming: false,
  presence: "reactive",
  memory: {
    coreMemory: "",
    openItches: "",
    recentJournal: "",
    threadIndex: "",
    updatedAt: null,
  },
  unreadCount: 0,
  pendingSilentCount: 0,
  activeThreadCount: 0,
  lastUserMessageAt: null,
  lastActivityAt: null,
  lastReadAt: null,
  lastReflectionAt: null,
  archived: false,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  ...overrides,
});

describe("bots.logic", () => {
  it("resolves Discord-style presence statuses from working and heartbeat state", () => {
    expect(
      resolveBotPresenceStatus(makeBot({ presence: "working", hasActiveHeartbeat: true })),
    ).toBe("working");
    expect(resolveBotPresenceStatus(makeBot({ presence: "idle", hasActiveHeartbeat: true }))).toBe(
      "active",
    );
    expect(
      resolveBotPresenceStatus(makeBot({ presence: "reactive", hasActiveHeartbeat: false })),
    ).toBe("reactive");
    expect(
      resolveBotPresenceStatus(makeBot({ presence: "needs_attention", hasActiveHeartbeat: false })),
    ).toBe("attention");
  });

  it("hides monologue messages unless explicitly toggled on", () => {
    const messages = [
      {
        id: "m1" as never,
        botId: BotId.make("bot:1"),
        roomId: null,
        role: "bot" as const,
        visibility: "monologue" as const,
        kind: "inner_monologue" as const,
        text: "Thinking silently...",
        runId: null,
        threadId: null,
        actionRef: null,
        createdAt: "2026-11-29T00:00:00.000Z",
      },
      {
        id: "m2" as never,
        botId: BotId.make("bot:1"),
        roomId: null,
        role: "bot" as const,
        visibility: "visible" as const,
        kind: "bot_message" as const,
        text: "Build is green!",
        runId: null,
        threadId: null,
        actionRef: null,
        createdAt: "2026-11-29T00:00:01.000Z",
      },
    ];
    expect(filterVisibleBotMessages(messages, false).map((m) => m.id)).toEqual(["m2"]);
    expect(filterVisibleBotMessages(messages, true).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("detects and inserts @handle mentions in room composer without mangling surrounding text", () => {
    const text = "Hey @op please review";
    const active = detectActiveMentionQuery(text, 7);
    expect(active).toEqual({ query: "op", startIndex: 4, endIndex: 7 });
    const inserted = insertMentionHandle(text, active!, "ops");
    expect(inserted.nextText).toBe("Hey @ops  please review");
    expect(inserted.nextCaret).toBe(9);
    expect(detectActiveMentionQuery("email@ops", 9)).toBeNull();
  });

  it("groups bots and rooms into categories and filters by search query", () => {
    const categories: ReadonlyArray<BotCategory> = [
      {
        id: BotCategoryId.make("cat:dms"),
        name: "DMs",
        position: 0,
        collapsed: false,
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
      },
      {
        id: BotCategoryId.make("cat:channels"),
        name: "Channels",
        position: 1,
        collapsed: false,
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
      },
    ];
    const rooms: ReadonlyArray<BotRoom> = [
      {
        id: BotRoomId.make("room:1"),
        slug: "ai-stuff",
        name: "ai-stuff",
        description: "Models & evals",
        categoryId: BotCategoryId.make("cat:channels"),
        projectId: null,
        leadBotId: null,
        memberBotIds: [BotId.make("bot:1")],
        unreadCount: 2,
        lastMessageAt: null,
        lastReadAt: null,
        archived: false,
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
      },
    ];

    const all = groupBotsAndRoomsByCategory({
      categories,
      bots: [makeBot()],
      rooms,
      searchQuery: "",
    });
    expect(all).toHaveLength(2);
    expect(all[0]!.bots).toHaveLength(1);
    expect(all[1]!.rooms).toHaveLength(1);

    const filtered = groupBotsAndRoomsByCategory({
      categories,
      bots: [makeBot()],
      rooms,
      searchQuery: "ai-stuff",
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.rooms[0]!.slug).toBe("ai-stuff");

    const fallback = groupBotsAndRoomsByCategory({
      categories: [],
      bots: [makeBot()],
      rooms,
      searchQuery: "",
    });
    expect(fallback).toHaveLength(2);
    expect(fallback[0]!.bots).toHaveLength(1);
    expect(fallback[1]!.rooms).toHaveLength(1);
  });

  it("formats thread lifetime and deferred context release countdowns", () => {
    const nowMs = Date.parse("2026-11-29T00:00:00.000Z");
    const urgent = formatBotLifetimeDisplay(
      {
        threadId: "t:1" as never,
        botId: BotId.make("bot:1"),
        originRoomId: null,
        lifetimeMinutes: 30,
        assignedAt: "2026-11-28T23:34:00.000Z",
        expiresAt: "2026-11-29T00:04:00.000Z",
        expiredAt: null,
        settledAt: null,
        lifetimeEventId: null,
        episodeSummary: null,
      },
      nowMs,
      m,
    );
    expect(urgent?.tone).toBe("urgent");
    expect(formatContextReleaseCountdown("2026-11-29T00:12:00.000Z", nowMs, m)).toBeTruthy();
  });
});
