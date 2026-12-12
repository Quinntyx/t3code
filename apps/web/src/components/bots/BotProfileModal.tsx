import { useAtomValue } from "@effect/atom-react";
import {
  BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES,
  BOT_MEMORY_MARKDOWN_MAX_CHARS,
  type Bot,
  type BotAccentColor,
  type BotCategory,
  type BotCategoryId,
  type BotId,
  type BotRoom,
  type BotThreadLifetime,
  type BotUpsertInput,
  type EnvironmentId,
  type EventCreateBotScheduleInput,
  type EventListener,
  type EventListenerId,
  type EventListenerUpsertInput,
  type EventSource,
  type EventUrgency,
  DEFAULT_INTERRUPT_MIN_URGENCY,
  DEFAULT_WHEN_IDLE_MIN_URGENCY,
  resolveBotInboxThresholds,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  buildBotScheduleInput,
  getClientLocalTimeZone,
  toggleScheduleWeekday,
} from "@t3tools/client-runtime/event-bus";
import { useNavigate } from "@tanstack/react-router";
import { EventListenerControlsMenu, EventListenerToggleSwitch } from "./EventListenerControlsMenu";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BellIcon,
  BrainIcon,
  HashIcon,
  MoonIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useProjects, useThreadShells } from "../../state/entities";
import { useOpenEnvironmentThread } from "../../state/linkedThreadView";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { EventUrgencySelect } from "../EventUrgencyBadge";
import { formatBotInboxThresholds } from "./bots.logic";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotAvatarPickerModal } from "./BotAvatarPickerModal";
import { BotColorPicker } from "./BotColorPicker";
import { BotInfoTooltip } from "./BotInfoTooltip";
import { BotMemoryEditor } from "./BotMemoryEditor";
import { BotThoughtBubble } from "./BotMiniProfileDialog";
import { BotAvatar } from "./BotRightPanel";
import {
  BotThreadActivityCard,
  isThreadShellRunning,
  isThreadShellWaiting,
} from "./BotThreadActivityCard";
import {
  botAccentInlineStyles,
  defaultEventPatternForSource,
  formatAutoListenerName,
  formatBotModelDisplayName,
  formatBotThoughtBubble,
  formatEventSourceDisplayName,
  formatEventSourceOptionLabel,
  formatListenerActionLabel,
  formatProjectActivitySummary,
  formatQueuedUpdateCount,
  reorderFallbackModels,
  resolveThreadAssignments,
  unwrapBotCommandResult,
} from "./bots.logic";

export type BotProfileTab = "profile" | "model" | "threads" | "memory" | "listeners";
type EditorTab = "profile" | "model" | "memory" | "listeners";

function normalizeEditorTab(tab: BotProfileTab | undefined): EditorTab {
  if (!tab || tab === "threads") return "profile";
  return tab;
}

const UNSET_VALUE = "__none__";

export interface BotProfileModalProps {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | null;
  readonly open: boolean;
  readonly initialTab?: BotProfileTab | undefined;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly threadAssignments?: ReadonlyArray<BotThreadLifetime> | undefined;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onMessageBot?: (botId: BotId) => void;
  readonly onDeleted?: (botId: BotId) => void;
}

