import {
  ProviderDriverKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageAmountLine,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
  type UsageLimitSourceUnmeteredProvider,
} from "@t3tools/contracts";
import {
  type HubCatalogModel,
  normalizeServiceTiers,
} from "@t3tools/provider-core/server/ProviderHost";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import {
  decodeProxyUsageRequestsPage,
  isLedgerDisabled,
  PROXY_USAGE_REQUESTS_PATH,
} from "./proxyUsage.ts";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
        currency: Schema.optionalKey(Schema.NullOr(Schema.String)),
        decimal_places: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

// Wire contract of GET /v8/management/providers and /providers/:id/usage.
const HubProviders = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      disabled: Schema.optional(Schema.Boolean),
      model_ids: Schema.optional(Schema.Array(Schema.String)),
      usage_supported: Schema.optional(Schema.Boolean),
    }),
  ),
});
type HubManagementProvider = (typeof HubProviders.Type)["providers"][number];
// GET /v8/management/models, the hub's exposed catalog in OpenAI list form. Entries and their speed
// tiers are read one by one, so a malformed one never discards the whole catalog.
const HubModels = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

const OptionalNumber = Schema.optional(Schema.NullOr(Schema.Number));
// Any field can be missing; a row or window without what it needs is skipped, not the whole report.
const HubUsageWindow = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  used_percent: OptionalNumber,
  used: OptionalNumber,
  limit: OptionalNumber,
  remaining: OptionalNumber,
  unit: Schema.optional(Schema.NullOr(Schema.String)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const HubUsageAccount = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  plan: Schema.optional(Schema.NullOr(Schema.String)),
  checked_at: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  windows: Schema.optional(Schema.NullOr(Schema.Array(HubUsageWindow))),
});
type HubUsageAccount = typeof HubUsageAccount.Type;
const HubUsage = Schema.Struct({
  provider_id: Schema.optional(Schema.NullOr(Schema.String)),
  accounts: Schema.optional(Schema.NullOr(Schema.Array(HubUsageAccount))),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeHubProviders = Schema.decodeUnknownEffect(HubProviders);
const decodeHubUsage = Schema.decodeUnknownEffect(HubUsage);
const decodeHubModels = Schema.decodeUnknownEffect(HubModels);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
const nodeErrorCode = (cause: unknown) => {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
};

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const isNotFound = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  error.reason.response.status === 404;

const toSourceError = (error: unknown, unexpected: string) =>
  isUsageLimitSourceError(error)
    ? error
    : new UsageLimitSourceError({
        detail:
          HttpClientError.isHttpClientError(error) || Cause.isTimeoutError(error)
            ? describeManagementFailure(error)
            : unexpected,
      });

/** None when the hub lacks the endpoint (an older hub); every other failure surfaces. */
const unlessNotFound = <A, E, R>(request: Effect.Effect<A, E, R>, unexpected: string) =>
  request.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      isNotFound(error) ? Effect.succeedNone : Effect.fail(toSourceError(error, unexpected)),
    ),
  );

