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
  type EventListener,
  type EventListenerId,
  type EventListenerUpsertInput,
  type EventSource,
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
  HashIcon,
  InboxIcon,
  MessageSquareIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useProjects, useThreadShells } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotThoughtBubble } from "./BotMiniProfileDialog";
import { BotAvatar } from "./BotRightPanel";
import {
  BOT_ACCENT_COLORS,
  botAccentClasses,
  defaultEventPatternForSource,
  formatAutoListenerName,
  formatBotLifetimeDisplay,
  formatBotThoughtBubble,
  formatListenerActionLabel,
  parseNowMinuteMs,
  reorderFallbackModels,
  unwrapBotCommandResult,
} from "./bots.logic";

export type BotProfileTab = "profile" | "model" | "threads" | "memory" | "listeners";
type EditorTab = "profile" | "model" | "memory" | "listeners";

const EMOJI_PRESETS = ["🤖", "🧠", "🦉", "🦊", "🛰️", "⚡", "🏺", "🔥", "🌙", "🧭"] as const;

function normalizeEditorTab(tab: BotProfileTab | undefined): EditorTab {
  if (!tab || tab === "threads") return "profile";
  return tab;
}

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
  readonly onMessageBot?: (botId: BotId) => void;
  readonly onDeleted?: (botId: BotId) => void;
}

