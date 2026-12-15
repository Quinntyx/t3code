import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { makeCliproxyApi } from "./cliproxyApi.ts";
// Bodies the built CLIProxyAPI served for its own Go fixtures (feat/alias-model-routes).
import v8Management from "./testFixtures/cliproxyV8Management.json" with { type: "json" };

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const claudeAccounts = accounts.map((account) => ({ ...account, provider: "claude" }));
// A hub whose v8 discovery lists Claude and serves `reported` as its usage accounts.
const claudeHub = (reported: ReadonlyArray<unknown>) => ({
  providers: { providers: [{ id: "claude", name: "Claude", usage_supported: true }] },
  usage: { claude: { provider_id: "claude", accounts: reported } },
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown };
    cooldownStatus?: number;
    cooldownStatuses?: Record<string, number>;
    authFilesStatus?: number;
    /** Omitted for a hub without v8 discovery, which answers 404. */
    v8?: {
      readonly providersStatus?: number;
      readonly providers: unknown;
      readonly usage: Record<string, unknown>;
      readonly usageStatus?: Record<string, number>;
      readonly models?: unknown;
    };
    models?: (name: string) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/v8/management/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.v8?.models === undefined
            ? Response.json({}, { status: 404 })
            : Response.json(options.v8.models),
        );
      const v8 = path.match(/\/v8\/management\/providers(?:\/([^/]+)\/usage)?$/);
      if (v8) {
        expect(request.method).toBe("GET");
        const usage = v8[1] === undefined ? undefined : decodeURIComponent(v8[1]);
        if (!options.v8)
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
        return HttpClientResponse.fromWeb(
          request,
          usage === undefined
            ? Response.json(options.v8.providers, { status: options.v8.providersStatus ?? 200 })
            : Response.json(options.v8.usage[usage] ?? { error: "unknown provider" }, {
                status: options.v8.usageStatus?.[usage] ?? (usage in options.v8.usage ? 200 : 404),
              }),
        );
      }
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { files: options.accounts ?? accounts },
            { status: options.authFilesStatus ?? 200 },
          ),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            {},
            {
              status: options.cooldownStatuses?.[body!.auth_index] ?? options.cooldownStatus ?? 200,
            },
          ),
        );
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

const unreachableHub = (
  fail: (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  ) => HttpClientError.HttpClientError,
) =>
  makeCliproxyApi.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.fail(fail(request))),
    ),
    Effect.provide(NodeCrypto.layer),
  );