const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
type HubUsage = typeof HubUsage.Type;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    /** The hub's own v8 report for the account's provider, fetched once per refresh; none if absent. */
    readonly hubUsage: Effect.Effect<Option.Option<HubUsage>, UsageLimitSourceError>;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [usage, available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(Effect.flatMap(decodeCodexUsage)),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt: window.reset_at ?? null,
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

const claudeOAuthUsageLimits = Effect.fn("CliproxyApi.claudeOAuthUsageLimits")(function* (
  call: HubCall,
  checkedAt: string,
) {
  const usage = yield* decodeClaudeUsage(yield* call("https://api.anthropic.com/api/oauth/usage"));
  const model_scoped = (usage.limits ?? []).flatMap((limit) =>
    limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
      ? [
          {
            display_name: limit.scope.model.display_name,
            utilization: limit.percent,
            resets_at: limit.resets_at ?? null,
          },
        ]
      : [],
  );
  const rateLimits = {
    five_hour: usage.five_hour ?? null,
    seven_day: usage.seven_day ?? null,
    model_scoped,
    spend: usage.spend,
    extra_usage: usage.extra_usage ?? null,
  };
  return claudeUsageResponseToLimits({
    checkedAt,
    response: { rate_limits_available: true, rate_limits: rateLimits },
  }).limits;
});

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, hubUsage, checkedAt }) {
        const report = yield* hubUsage;
        // A hub with its own Claude report already polls Anthropic; only older hubs need T3 to.
        if (Option.isNone(report)) {
          return {
            ...listedIdentity(account),
            plan: "Claude Subscription",
            usageLimits: yield* claudeOAuthUsageLimits(call, checkedAt),
          };
        }
        const reported = (report.value.accounts ?? []).find(
          (entry) => entry.id?.trim() === account.auth_index,
        );
        if (!reported) {
          return yield* new UsageLimitSourceError({
            detail: "The hub did not report usage for this account.",
          });
        }
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeHubAccountLimits(
            reported,
            isoOrUndefined(reported.checked_at) ?? checkedAt,
          ),
        };
      }),
    },
  ],
  [
    "xai",
    {
      driver: ProviderDriverKind.make("grok"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

const hubProviderDriver = (id: string) =>
  ProviderDriverKind.make(
    id === "claude"
      ? "claudeAgent"
      : id === "xai"
        ? "grok"
        : /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)
          ? id
          : `hub-${id.replace(/[^a-zA-Z0-9_-]+/g, "-")}`.slice(0, 64),
  );

const isoOrUndefined = (value: string | null | undefined) => {
  const millis = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(millis) ? DateTime.formatIso(DateTime.makeUnsafe(millis)) : undefined;
};

const finite = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

const hubWindowKind = (id: string): ServerProviderUsageWindow["kind"] =>
  /(^|-)(five-hour|5h|rolling|session)$/.test(id)
    ? "session"
    : /(^|-)weekly$/.test(id)
      ? "weekly"
      : /(^|-)monthly$/.test(id)
        ? "monthly"
        : "other";

// A window without a share of its allowance has no bar; it is omitted, never shown as 0%.
const hubWindowUsedPercent = (window: typeof HubUsageWindow.Type) => {
  if (finite(window.used_percent)) return window.used_percent;
  if (!finite(window.limit) || window.limit <= 0) return undefined;
  if (finite(window.used)) return (window.used / window.limit) * 100;
  if (finite(window.remaining)) return ((window.limit - window.remaining) / window.limit) * 100;
  return undefined;
};

// Units like `tokens` or `requests` measure volume, not money, so only a bare ISO 4217 code counts.
const hubWindowCurrency = (window: typeof HubUsageWindow.Type) => {
  const unit = window.unit?.trim().toLowerCase();
  return unit !== undefined && /^[a-z]{3}$/.test(unit) ? unit : undefined;
};

const hubUsageAmount = (
  window: typeof HubUsageWindow.Type,
  currency: string,
  fields: ReadonlyArray<"used" | "limit" | "remaining">,
): NonNullable<ServerProviderUsageWindow["amount"]> => ({
  currency,
  ...(fields.includes("used") && finite(window.used) ? { used: window.used } : {}),
  ...(fields.includes("limit") && finite(window.limit) ? { limit: window.limit } : {}),
  ...(fields.includes("remaining") && finite(window.remaining)
    ? { remaining: window.remaining }
    : {}),
});

const hubAccountLimits = (
  account: HubUsageAccount,
  checkedAt: string,
): ServerProviderUsageLimits => {
  if (account.status !== "ok") {
    const message = account.error?.trim().slice(0, 160);
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: account.status === "unsupported" ? "unsupported" : "probeFailed",
      message:
        message ||
        (account.status === "unsupported"
          ? "The hub cannot read usage for this provider."
          : "The hub could not read this account's usage."),
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  const amounts: Array<ServerProviderUsageAmountLine> = [];
  for (const window of account.windows ?? []) {
    const id = window.id?.trim();
    if (!id) continue;
    const label = window.label?.trim() || id;
    const usedPercent = hubWindowUsedPercent(window);
    if (usedPercent !== undefined) {
      const resetsAt = isoOrUndefined(window.resets_at);
      const currency = hubWindowCurrency(window);
      const amount =
        currency !== undefined &&
        (finite(window.used) || finite(window.limit) || finite(window.remaining))
          ? hubUsageAmount(window, currency, ["used", "limit", "remaining"])
          : undefined;
      windows.push({
        id,
        kind: hubWindowKind(id),
        label,
        usedPercent: Math.min(100, Math.max(0, usedPercent)),
        ...(resetsAt ? { resetsAt } : {}),
        ...(id === "five-hour" ? { windowDurationMins: 300 } : {}),
        ...(amount ? { amount } : {}),
      });
      continue;
    }
    const currency = hubWindowCurrency(window);
    if (currency === undefined) continue;
    const amount = hubUsageAmount(window, currency, ["used", "remaining"]);
    if (amount.used === undefined && amount.remaining === undefined) continue;
    const resetsAt = isoOrUndefined(window.resets_at);
    amounts.push({ id, label, amount, ...(resetsAt ? { resetsAt } : {}) });
  }
  if (windows.length === 0 && amounts.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: "The hub reports no usage allowance for this account.",
    });
  }
  return {
    checkedAt,
    windows,
    ...(amounts.length > 0 ? { amounts } : {}),
  };
};

// Users often paste the hub's web panel URL, which ends in management.html.
export function managementBaseUrl(value: string) {
  const base = URL.parse(value);
  if (!base || base.origin === "null") return undefined;
  return base.origin + base.pathname.replace(/(\/management\.html)?\/?$/i, "");
}

// Hub window ids become the local probe's, so a hub account pools with the same local login.
const claudeHubAccountLimits = (
  account: HubUsageAccount,
  checkedAt: string,
): ServerProviderUsageLimits => {
  if (account.status !== "ok") return hubAccountLimits(account, checkedAt);
  const windows = (account.windows ?? []).flatMap((window) => {
    const id = window.id?.trim();
    return id ? [{ ...window, id }] : [];
  });
  const rollingWindow = (id: string) => {
    const window = windows.find((candidate) => candidate.id === id);
    return window
      ? { utilization: hubWindowUsedPercent(window) ?? null, resets_at: window.resets_at ?? null }
      : null;
  };
  const model_scoped = windows.flatMap((window) => {
    const slug = /^weekly-(.+)$/.exec(window.id)?.[1];
    const utilization = hubWindowUsedPercent(window);
    if (!slug || utilization === undefined) return [];
    const display_name = /^weekly\s*·\s*(.+)$/i.exec(window.label?.trim() ?? "")?.[1] ?? slug;
    return [{ display_name, utilization, resets_at: window.resets_at ?? null }];
  });
  const { limits } = claudeUsageResponseToLimits({
    checkedAt,
    response: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: rollingWindow("five-hour"),
        seven_day: rollingWindow("weekly"),
        model_scoped,
      },
    },
  });
  // Every Claude subscription has an allowance, so an empty report is a missed read, not none.
  return limits.windows.length === 0
    ? makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "The hub has no usage reading for this account yet.",
      })
    : limits;
};

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const managementUrl = (hub: CliproxyHub, path: string) =>
    Effect.try({
      try: () => {
        const base = managementBaseUrl(hub.url);
        return new URL(path, base && `${base}/`).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });

  const managementRequest = Effect.fn("CliproxyApi.managementRequest")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
  ) {
    const url = yield* managementUrl(hub, path);
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    return yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
      );
  });

  const management = (hub: CliproxyHub, path: string, body?: unknown) =>
    managementRequest(hub, `v0/management/${path}`, body).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
      ),
    );

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const response = yield* management(hub, "auth-files");
    return (yield* decodeAuthFiles(response)).files;
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `auth-files/models?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, "api-call", {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const providerUsage = (hub: CliproxyHub, providerId: string) =>
    managementRequest(hub, `v8/management/providers/${encodeURIComponent(providerId)}/usage`).pipe(
      Effect.flatMap(decodeHubUsage),
    );

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    provider: HubProvider,
    hubUsage: Effect.Effect<Option.Option<HubUsage>, UsageLimitSourceError>,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const call: HubCall = (url, data) => apiCall(hub, account, provider.header(account), url, data);
    const reading = yield* provider.read({ account, call, hubUsage, checkedAt }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const providerModelIds = (provider: HubManagementProvider): ReadonlyArray<string> => [
    ...new Set((provider.model_ids ?? []).map((id) => id.trim()).filter(Boolean)),
  ];

  const readNativeAccountsWithUnmetered = Effect.fn("CliproxyApi.readNativeAccounts")(function* (
    hub: CliproxyHub,
    providers?: ReadonlySet<string>,
    fallbackModelsByProvider?: ReadonlyMap<string, ReadonlyArray<string>>,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unmeteredProviders: ReadonlyArray<UsageLimitSourceUnmeteredProvider>;
    },
    UsageLimitSourceError
  > {
    const accounts = yield* authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const readable = accounts.flatMap((account) => {
      if (account.disabled) return [];
      if (providers !== undefined && !providers.has(account.provider)) return [];
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider ? [{ account, provider }] : [];
    });
    const legacyUnmetered =
      providers !== undefined
        ? []
        : accounts.filter((account) => !account.disabled && !HUB_PROVIDERS.has(account.provider));
    // One lazy usage report per provider, shared by its accounts and only fetched when read.
    // A 404 marks a hub without the report; discovery's optional usage flag is not relied on.
    const hubUsage = new Map<
      string,
      Effect.Effect<Option.Option<HubUsage>, UsageLimitSourceError>
    >();
    for (const { account } of readable) {
      if (hubUsage.has(account.provider)) continue;
      hubUsage.set(
        account.provider,
        yield* Effect.cached(
          unlessNotFound(
            providerUsage(hub, account.provider),
            "The hub returned an unexpected usage report.",
          ),
        ),
      );
    }
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models, unmeteredModels] = yield* Effect.all(
      [
        Effect.forEach(
          readable,
          ({ account, provider }) =>
            readAccount(
              hub,
              account,
              provider,
              hubUsage.get(account.provider) ?? Effect.succeedNone,
            ),
          { concurrency: 16 },
        ),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
        Effect.forEach(
          legacyUnmetered,
          (account) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 3 },
    );
    return {
      accounts: readings.map((reading, index) => {
        const listed = models[index];
        if (listed && Option.isSome(listed)) return { ...reading, models: listed.value };
        const fallback = fallbackModelsByProvider?.get(readable[index]!.account.provider);
        return fallback && fallback.length > 0 ? { ...reading, models: fallback } : reading;
      }),
      unmeteredProviders: legacyUnmetered.map((account, index) => {
        const listed = unmeteredModels[index];
        return {
          driver: hubProviderDriver(account.provider),
          ...(listed && Option.isSome(listed) ? { models: listed.value } : {}),
        };
      }),
    };
  });

  const readProviderUsage = Effect.fn("CliproxyApi.readProviderUsage")(function* (
    hub: CliproxyHub,
    provider: HubManagementProvider,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const driver = hubProviderDriver(provider.id);
    const name = provider.name.trim() || provider.id;
    const models = providerModelIds(provider);
    const usage = yield* providerUsage(hub, provider.id).pipe(Effect.result);
    // A report without its account list is as unreadable as a failed one.
    const reported = usage._tag === "Success" ? usage.success.accounts : undefined;
    if (!reported) {
      return [
        {
          id: provider.id,
          driver,
          label: name,
          ...(models.length > 0 ? { models } : {}),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt: now,
            reason: "probeFailed",
            message: "The hub could not read this provider's usage.",
          }),
        },
      ];
    }
    return reported.flatMap((account): Array<UsageLimitSourceAccount> => {
      const id = account.id?.trim();
      if (!id) return [];
      const label = account.label?.trim();
      const plan = account.plan?.trim();
      const email = label && /^[^\s@]+@[^\s@]+$/.test(label) ? label : undefined;
      return [
        {
          // Auth indexes are per credential, but "unconfigured" placeholders repeat per provider.
          id: `${provider.id}:${id}`,
          driver,
          ...(email ? { email } : { label: label || name }),
          ...(plan ? { plan } : {}),
          ...(models.length > 0 ? { models } : {}),
          usageLimits: (provider.id === "claude" ? claudeHubAccountLimits : hubAccountLimits)(
            account,
            isoOrUndefined(account.checked_at) ?? now,
          ),
        },
      ];
    });
  });

  const readSourceUsage = Effect.fn("CliproxyApi.readSourceUsage")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unmeteredProviders: ReadonlyArray<UsageLimitSourceUnmeteredProvider>;
    },
    UsageLimitSourceError
  > {
    // Only a hub without the endpoint keeps the legacy reader; auth and other failures surface.
    const discovered = yield* unlessNotFound(
      managementRequest(hub, "v8/management/providers").pipe(Effect.flatMap(decodeHubProviders)),
      "The hub returned an unexpected provider list.",
    );
    if (Option.isNone(discovered)) return yield* readNativeAccountsWithUnmetered(hub);
    const enabled = discovered.value.providers.filter((provider) => !provider.disabled);
    const native = enabled.filter((provider) => HUB_PROVIDERS.has(provider.id));
    const unmeteredProviders: ReadonlyArray<UsageLimitSourceUnmeteredProvider> = enabled
      .filter((provider) => provider.usage_supported !== true && !HUB_PROVIDERS.has(provider.id))
      .map((provider) => ({
        driver: hubProviderDriver(provider.id),
        ...(provider.model_ids === undefined ? {} : { models: providerModelIds(provider) }),
      }));
    const readHubUsage = (list: ReadonlyArray<HubManagementProvider>) =>
      Effect.forEach(list, (provider) => readProviderUsage(hub, provider), {
        concurrency: 4,
      }).pipe(Effect.map((accounts) => accounts.flat()));
    const nativeModels = new Map(
      native.map((provider) => [provider.id, providerModelIds(provider)]),
    );
    const [nativeAccounts, hubAccounts] = yield* Effect.all(
      [
        native.length === 0
          ? Effect.succeed([])
          : readNativeAccountsWithUnmetered(
              hub,
              new Set(native.map((provider) => provider.id)),
              nativeModels,
            ).pipe(
              Effect.map((reading) => reading.accounts),
              Effect.catch(() => readHubUsage(native)),
            ),
        readHubUsage(
          enabled.filter(
            (provider) => provider.usage_supported === true && !HUB_PROVIDERS.has(provider.id),
          ),
        ),
      ],
      { concurrency: 2 },
    );
    return {
      accounts: [...nativeAccounts, ...hubAccounts],
      unmeteredProviders,
    };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<ReadonlyArray<UsageLimitSourceAccount>, UsageLimitSourceError> {
    return (yield* readSourceUsage(hub)).accounts;
  });

  const clearAccountCooldowns = Effect.fn("CliproxyApi.clearAccountCooldowns")(function* (
    hub: CliproxyHub,
    workspaceId: string,
  ) {
    const accounts = yield* authFiles(hub);
    const results = yield* Effect.forEach(
      accounts.filter(
        (account) =>
          !account.disabled &&
          account.provider === "codex" &&
          account.id_token?.chatgpt_account_id?.trim() === workspaceId,
      ),
      (account) =>
        management(hub, "reset-quota", { auth_index: account.auth_index }).pipe(Effect.result),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) return yield* failed.failure;
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });

  const readModels = Effect.fn("CliproxyApi.readModels")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<ReadonlyArray<HubCatalogModel>, UsageLimitSourceError> {
    return yield* managementRequest(hub, "v8/management/models").pipe(
      Effect.flatMap(decodeHubModels),
      Effect.flatMap((response) => {
        const models = new Map<string, HubCatalogModel>();
        for (const entry of response.data) {
          if (!Predicate.isObject(entry)) continue;
          const id = entry["id"];
          // Pi rejects a whole inventory over one invalid id.
          if (typeof id !== "string" || !id || id.trim() !== id || models.get(id)?.serviceTiers)
            continue;
          const serviceTiers = normalizeServiceTiers(entry["service_tiers"]);
          if (serviceTiers.length > 0) models.set(id, { id, serviceTiers });
          else if (!models.has(id)) models.set(id, { id });
        }
        return response.data.length && !models.size
          ? Effect.fail(
              new UsageLimitSourceError({ detail: "The hub returned no valid model records." }),
            )
          : Effect.succeed([...models.values()]);
      }),
      Effect.mapError((error) =>
        toSourceError(error, "The hub returned an unexpected model list."),
      ),
    );
  });

  // The deadline covers the body too: a hub that stalls after its headers must not hold the
  // import open.
  const readUsageRequests = Effect.fn("CliproxyApi.readUsageRequests")(function* (
    hub: CliproxyHub,
    query: { readonly after: number; readonly limit: number; readonly tagPrefix: string },
  ) {
    const params = new URLSearchParams({
      after: String(query.after),
      limit: String(query.limit),
      tag_prefix: query.tagPrefix,
    });
    const url = yield* managementUrl(hub, `${PROXY_USAGE_REQUESTS_PATH}?${params}`);
    const response = yield* client.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`),
      ),
    );
    // A hub without the route, or with its ledger off, holds no tagged requests. Any other 503
    // is an outage.
    if (response.status === 404) return "disabled" as const;
    if (response.status === 503) {
      const failure = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      if (isLedgerDisabled(failure)) return "disabled" as const;
    }
    const ok = yield* HttpClientResponse.filterStatusOk(response);
    return yield* decodeProxyUsageRequestsPage(yield* ok.json);
  }, Effect.timeout("15 seconds"));

  return {
    readAccounts,
    readSourceUsage,
    readModels,
    readUsageRequests,
    consume,
    clearAccountCooldowns,
  };
});
