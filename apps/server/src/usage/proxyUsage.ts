import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type EnvironmentId,
  type ProviderTurnId,
  type TurnModelTokenUsage,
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

// Strings the hub does not know are null, so only what attribution needs is required.
export const ProxyUsageRequest = Schema.Struct({
  seq: Count,
  request_id: OptionalText,
  tag: Schema.String,
  started_at: OptionalText,
  finished_at: OptionalText,
  provider: OptionalText,
  model: OptionalText,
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

// Rows decode one at a time, so one row outside the contract cannot block the rest of the feed.
export const ProxyUsageRequestsPage = Schema.Struct({
  ledger_id: Schema.String.check(Schema.isMinLength(1)),
  oldest_seq: Count,
  next_cursor: Count,
  has_more: Schema.Boolean,
  requests: Schema.Array(Schema.Unknown),
});
export type ProxyUsageRequestsPage = typeof ProxyUsageRequestsPage.Type;

export const decodeProxyUsageRequestsPage = Schema.decodeUnknownEffect(ProxyUsageRequestsPage);
export const decodeProxyUsageRequest = Schema.decodeUnknownOption(ProxyUsageRequest);

export const isLedgerDisabled = (body: unknown) =>
  typeof body === "object" &&
  body !== null &&
  (body as { readonly error?: unknown }).error === "request_ledger_disabled";

/** A page must move on from `after`: rising sequence numbers and a cursor at or past them. */
export function proxyUsagePageAdvances(
  page: Pick<ProxyUsageRequestsPage, "next_cursor" | "has_more">,
  seqs: ReadonlyArray<number>,
  after: number,
): boolean {
  let previous = after;
  for (const seq of seqs) {
    if (seq <= previous) return false;
    previous = seq;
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
  /** Null when the hub could not see it; the contract never sends an empty one. */
  readonly responseId: string | null;
  readonly model: string;
  readonly request: ProxyUsageRequest;
  /** The hub's clock; T3 does not correct for skew. */
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeDriver = Schema.decodeUnknownOption(ProviderDriverKind);
const decodeInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const nonEmpty = (value: string | null) => (value === null || value.length === 0 ? null : value);

/** Null for a row this environment cannot attribute or place in time. */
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
  const startedAtMs = Date.parse(request.started_at ?? "");
  const finishedAtMs = Date.parse(request.finished_at ?? "");
  if (Option.isNone(parts) || Number.isNaN(startedAtMs) || Number.isNaN(finishedAtMs)) return null;
  return {
    ledgerId,
    seq: request.seq,
    ...parts.value,
    responseId: nonEmpty(request.response_id),
    model: nonEmpty(request.response_model) ?? nonEmpty(request.model) ?? "unknown",
    request,
    startedAtMs,
    finishedAtMs: Math.max(startedAtMs, finishedAtMs),
  };
}

/**
 * One measurement the usage panel counts: a hub row, or Claude's own figures for a response the
 * Claude adapter saw that has no hub row yet. Each response counts through exactly one of them.
 */
export interface ProxyUsageRow {
  readonly source: "hub" | "claude";
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  /** The turn the Claude adapter saw this response in; null for calls it never sees. */
  readonly providerTurnId: ProviderTurnId | null;
  readonly model: string;
  /** Claude Code's native subagents; the main loop and its helper calls are not delegates. */
  readonly delegate: boolean;
  /** The hub's times; null for Claude's own figures, which are placed over their turn. */
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly totals: UsageTokenTotals;
  /** The hub could not classify some tokens, so these totals are a floor. */
  readonly incomplete: boolean;
  /** A hub row without a response id, which could be a response Claude's figures already cover. */
  readonly unidentified: boolean;
}

/** A response the Claude adapter saw in a turn of a tagged process, with Claude's own usage for it. */
export interface ProxyUsageObservation {
  readonly responseId: string;
  readonly threadId: ThreadId;
  readonly providerTurnId: ProviderTurnId;
  /** The usage limit source whose hub the process was tagged for. */
  readonly sourceId: string;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly delegate: boolean;
  /** Input includes cache reads and writes, as in `TurnModelTokenUsage`. */
  readonly usage: TurnModelTokenUsage;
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
