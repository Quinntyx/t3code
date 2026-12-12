import { useAtomValue } from "@effect/atom-react";
import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  type Bot,
  type BotAccentColor,
  type BotCategory,
  type BotCategoryId,
  type BotUpsertInput,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentBots } from "../../state/bots";
import {
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { BotAvatarPickerModal } from "./BotAvatarPickerModal";
import { BotColorPicker } from "./BotColorPicker";
import { reorderFallbackModels, unwrapBotCommandResult } from "./bots.logic";

const UNSET_VALUE = "__none__";

export interface BotFormProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly defaultCategoryId?: BotCategoryId | null;
  /** Creating a bot lets the user pick which connected machine hosts it. */
  readonly allowEnvironmentSelection?: boolean | undefined;
  readonly onSaved?: (bot: Bot, environmentId?: EnvironmentId) => void;
  readonly onDeleted?: (botId: Bot["id"]) => void;
  readonly onCancel?: () => void;
}

export function BotForm({
  environmentId,
  bot,
  categories,
  defaultCategoryId,
  allowEnvironmentSelection = true,
  onSaved,
  onDeleted,
  onCancel,
}: BotFormProps) {
  const gt = useGT();
  const m = useMessages();

  const [targetEnvironmentId, setTargetEnvironmentId] = useState<EnvironmentId>(environmentId);
  const hostsAnotherEnvironment = targetEnvironmentId !== environmentId;
  const otherEnvironment = useEnvironmentBots(hostsAnotherEnvironment ? targetEnvironmentId : null);
  const availableCategories = hostsAnotherEnvironment ? otherEnvironment.categories : categories;

  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const machineById = useEnvironmentMachines();
  const connectedEnvironments = environments
    .filter((environment) => connectedIds.includes(environment.environmentId))
    .slice()
    .sort((a, b) =>
      a.environmentId === environmentId ? -1 : b.environmentId === environmentId ? 1 : 0,
    );
  const showEnvironmentPicker =
    bot === null && allowEnvironmentSelection && connectedEnvironments.length > 1;
  const targetEnvironment = environments.find(
    (environment) => environment.environmentId === targetEnvironmentId,
  );

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(targetEnvironmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const canSaveBot = useAtomValue(serverEnvironment.upsertBot.permissionAtom(targetEnvironmentId));
  const canDeleteBot = useAtomValue(
    serverEnvironment.deleteBot.permissionAtom(targetEnvironmentId),
  );
  const settings = useEnvironmentSettings(targetEnvironmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const defaultInstance =
    instanceEntries.find((entry) => entry.enabled && entry.models.length > 0) ??
    instanceEntries.find((entry) => entry.models.length > 0) ??
    instanceEntries.find((entry) => entry.enabled) ??
    instanceEntries[0];
  const defaultModelSelection: ModelSelection = bot?.modelSelection ?? {
    instanceId: (defaultInstance?.models[0]
      ? defaultInstance.instanceId
      : "claudeAgent") as ProviderInstanceId,
    model: defaultInstance?.models[0]?.slug ?? "claude-sonnet-5-5",
  };

  const [name, setName] = useState(bot?.name ?? "");
  const [handle, setHandle] = useState(bot?.handle ?? "");
  const [description, setDescription] = useState(bot?.description ?? "");
  const [avatarEmoji, setAvatarEmoji] = useState(bot?.avatarEmoji ?? "🤖");
  const [avatarImage, setAvatarImage] = useState<string | null>(bot?.avatarImage ?? null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [accentColor, setAccentColor] = useState<BotAccentColor>(bot?.accentColor ?? "sky");
  const [categoryId, setCategoryId] = useState<string>(bot?.categoryId ?? defaultCategoryId ?? "");
  const [modelSelection, setModelSelection] = useState<ModelSelection>(defaultModelSelection);
  const [fallbackModels, setFallbackModels] = useState<ReadonlyArray<ModelSelection>>(
    bot?.fallbackModelSelections ?? [],
  );
  const [foldingModelSelection, setFoldingModelSelection] = useState<ModelSelection | null>(
    bot?.foldingModelSelection ?? null,
  );
  // A model selection names a provider instance that only exists on one machine, so switching
  // machines drops the ones chosen for the old one instead of leaving dead rows behind.
  const [appliedEnvironmentId, setAppliedEnvironmentId] = useState<EnvironmentId>(environmentId);
  if (targetEnvironmentId !== appliedEnvironmentId) {
    setAppliedEnvironmentId(targetEnvironmentId);
    setFallbackModels([]);
    setFoldingModelSelection(null);
  }
  const [personaPrompt, setPersonaPrompt] = useState(bot?.personaPrompt ?? "");
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(bot?.runtimeMode ?? "full-access");
  const [defaultLifetimeMinutes, setDefaultLifetimeMinutes] = useState<string>(
    bot?.defaultThreadLifetimeMinutes != null ? String(bot.defaultThreadLifetimeMinutes) : "",
  );
  const [graceMinutes, setGraceMinutes] = useState<string>(
    String(bot?.contextReleaseGraceMinutes ?? BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES),
  );
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const upsertBot = useAtomCommand(serverEnvironment.upsertBot);
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot);

  const instanceAvailable = instanceEntries.some(
    (entry) => entry.instanceId === modelSelection.instanceId,
  );
  const effectiveModelSelection = instanceAvailable ? modelSelection : defaultModelSelection;
  const effectiveFoldingSelection =
    foldingModelSelection !== null &&
    instanceEntries.some((entry) => entry.instanceId === foldingModelSelection.instanceId)
      ? foldingModelSelection
      : null;
  const effectiveFallbacks = hostsAnotherEnvironment
    ? fallbackModels.filter((fallback) =>
        instanceEntries.some((entry) => entry.instanceId === fallback.instanceId),
      )
    : [...fallbackModels];

  // Every edit and the saved payload read the same filtered list, so the form never shows a row
  // the server would reject as belonging to another machine.
  const updateFallbackModel = (index: number, next: ModelSelection) =>
    setFallbackModels(
      effectiveFallbacks.map((item, position) => (position === index ? next : item)),
    );
  const moveFallbackModel = (index: number, delta: number) =>
    setFallbackModels(reorderFallbackModels(effectiveFallbacks, index, index + delta));
  const removeFallbackModel = (index: number) =>
    setFallbackModels(effectiveFallbacks.filter((_, position) => position !== index));

  const primaryOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    effectiveModelSelection.instanceId,
    effectiveModelSelection.model,
  );

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;

    const parsedLifetime = defaultLifetimeMinutes.trim()
      ? Math.max(1, Math.min(1_440, Math.round(Number(defaultLifetimeMinutes))))
      : null;
    const parsedGrace = graceMinutes.trim()
      ? Math.max(0, Math.min(1_440, Math.round(Number(graceMinutes))))
      : BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES;
    const normalizedHandle = handle
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");

    const categoryExists = availableCategories.some((category) => category.id === categoryId);
    const resolvedCategoryId =
      categoryId === "" || (hostsAnotherEnvironment && !categoryExists)
        ? null
        : (categoryId as BotCategoryId);

    const input: BotUpsertInput = {
      ...(bot ? { id: bot.id } : {}),
      name: trimmedName,
      ...(normalizedHandle ? { handle: normalizedHandle } : {}),
      description: description.trim(),
      avatarEmoji: avatarEmoji.trim() || null,
      avatarImage,
      accentColor,
      categoryId: resolvedCategoryId,
      modelSelection: effectiveModelSelection,
      fallbackModelSelections: effectiveFallbacks,
      foldingModelSelection: effectiveFoldingSelection,
      personaPrompt: personaPrompt.trim(),
      runtimeMode,
      defaultThreadLifetimeMinutes: Number.isFinite(parsedLifetime ?? Number.NaN)
        ? parsedLifetime
        : null,
      contextReleaseGraceMinutes: Number.isFinite(parsedGrace)
        ? parsedGrace
        : BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
    };

    setSaving(true);
    const result = await upsertBot({ environmentId: targetEnvironmentId, input });
    const value = unwrapBotCommandResult(result, gt("Could not save bot"), m);
    if (value !== null) {
      onSaved?.(value.bot, targetEnvironmentId);
    }
    setSaving(false);
  };

  const handleDelete = async () => {
    if (!bot) return;
    setSaving(true);
    const result = await deleteBot({
      environmentId: targetEnvironmentId,
      input: { botId: bot.id },
    });
    if (unwrapBotCommandResult(result, gt("Could not delete bot"), m) !== null) {
      onDeleted?.(bot.id);
    }
    setSaving(false);
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      {showEnvironmentPicker ? (
        <div className="space-y-1.5">
          <Label>
            <T>Machine</T>
          </Label>
          <Select
            value={targetEnvironmentId}
            onValueChange={(value) => {
              if (value !== null) {
                setTargetEnvironmentId(value as EnvironmentId);
                setCategoryId("");
              }
            }}
          >
            <SelectTrigger>
              <SelectValue>{targetEnvironment?.label ?? ""}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {connectedEnvironments.map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  <span className="inline-flex items-center gap-1.5">
                    <EnvironmentMachineIcon
                      kind={machineById.get(environment.environmentId) ?? "server"}
                      className="size-3.5 shrink-0"
                    />
                    <span>{environment.label}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="bot-name">
            <T>Name</T>
          </Label>
          <Input
            id="bot-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={gt("Ops Bot")}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bot-handle">
            <T>Handle (@mention)</T>
          </Label>
          <Input
            id="bot-handle"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            placeholder={gt("ops")}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="bot-description">
          <T>Bio</T>
        </Label>
        <Input
          id="bot-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={gt("Triages alerts, supervises worker threads, and ships PRs")}
        />
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            aria-label={gt("Change avatar")}
            onClick={() => setAvatarPickerOpen(true)}
            className="group relative flex size-12 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-full border border-border/70 bg-muted text-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            {avatarImage ? (
              <img src={avatarImage} alt="" className="size-full rounded-full object-cover" />
            ) : (
              <span aria-hidden="true">{avatarEmoji}</span>
            )}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-full bg-background/60 opacity-0 transition-opacity group-hover:opacity-100"
            >
              <PencilIcon className="size-3.5 text-foreground" />
            </span>
          </button>
          <BotColorPicker value={accentColor} onChange={setAccentColor} disabled={saving} />
        </div>

        <div className="min-w-40 flex-1 space-y-1">
          <Label>
            <T>Category</T>
          </Label>
          <Select
            value={categoryId === "" ? UNSET_VALUE : categoryId}
            onValueChange={(value) => {
              if (value !== null) setCategoryId(value === UNSET_VALUE ? "" : value);
            }}
          >
            <SelectTrigger>
              <SelectValue>
                {availableCategories.find((cat) => cat.id === categoryId)?.name ??
                  gt("No category")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET_VALUE}>
                <T>No category</T>
              </SelectItem>
              {availableCategories.map((cat) => (
                <SelectItem key={cat.id} value={cat.id}>
                  {cat.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <BotAvatarPickerModal
          open={avatarPickerOpen}
          onOpenChange={setAvatarPickerOpen}
          currentEmoji={avatarEmoji}
          currentImage={avatarImage}
          onSelectPreset={(emoji) => {
            setAvatarEmoji(emoji);
            setAvatarImage(null);
          }}
          onSelectImage={(dataUrl) => setAvatarImage(dataUrl)}
          onRemoveImage={() => setAvatarImage(null)}
        />
      </div>

      <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-2">
          <Label>
            <T>Primary model</T>
          </Label>
          <ProviderModelPicker
            environmentId={targetEnvironmentId}
            disabled={saving}
            activeInstanceId={effectiveModelSelection.instanceId}
            model={effectiveModelSelection.model}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={primaryOptionsByInstance}
            isComposerOwned={false}
            compact
            onInstanceModelChange={(instanceId, model) => setModelSelection({ instanceId, model })}
          />
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
          <Label>
            <T>Memory dreaming model</T>
          </Label>
          {effectiveFoldingSelection ? (
            <div className="flex items-center gap-1">
              <ProviderModelPicker
                environmentId={targetEnvironmentId}
                disabled={saving}
                activeInstanceId={effectiveFoldingSelection.instanceId}
                model={effectiveFoldingSelection.model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  effectiveFoldingSelection.instanceId,
                  effectiveFoldingSelection.model,
                )}
                isComposerOwned={false}
                compact
                onInstanceModelChange={(instanceId, model) =>
                  setFoldingModelSelection({ instanceId, model })
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setFoldingModelSelection(null)}
              >
                <T>Reset</T>
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setFoldingModelSelection(effectiveModelSelection)}
            >
              <T>Use custom model</T>
            </Button>
          )}
        </div>

        <div className="space-y-1.5 border-t border-border/50 pt-2">
          <div className="flex items-center justify-between">
            <Label>
              <T>Fallback models</T>
            </Label>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setFallbackModels([...effectiveFallbacks, effectiveModelSelection])}
            >
              <PlusIcon className="mr-1 size-3" />
              <T>Add fallback</T>
            </Button>
          </div>
          {effectiveFallbacks.map((fallback, index) => {
            const occurrence = effectiveFallbacks
              .slice(0, index)
              .filter(
                (item) => item.instanceId === fallback.instanceId && item.model === fallback.model,
              ).length;
            return (
              <div
                key={`${fallback.instanceId}:${fallback.model}:${occurrence}`}
                className="flex items-center gap-1"
              >
                <ProviderModelPicker
                  environmentId={targetEnvironmentId}
                  disabled={saving}
                  activeInstanceId={fallback.instanceId}
                  model={fallback.model}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={getCustomModelOptionsByInstance(
                    settings,
                    providers,
                    fallback.instanceId,
                    fallback.model,
                  )}
                  isComposerOwned={false}
                  compact
                  onInstanceModelChange={(instanceId, model) =>
                    updateFallbackModel(index, { instanceId, model })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={index === 0}
                  onClick={() => moveFallbackModel(index, -1)}
                  aria-label={gt("Move up")}
                >
                  <ArrowUpIcon className="size-3" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={index === effectiveFallbacks.length - 1}
                  onClick={() => moveFallbackModel(index, 1)}
                  aria-label={gt("Move down")}
                >
                  <ArrowDownIcon className="size-3" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => removeFallbackModel(index)}
                  aria-label={gt("Remove fallback")}
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label>
            <T>Runtime mode</T>
          </Label>
          <Select
            value={runtimeMode}
            onValueChange={(value) => {
              if (value !== null) setRuntimeMode(value as RuntimeMode);
            }}
          >
            <SelectTrigger>
              <SelectValue>
                {runtimeMode === "full-access" ? (
                  <T>Full access</T>
                ) : runtimeMode === "auto" ? (
                  <T>Auto</T>
                ) : runtimeMode === "auto-accept-edits" ? (
                  <T>Auto-accept edits</T>
                ) : (
                  <T>Approval required</T>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="full-access">
                <T>Full access</T>
              </SelectItem>
              <SelectItem value="auto">
                <T>Auto</T>
              </SelectItem>
              <SelectItem value="auto-accept-edits">
                <T>Auto-accept edits</T>
              </SelectItem>
              <SelectItem value="approval-required">
                <T>Approval required</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="bot-default-lifetime">
            <T>Default thread lifetime (min)</T>
          </Label>
          <Input
            id="bot-default-lifetime"
            type="number"
            min={1}
            max={1440}
            value={defaultLifetimeMinutes}
            onChange={(e) => setDefaultLifetimeMinutes(e.target.value)}
            placeholder={gt("Unlimited")}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="bot-grace-minutes">
            <T>Brainstorm grace (min)</T>
          </Label>
          <Input
            id="bot-grace-minutes"
            type="number"
            min={0}
            max={1440}
            value={graceMinutes}
            onChange={(e) => setGraceMinutes(e.target.value)}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="bot-persona">
          <T>Persona and instructions</T>
        </Label>
        <Textarea
          id="bot-persona"
          rows={4}
          value={personaPrompt}
          onChange={(e) => setPersonaPrompt(e.target.value)}
          placeholder={gt(
            "Describe how this bot communicates, what projects it cares about, and when to spawn worker threads.",
          )}
        />
      </div>

      <p className="text-xs text-muted-foreground">
        <T>
          Bots are reactive by default. Attach heartbeats, daily dreaming, webhooks, or MCP push
          listeners in the bot's profile.
        </T>
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2">
          {bot ? (
            confirmDelete ? (
              <>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={saving || !canDeleteBot}
                  onClick={() => void handleDelete()}
                >
                  <T>Confirm delete</T>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  <T>Cancel</T>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!canDeleteBot}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2Icon className="mr-1.5 size-3.5" />
                <T>Delete bot</T>
              </Button>
            )
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              <T>Cancel</T>
            </Button>
          ) : null}
          <Button type="submit" size="sm" disabled={saving || !canSaveBot || !name.trim()}>
            {bot ? <T>Save bot</T> : <T>Create bot</T>}
          </Button>
        </div>
      </div>
    </form>
  );
}
