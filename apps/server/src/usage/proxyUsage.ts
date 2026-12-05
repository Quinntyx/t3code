import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

// Wire contract v1 of CLIProxyAPI's GET /v8/management/observability/usage/requests.
export const PROXY_USAGE_REQUESTS_PATH = "v8/management/observability/usage/requests";

const TAG_PATTERN = /^[A-Za-z0-9._:~%/+=-]{1,512}$/;

/** Every T3 tag starts with this, so one environment's rows read as one feed. */
export const proxyUsageTagPrefix = (environmentId: EnvironmentId) => `t3:1:${environmentId}:`;

/** The thread id goes last because it can itself contain `:`. */
export function proxyUsageTag(input: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
}): string | null {
  const tag = `${proxyUsageTagPrefix(input.environmentId)}${input.driver}:${input.providerInstanceId}:${input.threadId}`;
  return TAG_PATTERN.test(tag) ? tag : null;
}

interface ProxyUsageTagParts {
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly threadId: string;
}

function parseProxyUsageTag(tag: string, prefix: string): ProxyUsageTagParts | null {
  if (!tag.startsWith(prefix)) return null;
  const [driver, providerInstanceId, ...thread] = tag.slice(prefix.length).split(":");
  const threadId = thread.join(":");
  if (!driver || !providerInstanceId || !threadId) return null;
  return { driver, providerInstanceId, threadId };
}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const OptionalText = Schema.NullOr(Schema.String);

export const ProxyUsageRequest = Schema.Struct({
  seq: Count,
  request_id: Schema.String,
  tag: Schema.String,
  started_at: Schema.String,
  finished_at: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  response_model: OptionalText,
  response_id: OptionalText,
  service_tier: OptionalText,
  response_service_tier: OptionalText,
  agent_id: OptionalText,
  parent_agent_id: OptionalText,
  failed: Schema.Boolean,
  status_code: Schema.NullOr(Schema.Int),
  tokens: Schema.Struct({
    quality: Schema.String,
    input_uncached: Count,
    cache_read: Count,
    cache_write: Count,
    output: Count,
    reasoning: Count,
    unclassified: Count,
  }),
});
export type ProxyUsageRequest = typeof ProxyUsageRequest.Type;

export const ProxyUsageRequestsPage = Schema.Struct({
  ledger_id: Schema.String,
  server_time: Schema.String,
  oldest_seq: Count,
  next_cursor: Count,
  has_more: Schema.Boolean,
  requests: Schema.Array(ProxyUsageRequest),
});
export type ProxyUsageRequestsPage = typeof ProxyUsageRequestsPage.Type;

export const decodeProxyUsageRequestsPage = Schema.decodeUnknownEffect(ProxyUsageRequestsPage);

/** One proxied upstream attempt attributed to a T3 thread, on T3's clock. */
export interface ProxyUsageRow {
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  /** Claude Code's native subagent id; null for the main loop and its helper calls. */
  readonly agentId: string | null;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly totals: UsageTokenTotals;
}

/**
 * Rows another environment or an unrecognised tag produced, or that carry no tokens, are left
 * out. `clockOffsetMs` is the proxy clock minus T3's, so times land on T3's clock.
 */
export function proxyUsageRow(
  request: ProxyUsageRequest,
  prefix: string,
  clockOffsetMs: number,
): ProxyUsageRow | null {
  const parts = parseProxyUsageTag(request.tag, prefix);
  const startedAtMs = Date.parse(request.started_at);
  const finishedAtMs = Date.parse(request.finished_at);
  if (parts === null || Number.isNaN(startedAtMs) || Number.isNaN(finishedAtMs)) return null;
  const { tokens } = request;
  const totals: UsageTokenTotals = {
    // Tokens the proxy could not classify are still billed input.
    uncachedInputTokens: tokens.input_uncached + tokens.unclassified,
    cachedInputTokens: tokens.cache_read,
    cacheCreationTokens: tokens.cache_write,
    outputTokens: tokens.output,
    reasoningTokens: Math.min(tokens.reasoning, tokens.output),
  };
  if (
    totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      totals.outputTokens ===
    0
  ) {
    return null;
  }
  return {
    threadId: parts.threadId as ThreadId,
    driver: parts.driver as ProviderDriverKind,
    providerInstanceId: parts.providerInstanceId as ProviderInstanceId,
    model: request.response_model ?? request.model,
    agentId: request.agent_id,
    startedAtMs: startedAtMs - clockOffsetMs,
    finishedAtMs: Math.max(startedAtMs, finishedAtMs) - clockOffsetMs,
    totals,
  };
}

const CUSTOM_HEADER_LINE = /^\s*([^:\s]+)\s*:/;

/**
 * Claude Code takes custom headers as newline-separated `Name: Value` lines. The tag replaces any
 * tag line already there and keeps the user's other headers.
 */
export function withProxyUsageTagHeader(existing: string | undefined, tag: string): string {
  const kept = (existing ?? "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim().length > 0 &&
        CUSTOM_HEADER_LINE.exec(line)?.[1]?.toLowerCase() !== "x-usage-tag",
    );
  return [...kept, `X-Usage-Tag: ${tag}`].join("\n");
}
