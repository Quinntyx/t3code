import {
  type ModelCapabilities,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import type { HubModelCatalog, HubServiceTier } from "@t3tools/provider-core/server/ProviderHost";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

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

/** Selecting Standard sends no `service_tier`, leaving the endpoint's default. */
const PI_STANDARD_SERVICE_TIER = "default";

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

const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const originOf = (url: unknown) => {
  try {
    return typeof url === "string" ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
};

// Pi drops `serviceTiers` from models.json, so a hub model's tiers come from the hub that serves
// its host. Like the discovery extension, the last hub listed for a host is the one that counts.
function hubServiceTiers(
  model: unknown,
  hubModels: ReadonlyArray<HubModelCatalog>,
): ReadonlyArray<HubServiceTier> | undefined {
  const origin = originOf(recordField(model, "baseUrl"));
  if (origin === undefined) return undefined;
  for (let index = hubModels.length - 1; index >= 0; index -= 1) {
    const catalog = hubModels[index]!;
    if (originOf(catalog.url) !== origin) continue;
    return catalog.models.find((entry) => entry.id === recordField(model, "id"))?.serviceTiers;
  }
  return undefined;
}

function normalizeSpeedTiers(tiers: unknown): ReadonlyArray<HubServiceTier> {
  if (!Array.isArray(tiers)) return [];
  const speeds = new Map<string, HubServiceTier>();
  for (const tier of tiers) {
    const id = nonEmptyString(recordField(tier, "id"));
    if (id === undefined || id === PI_STANDARD_SERVICE_TIER || speeds.has(id)) continue;
    const description = nonEmptyString(recordField(tier, "description"));
    speeds.set(id, {
      id,
      name: nonEmptyString(recordField(tier, "name")) ?? id,
      ...(description === undefined ? {} : { description }),
    });
  }
  return [...speeds.values()];
}

/**
 * The speed tiers T3 offers for a Pi model: its own `serviceTiers` (set by a provider extension)
 * when they name any, else its hub's. The picker and the tier the adapter sends both read this.
 */
export function piSpeedTiers(
  model: unknown,
  hubModels: ReadonlyArray<HubModelCatalog> = [],
): ReadonlyArray<HubServiceTier> {
  const own = normalizeSpeedTiers(recordField(model, "serviceTiers"));
  return own.length > 0 ? own : normalizeSpeedTiers(hubServiceTiers(model, hubModels));
}

// T3's injected extension sends the chosen id as the request's `service_tier`.
function serviceTierDescriptor(
  tiers: ReadonlyArray<HubServiceTier>,
): ProviderOptionDescriptor | undefined {
  const options = tiers.map(({ id, name, description }): ProviderOptionChoice => ({
    id,
    label: name,
    ...(description === undefined ? {} : { description }),
  }));
  if (options.length === 0) return undefined;
  return {
    id: "serviceTier",
    label: "Service Tier",
    type: "select",
    options: [{ id: PI_STANDARD_SERVICE_TIER, label: "Standard", isDefault: true }, ...options],
    currentValue: PI_STANDARD_SERVICE_TIER,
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