export function BotProfileModal(props: BotProfileModalProps) {
  const animations = usePanelAnimationSettings();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup
        showCloseButton={false}
        className="w-[95vw] max-w-[1060px] overflow-hidden"
        style={
          animations.active ? undefined : { animationDuration: "0ms", transitionDuration: "0ms" }
        }
      >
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
  readonly icon: typeof BellIcon;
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
  const { environmentId, bot, categories, rooms, threadAssignments, threadLifetimes } = props;
  const gt = useGT();
  const m = useMessages();
  const openEnvironmentThread = useOpenEnvironmentThread(environmentId);

  const [tab, setTab] = useState<EditorTab>(() => normalizeEditorTab(props.initialTab));
  const [prevInitialTab, setPrevInitialTab] = useState<BotProfileTab | undefined>(props.initialTab);
  if (props.initialTab !== prevInitialTab) {
    setPrevInitialTab(props.initialTab);
    if (props.initialTab) setTab(normalizeEditorTab(props.initialTab));
  }
  // The memory page is a writing canvas, so it takes the whole modal instead of a sidebar column.
  const isMemoryTab = tab === "memory";

  const [name, setName] = useState(bot.name);
  const [handle, setHandle] = useState(bot.handle);
  const [description, setDescription] = useState(bot.description);
  const [avatarEmoji, setAvatarEmoji] = useState(bot.avatarEmoji ?? "🤖");
  const [avatarImage, setAvatarImage] = useState<string | null>(bot.avatarImage ?? null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [accentColor, setAccentColor] = useState<BotAccentColor>(bot.accentColor);
  const [categoryId, setCategoryId] = useState<string>(bot.categoryId ?? "");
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
  const [memoryMarkdown, setMemoryMarkdown] = useState<string | null>(null);
  const memoryValue = memoryMarkdown ?? bot.memory.markdown;
  const hasDirtyMemory = memoryMarkdown !== null && memoryMarkdown !== bot.memory.markdown;
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const providerEntry =
    instanceEntries.find((entry) => entry.instanceId === modelSelection.instanceId) ?? null;
  const modelDisplayName = formatBotModelDisplayName(modelSelection, providers);
  const { sources, listeners } = useEnvironmentEvents(environmentId);
  const inbox = useBotInbox(environmentId, bot.id);
  const projectsByEnvKey = new Map(
    useProjects().map((project) => [`${project.environmentId}\0${project.id}`, project]),
  );
  const threadShellsByEnvKey = new Map(
    useThreadShells().map((shell) => [`${shell.environmentId}\0${shell.id}`, shell]),
  );

  const accentStyle = botAccentInlineStyles(accentColor);

  const ownedThreads = resolveThreadAssignments(threadAssignments, threadLifetimes)
    .filter((assignment) => assignment.botId === bot.id)
    .map((lifetime) => {
      // A worker thread can live on another machine, so its shell and project follow it there.
      const workerEnvId = lifetime.environmentId ?? environmentId;
      const shell = threadShellsByEnvKey.get(`${workerEnvId}\0${lifetime.threadId}`);
      return {
        key: `${workerEnvId}\0${lifetime.threadId}`,
        threadId: lifetime.threadId,
        workerEnvId,
        lifetime,
        shell,
        project: shell?.projectId
          ? (projectsByEnvKey.get(`${workerEnvId}\0${shell.projectId}`) ?? null)
          : null,
      };
    })
    .sort((a, b) => {
      const aActive = a.lifetime?.settledAt === null || a.lifetime === null;
      const bActive = b.lifetime?.settledAt === null || b.lifetime === null;
      if (aActive !== bActive) return aActive ? -1 : 1;
      return (a.lifetime?.expiresAt ?? "").localeCompare(b.lifetime?.expiresAt ?? "");
    });

  const upsertBot = useAtomCommand(serverEnvironment.upsertBot);
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot);
  const updateBotMemory = useAtomCommand(serverEnvironment.updateBotMemory);
  const reflectBotNow = useAtomCommand(serverEnvironment.reflectBotNow);
  const extendLifetime = useAtomCommand(serverEnvironment.extendBotThreadLifetime);
  const createBotSchedule = useAtomCommand(serverEnvironment.createBotSchedule);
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
  const canCreateSchedules = useAtomValue(
    serverEnvironment.createBotSchedule.permissionAtom(environmentId),
  );
  const canExtendLifetime = useAtomValue(
    serverEnvironment.extendBotThreadLifetime.permissionAtom(environmentId),
  );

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
    avatarImage,
    accentColor,
    modelSelection,
    runtimeMode,
  };
  const openThreads = ownedThreads.filter(
    (entry) => entry.lifetime === null || entry.lifetime.settledAt === null,
  );
  const projectActivitySummary = formatProjectActivitySummary(
    openThreads.map(({ shell, project }) => ({
      projectName: project?.title ?? null,
      isRunning: isThreadShellRunning(shell),
      isWaiting: isThreadShellWaiting(shell),
    })),
    m,
  );
  const thoughtBubbleText = formatBotThoughtBubble(
    previewBot,
    activeListenerCount,
    m,
    projectActivitySummary,
  );

  const openThread = (threadId: ThreadId, targetEnvironmentId: EnvironmentId) => {
    const shell = threadShellsByEnvKey.get(`${targetEnvironmentId}\0${threadId}`);
    props.onOpenChange(false);
    openEnvironmentThread({
      environmentId: targetEnvironmentId,
      threadId,
      title: shell?.title ?? null,
    });
  };

  const saveBot = async () => {
    if (!name.trim() || saving) return;
    const parsedLifetime =
      lifetimeMinutes.trim() === ""
        ? null
        : Math.max(1, Math.min(1440, Math.round(Number(lifetimeMinutes) || 0)));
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
      avatarImage,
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
    if (!hasDirtyMemory || busy || memoryMarkdown === null) return;
    setBusy(true);
    const result = await updateBotMemory({
      environmentId,
      input: {
        botId: bot.id,
        patch: { markdown: memoryMarkdown },
      },
    });
    setBusy(false);
    if (unwrapBotCommandResult(result, gt("Could not save bot memory"), m) !== null) {
      setMemoryMarkdown(null);
      toastManager.add(stackedThreadToast({ type: "success", title: gt("Bot memory updated") }));
    }
  };

  const runDreamNow = () => {
    if (busy || !canEditMemory) return;
    setBusy(true);
    void (async () => {
      if (hasDirtyMemory && memoryMarkdown !== null) {
        const saved = await updateBotMemory({
          environmentId,
          input: {
            botId: bot.id,
            patch: { markdown: memoryMarkdown },
          },
        });
        if (unwrapBotCommandResult(saved, gt("Could not save bot memory"), m) === null) {
          return;
        }
      }
      const result = await reflectBotNow({ environmentId, input: { botId: bot.id } });
      const value = unwrapBotCommandResult(result, gt("Could not run memory dreaming"), m);
      if (value !== null) {
        setMemoryMarkdown(null);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt("Folded {count} episodes into memory", {
              count: value.foldedThreadCount,
            }),
          }),
        );
      }
    })().finally(() => setBusy(false));
  };

  const toggleListener = (
    listenerId: EventListenerId,
    enabled: boolean,
    options?: { readonly discardBuffered?: boolean },
  ) => {
    setBusy(true);
    void (async () => {
      const result = await setListenerEnabled({
        environmentId,
        input: {
          listenerId,
          enabled,
          syncExclusiveBotTimerSource: true,
          ...(options?.discardBuffered === true ? { discardBuffered: true } : {}),
        },
      });
      unwrapBotCommandResult(result, gt("Could not update listener"), m);
    })().finally(() => setBusy(false));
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
    <div className="relative flex h-[min(42rem,86vh)] min-h-0 flex-col md:flex-row">
      <DialogTitle className="sr-only">{bot.name}</DialogTitle>
      {isMemoryTab ? (
        <Button
          type="button"
          size="icon-xs"
          variant="media-close"
          aria-label={gt("Close")}
          onClick={() => props.onOpenChange(false)}
          className="absolute top-3 end-3 z-20"
        >
          <XIcon className="size-3.5" />
        </Button>
      ) : null}

      {/* Column 1: Compact Multi-Tab Editor (Discord left editor panel) */}
      <div
        className={cn(
          "flex w-full min-h-0 flex-col bg-background",
          isMemoryTab
            ? "flex-1"
            : "shrink-0 border-b border-border/70 md:w-[320px] md:border-e md:border-b-0",
        )}
      >
        {/* Top tab switcher row replacing Discord's server-profile dropdown */}
        <div
          role="tablist"
          aria-label={gt("Bot settings tabs")}
          className={cn(
            "grid shrink-0 grid-cols-4 gap-0.5 border-b border-border/70 bg-muted/20 p-1.5",
            isMemoryTab && "pe-10",
          )}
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
        <div className={cn("min-h-0 flex-1 overflow-y-auto p-3.5", isMemoryTab && "flex flex-col")}>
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
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div className="flex items-center justify-between gap-2">
                <Label>
                  <T>Theme color</T>
                </Label>
                <BotColorPicker value={accentColor} onChange={setAccentColor} disabled={saving} />
              </div>

              <div className="space-y-1">
                <Label>
                  <T>Sidebar category</T>
                </Label>
                <Select
                  value={categoryId === "" ? UNSET_VALUE : categoryId}
                  onValueChange={(value) => {
                    if (value !== null) setCategoryId(value === UNSET_VALUE ? "" : value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {categories.find((c) => c.id === categoryId)?.name ?? gt("No category")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={UNSET_VALUE}>
                      <T>No category</T>
                    </SelectItem>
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
                  <span className="flex items-center gap-1">
                    <Label>
                      <T>Dreaming model</T>
                    </Label>
                    <BotInfoTooltip
                      text={gt(
                        "Optional cheaper model used for silent background memory reflection.",
                      )}
                    />
                  </span>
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
                  <span className="flex items-center gap-1">
                    <Label htmlFor="profile-lifetime">
                      <T>Worker budget (min)</T>
                    </Label>
                    <BotInfoTooltip
                      text={gt(
                        "Optional default time budget for worker threads spawned by this bot.",
                      )}
                    />
                  </span>
                  <Input
                    id="profile-lifetime"
                    type="number"
                    min={1}
                    max={1440}
                    placeholder={gt("None")}
                    value={lifetimeMinutes}
                    onChange={(e) => setLifetimeMinutes(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <span className="flex items-center gap-1">
                    <Label htmlFor="profile-grace">
                      <T>Context grace</T>
                    </Label>
                    <BotInfoTooltip
                      text={gt("Minutes to keep session context warm before releasing it.")}
                    />
                  </span>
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
            <div className={cn("space-y-3", isMemoryTab && "flex min-h-0 flex-1 flex-col")}>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-2xs text-muted-foreground">
                    {bot.lastReflectionAt ? (
                      gt("Last dreamed {time}", {
                        time: new Date(bot.lastReflectionAt).toLocaleString(),
                      })
                    ) : (
                      <T>Never reflected yet</T>
                    )}
                  </p>
                  {queuedCount > 0 ? (
                    <p className="text-3xs text-muted-foreground">
                      {formatQueuedUpdateCount(queuedCount, m)}
                    </p>
                  ) : null}
                </div>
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

              <BotMemoryEditor
                value={memoryValue}
                onChange={setMemoryMarkdown}
                disabled={!canEditMemory}
                className={isMemoryTab ? "min-h-0 flex-1" : undefined}
              />

              <div className="flex items-center justify-between gap-2">
                <p className="text-3xs text-muted-foreground">
                  {gt("{count} / {max} characters", {
                    count: memoryValue.length,
                    max: BOT_MEMORY_MARKDOWN_MAX_CHARS,
                  })}
                </p>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!hasDirtyMemory || busy}
                    onClick={() => setMemoryMarkdown(null)}
                  >
                    <T>Revert</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={!hasDirtyMemory || busy || !canEditMemory}
                    onClick={() => void saveMemory()}
                  >
                    <T>Save memory</T>
                  </Button>
                </div>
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
              canManageSources={canCreateSchedules}
              busy={busy}
              onCreateSchedule={async (schedule) => {
                setBusy(true);
                const result = await createBotSchedule({
                  environmentId,
                  input: schedule,
                });
                setBusy(false);
                return unwrapBotCommandResult(result, gt("Could not save schedule"), m) !== null;
              }}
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
                void (async () => {
                  const result = await deleteListener({
                    environmentId,
                    input: { listenerId, syncExclusiveBotTimerSource: true },
                  });
                  unwrapBotCommandResult(result, gt("Could not delete listener"), m);
                })().finally(() => setBusy(false));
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

          {tab === "profile" || tab === "model" ? (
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
        style={accentStyle.cardSurfaceStyle}
        className={cn(
          "relative min-h-0 flex-1 flex-col overflow-hidden bg-popover lg:flex-row",
          isMemoryTab ? "hidden" : "flex",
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

        {/* Column 2: Compact Live Profile Card + Event Listeners */}
        <div className="w-full shrink-0 space-y-3 overflow-y-auto p-4 lg:w-[300px]">
          <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/85 shadow-sm backdrop-blur-xs">
            <div className="h-14" style={accentStyle.bannerSolidStyle} />
            <div className="-mt-8 flex items-end gap-2 px-4">
              <button
                type="button"
                aria-label={gt("Change avatar")}
                onClick={() => setAvatarPickerOpen(true)}
                className="group relative shrink-0 cursor-pointer rounded-full ring-4 ring-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
              >
                <BotAvatar bot={previewBot} size="lg" ringClassName="ring-background" />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-full bg-background/60 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  <span className="flex size-7 items-center justify-center rounded-lg bg-popover/90 text-foreground shadow-sm">
                    <PencilIcon className="size-3.5" />
                  </span>
                </span>
              </button>
              <BotThoughtBubble text={thoughtBubbleText} className="mb-1 min-w-0 flex-1" />
            </div>

            <div className="p-4 pt-2.5">
              <div className="space-y-0.5">
                <h2 className="truncate text-lg leading-tight font-bold text-foreground">
                  {previewBot.name}
                </h2>
                <p className="truncate text-xs text-muted-foreground">@{previewBot.handle}</p>
              </div>

              {previewBot.description ? (
                <p className="mt-2.5 line-clamp-4 whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">
                  {previewBot.description}
                </p>
              ) : null}

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-foreground/85">
                  {providerEntry ? (
                    <ProviderInstanceIcon
                      driverKind={providerEntry.driverKind}
                      displayName={providerEntry.displayName}
                      accentColor={providerEntry.accentColor}
                      acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                      acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                      showBadge={false}
                      size="compact"
                      iconClassName="opacity-80"
                    />
                  ) : null}
                  <span className="min-w-0 truncate">{modelDisplayName}</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                  {runtimeMode === "full-access" ? (
                    <T>Full access</T>
                  ) : runtimeMode === "auto" ? (
                    <T>Auto</T>
                  ) : runtimeMode === "auto-accept-edits" ? (
                    <T>Auto-accept edits</T>
                  ) : (
                    <T>Approval required</T>
                  )}
                </span>
              </div>

              <div className="mt-3.5 space-y-1.5 border-t border-border/50 pt-2.5">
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
                        ? (projectsByEnvKey.get(`${environmentId}\0${room.projectId}`) ?? null)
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

          {/* Event Listeners moved below the bot card */}
          <ActivityBoardCard
            icon={BellIcon}
            title={gt("Event listeners")}
            action={
              <Button type="button" size="xs" variant="ghost" onClick={() => setTab("listeners")}>
                <PlusIcon className="mr-1 size-3" />
                <T>Manage</T>
              </Button>
            }
          >
            {botListeners.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>None</T>
              </p>
            ) : (
              <ul className="space-y-1.5">
                {botListeners.map((listener) => (
                  <li
                    key={listener.id}
                    className="flex items-center gap-2 rounded-xl border border-border/50 bg-card/70 px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {listener.name}
                        </span>
                        {!listener.enabled ? (
                          <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                            <T>Paused</T>
                            {(listener.bufferedCount ?? 0) > 0
                              ? ` (${listener.bufferedCount})`
                              : null}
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
                    <EventListenerControlsMenu
                      environmentId={environmentId}
                      listener={listener}
                      disabled={busy}
                    />
                    <EventListenerToggleSwitch
                      listener={listener}
                      variant="icon-button"
                      disabled={busy || !canManageListeners}
                      onToggle={(enabled, options) => toggleListener(listener.id, enabled, options)}
                    />
                  </li>
                ))}
              </ul>
            )}
          </ActivityBoardCard>
        </div>

        {/* Column 3: Dedicated Thread Cards Board */}
        <div className="min-h-0 min-w-0 flex-1 space-y-2.5 overflow-y-auto p-4 lg:ps-1 lg:pe-12">
          <div className="flex items-center gap-2 pt-0.5">
            <h3 className="text-sm font-semibold text-foreground">
              <T>Threads</T>
            </h3>
            <span className="rounded-full bg-background/70 px-2 py-0.5 font-mono text-3xs text-muted-foreground">
              {ownedThreads.length}
            </span>
          </div>

          {ownedThreads.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/60 bg-background/50 p-6 text-center text-xs text-muted-foreground">
              <T>No assigned threads</T>
            </div>
          ) : (
            ownedThreads.map(({ key, threadId, workerEnvId, lifetime, shell, project }) => (
              <BotThreadActivityCard
                key={key}
                environmentId={environmentId}
                threadId={threadId}
                shell={shell}
                project={project}
                lifetime={lifetime}
                busy={busy}
                canExtendLifetime={canExtendLifetime}
                onOpen={(id) => openThread(id, workerEnvId)}
                onExtendLifetime={(id) => {
                  setBusy(true);
                  void extendLifetime({
                    // The assignment and its timer live on the bot's home machine; the input
                    // names the worker's machine.
                    environmentId,
                    input: {
                      threadId: id,
                      environmentId: lifetime.environmentId ?? null,
                      additionalMinutes: 30,
                    },
                  })
                    .then((result) =>
                      unwrapBotCommandResult(result, gt("Could not extend worker lifetime"), m),
                    )
                    .finally(() => setBusy(false));
                }}
              />
            ))
          )}
        </div>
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
        onSelectImage={(dataUrl) => {
          setAvatarImage(dataUrl);
        }}
        onRemoveImage={() => {
          setAvatarImage(null);
        }}
      />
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
  readonly canManageSources: boolean;
  readonly busy: boolean;
  readonly onCreateSchedule: (input: EventCreateBotScheduleInput) => Promise<boolean>;
  readonly onUpsert: (input: EventListenerUpsertInput) => Promise<boolean>;
  readonly onToggle: (
    listenerId: EventListenerId,
    enabled: boolean,
    options?: { readonly discardBuffered?: boolean },
  ) => void;
  readonly onDelete: (listenerId: EventListenerId) => void;
}) {
  const { bot, rooms, sources, listeners, canManage, canManageSources, busy } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [addingSchedule, setAddingSchedule] = useState(false);
  const [scheduleName, setScheduleName] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"timer_interval" | "timer_fixed_time">(
    "timer_interval",
  );
  const [scheduleIntervalMins, setScheduleIntervalMins] = useState("60");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [scheduleDaysOfWeek, setScheduleDaysOfWeek] = useState<ReadonlyArray<number>>([]);
  const [scheduleActionKind, setScheduleActionKind] = useState<"bot_inbox" | "bot_dream">(
    "bot_inbox",
  );
  const localTimeZone = getClientLocalTimeZone();
  const weekdays: ReadonlyArray<{ readonly day: number; readonly label: string }> = [
    { day: 0, label: gt("Sun") },
    { day: 1, label: gt("Mon") },
    { day: 2, label: gt("Tue") },
    { day: 3, label: gt("Wed") },
    { day: 4, label: gt("Thu") },
    { day: 5, label: gt("Fri") },
    { day: 6, label: gt("Sat") },
  ];
  const [sourceId, setSourceId] = useState<string>("");
  const [eventTypePattern, setEventTypePattern] = useState("");
  const [filterFieldPath, setFilterFieldPath] = useState("");
  const [filterEquals, setFilterEquals] = useState("");
  const [actionKind, setActionKind] = useState<"bot_inbox" | "bot_dream">("bot_inbox");
  const [minUrgency, setMinUrgency] = useState<EventUrgency>(1);
  const [whenIdleMinUrgency, setWhenIdleMinUrgency] = useState<EventUrgency | null>(
    DEFAULT_WHEN_IDLE_MIN_URGENCY,
  );
  const [interruptMinUrgency, setInterruptMinUrgency] = useState<EventUrgency | null>(
    DEFAULT_INTERRUPT_MIN_URGENCY,
  );

  const memberRoomIds = new Set(
    rooms
      .filter((room) => room.leadBotId === bot.id || room.memberBotIds.includes(bot.id))
      .map((room) => room.id),
  );
  const eligibleSources = sources.filter(
    (source) =>
      source.scope.kind === "global" ||
      (source.scope.kind === "bot" && source.scope.botId === bot.id) ||
      (source.scope.kind === "channel" && memberRoomIds.has(source.scope.roomId)),
  );
  const selectedSource = eligibleSources.find((source) => source.id === sourceId) ?? null;
  const defaultPattern = defaultEventPatternForSource(selectedSource);
  const pattern = eventTypePattern.trim() || defaultPattern;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!canManage}
            onClick={() => {
              setAdding((prev) => !prev);
              setAddingSchedule(false);
            }}
          >
            <PlusIcon className="mr-1 size-3" />
            <T>Add listener</T>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!canManageSources}
            onClick={() => {
              setAddingSchedule((prev) => !prev);
              setAdding(false);
            }}
          >
            <PlusIcon className="mr-1 size-3" />
            <T>Add schedule</T>
          </Button>
        </div>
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

      {addingSchedule ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
          <div className="space-y-1">
            <Label>
              <T>Name</T>
            </Label>
            <Input
              value={scheduleName}
              onChange={(e) => setScheduleName(e.target.value)}
              placeholder={gt("Daily check-in")}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label>
                <T>Schedule</T>
              </Label>
              <Select
                value={scheduleKind}
                onValueChange={(value) => {
                  if (value === "timer_interval" || value === "timer_fixed_time") {
                    setScheduleKind(value);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue>
                    {scheduleKind === "timer_interval" ? <T>Interval</T> : <T>Daily</T>}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="timer_interval">
                    <T>Interval</T>
                  </SelectItem>
                  <SelectItem value="timer_fixed_time">
                    <T>Daily</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>
                {scheduleKind === "timer_interval"
                  ? gt("Minutes")
                  : gt("Time ({timeZone})", { timeZone: localTimeZone })}
              </Label>
              {scheduleKind === "timer_interval" ? (
                <Input
                  type="number"
                  min={1}
                  max={10080}
                  value={scheduleIntervalMins}
                  onChange={(e) => setScheduleIntervalMins(e.target.value)}
                />
              ) : (
                <Input
                  type="time"
                  value={scheduleTime}
                  onChange={(e) => setScheduleTime(e.target.value)}
                />
              )}
            </div>
          </div>
          {scheduleKind === "timer_fixed_time" ? (
            <div className="space-y-1">
              <Label>
                <T>Days</T>
              </Label>
              <div className="flex flex-wrap gap-1">
                {weekdays.map(({ day, label }) => {
                  const selected = scheduleDaysOfWeek.includes(day);
                  return (
                    <Button
                      key={day}
                      type="button"
                      size="xs"
                      variant={selected ? "default" : "outline"}
                      onClick={() =>
                        setScheduleDaysOfWeek((prev) => toggleScheduleWeekday(prev, day))
                      }
                    >
                      {label}
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div className="space-y-1">
            <Label>
              <T>Action</T>
            </Label>
            <Select
              value={scheduleActionKind}
              onValueChange={(value) => {
                if (value === "bot_inbox" || value === "bot_dream") {
                  setScheduleActionKind(value);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue>
                  {scheduleActionKind === "bot_dream" ? (
                    <T>Run memory dreaming</T>
                  ) : (
                    <T>Send to bot inbox</T>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="bot_inbox">
                  <T>Send to bot inbox</T>
                </SelectItem>
                <SelectItem value="bot_dream">
                  <T>Run memory dreaming</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setAddingSchedule(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={busy || !canManageSources}
              onClick={async () => {
                const ok = await props.onCreateSchedule(
                  buildBotScheduleInput({
                    botId: bot.id,
                    name: scheduleName,
                    defaultIntervalName: gt("Interval timer"),
                    defaultDailyName: gt("Daily timer"),
                    kind: scheduleKind,
                    intervalMinutes: scheduleIntervalMins,
                    timeOfDay: scheduleTime,
                    timeZone: localTimeZone,
                    daysOfWeek: scheduleDaysOfWeek,
                    actionKind: scheduleActionKind,
                    defaultUrgency: 3,
                  }),
                );
                if (ok) {
                  setScheduleName("");
                  setScheduleDaysOfWeek([]);
                  setAddingSchedule(false);
                }
              }}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : null}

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
                    <SelectValue>
                      {selectedSource
                        ? formatEventSourceOptionLabel(
                            selectedSource,
                            [bot],
                            rooms,
                            m,
                            eligibleSources,
                          )
                        : gt("Pick an event source")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {eligibleSources.map((source) => (
                      <SelectItem key={source.id} value={source.id}>
                        {formatEventSourceOptionLabel(source, [bot], rooms, m, eligibleSources)}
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
                <div className="space-y-1">
                  <Label>
                    <T>Minimum event urgency</T>
                  </Label>
                  <EventUrgencySelect
                    value={minUrgency}
                    onValueChange={(value) => setMinUrgency(value ?? 1)}
                    ariaLabel={gt("Minimum event urgency")}
                    disabled={!canManage}
                  />
                </div>
              </div>
              {actionKind === "bot_inbox" ? (
                <div className="space-y-1.5 rounded-md border border-border/60 bg-background/60 p-2">
                  <div className="grid grid-cols-2 gap-1.5">
                    <div className="space-y-1">
                      <Label>
                        <T>Wake when idle at</T>
                      </Label>
                      <EventUrgencySelect
                        value={whenIdleMinUrgency}
                        onValueChange={(value) => setWhenIdleMinUrgency(value ?? null)}
                        ariaLabel={gt("Wake when idle at urgency")}
                        allowNever
                        disabled={!canManage}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>
                        <T>Interrupt active turn at</T>
                      </Label>
                      <EventUrgencySelect
                        value={interruptMinUrgency}
                        onValueChange={(value) => setInterruptMinUrgency(value ?? null)}
                        ariaLabel={gt("Interrupt active turn at urgency")}
                        allowNever
                        disabled={!canManage}
                      />
                    </div>
                  </div>
                  <p className="text-3xs text-muted-foreground">
                    {formatBotInboxThresholds(
                      {
                        whenIdleMinUrgency:
                          whenIdleMinUrgency === DEFAULT_WHEN_IDLE_MIN_URGENCY
                            ? undefined
                            : whenIdleMinUrgency,
                        interruptMinUrgency:
                          interruptMinUrgency === DEFAULT_INTERRUPT_MIN_URGENCY
                            ? undefined
                            : interruptMinUrgency,
                      },
                      m,
                    )}
                  </p>
                </div>
              ) : null}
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
                        name: formatAutoListenerName(
                          formatEventSourceDisplayName(selectedSource, m),
                          bot.handle,
                        ),
                        owner: { kind: "bot", botId: bot.id },
                        scope: selectedSource.scope,
                        sourceId: selectedSource.id,
                        eventTypePattern: pattern,
                        minUrgency,
                        filters,
                        action:
                          actionKind === "bot_dream"
                            ? { kind: "bot_dream", botId: bot.id }
                            : {
                                kind: "bot_inbox",
                                botId: bot.id,
                                ...resolveBotInboxThresholds({
                                  whenIdleMinUrgency,
                                  interruptMinUrgency,
                                }),
                              },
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
                      {(listener.bufferedCount ?? 0) > 0 ? ` (${listener.bufferedCount})` : null}
                    </span>
                  ) : null}
                  {listener.minUrgency !== undefined && listener.minUrgency > 1 ? (
                    <span className="shrink-0 rounded border border-border px-1 font-mono text-3xs text-muted-foreground">
                      {gt("{tier}+", { tier: listener.minUrgency })}
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-3xs text-muted-foreground">
                  {(() => {
                    if (listener.sourceId === null) return listener.eventTypePattern;
                    const matched = sources.find((source) => source.id === listener.sourceId);
                    return matched
                      ? formatEventSourceDisplayName(matched, m)
                      : listener.eventTypePattern;
                  })()}{" "}
                  · {formatListenerActionLabel(listener.action, m)}
                </p>
              </div>
              <EventListenerControlsMenu
                environmentId={props.environmentId}
                listener={listener}
                disabled={busy}
              />
              <EventListenerToggleSwitch
                listener={listener}
                variant="icon-button"
                disabled={busy || !canManage}
                onToggle={(enabled, options) => props.onToggle(listener.id, enabled, options)}
              />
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