export function BotProfileModal(props: BotProfileModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup showCloseButton={false} className="w-[95vw] max-w-[1060px] overflow-hidden">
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

function ActivityBoardCard(props: {
  readonly icon: typeof ClockIcon;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly action?: React.ReactNode | undefined;
  readonly children: React.ReactNode;
}) {
  const Icon = props.icon;
  return (
    <section className="space-y-2.5 rounded-2xl border border-border/60 bg-background/85 p-3.5 shadow-xs backdrop-blur-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{props.title}</span>
          </h3>
          {props.subtitle ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">{props.subtitle}</p>
          ) : null}
        </div>
        {props.action ? <div className="shrink-0">{props.action}</div> : null}
      </div>
      {props.children}
    </section>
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

  const [tab, setTab] = useState<EditorTab>(() => normalizeEditorTab(props.initialTab));
  const [prevInitialTab, setPrevInitialTab] = useState<BotProfileTab | undefined>(props.initialTab);
  if (props.initialTab !== prevInitialTab) {
    setPrevInitialTab(props.initialTab);
    if (props.initialTab) setTab(normalizeEditorTab(props.initialTab));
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
  const [lifetimeMinutes, setLifetimeMinutes] = useState<string>(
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
  const inbox = useBotInbox(environmentId, bot.id);
  const projectsById = new Map(
    useProjects()
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );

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
  const activeListenerCount = botListeners.filter((listener) => listener.enabled).length;
  const queuedCount = Math.max(bot.pendingSilentCount, inbox.data?.events.length ?? 0);
  const memberRooms = rooms.filter(
    (room) => !room.archived && (room.leadBotId === bot.id || room.memberBotIds.includes(bot.id)),
  );
  const previewBot: Bot = {
    ...bot,
    name: name.trim() || bot.name,
    handle: (handle.trim() || bot.handle) as Bot["handle"],
    description: description.trim(),
    avatarEmoji: avatarEmoji.trim() || "🤖",
    accentColor,
    modelSelection,
    runtimeMode,
  };
  const thoughtBubbleText = formatBotThoughtBubble(previewBot, activeListenerCount, m);

  const openThread = (threadId: ThreadId) => {
    props.onOpenChange(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  const saveBot = async () => {
    if (!name.trim() || saving) return;
    const parsedLifetime =
      lifetimeMinutes.trim() === ""
        ? null
        : Math.max(5, Math.min(10080, Math.round(Number(lifetimeMinutes) || 0)));
    const parsedGrace =
      graceMinutes.trim() === ""
        ? BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES
        : Math.max(0, Math.min(1440, Math.round(Number(graceMinutes) || 0)));
    const normalizedHandle = handle
      .trim()
      .toLowerCase()
      .replace(/^@+/, "")
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "");

    const input: BotUpsertInput = {
      id: bot.id,
      name: name.trim(),
      ...(normalizedHandle ? { handle: normalizedHandle as Bot["handle"] } : {}),
      description: description.trim(),
      avatarEmoji: avatarEmoji.trim() || null,
      accentColor,
      categoryId: categoryId ? (categoryId as BotCategoryId) : null,
      modelSelection,
      fallbackModelSelections: [...fallbackModels],
      foldingModelSelection,
      personaPrompt,
      runtimeMode,
      defaultThreadLifetimeMinutes: parsedLifetime,
      contextReleaseGraceMinutes: parsedGrace,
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

  const saveMemory = async () => {
    if (!hasDirtyMemory || busy) return;
    setBusy(true);
    const result = await updateBotMemory({
      environmentId,
      input: {
        botId: bot.id,
        patch: memoryDrafts,
      },
    });
    setBusy(false);
    if (unwrapBotCommandResult(result, gt("Could not save bot memory"), m) !== null) {
      setMemoryDrafts({});
      toastManager.add(stackedThreadToast({ type: "success", title: gt("Bot memory updated") }));
    }
  };

  const runDreamNow = () => {
    if (busy || !canEditMemory) return;
    setBusy(true);
    void reflectBotNow({ environmentId, input: { botId: bot.id } })
      .then((result) => {
        const value = unwrapBotCommandResult(result, gt("Could not run memory dreaming"), m);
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
  };

  const toggleListener = (listenerId: EventListenerId, enabled: boolean) => {
    setBusy(true);
    void setListenerEnabled({
      environmentId,
      input: { listenerId, enabled },
    })
      .then((result) => unwrapBotCommandResult(result, gt("Could not update listener"), m))
      .finally(() => setBusy(false));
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

  const editorTabs: ReadonlyArray<{
    readonly id: EditorTab;
    readonly label: string;
    readonly icon: typeof UserIcon;
  }> = [
    { id: "profile", label: gt("Profile"), icon: UserIcon },
    { id: "model", label: gt("Model"), icon: SettingsIcon },
    { id: "memory", label: gt("Memory"), icon: BrainIcon },
    { id: "listeners", label: gt("Listeners"), icon: BellIcon },
  ];

  return (
    <div className="flex h-[min(42rem,86vh)] min-h-0 flex-col md:flex-row">
      <DialogTitle className="sr-only">{bot.name}</DialogTitle>

      {/* Column 1: Compact Multi-Tab Editor (Discord left editor panel) */}
      <div className="flex w-full shrink-0 flex-col border-b border-border/70 bg-background md:w-[320px] md:border-e md:border-b-0">
        {/* Top tab switcher row replacing Discord's server-profile dropdown */}
        <div
          role="tablist"
          aria-label={gt("Bot settings tabs")}
          className="grid shrink-0 grid-cols-4 gap-0.5 border-b border-border/70 bg-muted/20 p-1.5"
        >
          {editorTabs.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(id)}
                className={cn(
                  "flex flex-col items-center justify-center gap-0.5 rounded-lg px-1.5 py-1.5 text-3xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <Icon className="size-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>

        {/* Scrollable compact editor form */}
        <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
          {tab === "profile" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor="profile-name">
                    <T>Name</T>
                  </Label>
                  <Input id="profile-name" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="profile-handle">
                    <T>Handle</T>
                  </Label>
                  <Input
                    id="profile-handle"
                    value={handle}
                    onChange={(e) => setHandle(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="profile-desc">
                  <T>Bio</T>
                </Label>
                <Textarea
                  id="profile-desc"
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={gt("What does this bot own or watch?")}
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
                      aria-label={gt("Avatar {emoji}", { emoji })}
                      aria-pressed={avatarEmoji === emoji}
                      onClick={() => setAvatarEmoji(emoji)}
                      className={cn(
                        "flex size-7 items-center justify-center rounded-md border text-sm transition-colors",
                        avatarEmoji === emoji
                          ? "border-primary bg-primary/15"
                          : "border-border/70 bg-muted/30 hover:bg-muted",
                      )}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>
                  <T>Theme color</T>
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {BOT_ACCENT_COLORS.map((color) => (
                    <button
                      key={color.value}
                      type="button"
                      aria-label={color.label}
                      aria-pressed={accentColor === color.value}
                      onClick={() => setAccentColor(color.value)}
                      className={cn(
                        "size-5 rounded-full transition-transform",
                        color.swatchClassName,
                        accentColor === color.value
                          ? "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-background"
                          : "opacity-80 hover:opacity-100",
                      )}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-1">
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
                      {categories.find((c) => c.id === categoryId)?.name ?? gt("Uncategorized")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {categories.map((cat) => (
                      <SelectItem key={cat.id} value={cat.id}>
                        {cat.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>
          ) : null}

          {tab === "model" ? (
            <div className="space-y-3">
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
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
                    <T>Dreaming model</T>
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
                      <T>Custom</T>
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
                      <T>Add</T>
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
                          size="icon-micro"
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
                          size="icon-micro"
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
                          size="icon-micro"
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

              <div className="space-y-1">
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

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor="profile-lifetime">
                    <T>Lifetime (min)</T>
                  </Label>
                  <Input
                    id="profile-lifetime"
                    type="number"
                    min={5}
                    max={10080}
                    placeholder={gt("None")}
                    value={lifetimeMinutes}
                    onChange={(e) => setLifetimeMinutes(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="profile-grace">
                    <T>Context grace</T>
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

              <div className="space-y-1">
                <Label htmlFor="profile-persona">
                  <T>Persona and instructions</T>
                </Label>
                <Textarea
                  id="profile-persona"
                  rows={6}
                  value={personaPrompt}
                  onChange={(e) => setPersonaPrompt(e.target.value)}
                  placeholder={gt(
                    "Describe how this bot communicates, what projects it cares about, and when to spawn worker threads.",
                  )}
                />
              </div>
            </div>
          ) : null}

          {tab === "memory" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-2xs text-muted-foreground">
                  {bot.lastReflectionAt ? (
                    gt("Last dreamed {time}", {
                      time: new Date(bot.lastReflectionAt).toLocaleString(),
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
                  onClick={runDreamNow}
                >
                  <MoonIcon className="mr-1 size-3" />
                  <T>Dream now</T>
                </Button>
              </div>

              <div className="space-y-1">
                <Label htmlFor="mem-core">
                  <T>Core memory</T>
                </Label>
                <Textarea
                  id="mem-core"
                  rows={3}
                  disabled={!canEditMemory}
                  value={coreMemory}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, coreMemory: e.target.value }))
                  }
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="mem-itches">
                  <T>Open itches</T>
                </Label>
                <Textarea
                  id="mem-itches"
                  rows={3}
                  disabled={!canEditMemory}
                  value={openItches}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, openItches: e.target.value }))
                  }
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="mem-journal">
                  <T>Recent journal</T>
                </Label>
                <Textarea
                  id="mem-journal"
                  rows={3}
                  disabled={!canEditMemory}
                  value={recentJournal}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, recentJournal: e.target.value }))
                  }
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="mem-index">
                  <T>Thread index</T>
                </Label>
                <Textarea
                  id="mem-index"
                  rows={3}
                  disabled={!canEditMemory}
                  value={threadIndex}
                  onChange={(e) =>
                    setMemoryDrafts((prev) => ({ ...prev, threadIndex: e.target.value }))
                  }
                />
              </div>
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
              busy={busy}
              onUpsert={async (input) => {
                setBusy(true);
                const result = await upsertListener({ environmentId, input });
                setBusy(false);
                return (
                  unwrapBotCommandResult(result, gt("Could not save event listener"), m) !== null
                );
              }}
              onToggle={toggleListener}
              onDelete={(listenerId) => {
                setBusy(true);
                void deleteListener({ environmentId, input: { listenerId } })
                  .then((result) =>
                    unwrapBotCommandResult(result, gt("Could not delete listener"), m),
                  )
                  .finally(() => setBusy(false));
              }}
            />
          ) : null}
        </div>

        {/* Sticky footer in Column 1 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-muted/15 px-3.5 py-2.5">
          {confirmDelete ? (
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="destructive"
                size="xs"
                disabled={saving || !canDeleteBot}
                onClick={() => void removeBot()}
              >
                <T>Confirm</T>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setConfirmDelete(false)}
              >
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost-destructive"
              size="xs"
              disabled={!canDeleteBot}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2Icon className="mr-1 size-3" />
              <T>Delete</T>
            </Button>
          )}

          {tab === "memory" ? (
            <Button
              type="button"
              size="xs"
              disabled={busy || !canEditMemory || !hasDirtyMemory}
              onClick={() => void saveMemory()}
            >
              <T>Save memory</T>
            </Button>
          ) : tab === "profile" || tab === "model" ? (
            <Button
              type="button"
              size="xs"
              disabled={saving || !canSaveBot || !name.trim()}
              onClick={() => void saveBot()}
            >
              <T>Save changes</T>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Columns 2 + 3: Accent-tinted Discord Profile Canvas */}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-popover lg:flex-row",
          accent.cardSurface,
        )}
      >
        <Button
          type="button"
          size="icon-xs"
          variant="media-close"
          aria-label={gt("Close")}
          onClick={() => props.onOpenChange(false)}
          className="absolute top-3 end-3 z-10"
        >
          <XIcon className="size-3.5" />
        </Button>

        {/* Column 2: Live Profile Card Preview (Discord center column) */}
        <div className="w-full shrink-0 overflow-y-auto p-4 lg:w-[292px]">
          <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/85 shadow-sm backdrop-blur-xs">
            <div className={cn("h-24", accent.bannerSolid)} />
            <div className="-mt-10 flex items-end gap-2 px-4">
              <div className="relative shrink-0 rounded-full ring-4 ring-background">
                <BotAvatar bot={previewBot} size="lg" ringClassName="ring-background" />
              </div>
              <BotThoughtBubble text={thoughtBubbleText} className="mb-1 min-w-0 flex-1" />
            </div>

            <div className="space-y-3 p-4 pt-2.5">
              <div>
                <h2 className="truncate text-lg leading-tight font-bold text-foreground">
                  {previewBot.name}
                </h2>
                <p className="truncate text-xs text-muted-foreground">@{previewBot.handle}</p>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-3xs font-medium text-foreground/85">
                    {modelSelection.model}
                  </span>
                  {bot.hasActiveHeartbeat ? (
                    <span className="rounded-md border border-success/30 bg-success/10 px-1.5 py-0.5 text-3xs font-medium text-success">
                      <T>Heartbeat</T>
                    </span>
                  ) : null}
                  {bot.hasActiveDreaming ? (
                    <span className="rounded-md border border-border px-1.5 py-0.5 text-3xs text-muted-foreground">
                      <T>Dreaming</T>
                    </span>
                  ) : null}
                </div>
              </div>

              {props.onMessageBot ? (
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  onClick={() => props.onMessageBot?.(bot.id)}
                >
                  <MessageSquareIcon className="mr-1.5 size-3.5" />
                  <T>Message</T>
                </Button>
              ) : null}

              {previewBot.description ? (
                <div className="space-y-1 border-t border-border/50 pt-2.5">
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Bio</T>
                  </p>
                  <p className="text-xs leading-relaxed text-foreground/90">
                    {previewBot.description}
                  </p>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2 border-t border-border/50 pt-2.5 text-2xs">
                <div>
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Runtime</T>
                  </p>
                  <p className="mt-0.5 truncate font-medium text-foreground">{runtimeMode}</p>
                </div>
                <div>
                  <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <T>Default timer</T>
                  </p>
                  <p className="mt-0.5 truncate font-medium text-foreground">
                    {lifetimeMinutes.trim() ? `${lifetimeMinutes.trim()}m` : gt("None")}
                  </p>
                </div>
              </div>

              {/* Channels list (replaces Discord's Connections section) */}
              <div className="space-y-1.5 border-t border-border/50 pt-2.5">
                <p className="text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <T>Channels</T>
                </p>
                {memberRooms.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>DM only</T>
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {memberRooms.map((room) => {
                      const boundProject = room.projectId
                        ? (projectsById.get(room.projectId) ?? null)
                        : null;
                      return (
                        <li
                          key={room.id}
                          className="flex items-center gap-1.5 text-xs text-foreground/90"
                        >
                          {boundProject ? (
                            <ProjectFavicon project={boundProject} className="size-3.5 shrink-0" />
                          ) : (
                            <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate">{room.slug}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Column 3: Bot Activity Board (directly replaces Discord's Game Activity widgets) */}
        <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-4 lg:ps-1 lg:pe-12">
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <h3 className="text-sm font-semibold text-foreground">
              <T>Activity</T>
            </h3>
            <Button type="button" size="xs" variant="outline" onClick={() => setTab("listeners")}>
              <PlusIcon className="mr-1 size-3" />
              <T>Add listener</T>
            </Button>
          </div>

          {/* Activity Card 1: Worker Threads */}
          <ActivityBoardCard
            icon={ClockIcon}
            title={gt("Worker threads")}
            subtitle={
              ownedThreads.length === 0
                ? gt("Spawned tasks appear here with live status and timers.")
                : gt("{count} assigned", { count: ownedThreads.length })
            }
          >
            {ownedThreads.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No worker threads assigned yet.</T>
              </p>
            ) : (
              <div className="space-y-2">
                {ownedThreads.map(({ threadId, lifetime }) => {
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
                      className="space-y-1.5 rounded-xl border border-border/60 bg-card/80 p-2.5 text-xs"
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
                        <p className="line-clamp-2 text-2xs text-muted-foreground">
                          {lifetime.episodeSummary}
                        </p>
                      ) : null}
                      <div className="flex items-center gap-1.5">
                        {lifetime && lifetime.settledAt === null ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busy || !canExtendLifetime}
                            onClick={() => {
                              setBusy(true);
                              void extendLifetime({
                                environmentId,
                                input: { threadId, additionalMinutes: 30 },
                              })
                                .then((result) =>
                                  unwrapBotCommandResult(
                                    result,
                                    gt("Could not extend worker lifetime"),
                                    m,
                                  ),
                                )
                                .finally(() => setBusy(false));
                            }}
                          >
                            <T>+30m</T>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => openThread(threadId)}
                        >
                          <T>Open</T>
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </ActivityBoardCard>

          {/* Activity Card 2: Event Listeners */}
          <ActivityBoardCard
            icon={BellIcon}
            title={gt("Event listeners")}
            subtitle={gt("Events that wake this bot invisibly")}
            action={
              <Button type="button" size="xs" variant="ghost" onClick={() => setTab("listeners")}>
                <T>Manage</T>
              </Button>
            }
          >
            {botListeners.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Reactive only: responds to DMs and @mentions.</T>
              </p>
            ) : (
              <ul className="space-y-1.5">
                {botListeners.map((listener) => (
                  <li
                    key={listener.id}
                    className="flex items-center gap-2 rounded-xl border border-border/50 bg-card/70 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {listener.name}
                        </span>
                        {!listener.enabled ? (
                          <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                            <T>Paused</T>
                          </span>
                        ) : null}
                      </div>
                      <p className="truncate text-2xs text-muted-foreground">
                        {formatListenerActionLabel(listener.action, m)}
                        {listener.lastTriggeredAt ? (
                          <>
                            {" · "}
                            {gt("Fired {count}×", { count: listener.triggerCount })}
                          </>
                        ) : null}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="icon-micro"
                      variant="ghost"
                      aria-label={listener.enabled ? gt("Pause listener") : gt("Resume listener")}
                      disabled={busy || !canManageListeners}
                      onClick={() => toggleListener(listener.id, !listener.enabled)}
                    >
                      {listener.enabled ? (
                        <PauseIcon className="size-3" />
                      ) : (
                        <PlayIcon className="size-3" />
                      )}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </ActivityBoardCard>

          {/* Activity Card 3: Inbox & Dreaming */}
          <ActivityBoardCard
            icon={InboxIcon}
            title={gt("Inbox & memory")}
            subtitle={
              queuedCount > 0
                ? gt("{count} silent updates queued", { count: queuedCount })
                : gt("No silent updates queued")
            }
            action={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || !canEditMemory}
                onClick={runDreamNow}
              >
                <MoonIcon className="mr-1 size-3" />
                <T>Dream now</T>
              </Button>
            }
          >
            <div className="space-y-1.5 text-2xs text-muted-foreground">
              <p>
                {bot.lastReflectionAt
                  ? gt("Last dreamed {time}", {
                      time: new Date(bot.lastReflectionAt).toLocaleString(),
                    })
                  : gt("Never reflected yet")}
              </p>
              {bot.memory.openItches.trim() ? (
                <p className="line-clamp-3 rounded-lg border border-border/50 bg-card/70 p-2 text-foreground/85">
                  {bot.memory.openItches.trim()}
                </p>
              ) : null}
            </div>
          </ActivityBoardCard>
        </div>
      </div>
    </div>
  );
}

function ListenersTab(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly sources: ReadonlyArray<EventSource>;
  readonly listeners: ReadonlyArray<EventListener>;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly onUpsert: (input: EventListenerUpsertInput) => Promise<boolean>;
  readonly onToggle: (listenerId: EventListenerId, enabled: boolean) => void;
  readonly onDelete: (listenerId: EventListenerId) => void;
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
      (source.targetBotIds == null || source.targetBotIds.includes(bot.id)) &&
      (source.scope.kind === "global" ||
        (source.scope.kind === "bot" && source.scope.botId === bot.id) ||
        (source.scope.kind === "channel" && memberRoomIds.has(source.scope.roomId))),
  );
  const selectedSource = eligibleSources.find((source) => source.id === sourceId) ?? null;
  const defaultPattern = defaultEventPatternForSource(selectedSource);
  const pattern = eventTypePattern.trim() || defaultPattern;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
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
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => {
            void navigate({
              to: "/settings/event-sources",
              search: { machine: props.environmentId },
            });
          }}
        >
          <T>Event sources</T>
        </Button>
      </div>

      {adding ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
          {eligibleSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No compatible event sources yet. Create one in Settings first.</T>
            </p>
          ) : (
            <>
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
                    <SelectValue>{selectedSource?.name ?? gt("Pick an event source")}</SelectValue>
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
                <Label htmlFor="bot-listener-pattern">
                  <T>Event pattern</T>
                </Label>
                <Input
                  id="bot-listener-pattern"
                  value={eventTypePattern}
                  placeholder={defaultPattern}
                  onChange={(e) => setEventTypePattern(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-1.5">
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
                        {actionKind === "bot_dream" ? <T>Dream memory</T> : <T>Wake bot</T>}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="bot_inbox">
                        <T>Wake bot</T>
                      </SelectItem>
                      <SelectItem value="bot_dream">
                        <T>Dream memory</T>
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
                        if (value !== null) {
                          setUrgency(value as "silent" | "when_idle" | "interrupt");
                        }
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
              <div className="grid grid-cols-2 gap-1.5">
                <div className="space-y-1">
                  <Label htmlFor="bot-listener-filter-path">
                    <T>Payload field</T>
                  </Label>
                  <Input
                    id="bot-listener-filter-path"
                    value={filterFieldPath}
                    placeholder="repo.branch"
                    onChange={(e) => setFilterFieldPath(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="bot-listener-filter-equals">
                    <T>Equals</T>
                  </Label>
                  <Input
                    id="bot-listener-filter-equals"
                    value={filterEquals}
                    placeholder="main"
                    disabled={!filterFieldPath.trim()}
                    onChange={(e) => setFilterEquals(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-1.5">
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
        <ul className="space-y-1.5">
          {listeners.map((listener) => (
            <li
              key={listener.id}
              className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2 py-1.5 text-xs"
            >
              <BellIcon className="size-3 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1">
                  <p className="truncate font-medium text-foreground">{listener.name}</p>
                  {!listener.enabled ? (
                    <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                      <T>Paused</T>
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-3xs text-muted-foreground">
                  {listener.sourceId === null
                    ? listener.eventTypePattern
                    : (sources.find((source) => source.id === listener.sourceId)?.name ??
                      listener.eventTypePattern)}{" "}
                  · {formatListenerActionLabel(listener.action, m)}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-micro"
                aria-label={listener.enabled ? gt("Pause listener") : gt("Resume listener")}
                disabled={busy || !canManage}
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
                aria-label={gt("Delete listener")}
                disabled={busy || !canManage}
                onClick={() => props.onDelete(listener.id)}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
