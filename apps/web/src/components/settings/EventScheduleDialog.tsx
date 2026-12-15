import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotId,
  BotRoom,
  BotRoomId,
  EnvironmentId,
  EventListenerAction,
  EventUrgency,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  StreamEvent,
  StreamEventId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_EVENT_URGENCY, allowedOneShotActionKindsForScope } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { unwrapBotCommandResult } from "../bots/bots.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { EventUrgencySelect } from "../EventUrgencyBadge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useAtomCommand } from "../../state/use-atom-command";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useProjects, useThreadShells } from "../../state/entities";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import type { EnvironmentPresentation } from "../../state/environments";

const FALSE_ATOM = Atom.make(false);
const EMPTY_PROVIDERS_ATOM = Atom.make(EMPTY_SERVER_PROVIDERS);

const DEFAULT_SCHEDULE_OFFSET_MS = 15 * 60_000;
const DEFAULT_EVENT_TYPE = "timer.scheduled";

type ActionKind = "none" | "bot_inbox" | "spawn_thread" | "thread_wake" | "thread_interrupt";

function toDateTimeLocalValue(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultDeliverAtLocal(): string {
  return toDateTimeLocalValue(new Date(Date.now() + DEFAULT_SCHEDULE_OFFSET_MS).toISOString());
}

function localValueToIso(value: string): string | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** What "Schedule again" carries from an event that already fired or is still pending. */
export interface EventScheduleCopy {
  readonly eventId?: StreamEventId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly eventType: string;
  readonly title: string;
  readonly urgency: EventUrgency;
  readonly scopeKind: "global" | "bot" | "channel" | "thread";
  readonly scopeId: string | null;
  readonly scopeEnvironmentId?: EnvironmentId | null | undefined;
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  readonly oneShotAction?: EventListenerAction | null | undefined;
}

/**
 * Emits or schedules a one-shot Stream Event. `copyFrom` prefills a fired event so a one-off
 * event can be scheduled again without retyping it.
 */
export function EventScheduleDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly botEntries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly bots: ReadonlyArray<Bot>;
  }>;
  readonly roomEntries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly rooms: ReadonlyArray<BotRoom>;
  }>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly showMachine: boolean;
  readonly copyFrom?: EventScheduleCopy | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const allThreads = useThreadShells();
  const emitEvent = useAtomCommand(serverEnvironment.emitEvent);
  const [busy, setBusy] = useState(false);

  const initialEnvironmentId = props.copyFrom?.environmentId ?? props.activeEnvironmentId;
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(initialEnvironmentId);
  const [scopeKind, setScopeKind] = useState<"global" | "bot" | "channel" | "thread">(
    props.copyFrom?.scopeKind ?? "global",
  );
  const [botId, setBotId] = useState<BotId | null>(
    props.copyFrom?.scopeKind === "bot" ? ((props.copyFrom.scopeId ?? null) as BotId | null) : null,
  );
  const [roomId, setRoomId] = useState<BotRoomId | null>(
    props.copyFrom?.scopeKind === "channel"
      ? ((props.copyFrom.scopeId ?? null) as BotRoomId | null)
      : null,
  );
  const [threadId, setThreadId] = useState<ThreadId | null>(
    props.copyFrom?.scopeKind === "thread"
      ? ((props.copyFrom.scopeId ?? null) as ThreadId | null)
      : null,
  );
  const [deliverAt, setDeliverAt] = useState(defaultDeliverAtLocal);
  const [urgency, setUrgency] = useState<EventUrgency>(
    props.copyFrom?.urgency ?? DEFAULT_EVENT_URGENCY,
  );
  const [eventType, setEventType] = useState(props.copyFrom?.eventType ?? DEFAULT_EVENT_TYPE);
  const [title, setTitle] = useState(props.copyFrom?.title ?? "");
  const [payload, setPayload] = useState(
    props.copyFrom?.payload && Object.keys(props.copyFrom.payload).length > 0
      ? JSON.stringify(props.copyFrom.payload, null, 2)
      : "",
  );
  const copiedAction = props.copyFrom?.oneShotAction ?? null;
  const initialActionKind: ActionKind =
    copiedAction?.kind === "bot_inbox"
      ? "bot_inbox"
      : copiedAction?.kind === "spawn_thread"
        ? "spawn_thread"
        : copiedAction?.kind === "thread_wake"
          ? "thread_wake"
          : copiedAction?.kind === "thread_interrupt"
            ? "thread_interrupt"
            : "none";
  const [actionKind, setActionKind] = useState<ActionKind>(initialActionKind);
  const [actionBotId, setActionBotId] = useState<BotId | null>(
    copiedAction?.kind === "bot_inbox"
      ? copiedAction.botId
      : (props.botEntries.find((entry) => entry.environmentId === initialEnvironmentId)?.bots[0]
          ?.id ?? null),
  );
  const [promptTemplate, setPromptTemplate] = useState(
    copiedAction?.kind === "spawn_thread"
      ? copiedAction.promptTemplate
      : copiedAction?.kind === "thread_wake"
        ? (copiedAction.promptTemplate ?? "")
        : "",
  );
  const [wakeFreshContext, setWakeFreshContext] = useState(
    copiedAction?.kind === "thread_wake" && copiedAction.freshContext === true,
  );
  const [interruptReason, setInterruptReason] = useState(
    copiedAction?.kind === "thread_interrupt" ? (copiedAction.reason ?? "") : "",
  );
  const [projectId, setProjectId] = useState<string>(
    copiedAction?.kind === "spawn_thread" ? (copiedAction.projectId ?? "") : "",
  );
  const [spawnRuntimeMode, setSpawnRuntimeMode] = useState<RuntimeMode>(
    copiedAction?.kind === "spawn_thread" ? (copiedAction.runtimeMode ?? "auto") : "auto",
  );
  const [spawnModelSelection, setSpawnModelSelection] = useState<ModelSelection | null>(
    copiedAction?.kind === "spawn_thread" ? (copiedAction.modelSelection ?? null) : null,
  );

  const canEmit = useAtomValue(
    environmentId ? serverEnvironment.emitEvent.permissionAtom(environmentId) : FALSE_ATOM,
  );
  const providers =
    useAtomValue(
      environmentId ? serverEnvironment.providersValueAtom(environmentId) : EMPTY_PROVIDERS_ATOM,
    ) ?? EMPTY_SERVER_PROVIDERS;
  const envSettings = useEnvironmentSettings(environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, envSettings, null);
  const environmentBots =
    props.botEntries.find((entry) => entry.environmentId === environmentId)?.bots ?? [];
  const environmentRooms =
    props.roomEntries.find((entry) => entry.environmentId === environmentId)?.rooms ?? [];
  const environmentThreads = allThreads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.archivedAt == null &&
        thread.deletedAt == null,
    )
    .slice(0, 40);
  const environmentProjects = projects.filter((project) => project.environmentId === environmentId);
  const selectedProjectDefaultModel =
    environmentProjects.find((project) => project.id === projectId)?.defaultModelSelection ?? null;
  const firstAvailableModel: ModelSelection | null = (() => {
    const entry =
      instanceEntries.find((candidate) => candidate.enabled && candidate.models.length > 0) ??
      instanceEntries.find((candidate) => candidate.models.length > 0);
    const firstModel = entry?.models[0];
    return entry && firstModel ? { instanceId: entry.instanceId, model: firstModel.slug } : null;
  })();
  const effectiveSpawnModelSelection: ModelSelection | null =
    spawnModelSelection ?? selectedProjectDefaultModel ?? firstAvailableModel;
  const effectiveActionThreadId: ThreadId | null =
    scopeKind === "thread"
      ? threadId
      : copiedAction?.kind === "thread_wake" || copiedAction?.kind === "thread_interrupt"
        ? copiedAction.threadId
        : null;
  const deliverAtIso = localValueToIso(deliverAt);
  const scopeValid =
    scopeKind === "global" ||
    (scopeKind === "bot" && botId !== null) ||
    (scopeKind === "channel" && roomId !== null) ||
    (scopeKind === "thread" && threadId !== null);
  const allowedActionKinds = allowedOneShotActionKindsForScope(scopeKind);
  const effectiveActionKind: ActionKind =
    actionKind === "none" || allowedActionKinds.includes(actionKind) ? actionKind : "none";
  const effectiveActionBotId: BotId | null = scopeKind === "bot" ? botId : actionBotId;
  const actionValid =
    effectiveActionKind === "none" ||
    (effectiveActionKind === "bot_inbox" && effectiveActionBotId !== null) ||
    (effectiveActionKind === "spawn_thread" &&
      promptTemplate.trim().length > 0 &&
      effectiveSpawnModelSelection !== null) ||
    ((effectiveActionKind === "thread_wake" || effectiveActionKind === "thread_interrupt") &&
      effectiveActionThreadId !== null);
  let parsedPayload: Record<string, unknown> = {};
  let payloadError = false;
  if (payload.trim()) {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedPayload = parsed as Record<string, unknown>;
      } else {
        payloadError = true;
      }
    } catch {
      payloadError = true;
    }
  }

  const canSubmit =
    canEmit &&
    !busy &&
    !payloadError &&
    environmentId !== null &&
    deliverAtIso !== null &&
    scopeValid &&
    actionValid &&
    eventType.trim().length > 0;

  const submit = () => {
    if (!canSubmit || !environmentId || deliverAtIso === null) return;
    const scope =
      scopeKind === "bot" && botId
        ? { kind: "bot" as const, botId }
        : scopeKind === "channel" && roomId
          ? { kind: "channel" as const, roomId }
          : scopeKind === "thread" && threadId
            ? {
                kind: "thread" as const,
                threadId,
                ...(props.copyFrom?.scopeEnvironmentId &&
                threadId === props.copyFrom.scopeId &&
                environmentId === initialEnvironmentId
                  ? { environmentId: props.copyFrom.scopeEnvironmentId }
                  : {}),
              }
            : { kind: "global" as const };
    const spawnTargetEnvironmentId =
      copiedAction?.kind === "spawn_thread" &&
      copiedAction.environmentId !== undefined &&
      environmentId === initialEnvironmentId
        ? copiedAction.environmentId
        : environmentId;
    const spawnTitle =
      title.trim() || (copiedAction?.kind === "spawn_thread" ? copiedAction.title : undefined);
    const oneShotAction: EventListenerAction | null =
      effectiveActionKind === "bot_inbox" && effectiveActionBotId
        ? copiedAction?.kind === "bot_inbox"
          ? {
              ...copiedAction,
              kind: "bot_inbox" as const,
              botId: effectiveActionBotId,
            }
          : { kind: "bot_inbox" as const, botId: effectiveActionBotId }
        : effectiveActionKind === "spawn_thread" && effectiveSpawnModelSelection !== null
          ? {
              kind: "spawn_thread" as const,
              ...(spawnTargetEnvironmentId ? { environmentId: spawnTargetEnvironmentId } : {}),
              ...(projectId ? { projectId: projectId as ProjectId } : {}),
              promptTemplate: promptTemplate.trim(),
              modelSelection: effectiveSpawnModelSelection,
              runtimeMode: spawnRuntimeMode,
              ...(copiedAction?.kind === "spawn_thread" &&
              copiedAction.workspaceStrategy !== undefined
                ? { workspaceStrategy: copiedAction.workspaceStrategy }
                : {}),
              ...(copiedAction?.kind === "spawn_thread" &&
              copiedAction.interactionMode !== undefined
                ? { interactionMode: copiedAction.interactionMode }
                : {}),
              ...(spawnTitle ? { title: spawnTitle } : {}),
            }
          : effectiveActionKind === "thread_wake" && effectiveActionThreadId !== null
            ? {
                kind: "thread_wake" as const,
                threadId: effectiveActionThreadId,
                ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
                ...(wakeFreshContext ? { freshContext: true } : {}),
              }
            : effectiveActionKind === "thread_interrupt" && effectiveActionThreadId !== null
              ? {
                  kind: "thread_interrupt" as const,
                  threadId: effectiveActionThreadId,
                  ...(interruptReason.trim() ? { reason: interruptReason.trim() } : {}),
                }
              : null;
    const copyFromEventId =
      props.copyFrom?.eventId && environmentId === props.copyFrom.environmentId
        ? props.copyFrom.eventId
        : undefined;
    setBusy(true);
    void emitEvent({
      environmentId,
      input: {
        ...(copyFromEventId ? { copyFromEventId } : {}),
        eventType: eventType.trim(),
        scope,
        urgency,
        ...(title.trim() ? { title: title.trim() } : {}),
        payload: parsedPayload,
        deliverAt: deliverAtIso,
        // Always send explicit `null` when "Notify existing listeners only" is selected so
        // cloning never silently inherits a hidden one-shot action the UI says will not run.
        oneShotAction,
      },
    })
      .then((result) => {
        const emitted = unwrapBotCommandResult(result, gt("Could not schedule event"), m);
        if (emitted === null) return;
        toastManager.add(stackedThreadToast({ type: "success", title: gt("Event scheduled") }));
        props.onOpenChange(false);
      })
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {props.copyFrom ? <T>Schedule this event again</T> : <T>Schedule event</T>}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {props.environmentIds.length > 1 ? (
              <div className="space-y-1">
                <Label>
                  <T>Machine</T>
                </Label>
                <Select
                  value={environmentId ?? ""}
                  onValueChange={(value) => {
                    if (!value) return;
                    const nextEnv = value as EnvironmentId;
                    setEnvironmentId(nextEnv);
                    setBotId(null);
                    setRoomId(null);
                    setThreadId(null);
                    setActionBotId(
                      props.botEntries.find((entry) => entry.environmentId === nextEnv)?.bots[0]
                        ?.id ?? null,
                    );
                    setProjectId("");
                    setSpawnModelSelection(null);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {environmentId
                        ? (() => {
                            const environment = props.environments.find(
                              (entry) => entry.environmentId === environmentId,
                            );
                            return environment
                              ? settingsScopeEnvironmentLabel(environment, props.environments)
                              : environmentId;
                          })()
                        : ""}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {props.environmentIds.map((id) => {
                      const environment = props.environments.find(
                        (entry) => entry.environmentId === id,
                      );
                      return (
                        <SelectItem key={id} value={id}>
                          {environment
                            ? settingsScopeEnvironmentLabel(environment, props.environments)
                            : id}
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>
                  <T>Scope</T>
                </Label>
                <Select
                  value={scopeKind}
                  onValueChange={(value) => {
                    if (
                      value === "global" ||
                      value === "bot" ||
                      value === "channel" ||
                      value === "thread"
                    ) {
                      setScopeKind(value);
                      if (value === "thread") {
                        if (actionKind === "bot_inbox" || actionKind === "spawn_thread") {
                          setActionKind("thread_wake");
                        }
                      } else if (
                        actionKind === "thread_wake" ||
                        actionKind === "thread_interrupt"
                      ) {
                        setActionKind("none");
                      }
                    }
                  }}
                >
                  <SelectTrigger aria-label={gt("Event scope")}>
                    <SelectValue>
                      {scopeKind === "bot" ? (
                        <T>Bot</T>
                      ) : scopeKind === "channel" ? (
                        <T>Channel</T>
                      ) : scopeKind === "thread" ? (
                        <T>Thread</T>
                      ) : (
                        <T>Global</T>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="global">
                      <T>Global</T>
                    </SelectItem>
                    <SelectItem value="bot">
                      <T>Bot</T>
                    </SelectItem>
                    <SelectItem value="channel">
                      <T>Channel</T>
                    </SelectItem>
                    <SelectItem value="thread">
                      <T>Thread</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              {scopeKind === "bot" ? (
                <div className="space-y-1">
                  <Label>
                    <T>Bot</T>
                  </Label>
                  <Select
                    value={botId ?? ""}
                    onValueChange={(value) => {
                      if (value) setBotId(value as BotId);
                    }}
                  >
                    <SelectTrigger aria-label={gt("Bot scope")}>
                      <SelectValue>
                        {botId
                          ? (environmentBots.find((bot) => bot.id === botId)?.name ??
                            gt("Pick a bot"))
                          : gt("Pick a bot")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {environmentBots.map((bot) => (
                        <SelectItem key={bot.id} value={bot.id}>
                          {bot.name} (@{bot.handle})
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : scopeKind === "channel" ? (
                <div className="space-y-1">
                  <Label>
                    <T>Channel</T>
                  </Label>
                  <Select
                    value={roomId ?? ""}
                    onValueChange={(value) => {
                      if (value) setRoomId(value as BotRoomId);
                    }}
                  >
                    <SelectTrigger aria-label={gt("Channel scope")}>
                      <SelectValue>
                        {roomId
                          ? `#${environmentRooms.find((room) => room.id === roomId)?.slug ?? ""}`
                          : gt("Pick a channel")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {environmentRooms.map((room) => (
                        <SelectItem key={room.id} value={room.id}>
                          #{room.slug}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : scopeKind === "thread" ? (
                <div className="space-y-1">
                  <Label>
                    <T>Thread</T>
                  </Label>
                  <Select
                    value={threadId ?? ""}
                    onValueChange={(value) => {
                      if (value) setThreadId(value as ThreadId);
                    }}
                  >
                    <SelectTrigger aria-label={gt("Thread scope")}>
                      <SelectValue>
                        {threadId
                          ? environmentThreads
                              .find((thread) => thread.id === threadId)
                              ?.title?.trim() || threadId.slice(0, 8)
                          : gt("Pick a thread")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {threadId && !environmentThreads.some((thread) => thread.id === threadId) ? (
                        <SelectItem value={threadId}>{threadId.slice(0, 8)}</SelectItem>
                      ) : null}
                      {environmentThreads.map((thread) => (
                        <SelectItem key={thread.id} value={thread.id}>
                          {thread.title.trim() || thread.id.slice(0, 8)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="event-deliver-at">
                  <T>Date and time</T>
                </Label>
                <Input
                  id="event-deliver-at"
                  type="datetime-local"
                  value={deliverAt}
                  onChange={(event) => setDeliverAt(event.target.value)}
                  required
                />
              </div>
              <div className="space-y-1">
                <Label>
                  <T>Urgency</T>
                </Label>
                <EventUrgencySelect
                  value={urgency}
                  onValueChange={(value) => setUrgency(value ?? DEFAULT_EVENT_URGENCY)}
                  ariaLabel={gt("Event urgency")}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="event-type">
                  <T>Event type</T>
                </Label>
                <Input
                  id="event-type"
                  value={eventType}
                  onChange={(event) => setEventType(event.target.value)}
                  placeholder={DEFAULT_EVENT_TYPE}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="event-title">
                  <T>Title</T>
                </Label>
                <Input
                  id="event-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={gt("Optional summary")}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="event-payload">
                <T>Payload (JSON, optional)</T>
              </Label>
              <Textarea
                id="event-payload"
                value={payload}
                onChange={(event) => setPayload(event.target.value)}
                rows={3}
                size="sm"
                aria-invalid={payloadError ? true : undefined}
                placeholder={gt("JSON object")}
              />
              {payloadError ? (
                <p className="text-2xs text-destructive">
                  <T>Payload must be a JSON object.</T>
                </p>
              ) : null}
            </div>

            <div className="space-y-1">
              <Label>
                <T>When it fires</T>
              </Label>
              <Select
                value={effectiveActionKind}
                onValueChange={(value) => {
                  if (
                    value === "none" ||
                    value === "bot_inbox" ||
                    value === "spawn_thread" ||
                    value === "thread_wake" ||
                    value === "thread_interrupt"
                  ) {
                    setActionKind(value);
                  }
                }}
              >
                <SelectTrigger aria-label={gt("One-shot action")}>
                  <SelectValue>
                    {effectiveActionKind === "bot_inbox" ? (
                      <T>Deliver to bot inbox</T>
                    ) : effectiveActionKind === "spawn_thread" ? (
                      <T>Spawn a thread</T>
                    ) : effectiveActionKind === "thread_wake" ? (
                      <T>Wake bound thread</T>
                    ) : effectiveActionKind === "thread_interrupt" ? (
                      <T>Interrupt bound thread</T>
                    ) : (
                      <T>Notify existing listeners only</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="none">
                    <T>Notify existing listeners only</T>
                  </SelectItem>
                  {scopeKind !== "thread" && allowedActionKinds.includes("bot_inbox") ? (
                    <SelectItem value="bot_inbox">
                      <T>Deliver to bot inbox</T>
                    </SelectItem>
                  ) : null}
                  {allowedActionKinds.includes("spawn_thread") ? (
                    <SelectItem value="spawn_thread">
                      <T>Spawn a thread</T>
                    </SelectItem>
                  ) : null}
                  {(scopeKind === "thread" || effectiveActionThreadId !== null) &&
                  allowedActionKinds.includes("thread_wake") ? (
                    <>
                      <SelectItem value="thread_wake">
                        <T>Wake bound thread</T>
                      </SelectItem>
                      <SelectItem value="thread_interrupt">
                        <T>Interrupt bound thread</T>
                      </SelectItem>
                    </>
                  ) : null}
                </SelectPopup>
              </Select>
            </div>

            {effectiveActionKind === "bot_inbox" && scopeKind !== "bot" ? (
              <div className="space-y-1">
                <Label>
                  <T>Bot</T>
                </Label>
                <Select
                  value={effectiveActionBotId ?? ""}
                  onValueChange={(value) => {
                    if (value) setActionBotId(value as BotId);
                  }}
                >
                  <SelectTrigger aria-label={gt("Target bot")}>
                    <SelectValue>
                      {effectiveActionBotId
                        ? (environmentBots.find((bot) => bot.id === effectiveActionBotId)?.name ??
                          gt("Pick a bot"))
                        : gt("Pick a bot")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {environmentBots.map((bot) => (
                      <SelectItem key={bot.id} value={bot.id}>
                        {bot.name} (@{bot.handle})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : effectiveActionKind === "spawn_thread" ? (
              <>
                <div className="space-y-1">
                  <Label>
                    <T>Project</T>
                  </Label>
                  <Select
                    value={projectId}
                    onValueChange={(value) => {
                      if (value !== null) setProjectId(value);
                    }}
                  >
                    <SelectTrigger aria-label={gt("Thread project")}>
                      <SelectValue>
                        {projectId
                          ? (environmentProjects.find((project) => project.id === projectId)
                              ?.title ?? gt("Any project"))
                          : gt("Any project")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {environmentProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>
                    <T>Runtime mode</T>
                  </Label>
                  <Select
                    value={spawnRuntimeMode}
                    onValueChange={(value) => {
                      if (
                        value === "auto" ||
                        value === "full-access" ||
                        value === "auto-accept-edits" ||
                        value === "approval-required"
                      ) {
                        setSpawnRuntimeMode(value);
                      }
                    }}
                  >
                    <SelectTrigger aria-label={gt("Thread runtime mode")}>
                      <SelectValue>
                        {spawnRuntimeMode === "full-access" ? (
                          <T>Full access</T>
                        ) : spawnRuntimeMode === "auto-accept-edits" ? (
                          <T>Auto-accept edits</T>
                        ) : spawnRuntimeMode === "approval-required" ? (
                          <T>Approval required</T>
                        ) : (
                          <T>Auto</T>
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="auto">
                        <T>Auto</T>
                      </SelectItem>
                      <SelectItem value="auto-accept-edits">
                        <T>Auto-accept edits</T>
                      </SelectItem>
                      <SelectItem value="approval-required">
                        <T>Approval required</T>
                      </SelectItem>
                      <SelectItem value="full-access">
                        <T>Full access</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label>
                      <T>Model</T>
                    </Label>
                    {environmentId && effectiveSpawnModelSelection ? (
                      <ProviderModelPicker
                        environmentId={environmentId}
                        disabled={busy}
                        activeInstanceId={effectiveSpawnModelSelection.instanceId}
                        model={effectiveSpawnModelSelection.model}
                        lockedProvider={null}
                        instanceEntries={instanceEntries}
                        modelOptionsByInstance={getCustomModelOptionsByInstance(
                          envSettings,
                          providers,
                          effectiveSpawnModelSelection.instanceId,
                          effectiveSpawnModelSelection.model,
                        )}
                        isComposerOwned={false}
                        compact
                        onInstanceModelChange={(instanceId, model) =>
                          setSpawnModelSelection({ instanceId, model })
                        }
                      />
                    ) : null}
                  </div>
                  {effectiveSpawnModelSelection === null ? (
                    <p className="text-2xs text-destructive">
                      <T>Configure a provider model on this machine before scheduling a thread.</T>
                    </p>
                  ) : null}
                </div>
                <div className="space-y-1">
                  <Label htmlFor="event-spawn-prompt">
                    <T>Prompt</T>
                  </Label>
                  <Textarea
                    id="event-spawn-prompt"
                    value={promptTemplate}
                    onChange={(event) => setPromptTemplate(event.target.value)}
                    rows={3}
                    size="sm"
                    placeholder={gt("What should the new thread do?")}
                  />
                </div>
              </>
            ) : effectiveActionKind === "thread_wake" ? (
              <div className="space-y-2">
                <div className="space-y-1">
                  <Label htmlFor="event-wake-prompt">
                    <T>Wake prompt</T>
                  </Label>
                  <Textarea
                    id="event-wake-prompt"
                    value={promptTemplate}
                    onChange={(event) => setPromptTemplate(event.target.value)}
                    rows={3}
                    size="sm"
                    placeholder={gt("Message to send when the thread wakes")}
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={wakeFreshContext}
                    onChange={(event) => setWakeFreshContext(event.target.checked)}
                    className="size-3.5 rounded border-border"
                  />
                  <span>
                    <T>Start a fresh session on wake</T>
                  </span>
                </label>
              </div>
            ) : effectiveActionKind === "thread_interrupt" ? (
              <div className="space-y-1">
                <Label htmlFor="event-interrupt-reason">
                  <T>Reason (optional)</T>
                </Label>
                <Input
                  id="event-interrupt-reason"
                  value={interruptReason}
                  onChange={(event) => setInterruptReason(event.target.value)}
                  placeholder={gt("Why should the thread stop?")}
                />
              </div>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => props.onOpenChange(false)}
              >
                <T>Cancel</T>
              </Button>
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {props.copyFrom ? <T>Schedule again</T> : <T>Schedule event</T>}
              </Button>
            </DialogFooter>
          </form>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** Edits a still-pending event: when it fires, how important it is, and what it says. */
export function EventEditDialog(props: {
  readonly event: StreamEvent | null;
  readonly environmentId: EnvironmentId | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const editEvent = useAtomCommand(serverEnvironment.editEvent);
  const [deliverAt, setDeliverAt] = useState(
    props.event ? toDateTimeLocalValue(props.event.deliverAt) : "",
  );
  const [urgency, setUrgency] = useState<EventUrgency>(
    props.event?.urgency ?? DEFAULT_EVENT_URGENCY,
  );
  const [title, setTitle] = useState(props.event?.title ?? "");
  const [payload, setPayload] = useState(
    props.event && Object.keys(props.event.payload).length > 0
      ? JSON.stringify(props.event.payload, null, 2)
      : "",
  );
  const [busy, setBusy] = useState(false);
  const eventId: StreamEventId | null = props.event?.id ?? null;
  const canEdit = useAtomValue(
    props.environmentId
      ? serverEnvironment.editEvent.permissionAtom(props.environmentId)
      : FALSE_ATOM,
  );

  const parsed = ((): { readonly payload: Record<string, unknown>; readonly valid: boolean } => {
    if (!payload.trim()) return { payload: {}, valid: true };
    try {
      const value: unknown = JSON.parse(payload);
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? { payload: value as Record<string, unknown>, valid: true }
        : { payload: {}, valid: false };
    } catch {
      return { payload: {}, valid: false };
    }
  })();

  return (
    <Dialog
      open={props.event !== null}
      onOpenChange={(open) => {
        if (!open) {
          setDeliverAt(props.event ? toDateTimeLocalValue(props.event.deliverAt) : "");
          setUrgency(props.event?.urgency ?? DEFAULT_EVENT_URGENCY);
          setTitle(props.event?.title ?? "");
          setPayload("");
          props.onClose();
        }
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Edit event</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const iso = localValueToIso(deliverAt);
              if (eventId === null || props.environmentId === null || iso === null) return;
              setBusy(true);
              void editEvent({
                environmentId: props.environmentId,
                input: {
                  eventId,
                  deliverAt: iso,
                  urgency,
                  title: title.trim(),
                  ...(parsed.valid ? { payload: parsed.payload } : {}),
                },
              })
                .then((result) => {
                  if (unwrapBotCommandResult(result, gt("Could not edit event"), m) === null)
                    return;
                  toastManager.add(
                    stackedThreadToast({ type: "success", title: gt("Event updated") }),
                  );
                  props.onClose();
                })
                .finally(() => setBusy(false));
            }}
          >
            <div className="space-y-1">
              <Label htmlFor="event-edit-when">
                <T>Date and time</T>
              </Label>
              <Input
                id="event-edit-when"
                type="datetime-local"
                value={deliverAt}
                onChange={(event) => setDeliverAt(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>
                <T>Urgency</T>
              </Label>
              <EventUrgencySelect
                value={urgency}
                onValueChange={(value) => setUrgency(value ?? DEFAULT_EVENT_URGENCY)}
                ariaLabel={gt("Event urgency")}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="event-edit-title">
                <T>Title</T>
              </Label>
              <Input
                id="event-edit-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="event-edit-payload">
                <T>Payload (JSON)</T>
              </Label>
              <Textarea
                id="event-edit-payload"
                value={payload}
                onChange={(event) => setPayload(event.target.value)}
                rows={3}
                size="sm"
                aria-invalid={!parsed.valid ? true : undefined}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={props.onClose}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" size="sm" disabled={busy || !canEdit || !parsed.valid}>
                <T>Save event</T>
              </Button>
            </DialogFooter>
          </form>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
