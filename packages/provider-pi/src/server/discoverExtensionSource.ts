/**
 * Pi has no base-URL environment variable, so a discovered service reaches it as a registered
 * provider. The variables are the whole configuration: whatever T3 sets on this instance shows up
 * in Pi's model picker without touching the user's `models.json`.
 */
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";

export const PI_T3_DISCOVER_EXTENSION_FILENAME = "pi-t3-discover-extension.ts";

/** JSON `HubModelCatalog[]`: each usage hub's catalog, read by T3 with the hub's management key. */
const PI_T3_HUB_MODELS_ENV = "T3_HUB_MODELS";
const MAX_HUB_MODELS_BYTES = 120 * 1024;

export function withHubModelsEnvironment(
  environment: NodeJS.ProcessEnv,
  catalogs: ReadonlyArray<HubModelCatalog>,
): NodeJS.ProcessEnv {
  const { [PI_T3_HUB_MODELS_ENV]: _stale, ...rest } = environment;
  const payload = JSON.stringify(catalogs);
  // Linux refuses to spawn with any environment string over 128 KiB, so a catalog that large
  // adds nothing rather than stopping Pi from starting.
  return catalogs.length === 0 || Buffer.byteLength(payload) > MAX_HUB_MODELS_BYTES
    ? rest
    : { ...rest, [PI_T3_HUB_MODELS_ENV]: payload };
}

