import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import migrateProxyUsageRequests from "../persistence/Migrations/117_ProxyUsageRequests.ts";
import * as ProxyUsageRequests from "../persistence/ProxyUsageRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProxyUsageLedger from "./ProxyUsageLedger.ts";
import {
  decodeProxyUsageRequest,
  decodeProxyUsageRequestsPage,
  proxyUsageRecord,
  proxyUsageTag,
  servedByHub,
  withProxyUsageTagHeader,
  type ProxyUsageRequest,
  type ProxyUsageRow,
} from "./proxyUsage.ts";
// The example body from wire contract v1, shared byte for byte with CLIProxyAPI's tests.
import contractPage from "./testFixtures/proxyUsageRequestsPage.json" with { type: "json" };

const environmentId = EnvironmentId.make("env-1");
const claude = ProviderInstanceId.make("claudeAgent");
const thread = ThreadId.make("thread:delegated-task:command%3Aabc");
const tag = proxyUsageTag({
  environmentId,
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: claude,
  threadId: thread,
})!;
const request = (
  seq: number,
  input: number,
  agentId: string | null = null,
  requestTag = tag,
): ProxyUsageRequest => ({
  ...contractPage.requests[0]!,
  seq,
  tag: requestTag,
  agent_id: agentId,
  tokens: {
    quality: "complete",
    input_uncached: input,
    cache_read: 0,
    cache_write: 0,
    output: 0,
    reasoning: 0,
    unclassified: 0,
  },
});

describe("proxy usage wire contract", () => {
  it.effect("decodes the contract's example page into a stored record", () =>
    Effect.gen(function* () {
      const page = yield* decodeProxyUsageRequestsPage(contractPage);
      expect(page.next_cursor).toBe(48213);
      const row = Option.getOrThrow(decodeProxyUsageRequest(page.requests[0]));
      const record = proxyUsageRecord(page.ledger_id, row, "t3:1:env-uuid:");
      expect(record).toMatchObject({
        ledgerId: "0b6f6f0e-3c56-4d0c-9a53-3f2f8a1f5a11",
        seq: 48213,
        threadId: "thread-uuid",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        responseId: "msg_01ABC",
        model: "claude-opus-5-5",
        startedAtMs: Date.parse("2026-12-05T11:20:01.118Z"),
        finishedAtMs: Date.parse("2026-12-05T11:20:09.541Z"),
      });
    }),
  );

  it("drops rows it cannot attribute and keeps empty ones, which still match a response", () => {
    expect(
      proxyUsageRecord("l", request(1, 5, null, "t3:1:env-1:Bad Driver:x:t"), "t3:1:env-1:"),
    ).toBeNull();
    expect(
      proxyUsageRecord("l", request(1, 5, null, "t3:1:other:claudeAgent:c:t"), "t3:1:env-1:"),
    ).toBeNull();
    expect(proxyUsageRecord("l", { ...request(1, 5), started_at: null }, "t3:1:env-1:")).toBeNull();
    expect(proxyUsageRecord("l", request(1, 0), "t3:1:env-1:")).not.toBeNull();
  });

  it("keeps a thread id with colons whole and replaces only the tag line among custom headers", () => {
    expect(tag).toBe(`t3:1:env-1:claudeAgent:claudeAgent:${thread}`);
    expect(withProxyUsageTagHeader("X-Team: core\nx-usage-tag: stale\r\nX-Other: 1", tag)).toBe(
      `X-Team: core\nX-Other: 1\nX-Usage-Tag: ${tag}`,
    );
  });

  it("matches an endpoint to a hub by origin and path", () => {
    expect(servedByHub("http://hub.test:8317", "http://hub.test:8317/management.html")).toBe(true);
    expect(servedByHub("https://gw.test/cliproxy/", "https://gw.test/cliproxy")).toBe(true);
    // Another backend under the hub's path is not the hub.
    expect(servedByHub("https://gw.test/cliproxy/v1", "https://gw.test/cliproxy/")).toBe(false);
    expect(servedByHub("https://gw.test/anthropic", "https://gw.test/")).toBe(false);
    expect(servedByHub("https://gw.test/litellm", "https://gw.test/cliproxy")).toBe(false);
    expect(servedByHub("http://other.test:8317", "http://hub.test:8317")).toBe(false);
  });
});

