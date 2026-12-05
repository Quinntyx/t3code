import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type EnvironmentId,
  type ProviderTurnId,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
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

export const isLedgerDisabled = (body: unknown) =>
  typeof body === "object" &&
  body !== null &&
  (body as { readonly error?: unknown }).error === "request_ledger_disabled";

/** A page must move on from `after`: rising sequence numbers and a cursor at or past them. */
export function proxyUsagePageAdvances(page: ProxyUsageRequestsPage, after: number): boolean {
  let previous = after;
  for (const request of page.requests) {
    if (request.seq <= previous) return false;
    previous = request.seq;
  }
  return page.next_cursor >= previous && (!page.has_more || page.next_cursor > after);
}

/** One ledger row as stored, keyed by the hub's own identity for it. */
export interface ProxyUsageRecord {
  readonly ledgerId: string;
  readonly seq: number;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly request: ProxyUsageRequest;
  /** The hub's clock; T3 does not correct for skew. */
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeDriver = Schema.decodeUnknownOption(ProviderDriverKind);
const decodeInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export const proxyUsageTokenCount = ({ tokens }: ProxyUsageRequest) =>
  tokens.input_uncached +
  tokens.cache_read +
  tokens.cache_write +
  tokens.output +
  tokens.unclassified;

/** Null for a row this environment cannot attribute or place in time, or that carries no tokens. */
export function proxyUsageRecord(
  ledgerId: string,
  request: ProxyUsageRequest,
  tagPrefix: string,
): ProxyUsageRecord | null {
  if (!request.tag.startsWith(tagPrefix)) return null;
  const [driver, providerInstanceId, ...thread] = request.tag.slice(tagPrefix.length).split(":");
  const parts = Option.all({
    threadId: decodeThreadId(thread.join(":")),
    driver: decodeDriver(driver),
    providerInstanceId: decodeInstanceId(providerInstanceId),
  });
  const startedAtMs = Date.parse(request.started_at);
  const finishedAtMs = Date.parse(request.finished_at);
  if (
    Option.isNone(parts) ||
    Number.isNaN(startedAtMs) ||
    Number.isNaN(finishedAtMs) ||
    proxyUsageTokenCount(request) === 0
  ) {
    return null;
  }
  return {
    ledgerId,
    seq: request.seq,
    ...parts.value,
    request,
    startedAtMs,
    finishedAtMs: Math.max(startedAtMs, finishedAtMs),
  };
}

/** One stored request, as the usage panel reads it. */
export interface ProxyUsageRow {
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  /** The turn the Claude adapter saw this response in; null for calls it never sees. */
  readonly providerTurnId: ProviderTurnId | null;
  readonly model: string;
  /** Claude Code's native subagents; the main loop and its helper calls are not delegates. */
  readonly delegate: boolean;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly totals: UsageTokenTotals;
  /** The hub could not classify some tokens, so these totals are a floor. */
  readonly incomplete: boolean;
}

/** A response the Claude adapter saw in a turn of a tagged process. */
export interface ProxyUsageObservation {
  readonly responseId: string;
  readonly threadId: ThreadId;
  readonly providerTurnId: ProviderTurnId;
  /** The usage limit source whose hub the process was tagged for. */
  readonly sourceId: string;
}

/** How many of a turn's responses have a hub row yet. */
export interface ProxyUsageTurnCoverage {
  readonly providerTurnId: ProviderTurnId;
  readonly sourceId: string;
  readonly observed: number;
  readonly matched: number;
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

/**
 * Whether a provider's inference endpoint is the hub's own address. Only an exact match counts: a
 * gateway can serve the hub and another backend under different paths of one origin.
 */
export function servedByHub(baseUrl: string, hubUrl: string): boolean {
  const base = URL.parse(baseUrl);
  const hub = URL.parse(hubUrl);
  if (base === null || hub === null || !/^https?:$/.test(hub.protocol)) return false;
  // Users often paste the hub's web panel URL, which ends in management.html.
  const hubPath = hub.pathname.replace(/(\/management\.html)?\/*$/i, "");
  return base.origin === hub.origin && base.pathname.replace(/\/*$/, "") === hubPath;
}
