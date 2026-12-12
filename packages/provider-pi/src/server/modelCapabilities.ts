import {
  type ModelCapabilities,
  type ModelSelection,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import {
  type HubModelCatalog,
  type HubServiceTier,
  normalizeServiceTiers,
  STANDARD_SERVICE_TIER,
} from "@t3tools/provider-core/server/ProviderHost";
import {
  createModelCapabilities,
  fastVariantDispatchModel,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

import { hubMount } from "./discoverExtensionSource.ts";

// xhigh/max require per-model thinkingLevelMap opt-in; global advertising makes set_thinking_level fail.
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

export function isPiThinkingLevel(value: string): value is PiThinkingLevel {
  return PI_THINKING_LEVELS.some((level) => level === value);
}

const PI_THINKING_LEVEL_LABELS: Record<PiThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const EMPTY_PI_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

export function canPairPiModels(baseUrl: unknown, siblingUrl: unknown) {
  const mount = hubMount(baseUrl, "api");
  return mount !== undefined && mount === hubMount(siblingUrl, "api");
}

export const piModelSlug = (model: unknown) =>
  `${recordField(model, "provider")}/${recordField(model, "id")}`;

export function piDispatchModel(
  selection: ModelSelection,
  models: ReadonlyArray<unknown> | null,
  session?: {
    readonly runningModel: unknown;
    readonly hubModels: ReadonlyArray<HubModelCatalog>;
  },
) {
  if (getModelSelectionStringOptionValue(selection, "serviceTier") !== undefined)
    return selection.model;
  return fastVariantDispatchModel(selection, (slug) => {
    const base = models?.find((entry) => piModelSlug(entry) === selection.model);
    const sibling = models?.find((entry) => piModelSlug(entry) === slug);
    if (!base || !sibling || recordField(base, "provider") !== recordField(sibling, "provider"))
      return false;
    const eligible = (model: unknown) =>
      canPairPiModels(recordField(base, "baseUrl"), recordField(model, "baseUrl")) &&
      piSpeedTiers(model, session?.hubModels).length === 0;
    const running = session?.runningModel;
    return (
      eligible(base) &&
      eligible(sibling) &&
      (!running ||
        (piModelSlug(running) !== selection.model && piModelSlug(running) !== slug) ||
        eligible(running))
    );
  });
}

export function piModelCapabilities(
  model: unknown,
  defaultThinkingLevel: unknown,
  hubModels: ReadonlyArray<HubModelCatalog> = [],
): ModelCapabilities {
  const optionDescriptors = [
    thinkingDescriptor(model, defaultThinkingLevel),
    serviceTierDescriptor(piSpeedTiers(model, hubModels)),
  ].filter(Predicate.isNotUndefined);
  return optionDescriptors.length === 0
    ? EMPTY_PI_MODEL_CAPABILITIES
    : createModelCapabilities({ optionDescriptors });
}

function thinkingDescriptor(
  model: unknown,
  defaultThinkingLevel: unknown,
): ProviderOptionDescriptor | undefined {
  const levels = supportedPiThinkingLevelsFromModel(model);
  if (levels.length === 0) return undefined;
  const defaultLevel = clampPiThinkingLevel(defaultThinkingLevel, levels);
  return {
    id: "thinking",
    label: "Thinking",
    type: "select",
    options: levels.map((level): ProviderOptionChoice => ({
      id: level,
      label: PI_THINKING_LEVEL_LABELS[level],
      ...(level === defaultLevel ? { isDefault: true } : {}),
    })),
  };
}

/**
 * The speed tiers T3 offers for a Pi model: its own `serviceTiers` (set by a provider extension)
 * when they name any, else its hub's. The picker and the tier the adapter sends both read this.
 */
export function piSpeedTiers(
  model: unknown,
  hubModels: ReadonlyArray<HubModelCatalog> = [],
): ReadonlyArray<HubServiceTier> {
  const own = normalizeServiceTiers(recordField(model, "serviceTiers"));
  if (own.length || !hubModels.length) return own;
  const mount = hubMount(recordField(model, "baseUrl"), "api");
  if (!mount) return [];
  const catalog = hubModels.find((hub) => hubMount(hub.url, "management") === mount);
  const id = recordField(model, "id");
  return catalog?.models.find((entry) => entry.id === id)?.serviceTiers ?? [];
}

// T3's injected extension sends the chosen id as the request's `service_tier`.
function serviceTierDescriptor(
  tiers: ReadonlyArray<HubServiceTier>,
): ProviderOptionDescriptor | undefined {
  const labels = new Set(["Standard"]);
  const duplicates = new Set<string>();
  for (const { name } of tiers) {
    if (labels.has(name)) duplicates.add(name);
    labels.add(name);
  }
  const options = tiers.map(({ id, name, description }): ProviderOptionChoice => ({
    id,
    label: duplicates.has(name) ? `${name} (${id})` : name,
    ...(description === undefined ? {} : { description }),
  }));
  if (options.length === 0) return undefined;
  return {
    id: "serviceTier",
    label: "Service Tier",
    type: "select",
    supportsTextGeneration: false,
    options: [{ id: STANDARD_SERVICE_TIER, label: "Standard", isDefault: true }, ...options],
    currentValue: STANDARD_SERVICE_TIER,
  };
}

function clampPiThinkingLevel(
  input: unknown,
  availableLevels: ReadonlyArray<PiThinkingLevel>,
): PiThinkingLevel | undefined {
  if (typeof input !== "string") return undefined;
  const requestedIndex = PI_THINKING_LEVELS.findIndex((level) => level === input);
  if (requestedIndex === -1) return undefined;
  const exact = availableLevels.find((level) => level === input);
  if (exact !== undefined) return exact;
  for (let index = requestedIndex + 1; index < PI_THINKING_LEVELS.length; index += 1) {
    const higher = availableLevels.find((level) => level === PI_THINKING_LEVELS[index]);
    if (higher !== undefined) return higher;
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const lower = availableLevels.find((level) => level === PI_THINKING_LEVELS[index]);
    if (lower !== undefined) return lower;
  }
  return availableLevels[0];
}

function supportedPiThinkingLevelsFromModel(model: unknown): ReadonlyArray<PiThinkingLevel> {
  if (recordField(model, "reasoning") !== true) return [];
  const thinkingLevelMap = thinkingLevelMapFromModel(model);
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function thinkingLevelMapFromModel(model: unknown): Record<string, unknown> | undefined {
  const value = recordField(model, "thinkingLevelMap");
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}
