import {
  type EnvironmentId,
  type ModelSelection,
  type ServerSettings,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type UsageLimitsReport,
  type ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderResetCredits,
  type ServerProviderSlashCommand,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageAmount,
  type ServerProviderUsageLimits,
  type ServerProviderUsageSource,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";
import { formatMoney } from "./usageFormat.ts";

const MINUTE = 60_000;

const USAGE_DRIVER_LABELS: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  claudeAgent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "Pi",
};

function usageDriverLabel(driver: string): string {
  return USAGE_DRIVER_LABELS[driver] ?? driver;
}

// One hub is often entered as localhost in settings and 127.0.0.1 in a model base URL.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function usageOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = LOOPBACK_HOSTS.has(url.hostname) ? "localhost" : url.hostname;
    return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

type UsageLimitProvider = {
  readonly driver?: ServerProvider["driver"] | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
};

const CLAUDE_SCOPED_WINDOW_PREFIX = "seven_day_";

function filterUsageWindowsForModel(
  driver: ServerProvider["driver"] | undefined,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  model?: string | null,
): ReadonlyArray<ServerProviderUsageWindow> {
  const matching = windows.filter(
    (window) =>
      (typeof model !== "string" ||
        window.modelIds === undefined ||
        window.modelIds.includes(model)) &&
      (typeof model !== "string" ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  if (model === undefined) return matching;
  if (model === null) {
    // A model-scoped Claude weekly allowance blocks only its own model; an unknown model is not blocked.
    if (driver === "claudeAgent") {
      return matching.filter((window) => !window.id.startsWith("seven_day_"));
    }
    if (driver === "codex") {
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return matching.filter((window) => window.id !== "individual" || !hasPlanWindows);
    }
    return matching;
  }
  switch (driver) {
    case "cursor": {
      const hasSplitPools = matching.some(
        (window) => window.id === "apiPercentUsed" || window.id === "autoPercentUsed",
      );
      if (!hasSplitPools) return matching;
      return /^(auto|default|grok|composer)/.test(model)
        ? matching.filter(
            (window) => window.id === "apiPercentUsed" || window.id === "autoPercentUsed",
          )
        : matching.filter((window) => window.id === "apiPercentUsed");
    }
    case "claudeAgent": {
      const normalizedModel = model
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const boundedModel = `_${normalizedModel}_`;
      return matching.filter((window) => {
        if (!window.id.startsWith("seven_day_")) return true;
        const scope = window.id
          .slice("seven_day_".length)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .replace(/^claude_/, "");
        return scope.length === 0 || boundedModel.includes(`_${scope}_`);
      });
    }
    case "antigravity": {
      // `agy usage` meters Gemini and Claude/GPT ("3p-") models in separate buckets.
      const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
      return matching.filter((window) => {
        const pool = window.id.match(/^(gemini|3p)-/)?.[1];
        return (
          pool === undefined ||
          family === undefined ||
          (pool === "gemini") === (family === "gemini")
        );
      });
    }
    case "codex": {
      // Spark has its own Codex rate-limit bucket, which the Codex adapter omits from the main
      // allowance windows, so unscoped Codex windows do not govern Spark models.
      if (/(?:^|[-/])spark(?:$|[-/])/i.test(model)) {
        return matching.filter((window) => window.modelIds !== undefined);
      }
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return matching.filter((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "opencode":
      return matching.filter(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return matching;
  }
}

export function usageWindowsForModel(
  provider: ServerProvider | UsageLimitProvider | undefined,
  model?: string | null,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (provider?.usageLimits?.unavailable) return [];
  const windows = provider?.usageLimits?.windows ?? [];
  // A provider reading another provider's login reports that login's pool, so classify by its owner.
  const driver = provider?.usageLimits?.ownerDriver ?? provider?.driver;
  return filterUsageWindowsForModel(driver, windows, model);
}

function exhaustedUsageWindows(
  provider: UsageLimitProvider | undefined,
  now: number,
  model?: string | null,
) {
  const applicable = usageWindowsForModel(provider, model);
  // Claude's monthly spend cap covers extra usage when the account has plan windows.
  const hasClaudePlanWindows =
    (provider?.usageLimits?.ownerDriver ?? provider?.driver) === "claudeAgent" &&
    applicable.some((window) => window.id === "five_hour" || window.id === "seven_day");
  const exhausted = applicable.filter(
    (window) =>
      !(hasClaudePlanWindows && window.id === "monthly_spend") &&
      (window.usedPercent ?? 0) >= 100 &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (
    typeof model === "string" &&
    (provider?.usageLimits?.ownerDriver ?? provider?.driver) === "cursor" &&
    /^(auto|default|grok|composer)/.test(model) &&
    applicable.some((window) => window.id === "apiPercentUsed" || window.id === "autoPercentUsed")
  ) {
    const api = exhausted.find((window) => window.id === "apiPercentUsed");
    const auto = exhausted.find((window) => window.id === "autoPercentUsed");
    return auto && api ? [api, auto] : [];
  }
  return exhausted;
}

export function exhaustedUsageWindow(
  provider: ServerProvider | UsageLimitProvider | undefined,
  now: number,
  model?: string | null,
) {
  return exhaustedUsageWindows(provider, now, model)[0];
}

export function usageLimitResetAt(
  provider: UsageLimitProvider | undefined,
  now: number,
  model?: string | null,
): string | null {
  if (provider?.usageLimits?.unavailable) return null;
  const windows = exhaustedUsageWindows(provider, now, model);
  if (windows.length === 0) return null;
  const resets = windows.map((window) => Date.parse(window.resetsAt ?? ""));
  // Cursor's own models can spend either pool when split pools are reported; other limits must all reset.
  const alternativePools =
    (provider?.usageLimits?.ownerDriver ?? provider?.driver) === "cursor" &&
    typeof model === "string" &&
    /^(auto|default|grok|composer)/.test(model) &&
    windows.some((window) => window.id === "apiPercentUsed" || window.id === "autoPercentUsed");
  if (!alternativePools && resets.some((reset) => !Number.isFinite(reset))) return null;
  const known = resets.filter(Number.isFinite);
  if (known.length === 0) return null;
  const reset = alternativePools ? Math.min(...known) : Math.max(...known);
  return DateTime.formatIso(DateTime.makeUnsafe(reset));
}

export function isPiHubModelProvider(provider: string | undefined): boolean {
  return (
    provider !== undefined &&
    (/^cliproxy(?:api)?(?:-|$)/.test(provider) || provider.startsWith("t3-discover-"))
  );
}

function quotaDriverForModel(
  driver: ServerProvider["driver"],
  model?: string | null,
): ServerProvider["driver"] {
  if (driver !== "pi" && driver !== "opencode") return driver;
  const cleaned = model
    ?.replace(/\[1m\]$/i, "")
    .replace(/\([^)]*\)$/, "")
    .replace(/:fast$/i, "");
  const modelProvider = cleaned?.split(/[/:]/)[0];
  if (modelProvider === "opencode-go" || modelProvider === "opencode") {
    return "opencode" as ServerProvider["driver"];
  }
  const modelId = cleaned?.split(/[/:]/).at(-1);
  if (modelId?.startsWith("claude-")) return "claudeAgent" as ServerProvider["driver"];
  if (modelId !== undefined && /^(?:gpt-|codex(?:-|$)|o\d(?:-|$))/.test(modelId)) {
    return "codex" as ServerProvider["driver"];
  }
  return driver;
}

type UsageTargetProvider = Pick<ServerProvider, "driver" | "auth" | "usageRoutes"> &
  Partial<Pick<ServerProvider, "usageLimits" | "usageSources">>;

/** Filters a limit snapshot's windows to those that meter `model`. */
export function filterUsageLimitsForModel(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
  model: string | null,
): ServerProviderUsageLimits {
  if (limits.windows.length === 0) return limits;
  const effectiveDriver = limits.ownerDriver ?? driver;
  const windows = filterUsageWindowsForModel(effectiveDriver, limits.windows, model);
  return windows.length === limits.windows.length ? limits : { ...limits, windows };
}

type ProviderUsageTarget =
  | {
      readonly kind: "hub";
      readonly route: ReturnType<typeof resolveInstanceHubRoutes>;
      /** Healthy routed hubs, narrowed to matched accounts with model-filtered windows. */
      readonly hubs: UsageLimitSourceSnapshots;
      readonly accounts: readonly UsageLimitSourceAccount[];
      readonly readableAccounts: readonly UsageLimitSourceAccount[];
    }
  | {
      readonly kind: "local";
      readonly route: ReturnType<typeof resolveInstanceHubRoutes>;
      /** True when the instance names a custom endpoint or route that matched no configured hub. */
      readonly unmatchedEndpoint: boolean;
      readonly ownLimits: ServerProviderUsageLimits | null;
      readonly nativeSources: readonly ServerProviderUsageSource[];
    }
  | {
      /** A Pi hub-prefixed model with no configured hub route must not leak local CLI limits. */
      readonly kind: "none";
      readonly route: ReturnType<typeof resolveInstanceHubRoutes>;
    };

/**
 * Canonical model-aware usage target resolution for one provider instance: resolves whether
 * a turn spends a routed hub pool, local instance limits/usageSources, or nothing.
 */
export function resolveProviderUsageTarget(
  sources: UsageLimitSourceSnapshots,
  provider: UsageTargetProvider,
  model: string | null,
): ProviderUsageTarget {
  const route = resolveInstanceHubRoutes(provider, sources, model);
  const modelProvider = model?.split(/[/:]/)[0];
  const piHubModel = provider.driver === "pi" && isPiHubModelProvider(modelProvider);
  if (route.hubs.length > 0) {
    const healthyHubs = route.hubs.filter((source) => !source.error);
    const matchesAccount = matchRoutedHubAccount(route, healthyHubs, provider.driver, model);
    const hubs = healthyHubs.map((source) => ({
      ...source,
      accounts: source.accounts
        .filter((account) => matchesAccount(account, source))
        .map((account) => ({
          ...account,
          usageLimits: filterUsageLimitsForModel(account.driver, account.usageLimits, model),
        })),
    }));
    const accounts = hubs.flatMap((source) => source.accounts);
    const readableAccounts = accounts.filter(
      (account) => limitsNotice(account.usageLimits) === null,
    );
    return { kind: "hub", route, hubs, accounts, readableAccounts };
  }
  if (piHubModel) {
    return { kind: "none", route };
  }
  const ownDriver = provider.usageLimits?.ownerDriver ?? provider.driver;
  const ownLimits =
    provider.usageLimits !== undefined && ownDriver === route.driver ? provider.usageLimits : null;
  const nativeSources = (provider.usageSources ?? []).filter((source) => {
    const sourceDriver = source.limits.ownerDriver ?? source.driver;
    if (sourceDriver !== route.driver) return false;
    // On Pi, a ChatGPT (`codex`) OAuth source only meters `openai-codex/*` models, not direct API keys.
    return (
      provider.driver !== "pi" ||
      sourceDriver !== "codex" ||
      model === null ||
      modelProvider === "openai-codex"
    );
  });
  return {
    kind: "local",
    route,
    unmatchedEndpoint: route.origins.length > 0,
    ownLimits,
    nativeSources,
  };
}

function earliestHubAccountResetAt(
  accounts: readonly UsageLimitSourceAccount[],
  now: number,
  model: string | null,
): string | null {
  let earliest: number | null = null;
  for (const account of accounts) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const resetIso = usageLimitResetAt(account, now, model);
    if (resetIso === null) return null;
    const recoversAt = Date.parse(resetIso);
    if (!Number.isFinite(recoversAt) || recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

/** True when a routed hub target may still serve the model via an errored/missing hub or an unmetered route. */
export function hubTargetMayHaveCapacity(
  target: Extract<ProviderUsageTarget, { readonly kind: "hub" }>,
  model: string | null,
): boolean {
  if (target.hubs.length !== target.route.hubs.length) return true;
  const healthyOrigins = new Set(
    target.hubs.flatMap((hub) => {
      const raw = hub.origin ?? hub.endpoint;
      const origin = raw ? usageOrigin(raw) : null;
      return origin ? [origin] : [];
    }),
  );
  if (!target.route.usageRouteOrigins.every((origin) => healthyOrigins.has(origin))) return true;
  return hubHasUnmeteredRoute(target.hubs, target.route.driver, model);
}

/**
 * Resolves the reset timestamp for a provider's active model without leaking local CLI limits
 * onto hub-routed instances.
 */
export function resolveUsageLimitResetAt(
  sources: UsageLimitSourceSnapshots,
  provider: UsageTargetProvider | undefined,
  now: number,
  model?: string | null,
): string | null {
  if (provider === undefined) return null;
  const target = resolveProviderUsageTarget(sources, provider, model ?? null);
  if (target.kind === "hub") {
    if (hubTargetMayHaveCapacity(target, model ?? null)) return null;
    return earliestHubAccountResetAt(target.accounts, now, model ?? null);
  }
  if (target.kind === "none" || target.unmatchedEndpoint) return null;
  const ownReset =
    target.ownLimits === null
      ? null
      : usageLimitResetAt({ driver: provider.driver, usageLimits: target.ownLimits }, now, model);
  if (ownReset !== null) return ownReset;
  let earliestNative: string | null = null;
  for (const source of target.nativeSources) {
    const resetAt = usageLimitResetAt(
      { driver: source.driver, usageLimits: source.limits },
      now,
      model,
    );
    if (
      resetAt !== null &&
      (earliestNative === null || Date.parse(resetAt) < Date.parse(earliestNative))
    ) {
      earliestNative = resetAt;
    }
  }
  return earliestNative;
}

const POOLED_LIMITS_ENVIRONMENT = "routed-hub-pool" as EnvironmentId;

/**
 * Resolves the merged limit pool for a hub-routed provider instance and model, including fresher
 * readings from matching local logins with the same model-window filter applied before merging.
 */
export function resolveRoutedHubLimitPool(input: {
  readonly provider: ServerProvider;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): {
  readonly windows: readonly LimitPoolWindow[];
  readonly amounts: readonly LimitPoolAmount[];
} | null {
  const target = resolveProviderUsageTarget(input.sources, input.provider, input.model);
  if (target.kind !== "hub" || target.readableAccounts.length === 0) return null;

  const resolveKey = accountKeyResolver([
    ...input.providers.filter((candidate) => candidate.enabled).map(nativeReport),
    ...input.providers.flatMap((candidate) =>
      (candidate.usageSources ?? []).map(usageSourceReport),
    ),
    ...target.readableAccounts,
  ]);
  const routedKeys = new Set(
    target.readableAccounts.flatMap((account) => {
      const key = resolveKey(account);
      return key === null ? [] : [key];
    }),
  );

  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to;
  // filter its windows for `model` too so fresher local readings never reintroduce excluded windows.
  const signedIn: ServerProvider[] = [];
  for (const candidate of input.providers) {
    const ownKey = candidate.usageLimits !== undefined ? resolveKey(nativeReport(candidate)) : null;
    const filteredOwn =
      ownKey !== null && routedKeys.has(ownKey) && candidate.usageLimits !== undefined
        ? filterUsageLimitsForModel(candidate.driver, candidate.usageLimits, input.model)
        : undefined;
    const keepOwn = filteredOwn !== undefined && limitsNotice(filteredOwn) === null;
    const matchingSources = (candidate.usageSources ?? []).flatMap((source) => {
      const key = resolveKey(usageSourceReport(source));
      if (key === null || !routedKeys.has(key)) return [];
      const filtered = filterUsageLimitsForModel(source.driver, source.limits, input.model);
      return limitsNotice(filtered) === null ? [{ ...source, limits: filtered }] : [];
    });
    if (!keepOwn && matchingSources.length === 0) continue;
    signedIn.push({
      ...candidate,
      usageLimits: keepOwn ? filteredOwn : undefined,
      usageSources: matchingSources,
    });
  }

  const presentations = new Map([
    [
      POOLED_LIMITS_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: target.hubs },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), input.now);
  return pools.length > 0
    ? {
        windows: pools.flatMap(displayLimitWindows),
        amounts: pools.flatMap((pool) => pool.amounts),
      }
    : null;
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || !input.fallbackSelection) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(provider, input.now, selection.model);
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !provider ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isProviderAvailable(fallback) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return unchanged;
  return {
    selection: input.fallbackSelection,
    fallback: { provider, resetsAt: window.resetsAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T3 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

export function providersWithLimits(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      (provider.usageLimits !== undefined || (provider.usageSources?.length ?? 0) > 0),
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        links.set(external.url, {
          ...external,
          message: provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(links.get(external.url)?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  // A provider reading another provider's login reports that provider's subscription, so the same
  // account merges on both cards instead of appearing once per reader.
  const owner = limits?.ownerDriver ?? driver;
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${owner}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${owner}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

const usageSourceReport = (source: ServerProviderUsageSource): AccountReport => ({
  driver: source.driver,
  email: source.email,
  workspaceId: source.workspaceId,
  usageLimits: source.limits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string; readonly label?: string | undefined }) =>
  account.label ?? account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.providers ?? []).flatMap((provider) =>
        (provider.usageSources ?? []).map(usageSourceReport),
      ),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly workspaceId: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const displayName = previous.displayName ?? next.displayName;
    accounts.set(key, {
      ...previous,
      displayName:
        hubEmail &&
        displayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
          ? null
          : displayName,
      workspaceId: previous.workspaceId ?? next.workspaceId,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      // The first entry is the login itself; a hub only names an account it alone reports.
      sourceLabel: previous.sourceLabel ?? (environments.length > 0 ? null : next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        merge(nativeRowKey(resolveKey, environmentId, provider), {
          key: `${environmentId}:${provider.instanceId}`,
          driver: provider.usageLimits.ownerDriver ?? provider.driver,
          displayName: provider.displayName?.trim() || null,
          email: provider.auth.email,
          workspaceId: provider.auth.workspaceId,
          plan: provider.auth.label,
          accentColor: provider.accentColor,
          environments: [{ environmentId, label }],
          sourceLabel: null,
          redeem: { environmentId, input: { instanceId: provider.instanceId } },
          limits: provider.usageLimits,
        });
      }
      // A local source outlives the provider's primary limits, e.g. ChatGPT without an OpenCode Go key.
      for (const source of provider.usageSources ?? []) {
        if (limitsNotice(source.limits) !== null) continue;
        // The instance only reads this login, so a known e-mail names it better than the reader.
        const named = !source.email;
        merge(
          resolveKey(usageSourceReport(source)) ??
            `${environmentId}:${provider.instanceId}:${source.id}`,
          {
            key: `${environmentId}:${provider.instanceId}:${source.id}`,
            driver: source.driver,
            displayName: named ? provider.displayName?.trim() || null : null,
            email: source.email,
            workspaceId: source.workspaceId,
            plan: provider.auth.label,
            accentColor: named ? provider.accentColor : undefined,
            environments: [{ environmentId, label }],
            sourceLabel: source.label,
            redeem: { environmentId, input: { instanceId: provider.instanceId } },
            limits: source.limits,
          },
        );
      }
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          workspaceId: account.workspaceId,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
      for (const source of provider.usageSources ?? []) {
        if (limitsNotice(source.limits) === null) {
          shownRows.add(
            resolveKey(usageSourceReport(source)) ??
              `${environmentId}:${provider.instanceId}:${source.id}`,
          );
        }
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  /** Pooled money for this window, or null unless every member reports it in one currency. */
  readonly amount: ServerProviderUsageAmount | null;
  readonly pace: LimitPace | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPoolAmount {
  readonly id: string;
  readonly label: string;
  readonly total: ServerProviderUsageAmount | null;
  readonly columns: ReadonlyArray<{
    readonly account: LimitAccount;
    readonly amount: ServerProviderUsageAmount | null;
    readonly resetsAt?: string | undefined;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
  readonly amounts: readonly LimitPoolAmount[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  const separator = window.label.indexOf(" · ");
  const labelGroup = separator > 0 ? window.label.slice(0, separator).trim().toLowerCase() : null;
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase() ?? null;
  const key =
    (labelGroup !== "antigravity" ? labelGroup : null) ?? idPrefix ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return {
      driver,
      accounts: sorted,
      windows: poolWindows(sorted, now),
      amounts: poolAmounts(sorted),
    };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex primary/secondary ids name slots; its individual credit cap is a separate allowance.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" && window.id !== "individual"
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      amount: poolWindowAmount(members),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

// The pool's percentage averages its accounts, each capped at its allowance. Summed money agrees
// with it only when every account has the same allowance and none has overspent; otherwise each
// account keeps its own figure.
function poolWindowAmount(members: readonly LimitPoolMember[]): ServerProviderUsageAmount | null {
  const amounts = members.flatMap((member) => (member.window.amount ? [member.window.amount] : []));
  const limit = amounts[0]?.limit;
  if (amounts.length !== members.length) return null;
  if (
    amounts.length > 1 &&
    (limit === undefined ||
      amounts.some((amount) => amount.limit !== limit || (amount.used ?? 0) > limit))
  ) {
    return null;
  }
  return sumUsageAmounts(amounts);
}

/**
 * Money is only worth summing across accounts that all report it in one currency; a field is
 * summed only when every account reports it, so a partial total never reads as complete.
 */
function sumUsageAmounts(
  amounts: readonly ServerProviderUsageAmount[],
): ServerProviderUsageAmount | null {
  const first = amounts[0];
  if (!first) return null;
  if (amounts.some((amount) => amount.currency !== first.currency)) return null;
  const field = (key: "used" | "limit" | "remaining") =>
    amounts.every((amount) => amount[key] !== undefined)
      ? amounts.reduce((sum, amount) => sum + (amount[key] ?? 0), 0)
      : undefined;
  const used = field("used");
  const limit = field("limit");
  const remaining = field("remaining");
  if (used === undefined && limit === undefined && remaining === undefined) return null;
  return {
    currency: first.currency,
    ...(used === undefined ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined ? {} : { remaining }),
  };
}

function poolAmounts(accounts: readonly LimitAccount[]): readonly LimitPoolAmount[] {
  type Line = NonNullable<ServerProviderUsageLimits["amounts"]>[number];
  const lines = new Map<
    string,
    { readonly label: string; readonly byAccount: Map<string, Line> }
  >();
  for (const account of accounts) {
    for (const line of account.limits.amounts ?? []) {
      const entry = lines.get(line.id) ?? { label: line.label, byAccount: new Map() };
      entry.byAccount.set(account.key, line);
      lines.set(line.id, entry);
    }
  }
  return [...lines].map(([id, { label, byAccount }]) => {
    const columns = accounts.map((account) => {
      const line = byAccount.get(account.key);
      return {
        account,
        amount: line?.amount ?? null,
        ...(line?.resetsAt ? { resetsAt: line.resetsAt } : {}),
      };
    });
    return {
      id,
      label,
      total: sumUsageAmounts(columns.flatMap((column) => (column.amount ? [column.amount] : []))),
      columns,
    };
  });
}

/** The words both clients render for one money figure. */
export function describeUsageAmount(amount: ServerProviderUsageAmount): {
  readonly value: string;
  readonly qualifier: string;
} {
  if (amount.used !== undefined && amount.limit !== undefined) {
    return {
      value: formatMoney(amount.used, amount.currency),
      qualifier: `of ${formatMoney(amount.limit, amount.currency)} used`,
    };
  }
  if (amount.remaining !== undefined) {
    return { value: formatMoney(amount.remaining, amount.currency), qualifier: "left" };
  }
  if (amount.used !== undefined) {
    return { value: formatMoney(amount.used, amount.currency), qualifier: "spent" };
  }
  return { value: formatMoney(amount.limit ?? 0, amount.currency), qualifier: "limit" };
}

function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  // Money with no allowance has no bar, but it is still something to show.
  if (limits.windows.length === 0 && (limits.amounts?.length ?? 0) === 0) {
    return "No limits reported.";
  }
  return null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

function resetMillis(window: Pick<ServerProviderUsageWindow, "resetsAt">): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// Bars show quota remaining, so even pace tracks time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: Pick<ServerProviderUsageWindow, "resetsAt">,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some(
      (provider) => provider.driver === driver || provider.usageLimits?.ownerDriver === driver,
    ) ||
    providers.some(
      (provider) =>
        provider.enabled &&
        (provider.usageSources ?? []).some(
          (source) =>
            source.driver === driver &&
            limitsNotice(source.limits) === null &&
            source.limits.windows.length > 0,
        ),
    ) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).flatMap((provider) => [
      provider.driver,
      ...(provider.usageLimits?.ownerDriver ? [provider.usageLimits.ownerDriver] : []),
      ...(provider.usageSources ?? []).map((source) => source.driver),
    ]),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    const providerRouteSupported =
      provider.enabled &&
      (provider.usageRoutes ?? []).some((route) => supportedDrivers.has(route.driver));
    if (!unreadableSource && !providerRouteSupported && !supportedDrivers.has(provider.driver)) {
      return provider;
    }
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/**
 * Model-aware hub routing for an instance: matches its `auth.endpoint` plus per-driver
 * `usageRoutes` (normalizing loopback hosts like `127.0.0.1` and `localhost`), and excludes
 * CLIProxyAPI hubs for direct non-hub Pi models.
 */
export function resolveInstanceHubRoutes(
  provider: Pick<ServerProvider, "driver" | "auth" | "usageRoutes">,
  sources: UsageLimitSourceSnapshots,
  model?: string | null,
): {
  readonly driver: ServerProvider["driver"];
  readonly hubs: UsageLimitSourceSnapshots;
  readonly origins: readonly string[];
  readonly usageRouteOrigins: readonly string[];
  readonly driversByOrigin: ReadonlyMap<string, ReadonlySet<ServerProvider["driver"]>>;
  readonly directOnly: boolean;
} {
  const driver = quotaDriverForModel(provider.driver, model);
  const modelProvider = model?.split(/[/:]/)[0];
  const isPiHubModel = provider.driver === "pi" && isPiHubModelProvider(modelProvider);
  if (provider.driver === "pi" && model != null && !isPiHubModel) {
    return {
      driver,
      hubs: [],
      origins: [],
      usageRouteOrigins: [],
      driversByOrigin: new Map(),
      directOnly: true,
    };
  }
  const driversByOrigin = new Map<string, Set<ServerProvider["driver"]>>();
  const usageRouteOrigins = new Set<string>();
  const addOriginDriver = (
    raw: string,
    routeDriver: ServerProvider["driver"],
    fromUsageRoute = false,
  ) => {
    const origin = usageOrigin(raw);
    if (!origin) return;
    const set = driversByOrigin.get(origin) ?? new Set<ServerProvider["driver"]>();
    set.add(routeDriver);
    driversByOrigin.set(origin, set);
    if (fromUsageRoute) usageRouteOrigins.add(origin);
  };
  if (provider.auth.endpoint) {
    addOriginDriver(provider.auth.endpoint, provider.driver);
    if (driver !== provider.driver) addOriginDriver(provider.auth.endpoint, driver);
  }
  // Non-Claude/non-Codex CLIProxyAPI models on Pi (e.g. v8 OpenRouter/Gemini slugs) resolve with
  // driver === "pi", so include all configured hub routes and let hubRoutes match by model slug.
  const matchAllPiHubRoutes = isPiHubModel && driver === provider.driver;
  for (const route of provider.usageRoutes ?? []) {
    if (
      provider.driver === "pi" &&
      modelProvider !== undefined &&
      route.subProvider !== undefined
    ) {
      if (route.subProvider !== modelProvider) continue;
      // An exact Pi subProvider match pins this model to this hub origin even when the wire API
      // differs from the model's inferred driver (e.g. Claude models on an OpenAI-compatible hub).
      addOriginDriver(route.origin, matchAllPiHubRoutes ? route.driver : driver, true);
      continue;
    }
    if (model != null && !matchAllPiHubRoutes && route.driver !== driver) continue;
    addOriginDriver(route.origin, route.driver, true);
  }
  if (driversByOrigin.size === 0) {
    return {
      driver,
      hubs: [],
      origins: [],
      usageRouteOrigins: [],
      driversByOrigin,
      directOnly: false,
    };
  }
  const hubs = sources.filter((source) => {
    const rawOrigin = source.origin ?? source.endpoint;
    const origin = rawOrigin ? usageOrigin(rawOrigin) : null;
    return origin !== null && driversByOrigin.has(origin);
  });
  return {
    driver,
    hubs,
    origins: [...driversByOrigin.keys()],
    usageRouteOrigins: [...usageRouteOrigins],
    driversByOrigin,
    directOnly: false,
  };
}

/** Matches hub accounts for a resolved instance route, including null-model Pi routes and v8 model slugs. */
function matchRoutedHubAccount(
  route: Pick<ReturnType<typeof resolveInstanceHubRoutes>, "driver" | "driversByOrigin">,
  hubs: UsageLimitSourceSnapshots,
  providerDriver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount, hub?: UsageLimitSourceSnapshots[number]) => boolean {
  if (model == null && route.driver === providerDriver && route.driversByOrigin.size > 0) {
    const allRoutedDrivers = new Set(
      [...route.driversByOrigin.values()].flatMap((set) => [...set]),
    );
    return (account, hub) => {
      const rawOrigin = hub ? (hub.origin ?? hub.endpoint) : undefined;
      const origin = rawOrigin ? usageOrigin(rawOrigin) : null;
      const allowed = origin ? route.driversByOrigin.get(origin) : undefined;
      return (allowed ?? allRoutedDrivers).has(account.driver);
    };
  }
  const byModel = hubRoutes(hubs, route.driver, model);
  return (account) => byModel(account);
}

function hubModelSlugCandidates(model: string | null): {
  readonly qualified: ReadonlyArray<string>;
  readonly bareLeaf: ReadonlyArray<string>;
} {
  if (model == null) return { qualified: [], bareLeaf: [] };
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model.replace(/\[1m\]$/i, "");
  // Strip thinking and :fast suffixes in either order while keeping exact variants for namespace stripping.
  const withoutFastOnly = full.replace(/:fast$/i, "");
  const withoutParen = withoutFastOnly.replace(/\([^)]*\)$/, "");
  const withoutFast = withoutParen.replace(/:fast$/i, "");
  // Pi prefixes routed slugs with its provider id (e.g. "cliproxyapi/z-ai/glm-5.3-flash" -> "z-ai/glm-5.3-flash").
  const stripFirst = (value: string) =>
    value.includes("/") ? value.slice(value.indexOf("/") + 1) : undefined;
  const stripLast = (value: string) =>
    value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : undefined;
  const forms = [withoutParen, full, withoutFastOnly, withoutFast];
  const qualified = [
    ...new Set(
      forms
        .flatMap((value) => [value, stripFirst(value)])
        .filter(
          (candidate): candidate is string => candidate !== undefined && candidate.length > 0,
        ),
    ),
  ];
  const qualifiedSet = new Set(qualified);
  const bareLeaf = [
    ...new Set(
      forms
        .map(stripLast)
        .filter(
          (candidate): candidate is string =>
            candidate !== undefined && candidate.length > 0 && !qualifiedSet.has(candidate),
        ),
    ),
  ];
  return { qualified, bareLeaf };
}

/** Prefer qualified namespace slugs when any hub route lists one; fall back to bare leaf only when none do. */
function resolveHubSlugCandidates(
  sources: UsageLimitSourceSnapshots,
  model: string | null,
): ReadonlyArray<string> {
  const { qualified, bareLeaf } = hubModelSlugCandidates(model);
  if (bareLeaf.length === 0) return qualified;
  const hasQualifiedListing = sources.some(
    (source) =>
      source.accounts.some((account) =>
        qualified.some((candidate) => account.models?.includes(candidate) === true),
      ) ||
      (source.unmeteredProviders ?? []).some((provider) =>
        qualified.some((candidate) => provider.models?.includes(candidate) === true),
      ),
  );
  return hasQualifiedListing ? qualified : [...qualified, ...bareLeaf];
}

/** True when any routed hub has an enabled unmetered provider that may serve the model. */
function hubHasUnmeteredRoute(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): boolean {
  const candidates = resolveHubSlugCandidates(sources, model);
  const anyExplicitListing =
    candidates.length > 0 &&
    sources.some(
      (source) =>
        source.accounts.some((account) =>
          candidates.some((candidate) => account.models?.includes(candidate) === true),
        ) ||
        (source.unmeteredProviders ?? []).some((provider) =>
          candidates.some((candidate) => provider.models?.includes(candidate) === true),
        ),
    );
  return sources.some((source) =>
    (source.unmeteredProviders ?? []).some((provider) => {
      // Without a model list, an unmetered provider on this hub may serve any model routed to it.
      if (provider.models === undefined) return true;
      if (provider.models.length === 0) return false;
      if (candidates.length === 0) return provider.driver === driver;
      if (candidates.some((candidate) => provider.models!.includes(candidate))) return true;
      // Unlisted aliases (e.g. "opus") fall back to driver matching when no hub route lists them.
      return (
        !anyExplicitListing &&
        (provider.driver === driver ||
          provider.models.some((listed) => quotaDriverForModel(provider.driver, listed) === driver))
      );
    }),
  );
}
/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  const candidates = resolveHubSlugCandidates(sources, model);
  // Match any canonical spelling (e.g. "gpt-5.2" or "gpt-5.2(high)") per account so one hub's
  // base listing never hides another hub or account listing the exact requested slug.
  const listed = (account: UsageLimitSourceAccount) =>
    candidates.some((candidate) => account.models?.includes(candidate) === true);
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
  now: number,
  matchesAccount?: (
    account: UsageLimitSourceAccount,
    hub?: UsageLimitSourceSnapshots[number],
  ) => boolean,
): string | null {
  if (
    sources.some((source) => Boolean(source.error)) ||
    hubHasUnmeteredRoute(sources, driver, model)
  )
    return null;
  const routes = matchesAccount ?? hubRoutes(sources, driver, model);
  const matched = sources.flatMap((source) =>
    source.accounts.filter((entry) => routes(entry, source)),
  );
  return earliestHubAccountResetAt(matched, now, model);
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const route = resolveInstanceHubRoutes(selected, sources, model);
  const { driver: quotaDriver, hubs, origins, directOnly } = route;
  const routes =
    hubs.length > 0
      ? matchRoutedHubAccount(route, hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === quotaDriver;
  const shownHubs = directOnly || origins.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) =>
      source.accounts.filter((account) => routes(account, source)).map((account) => account.driver),
    ),
  );
  if (drivers.size === 0) drivers.add(quotaDriver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, shownHubs))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...providers.flatMap((provider) => (provider.usageSources ?? []).map(usageSourceReport)),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(
          hubs.flatMap((source) =>
            source.accounts.filter((account) => routes(account, source)).map(resolveKey),
          ),
        )
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (!provider.usageLimits) continue;
    const effectiveDriver = provider.usageLimits.ownerDriver ?? provider.driver;
    if (!drivers.has(effectiveDriver)) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { provider, limits: provider.usageLimits };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  // Every readable login, whatever its driver, keeps its hub duplicate off other cards.
  const nativeAccountKeys = new Set(
    providers.flatMap((candidate) => {
      if (!candidate.enabled) return [];
      return [
        nativeReport(candidate),
        ...(candidate.usageSources ?? []).map(usageSourceReport),
      ].flatMap((report) => {
        const key = resolveKey(report);
        const limits = report.usageLimits;
        // Only a windowed native login keeps its hub duplicate off; the report lists windows.
        return key && limits && limits.windows.length > 0 && !limits.unavailable ? [key] : [];
      });
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver: limits.ownerDriver ?? provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of selected.usageSources ?? []) {
    // Quota windows only; a money-only login is not part of the agent-facing limits report.
    if (limitsNotice(source.limits) !== null || source.limits.windows.length === 0) continue;
    if (routedKeys) {
      const accountKey = resolveKey(usageSourceReport(source));
      if (accountKey === null || !routedKeys.has(accountKey)) continue;
    } else if (!drivers.has(source.driver)) {
      continue;
    }
    accounts.push({
      id: `${selected.instanceId}:${source.id}`,
      driver: source.driver,
      label: `${source.label} · ${selected.displayName?.trim() || String(selected.driver)}`,
      sourceLabel: source.label,
      instanceId: selected.instanceId,
      resetCreditInput: { instanceId: selected.instanceId },
      ...(source.email ? { email: source.email } : {}),
      limits: source.limits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter((account) => routes(account, source));
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

export interface ProviderLimitWindow {
  readonly key: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly windowDurationMins: number | undefined;
  readonly remainingPercent: number;
  readonly timeLeftPercent: number | null;
  readonly pace: LimitPace | null;
  readonly accounts: number;
  readonly readyAccounts: number;
  readonly resetsAt: string | null;
  /** Pools only: the share of the pool the next reset returns. */
  readonly restoresPercent: number | null;
  readonly resetCredits: ServerProviderResetCredits | null;
}

export interface ProviderLimitsSummary {
  readonly windows: readonly ProviderLimitWindow[];
  readonly sources: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly windows: readonly ProviderLimitWindow[];
  }>;
  readonly exhausted: boolean;
}

function summarizePool(pool: LimitPool, now: number): readonly ProviderLimitWindow[] {
  return displayLimitWindows(pool).map((window) => {
    const timeLeft = window.members.flatMap((member) => {
      const left = paceRemainingPercent(member.window, now);
      return left === null ? [] : [left];
    });
    const single = window.members.length === 1 ? window.members[0] : undefined;
    const upcoming = window.resets.filter((reset) => reset.at > now);
    const next = single
      ? upcoming[0]
      : (upcoming.find((reset) => reset.restoresPercent > 0) ?? upcoming[0]);
    const credits = single?.account.limits.resetCredits;
    return {
      key: `${window.kind}:${window.id}`,
      kind: window.kind,
      label: window.label,
      windowDurationMins: window.members[0]?.window.windowDurationMins,
      remainingPercent: window.remainingPercent,
      timeLeftPercent:
        timeLeft.length === 0
          ? null
          : Math.round(timeLeft.reduce((sum, left) => sum + left, 0) / timeLeft.length),
      pace: window.pace,
      accounts: window.members.length,
      readyAccounts: window.members.filter((member) => member.window.usedPercent < 100).length,
      resetsAt: next?.member.window.resetsAt ?? null,
      restoresPercent: single ? null : (next?.restoresPercent ?? null),
      resetCredits: credits?.availableCount ? credits : null,
    };
  });
}

/**
 * One model picker card: the instance's own account, its local usage sources, then accounts from
 * hubs reachable at its routes, pooled per source and driver. Hub accounts that duplicate a native
 * login stay on that login's card.
 */
export function summarizeProviderLimits(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ProviderLimitsSummary | null {
  const resolveKey = accountKeyResolver([
    ...providers.filter((candidate) => candidate.enabled).map(nativeReport),
    ...providers.flatMap((candidate) =>
      (candidate.usageSources ?? []).map((source) => ({
        driver: source.driver,
        email: source.email,
        workspaceId: source.workspaceId,
        usageLimits: source.limits,
      })),
    ),
    ...sources.flatMap((source) => source.accounts),
  ]);
  const usable = (limits: ServerProviderUsageLimits | undefined) =>
    limits !== undefined && limitsNotice(limits) === null;
  // The picker draws bars only, so it has nothing to show for a windowless money-only login.
  const ownLimits =
    provider.usageLimits !== undefined &&
    usable(provider.usageLimits) &&
    provider.usageLimits.windows.length > 0
      ? provider.usageLimits
      : undefined;
  const own = ownLimits
    ? collectLimitPools(
        [
          {
            key: `instance:${provider.instanceId}`,
            driver: ownLimits.ownerDriver ?? provider.driver,
            displayName: provider.displayName?.trim() || null,
            email: provider.auth.email,
            workspaceId: provider.auth.workspaceId,
            plan: provider.auth.label,
            accentColor: provider.accentColor,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: ownLimits,
          },
        ],
        now,
      )[0]
    : undefined;
  const nativeKeys = new Set(
    providers.flatMap((candidate) => {
      if (!candidate.enabled) return [];
      const reports = [
        nativeReport(candidate),
        ...(candidate.usageSources ?? []).map(usageSourceReport),
      ];
      return reports.flatMap((report) => {
        const key = usable(report.usageLimits) ? resolveKey(report) : null;
        return key ? [key] : [];
      });
    }),
  );
  const { hubs, origins, driversByOrigin } = resolveInstanceHubRoutes(provider, sources);
  const localSources = (provider.usageSources ?? []).flatMap((source) => {
    // The picker shows bars, so a windowless money-only login has nothing to draw there.
    if (!usable(source.limits) || source.limits.windows.length === 0) return [];
    const pool = collectLimitPools(
      [
        {
          key: `${provider.instanceId}:${source.id}`,
          driver: source.driver,
          displayName: provider.displayName?.trim() || null,
          email: source.email,
          workspaceId: source.workspaceId,
          plan: provider.auth.label,
          accentColor: provider.accentColor,
          environments: [],
          sourceLabel: source.label,
          redeem: null,
          limits: source.limits,
        },
      ],
      now,
    )[0];
    return pool
      ? [{ id: `provider:${source.id}`, label: source.label, windows: summarizePool(pool, now) }]
      : [];
  });
  const reachableSources =
    origins.length > 0 ? hubs : sources.filter((source) => !(source.origin ?? source.endpoint));
  const pooled = reachableSources.flatMap((source) => {
    const rawOrigin = source.origin ?? source.endpoint;
    const sourceOrigin = rawOrigin ? usageOrigin(rawOrigin) : null;
    const drivers =
      (sourceOrigin ? driversByOrigin.get(sourceOrigin) : undefined) ?? new Set([provider.driver]);
    const groups = new Map<string, LimitAccount[]>();
    for (const account of source.accounts) {
      if (!drivers.has(account.driver) || !usable(account.usageLimits)) continue;
      const key = resolveKey(account);
      if (key !== null && nativeKeys.has(key)) continue;
      const group = groups.get(String(account.driver)) ?? [];
      group.push({
        key: `${source.id}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`,
        driver: account.driver,
        displayName: null,
        email: account.email,
        workspaceId: account.workspaceId,
        plan: account.plan,
        accentColor: undefined,
        environments: [],
        sourceLabel: source.label,
        redeem: null,
        limits: account.usageLimits,
      });
      groups.set(String(account.driver), group);
    }
    return [...groups].flatMap(([driver, accounts]) => {
      const pool = collectLimitPools(accounts, now)[0];
      if (!pool || pool.windows.length === 0) return [];
      const suffix = groups.size > 1 ? ` · ${usageDriverLabel(driver)}` : "";
      return [
        {
          // A stable key: reachable drivers appear and vanish, the source stays the same row.
          id: `${source.id}:${driver}`,
          label: `${source.label}${suffix}`,
          windows: summarizePool(pool, now),
        },
      ];
    });
  });
  if (!own && localSources.length === 0 && pooled.length === 0) return null;
  const ownExhausted = exhaustedUsageWindow(provider, now) !== undefined;
  const isGeneralPoolWindow = (window: ProviderLimitWindow) =>
    !window.key.slice(window.key.indexOf(":") + 1).startsWith(CLAUDE_SCOPED_WINDOW_PREFIX);
  const allSources = [...localSources, ...pooled];
  const allSourcesExhausted =
    allSources.length > 0 &&
    allSources.every((entry) =>
      entry.windows.some((window) => isGeneralPoolWindow(window) && window.remainingPercent <= 0),
    );
  return {
    windows: own ? summarizePool(own, now) : [],
    sources: allSources,
    exhausted: own ? ownExhausted : allSourcesExhausted,
  };
}
