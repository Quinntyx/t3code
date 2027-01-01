import {
  type CustomModelSetting,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
  type ModelPreferences,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { copySorted } from "./Array.ts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

export function createModelHiddenPredicate(
  preferences: ModelPreferences["providerModelPreferences"][ProviderInstanceId] | undefined,
) {
  const hidden = new Set(preferences?.hiddenModels);
  const enabled = new Set(preferences?.enabledModels);
  return (model: { readonly slug: string; readonly isCustom?: boolean }) =>
    !model.isCustom &&
    (hidden.has(model.slug) ||
      (preferences?.newModelsEnabled === false && !enabled.has(model.slug)));
}

// A saved explicit sibling becomes a toggle only when discovery folded that exact pair.
export function resolvePairedModelSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider> | undefined,
): ModelSelection {
  if (!selection.model.endsWith(":fast")) return selection;
  const provider = providers?.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider?.driver !== "pi") return selection;
  const model = selection.model.slice(0, -5);
  const base = provider.models.find(({ slug }) => slug === model);
  if (
    !base?.aliases?.includes(selection.model) ||
    !base.capabilities?.optionDescriptors?.some(({ id }) => id === "fastMode") ||
    provider.models.some(({ slug }) => slug === selection.model)
  )
    return selection;
  return {
    ...selection,
    model,
    options: [
      ...(selection.options ?? []).filter(({ id }) => id !== "fastMode" && id !== "serviceTier"),
      { id: "fastMode", value: true },
    ],
  };
}

export function modelSelectionCommandType(
  currentInstanceId: ProviderInstanceId,
  selection: ModelSelection,
) {
  return currentInstanceId === selection.instanceId
    ? ("thread.model-selection.set" as const)
    : ("provider.switch" as const);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

const FAST_MODEL_VARIANT_SUFFIX = ":fast";

const hasSpeedDescriptor = (capabilities: ModelCapabilities | null) =>
  capabilities?.optionDescriptors?.some(
    (descriptor) => descriptor.id === "fastMode" || descriptor.id === "serviceTier",
  ) ?? false;

const fastVariantBase = (slug: string) =>
  slug.endsWith(FAST_MODEL_VARIANT_SUFFIX) && slug.length > FAST_MODEL_VARIANT_SUFFIX.length
    ? slug.slice(0, -FAST_MODEL_VARIANT_SUFFIX.length)
    : null;

/**
 * Folds `x:fast` into `x` when one catalog lists both, so the existing speed control picks the
 * slug. Unpaired `:fast` models and models with a native speed option stay as they are.
 */
export function pairFastModelVariants<
  Model extends {
    readonly slug: string;
    readonly subProvider?: string | undefined;
    readonly aliases?: ReadonlyArray<string> | undefined;
    readonly supportsTextGeneration?: boolean | undefined;
    readonly capabilities: ModelCapabilities | null;
  },
>(
  models: ReadonlyArray<Model>,
  canPair?: (base: string, sibling: string) => boolean,
): ReadonlyArray<Model> {
  const bySlug = new Map(models.map((model) => [model.slug, model]));
  const pairedBases = new Set<string>();
  for (const model of models) {
    const base = fastVariantBase(model.slug);
    const baseModel = base === null ? undefined : bySlug.get(base);
    if (
      baseModel === undefined ||
      fastVariantBase(baseModel.slug) !== null ||
      hasSpeedDescriptor(baseModel.capabilities) ||
      hasSpeedDescriptor(model.capabilities) ||
      canPair?.(baseModel.slug, model.slug) === false ||
      (baseModel.subProvider !== undefined &&
        model.subProvider !== undefined &&
        baseModel.subProvider !== model.subProvider)
    ) {
      continue;
    }
    pairedBases.add(baseModel.slug);
  }
  if (pairedBases.size === 0) return models;
  return models.flatMap((model) => {
    const base = fastVariantBase(model.slug);
    if (base !== null && pairedBases.has(base)) return [];
    if (!pairedBases.has(model.slug)) return [model];
    const sibling = `${model.slug}${FAST_MODEL_VARIANT_SUFFIX}`;
    return [
      {
        ...model,
        // A selection saved while the sibling was its own row still resolves to this model.
        aliases: [...(model.aliases ?? []), sibling],
        capabilities: createModelCapabilities({
          optionDescriptors: [
            ...(model.capabilities?.optionDescriptors ?? []),
            {
              id: "fastMode",
              label: "Fast Mode",
              type: "boolean",
              ...(bySlug.get(sibling)?.supportsTextGeneration === false
                ? { supportsTextGeneration: false }
                : {}),
            },
          ],
        }),
      },
    ];
  });
}

/**
 * The exact slug for a provider without a native fast mode: a paired model's `:fast` sibling when
 * Fast is on. `isAvailable` lets a stale Fast choice fall back to the base after the sibling left.
 */
export function fastVariantDispatchModel(
  selection: ModelSelection,
  isAvailable?: (slug: string) => boolean,
): string {
  if (
    getModelSelectionBooleanOptionValue(selection, "fastMode") !== true ||
    fastVariantBase(selection.model) !== null
  ) {
    return selection.model;
  }
  const sibling = `${selection.model}${FAST_MODEL_VARIANT_SUFFIX}`;
  return isAvailable === undefined || isAvailable(sibling) ? sibling : selection.model;
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return copySorted(
    (modelSelection.options ?? []).map(
      (selection): readonly [id: string, value: string | boolean] => [
        selection.id,
        selection.value,
      ],
    ),
    // Stable sort: readers use the first entry for an id, so same-id order must survive.
    ([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0),
  );
}

export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/**
 * Whether a composer's draft model pick is what the thread already runs. Web sends
 * `fastMode: false` for models with a fast toggle while mobile omits it, so off counts as unset.
 */
export function draftModelPickMatchesThread(pick: ModelSelection, thread: ModelSelection): boolean {
  const withoutFastModeOff = (selection: ModelSelection) => {
    const fastMode = selection.options?.find((option) => option.id === "fastMode");
    return createModelSelection(selection.instanceId, selection.model, [
      ...(selection.options?.filter((option) => option.id !== "fastMode") ?? []),
      ...(fastMode !== undefined && fastMode.value !== false ? [fastMode] : []),
    ]);
  };
  return modelSelectionsEqual(withoutFastModeOff(pick), withoutFastModeOff(thread));
}

/** Cursor ACP can default Fast to true; T3 requires a user selection. */
export function withImplicitFastModeDefault(
  caps: ModelCapabilities,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const hasExplicitFastMode = modelOptions?.some((selection) => selection.id === "fastMode");
  if (hasExplicitFastMode) {
    return modelOptions ?? undefined;
  }
  const hasFastModeDescriptor = caps.optionDescriptors?.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  if (!hasFastModeDescriptor) {
    return modelOptions ?? undefined;
  }
  return [...(modelOptions ?? []), { id: "fastMode", value: false }];
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

// Ultracode was a Claude effort level before it became its own toggle; that level ran at xhigh.
export function withLegacyUltracodeEffort<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  if (
    getRawSelectionValueById(selections, "effort") !== "ultracode" ||
    !descriptors?.some(
      (descriptor) => descriptor.id === "ultracode" && descriptor.type === "boolean",
    )
  ) {
    return selections;
  }
  return [
    ...(selections ?? []).map((selection) =>
      selection.id === "effort" && selection.value === "ultracode"
        ? { id: "effort", value: "xhigh" }
        : selection,
    ),
    ...(getRawSelectionValueById(selections, "ultracode") === undefined
      ? [{ id: "ultracode", value: true }]
      : []),
  ];
}

export function selectedServiceTier(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  tiers: ReadonlyArray<{ readonly id: string }>,
) {
  const explicit = getRawSelectionValueById(selections, "serviceTier");
  if (explicit !== undefined) return tiers.find(({ id }) => id === explicit)?.id;
  if (getRawSelectionValueById(selections, "fastMode") !== true) return undefined;
  return tiers.find(({ id }) => id === "fast")?.id ?? tiers.find(({ id }) => id === "priority")?.id;
}

function withLegacyOptions<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined, selections: Selections) {
  const options = withLegacyUltracodeEffort(descriptors, selections);
  if (!options || getRawSelectionValueById(options, "fastMode") !== true) return options;
  if (getRawSelectionValueById(options, "serviceTier") !== undefined) {
    return options.map((option) =>
      option.id === "fastMode" ? { ...option, value: false } : option,
    );
  }
  const speed = descriptors?.find(({ id }) => id === "serviceTier");
  if (speed?.type !== "select") return options;
  const tier = selectedServiceTier(options, speed.options);
  return tier ? [...options, { id: "serviceTier", value: tier }] : options;
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);
  const selections = withLegacyOptions(baseDescriptors, input.selections);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionStatedValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  return (
    getRawSelectionValueById(selection?.options, id) ??
    getReportedOptionValue(id, selection, reportedSelection)
  );
}

