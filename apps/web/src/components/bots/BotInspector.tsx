import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotCategory,
  BotId,
  BotRoom,
  BotThreadLifetime,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BellIcon,
  BrainIcon,
  ClockIcon,
  ExternalLinkIcon,
  HeartPulseIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useBotInbox, useEnvironmentEvents } from "../../state/bots";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotForm } from "./BotForm";
import { formatBotLifetimeDisplay, unwrapBotCommandResult } from "./bots.logic";
import { RoomForm } from "./RoomForm";

type BotInspectorTab = "threads" | "memory" | "events" | "settings";
type RoomInspectorTab = "channel" | "events" | "threads";

export interface BotInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly activeBot: Bot | null;
  readonly activeRoom: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly onBotDeleted?: (botId: BotId) => void;
  readonly onRoomDeleted?: (roomId: BotRoom["id"]) => void;
}

function BotMemoryEditor(props: {
  readonly bot: Bot;
  readonly busy: boolean;
  readonly canEdit: boolean;
  readonly onDreamNow: () => void;
  readonly onSave: (patch: {
    readonly coreMemory: string;
    readonly openItches: string;
    readonly recentJournal: string;
    readonly threadIndex: string;
  }) => void;
}) {
  const { bot, busy, canEdit, onDreamNow, onSave } = props;
  const [coreMemory, setCoreMemory] = useState(bot.memory.coreMemory);
  const [openItches, setOpenItches] = useState(bot.memory.openItches);
  const [recentJournal, setRecentJournal] = useState(bot.memory.recentJournal);
  const [threadIndex, setThreadIndex] = useState(bot.memory.threadIndex);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">
          <T>4-layer memory</T>
        </h3>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || !canEdit}
          onClick={onDreamNow}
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
          rows={4}
          value={coreMemory}
          onChange={(e) => setCoreMemory(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="mem-itches">
          <T>Open itches</T>
        </Label>
        <Textarea
          id="mem-itches"
          rows={3}
          value={openItches}
          onChange={(e) => setOpenItches(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="mem-journal">
          <T>Recent journal</T>
        </Label>
        <Textarea
          id="mem-journal"
          rows={3}
          value={recentJournal}
          onChange={(e) => setRecentJournal(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="mem-index">
          <T>Thread index (newest first)</T>
        </Label>
        <Textarea
          id="mem-index"
          rows={4}
          value={threadIndex}
          onChange={(e) => setThreadIndex(e.target.value)}
        />
      </div>

      <Button
        type="button"
        size="sm"
        disabled={busy || !canEdit}
        onClick={() => onSave({ coreMemory, openItches, recentJournal, threadIndex })}
      >
        <T>Save memory</T>
      </Button>
    </div>
  );
}

export function BotInspector({
  environmentId,
  activeBot,
  activeRoom,
  bots,
  categories,
  threadBotMap,
  threadLifetimes,
  onBotDeleted,
  onRoomDeleted,
}: BotInspectorProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = Date.parse(useNowMinute());

  const [botTab, setBotTab] = useState<BotInspectorTab>("events");
  const [roomTab, setRoomTab] = useState<RoomInspectorTab>("channel");

  const [heartbeatMinutes, setHeartbeatMinutes] = useState("15");
  const [dreamTime, setDreamTime] = useState("03:00");
  const [busy, setBusy] = useState(false);

  const { sources, listeners, upcomingEvents } = useEnvironmentEvents(environmentId);
  const threadTitles = new Map(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell.title]),
  );
  const inboxQuery = useBotInbox(environmentId, activeBot?.id ?? null);
  const inboxEvents = inboxQuery.data?.events ?? [];

  const updateBotMemory = useAtomCommand(serverEnvironment.updateBotMemory);
  const reflectBotNow = useAtomCommand(serverEnvironment.reflectBotNow);
  const extendLifetime = useAtomCommand(serverEnvironment.extendBotThreadLifetime);
  const attachHeartbeatPreset = useAtomCommand(serverEnvironment.attachBotHeartbeatPreset);
  const attachDreamingPreset = useAtomCommand(serverEnvironment.attachBotDreamingPreset);
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled);
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled);
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener);
  const canManageEvents = useAtomValue(
    serverEnvironment.attachBotHeartbeatPreset.permissionAtom(environmentId),
  );
  const canManageMemory = useAtomValue(
    serverEnvironment.updateBotMemory.permissionAtom(environmentId),
  );
  const canExtendLifetime = useAtomValue(
    serverEnvironment.extendBotThreadLifetime.permissionAtom(environmentId),
  );

  const ownedThreadEntries = activeBot
    ? Object.entries(threadBotMap)
        .filter(([, bid]) => bid === activeBot.id)
        .map(([tid]) => ({
          threadId: tid as ThreadId,
          lifetime: threadLifetimes[tid] ?? null,
        }))
    : activeRoom
      ? Object.values(threadLifetimes)
          .filter((lt) => lt.originRoomId === activeRoom.id)
          .map((lt) => ({
            threadId: lt.threadId,
            lifetime: lt,
          }))
      : [];

  const scopedSources = activeBot
    ? sources.filter((s) => s.scope.kind === "bot" && s.scope.botId === activeBot.id)
    : activeRoom
      ? sources.filter((s) => s.scope.kind === "channel" && s.scope.roomId === activeRoom.id)
      : [];

  const scopedListeners = activeBot
    ? listeners.filter((l) => l.owner.kind === "bot" && l.owner.botId === activeBot.id)
    : activeRoom
      ? listeners.filter((l) => l.scope.kind === "channel" && l.scope.roomId === activeRoom.id)
      : [];

  const scopedUpcoming = activeBot
    ? upcomingEvents.filter(
        (e) =>
          (e.scope.kind === "bot" && e.scope.botId === activeBot.id) ||
          (e.scope.kind === "thread" && threadBotMap[e.scope.threadId] === activeBot.id),
      )
    : activeRoom
      ? upcomingEvents.filter((e) => e.scope.kind === "channel" && e.scope.roomId === activeRoom.id)
      : [];

  const runAction = async <A, E>(
    label: string,
    fn: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ) => {
    setBusy(true);
    const result = await fn();
    setBusy(false);
    const value = unwrapBotCommandResult(result, label);
    if (value !== null) {
      onSuccess?.(value);
    }
  };

  if (!activeBot && !activeRoom) return null;

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-border/70 bg-sidebar/40">
      {/* Tab strip */}
      <div className="flex items-center gap-1 border-b border-border/70 px-2.5 py-2">
        {activeBot ? (
          <>
            {(
              [
                { id: "events", label: gt("Events"), icon: BellIcon },
                { id: "threads", label: gt("Threads"), icon: ClockIcon },
                { id: "memory", label: gt("Memory"), icon: BrainIcon },
                { id: "settings", label: gt("Settings"), icon: SettingsIcon },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setBotTab(id)}
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                  botTab === id
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </>
        ) : (
          <>
            {(
              [
                { id: "channel", label: gt("Channel"), icon: SettingsIcon },
                { id: "events", label: gt("Events"), icon: BellIcon },
                { id: "threads", label: gt("Threads"), icon: ClockIcon },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setRoomTab(id)}
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                  roomTab === id
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </>
        )}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5">
        {/* BOT: EVENTS TAB */}
        {activeBot && botTab === "events" ? (
          <div className="space-y-4">
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3">
              <p className="text-xs font-semibold text-foreground">
                <T>Quick event presets</T>
              </p>
              <p className="text-2xs text-muted-foreground">
                <T>Bots stay reactive until you attach a timer, webhook, or MCP push listener.</T>
              </p>

              <div className="flex items-center gap-1.5 pt-1">
                <Input
                  type="number"
                  min={1}
                  max={1440}
                  value={heartbeatMinutes}
                  onChange={(e) => setHeartbeatMinutes(e.target.value)}
                  aria-label={gt("Heartbeat interval minutes")}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !canManageEvents}
                  onClick={() => {
                    const mins = Math.max(
                      1,
                      Math.min(1440, Math.round(Number(heartbeatMinutes) || 15)),
                    );
                    void runAction(
                      gt("Could not attach heartbeat"),
                      () =>
                        attachHeartbeatPreset({
                          environmentId,
                          input: { botId: activeBot.id, everyMinutes: mins },
                        }),
                      () => {
                        toastManager.add(
                          stackedThreadToast({
                            type: "success",
                            title: gt("Attached {minutes}m heartbeat event", { minutes: mins }),
                          }),
                        );
                      },
                    );
                  }}
                >
                  <HeartPulseIcon className="mr-1 size-3" />
                  <T>Add heartbeat</T>
                </Button>
              </div>

              <div className="flex items-center gap-1.5">
                <Input
                  type="time"
                  value={dreamTime}
                  onChange={(e) => setDreamTime(e.target.value)}
                  aria-label={gt("Daily dreaming time")}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !canManageEvents}
                  onClick={() =>
                    void runAction(
                      gt("Could not attach daily dreaming"),
                      () =>
                        attachDreamingPreset({
                          environmentId,
                          input: { botId: activeBot.id, timeOfDay: dreamTime || "03:00" },
                        }),
                      () => {
                        toastManager.add(
                          stackedThreadToast({
                            type: "success",
                            title: gt("Attached daily dreaming event"),
                          }),
                        );
                      },
                    )
                  }
                >
                  <MoonIcon className="mr-1 size-3" />
                  <T>Add dreaming</T>
                </Button>
              </div>
            </div>

            {/* Event Sources */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-foreground">
                  <T>Event sources</T> ({scopedSources.length})
                </h3>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    void navigate({ to: "/settings/bots" });
                  }}
                >
                  <PlusIcon className="mr-1 size-3" />
                  <T>Manage all</T>
                </Button>
              </div>
              {scopedSources.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No event sources scoped to this bot yet.</T>
                </p>
              ) : (
                scopedSources.map((source) => (
                  <div
                    key={source.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{source.name}</p>
                      <p className="text-2xs text-muted-foreground">
                        {source.config.kind}
                        {source.nextFireAt ? ` · ${source.nextFireAt.slice(11, 16)}` : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || !canManageEvents}
                        aria-label={source.enabled ? gt("Pause source") : gt("Resume source")}
                        onClick={() =>
                          void runAction(gt("Could not update source"), () =>
                            setSourceEnabled({
                              environmentId,
                              input: { sourceId: source.id, enabled: !source.enabled },
                            }),
                          )
                        }
                      >
                        {source.enabled ? (
                          <PauseIcon className="size-3" />
                        ) : (
                          <PlayIcon className="size-3" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || !canManageEvents}
                        aria-label={gt("Delete source")}
                        onClick={() =>
                          void runAction(gt("Could not delete source"), () =>
                            deleteSource({ environmentId, input: { sourceId: source.id } }),
                          )
                        }
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Listeners */}
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Listeners</T> ({scopedListeners.length})
              </h3>
              {scopedListeners.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No listeners attached yet.</T>
                </p>
              ) : (
                scopedListeners.map((listener) => (
                  <div
                    key={listener.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{listener.name}</p>
                      <p className="truncate text-2xs text-muted-foreground">
                        {listener.eventTypePattern} → {listener.action.kind}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || !canManageEvents}
                        aria-label={listener.enabled ? gt("Pause listener") : gt("Resume listener")}
                        onClick={() =>
                          void runAction(gt("Could not update listener"), () =>
                            setListenerEnabled({
                              environmentId,
                              input: { listenerId: listener.id, enabled: !listener.enabled },
                            }),
                          )
                        }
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
                        size="icon-xs"
                        disabled={busy || !canManageEvents}
                        aria-label={gt("Delete listener")}
                        onClick={() =>
                          void runAction(gt("Could not delete listener"), () =>
                            deleteListener({ environmentId, input: { listenerId: listener.id } }),
                          )
                        }
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Queued Inbox & Upcoming */}
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Queued inbox</T> ({inboxEvents.length})
              </h3>
              {inboxEvents.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>Inbox is clear.</T>
                </p>
              ) : (
                inboxEvents.slice(0, 8).map((ev) => (
                  <div
                    key={ev.id}
                    className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs"
                  >
                    <p className="font-medium text-foreground">{ev.title}</p>
                    <p className="text-2xs text-muted-foreground">
                      {ev.urgency} · {ev.source}
                    </p>
                  </div>
                ))
              )}
            </div>

            {scopedUpcoming.length > 0 ? (
              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold text-foreground">
                  <T>Upcoming scheduled events</T> ({scopedUpcoming.length})
                </h3>
                {scopedUpcoming.slice(0, 6).map((ev) => (
                  <div
                    key={ev.id}
                    className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs"
                  >
                    <p className="truncate font-medium text-foreground">{ev.title}</p>
                    <p className="text-2xs text-muted-foreground">
                      {ev.eventType} · {ev.deliverAt}
                    </p>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* BOT OR ROOM: THREADS TAB */}
        {(activeBot && botTab === "threads") || (activeRoom && roomTab === "threads") ? (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-foreground">
              <T>Owned worker threads</T> ({ownedThreadEntries.length})
            </h3>
            {ownedThreadEntries.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No worker threads assigned yet.</T>
              </p>
            ) : (
              ownedThreadEntries.map(({ threadId, lifetime }) => {
                const display = formatBotLifetimeDisplay(lifetime, nowMs, m);
                return (
                  <div
                    key={threadId}
                    className="space-y-1.5 rounded-lg border border-border/60 bg-background/60 p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: { environmentId, threadId },
                          });
                        }}
                        className="flex min-w-0 items-center gap-1 truncate font-medium text-foreground hover:underline"
                      >
                        <span className="truncate">{threadTitles.get(threadId) ?? threadId}</span>
                        <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                      </button>
                      {display ? (
                        <span
                          className={cn(
                            "shrink-0 rounded border px-1.5 py-0 text-3xs",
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
                    {lifetime && !lifetime.settledAt ? (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy || !canExtendLifetime}
                          onClick={() =>
                            void runAction(gt("Could not extend lifetime"), () =>
                              extendLifetime({
                                environmentId,
                                input: { threadId, additionalMinutes: 30 },
                              }),
                            )
                          }
                        >
                          <T>+30m lifetime</T>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        ) : null}

        {/* BOT: MEMORY TAB */}
        {activeBot && botTab === "memory" ? (
          <BotMemoryEditor
            key={`${activeBot.id}:${activeBot.memory.updatedAt ?? "init"}`}
            bot={activeBot}
            busy={busy}
            canEdit={canManageMemory}
            onDreamNow={() =>
              void runAction(
                gt("Could not run memory dreaming"),
                () =>
                  reflectBotNow({
                    environmentId,
                    input: { botId: activeBot.id },
                  }),
                (res) => {
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: gt("Folded {count} episodes into memory", {
                        count: res.foldedThreadCount,
                      }),
                    }),
                  );
                },
              )
            }
            onSave={(patch) =>
              void runAction(
                gt("Could not save memory"),
                () =>
                  updateBotMemory({
                    environmentId,
                    input: {
                      botId: activeBot.id,
                      patch,
                    },
                  }),
                () => {
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: gt("Memory saved"),
                    }),
                  );
                },
              )
            }
          />
        ) : null}

        {/* BOT: SETTINGS TAB */}
        {activeBot && botTab === "settings" ? (
          <BotForm
            key={activeBot.id}
            environmentId={environmentId}
            bot={activeBot}
            categories={categories}
            {...(onBotDeleted ? { onDeleted: onBotDeleted } : {})}
          />
        ) : null}

        {/* ROOM: CHANNEL TAB */}
        {activeRoom && roomTab === "channel" ? (
          <RoomForm
            key={activeRoom.id}
            environmentId={environmentId}
            room={activeRoom}
            bots={bots}
            categories={categories}
            {...(onRoomDeleted ? { onDeleted: onRoomDeleted } : {})}
          />
        ) : null}

        {/* ROOM: EVENTS TAB */}
        {activeRoom && roomTab === "events" ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-foreground">
                <T>
                  Events for #<Var>{activeRoom.slug}</Var>
                </T>
              </h3>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  void navigate({ to: "/settings/bots" });
                }}
              >
                <T>Configure events</T>
              </Button>
            </div>
            {scopedSources.length === 0 && scopedListeners.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  No event sources or listeners scoped to this channel yet. Configure channel
                  webhooks or timers in Bots & Events settings.
                </T>
              </p>
            ) : (
              <div className="space-y-2">
                {scopedSources.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-lg border border-border/60 bg-background/60 p-2 text-xs"
                  >
                    <p className="font-medium text-foreground">{s.name}</p>
                    <p className="text-2xs text-muted-foreground">{s.config.kind}</p>
                  </div>
                ))}
                {scopedListeners.map((l) => (
                  <div
                    key={l.id}
                    className="rounded-lg border border-border/60 bg-background/60 p-2 text-xs"
                  >
                    <p className="font-medium text-foreground">{l.name}</p>
                    <p className="text-2xs text-muted-foreground">
                      {l.eventTypePattern} → {l.action.kind}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