function harness(
  serve: (url: URL) => Response,
  urls: ReadonlyArray<string> = ["http://hub.test:8317/management.html"],
) {
  const queries: Array<URLSearchParams> = [];
  const http = HttpClient.make((incoming) =>
    Effect.sync(() => {
      const url = new URL(incoming.url);
      queries.push(url.searchParams);
      return HttpClientResponse.fromWeb(incoming, serve(url));
    }),
  );
  const layer = Layer.effect(ProxyUsageLedger.ProxyUsageLedger, ProxyUsageLedger.make).pipe(
    Layer.provide([
      ProxyUsageRequests.layer,
      ServerSettings.layerTest({
        usageLimitSources: Object.fromEntries(
          urls.map((url, index) => [
            UsageLimitSourceId.make(`hub-${index}`),
            { kind: "cliproxy" as const, url, managementKey: "secret", enabled: true },
          ]),
        ),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(HttpClient.HttpClient, http),
      NodeCrypto.layer,
    ]),
    Layer.provideMerge(
      Layer.effectDiscard(migrateProxyUsageRequests).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
  return { queries, layer };
}

const totalsByGroup = (
  rows: ReadonlyArray<{ delegate: boolean; totals: { uncachedInputTokens: number } }>,
) => ({
  main: rows
    .filter((row) => !row.delegate)
    .reduce((sum, row) => sum + row.totals.uncachedInputTokens, 0),
  delegates: rows
    .filter((row) => row.delegate)
    .reduce((sum, row) => sum + row.totals.uncachedInputTokens, 0),
});

describe("ProxyUsageLedger", () => {
  it.effect("stores each hub request once, across settings entries and ledger resets", () => {
    let ledgerId = "ledger-a";
    const pages = new Map<string, unknown>([
      ["0", { requests: [request(1, 10), request(2, 0)], next_cursor: 2, has_more: true }],
      ["2", { requests: [request(3, 30, "native-subagent")], next_cursor: 3, has_more: false }],
    ]);
    // Two settings entries for the same hub, as when one is added again under a new name.
    const { queries, layer } = harness(
      (url) => {
        const after = url.searchParams.get("after")!;
        const page = pages.get(after) ?? {
          requests: [],
          next_cursor: Number(after),
          has_more: false,
        };
        return Response.json({ ...contractPage, oldest_seq: 1, ledger_id: ledgerId, ...page });
      },
      ["http://hub.test:8317", "http://hub.test:8317/management.html"],
    );
    return Effect.gen(function* () {
      const ledger = yield* ProxyUsageLedger.ProxyUsageLedger;
      yield* ledger.sync;
      const first = yield* ledger.read([thread]);
      expect(totalsByGroup(first.rows)).toEqual({ main: 10, delegates: 30 });
      expect(first.hubs.get("hub-0")).toEqual({ answering: true, drainedAtMs: 0 });
      expect(queries.every((query) => query.get("tag_prefix") === "t3:1:env-1:")).toBe(true);

      // A later import resumes from the cursor instead of reading everything again.
      const before = queries.length;
      yield* ledger.sync;
      expect(queries.slice(before).map((query) => query.get("after"))).toEqual(["3", "3"]);

      ledgerId = "ledger-b";
      yield* ledger.sync;
      // The recreated ledger's rows reuse sequence numbers without replacing the old ones.
      expect(totalsByGroup((yield* ledger.read([thread])).rows)).toEqual({
        main: 20,
        delegates: 60,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "counts each seen response through its hub row once it arrives, Claude's figures until then",
    () => {
      const answered = (seq: number, responseId: string | null, input: number) => ({
        ...request(seq, input),
        response_id: responseId,
      });
      let page: unknown = {
        // One of the turn's two responses, and a helper call no turn saw.
        requests: [answered(1, "msg_1", 10), answered(2, null, 5)],
        next_cursor: 2,
        has_more: false,
      };
      const { layer } = harness(() =>
        Response.json({ ...contractPage, oldest_seq: 1, ...(page as object) }),
      );
      const turn = ProviderTurnId.make("turn-1");
      const seen = (responseId: string, inputTokens: number) => ({
        responseId,
        threadId: thread,
        providerTurnId: turn,
        sourceId: "hub-0",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claude,
        delegate: false,
        usage: {
          model: "claude-opus-5-5",
          inputTokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
        },
      });
      const summary = (rows: ReadonlyArray<ProxyUsageRow>) =>
        rows
          .map((row) => [
            row.source,
            row.providerTurnId,
            row.unidentified,
            row.totals.uncachedInputTokens,
          ])
          .toSorted((a, b) => Number(a[3]) - Number(b[3]));
      return Effect.gen(function* () {
        const ledger = yield* ProxyUsageLedger.ProxyUsageLedger;
        // Streamed usage only grows; the largest report stands.
        ledger.observe(seen("msg_1", 7));
        ledger.observe(seen("msg_2", 1));
        ledger.observe(seen("msg_2", 8));
        yield* ledger.sync;
        expect(summary((yield* ledger.read([thread])).rows)).toEqual([
          ["hub", null, true, 5],
          ["claude", turn, false, 8],
          ["hub", turn, false, 10],
        ]);
        // A row outside the contract is skipped without holding back the rows after it.
        page = {
          requests: [{ seq: 3, tag, tokens: "unreadable" }, answered(4, "msg_2", 20)],
          next_cursor: 4,
          has_more: false,
        };
        yield* ledger.sync;
        expect(summary((yield* ledger.read([thread])).rows)).toEqual([
          ["hub", null, true, 5],
          ["hub", turn, false, 10],
          ["hub", turn, false, 20],
        ]);
        // A page that does not move past the cursor is refused without storing anything.
        page = { requests: [answered(4, "msg_3", 40)], next_cursor: 4, has_more: false };
        yield* ledger.sync;
        expect((yield* ledger.read([thread])).rows).toHaveLength(3);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "tags only a hub endpoint whose ledger answers, and tells an outage from a ledger left off",
    () => {
      let response = (): Response =>
        Response.json({ error: "request_ledger_disabled" }, { status: 503 });
      const { layer } = harness(() => response());
      const input = {
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claude,
        threadId: thread,
      };
      return Effect.gen(function* () {
        const ledger = yield* ProxyUsageLedger.ProxyUsageLedger;
        expect(yield* ledger.tagFor({ ...input, baseUrl: "http://hub.test:8317" })).toBeNull();
        // A hub with its ledger off holds no tagged requests, so it cannot hold a turn's total back.
        expect((yield* ledger.read([thread])).hubs.has("hub-0")).toBe(false);

        response = () => new Response("gateway restarting", { status: 503 });
        yield* ledger.sync;
        expect((yield* ledger.read([thread])).hubs.get("hub-0")?.answering).toBe(false);

        response = () => Response.json({ ...contractPage, requests: [] });
        expect(yield* ledger.tagFor({ ...input, baseUrl: "http://other.test:8317" })).toBeNull();
        // A refusal is remembered briefly, then checked again.
        expect(yield* ledger.tagFor({ ...input, baseUrl: "http://hub.test:8317" })).toBeNull();
        yield* TestClock.adjust("61 seconds");
        expect(yield* ledger.tagFor({ ...input, baseUrl: "http://hub.test:8317/" })).toEqual({
          tag,
          sourceId: "hub-0",
        });
      }).pipe(Effect.provide(layer));
    },
  );
});
