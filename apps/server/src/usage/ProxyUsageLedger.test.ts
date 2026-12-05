import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import migrateProxyUsageRequests from "../persistence/Migrations/117_ProxyUsageRequests.ts";
import * as ProxyUsageRequests from "../persistence/ProxyUsageRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProxyUsageLedger from "./ProxyUsageLedger.ts";
import {
  decodeProxyUsageRequestsPage,
  proxyUsageRow,
  proxyUsageTag,
  withProxyUsageTagHeader,
  type ProxyUsageRequest,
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
const request = (seq: number, input: number, agentId: string | null = null): ProxyUsageRequest => ({
  ...contractPage.requests[0]!,
  seq,
  tag,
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
  it.effect("decodes the contract's example page and maps its tokens onto T3's totals", () =>
    Effect.gen(function* () {
      const page = yield* decodeProxyUsageRequestsPage(contractPage);
      expect(page.next_cursor).toBe(48213);
      expect(proxyUsageRow(page.requests[0]!, "t3:1:env-uuid:", 1_000)).toEqual({
        threadId: "thread-uuid",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        agentId: null,
        startedAtMs: Date.parse("2026-12-05T11:20:01.118Z") - 1_000,
        finishedAtMs: Date.parse("2026-12-05T11:20:09.541Z") - 1_000,
        totals: {
          uncachedInputTokens: 1200,
          cachedInputTokens: 84000,
          cacheCreationTokens: 3100,
          outputTokens: 950,
          reasoningTokens: 400,
        },
      });
    }),
  );

  it("keeps a thread id with colons whole and replaces only the tag line among custom headers", () => {
    expect(tag).toBe(`t3:1:env-1:claudeAgent:claudeAgent:${thread}`);
    expect(withProxyUsageTagHeader("X-Team: core\nx-usage-tag: stale\r\nX-Other: 1", tag)).toBe(
      `X-Team: core\nX-Other: 1\nX-Usage-Tag: ${tag}`,
    );
  });
});

function harness(serve: (url: URL) => Response) {
  const queries: Array<string> = [];
  const http = HttpClient.make((incoming) =>
    Effect.sync(() => {
      const url = new URL(incoming.url);
      queries.push(url.search);
      return HttpClientResponse.fromWeb(incoming, serve(url));
    }),
  );
  const layer = Layer.merge(
    Layer.effect(ProxyUsageLedger.ProxyUsageLedger, ProxyUsageLedger.make),
    Layer.effect(ProxyUsageLedger.ProxyUsageTagging, ProxyUsageLedger.makeTagging),
  ).pipe(
    Layer.provide([
      ProxyUsageRequests.layer,
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317/management.html",
            managementKey: "secret",
            enabled: true,
          },
        },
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

describe("ProxyUsageLedger", () => {
  it.effect(
    "imports pages once, resumes from its cursor, and restarts when the ledger is recreated",
    () => {
      let ledgerId = "ledger-a";
      const pages = new Map<string, unknown>([
        ["0", { requests: [request(1, 10), request(2, 0)], next_cursor: 2, has_more: true }],
        ["2", { requests: [request(3, 30, "native-subagent")], next_cursor: 3, has_more: false }],
      ]);
      const { queries, layer } = harness((url) => {
        const after = url.searchParams.get("after")!;
        const page = pages.get(after) ?? {
          requests: [],
          next_cursor: Number(after),
          has_more: false,
        };
        return Response.json({
          ...contractPage,
          ledger_id: ledgerId,
          // The hub's clock runs a minute ahead of T3's test clock, which starts at zero.
          server_time: "1970-01-01T00:01:00.000Z",
          ...page,
        });
      });
      return Effect.gen(function* () {
        const ledger = yield* ProxyUsageLedger.ProxyUsageLedger;
        yield* ledger.sync;
        const rows = yield* ledger.rowsForThreads([thread]);
        expect(rows.map((row) => [row.totals.uncachedInputTokens, row.agentId])).toEqual([
          [10, null],
          [30, "native-subagent"],
        ]);
        expect(rows[0]!.startedAtMs).toBe(
          Date.parse(contractPage.requests[0]!.started_at) - 60_000,
        );

        yield* ledger.sync;
        ledgerId = "ledger-b";
        yield* ledger.sync;
        expect(queries.map((query) => new URLSearchParams(query).get("after"))).toEqual([
          "0",
          "2",
          "3",
          "3",
          "0",
          "2",
        ]);
        expect(new URLSearchParams(queries[0]).get("tag_prefix")).toBe("t3:1:env-1:");
        // The recreated ledger's rows reuse sequence numbers without replacing the old ones.
        expect(yield* ledger.rowsForThreads([thread])).toHaveLength(4);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("tags only an endpoint on a hub whose ledger answers", () => {
    let status = 503;
    const { layer } = harness(() =>
      status === 200
        ? Response.json({ ...contractPage, requests: [] })
        : Response.json({ error: "request_ledger_disabled" }, { status }),
    );
    const input = {
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: claude,
      threadId: thread,
    };
    return Effect.gen(function* () {
      const tagging = yield* ProxyUsageLedger.ProxyUsageTagging;
      expect(yield* tagging.tagFor({ ...input, baseUrl: "http://hub.test:8317" })).toBeNull();
      status = 200;
      expect(yield* tagging.tagFor({ ...input, baseUrl: "http://other.test:8317" })).toBeNull();
      // A refusal is remembered briefly, then checked again.
      expect(yield* tagging.tagFor({ ...input, baseUrl: "http://hub.test:8317" })).toBeNull();
      yield* TestClock.adjust("61 seconds");
      expect(yield* tagging.tagFor({ ...input, baseUrl: "http://hub.test:8317/" })).toBe(tag);
    }).pipe(Effect.provide(layer));
  });
});
