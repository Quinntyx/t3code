import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotNotificationUrgency,
  BotRoomId,
  EnvironmentId,
  EventScope,
  EventSourceConfig,
  EventSourceId,
  EventSourceScope,
  ScheduledTaskId,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  CopyIcon,
  ExternalLinkIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotForm } from "../bots/BotForm";
import { botAccentClasses, unwrapBotCommandResult } from "../bots/bots.logic";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type NewSourceKind = "timer_interval" | "timer_fixed_time" | "webhook" | "mcp_push";

const DEFAULT_SOURCE_EVENT_TYPES: Readonly<Record<NewSourceKind, string>> = {
  timer_interval: "timer.heartbeat",
  timer_fixed_time: "timer.daily",
  webhook: "webhook.received",
  mcp_push: "",
};

const BUILTIN_DEFAULT_EVENT_TYPES = new Set<string>(Object.values(DEFAULT_SOURCE_EVENT_TYPES));

function resolveAbsoluteWebhookUrl(url: string, environmentHttpBaseUrl: string | null): string {
  if (!url.startsWith("/")) return url;
  if (environmentHttpBaseUrl) {
    return `${environmentHttpBaseUrl.replace(/\/+$/, "")}${url}`;
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${url}`;
  }
  return url;
}
const FALSE_PERMISSION_ATOM = Atom.make(false);

export function BotsSettingsPanel(target: {
  readonly environmentId?: EnvironmentId;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment = environment ?? connectedEnvironments[0] ?? null;
  const activeEnvironmentId = target.environmentId ?? activeEnvironment?.environmentId ?? null;
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(activeEnvironmentId);
  const { bots, categories, rooms } = useEnvironmentBots(activeEnvironmentId);
  const { sources, listeners, upcomingEvents } = useEnvironmentEvents(activeEnvironmentId);

  const [editingBot, setEditingBot] = useState<{ readonly bot: Bot | null } | null>(null);
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [listenerDialogOpen, setListenerDialogOpen] = useState(false);
  const [revealedWebhookUrls, setRevealedWebhookUrls] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [busy, setBusy] = useState(false);

  // New Event Source form state
  const [sourceName, setSourceName] = useState("");
  const [sourceKind, setSourceKind] = useState<NewSourceKind>("timer_interval");
  const [sourceIntervalMinutes, setSourceIntervalMinutes] = useState("15");
  const [sourceTimeOfDay, setSourceTimeOfDay] = useState("09:00");
  const [sourceEventType, setSourceEventType] = useState("timer.heartbeat");
  const [sourceWebhookSecret, setSourceWebhookSecret] = useState("");
  const [sourceMcpServerId, setSourceMcpServerId] = useState("");
  const [sourceMcpMethod, setSourceMcpMethod] = useState("notifications/*");
  const [sourceScopeValue, setSourceScopeValue] = useState<string>("__global__");

  // New Event Listener form state
  const [listenerName, setListenerName] = useState("");
  const [listenerBotId, setListenerBotId] = useState<string>("");
  const [listenerScopeValue, setListenerScopeValue] = useState<string>("__global__");
  const [listenerSourceId, setListenerSourceId] = useState<string>("__any__");
  const [listenerPattern, setListenerPattern] = useState("*");
  const [listenerFilterField, setListenerFilterField] = useState("");
  const [listenerFilterEquals, setListenerFilterEquals] = useState("");
  const [listenerUrgency, setListenerUrgency] = useState<BotNotificationUrgency>("when_idle");
  const [listenerActionKind, setListenerActionKind] = useState<"bot_inbox" | "bot_dream">(
    "bot_inbox",
  );

  const upsertSource = useAtomCommand(serverEnvironment.upsertEventSource);
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled);
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource);
  const rotateWebhook = useAtomCommand(serverEnvironment.rotateEventSourceWebhookToken);
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled);
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener);
  const canManageBots = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertBot.permissionAtom(activeEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const canManageEvents = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertEventSource.permissionAtom(activeEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );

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

  const handleCreateSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeEnvironmentId || !sourceName.trim()) return;
    const scope: EventSourceScope =
      sourceScopeValue === "__global__"
        ? { kind: "global" }
        : sourceScopeValue.startsWith("room:")
          ? { kind: "channel", roomId: sourceScopeValue.slice("room:".length) as BotRoomId }
          : { kind: "bot", botId: sourceScopeValue as BotId };
    const trimmedSecret = sourceWebhookSecret.trim();
    let config: EventSourceConfig;
    if (sourceKind === "timer_interval") {
      const mins = Math.max(1, Math.min(10080, Math.round(Number(sourceIntervalMinutes) || 15)));
      config = {
        kind: "timer_interval",
        everyMs: mins * 60_000,
        eventType: sourceEventType.trim() || "timer.tick",
      };
    } else if (sourceKind === "timer_fixed_time") {
      config = {
        kind: "timer_fixed_time",
        timeOfDay: sourceTimeOfDay || "09:00",
        eventType: sourceEventType.trim() || "timer.daily",
      };
    } else if (sourceKind === "webhook") {
      config = {
        kind: "webhook",
        eventType: sourceEventType.trim() || "webhook.received",
        ...(trimmedSecret
          ? {
              signature: {
                header: "x-hub-signature-256",
                prefix: "sha256=",
                encoding: "hex" as const,
              },
            }
          : {}),
      };
    } else {
      config = {
        kind: "mcp_push",
        ...(sourceMcpServerId.trim() ? { serverId: sourceMcpServerId.trim() } : {}),
        methodPattern: sourceMcpMethod.trim() || "notifications/*",
      };
    }

    await runAction(
      gt("Could not create event source"),
      () =>
        upsertSource({
          environmentId: activeEnvironmentId,
          input: {
            name: sourceName.trim(),
            scope,
            config,
            ...(sourceKind === "webhook" && trimmedSecret
              ? { webhookSigningSecret: trimmedSecret }
              : {}),
          },
        }),
      (created) => {
        if (created.webhookUrl) {
          const url = resolveAbsoluteWebhookUrl(created.webhookUrl, environmentHttpBaseUrl);
          setRevealedWebhookUrls((prev) => ({ ...prev, [created.source.id]: url }));
          void navigator.clipboard?.writeText(url);
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt("Webhook source created and URL copied"),
            }),
          );
        }
        setSourceName("");
        setSourceWebhookSecret("");
        setSourceDialogOpen(false);
      },
    );
  };

  const handleCreateListener = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetBotId = (listenerBotId || bots[0]?.id) as BotId | undefined;
    if (!activeEnvironmentId || !targetBotId || !listenerName.trim()) return;
    const listenerScope: EventScope =
      listenerScopeValue === "__bot__"
        ? { kind: "bot", botId: targetBotId }
        : listenerScopeValue.startsWith("room:")
          ? { kind: "channel", roomId: listenerScopeValue.slice("room:".length) as BotRoomId }
          : { kind: "global" };
    const filters =
      listenerFilterField.trim().length > 0 && listenerFilterEquals.trim().length > 0
        ? [{ fieldPath: listenerFilterField.trim(), equals: listenerFilterEquals.trim() }]
        : [];
    const targetRoomId = listenerScope.kind === "channel" ? listenerScope.roomId : undefined;
    await runAction(
      gt("Could not create listener"),
      () =>
        upsertListener({
          environmentId: activeEnvironmentId,
          input: {
            name: listenerName.trim(),
            owner: { kind: "bot", botId: targetBotId },
            scope: listenerScope,
            sourceId: listenerSourceId !== "__any__" ? (listenerSourceId as EventSourceId) : null,
            eventTypePattern: listenerPattern.trim() || "*",
            filters,
            action:
              listenerActionKind === "bot_dream"
                ? { kind: "bot_dream", botId: targetBotId }
                : {
                    kind: "bot_inbox",
                    botId: targetBotId,
                    urgency: listenerUrgency,
                    ...(targetRoomId ? { roomId: targetRoomId } : {}),
                  },
          },
        }),
      () => {
        setListenerName("");
        setListenerFilterField("");
        setListenerFilterEquals("");
        setListenerDialogOpen(false);
      },
    );
  };

  return (
    <SettingsPageContainer>
      {/* Bots Overview */}
      <SettingsSection
        {...setting("bots")}
        title={gt("Bots")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                void navigate({ to: "/bots" });
              }}
            >
              <ExternalLinkIcon className="mr-1 size-3" />
              <T>Open Bots view</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!activeEnvironmentId || !canManageBots}
              onClick={() => setEditingBot({ bot: null })}
            >
              <PlusIcon className="size-3" />
              <T>New bot</T>
            </Button>
          </div>
        }
      >
        {bots.length === 0 ? (
          <SettingsRow
            title={gt("No bots yet")}
            description={gt(
              "Create reactive bots with persistent memory, multi-bot channels, and event-driven triggers.",
            )}
          >
            <Button
              size="xs"
              disabled={!activeEnvironmentId || !canManageBots}
              onClick={() => setEditingBot({ bot: null })}
            >
              <BotIcon className="mr-1.5 size-3.5" />
              <T>Create bot</T>
            </Button>
          </SettingsRow>
        ) : (
          bots.map((bot) => {
            const accent = botAccentClasses(bot.accentColor);
            return (
              <SettingsRow
                key={bot.id}
                title={
                  <span className="flex items-center gap-2">
                    <span className={cn("size-2 rounded-full", accent.dot)} />
                    <span>{bot.avatarEmoji ?? "🤖"}</span>
                    <span>{bot.name}</span>
                    <span className="text-xs text-muted-foreground">@{bot.handle}</span>
                  </span>
                }
                description={
                  bot.description ||
                  `${bot.modelSelection.model} · ${
                    bot.hasActiveHeartbeat ? gt("Heartbeat active") : gt("Reactive")
                  }`
                }
              >
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void navigate({
                        to: "/bots",
                        search: {
                          botId: bot.id,
                          ...(activeEnvironmentId ? { environmentId: activeEnvironmentId } : {}),
                        },
                      });
                    }}
                  >
                    <T>Open chat</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canManageBots}
                    onClick={() => setEditingBot({ bot })}
                    aria-label={gt("Edit {name}", { name: bot.name })}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                </div>
              </SettingsRow>
            );
          })
        )}

        {rooms.length > 0 ? (
          <SettingsRow
            title={gt("Channels")}
            description={gt("{count} active rooms configured in the Bots workspace", {
              count: rooms.length,
            })}
          >
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({ to: "/bots" });
              }}
            >
              <T>Open channels</T>
            </Button>
          </SettingsRow>
        ) : null}
      </SettingsSection>

      {/* Unified Event Bus: Sources */}
      <SettingsSection
        {...setting("event-sources")}
        title={gt("Event sources")}
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!activeEnvironmentId || !canManageEvents}
            onClick={() => setSourceDialogOpen(true)}
          >
            <PlusIcon className="size-3" />
            <T>New source</T>
          </Button>
        }
      >
        {sources.length === 0 ? (
          <SettingsRow
            title={gt("No event sources configured")}
            description={gt(
              "Recurring timers (heartbeats, daily dreaming), webhooks, and external MCP push notifications emit immutable events into the scoped Event Stream.",
            )}
          />
        ) : (
          sources.map((source) => {
            const copyableWebhookUrl = source.webhookUrl ?? revealedWebhookUrls[source.id] ?? null;
            return (
              <SettingsRow
                key={source.id}
                title={
                  <span className="flex items-center gap-1.5">
                    {source.config.kind === "webhook" ? <WebhookIcon className="size-3.5" /> : null}
                    <span>{source.name}</span>
                  </span>
                }
                description={`${source.config.kind} · ${source.scope.kind}${
                  source.nextFireAt ? ` · next ${source.nextFireAt}` : ""
                }`}
              >
                <div className="flex items-center gap-1">
                  {copyableWebhookUrl ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard?.writeText(
                          resolveAbsoluteWebhookUrl(copyableWebhookUrl, environmentHttpBaseUrl),
                        );
                        toastManager.add(
                          stackedThreadToast({
                            type: "success",
                            title: gt("Webhook URL copied"),
                          }),
                        );
                      }}
                    >
                      <CopyIcon className="mr-1 size-3" />
                      <T>Copy URL</T>
                    </Button>
                  ) : null}
                  {source.config.kind === "webhook" ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy || !activeEnvironmentId || !canManageEvents}
                      aria-label={gt("Rotate webhook token")}
                      onClick={() =>
                        activeEnvironmentId &&
                        void runAction(
                          gt("Could not rotate token"),
                          () =>
                            rotateWebhook({
                              environmentId: activeEnvironmentId,
                              input: { sourceId: source.id },
                            }),
                          (res) => {
                            if (res.webhookUrl) {
                              const url = resolveAbsoluteWebhookUrl(
                                res.webhookUrl,
                                environmentHttpBaseUrl,
                              );
                              setRevealedWebhookUrls((prev) => ({
                                ...prev,
                                [res.source.id]: url,
                              }));
                              void navigator.clipboard?.writeText(url);
                            }
                            toastManager.add(
                              stackedThreadToast({
                                type: "success",
                                title: gt("Webhook token rotated and copied"),
                              }),
                            );
                          },
                        )
                      }
                    >
                      <RefreshCwIcon className="size-3" />
                    </Button>
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy || !activeEnvironmentId || !canManageEvents}
                    aria-label={source.enabled ? gt("Pause source") : gt("Resume source")}
                    onClick={() =>
                      activeEnvironmentId &&
                      void runAction(gt("Could not toggle source"), () =>
                        setSourceEnabled({
                          environmentId: activeEnvironmentId,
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
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy || !activeEnvironmentId || !canManageEvents}
                    aria-label={gt("Delete source")}
                    onClick={() =>
                      activeEnvironmentId &&
                      void runAction(gt("Could not delete source"), () =>
                        deleteSource({
                          environmentId: activeEnvironmentId,
                          input: { sourceId: source.id },
                        }),
                      )
                    }
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                </div>
              </SettingsRow>
            );
          })
        )}
      </SettingsSection>

      {/* Unified Event Bus: Listeners */}
      <SettingsSection
        {...setting("event-listeners")}
        title={gt("Event listeners")}
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!activeEnvironmentId || !canManageEvents || bots.length === 0}
            onClick={() => {
              setListenerBotId(bots[0]?.id ?? "");
              setListenerDialogOpen(true);
            }}
          >
            <PlusIcon className="size-3" />
            <T>New listener</T>
          </Button>
        }
      >
        {listeners.length === 0 ? (
          <SettingsRow
            title={gt("No listeners configured")}
            description={gt(
              "Listeners match scoped events by type pattern and JSON filters, then route them into a bot inbox, dreaming pass, or thread wake.",
            )}
          />
        ) : (
          listeners.map((listener) => (
            <SettingsRow
              key={listener.id}
              title={listener.name}
              description={`${listener.eventTypePattern} (${listener.scope.kind}) → ${listener.action.kind}`}
            >
              <div className="flex items-center gap-1">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={busy || !activeEnvironmentId || !canManageEvents}
                  aria-label={listener.enabled ? gt("Pause listener") : gt("Resume listener")}
                  onClick={() =>
                    activeEnvironmentId &&
                    void runAction(gt("Could not toggle listener"), () =>
                      setListenerEnabled({
                        environmentId: activeEnvironmentId,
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
                  size="icon-xs"
                  variant="ghost"
                  disabled={busy || !activeEnvironmentId || !canManageEvents}
                  aria-label={gt("Delete listener")}
                  onClick={() =>
                    activeEnvironmentId &&
                    void runAction(gt("Could not delete listener"), () =>
                      deleteListener({
                        environmentId: activeEnvironmentId,
                        input: { listenerId: listener.id },
                      }),
                    )
                  }
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </div>
            </SettingsRow>
          ))
        )}

        {upcomingEvents.length > 0 ? (
          <SettingsRow
            title={gt("Upcoming stream events")}
            description={gt("{count} pending one-shot or future events queued", {
              count: upcomingEvents.length,
            })}
          />
        ) : null}
      </SettingsSection>

      {/* Legacy Scheduled Tasks folded cleanly underneath */}
      <ScheduledTasksSettings {...target} />

      {/* Edit / Create Bot Dialog */}
      <Dialog
        open={editingBot !== null}
        onOpenChange={(open) => {
          if (!open) setEditingBot(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingBot?.bot ? <T>Edit bot</T> : <T>New bot</T>}</DialogTitle>
            <DialogDescription>
              <T>Configure this bot's identity, model selection, and worker defaults.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {activeEnvironmentId && editingBot !== null ? (
              <BotForm
                environmentId={activeEnvironmentId}
                bot={editingBot.bot}
                categories={categories}
                onSaved={() => setEditingBot(null)}
                onDeleted={() => setEditingBot(null)}
                onCancel={() => setEditingBot(null)}
              />
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      {/* New Event Source Dialog */}
      <Dialog open={sourceDialogOpen} onOpenChange={setSourceDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>New event source</T>
            </DialogTitle>
            <DialogDescription>
              <T>Create a recurring timer, webhook endpoint, or external MCP push source.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(e) => void handleCreateSource(e)} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="evtsrc-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="evtsrc-name"
                  value={sourceName}
                  onChange={(e) => setSourceName(e.target.value)}
                  placeholder={gt("15m Ops Heartbeat")}
                  required
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Kind</T>
                  </Label>
                  <Select
                    value={sourceKind}
                    onValueChange={(v) => {
                      if (v !== null) {
                        const nextKind = v as NewSourceKind;
                        setSourceKind(nextKind);
                        setSourceEventType((current) =>
                          current.trim() === "" || BUILTIN_DEFAULT_EVENT_TYPES.has(current.trim())
                            ? DEFAULT_SOURCE_EVENT_TYPES[nextKind]
                            : current,
                        );
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceKind === "timer_interval" ? (
                          <T>Interval timer</T>
                        ) : sourceKind === "timer_fixed_time" ? (
                          <T>Daily fixed time</T>
                        ) : sourceKind === "webhook" ? (
                          <T>Webhook</T>
                        ) : (
                          <T>External MCP push</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="timer_interval">
                        <T>Interval timer</T>
                      </SelectItem>
                      <SelectItem value="timer_fixed_time">
                        <T>Daily fixed time</T>
                      </SelectItem>
                      <SelectItem value="webhook">
                        <T>Webhook</T>
                      </SelectItem>
                      <SelectItem value="mcp_push">
                        <T>External MCP push</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>
                    <T>Scope</T>
                  </Label>
                  <Select
                    value={sourceScopeValue}
                    onValueChange={(v) => {
                      if (v !== null) setSourceScopeValue(v);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {sourceScopeValue === "__global__" ? (
                          <T>Global</T>
                        ) : sourceScopeValue.startsWith("room:") ? (
                          `#${rooms.find((r) => r.id === sourceScopeValue.slice("room:".length))?.slug ?? ""}`
                        ) : (
                          (() => {
                            const b = bots.find((bot) => bot.id === sourceScopeValue);
                            return b ? `${b.avatarEmoji ?? "🤖"} ${b.name}` : "";
                          })()
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__global__">
                        <T>Global</T>
                      </SelectItem>
                      {bots.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {b.avatarEmoji ?? "🤖"} {b.name}
                        </SelectItem>
                      ))}
                      {rooms.map((r) => (
                        <SelectItem key={r.id} value={`room:${r.id}`}>
                          #{r.slug}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {sourceKind === "webhook" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-webhook-secret">
                    <T>HMAC signing secret (optional)</T>
                  </Label>
                  <Input
                    id="evtsrc-webhook-secret"
                    type="password"
                    value={sourceWebhookSecret}
                    onChange={(e) => setSourceWebhookSecret(e.target.value)}
                    placeholder={gt("Verify x-hub-signature-256 (sha256=...)")}
                  />
                </div>
              ) : null}

              {sourceKind === "timer_interval" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-interval">
                    <T>Every N minutes</T>
                  </Label>
                  <Input
                    id="evtsrc-interval"
                    type="number"
                    min={1}
                    max={10080}
                    value={sourceIntervalMinutes}
                    onChange={(e) => setSourceIntervalMinutes(e.target.value)}
                  />
                </div>
              ) : null}

              {sourceKind === "timer_fixed_time" ? (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-time">
                    <T>Time of day</T>
                  </Label>
                  <Input
                    id="evtsrc-time"
                    type="time"
                    value={sourceTimeOfDay}
                    onChange={(e) => setSourceTimeOfDay(e.target.value)}
                  />
                </div>
              ) : null}

              {sourceKind === "mcp_push" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-mcp-server">
                      <T>MCP server ID (optional)</T>
                    </Label>
                    <Input
                      id="evtsrc-mcp-server"
                      value={sourceMcpServerId}
                      onChange={(e) => setSourceMcpServerId(e.target.value)}
                      placeholder={gt("Any server")}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="evtsrc-mcp-method">
                      <T>Method pattern</T>
                    </Label>
                    <Input
                      id="evtsrc-mcp-method"
                      value={sourceMcpMethod}
                      onChange={(e) => setSourceMcpMethod(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor="evtsrc-type">
                    <T>Emitted event type</T>
                  </Label>
                  <Input
                    id="evtsrc-type"
                    value={sourceEventType}
                    onChange={(e) => setSourceEventType(e.target.value)}
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setSourceDialogOpen(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busy || !canManageEvents || !sourceName.trim()}
                >
                  <T>Create source</T>
                </Button>
              </div>
            </form>
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      {/* New Event Listener Dialog */}
      <Dialog open={listenerDialogOpen} onOpenChange={setListenerDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>New event listener</T>
            </DialogTitle>
            <DialogDescription>
              <T>Subscribe a bot to matching events from the scoped Event Stream.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(e) => void handleCreateListener(e)} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="evtlst-name">
                  <T>Listener name</T>
                </Label>
                <Input
                  id="evtlst-name"
                  value={listenerName}
                  onChange={(e) => setListenerName(e.target.value)}
                  placeholder={gt("Route deploy webhooks to Ops Bot")}
                  required
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Target bot</T>
                  </Label>
                  <Select
                    value={listenerBotId}
                    onValueChange={(v) => {
                      if (v !== null) {
                        setListenerBotId(v);
                        if (listenerScopeValue === "__bot__") {
                          setListenerSourceId("__any__");
                        }
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {(() => {
                          const targetBot = bots.find(
                            (b) => b.id === (listenerBotId || bots[0]?.id),
                          );
                          return targetBot
                            ? `${targetBot.avatarEmoji ?? "🤖"} ${targetBot.name}`
                            : "";
                        })()}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {bots.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {b.avatarEmoji ?? "🤖"} {b.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="evtlst-pattern">
                    <T>Event type pattern</T>
                  </Label>
                  <Input
                    id="evtlst-pattern"
                    value={listenerPattern}
                    onChange={(e) => setListenerPattern(e.target.value)}
                    placeholder={gt("webhook.*")}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Scope</T>
                  </Label>
                  <Select
                    value={listenerScopeValue}
                    onValueChange={(v) => {
                      if (v !== null) {
                        setListenerScopeValue(v);
                        setListenerSourceId("__any__");
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {listenerScopeValue === "__global__" ? (
                          <T>Global</T>
                        ) : listenerScopeValue === "__bot__" ? (
                          <T>Target bot scope</T>
                        ) : (
                          `#${rooms.find((r) => r.id === listenerScopeValue.slice("room:".length))?.slug ?? ""}`
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__global__">
                        <T>Global</T>
                      </SelectItem>
                      <SelectItem value="__bot__">
                        <T>Target bot scope</T>
                      </SelectItem>
                      {rooms.map((r) => (
                        <SelectItem key={r.id} value={`room:${r.id}`}>
                          #{r.slug}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>
                    <T>Event source (optional)</T>
                  </Label>
                  <Select
                    value={listenerSourceId}
                    onValueChange={(v) => {
                      if (v !== null) setListenerSourceId(v);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {listenerSourceId === "__any__" ? (
                          <T>Any source</T>
                        ) : (
                          (sources.find((s) => s.id === listenerSourceId)?.name ?? (
                            <T>Any source</T>
                          ))
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__any__">
                        <T>Any source</T>
                      </SelectItem>
                      {sources
                        .filter((src) => {
                          if (listenerScopeValue === "__global__") {
                            return src.scope.kind === "global";
                          }
                          if (listenerScopeValue === "__bot__") {
                            const effectiveBotId = listenerBotId || bots[0]?.id || "";
                            return (
                              src.scope.kind === "bot" &&
                              effectiveBotId !== "" &&
                              src.scope.botId === effectiveBotId
                            );
                          }
                          if (listenerScopeValue.startsWith("room:")) {
                            const roomId = listenerScopeValue.slice("room:".length);
                            return src.scope.kind === "channel" && src.scope.roomId === roomId;
                          }
                          return false;
                        })
                        .map((src) => (
                          <SelectItem key={src.id} value={src.id}>
                            {src.name}
                          </SelectItem>
                        ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="evtlst-filter-field">
                    <T>Filter field path (optional)</T>
                  </Label>
                  <Input
                    id="evtlst-filter-field"
                    value={listenerFilterField}
                    onChange={(e) => setListenerFilterField(e.target.value)}
                    placeholder={gt("action")}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="evtlst-filter-equals">
                    <T>Filter equals (optional)</T>
                  </Label>
                  <Input
                    id="evtlst-filter-equals"
                    value={listenerFilterEquals}
                    onChange={(e) => setListenerFilterEquals(e.target.value)}
                    placeholder={gt("opened")}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Action</T>
                  </Label>
                  <Select
                    value={listenerActionKind}
                    onValueChange={(v) => {
                      if (v !== null) setListenerActionKind(v as "bot_inbox" | "bot_dream");
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {listenerActionKind === "bot_inbox" ? (
                          <T>Deliver to bot inbox</T>
                        ) : (
                          <T>Run memory dreaming</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="bot_inbox">
                        <T>Deliver to bot inbox</T>
                      </SelectItem>
                      <SelectItem value="bot_dream">
                        <T>Run memory dreaming</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                {listenerActionKind === "bot_inbox" ? (
                  <div className="space-y-1">
                    <Label>
                      <T>Urgency</T>
                    </Label>
                    <Select
                      value={listenerUrgency}
                      onValueChange={(v) => {
                        if (v !== null) setListenerUrgency(v as BotNotificationUrgency);
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue>
                          {listenerUrgency === "silent" ? (
                            <T>Silent (queue)</T>
                          ) : listenerUrgency === "when_idle" ? (
                            <T>Wake when idle</T>
                          ) : (
                            <T>Interrupt now</T>
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="silent">
                          <T>Silent (queue)</T>
                        </SelectItem>
                        <SelectItem value="when_idle">
                          <T>Wake when idle</T>
                        </SelectItem>
                        <SelectItem value="interrupt">
                          <T>Interrupt now</T>
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setListenerDialogOpen(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busy || !canManageEvents || !listenerName.trim()}
                >
                  <T>Create listener</T>
                </Button>
              </div>
            </form>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
