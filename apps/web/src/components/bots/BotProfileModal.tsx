import { useAtomValue } from "@effect/atom-react";
import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  type Bot,
  type BotAccentColor,
  type BotCategory,
  type BotCategoryId,
  type BotId,
  type BotRoom,
  type BotThreadLifetime,
  type BotUpsertInput,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BellIcon,
  BrainIcon,
  ClockIcon,
  ExternalLinkIcon,
  ListIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentEvents } from "../../state/bots";
import { useThreadShells } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotAvatar } from "./BotRightPanel";
import {
  BOT_ACCENT_COLORS,
  botAccentClasses,
  defaultEventPatternForSource,
  formatAutoListenerName,
  formatBotLifetimeDisplay,
  formatListenerActionLabel,
  parseNowMinuteMs,
  reorderFallbackModels,
  unwrapBotCommandResult,
} from "./bots.logic";

export type BotProfileTab = "profile" | "model" | "threads" | "memory" | "listeners";

const EMOJI_PRESETS = ["🤖", "🧠", "🦉", "🦊", "🛰️", "⚡", "🏺", "🔥", "🌙", "🧭"] as const;

export interface BotProfileModalProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly open: boolean;
  readonly initialTab?: BotProfileTab | undefined;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onDeleted?: (botId: BotId) => void;
}

