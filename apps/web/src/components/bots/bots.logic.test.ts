import {
  BotCategoryId,
  BotId,
  BotRoomId,
  EventSourceId,
  ProviderInstanceId,
  type Bot,
  type BotCategory,
  type BotChatMessage,
  type BotRoom,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import { wordsHast } from "../../markdown/wordsHast";
import {
  applyTimelineWheelZoom,
  botAccentClasses,
  botAccentInlineStyles,
  botMentionMarkdownExtensions,
  buildTimelineRulerTicks,
  computeTimelineAnchorTimeMs,
  computeZoomTargetScrollTop,
  defaultEventPatternForSource,
  deriveBotInlineStatus,
  detectActiveMentionQuery,
  expandSourceOccurrences,
  expandTimelineGroupItems,
  filterVisibleBotMessages,
  formatAutoListenerName,
  formatBotLifetimeDisplay,
  formatBotModelDisplayName,
  formatBotThoughtBubble,
  formatContextReleaseCountdown,
  formatEventSourceDisplayName,
  formatEventSourceOptionLabel,
  formatProjectActivitySummary,
  formatQueuedUpdateCount,
  formatRelativeFutureTime,
  formatThinkingIndicatorLabel,
  groupBotMessages,
  groupBotsAndRoomsByCategory,
  insertMentionHandle,
  isSourceDerivedEventTitle,
  layoutTimelineItems,
  sanitizeChannelSlugInput,
  matchesEventQueueFilterDsl,
  matchesEventQueueScope,
  parseEventQueueFilterDsl,
  parseNowMinuteMs,
  planContinuousTimelineZoom,
  reorderSidebarRows,
  resolveBotAccentHex,
  resolveBotPresenceStatus,
  resolveTimelineRuleScale,
  selectNextMissingTraceMessageIds,
  sortEventQueueTimeline,
  summarizeEventContent,
  TIMELINE_MAX_PIXELS_PER_HOUR,
  TIMELINE_MIN_PIXELS_PER_HOUR,
  TIMELINE_PAST_BUFFER_HOURS,
  TIMELINE_TOP_PADDING_PX,
  type EventQueueTimelineItem,
} from "./bots.logic";

const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  id: BotId.make("bot:1"),
  handle: "ops",
  name: "Ops Bot",
  description: "Watches deploys",
  avatarEmoji: "🤖",
  accentColor: "sky",
  categoryId: BotCategoryId.make("cat:crew"),
  position: 0,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
  fallbackModelSelections: [],
  foldingModelSelection: null,
  personaPrompt: "",
  runtimeMode: "full-access",
  defaultThreadLifetimeMinutes: 45,
  contextReleaseGraceMinutes: 15,
  dmThreadId: null,
  dmContextReleaseAfter: null,
  dmContextResetScheduled: false,
  hasActiveHeartbeat: false,
  hasActiveDreaming: false,
  presence: "reactive",
  memory: {
    markdown: "",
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
        id: BotCategoryId.make("cat:crew"),
        name: "Crew",
        position: 0,
        collapsed: false,
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
      },
      {
        id: BotCategoryId.make("cat:rooms"),
        name: "Rooms",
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
        categoryId: BotCategoryId.make("cat:rooms"),
        position: 0,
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
    expect(fallback).toEqual([]);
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

  it("autolinks known @handles in parsed Markdown text nodes without touching code, URLs, or links", () => {
    const collectLinkHrefs = (node: Root | Element): string[] => {
      const hrefs: string[] = [];
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "a" && typeof child.properties.href === "string") {
          hrefs.push(child.properties.href);
        }
        hrefs.push(...collectLinkHrefs(child));
      }
      return hrefs;
    };
    const extensions = botMentionMarkdownExtensions([{ handle: "Ops" }, { handle: "review" }]);
    const mentionHrefs = (md: string) =>
      collectLinkHrefs(
        wordsHast(md, {
          math: false,
          breaks: true,
          escapeHtml: false,
          insights: false,
          extensions,
        }),
      );

    expect(mentionHrefs("hey @ops can you look")).toEqual(["t3-context://v1/bot-mention/Ops"]);
    expect(mentionHrefs("please **@ops**, *@review*, _@ops_, and ~~@review~~ check")).toEqual([
      "t3-context://v1/bot-mention/Ops",
      "t3-context://v1/bot-mention/review",
      "t3-context://v1/bot-mention/Ops",
      "t3-context://v1/bot-mention/review",
    ]);
    expect(mentionHrefs("@ops, ping (@review)!")).toEqual([
      "t3-context://v1/bot-mention/Ops",
      "t3-context://v1/bot-mention/review",
    ]);
    expect(mentionHrefs("FYI:@ops and (@review): check")).toEqual([
      "t3-context://v1/bot-mention/Ops",
      "t3-context://v1/bot-mention/review",
    ]);
    expect(mentionHrefs("mail me at dev@ops.co and ping @unknown")).toEqual(["mailto:dev@ops.co"]);
    expect(mentionHrefs("```\n@ops\n```")).toEqual([]);
    expect(mentionHrefs("~~~\n@ops\n~~~")).toEqual([]);
    expect(mentionHrefs("> ~~~\n> @ops\n> ~~~")).toEqual([]);
    expect(mentionHrefs("- ~~~\n  @ops\n  ~~~")).toEqual([]);
    expect(mentionHrefs("intro\n\n    @ops\n    const x = 1;")).toEqual([]);
    expect(mentionHrefs("run `@ops` and ``use `@ops` here`` now")).toEqual([]);
    expect(mentionHrefs("[docs](https://example.com/@ops)")).toEqual(["https://example.com/@ops"]);
    expect(mentionHrefs("[see @ops status](https://example.com)")).toEqual(["https://example.com"]);
    expect(mentionHrefs("[@ops][profile]\n\n[profile]: https://example.com/profile")).toEqual([
      "https://example.com/profile",
    ]);
    expect(mentionHrefs("https://example.com/?@ops")).toEqual(["https://example.com/?@ops"]);
    expect(botMentionMarkdownExtensions([])).toEqual({});
  });

  it("advances missing trace message hydration across bounded batches past 200 items", () => {
    const turnItems: OrchestrationV2TurnItem[] = Array.from({ length: 205 }, (_, i) => ({
      itemId: `item:${i}` as never,
      runId: "run:1" as never,
      type: "dynamic_tool",
      status: "completed",
      toolName: "t3-code/send_bot_message",
      input: { message: `msg ${i}` },
      output: { messageId: `bmsg:${String(i).padStart(3, "0")}` },
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    })) as unknown as OrchestrationV2TurnItem[];

    const known = new Set<string>(["bmsg:000"]);
    const attempted = new Set<string>();
    const batch1 = selectNextMissingTraceMessageIds(turnItems, known, attempted, 200);
    expect(batch1).toHaveLength(200);
    expect(batch1[0]).toBe("bmsg:001");
    expect(batch1[199]).toBe("bmsg:200");

    for (const id of batch1) attempted.add(id);
    const batch2 = selectNextMissingTraceMessageIds(turnItems, known, attempted, 200);
    expect(batch2).toEqual(["bmsg:201", "bmsg:202", "bmsg:203", "bmsg:204"]);

    for (const id of batch2) attempted.add(id);
    expect(selectNextMissingTraceMessageIds(turnItems, known, attempted, 200)).toEqual([]);

    // Bounded window prevents infinite refetch rotation when >800 unresolved refs exist:
    // even with 850 unresolved items and a 400-item hydration window, once those 400 newest
    // items are attempted, subsequent calls return [].
    const manyItems: OrchestrationV2TurnItem[] = Array.from({ length: 850 }, (_, i) => ({
      itemId: `many:${i}` as never,
      runId: "run:many" as never,
      type: "dynamic_tool",
      status: "completed",
      toolName: "t3-code/send_bot_message",
      input: { message: `msg ${i}` },
      output: { messageId: `manymsg:${String(i).padStart(4, "0")}` },
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    })) as unknown as OrchestrationV2TurnItem[];
    const boundedAttempted = new Set<string>();
    const w1 = selectNextMissingTraceMessageIds(manyItems, new Set(), boundedAttempted, 200, 400);
    expect(w1).toHaveLength(200);
    expect(w1[0]).toBe("manymsg:0450");
    for (const id of w1) boundedAttempted.add(id);
    const w2 = selectNextMissingTraceMessageIds(manyItems, new Set(), boundedAttempted, 200, 400);
    expect(w2).toHaveLength(200);
    expect(w2[199]).toBe("manymsg:0849");
    for (const id of w2) boundedAttempted.add(id);
    expect(
      selectNextMissingTraceMessageIds(manyItems, new Set(), boundedAttempted, 200, 400),
    ).toEqual([]);
  });

  it("derives default listener event patterns that match what each event source emits", () => {
    const base = {
      id: "evtsrc:1" as never,
      name: "My Fancy Source",
      enabled: true,
      scope: { kind: "global" as const },
      defaultUrgency: 3 as const,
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
    expect(
      defaultEventPatternForSource({
        ...base,
        config: { kind: "mcp_push", methodPattern: "notifications/*" },
      }),
    ).toBe("mcp.push.*");
    const longAutoName = formatAutoListenerName("A".repeat(80), "B".repeat(80));
    expect(longAutoName.length).toBeLessThanOrEqual(100);
    expect(longAutoName).toContain(" → ");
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
      label: "Working · 2 open",
      tone: "working",
    });
    expect(derive({ presence: "working" })).toEqual({ label: "Working", tone: "working" });
    expect(derive({ activeThreadCount: 1 })).toEqual({
      label: "1 open thread",
      tone: "active",
    });
    expect(derive({ pendingSilentCount: 3 })).toEqual({
      label: "3 queued updates",
      tone: "active",
    });
    expect(derive({}, 0, 4)).toEqual({ label: "4 active listeners", tone: "idle" });
    expect(derive({})).toEqual({ label: "Idle", tone: "idle" });
  });

  it("formats live thinking labels and thought-bubble summaries", () => {
    expect(formatThinkingIndicatorLabel([])).toBeNull();
    expect(formatThinkingIndicatorLabel(["Ops Bot"])).toBe("Ops Bot is thinking…");
    expect(formatThinkingIndicatorLabel(["Ops Bot", "Code Reviewer"])).toBe(
      "Ops Bot and Code Reviewer are thinking…",
    );
    expect(formatThinkingIndicatorLabel(["Ops Bot", "Code Reviewer", "Docs"])).toBe(
      "3 bots are thinking…",
    );
    expect(formatBotThoughtBubble(makeBot({ presence: "working" }), 0)).toBe("Thinking…");
    expect(formatBotThoughtBubble(makeBot({ activeThreadCount: 2 }), 0)).toBe("2 worker threads");
    expect(formatBotThoughtBubble(makeBot({ pendingSilentCount: 2 }), 0)).toBe("2 queued updates");
    expect(formatBotThoughtBubble(makeBot(), 1)).toBe("Listening to 1 source");
  });

  it("filters event queue items with DSL tokens, summarizes event content, and groups hour slots", () => {
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    const items: Array<EventQueueTimelineItem> = [
      {
        id: "far",
        kind: "queued_event",
        eventCategory: "queued",
        fireAtIso: "2026-11-30T12:00:00.000Z",
        fireAtMs: nowMs + 24 * 60 * 60_000,
        title: "Daily summary",
        contentSummary: "Summarize open PRs",
        subtitle: "Daily summary",
        iconName: "calendar-clock",
        compact: false,
        scopeKind: "global",
        scopeId: null,
        scopeToken: "global",
        scopeLabel: "Global",
        sourceName: null,
        urgency: 3,
      },
      {
        id: "soon",
        kind: "queued_event",
        eventCategory: "heartbeat",
        fireAtIso: "2026-11-29T12:05:00.000Z",
        fireAtMs: nowMs + 5 * 60_000,
        title: "timer.heartbeat",
        contentSummary: "Check inbox",
        subtitle: "timer.heartbeat",
        iconName: "heart-pulse",
        compact: true,
        scopeKind: "bot",
        scopeId: "bot:1",
        scopeToken: "ops",
        scopeLabel: "@ops",
        sourceId: EventSourceId.make("evtsrc:heartbeat:bot:1"),
        sourceName: null,
        sourceDisplayName: "timer.heartbeat",
        urgency: 2,
      },
      {
        id: "mid",
        kind: "timer_source",
        eventCategory: "timer",
        fireAtIso: "2026-11-29T13:00:00.000Z",
        fireAtMs: nowMs + 60 * 60_000,
        title: "deploy.digest",
        contentSummary: "Post staging summary",
        subtitle: "deploy.digest",
        iconName: "timer",
        compact: false,
        scopeKind: "channel",
        scopeId: "room:1",
        scopeToken: "#prod-alerts",
        scopeLabel: "#prod-alerts",
        sourceId: EventSourceId.make("evtsrc:deploy"),
        sourceName: "GitHub Deploy",
        urgency: 5,
      },
    ];

    expect(sortEventQueueTimeline(items).map((item) => item.id)).toEqual(["soon", "mid", "far"]);
    expect(
      items.filter((item) => matchesEventQueueScope(item, { kind: "global" })).map((i) => i.id),
    ).toEqual(["far"]);
    expect(
      items
        .filter((item) => matchesEventQueueScope(item, { kind: "bot", botId: "bot:1" }))
        .map((i) => i.id),
    ).toEqual(["soon"]);

    // DSL filter queries (unnamed persistent source must NOT match source:ephemeral)
    expect(
      items
        .filter((item) =>
          matchesEventQueueFilterDsl(item, parseEventQueueFilterDsl("scope:ops type:heartbeat")),
        )
        .map((i) => i.id),
    ).toEqual(["soon"]);
    expect(
      items
        .filter((item) =>
          matchesEventQueueFilterDsl(
            item,
            parseEventQueueFilterDsl('scope:#prod-alerts urgency:5 source:"GitHub Deploy"'),
          ),
        )
        .map((i) => i.id),
    ).toEqual(["mid"]);
    expect(
      items
        .filter((item) =>
          matchesEventQueueFilterDsl(item, parseEventQueueFilterDsl("source:ephemeral")),
        )
        .map((i) => i.id),
    ).toEqual(["far"]);
    expect(
      items
        .filter((item) =>
          matchesEventQueueFilterDsl(
            item,
            parseEventQueueFilterDsl("source:evtsrc:heartbeat:bot:1"),
          ),
        )
        .map((i) => i.id),
    ).toEqual(["soon"]);
    expect(
      items
        .filter((item) =>
          matchesEventQueueFilterDsl(item, parseEventQueueFilterDsl("source:timer.heartbeat")),
        )
        .map((i) => i.id),
    ).toEqual(["soon"]);

    // Bounded visible window expansion at day 10 + schedule-anchored analytical bucketing
    const day10Start = nowMs + 10 * 24 * 3_600_000;
    const day10WindowEnd = day10Start + 6 * 3_600_000;
    const expandedDay10 = expandSourceOccurrences(
      {
        enabled: true,
        nextFireAt: new Date(nowMs + 15 * 60_000).toISOString(),
        config: { kind: "timer_interval", everyMs: 15 * 60_000, eventType: "timer.heartbeat" },
      },
      day10Start,
      day10WindowEnd,
    );
    expect(expandedDay10).toHaveLength(25);
    expect(expandedDay10[0]).toEqual({ fireAtMs: day10Start, count: 1 });

    // Dense 1-minute timer across overlapping scrolled windows at 1d zoom: buckets stay fixed
    const denseSource = {
      enabled: true,
      nextFireAt: new Date(nowMs).toISOString(),
      config: { kind: "timer_interval" as const, everyMs: 60_000, eventType: "timer.heartbeat" },
    };
    const bucketWidthMs = Math.floor((96 / 28) * 3_600_000);
    const windowA = expandSourceOccurrences(
      denseSource,
      nowMs,
      nowMs + 64 * 3_600_000,
      bucketWidthMs,
    );
    const shiftMs = Math.floor((240 / 28) * 3_600_000);
    const windowB = expandSourceOccurrences(
      denseSource,
      nowMs + shiftMs,
      nowMs + shiftMs + 64 * 3_600_000,
      bucketWidthMs,
    );
    const overlapA = windowA.filter((b) => b.fireAtMs >= nowMs + shiftMs);
    const overlapB = windowB.filter(
      (b) => b.fireAtMs <= nowMs + 64 * 3_600_000 && b.fireAtMs >= nowMs + shiftMs,
    );
    expect(overlapA.length).toBeGreaterThan(10);
    expect(overlapA).toEqual(overlapB);
    expect(windowA[0]!.count).toBeGreaterThan(200);
    expect(windowA[0]!.stepMs).toBe(60_000);

    // Expanding a counted bucket produces every individual inspectable occurrence
    const expandedBucketItems = expandTimelineGroupItems([
      {
        ...items[1]!,
        fireAtMs: windowA[0]!.fireAtMs,
        occurrenceCount: windowA[0]!.count,
        occurrenceStepMs: windowA[0]!.stepMs,
      },
    ]);
    expect(expandedBucketItems).toHaveLength(windowA[0]!.count);
    expect(expandedBucketItems[1]!.fireAtMs - expandedBucketItems[0]!.fireAtMs).toBe(60_000);

    // Fixed-time UTC projection matches server Schedule.ts regardless of local TZ
    const fixedFirst = "2026-11-30T03:00:00.000Z";
    const fixedWindowEnd = Date.parse("2026-12-03T04:00:00.000Z");
    const fixedRuns = expandSourceOccurrences(
      {
        enabled: true,
        nextFireAt: fixedFirst,
        config: {
          kind: "timer_fixed_time",
          timeOfDay: "03:00",
          weekdays: [1, 3], // Mon & Wed UTC
          eventType: "security.audit",
        },
      },
      nowMs,
      fixedWindowEnd,
    );
    expect(fixedRuns.map((entry) => new Date(entry.fireAtMs).toISOString())).toEqual([
      "2026-11-30T03:00:00.000Z", // Mon
      "2026-12-02T03:00:00.000Z", // Wed
    ]);

    const ticks = buildTimelineRulerTicks(nowMs, nowMs, nowMs + 26 * 3_600_000, 180, 15, 60);
    expect(ticks.length).toBeGreaterThan(96);
    expect(ticks.some((tick) => tick.dayLabel !== null)).toBe(true);
    expect(ticks.some((tick) => !tick.isMajor && tick.label === ":15")).toBe(true);
    const day10Ticks = buildTimelineRulerTicks(nowMs, day10Start, day10WindowEnd, 480, 5, 15);
    expect(day10Ticks.length).toBeGreaterThanOrEqual(72);

    // Fixed-threshold rule pop-in ladder: finer rules appear smoothly as pixelsPerHour crosses thresholds
    expect(resolveTimelineRuleScale(20).tickMinutes).toBe(120);
    expect(resolveTimelineRuleScale(32).tickMinutes).toBe(60);
    expect(resolveTimelineRuleScale(72).tickMinutes).toBe(30);
    expect(resolveTimelineRuleScale(180).tickMinutes).toBe(15);
    expect(resolveTimelineRuleScale(400).tickMinutes).toBe(5);
    expect(resolveTimelineRuleScale(900).tickMinutes).toBe(1);
    const minuteTicks = buildTimelineRulerTicks(nowMs, nowMs, nowMs + 10 * 60_000, 960, 1, 5);
    expect(minuteTicks).toHaveLength(11);
    expect(minuteTicks.some((tick) => !tick.isMajor && tick.label === ":01")).toBe(true);

    // Smooth continuous Ctrl+scroll zoom ramps exponentially and clamps cleanly
    expect(applyTimelineWheelZoom(180, -40)).toBeGreaterThan(180);
    expect(applyTimelineWheelZoom(180, 40)).toBeLessThan(180);
    expect(applyTimelineWheelZoom(TIMELINE_MAX_PIXELS_PER_HOUR, -120)).toBe(
      TIMELINE_MAX_PIXELS_PER_HOUR,
    );
    expect(applyTimelineWheelZoom(TIMELINE_MIN_PIXELS_PER_HOUR, 120)).toBe(
      TIMELINE_MIN_PIXELS_PER_HOUR,
    );

    // Cursor-anchored smooth zoom + past buffer preserves exact timestamp under pointer across wide zooms
    expect(computeTimelineAnchorTimeMs(0, TIMELINE_TOP_PADDING_PX, nowMs, 180)).toBe(nowMs);
    expect(computeTimelineAnchorTimeMs(180, TIMELINE_TOP_PADDING_PX, nowMs, 180)).toBe(
      nowMs + 3_600_000,
    );
    const bufferedStartMs = nowMs - TIMELINE_PAST_BUFFER_HOURS * 3_600_000;
    const initialNowScroll15m = TIMELINE_PAST_BUFFER_HOURS * 480;
    const anchorY = 220;
    const anchorAt480 = computeTimelineAnchorTimeMs(
      initialNowScroll15m,
      anchorY,
      bufferedStartMs,
      480,
    );
    const scrollAt28 = computeZoomTargetScrollTop(anchorAt480, bufferedStartMs, 28, anchorY);
    expect(scrollAt28).toBeGreaterThan(0);
    const anchorAt28 = computeTimelineAnchorTimeMs(scrollAt28, anchorY, bufferedStartMs, 28);
    expect(Math.abs(anchorAt28 - anchorAt480)).toBeLessThan(3 * 60_000);

    // Batched wheel burst before commit reuses the first captured cursor anchor against the rendered scale
    const initialZoomState = {
      renderedPixelsPerHour: 180,
      targetPixelsPerHour: 180,
      pendingAnchorMs: null,
      pendingAnchorViewportY: null,
    };
    const burstScrollTop = TIMELINE_PAST_BUFFER_HOURS * 180 + 180;
    const burstStep1 = planContinuousTimelineZoom(
      initialZoomState,
      240,
      burstScrollTop,
      600,
      anchorY,
      bufferedStartMs,
      nowMs,
    );
    expect(burstStep1).not.toBeNull();
    const burstStep2 = planContinuousTimelineZoom(
      burstStep1!.nextState,
      360,
      burstScrollTop,
      600,
      anchorY + 30,
      bufferedStartMs,
      nowMs,
    );
    expect(burstStep2).not.toBeNull();
    expect(burstStep2!.nextState.pendingAnchorMs).toBe(burstStep1!.nextState.pendingAnchorMs);
    expect(burstStep2!.nextState.pendingAnchorViewportY).toBe(anchorY);
    expect(burstStep2!.nextPixelsPerHour).toBe(360);

    // Reversing a wheel burst back to the rendered scale clears pendingAnchorMs
    const revStep1 = planContinuousTimelineZoom(
      initialZoomState,
      240,
      burstScrollTop,
      600,
      anchorY,
      bufferedStartMs,
      nowMs,
    );
    const revStep2 = planContinuousTimelineZoom(
      revStep1!.nextState,
      180,
      burstScrollTop,
      600,
      anchorY,
      bufferedStartMs,
      nowMs,
    );
    expect(revStep2!.nextState.pendingAnchorMs).toBeNull();

    // Isolated future event 59m out in 4h view plots at its real 59m offset, not Now
    const isolated59m = {
      ...items[2]!,
      id: "iso:59m",
      fireAtMs: nowMs + 59 * 60_000,
      fireAtIso: new Date(nowMs + 59 * 60_000).toISOString(),
    };
    const placedIsolated = layoutTimelineItems([isolated59m], nowMs, 64, nowMs);
    expect(placedIsolated).toHaveLength(1);
    expect(placedIsolated[0]!.topPx).toBe(TIMELINE_TOP_PADDING_PX + Math.round((59 / 60) * 64));

    // Local wall-clock ruler ticks land on exact 00:00 midnight across spring DST AND keep
    // both repeated 01:00 hours on 1h zoom across fall-back DST
    const springStart = Date.parse("2026-03-07T06:00:00.000Z");
    const springEnd = Date.parse("2026-03-10T06:00:00.000Z");
    const spring4hTicks = buildTimelineRulerTicks(springStart, springStart, springEnd, 64, 240);
    const springDayTicks = spring4hTicks.filter((tick) => tick.dayLabel !== null);
    expect(springDayTicks.length).toBeGreaterThanOrEqual(2);
    for (const dayTick of springDayTicks) {
      const local = new Date(dayTick.timestampMs);
      expect(local.getHours()).toBe(0);
      expect(local.getMinutes()).toBe(0);
    }
    const fallStart = Date.parse("2026-11-01T04:00:00.000Z");
    const fallEnd = Date.parse("2026-11-01T08:00:00.000Z");
    const fall1hTicks = buildTimelineRulerTicks(fallStart, fallStart, fallEnd, 180, 60);
    expect(fall1hTicks.map((t) => t.timestampMs)).toEqual([
      Date.parse("2026-11-01T04:00:00.000Z"),
      Date.parse("2026-11-01T05:00:00.000Z"),
      Date.parse("2026-11-01T06:00:00.000Z"),
      Date.parse("2026-11-01T07:00:00.000Z"),
      Date.parse("2026-11-01T08:00:00.000Z"),
    ]);

    // Epoch-aligned cross-source stacking stays identical across shifted scroll windows
    const staggeredBase = Date.parse("2026-11-29T03:00:00.000Z");
    const staggeredItems: Array<EventQueueTimelineItem> = [];
    for (let i = 0; i < 6; i += 1) {
      const tsA = staggeredBase + i * 10 * 60_000;
      const tsB = tsA + 5 * 60_000;
      staggeredItems.push(
        { ...items[2]!, id: `a:${i}`, fireAtMs: tsA, fireAtIso: new Date(tsA).toISOString() },
        { ...items[2]!, id: `b:${i}`, fireAtMs: tsB, fireAtIso: new Date(tsB).toISOString() },
      );
    }
    const stackWinA = layoutTimelineItems(staggeredItems, staggeredBase, 480);
    const stackWinB = layoutTimelineItems(
      staggeredItems.filter((it) => it.fireAtMs >= staggeredBase + 5 * 60_000),
      staggeredBase,
      480,
    );
    const midWindowStart = staggeredBase + 15 * 60_000;
    const rowsA = stackWinA.filter((row) => row.items.every((it) => it.fireAtMs >= midWindowStart));
    const rowsB = stackWinB.filter((row) => row.items.every((it) => it.fireAtMs >= midWindowStart));
    expect(rowsA.length).toBeGreaterThan(2);
    expect(rowsA).toEqual(rowsB);

    // Heartbeats render as independent heartbeat_rule rows without forcing normal events into stacks.
    const fullAtHour = {
      ...items[2]!,
      id: "col:full",
      fireAtMs: nowMs + 60 * 60_000,
      fireAtIso: new Date(nowMs + 60 * 60_000).toISOString(),
    };
    const hbSameTime = {
      ...items[1]!,
      id: "col:hb-same",
      fireAtMs: nowMs + 60 * 60_000,
      fireAtIso: new Date(nowMs + 60 * 60_000).toISOString(),
    };
    const placedWithHeartbeat = layoutTimelineItems([fullAtHour, hbSameTime], nowMs, 180);
    expect(placedWithHeartbeat).toHaveLength(2);
    expect(placedWithHeartbeat.some((r) => r.kind === "event_row")).toBe(true);
    expect(placedWithHeartbeat.some((r) => r.kind === "heartbeat_rule")).toBe(true);

    // Overdue item preserves its original fireAtMs while placing at minTopTimestampMs (nowMs)
    const overdueItem = {
      ...items[2]!,
      id: "overdue:1",
      fireAtMs: nowMs - 3 * 3_600_000,
      fireAtIso: new Date(nowMs - 3 * 3_600_000).toISOString(),
    };
    const placedOverdue = layoutTimelineItems([overdueItem], bufferedStartMs, 180, nowMs);
    expect(placedOverdue).toHaveLength(1);
    expect(placedOverdue[0]!.topPx).toBe(
      TIMELINE_TOP_PADDING_PX + TIMELINE_PAST_BUFFER_HOURS * 180,
    );
    expect(placedOverdue[0]!.items[0]!.fireAtMs).toBe(overdueItem.fireAtMs);

    // Simultaneous regular events share one side-by-side event_row; heartbeats stay on their own rule
    const simultaneous = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        ...items[2]!,
        id: `sim:${idx}`,
        fireAtMs: nowMs + 2 * 3_600_000,
        fireAtIso: new Date(nowMs + 2 * 3_600_000).toISOString(),
      })),
      {
        ...items[1]!,
        id: "sim:hb",
        fireAtMs: nowMs + 2 * 3_600_000,
        fireAtIso: new Date(nowMs + 2 * 3_600_000).toISOString(),
      },
    ];
    const placedSim = layoutTimelineItems(simultaneous, nowMs, 72);
    expect(placedSim).toHaveLength(2);
    const simEventRow = placedSim.find((r) => r.kind === "event_row");
    const simHbRow = placedSim.find((r) => r.kind === "heartbeat_rule");
    expect(simEventRow?.topPx).toBe(TIMELINE_TOP_PADDING_PX + 144);
    expect(simEventRow?.items).toHaveLength(10);
    expect(simHbRow?.topPx).toBe(TIMELINE_TOP_PADDING_PX + 144);
    expect(simHbRow?.items.map((e) => e.id)).toEqual(["sim:hb"]);

    const placed = layoutTimelineItems(items, nowMs, 180);
    expect(placed.some((row) => row.kind === "heartbeat_rule")).toBe(true);
    expect(placed.filter((row) => row.kind === "event_row")).toHaveLength(2);

    // Unnamed source display name & distinguishable dropdown option labels (audience + collision suffix)
    expect(
      formatEventSourceDisplayName({
        name: "",
        config: { kind: "timer_interval", everyMs: 900_000, eventType: "timer.heartbeat" },
      }),
    ).toBe("timer.heartbeat");
    const bot1 = { id: BotId.make("bot:1"), handle: "ops" };
    const bot2 = { id: BotId.make("bot:2"), handle: "sec" };
    const hookA = {
      id: EventSourceId.make("evtsrc:aaa1"),
      name: "",
      scope: { kind: "bot" as const, botId: bot1.id },
      config: { kind: "webhook" as const, eventType: "deploy" },
    };
    const hookB = {
      id: EventSourceId.make("evtsrc:bbb2"),
      name: "",
      scope: { kind: "bot" as const, botId: bot2.id },
      config: { kind: "webhook" as const, eventType: "deploy" },
    };
    const hookDup1 = {
      id: EventSourceId.make("evtsrc:ccc3"),
      name: "",
      scope: { kind: "global" as const },
      config: { kind: "webhook" as const, eventType: "deploy" },
    };
    const hookDup2 = {
      id: EventSourceId.make("evtsrc:ddd4"),
      name: "",
      scope: { kind: "global" as const },
      config: { kind: "webhook" as const, eventType: "deploy" },
    };
    expect(formatEventSourceOptionLabel(hookA, [bot1, bot2], [], m, [hookA, hookB])).toBe(
      "deploy (@ops)",
    );
    expect(formatEventSourceOptionLabel(hookB, [bot1, bot2], [], m, [hookA, hookB])).toBe(
      "deploy (@sec)",
    );
    expect(formatEventSourceOptionLabel(hookDup1, [bot1, bot2], [], m, [hookDup1, hookDup2])).toBe(
      "deploy (Global) · #ccc3",
    );
    expect(formatEventSourceOptionLabel(hookDup2, [bot1, bot2], [], m, [hookDup1, hookDup2])).toBe(
      "deploy (Global) · #ddd4",
    );

    // Singular/plural queued updates, Discord channel slug sanitization, message grouping, model display names.
    expect(formatQueuedUpdateCount(1)).toBe("1 queued update");
    expect(formatQueuedUpdateCount(3)).toBe("3 queued updates");
    expect(formatBotThoughtBubble(makeBot({ pendingSilentCount: 1 }), 0)).toBe("1 queued update");
    expect(sanitizeChannelSlugInput("Release Notes!!  v2")).toBe("release-notes-v2");
    expect(formatBotModelDisplayName({ model: "claude-opus-5-5" })).toBe("Opus 5.5");
    expect(formatBotModelDisplayName({ model: "cliproxyapi/gpt-6.2-sol" })).toBe("GPT 6.2 Sol");

    const grouped = groupBotMessages([
      makeMessage({ id: "m1" as BotChatMessage["id"], createdAt: "2026-11-29T00:00:00.000Z" }),
      makeMessage({ id: "m2" as BotChatMessage["id"], createdAt: "2026-11-29T00:01:00.000Z" }),
      makeMessage({
        id: "m3" as BotChatMessage["id"],
        kind: "wakeup_silent",
        createdAt: "2026-11-29T00:02:00.000Z",
      }),
      makeMessage({ id: "m4" as BotChatMessage["id"], createdAt: "2026-11-29T00:02:30.000Z" }),
    ]);
    expect(grouped.map((g) => [g.isGroupStart, g.isGroupEnd])).toEqual([
      [true, false],
      [false, true],
      [true, true],
      [true, true],
    ]);

    // Content summary & custom hex colors & project activity summaries ("Working on", never "Active on")
    expect(
      summarizeEventContent({
        title: "Webhook",
        eventType: "github.deploy",
        payload: { body: "staging-eu-west failed healthcheck" },
      }),
    ).toBe("staging-eu-west failed healthcheck");
    expect(
      summarizeEventContent(
        {
          title: "Webhook: GitHub Deploy Hook",
          eventType: "webhook.deploy",
          payload: {},
        },
        "GitHub Deploy Hook",
      ),
    ).toBe("webhook.deploy");
    expect(isSourceDerivedEventTitle("Deploy rollback requested", "deploy.alert", "Deploy")).toBe(
      false,
    );
    expect(isSourceDerivedEventTitle("Webhook: Deploy", "webhook.deploy", "Deploy")).toBe(true);
    expect(resolveBotAccentHex("#A1B2C3")).toBe("#a1b2c3");
    expect(botAccentInlineStyles("#ff0088").dotStyle).toEqual({ backgroundColor: "#ff0088" });
    expect(
      formatProjectActivitySummary([{ projectName: "t3code", isRunning: false, isWaiting: false }]),
    ).toBe("Open on t3code");
    expect(
      formatProjectActivitySummary([{ projectName: "t3code", isRunning: true, isWaiting: false }]),
    ).toBe("Working on t3code");
    expect(
      formatProjectActivitySummary([{ projectName: "t3code", isRunning: false, isWaiting: true }]),
    ).toBe("Waiting on t3code");
    expect(
      formatProjectActivitySummary([
        { projectName: "schooner", isRunning: false, isWaiting: false },
        { projectName: "t3code", isRunning: true, isWaiting: false },
        { projectName: "QStack", isRunning: false, isWaiting: true },
      ]),
    ).toBe("Waiting on QStack and 2 more");

    expect(formatRelativeFutureTime(nowMs - 5_000, nowMs)).toBe("Due now");
    expect(formatRelativeFutureTime(nowMs + 5 * 60_000, nowMs)).toBe("in 5m");
    expect(formatRelativeFutureTime(nowMs + 90 * 60_000, nowMs)).toBe("in 1h 30m");
  });
});

