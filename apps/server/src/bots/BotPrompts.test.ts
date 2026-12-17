import { describe, expect, it } from "@effect/vitest";
import { BotId, BotRoomId, ThreadId } from "@t3tools/contracts";

import {
  BOT_PROMPT_MAX_PENDING_EVENTS,
  buildBotTurnPrompt,
  buildWorkerThreadBotContext,
  matchesEventFilters,
  matchesEventPattern,
  mergeEpisodesIntoMemoryDeterministically,
  parseBotMentions,
  slugifyBotHandle,
  slugifyRoomSlug,
  upsertMarkdownSection,
} from "./BotPrompts.ts";

describe("BotPrompts", () => {
  it("parses @handle mentions case-insensitively with Markdown emphasis parity and without links, URLs, fences, or email addresses", () => {
    const known = new Set(["ops", "reviewer"]);
    const matched = parseBotMentions(
      "Hey @Ops, **@ops**, _@ops_, ~~@reviewer~~, and FYI:@REVIEWER, cc alice@ops.example.com, https://example.com/?@ops, ~~~\n@ops\n~~~",
      known,
    );
    expect(matched).toEqual(["ops", "reviewer"]);
    expect(
      parseBotMentions("**@ops** and *@reviewer* and _@ops_ and ~~@reviewer~~", known),
    ).toEqual(["ops", "reviewer"]);
    expect(
      parseBotMentions(
        "[@ops](https://example.com)\n[@reviewer][ref]\n[ref]: https://example.com/@ops\n<https://example.com/@ops>\nfoo_@ops\nhttps://example.com/?@ops\n~~~\n@reviewer\n~~~",
        known,
      ),
    ).toEqual([]);
  });

  it("slugifies bot handles and room slugs safely", () => {
    expect(slugifyBotHandle("Release Manager!!")).toBe("release-manager");
    expect(slugifyRoomSlug("AI / Stuff #1")).toBe("ai-stuff-1");
  });

  it("matches exact, prefix-wildcard, and global event type patterns", () => {
    expect(matchesEventPattern("*", "timer.heartbeat")).toBe(true);
    expect(matchesEventPattern("webhook.*", "webhook.github")).toBe(true);
    expect(matchesEventPattern("webhook.*", "timer.heartbeat")).toBe(false);
    expect(matchesEventPattern("thread.lifetime_expired", "thread.lifetime_expired")).toBe(true);
    expect(matchesEventPattern("thread.lifetime_expired", "thread.settled")).toBe(false);
  });

  it("evaluates nested JSON filter predicates with equals and case-insensitive contains", () => {
    const payload = {
      repo: { name: "quinntyx/t3code", branch: "main" },
      status: "failed",
    };
    expect(
      matchesEventFilters(payload, [
        { fieldPath: "repo.branch", equals: "main" },
        { fieldPath: "repo.name", contains: "T3CODE" },
      ]),
    ).toBe(true);
    expect(matchesEventFilters(payload, [{ fieldPath: "repo.branch", equals: "dev" }])).toBe(false);
    expect(matchesEventFilters(payload, [{ fieldPath: "missing.key", equals: "x" }])).toBe(false);
    expect(matchesEventFilters(payload, [{ fieldPath: "toString", contains: "function" }])).toBe(
      false,
    );
    expect(
      matchesEventFilters(payload, [{ fieldPath: "repo.constructor", contains: "Object" }]),
    ).toBe(false);
  });

  it("injects owning bot, origin channel, lifetime deadline, and reporting tools into worker context", () => {
    const roomContext = buildWorkerThreadBotContext({
      botId: "bot:ops",
      botName: "Ops Bot",
      botHandle: "ops",
      originRoom: { id: "room:prod", slug: "prod-alerts", name: "Prod Alerts" },
      lifetimeMinutes: 30,
      expiresAt: "2026-11-29T04:00:00.000Z",
    });
    expect(roomContext).toContain("<bot_worker_context>");
    expect(roomContext).toContain("Ops Bot (@ops, botId=bot:ops)");
    expect(roomContext).toContain("#prod-alerts (Prod Alerts, roomId=room:prod)");
    expect(roomContext).toContain("30m (expires at 2026-11-29T04:00:00.000Z)");
    expect(roomContext).toContain("notify_bot");
    expect(roomContext).toContain("event_list_upcoming");

    const dmContext = buildWorkerThreadBotContext({
      botId: "bot:ops",
      botName: "Ops Bot",
      botHandle: "ops",
      originRoom: null,
      lifetimeMinutes: null,
      expiresAt: null,
    });
    expect(dmContext).toContain("direct message with @ops");
    expect(dmContext).toContain("lifetime_budget: none");
  });

  it("builds channel-aware turn prompts and caps pending inbox events", () => {
    const pendingEvents = Array.from({ length: BOT_PROMPT_MAX_PENDING_EVENTS + 4 }, (_, i) => ({
      id: `bevt:${i}` as never,
      botId: BotId.make("bot:1"),
      roomId: null,
      source: "timer" as const,
      urgency: "silent" as const,
      threadId: null,
      projectId: null,
      title: `Event ${i}`,
      body: `Body ${i}`,
      eventStreamId: null,
      createdAt: "2026-11-29T03:00:00.000Z",
      deliveredAt: null,
      digestedAt: null,
    }));

    const prompt = buildBotTurnPrompt({
      bot: {
        id: BotId.make("bot:1"),
        handle: "ops",
        name: "Ops",
        personaPrompt: "",
        memory: {
          markdown: "## Core Memory\n\nCore notes\n\n## Notes\n\nFix flaky CI",
          updatedAt: null,
        },
      },
      trigger: "heartbeat",
      nowIso: "2026-11-29T03:05:00.000Z",
      lastUserMessageAt: null,
      lastActivityAt: null,
      channels: [
        {
          roomId: BotRoomId.make("room:1"),
          slug: "backend",
          name: "Backend",
          projectName: "t3code",
          pendingInboxCount: 1,
        },
      ],
      pendingEvents,
      ownedThreads: [],
    });

    expect(prompt).toContain("#backend");
    expect(prompt).toContain("Event 0");
    expect(prompt).toContain(`Event ${BOT_PROMPT_MAX_PENDING_EVENTS - 1}`);
    expect(prompt).not.toContain(`Event ${BOT_PROMPT_MAX_PENDING_EVENTS}`);
    expect(prompt).toContain("4 more");
  });

  it("prepends newest episodes first in Thread Index while preserving existing Markdown sections", () => {
    const updated = mergeEpisodesIntoMemoryDeterministically(
      {
        markdown: [
          "## Core Memory",
          "",
          "Existing core",
          "",
          "## Recent Journal",
          "",
          "- Older journal entry",
          "",
          "## Thread Index",
          "",
          "- [thread:t-old] Older settled thread",
        ].join("\n"),
        updatedAt: null,
      },
      [
        {
          threadId: ThreadId.make("t-new"),
          threadTitle: "Fresh migration",
          projectName: "t3code",
          occurredDate: "2026-11-29",
          userAndDynamic: "User prefers separate DB",
          frictionAndAnnoyances: "Audit webhook retries",
          unfinishedBusiness: "",
          episodeSummary: "Migrated DB cleanly",
        },
      ],
    );

    const newPos = updated.markdown.indexOf("[thread:t-new]");
    const oldPos = updated.markdown.indexOf("[thread:t-old]");
    expect(updated.markdown).toContain("## Core Memory");
    expect(updated.markdown).toContain("Existing core");
    expect(newPos).toBeGreaterThanOrEqual(0);
    expect(oldPos).toBeGreaterThan(newPos);
    expect(updated.markdown).toContain("Audit webhook retries");
  });

  it("upsertMarkdownSection ignores headings inside fenced code blocks and preserves indentation", () => {
    const original = [
      "## Notes",
      "",
      "  - Indented note",
      "",
      "```md",
      "## Not a section header",
      "```",
      "",
      "## Thread Index",
      "",
      "- Old entry [thread:t-old]",
    ].join("\n");
    const updated = upsertMarkdownSection(original, "Notes", ["- New note"], {
      maxLines: 30,
    });
    expect(updated).toContain("  - Indented note");
    expect(updated).toContain("## Not a section header");
    expect(updated).toContain("## Thread Index");
    expect(updated).toContain("- Old entry [thread:t-old]");
  });
});