export function BotProfileModal(props: BotProfileModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-4xl overflow-hidden">
        {props.bot ? (
          <BotProfileEditor key={props.bot.id} {...props} bot={props.bot} />
        ) : (
          <DialogTitle className="sr-only">
            <T>Bot profile</T>
          </DialogTitle>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function BotProfileEditor(
  props: BotProfileModalProps & {
    readonly bot: Bot;
  },
) {
  const { environmentId, bot, categories, rooms, threadBotMap, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = parseNowMinuteMs(useNowMinute());

  const [tab, setTab] = useState<BotProfileTab>(props.initialTab ?? "profile");
  const [prevInitialTab, setPrevInitialTab] = useState<BotProfileTab | undefined>(props.initialTab);
  if (props.initialTab !== prevInitialTab) {
    setPrevInitialTab(props.initialTab);
    if (props.initialTab) setTab(props.initialTab);
  }

  const [name, setName] = useState(bot.name);
  const [handle, setHandle] = useState(bot.handle);
  const [description, setDescription] = useState(bot.description);
  const [avatarEmoji, setAvatarEmoji] = useState(bot.avatarEmoji ?? "🤖");
  const [accentColor, setAccentColor] = useState<BotAccentColor>(bot.accentColor);
  const [categoryId, setCategoryId] = useState<string>(bot.categoryId ?? categories[0]?.id ?? "");
  const [modelSelection, setModelSelection] = useState<ModelSelection>(bot.modelSelection);
  const [fallbackModels, setFallbackModels] = useState<ReadonlyArray<ModelSelection>>(
    bot.fallbackModelSelections,
  );
  const [foldingModelSelection, setFoldingModelSelection] = useState<ModelSelection | null>(
    bot.foldingModelSelection,
  );
  const [personaPrompt, setPersonaPrompt] = useState(bot.personaPrompt);
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(bot.runtimeMode);
  const [defaultLifetimeMinutes, setDefaultLifetimeMinutes] = useState<string>(
    bot.defaultThreadLifetimeMinutes !== null ? String(bot.defaultThreadLifetimeMinutes) : "",
  );
  const [graceMinutes, setGraceMinutes] = useState<string>(String(bot.contextReleaseGraceMinutes));
  const [memoryDrafts, setMemoryDrafts] = useState<{
    readonly coreMemory?: string;
    readonly openItches?: string;
    readonly recentJournal?: string;
    readonly threadIndex?: string;
  }>({});
  const coreMemory = memoryDrafts.coreMemory ?? bot.memory.coreMemory;
  const openItches = memoryDrafts.openItches ?? bot.memory.openItches;
  const recentJournal = memoryDrafts.recentJournal ?? bot.memory.recentJournal;
  const threadIndex = memoryDrafts.threadIndex ?? bot.memory.threadIndex;
  const hasDirtyMemory = Object.keys(memoryDrafts).length > 0;
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const { sources, listeners } = useEnvironmentEvents(environmentId);

  const upsertBot = useAtomCommand(serverEnvironment.upsertBot);
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot);
  const updateBotMemory = useAtomCommand(serverEnvironment.updateBotMemory);
  const reflectBotNow = useAtomCommand(serverEnvironment.reflectBotNow);
  const extendLifetime = useAtomCommand(serverEnvironment.extendBotThreadLifetime);
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled);
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener);

  const canSaveBot = useAtomValue(serverEnvironment.upsertBot.permissionAtom(environmentId));
  const canDeleteBot = useAtomValue(serverEnvironment.deleteBot.permissionAtom(environmentId));
  const canEditMemory = useAtomValue(
    serverEnvironment.updateBotMemory.permissionAtom(environmentId),
  );
  const canManageListeners = useAtomValue(
    serverEnvironment.upsertEventListener.permissionAtom(environmentId),
  );
  const canExtendLifetime = useAtomValue(
    serverEnvironment.extendBotThreadLifetime.permissionAtom(environmentId),
  );

  const threadShellsById = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell]),
  );

  const accent = botAccentClasses(accentColor);

  const ownedThreads = Object.entries(threadBotMap)
    .filter(([, botId]) => botId === bot.id)
    .map(([threadId]) => ({
      threadId: threadId as ThreadId,
      lifetime: threadLifetimes[threadId] ?? null,
    }))
    .sort((a, b) => {
      const aActive = a.lifetime?.settledAt === null || a.lifetime === null;
      const bActive = b.lifetime?.settledAt === null || b.lifetime === null;
      if (aActive !== bActive) return aActive ? -1 : 1;
      return (a.lifetime?.expiresAt ?? "").localeCompare(b.lifetime?.expiresAt ?? "");
    });

  const botListeners = listeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );

  const openThread = (threadId: ThreadId) => {
    props.onOpenChange(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  const saveBot = async () => {
    const trimmedName = name.trim();
    if (!trimmedName || saving) return;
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
      .replace(/^[^a-z0-9]+|[-_]+$/g, "")
      .slice(0, 32);

    const input: BotUpsertInput = {
      id: bot.id,
      name: trimmedName,
      ...(normalizedHandle ? { handle: normalizedHandle } : {}),
      description: description.trim(),
      avatarEmoji: avatarEmoji.trim() || null,
      accentColor,
      categoryId: categoryId ? (categoryId as BotCategoryId) : null,
      modelSelection,
      fallbackModelSelections: [...fallbackModels],
      foldingModelSelection,
      personaPrompt: personaPrompt.trim(),
      runtimeMode,
      defaultThreadLifetimeMinutes: Number.isFinite(parsedLifetime) ? parsedLifetime : null,
      contextReleaseGraceMinutes: Number.isFinite(parsedGrace)
        ? parsedGrace
        : BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
    };

    setSaving(true);
    const result = await upsertBot({ environmentId, input });
    setSaving(false);
    const saved = unwrapBotCommandResult(result, gt("Could not save bot"), m);
    if (saved !== null) {
      setHandle(saved.bot.handle);
      toastManager.add(stackedThreadToast({ type: "success", title: gt("Bot profile saved") }));
    }
  };

  const removeBot = async () => {
    setSaving(true);
    const result = await deleteBot({ environmentId, input: { botId: bot.id } });
    setSaving(false);
    if (unwrapBotCommandResult(result, gt("Could not delete bot"), m) !== null) {
      props.onOpenChange(false);
      props.onDeleted?.(bot.id);
    }
  };

  const tabs: ReadonlyArray<{
    readonly id: BotProfileTab;
    readonly label: string;
    readonly icon: typeof UserIcon;
  }> = [
    { id: "profile", label: gt("Profile"), icon: UserIcon },
    { id: "model", label: gt("Model & persona"), icon: SettingsIcon },
    { id: "threads", label: gt("Worker threads"), icon: ClockIcon },
    { id: "memory", label: gt("Memory"), icon: BrainIcon },
    { id: "listeners", label: gt("Event listeners"), icon: BellIcon },
  ];

  return (
    <div className="flex h-[min(36rem,80vh)] min-h-0">
      <DialogTitle className="sr-only">{bot.name}</DialogTitle>
      <nav className="flex w-48 shrink-0 flex-col gap-0.5 border-e border-border/70 bg-muted/20 p-2">
        <div className="flex items-center gap-2 px-1.5 pt-1 pb-3">
          <BotAvatar bot={bot} size="sm" ringClassName="ring-muted" />
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-foreground">{bot.name}</p>
            <p className="truncate text-2xs text-muted-foreground">@{bot.handle}</p>
          </div>
        </div>
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => setTab(id)}
            className={cn(
              "flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors",
              tab === id
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            <Icon className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </button>
        ))}
        <div className="mt-auto space-y-1 pt-3">
          {confirmDelete ? (
            <div className="space-y-1">
              <Button
                type="button"
                variant="destructive"
                size="xs"
                className="w-full"
                disabled={saving || !canDeleteBot}
                onClick={() => void removeBot()}
              >
                <T>Confirm delete</T>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="w-full"
                onClick={() => setConfirmDelete(false)}
              >
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!canDeleteBot}
              onClick={() => setConfirmDelete(true)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-64"
            >
              <Trash2Icon className="size-3.5 shrink-0" />
              <T>Delete bot</T>
            </button>
          )}
        </div>
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-10 pb-5">
          {tab === "profile" ? (
            <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_12rem]">
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="profile-name">
                      <T>Name</T>
                    </Label>
                    <Input
                      id="profile-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="profile-handle">
                      <T>Handle</T>
                    </Label>
                    <Input
                      id="profile-handle"
                      value={handle}
                      onChange={(e) => setHandle(e.target.value)}
                      placeholder={gt("ops")}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="profile-description">
                    <T>Short role</T>
                  </Label>
                  <Input
                    id="profile-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={gt("Triages alerts and ships PRs")}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>
                    <T>Avatar</T>
                  </Label>
                  <div className="flex flex-wrap gap-1">
                    {EMOJI_PRESETS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => setAvatarEmoji(emoji)}
                        className={cn(
                          "flex size-7 items-center justify-center rounded-md border text-sm transition-colors",
                          avatarEmoji === emoji
                            ? "border-primary bg-accent"
                            : "border-border/70 bg-background hover:bg-accent/50",
                        )}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label>
                    <T>Accent color</T>
                  </Label>
                  <div className="flex flex-wrap gap-1.5">
                    {BOT_ACCENT_COLORS.map((color) => (
                      <button
                        key={color.value}
                        type="button"
                        aria-label={m(color.label)}
                        onClick={() => setAccentColor(color.value)}
                        className={cn(
                          "size-5 rounded-full border-2 transition-transform",
                          color.swatchClassName,
                          accentColor === color.value
                            ? "scale-110 border-foreground"
                            : "border-transparent opacity-75 hover:opacity-100",
                        )}
                      />
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label>
                    <T>Sidebar category</T>
                  </Label>
                  <Select
                    value={categoryId}
                    onValueChange={(value) => {
                      if (value !== null) setCategoryId(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {categories.find((category) => category.id === categoryId)?.name ?? ""}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {categories.map((category) => (
                        <SelectItem key={category.id} value={category.id}>
                          {category.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <T>Preview</T>
                </p>
                <div className="overflow-hidden rounded-lg border border-border/70 bg-background">
                  <div className={cn("h-12", accent.banner)} />
                  <div className="-mt-5 px-3 pb-3">
                    <span className="rounded-full ring-4 ring-background">
                      <BotAvatar
                        bot={{ ...bot, avatarEmoji, accentColor }}
                        size="md"
                        ringClassName="ring-background"
                      />
                    </span>
                    <p className={cn("mt-1 truncate text-sm font-semibold", accent.text)}>
                      {name.trim() || bot.name}
                    </p>
                    <p className="truncate text-2xs text-muted-foreground">
                      @{handle || bot.handle}
                    </p>
                    <p className="mt-1 line-clamp-3 text-2xs text-muted-foreground">
                      {description}
                    </p>
                    <span
                      className={cn(
                        "mt-1.5 inline-block rounded border px-1.5 py-0.5 text-3xs",
                        accent.badge,
                      )}
                    >
                      {modelSelection.model}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "model" ? (
            <div className="space-y-4">
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
                <div className="flex items-center justify-between gap-2">
                  <Label>
                    <T>Primary model</T>
                  </Label>
                  <ProviderModelPicker
                    environmentId={environmentId}
                    disabled={saving}
                    activeInstanceId={modelSelection.instanceId}
                    model={modelSelection.model}
                    lockedProvider={null}
                    instanceEntries={instanceEntries}
                    modelOptionsByInstance={getCustomModelOptionsByInstance(
                      settings,
                      providers,
                      modelSelection.instanceId,
                      modelSelection.model,
                    )}
                    isComposerOwned={false}
                    compact
                    onInstanceModelChange={(instanceId, model) =>
                      setModelSelection({ instanceId, model })
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                  <Label>
                    <T>Memory dreaming model</T>
                  </Label>
                  {foldingModelSelection ? (
                    <div className="flex items-center gap-1">
                      <ProviderModelPicker
                        environmentId={environmentId}
                        disabled={saving}
                        activeInstanceId={foldingModelSelection.instanceId}
                        model={foldingModelSelection.model}
                        lockedProvider={null}
                        instanceEntries={instanceEntries}
                        modelOptionsByInstance={getCustomModelOptionsByInstance(
                          settings,
                          providers,
                          foldingModelSelection.instanceId,
                          foldingModelSelection.model,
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
                      onClick={() => setFoldingModelSelection(modelSelection)}
                    >
                      <T>Use custom model</T>
                    </Button>
                  )}
                </div>

                <div className="space-y-1 border-t border-border/50 pt-2">
                  <div className="flex items-center justify-between">
                    <Label>
                      <T>Fallback models</T>
                    </Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setFallbackModels((prev) => [...prev, modelSelection])}
                    >
                      <PlusIcon className="mr-1 size-3" />
                      <T>Add fallback</T>
                    </Button>
                  </div>
                  {fallbackModels.map((fallback, index) => {
                    const occurrence = fallbackModels
                      .slice(0, index)
                      .filter(
                        (item) =>
                          item.instanceId === fallback.instanceId && item.model === fallback.model,
                      ).length;
                    return (
                      <div
                        key={`${fallback.instanceId}:${fallback.model}:${occurrence}`}
                        className="flex items-center gap-1"
                      >
                        <ProviderModelPicker
                          environmentId={environmentId}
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
                            setFallbackModels((prev) =>
                              prev.map((item, i) => (i === index ? { instanceId, model } : item)),
                            )
                          }
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={index === 0}
                          aria-label={gt("Move up")}
                          onClick={() =>
                            setFallbackModels((prev) =>
                              reorderFallbackModels(prev, index, index - 1),
                            )
                          }
                        >
                          <ArrowUpIcon className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={index === fallbackModels.length - 1}
                          aria-label={gt("Move down")}
                          onClick={() =>
                            setFallbackModels((prev) =>
                              reorderFallbackModels(prev, index, index + 1),
                            )
                          }
                        >
                          <ArrowDownIcon className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={gt("Remove fallback")}
                          onClick={() =>
                            setFallbackModels((prev) => prev.filter((_, i) => i !== index))
                          }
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
                  <Label htmlFor="profile-lifetime">
                    <T>Thread lifetime (min)</T>
                  </Label>
                  <Input
                    id="profile-lifetime"
                    type="number"
                    min={1}
                    max={1440}
                    value={defaultLifetimeMinutes}
                    onChange={(e) => setDefaultLifetimeMinutes(e.target.value)}
                    placeholder={gt("Unlimited")}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="profile-grace">
                    <T>Context grace (min)</T>
                  </Label>
                  <Input
                    id="profile-grace"
                    type="number"
                    min={0}
                    max={1440}
                    value={graceMinutes}
                    onChange={(e) => setGraceMinutes(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="profile-persona">
                  <T>Persona and instructions</T>
                </Label>
                <Textarea
                  id="profile-persona"
                  rows={8}
                  value={personaPrompt}
                  onChange={(e) => setPersonaPrompt(e.target.value)}
                  placeholder={gt(
                    "Describe how this bot communicates, what projects it cares about, and when to spawn worker threads.",
                  )}
                />
              </div>
            </div>
          ) : null}

          {tab === "threads" ? (
            <div className="space-y-2">
              {ownedThreads.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No worker threads assigned yet.</T>
                </p>
              ) : (
                ownedThreads.map(({ threadId, lifetime }) => {
                  const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
                  const shell = threadShellsById.get(threadId);
                  const status = shell?.runtime?.status;
                  const isRunning =
                    status === "preparing" ||
                    status === "queued" ||
                    status === "starting" ||
                    status === "running";
                  const isWaiting = status === "waiting" || shell?.blockedOnThreadWait === true;
                  return (
                    <div
                      key={threadId}
                      className="space-y-1.5 rounded-lg border border-border/60 bg-background/60 p-2.5 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openThread(threadId)}
                          className="flex min-w-0 flex-1 items-center gap-1 truncate text-left font-medium text-foreground hover:underline"
                        >
                          <span className="truncate">{shell?.title ?? threadId}</span>
                          <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                        </button>
                        {isRunning ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-success/40 bg-success/10 px-1.5 text-3xs font-medium text-success">
                            <span
                              aria-hidden="true"
                              className="size-1.5 animate-pulse rounded-full bg-success"
                            />
                            <T>Running</T>
                          </span>
                        ) : isWaiting ? (
                          <span className="shrink-0 rounded border border-warning/40 bg-warning/10 px-1.5 text-3xs text-warning">
                            <T>Waiting</T>
                          </span>
                        ) : (
                          <span className="shrink-0 rounded border border-border px-1.5 text-3xs text-muted-foreground">
                            <T>Idle</T>
                          </span>
                        )}
                        {display ? (
                          <span
                            className={cn(
                              "shrink-0 rounded border px-1.5 text-3xs",
                              display.tone === "expired"
                                ? "border-destructive/50 text-destructive"
                                : display.tone === "urgent"
                                  ? "border-warning/50 text-warning"
                                  : "border-border text-muted-foreground",
                            )}
                          >
                            {display.label}
                          </span>
                        ) : null}
                      </div>
                      {lifetime?.episodeSummary ? (
                        <p className="line-clamp-3 text-2xs text-muted-foreground">
                          {lifetime.episodeSummary}
                        </p>
                      ) : null}
                      <div className="flex items-center gap-1">
                        {lifetime && lifetime.settledAt === null ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={busy || !canExtendLifetime}
                            onClick={() => {
                              setBusy(true);
                              void extendLifetime({
                                environmentId,
                                input: { threadId, additionalMinutes: 30 },
                              })
                                .then((result) => {
                                  unwrapBotCommandResult(
                                    result,
                                    gt("Could not extend lifetime"),
                                    m,
                                  );
                                })
                                .finally(() => setBusy(false));
                            }}
                          >
                            <T>+30m lifetime</T>
                          </Button>
                        ) : (
                          <span className="text-2xs text-muted-foreground">
                            <T>Settled</T>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : null}

          {tab === "memory" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-2xs text-muted-foreground">
                  {bot.lastReflectionAt ? (
                    gt("Last reflected {time}", {
                      time: bot.lastReflectionAt.slice(0, 16).replace("T", " "),
                    })
                  ) : (
                    <T>Never reflected yet</T>
                  )}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy || !canEditMemory}
                  onClick={() => {
                    setBusy(true);
                    void reflectBotNow({ environmentId, input: { botId: bot.id } })
                      .then((result) => {
                        const value = unwrapBotCommandResult(
                          result,
                          gt("Could not run memory dreaming"),
                          m,
                        );
                        if (value !== null) {
                          setMemoryDrafts({});
                          toastManager.add(
                            stackedThreadToast({
                              type: "success",
                              title: gt("Folded {count} episodes into memory", {
                                count: value.foldedThreadCount,
                              }),
                            }),
                          );
                        }
                      })
                      .finally(() => setBusy(false));
                  }}
                >
                  <MoonIcon className="mr-1 size-3" />
                  <T>Dream now</T>
                </Button>
              </div>

              <div className="space-y-1">
                <Label htmlFor="memory-core">
                  <T>Core memory</T>
                </Label>
                <Textarea
                  id="memory-core"
                  rows={4}
                  value={coreMemory}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, coreMemory: e.target.value }))
                  }
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="memory-itches">
                  <T>Open itches</T>
                </Label>
                <Textarea
                  id="memory-itches"
                  rows={3}
                  value={openItches}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, openItches: e.target.value }))
                  }
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="memory-journal">
                  <T>Recent journal</T>
                </Label>
                <Textarea
                  id="memory-journal"
                  rows={3}
                  value={recentJournal}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, recentJournal: e.target.value }))
                  }
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="memory-index">
                  <T>Thread index (newest first)</T>
                </Label>
                <Textarea
                  id="memory-index"
                  rows={4}
                  value={threadIndex}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, threadIndex: e.target.value }))
                  }
                />
              </div>

              <Button
                type="button"
                size="sm"
                disabled={busy || !canEditMemory || !hasDirtyMemory}
                onClick={() => {
                  const patch = {
                    ...(memoryDrafts.coreMemory !== undefined
                      ? { coreMemory: memoryDrafts.coreMemory }
                      : {}),
                    ...(memoryDrafts.openItches !== undefined
                      ? { openItches: memoryDrafts.openItches }
                      : {}),
                    ...(memoryDrafts.recentJournal !== undefined
                      ? { recentJournal: memoryDrafts.recentJournal }
                      : {}),
                    ...(memoryDrafts.threadIndex !== undefined
                      ? { threadIndex: memoryDrafts.threadIndex }
                      : {}),
                  };
                  setBusy(true);
                  void updateBotMemory({
                    environmentId,
                    input: {
                      botId: bot.id,
                      patch,
                    },
                  })
                    .then((result) => {
                      if (unwrapBotCommandResult(result, gt("Could not save memory"), m) !== null) {
                        setMemoryDrafts({});
                        toastManager.add(
                          stackedThreadToast({ type: "success", title: gt("Memory saved") }),
                        );
                      }
                    })
                    .finally(() => setBusy(false));
                }}
              >
                <T>Save memory</T>
              </Button>
            </div>
          ) : null}

          {tab === "listeners" ? (
            <ListenersTab
              environmentId={environmentId}
              bot={bot}
              rooms={rooms}
              sources={sources}
              listeners={botListeners}
              canManage={canManageListeners}
              onUpsert={async (input) => {
                setBusy(true);
                const result = await upsertListener({ environmentId, input });
                setBusy(false);
                if (unwrapBotCommandResult(result, gt("Could not add listener"), m) !== null) {
                  toastManager.add(
                    stackedThreadToast({ type: "success", title: gt("Listener added") }),
                  );
                  return true;
                }
                return false;
              }}
              onToggle={(listenerId, enabled) => {
                setBusy(true);
                void setListenerEnabled({ environmentId, input: { listenerId, enabled } })
                  .then((result) => {
                    unwrapBotCommandResult(result, gt("Could not update listener"), m);
                  })
                  .finally(() => setBusy(false));
              }}
              onDelete={(listenerId) => {
                setBusy(true);
                void deleteListener({ environmentId, input: { listenerId } })
                  .then((result) => {
                    unwrapBotCommandResult(result, gt("Could not delete listener"), m);
                  })
                  .finally(() => setBusy(false));
              }}
              busy={busy}
            />
          ) : null}
        </div>

        {tab === "profile" || tab === "model" ? (
          <div className="flex items-center justify-end gap-2 border-t border-border/70 p-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => props.onOpenChange(false)}
            >
              <T>Close</T>
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || !canSaveBot || !name.trim()}
              onClick={() => void saveBot()}
            >
              <T>Save changes</T>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ListenersTab(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly sources: ReadonlyArray<import("@t3tools/contracts").EventSource>;
  readonly listeners: ReadonlyArray<import("@t3tools/contracts").EventListener>;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly onUpsert: (
    input: import("@t3tools/contracts").EventListenerUpsertInput,
  ) => Promise<boolean>;
  readonly onToggle: (
    listenerId: import("@t3tools/contracts").EventListenerId,
    enabled: boolean,
  ) => void;
  readonly onDelete: (listenerId: import("@t3tools/contracts").EventListenerId) => void;
}) {
  const { bot, rooms, sources, listeners, canManage, busy } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [sourceId, setSourceId] = useState<string>("");
  const [eventTypePattern, setEventTypePattern] = useState("");
  const [filterFieldPath, setFilterFieldPath] = useState("");
  const [filterEquals, setFilterEquals] = useState("");
  const [urgency, setUrgency] = useState<"silent" | "when_idle" | "interrupt">("when_idle");
  const [actionKind, setActionKind] = useState<"bot_inbox" | "bot_dream">("bot_inbox");

  const memberRoomIds = new Set(
    rooms
      .filter((room) => room.leadBotId === bot.id || room.memberBotIds.includes(bot.id))
      .map((room) => room.id),
  );
  const eligibleSources = sources.filter(
    (source) =>
      (source.targetBotIds === undefined || source.targetBotIds === null
        ? true
        : source.targetBotIds.includes(bot.id)) &&
      (source.scope.kind === "global" ||
        (source.scope.kind === "bot" && source.scope.botId === bot.id) ||
        (source.scope.kind === "channel" && memberRoomIds.has(source.scope.roomId))),
  );
  const selectedSource = eligibleSources.find((source) => source.id === sourceId) ?? null;
  const defaultPattern = defaultEventPatternForSource(selectedSource);
  const pattern = eventTypePattern.trim() || defaultPattern;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-2xs text-muted-foreground">
          <T>Listeners wake this bot when an existing event source fires.</T>
        </p>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => {
              void navigate({ to: "/settings/bots", search: { machine: props.environmentId } });
            }}
          >
            <T>Manage event sources in Settings</T>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!canManage}
            onClick={() => setAdding((prev) => !prev)}
          >
            <PlusIcon className="mr-1 size-3" />
            <T>Add listener</T>
          </Button>
        </div>
      </div>

      {adding ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
          {eligibleSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No compatible event sources yet. Create one in Settings first.</T>
            </p>
          ) : (
            <>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Event source</T>
                  </Label>
                  <Select
                    value={sourceId}
                    onValueChange={(value) => {
                      if (value !== null) setSourceId(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{selectedSource?.name ?? gt("Select a source")}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {eligibleSources.map((source) => (
                        <SelectItem key={source.id} value={source.id}>
                          {source.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="listener-pattern">
                    <T>Event type pattern</T>
                  </Label>
                  <Input
                    id="listener-pattern"
                    value={eventTypePattern}
                    onChange={(e) => setEventTypePattern(e.target.value)}
                    placeholder={defaultPattern || "*"}
                  />
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Action</T>
                  </Label>
                  <Select
                    value={actionKind}
                    onValueChange={(value) => {
                      if (value !== null) setActionKind(value as "bot_inbox" | "bot_dream");
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {actionKind === "bot_inbox" ? <T>Wake bot</T> : <T>Silent dreaming pass</T>}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="bot_inbox">
                        <T>Wake bot</T>
                      </SelectItem>
                      <SelectItem value="bot_dream">
                        <T>Silent dreaming pass</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                {actionKind === "bot_inbox" ? (
                  <div className="space-y-1">
                    <Label>
                      <T>Urgency</T>
                    </Label>
                    <Select
                      value={urgency}
                      onValueChange={(value) => {
                        if (value !== null)
                          setUrgency(value as "silent" | "when_idle" | "interrupt");
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue>
                          {urgency === "silent" ? (
                            <T>Silent</T>
                          ) : urgency === "when_idle" ? (
                            <T>When idle</T>
                          ) : (
                            <T>Interrupt</T>
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="silent">
                          <T>Silent</T>
                        </SelectItem>
                        <SelectItem value="when_idle">
                          <T>When idle</T>
                        </SelectItem>
                        <SelectItem value="interrupt">
                          <T>Interrupt</T>
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="bot-listener-filter-path">
                    <T>Payload field (optional)</T>
                  </Label>
                  <Input
                    id="bot-listener-filter-path"
                    value={filterFieldPath}
                    onChange={(event) => setFilterFieldPath(event.target.value)}
                    placeholder="body.action"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="bot-listener-filter-equals">
                    <T>Equals value</T>
                  </Label>
                  <Input
                    id="bot-listener-filter-equals"
                    value={filterEquals}
                    onChange={(event) => setFilterEquals(event.target.value)}
                    placeholder="opened"
                    disabled={!filterFieldPath.trim()}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="xs" onClick={() => setAdding(false)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!canManage || busy || !selectedSource}
                  onClick={() => {
                    if (!selectedSource) return;
                    const filters = filterFieldPath.trim()
                      ? [
                          {
                            fieldPath: filterFieldPath.trim(),
                            ...(filterEquals.trim() ? { equals: filterEquals.trim() } : {}),
                          },
                        ]
                      : [];
                    void props
                      .onUpsert({
                        name: formatAutoListenerName(selectedSource.name, bot.handle),
                        owner: { kind: "bot", botId: bot.id },
                        scope: selectedSource.scope,
                        sourceId: selectedSource.id,
                        eventTypePattern: pattern,
                        filters,
                        action:
                          actionKind === "bot_dream"
                            ? { kind: "bot_dream", botId: bot.id }
                            : { kind: "bot_inbox", botId: bot.id, urgency },
                      })
                      .then((ok) => {
                        if (ok) {
                          setAdding(false);
                          setSourceId("");
                          setEventTypePattern("");
                          setFilterFieldPath("");
                          setFilterEquals("");
                        }
                      });
                  }}
                >
                  <T>Create listener</T>
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {listeners.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No listeners attached yet.</T>
        </p>
      ) : (
        <ul className="space-y-1">
          {listeners.map((listener) => (
            <li
              key={listener.id}
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-xs"
            >
              <BellIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <p className="truncate font-medium text-foreground">{listener.name}</p>
                  {!listener.enabled ? (
                    <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                      <T>Paused</T>
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-2xs text-muted-foreground">
                  {listener.sourceId === null
                    ? listener.eventTypePattern
                    : (sources.find((source) => source.id === listener.sourceId)?.name ??
                      listener.eventTypePattern)}
                  {" → "}
                  {formatListenerActionLabel(listener.action, m)}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-micro"
                disabled={busy || !canManage}
                aria-label={listener.enabled ? gt("Pause listener") : gt("Resume listener")}
                onClick={() => props.onToggle(listener.id, !listener.enabled)}
              >
                {listener.enabled ? (
                  <PauseIcon className="size-3" />
                ) : (
                  <PlayIcon className="size-3" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-micro"
                disabled={busy || !canManage}
                aria-label={gt("Delete listener")}
                onClick={() => props.onDelete(listener.id)}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="flex items-center gap-1 text-2xs text-muted-foreground">
        <ListIcon className="size-3" />
        <span>
          <T>Event sources are created and edited in Settings, not here.</T>
        </span>
      </p>
    </div>
  );
}