export const PI_T3_DISCOVER_EXTENSION_SOURCE = `\
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PREFIX = "T3_DISCOVER_";
const SUFFIXES = ["BASE_URL", "API_KEY", "LABEL", "API"] as const;
const DEFAULT_CONTEXT_WINDOW = 200000;
const DEFAULT_MAX_TOKENS = 32000;

type Suffix = (typeof SUFFIXES)[number];
type Hub = Partial<Record<Suffix, string>>;

type HubModel = {
  readonly id: string;
  readonly name?: string;
  readonly context_window?: number;
  readonly max_tokens?: number;
};

function hubs(): Array<[string, Hub]> {
  const found = new Map<string, Hub>();
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith(PREFIX) || !value) continue;
    for (const suffix of SUFFIXES) {
      const tail = "_" + suffix;
      if (!name.endsWith(tail)) continue;
      const slug = name.slice(PREFIX.length, name.length - tail.length);
      if (slug.length === 0) continue;
      const hub = found.get(slug) ?? {};
      hub[suffix] = value;
      found.set(slug, hub);
      break;
    }
  }
  return [...found.entries()];
}

function providerId(slug: string): string {
  return "t3-discover-" + slug.toLowerCase().replace(/_/g, "-");
}

// An Anthropic base URL is the bare origin so message requests can append /v1/messages, but the
// model list still lives under /v1. An OpenAI base URL already ends in /v1.
async function listModels(baseUrl: string, api: string, apiKey: string, signal: AbortSignal) {
  const root = baseUrl.replace(/\\/+$/, "");
  const url = api === "anthropic-messages" ? root + "/v1/models" : root + "/models";
  const response = await fetch(url, {
    headers: { authorization: "Bearer " + apiKey },
    signal,
  });
  if (!response.ok) throw new Error("model list returned " + response.status);
  const payload = (await response.json()) as { data?: HubModel[] };
  return Array.isArray(payload.data) ? payload.data.filter((model) => typeof model?.id === "string") : [];
}

function toPiModel(model: HubModel) {
  return {
    id: model.id,
    name: model.name ?? model.id,
    reasoning: false,
    input: ["text", "image"] as const,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.context_window ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: model.max_tokens ?? DEFAULT_MAX_TOKENS,
  };
}

function originOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
}

type CatalogModel = { readonly id: string; readonly serviceTiers?: ReadonlyArray<unknown> };
type Catalog = Map<string, CatalogModel>;

// Keyed by origin, since a provider matches a hub by host and port; hubs on one origin merge.
function hubCatalogs(): Map<string, Catalog> {
  const catalogs = new Map<string, Catalog>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(process.env.${PI_T3_HUB_MODELS_ENV} ?? "[]");
  } catch {
    return catalogs;
  }
  if (!Array.isArray(parsed)) return catalogs;
  for (const entry of parsed) {
    const origin = originOf(typeof entry?.url === "string" ? entry.url : undefined);
    if (!origin || !Array.isArray(entry.models)) continue;
    const catalog: Catalog = catalogs.get(origin) ?? new Map();
    for (const model of entry.models) {
      if (typeof model?.id !== "string" || catalog.has(model.id)) continue;
      const tiers = Array.isArray(model.serviceTiers) && model.serviceTiers.length > 0;
      catalog.set(model.id, tiers ? { id: model.id, serviceTiers: model.serviceTiers } : { id: model.id });
    }
    catalogs.set(origin, catalog);
  }
  return catalogs;
}

type Registry = ExtensionContext["modelRegistry"];
type RegistryModel = ReturnType<Registry["getAll"]>[number] & { readonly serviceTiers?: unknown };

// A models.json provider with models on a hub's host gains the hub's other models, each cloned
// from one of its models on that host. Hub speed tiers reach models on that host without their
// own and never come from the template. Registration replaces the provider's model list, so a
// provider an extension registered is left alone: Pi's resolved models no longer carry that
// registration's request settings. Virtual models have no baseUrl; Pi keeps them separately.
function addHubModels(pi: ExtensionAPI, registry: Registry) {
  const catalogs = hubCatalogs();
  if (catalogs.size === 0) return;
  const registered = new Set(registry.getRegisteredProviderIds?.() ?? []);
  const byProvider = new Map<string, RegistryModel[]>();
  for (const model of registry.getAll() as RegistryModel[]) {
    if (registered.has(model.provider) || !model.baseUrl) continue;
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
  }
  for (const [provider, existing] of byProvider) {
    try {
      // getAll() lists only chat models, and registration must not drop the others.
      const others = (registry.getProvider?.(provider)?.getAllModels?.() ?? []).filter(
        (model) => (model.type ?? "chat") !== "chat",
      );
      const models = hubModelsFor(existing, others, catalogs);
      if (models) pi.registerProvider(provider, { models: [...models, ...others] });
    } catch {
      // A provider Pi refuses keeps its own models; the others still get the hub's.
    }
  }
}

function hubModelsFor(
  existing: RegistryModel[],
  others: ReadonlyArray<{ readonly id: string }>,
  catalogs: Map<string, Catalog>,
) {
  const catalogOf = (model: RegistryModel) => catalogs.get(originOf(model.baseUrl) ?? "");
  let tiered = false;
  const kept = existing.map((model) => {
    const tiers = catalogOf(model)?.get(model.id)?.serviceTiers;
    if (!tiers || model.serviceTiers !== undefined) return model;
    tiered = true;
    return { ...model, serviceTiers: tiers };
  });
  const known = new Set([...existing, ...others].map((model) => model.id));
  const cloned = new Set<Catalog>();
  const added: RegistryModel[] = [];
  for (const source of existing) {
    const catalog = catalogOf(source);
    if (!catalog || cloned.has(catalog)) continue;
    cloned.add(catalog);
    const { serviceTiers: _sourceTiers, ...template } = source;
    for (const model of catalog.values()) {
      if (known.has(model.id)) continue;
      known.add(model.id);
      added.push({
        ...template,
        id: model.id,
        name: model.id,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(model.serviceTiers ? { serviceTiers: model.serviceTiers } : {}),
      });
    }
  }
  return tiered || added.length > 0 ? [...kept, ...added] : undefined;
}

// The factory awaits this list so get_available_models and --list-models see the hub without a
// separate refresh; a hub that is down only costs the timeout, never a failed startup.
export default async function registerDiscoveredServices(pi: ExtensionAPI) {
  // Pi binds extensions, and so fires session_start, before RPC mode reads its first command.
  pi.on("session_start", (_event, ctx) => addHubModels(pi, ctx.modelRegistry));
  for (const [slug, hub] of hubs()) {
    const baseUrl = hub.BASE_URL;
    if (!baseUrl) continue;
    const apiKeyEnv = PREFIX + slug + "_API_KEY";
    const api = hub.API === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
    const apiKey = process.env[apiKeyEnv];
    const initial = apiKey
      ? await listModels(baseUrl, api, apiKey, AbortSignal.timeout(4000)).catch(() => [])
      : [];
    pi.registerProvider(providerId(slug), {
      name: hub.LABEL ?? providerId(slug),
      baseUrl,
      apiKey: "$" + apiKeyEnv,
      api,
      models: initial.map(toPiModel),
      async refreshModels({ signal }) {
        const current = process.env[apiKeyEnv];
        if (!current) return [];
        const models = await listModels(baseUrl, api, current, signal);
        return models.map(toPiModel);
      },
    });
  }
}
`;
