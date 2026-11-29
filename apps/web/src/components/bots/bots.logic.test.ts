import {
  BotCategoryId,
  BotId,
  BotRoomId,
  ProviderInstanceId,
  type Bot,
  type BotCategory,
  type BotChatMessage,
  type BotRoom,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import {
  botAccentClasses,
  defaultEventPatternForSource,
  deriveBotInlineStatus,
  detectActiveMentionQuery,
  filterVisibleBotMessages,
  formatBotLifetimeDisplay,
  formatContextReleaseCountdown,
  groupBotsAndRoomsByCategory,
  injectBotMentionLinks,
  insertMentionHandle,
  parseNowMinuteMs,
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

const makeMessage = (overrides: Partial<BotChatMessage> = {}): BotChatMessage => ({
  id: "msg:1" as BotChatMessage["id"],
  botId: BotId.make("bot:1"),
  roomId: null,
  role: "bot",
  visibility: "visible",
  kind: "bot_message",
  text: "hello",
  runId: null,
  threadId: null,
  actionRef: null,
  createdAt: "2026-11-29T00:00:00.000Z",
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
    expect(parseNowMinuteMs("2026-11-29T00:00")).toBe(nowMs);
    expect(parseNowMinuteMs("2026-11-29T00:00:00.000Z")).toBe(nowMs);
  });

  it("exposes literal mention pill and banner classes for every accent color", () => {
    for (const color of ["gray", "rose", "sky", "lime", "fuchsia"] as const) {
      expect(botAccentClasses(color).mentionPill).toContain(`${color}-500/15`);
      expect(botAccentClasses(color).banner).toContain(`from-${color}-500/25`);
    }
  });

  it("links known @handles and leaves code, links, and emails alone", () => {
    const botsByHandle = new Map([
      ["ops", { handle: "Ops" }],
      ["review", { handle: "review" }],
    ]);
    const inject = (text: string) => injectBotMentionLinks(text, botsByHandle);

    expect(inject("hey @ops can you look")).toBe(
      "hey [@Ops](t3-context://v1/bot-mention/Ops) can you look",
    );
    expect(inject("please **@ops** and *@review* check")).toBe(
      "please **[@Ops](t3-context://v1/bot-mention/Ops)** and *[@review](t3-context://v1/bot-mention/review)* check",
    );
    expect(inject("@ops, ping (@review)!")).toBe(
      "[@Ops](t3-context://v1/bot-mention/Ops), ping ([@review](t3-context://v1/bot-mention/review))!",
    );
    expect(inject("mail me at dev@ops.co")).toBe("mail me at dev@ops.co");
    expect(inject("ping @unknown")).toBe("ping @unknown");
    expect(inject("```\n@ops\n```")).toBe("```\n@ops\n```");
    expect(inject("~~~\n@ops\n~~~")).toBe("~~~\n@ops\n~~~");
    expect(inject("intro\n\n    @ops\n    const x = 1;")).toBe(
      "intro\n\n    @ops\n    const x = 1;",
    );
    expect(inject("run `@ops` now")).toBe("run `@ops` now");
    expect(inject("run ``use `@ops` here`` now")).toBe("run ``use `@ops` here`` now");
    expect(inject("run `line 1\n@ops\nline 2` now")).toBe("run `line 1\n@ops\nline 2` now");
    expect(inject("[docs](https://example.com/@ops)")).toBe("[docs](https://example.com/@ops)");
    expect(inject("[see @ops status](https://example.com)")).toBe(
      "[see @ops status](https://example.com)",
    );
    expect(inject("[@Ops](t3-context://v1/bot-mention/Ops) hi")).toBe(
      "[@Ops](t3-context://v1/bot-mention/Ops) hi",
    );
    expect(injectBotMentionLinks("@ops", new Map())).toBe("@ops");
  });

  it("derives default listener event patterns that match what each event source emits", () => {
    const base = {
      id: "evtsrc:1" as never,
      name: "My Fancy Source",
      enabled: true,
      scope: { kind: "global" as const },
      nextFireAt: null,
      lastFiredAt: null,
      fireCount: 0,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    };
    expect(
      defaultEventPatternForSource({
        ...base,
        config: { kind: "mcp_push", methodPattern: "notifications/*" },
      }),
    ).toBe("mcp.push.*");
    expect(
      defaultEventPatternForSource({
        ...base,
        config: { kind: "webhook" },
      }),
    ).toBe("webhook.received");
    expect(
      defaultEventPatternForSource({
        ...base,
        config: { kind: "timer_interval", everyMs: 60_000, eventType: "custom.tick" },
      }),
    ).toBe("custom.tick");
  });

  it("hides system-only message kinds from the chat view", () => {
    const messages = [
      makeMessage({ id: "visible" as BotChatMessage["id"] }),
      makeMessage({
        id: "dream" as BotChatMessage["id"],
        visibility: "monologue",
        kind: "dream_summary",
      }),
      makeMessage({
        id: "dispatch" as BotChatMessage["id"],
        kind: "thread_dispatch",
      }),
    ];
    expect(filterVisibleBotMessages(messages, false).map((message) => message.id)).toEqual([
      "visible",
    ]);
    expect(filterVisibleBotMessages(messages, true)).toHaveLength(3);
  });

  it("derives inline status in attention, working, active, then idle order", () => {
    const derive = (bot: Partial<Bot>, expiredThreadCount = 0, activeListenerCount = 0) =>
      deriveBotInlineStatus({
        bot: makeBot(bot),
        expiredThreadCount,
        activeListenerCount,
      });

    expect(derive({ presence: "error" }, 2)).toEqual({ label: "Error", tone: "attention" });
    expect(derive({ presence: "needs_attention" }, 1)).toEqual({
      label: "1 expired thread",
      tone: "attention",
    });
    expect(derive({ presence: "needs_attention" })).toEqual({
      label: "Needs attention",
      tone: "attention",
    });
    expect(derive({ presence: "working", activeThreadCount: 2 })).toEqual({
      label: "Working · 2 active",
      tone: "working",
    });
    expect(derive({ presence: "working" })).toEqual({ label: "Working", tone: "working" });
    expect(derive({ activeThreadCount: 1 })).toEqual({
      label: "1 active thread",
      tone: "active",
    });
    expect(derive({ pendingSilentCount: 3 })).toEqual({
      label: "3 queued updates",
      tone: "active",
    });
    expect(derive({}, 0, 4)).toEqual({ label: "4 active listeners", tone: "idle" });
    expect(derive({})).toEqual({ label: "Idle", tone: "idle" });
  });
});
