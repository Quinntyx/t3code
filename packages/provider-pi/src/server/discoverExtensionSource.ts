/**
 * Pi has no base-URL environment variable, so a discovered service reaches it as a registered
 * provider. The variables are the whole configuration: whatever T3 sets on this instance shows up
 * in Pi's model picker without touching the user's `models.json`.
 */
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";

export const PI_T3_DISCOVER_EXTENSION_FILENAME = "pi-t3-discover-extension.ts";

export function piEndpoint(value: unknown) {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (!url || url.origin === "null") return undefined;
  return url.origin + url.pathname.replace(/\/$/, "");
}

// A nested mount can itself be named /v1. Never infer which hub owns an ambiguous URL.
export function hubEndpoints(catalogs: ReadonlyArray<HubModelCatalog>) {
  const endpoints = new Map<string, HubModelCatalog | null>();
  for (const catalog of catalogs) {
    const mount = piEndpoint(catalog.url)?.replace(/\/management\.html$/i, "");
    if (!mount) continue;
    for (const suffix of ["", "/v1", "/v1beta", "/backend-api"]) {
      const endpoint = mount + suffix;
      endpoints.set(endpoint, endpoints.has(endpoint) ? null : catalog);
    }
  }
  return endpoints;
}

const PI_T3_HUB_MODELS_ENV = "T3_HUB_MODELS";

// Speed tiers stay in T3 (see `piSpeedTiers`), so Pi only needs the ids.
export function withHubModelsEnvironment(
  environment: NodeJS.ProcessEnv,
  catalogs: ReadonlyArray<HubModelCatalog>,
): NodeJS.ProcessEnv {
  const { [PI_T3_HUB_MODELS_ENV]: _stale, ...rest } = environment;
  const endpoints = hubEndpoints(catalogs);
  const ids = catalogs.map((catalog) => ({
    endpoints: [...endpoints].flatMap(([url, owner]) => (owner === catalog ? [url] : [])),
    models: catalog.models.map((model) => model.id),
  }));
  return catalogs.length === 0 ? rest : { ...rest, [PI_T3_HUB_MODELS_ENV]: JSON.stringify(ids) };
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

type HubCatalog = { readonly endpoints: ReadonlyArray<string>; readonly models: ReadonlyArray<string> };

function hubCatalogs(): HubCatalog[] {
  try {
    const parsed: unknown = JSON.parse(process.env.${PI_T3_HUB_MODELS_ENV} ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is HubCatalog =>
            Array.isArray(entry?.endpoints) && Array.isArray(entry.models),
        )
      : [];
  } catch {
    return [];
  }
}

function endpointOf(baseUrl: string): string {
  const url = URL.parse(baseUrl);
  return url && url.origin !== "null" ? url.origin + url.pathname.replace(/\\/$/, "") : "";
}

type RegistryModel = ReturnType<ExtensionContext["modelRegistry"]["getAll"]>[number];

// Each added model copies the shape of one configured on the same hub.
function addHubModels(pi: ExtensionAPI, models: ReadonlyArray<RegistryModel>) {
  const catalogs = hubCatalogs();
  if (catalogs.length === 0) return;
  const byProvider = new Map<string, RegistryModel[]>();
  // Virtual models have no baseUrl and fail registration; Pi keeps them apart and re-adds them.
  for (const model of models) {
    if (!model.baseUrl) continue;
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
  }
  for (const [provider, existing] of byProvider) {
    const known = new Set(existing.map((model) => model.id));
    const combined = [...existing];
    for (const catalog of catalogs) {
      const source = existing.find((model) => catalog.endpoints.includes(endpointOf(model.baseUrl)));
      if (!source) continue;
      // Another model's speed tiers must not reach the hub's models through the template.
      const { serviceTiers: _templateTiers, ...template } = source as RegistryModel & {
        readonly serviceTiers?: unknown;
      };
      for (const id of catalog.models) {
        if (known.has(id)) continue;
        known.add(id);
        combined.push({
          ...template, id, name: id,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        });
      }
    }
    if (combined.length > existing.length) pi.registerProvider(provider, { models: combined });
  }
}

// The factory awaits this list so get_available_models and --list-models see the hub without a
// separate refresh; a hub that is down only costs the timeout, never a failed startup.
export default async function registerDiscoveredServices(pi: ExtensionAPI) {
  // Pi binds extensions, and so fires session_start, before RPC mode reads its first command.
  pi.on("session_start", (_event, ctx) => addHubModels(pi, ctx.modelRegistry.getAll()));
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