describe("reorderSidebarRows", () => {
  interface Row {
    readonly key: string;
    readonly categoryId: string | null;
  }

  const keys = (
    lists: ReadonlyMap<string, ReadonlyArray<Row>> | null,
    categoryId: string,
  ): ReadonlyArray<string> => (lists?.get(categoryId) ?? []).map((row) => row.key);

  const sameCategoryRows: ReadonlyArray<Row> = [
    { key: "bot:a", categoryId: "crew" },
    { key: "bot:b", categoryId: "crew" },
    { key: "bot:c", categoryId: "crew" },
  ];

  it("moves a row upward within the same category", () => {
    const lists = reorderSidebarRows({
      rows: sameCategoryRows,
      activeKey: "bot:c",
      overKey: "bot:a",
      targetCategoryId: "crew",
    });
    expect(keys(lists, "crew")).toEqual(["bot:c", "bot:a", "bot:b"]);
  });

  it("moves a row down by one slot within the same category", () => {
    const lists = reorderSidebarRows({
      rows: sameCategoryRows,
      activeKey: "bot:a",
      overKey: "bot:b",
      targetCategoryId: "crew",
    });
    expect(keys(lists, "crew")).toEqual(["bot:b", "bot:a", "bot:c"]);
  });

  it("moves a row to the bottom slot within the same category", () => {
    const lists = reorderSidebarRows({
      rows: sameCategoryRows,
      activeKey: "bot:a",
      overKey: "bot:c",
      targetCategoryId: "crew",
    });
    expect(keys(lists, "crew")).toEqual(["bot:b", "bot:c", "bot:a"]);
  });

  it("moves a row across categories into the hovered slot", () => {
    const rows: ReadonlyArray<Row> = [
      { key: "bot:a", categoryId: "crew" },
      { key: "room:general", categoryId: "channels" },
      { key: "bot:b", categoryId: "crew" },
      { key: "room:ops", categoryId: "channels" },
    ];
    const lists = reorderSidebarRows({
      rows,
      activeKey: "bot:b",
      overKey: "room:general",
      targetCategoryId: "channels",
    });
    expect(keys(lists, "channels")).toEqual(["bot:b", "room:general", "room:ops"]);
    expect(keys(lists, "crew")).toEqual(["bot:a"]);
  });

  it("appends to an empty category when the drop target is the section itself", () => {
    const rows: ReadonlyArray<Row> = [
      { key: "bot:a", categoryId: "crew" },
      { key: "bot:b", categoryId: "crew" },
    ];
    const lists = reorderSidebarRows({
      rows,
      activeKey: "bot:a",
      overKey: null,
      targetCategoryId: "channels",
    });
    expect(keys(lists, "channels")).toEqual(["bot:a"]);
    expect(keys(lists, "crew")).toEqual(["bot:b"]);
  });
});