/** The variant choice that sends no variant; distinct from any variant name a provider defines. */
export const DEFAULT_VARIANT_CHOICE_ID = "t3:default";

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  const hasExplicitOption = selection?.options?.some((option) => option.id === descriptor.id);
  // Reported values are display-only; callers that build dispatch options omit this context.
  const reportedValue = getReportedOptionValue(descriptor.id, selection, reportedSelection);
  if (reportedValue !== undefined) return reportedValue;
  // Without an explicit variant none is sent, which is exactly the catalog's Default choice.
  if (
    descriptor.type === "select" &&
    descriptor.id === "variant" &&
    selection &&
    !hasExplicitOption &&
    descriptor.options.some((option) => option.id === DEFAULT_VARIANT_CHOICE_ID)
  ) {
    return DEFAULT_VARIANT_CHOICE_ID;
  }
  if (descriptor.id === "variant" && selection && !hasExplicitOption) return undefined;
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === "default"
      ? "Default"
      : descriptor.id === "variant"
        ? "Unknown"
        : undefined)
  );
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(withLegacyOptions(descriptors, selections).map(({ id }) => id));
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

export function formatCodexModelName(name: string): string {
  return name.replace(/^gpt/i, "GPT").replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
}

export function formatModelSlugName(slug: string): string {
  const separator = slug.lastIndexOf("/") + 1;
  const prefix = slug.slice(0, separator);
  const name = slug.slice(separator);
  if (/^gpt-\d/i.test(name)) return prefix + formatCodexModelName(name);
  if (!/^(claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return slug;
  return (
    prefix +
    name
      .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, "$1.$2")
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({
      slug,
      name,
      capabilities: capabilities
        ? createModelCapabilities({ optionDescriptors: capabilities.optionDescriptors ?? [] })
        : null,
    });
  }
  return entries;
}

export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

/** A model picker's pick: re-picking the current model keeps its options, another model starts without any. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ProviderInstanceId,
  model: string,
): ModelSelection {
  return current?.instanceId === instanceId && current.model === model
    ? current
    : createModelSelection(instanceId, model);
}

export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return trimmed;
  }
  // Prefixing slash commands prevents Claude invocation; command names allow any token without a second slash.
  if (effort !== "ultrathink" || /^\/[^\s/]+(?:\s|$)/u.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}