describe("CLIProxyAPI hub failures", () => {
  it.effect("names the TLS code when the hub's certificate is not trusted", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              // Node's fetch wraps the TLS error, which carries the code, in a generic TypeError.
              cause: new TypeError("fetch failed", {
                cause: Object.assign(new Error("unable to get local issuer certificate"), {
                  code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
                }),
              }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
      expect(error.detail).toContain("NODE_EXTRA_CA_CERTS");
    }),
  );

  // regression: #18168 Limits hub failures name their TLS, HTTP, or timeout cause
  it.effect("ignores a transport code that is not a short Node error code", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.assign(new Error("odd"), { code: "X".repeat(200) }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toBe("The hub management request failed.");
    }),
  );

  it.effect("names the status, not the body, when the hub rejects the request", () =>
    Effect.gen(function* () {
      const test = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "management-secret is wrong" }, { status: 401 }),
          ),
        ),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, test),
        Effect.provide(NodeCrypto.layer),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("401");
      expect(error.detail).not.toContain("management-secret");
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const result = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          { id: "secondary", usedPercent: 78, kind: "weekly" },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect("resolves a missing usage plan from current, then legacy, token plans", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { ...accounts[0]!, id_token: { chatgpt_account_id: "account-a", plan_type: "free" } },
          {
            ...accounts[1]!,
            id_token: {
              chatgpt_account_id: "account-b",
              plan_type: "go",
              chatgpt_plan_type: "plus",
            },
          },
          {
            ...accounts[1]!,
            id: "third.json",
            auth_index: "c",
            id_token: { chatgpt_account_id: "account-c", chatgpt_plan_type: "free" },
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: {
            ...(request.auth_index === "a" ? { plan_type: "plus" } : {}),
            rate_limit: { primary_window: { used_percent: 12 } },
          },
        }),
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(result.map((account) => [account.plan, account.usageLimits.windows[0]?.kind])).toEqual(
        [
          ["ChatGPT Plus Subscription", "session"],
          ["ChatGPT Go Subscription", "monthly"],
          ["ChatGPT Free Subscription", "monthly"],
        ],
      );
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html/",
    "https://tools.test/cliproxy/MANAGEMENT.HTML",
    "https://tools.test/cliproxy/management.html?tab=accounts",
    "https://tools.test/cliproxy/management.html#accounts",
    "https://tools.test/cliproxy/management.html/?tab=accounts",
    "https://tools.test/cliproxy/management.html/#accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(test.requests[0]?.path).toBe("/cliproxy/v8/management/providers");
      expect(
        test.requests
          .slice(1)
          .every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("preserves a hub path that only ends with the panel filename", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url: "https://tools.test/team-management.html" });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) =>
          /^\/team-management\.html\/v[08]\/management\//.test(request.path),
        ),
      ).toBe(true);
    }),
  );

  it.effect("keeps usage when the credits endpoint fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, body: { token: "do-not-publish" } }
            : { status: 200, body: { rate_limit: { primary_window: { used_percent: 12 } } } },
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : { rate_limit: { primary_window: { used_percent: 12 } } },
              },
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect.each([
    { name: "without v8 discovery", v8: undefined },
    { name: "whose discovery lists Claude", v8: { ...claudeHub([]), usage: {} } },
  ])("reads Claude through the passthrough on a hub $name but no Claude report", ({ v8 }) =>
    Effect.gen(function* () {
      const test = fixture({
        ...(v8 ? { v8 } : {}),
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
      expect(
        test.requests.filter((request) => request.path === "/v8/management/providers/claude/usage"),
      ).toHaveLength(1);
    }),
  );

  it.effect.each([
    {
      name: "spend budget",
      budget: {
        spend: {
          enabled: true,
          used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
          limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        },
      },
    },
    {
      name: "extra usage",
      budget: {
        extra_usage: {
          is_enabled: true,
          used_credits: 4_631,
          monthly_limit: 50_000,
          utilization: 9,
          currency: "USD",
          decimal_places: 2,
        },
      },
    },
  ])("keeps Claude monthly spend from $name beside rolling windows", ({ budget }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: { five_hour: { utilization: 10, resets_at: null }, ...budget },
        }),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["monthly_spend", expect.closeTo(9.262, 10)],
      ]);
      expect(result[0]?.usageLimits.windows.at(-1)?.amount).toMatchObject({
        currency: "usd",
        used: 46.31,
        limit: 500,
      });
    }),
  );

  it.effect("omits disabled Claude budgets without losing rolling windows", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            spend: { enabled: false, used: null, limit: null },
            extra_usage: {
              is_enabled: false,
              used_credits: null,
              monthly_limit: null,
              utilization: null,
            },
          },
        }),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.windows.map((window) => window.id)).toEqual(["five_hour"]);
    }),
  );

  it.effect("keeps a Claude account whose window reports no utilization", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
          },
        }),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toBeUndefined();
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([["seven_day", 50]]);
    }),
  );

  it.effect.each([
    { name: "with v8 discovery", providersStatus: 200, usageSupported: true },
    { name: "without v8 discovery", providersStatus: 404, usageSupported: true },
    {
      name: "whose discovery does not flag Claude usage",
      providersStatus: 200,
      usageSupported: false,
    },
  ])(
    "reads Claude windows from the hub's own report, once per refresh, $name",
    ({ providersStatus, usageSupported }) =>
      Effect.gen(function* () {
        const hub = {
          providersStatus,
          ...claudeHub([
            {
              id: "a",
              status: "ok",
              checked_at: "2026-11-14T04:04:28Z",
              windows: [
                { id: "five-hour", label: "5-hour", used_percent: 10 },
                {
                  id: "weekly",
                  label: "Weekly",
                  used_percent: 50,
                  resets_at: "2099-01-01T00:00:00Z",
                },
                { id: "weekly-fable", label: "Weekly · Fable", used_percent: 80 },
              ],
            },
            { id: "b", status: "unavailable", error: "usage endpoint returned HTTP 429" },
          ]),
          providers: {
            providers: [{ id: "claude", name: "Claude", usage_supported: usageSupported }],
          },
        };
        const test = fixture({ accounts: claudeAccounts, v8: hub });
        const api = yield* test.api;
        const result = yield* api.readAccounts(config);
        expect(result[0]).toMatchObject({
          id: "first.json",
          driver: "claudeAgent",
          email: "first@example.com",
          plan: "Claude Subscription",
          usageLimits: { checkedAt: "2026-11-14T04:04:28.000Z" },
        });
        // Window ids and labels match the local Claude probe's, so the two pool.
        expect(result[0]?.usageLimits.windows).toEqual([
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            windowDurationMins: 300,
            usedPercent: 10,
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            windowDurationMins: 10080,
            usedPercent: 50,
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            windowDurationMins: 10080,
            usedPercent: 80,
          },
        ]);
        expect(result[1]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message: "usage endpoint returned HTTP 429",
        });
        const reportReads = () =>
          test.requests.filter(
            (request) => request.path === "/v8/management/providers/claude/usage",
          );
        expect(reportReads()).toHaveLength(1);
        expect(test.requests.map((request) => request.path)).not.toContain(
          "/v0/management/api-call",
        );

        // The next refresh reads the hub's report again rather than a cached one.
        hub.usage.claude = claudeHub([
          { id: "a", status: "ok", windows: [{ id: "five-hour", used_percent: 0 }] },
        ]).usage.claude;
        const refreshed = yield* api.readAccounts(config);
        expect(
          refreshed[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([["five_hour", 0]]);
        expect(reportReads()).toHaveLength(2);
      }),
  );

  it.effect("keeps a hub-reported Claude window without utilization or label", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [claudeAccounts[0]!],
        v8: claudeHub([
          {
            id: "a",
            status: "ok",
            windows: [
              { id: "five-hour", label: "5-hour", used_percent: null },
              { id: "weekly", label: "Weekly", used_percent: 50 },
              { id: "weekly-fable", used_percent: 100 },
            ],
          },
        ]),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toBeUndefined();
      expect(
        result[0]?.usageLimits.windows.map((window) => [
          window.id,
          window.label,
          window.usedPercent,
        ]),
      ).toEqual([
        ["seven_day", "Weekly", 50],
        ["seven_day_fable", "Weekly · fable", 100],
      ]);
    }),
  );

  it.effect("skips only the report rows and windows that lack what they need", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: claudeAccounts,
        v8: claudeHub([
          { status: "ok", windows: [] },
          { id: "b" },
          {
            id: " a ",
            status: "ok",
            windows: [
              { label: "5-hour", used_percent: 5 },
              { id: " weekly ", label: "Weekly", used_percent: 50 },
            ],
          },
        ]),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([["seven_day", 50]]);
      expect(result[1]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The hub could not read this account's usage.",
      });
    }),
  );

  it.effect.each([
    {
      name: "an account missing from the report",
      v8: claudeHub([{ id: "other", status: "ok", windows: [] }]),
      unavailable: {
        reason: "probeFailed",
        message: "The hub did not report usage for this account.",
      },
    },
    {
      name: "a report without accounts",
      v8: { ...claudeHub([]), usage: { claude: { provider_id: "claude" } } },
      unavailable: {
        reason: "probeFailed",
        message: "The hub did not report usage for this account.",
      },
    },
    {
      name: "an account the hub cannot read",
      v8: claudeHub([{ id: "a", status: "unsupported" }]),
      unavailable: {
        reason: "unsupported",
        message: "The hub cannot read usage for this provider.",
      },
    },
    {
      name: "an account whose report has no usable window",
      v8: claudeHub([{ id: "a", status: "ok", windows: [{ id: "weekly", label: "Weekly" }] }]),
      unavailable: {
        reason: "probeFailed",
        message: "The hub has no usage reading for this account yet.",
      },
    },
    {
      name: "a failed report, without a passthrough read",
      v8: { ...claudeHub([]), usageStatus: { claude: 500 } },
      unavailable: { reason: "probeFailed", message: "The hub answered with HTTP 500." },
    },
  ])("reports $name as unavailable", ({ v8, unavailable }) =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [claudeAccounts[0]!], v8 });
      const [account] = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "claudeAgent", email: "first@example.com" });
      expect(account?.usageLimits.unavailable).toEqual(unavailable);
      expect(test.requests.map((request) => request.path)).not.toContain("/v0/management/api-call");
    }),
  );

  const antigravitySummary = {
    buckets: [
      {
        bucketId: "gemini-weekly",
        window: "weekly",
        remainingFraction: 0.75,
        resetTime: "2099-01-01T00:00:00Z",
      },
    ],
  };

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const [account] = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "grok", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("reads an Antigravity summary and keys the account by its Google ID", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "antigravity-g@example.com.json",
            auth_index: "g",
            provider: "antigravity",
            email: "g@example.com",
            project_id: "project-7",
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: request.url?.endsWith("/userinfo") ? { id: "google-42" } : antigravitySummary,
        }),
      });
      const [account] = yield* (yield* test.api).readAccounts(config);
      expect(account?.driver).toBe("antigravity");
      expect(account?.email).toBeUndefined();
      expect(account?.usageLimits.credentialFingerprint).toBe(
        // sha256("google-account\0google-42"), as a local Antigravity probe reports it.
        "136d4952771fd67a3600053f37492cbd05828712e0b1c89ebab03d4c22ab6554",
      );
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "gemini-weekly", kind: "weekly", usedPercent: 25 },
      ]);
      const summary = test.requests.find((request) => request.body?.method === "POST")?.body;
      expect(summary?.url).toBe(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      );
      expect(summary?.data).toBe(encodeJson({ project: "project-7" }));
      expect(summary).toMatchObject({
        auth_index: "g",
        method: "POST",
        header: {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "User-Agent":
            "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=x64; cl=963137146)",
        },
      });
      const identityCalls = test.requests.filter((request) =>
        request.body?.url?.endsWith("/userinfo"),
      );
      expect(identityCalls).toHaveLength(1);
      expect(identityCalls[0]?.body).toMatchObject({
        method: "GET",
        url: "https://www.googleapis.com/oauth2/v2/userinfo",
        header: { Authorization: "Bearer $TOKEN$" },
      });
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
    ),
  );

  it.effect("keeps Antigravity limits and listing email when its identity read fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "antigravity.json",
            auth_index: "g",
            provider: "antigravity",
            email: "g@example.com",
            project_id: "project-7",
          },
        ],
        upstream: (request) =>
          request.url?.endsWith("/userinfo")
            ? { status: 403, body: { error: "denied" } }
            : {
                status: 200,
                body: antigravitySummary,
              },
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(result).toHaveLength(1);
      const [account] = result;
      expect(account).toMatchObject({ driver: "antigravity", email: "g@example.com" });
      expect(account?.usageLimits.credentialFingerprint).toBeUndefined();
      expect(account?.usageLimits.unavailable).toBeUndefined();
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "gemini-weekly", kind: "weekly", usedPercent: 25 },
      ]);
    }),
  );

  it.effect.each([
    { name: "a refused xAI call", provider: "xai", status: 403, body: { error: "denied" } },
    { name: "a malformed xAI answer", provider: "xai", status: 200, body: { config: "x" } },
    { name: "a refused Antigravity call", provider: "antigravity", status: 401, body: {} },
    { name: "a malformed Antigravity answer", provider: "antigravity", status: 200, body: [] },
    { name: "an empty Antigravity summary", provider: "antigravity", status: 200, body: {} },
  ])("reports $name as unreadable", ({ provider, status, body }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: `${provider}.json`, auth_index: "a", provider, project_id: "project-7" }],
        upstream: () => ({ status, body }),
      });
      const [account] = yield* (yield* test.api).readAccounts(config);
      expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }),
  );

  it.effect.each([undefined, "", "  "])(
    "rejects a missing or blank Antigravity project (%s) before upstream calls",
    (project_id) =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "antigravity.json",
              auth_index: "a",
              provider: "antigravity",
              ...(project_id === undefined ? {} : { project_id }),
            },
          ],
        });
        const [account] = yield* (yield* test.api).readAccounts(config);
        expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(test.requests.map((request) => request.path)).not.toContain(
          "/v0/management/api-call",
        );
      }),
  );

  it.effect("skips accounts of providers the hub table does not know", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kiro.json", auth_index: "k", provider: "kiro", email: "k@example.com" },
          { ...accounts[0]!, provider: "claude" },
        ],
        upstream: () => ({ status: 200, body: { five_hour: { utilization: 1, resets_at: null } } }),
      });
      const result = yield* (yield* test.api).readAccounts(config);
      expect(result.map((account) => account.driver)).toEqual(["claudeAgent"]);
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("k");
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect(
    "clears matching Codex accounts after a native redemption without consuming again",
    () =>
      Effect.gen(function* () {
        for (const status of [200, 404]) {
          const test = fixture({
            accounts: [
              ...accounts,
              { ...accounts[1]!, id: "alias.json", auth_index: "alias" },
              { ...accounts[1]!, id: "disabled.json", auth_index: "disabled", disabled: true },
              { ...accounts[1]!, id: "claude.json", auth_index: "claude", provider: "claude" },
            ],
            cooldownStatuses: { b: status },
          });
          const api = yield* test.api;
          const result = yield* api.clearAccountCooldowns(config, "account-b").pipe(Effect.result);
          expect(result._tag).toBe(status === 200 ? "Success" : "Failure");
          expect(test.requests).toEqual([
            { path: "/v0/management/auth-files" },
            { path: "/v0/management/reset-quota", body: { auth_index: "b" } },
            { path: "/v0/management/reset-quota", body: { auth_index: "alias" } },
          ]);
          test.requests.length = 0;
          yield* api.clearAccountCooldowns(config, "unknown-account");
          expect(test.requests).toEqual([{ path: "/v0/management/auth-files" }]);
        }
      }),
  );

  it.effect("reports redemption success even if cooldown clearing fails", () =>
    Effect.gen(function* () {
      const api = yield* fixture({ cooldownStatus: 404 }).api;
      const result = yield* api.consume(config, "first.json", "credit");
      expect(result.outcome).toBe("reset");
      expect(result.warning).toContain("cooldown");
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual([]);
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(
        test.requests.every(
          (request) =>
            request.path.endsWith("/auth-files") || request.path === "/v8/management/providers",
        ),
      ).toBe(true);
    }),
  );

  it.effect("keeps the same redemption id after an uncertain upstream failure", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const test = fixture({
        upstream: () =>
          ++attempts === 1
            ? { status: 503, body: {} }
            : { status: 200, body: { code: "already_redeemed" } },
      });
      const api = yield* test.api;
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(yield* api.consume(config, "first.json", "credit")).toEqual({
        outcome: "alreadyRedeemed",
      });
      const data = test.requests
        .filter((request) => request.body?.url?.endsWith("/consume"))
        .map((request) => request.body?.data);
      expect(data[0]).toBe(data[1]);
      expect(test.requests.filter((request) => request.path.endsWith("/reset-quota"))).toHaveLength(
        1,
      );
    }),
  );

  it.effect("rejects unknown accounts without forwarding a redemption", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      const result = yield* api.consume(config, "missing.json", "credit").pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(test.requests).toHaveLength(1);
    }),
  );
});

describe("CLIProxyAPI v8 provider discovery", () => {
  const codexProvider = {
    id: "codex",
    name: "Codex",
    disabled: false,
    model_ids: ["gpt-6.1-sol"],
    usage_supported: true,
  };
  const disabledProvider = {
    id: "bitdeer",
    name: "bitdeer",
    disabled: true,
    model_ids: [],
    usage_supported: true,
  };
  const unmeteredListedProvider = {
    id: "openai-compat",
    name: "OpenAI Compat",
    disabled: false,
    model_ids: ["claude-opus-5-5"],
    usage_supported: false,
  };
  const unmeteredUnlistedProvider = {
    id: "custom-proxy",
    name: "Custom Proxy",
    disabled: false,
    usage_supported: false,
  };
  const disabledUnmeteredProvider = {
    id: "disabled-proxy",
    name: "Disabled Proxy",
    disabled: true,
    model_ids: ["gpt-6.2-sol"],
    usage_supported: false,
  };
  const v8 = {
    providers: {
      providers: [
        ...v8Management.providers.providers,
        codexProvider,
        disabledProvider,
        unmeteredListedProvider,
        unmeteredUnlistedProvider,
        disabledUnmeteredProvider,
      ],
    },
    usage: v8Management.usage,
  };

  it.effect("reads every enabled hub provider and keeps unknown allowances out of the bars", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({ v8 });
      const api = yield* test.api;
      const reading = yield* api.readSourceUsage(config);
      const result = reading.accounts;
      const byId = new Map(result.map((account) => [account.id, account]));

      expect(reading.unmeteredProviders).toEqual([
        { driver: "inco", models: ["deepseek-v4.1-flash:fast", "my-custom-model:fast"] },
        { driver: "openai-compat", models: ["claude-opus-5-5"] },
        { driver: "custom-proxy" },
      ]);

      expect(
        test.requests.map((request) => request.path).filter((path) => path.includes("/v8/")),
      ).toEqual([
        "/v8/management/providers",
        "/v8/management/providers/mistral/usage",
        "/v8/management/providers/opencode-go/usage",
        "/v8/management/providers/openrouter/usage",
      ]);
      expect(byId.get("mistral:a795820cc0757f8a")).toEqual({
        id: "mistral:a795820cc0757f8a",
        driver: "mistral",
        label: "mistral",
        plan: "Pro",
        models: ["explode-mid", "mid-stream-route"],
        usageLimits: {
          checkedAt: "2026-11-14T04:04:28.000Z",
          windows: [
            {
              id: "vibe",
              kind: "other",
              label: "Vibe",
              usedPercent: 40,
              resetsAt: "2026-12-01T00:00:00.000Z",
              amount: { currency: "eur", used: 8, limit: 20, remaining: 12 },
            },
          ],
          // A budget the hub reports without an allowance keeps its reset as a money line.
          amounts: [
            {
              id: "api",
              label: "API",
              amount: { currency: "usd", used: 3.75, remaining: 11.25 },
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      });
      expect(
        byId
          .get("opencode-go:a66e73f8b1866a2b")
          ?.usageLimits.windows.map((window) => [window.id, window.kind, window.usedPercent]),
      ).toEqual([
        ["rolling", "session", 12.5],
        ["weekly", "weekly", 50],
        ["monthly", "monthly", 75],
      ]);
      expect(
        byId
          .get("opencode-go:a66e73f8b1866a2b")
          ?.usageLimits.windows.map((window) => window.amount),
      ).toEqual([undefined, undefined, undefined]);
      // OpenRouter key spend has no cap, so it is a money line rather than a bar.
      expect(byId.get("openrouter:2982a7cb4bdfb064")?.models).toEqual([
        "mid-stream-route",
        "my-custom-model",
        "z-ai/glm-5.3-flash",
      ]);
      expect(byId.get("openrouter:2982a7cb4bdfb064")?.usageLimits).toEqual({
        checkedAt: "2026-11-14T04:04:28.000Z",
        windows: [],
        amounts: [
          { id: "key", label: "Key spend", amount: { currency: "usd", used: 3.5 } },
          { id: "key-daily", label: "Key spend today", amount: { currency: "usd", used: 0.5 } },
          {
            id: "key-weekly",
            label: "Key spend this week",
            amount: { currency: "usd", used: 1.5 },
          },
          {
            id: "key-monthly",
            label: "Key spend this month",
            amount: { currency: "usd", used: 3.5 },
          },
          {
            id: "credits",
            label: "Account credits",
            amount: { currency: "usd", used: 96.5, remaining: 3.5 },
          },
        ],
      });
      expect(byId.get("openrouter:0e843b7e13496218")?.usageLimits).toMatchObject({
        windows: [],
        unavailable: { reason: "probeFailed", message: "usage endpoint returned HTTP 401" },
      });
      expect(
        [...byId.keys()].some((id) => id.startsWith("inco:") || id.startsWith("bitdeer:")),
      ).toBe(false);
      // Codex keeps its native reader, so reset credits stay redeemable.
      expect(byId.get("first.json")).toMatchObject({
        driver: "codex",
        email: "first@example.com",
        usageLimits: { resetCredits: { availableCount: 2, nextCreditId: "first" } },
      });
    }),
  );

  it.effect("reads the hub's exposed model catalog", () =>
    Effect.gen(function* () {
      const api = yield* fixture({ v8: { ...v8, models: v8Management.models } }).api;
      expect(yield* api.readModels(config)).toEqual(
        [
          "deepseek-v4.1-flash:fast",
          "explode-mid",
          "hot-reloaded-alias",
          "mid-stream-route",
          "mimo-v2.6-pro",
          "my-custom-model",
          "my-custom-model:fast",
          "z-ai/glm-5.3-flash",
        ].map((id) => ({ id })),
      );
      const tiered = yield* fixture({
        v8: {
          ...v8,
          models: {
            data: [
              {
                id: "gpt-6.2-sol",
                service_tiers: [
                  { id: "priority", name: "Fast", description: "2x speed" },
                  { id: "ultrafast", name: null, description: null },
                  { id: "priority", name: "Duplicate" },
                  { id: "default", name: "Standard" },
                  { id: 7 },
                  { id: " " },
                  null,
                ],
              },
              { id: "deepseek-v4.1-flash-1017" },
              { id: "deepseek-v4.1-flash-1017", service_tiers: [{ id: " fast " }] },
              { id: "mimo-v2.6-pro", service_tiers: [] },
              { id: "explode-mid", service_tiers: null },
              { id: "z-ai/glm-5.3-flash", service_tiers: "fast" },
              { id: " padded-model " },
              { id: " " },
              { id: null },
              "not a model",
            ],
          },
        },
      }).api;
      expect(yield* tiered.readModels(config)).toEqual([
        {
          id: "gpt-6.2-sol",
          serviceTiers: [
            { id: "priority", name: "Fast", description: "2x speed" },
            { id: "ultrafast", name: "Ultrafast" },
          ],
        },
        { id: "deepseek-v4.1-flash-1017", serviceTiers: [{ id: "fast", name: "Fast" }] },
        { id: "mimo-v2.6-pro" },
        { id: "explode-mid" },
        { id: "z-ai/glm-5.3-flash" },
      ]);
      const legacy = yield* fixture().api;
      expect((yield* Effect.flip(legacy.readModels(config))).detail).toBe(
        "The hub answered with HTTP 404.",
      );
    }),
  );

  it.effect.each([401, 403, 500])(
    "reports a HTTP %i provider list instead of falling back to the legacy reader",
    (status) =>
      Effect.gen(function* () {
        const test = fixture({ v8: { ...v8, providersStatus: status } });
        const api = yield* test.api;
        const error = yield* Effect.flip(api.readAccounts(config));
        expect(error.detail).toBe(`The hub answered with HTTP ${status}.`);
        expect(test.requests.map((request) => request.path)).toEqual(["/v8/management/providers"]);
      }),
  );

  it.effect("isolates a provider whose usage read fails without publishing its body", () =>
    Effect.gen(function* () {
      const claude = claudeHub([
        {
          id: "a",
          status: "ok",
          windows: [{ id: "weekly-fable", label: "Weekly · Fable", used_percent: 40 }],
        },
      ]);
      const test = fixture({
        v8: {
          providers: {
            providers: [...v8.providers.providers, ...claude.providers.providers],
          },
          usage: {
            ...v8.usage,
            ...claude.usage,
            mistral: { token: "sk-do-not-publish" },
            openrouter: { provider_id: "openrouter", error: "sk-do-not-publish" },
          },
          usageStatus: { mistral: 502 },
        },
        authFilesStatus: 500,
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config);
      expect(JSON.stringify(result)).not.toContain("sk-do-not-publish");
      for (const id of ["mistral", "openrouter"]) {
        expect(result.find((account) => account.id === id)?.usageLimits).toMatchObject({
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
      }
      expect(
        result.find((account) => account.id === "opencode-go:a66e73f8b1866a2b")?.usageLimits
          .windows,
      ).toHaveLength(3);
      // Claude keeps the local probe's window ids on this path too.
      expect(
        result.find((account) => account.id === "claude:a")?.usageLimits.windows,
      ).toMatchObject([{ id: "seven_day_fable", label: "Weekly · Fable", usedPercent: 40 }]);
      // Without the native account list, Codex still reads through the hub's own adapter.
      expect(test.requests.map((request) => request.path)).toContain(
        "/v8/management/providers/codex/usage",
      );
    }),
  );
});
