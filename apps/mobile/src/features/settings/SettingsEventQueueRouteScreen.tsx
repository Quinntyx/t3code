import {
  AuthOrchestrationOperateScope,
  BotId,
  BotRoomId,
  EnvironmentId,
  allowedOneShotActionKindsForScope,
  type EventEmitInput,
  type EventListener,
  type EventListenerAction,
  type EventScope,
  type EventUrgency,
  type ModelSelection,
  type StreamEvent,
  streamEventCapabilities,
  ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironmentQuery } from "../../state/query";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentServerConfig, useProjects, useThreadShells } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { m } from "../../i18n/messages";
import { eventModelOptions } from "../../lib/modelOptions";
import {
  formatCommandError,
  formatAbsoluteTime,
  formatEventTime,
  scopeLabel,
  UrgencyBadge,
} from "../bots/botsUi";
import {
  EventListenerControlsRow,
  confirmResumeListenerBacklog,
} from "../bots/EventListenerControlsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type ScopeFilter = "all" | "global" | "bot" | "channel" | "thread";
type OneShotKind = "none" | "bot_inbox" | "spawn_thread" | "thread_wake" | "thread_interrupt";

interface CloneEventDraft {
  readonly environmentId: EnvironmentId;
  readonly event: StreamEvent;
  readonly oneShotAction: EventListenerAction | null;
}

const URGENCIES: ReadonlyArray<EventUrgency> = [1, 2, 3, 4, 5];
const DELAY_PRESETS = [5, 15, 60] as const;
const RESCHEDULE_PRESETS = [5, 15, 60, 1440] as const;
const DEFAULT_EVENT_TYPE = "timer.scheduled";

export function SettingsEventQueueRouteScreen({
  route,
}: StaticScreenProps<SettingsEventQueueParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu();
  const [scheduling, setScheduling] = useState(false);
  const [cloneDraft, setCloneDraft] = useState<CloneEventDraft | null>(null);
  const initialEventId = route?.params?.eventId;
  const initialEnvironmentId = route?.params?.environmentId;
  const displayTargets =
    initialEnvironmentId && !selectedTargets.some((t) => t.environmentId === initialEnvironmentId)
      ? [
          ...availableTargets.filter((t) => t.environmentId === initialEnvironmentId),
          ...selectedTargets,
        ]
      : selectedTargets;
  const operableEnvironments = useEnvironmentsWithScope(
    displayTargets,
    AuthOrchestrationOperateScope,
  );

  return (
    <SettingsScreen
      title={gt("Event Queue")}
      actions={[
        {
          accessibilityLabel: gt("Schedule event"),
          icon: "plus",
          disabled: operableEnvironments.size === 0,
          onPress: () => {
            setCloneDraft(null);
            setScheduling(true);
          },
        },
      ]}
      menus={[environmentMenu]}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {displayTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt("Connect an environment to see its event stream.")
              : gt("No environments match these filters. Change the filter above.")}
          </Text>
        ) : (
          displayTargets.map((environment) => (
            <EnvironmentEvents
              key={environment.environmentId}
              environment={environment}
              initialEventId={
                initialEventId &&
                (!initialEnvironmentId || initialEnvironmentId === environment.environmentId)
                  ? initialEventId
                  : undefined
              }
              onCloneEvent={(draft) => setCloneDraft(draft)}
            />
          ))
        )}
      </ScrollView>
      {scheduling || cloneDraft ? (
        <ScheduleEventSheet
          key={cloneDraft ? `copy:${cloneDraft.environmentId}:${cloneDraft.event.id}` : "new"}
          environments={displayTargets}
          copyFrom={cloneDraft}
          onClose={() => {
            setScheduling(false);
            setCloneDraft(null);
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}

function EnvironmentEvents(props: {
  readonly environment: SettingsTarget;
  readonly initialEventId?: string | undefined;
  readonly onCloneEvent: (draft: CloneEventDraft) => void;
}) {
  const gt = useGT();
  const environmentId = props.environment.environmentId;
  const events = useEnvironmentQuery(serverEnvironment.eventsLive({ environmentId, input: {} }));
  const bots = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [openEvent, setOpenEvent] = useState<StreamEvent | null>(null);
  const [creatingListener, setCreatingListener] = useState(false);
  const [dismissedInitialEventId, setDismissedInitialEventId] = useState<string | null>(null);

  const all = events.data?.upcomingEvents ?? [];
  const recent = events.data?.recentEvents ?? [];
  const focusedEvent =
    props.initialEventId && dismissedInitialEventId !== props.initialEventId
      ? (all.find((event) => event.id === props.initialEventId) ??
        recent.find((event) => event.id === props.initialEventId) ??
        null)
      : null;
  const activeEvent = openEvent ?? focusedEvent;
  const visible = all
    .filter((event) => scope === "all" || event.scope.kind === scope)
    .sort((left, right) => left.deliverAt.localeCompare(right.deliverAt));
  const botList = bots.data?.bots ?? [];
  const roomList = bots.data?.rooms ?? [];
  const botName = (botId: string) => botList.find((bot) => bot.id === botId)?.name;
  const roomName = (roomId: string) => roomList.find((room) => room.id === roomId)?.name;
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "event queue listener toggle",
    reportFailure: false,
  });
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "event queue listener delete",
    reportFailure: false,
  });
  const canOperateEvents = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const visibleListeners = (events.data?.listeners ?? []).filter(
    (listener) => scope === "all" || listener.scope.kind === scope,
  );
  const toggleListener = (listener: EventListener, enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const applyToggle = (discardBuffered?: boolean) => {
      void setListenerEnabled({
        environmentId,
        input: {
          listenerId: listener.id,
          enabled,
          ...(discardBuffered ? { discardBuffered: true } : {}),
        },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not update listener"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
        }
      });
    };
    if (
      enabled &&
      !listener.enabled &&
      ((listener.bufferedCount ?? 0) > 0 || listener.sourceEnvironmentId !== undefined)
    ) {
      confirmResumeListenerBacklog({
        bufferedCount: listener.bufferedCount ?? 0,
        isRemote: listener.sourceEnvironmentId !== undefined,
        onDeliver: () => applyToggle(false),
        onDiscard: () => applyToggle(true),
      });
      return;
    }
    applyToggle();
  };
  const removeListener = (listener: EventListener) => {
    Dialog.confirm({
      title: gt("Delete listener"),
      message: gt("Delete {name}?", { name: listener.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void deleteListener({
          environmentId,
          input: { listenerId: listener.id },
        }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not delete listener"),
              formatCommandError(result, m, gt("An error occurred.")),
            );
          }
        });
      },
    });
  };

  return (
    <SettingsSection
      title={props.environment.label}
      trailing={
        <Text className="text-sm text-foreground-muted">
          {all.filter((event) => event.status === "pending").length}
        </Text>
      }
    >
      <View className="px-4 pb-3 pt-3">
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View className="flex-row gap-2">
            {(
              [
                ["all", gt("All")],
                ["global", gt("Global")],
                ["bot", gt("Bots")],
                ["channel", gt("Channels")],
                ["thread", gt("Threads")],
              ] as ReadonlyArray<[ScopeFilter, string]>
            ).map(([value, label]) => (
              <Chip
                key={value}
                label={label}
                size="small"
                selected={scope === value}
                onPress={() => setScope(value)}
              />
            ))}
          </View>
        </ScrollView>
      </View>
      {events.error ? (
        <Text className="p-4 text-base text-danger-foreground">{events.error}</Text>
      ) : events.data === null ? (
        <Text className="p-4 text-base text-foreground-muted">
          <T>Loading events…</T>
        </Text>
      ) : visible.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt("Nothing scheduled")}
          detail={gt("Events from sources and listeners appear here.")}
        />
      ) : (
        visible.map((event) => (
          <ListRow
            key={event.id}
            label={event.title || event.eventType}
            description={`${event.status === "paused" ? `${gt("Paused")} · ` : ""}${event.eventType} · ${scopeLabel(event.scope, { botName, roomName })} · ${formatEventTime(event.deliverAt)}`}
            detail={`${event.urgency}`}
            onPress={() => setOpenEvent(event)}
          />
        ))
      )}
      <View className="border-t border-border px-4 pb-2 pt-3">
        <View className="mb-1 flex-row items-center justify-between gap-2">
          <Text className="text-xs font-medium uppercase tracking-wide text-foreground-muted">
            <T>Listeners</T>
          </Text>
          <Button
            label={gt("New global listener")}
            size="compact"
            disabled={!canOperateEvents}
            onPress={() => setCreatingListener(true)}
          />
        </View>
        {visibleListeners.length === 0 ? (
          <Text className="py-2 text-sm text-foreground-muted">
            <T>No listeners yet.</T>
          </Text>
        ) : (
          visibleListeners.map((listener) => {
            const parts: Array<string> = [
              listener.eventTypePattern,
              scopeLabel(listener.scope, { botName, roomName }),
            ];
            if (listener.pauseBehavior === "drop") parts.push(gt("Drop on pause"));
            if (listener.debounceMs && listener.debounceMs > 0) {
              parts.push(gt("Debounce {ms}ms", { ms: listener.debounceMs }));
            }
            if ((listener.bufferedCount ?? 0) > 0) {
              parts.push(gt("{count} buffered", { count: listener.bufferedCount ?? 0 }));
            }
            return (
              <EventListenerControlsRow
                key={listener.id}
                environmentId={environmentId}
                listener={listener}
                description={parts.join(" · ")}
                disabled={!canOperateEvents}
                onToggleEnabled={(enabled) => toggleListener(listener, enabled)}
                onDelete={() => removeListener(listener)}
              />
            );
          })
        )}
      </View>
      {creatingListener ? (
        <NewGlobalListenerSheet
          environmentId={environmentId}
          onClose={() => setCreatingListener(false)}
        />
      ) : null}
      {activeEvent ? (
        <EventActionsSheet
          environmentId={environmentId}
          event={activeEvent}
          onClose={() => {
            if (openEvent !== null) {
              setOpenEvent(null);
            } else if (props.initialEventId) {
              setDismissedInitialEventId(props.initialEventId);
            }
          }}
          onClone={() => {
            const pairedListener = (events.data?.listeners ?? []).find(
              (listener) =>
                listener.once &&
                listener.filters.some(
                  (filter) => filter.fieldPath === "eventId" && filter.equals === activeEvent.id,
                ),
            );
            const draft: CloneEventDraft = {
              environmentId,
              event: activeEvent,
              oneShotAction: pairedListener?.action ?? null,
            };
            if (openEvent !== null) {
              setOpenEvent(null);
            } else if (props.initialEventId) {
              setDismissedInitialEventId(props.initialEventId);
            }
            props.onCloneEvent(draft);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function EventActionsSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly event: StreamEvent;
  readonly onClose: () => void;
  readonly onClone: () => void;
}) {
  const gt = useGT();
  const { environmentId, event, onClose } = props;
  const canOperateEvents = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const eventCaps = streamEventCapabilities(event);
  const [editing, setEditing] = useState(false);
  const edit = useAtomCommand(serverEnvironment.editEvent, {
    label: "event edit",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelEvent, {
    label: "event cancel",
    reportFailure: false,
  });

  const handle = (run: () => Promise<AtomCommandResult<unknown, unknown>>, title: string) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    void run().then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(title, formatCommandError(result, m, gt("An error occurred.")));
        return;
      }
      onClose();
    });
  };

  return (
    <Sheet title={event.title || event.eventType} onClose={onClose}>
      <ScrollView className="flex-1" contentContainerClassName="gap-4 px-5 pb-10 pt-4">
        {editing ? (
          <EditEventForm
            environmentId={environmentId}
            event={event}
            onCancel={() => setEditing(false)}
            onSaved={onClose}
          />
        ) : (
          <>
            <View className="flex-row items-center justify-between gap-3">
              <UrgencyBadge urgency={event.urgency} />
              <Text className="text-sm text-foreground-muted">
                {formatAbsoluteTime(event.deliverAt)}
              </Text>
            </View>
            <Text className="text-base text-foreground-muted">
              {gt("Status")}: {event.status}
            </Text>
            {event.status === "pending" || event.status === "paused" ? (
              <>
                {eventCaps.canPullForward ? (
                  <ListActionRow
                    icon="arrow.up.right"
                    label={gt("Pull forward")}
                    description={gt("Deliver now instead of at the scheduled time.")}
                    disabled={!canOperateEvents}
                    onPress={() =>
                      handle(
                        () =>
                          edit({ environmentId, input: { eventId: event.id, pullForward: true } }),
                        gt("Could not pull forward"),
                      )
                    }
                  />
                ) : null}
                {eventCaps.canEdit ? (
                  <ListActionRow
                    icon="pencil"
                    label={gt("Edit / reschedule")}
                    description={gt("Change the title, urgency, payload, or delivery time.")}
                    disabled={!canOperateEvents}
                    onPress={() => setEditing(true)}
                  />
                ) : null}
                {eventCaps.canCancel ? (
                  <ListActionRow
                    icon="xmark"
                    tone="danger"
                    label={gt("Cancel event")}
                    disabled={!canOperateEvents}
                    onPress={() =>
                      handle(
                        () => cancel({ environmentId, input: { eventId: event.id } }),
                        gt("Could not cancel"),
                      )
                    }
                  />
                ) : null}
              </>
            ) : null}
            {event.status === "pending" && eventCaps.canEdit ? (
              <ListActionRow
                icon="pause"
                label={gt("Pause event")}
                description={gt("Hold this event so it does not fire until resumed.")}
                disabled={!canOperateEvents}
                onPress={() =>
                  handle(
                    () => edit({ environmentId, input: { eventId: event.id, paused: true } }),
                    gt("Could not pause event"),
                  )
                }
              />
            ) : null}
            {event.status === "paused" && eventCaps.canEdit ? (
              <ListActionRow
                icon="play"
                label={gt("Resume event")}
                description={gt("Return this event to the active queue.")}
                disabled={!canOperateEvents}
                onPress={() =>
                  handle(
                    () => edit({ environmentId, input: { eventId: event.id, paused: false } }),
                    gt("Could not resume event"),
                  )
                }
              />
            ) : null}
            <ListActionRow
              icon="doc.on.doc"
              label={gt("Clone / schedule again")}
              description={gt("Create a new one-shot event from this one.")}
              disabled={!canOperateEvents}
              onPress={props.onClone}
            />
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

function EditEventForm(props: {
  readonly environmentId: EnvironmentId;
  readonly event: StreamEvent;
  readonly onCancel: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { environmentId, event } = props;
  const [title, setTitle] = useState(event.title);
  const [urgency, setUrgency] = useState<EventUrgency>(event.urgency);
  const [deliverAt, setDeliverAt] = useState(event.deliverAt);
  const [payloadText, setPayloadText] = useState(() => payloadToText(event.payload));
  const [saving, setSaving] = useState(false);
  const edit = useAtomCommand(serverEnvironment.editEvent, {
    label: "event edit",
    reportFailure: false,
  });

  const save = () => {
    if (saving) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const at = Date.parse(deliverAt.trim());
    if (!Number.isFinite(at)) {
      Dialog.alert(
        gt("Check the delivery time"),
        gt("Use an ISO timestamp, like 2026-01-31T09:00:00Z."),
      );
      return;
    }
    const payload = parsePayload(payloadText);
    if (payload === null) {
      Dialog.alert(gt("Check the payload"), gt("The payload must be a JSON object."));
      return;
    }
    setSaving(true);
    void edit({
      environmentId,
      input: {
        eventId: event.id,
        title: title.trim(),
        urgency,
        deliverAt: new Date(at).toISOString(),
        payload,
      },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not save event"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
          return;
        }
        props.onSaved();
      })
      .finally(() => setSaving(false));
  };

  return (
    <>
      <FormField label={gt("Title")} value={title} onChangeText={setTitle} />
      <Field label={gt("Urgency")}>
        <View className="flex-row flex-wrap gap-2">
          {URGENCIES.map((value) => (
            <Chip
              key={value}
              label={`${value}`}
              selected={urgency === value}
              onPress={() => setUrgency(value)}
            />
          ))}
        </View>
      </Field>
      <Field label={gt("Deliver at")}>
        <View className="flex-row flex-wrap gap-2">
          {RESCHEDULE_PRESETS.map((minutes) => (
            <Chip
              key={minutes}
              label={
                minutes >= 60
                  ? gt("+{count}h", { count: minutes / 60 })
                  : gt("+{count}m", { count: minutes })
              }
              onPress={() => setDeliverAt(new Date(Date.now() + minutes * 60_000).toISOString())}
            />
          ))}
        </View>
        <FormField
          label={gt("ISO timestamp")}
          value={deliverAt}
          onChangeText={setDeliverAt}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>
      <FormField
        label={gt("Payload")}
        value={payloadText}
        onChangeText={setPayloadText}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="{}"
      />
      <View className="flex-row gap-2">
        <View className="flex-1">
          <Button label={gt("Cancel edit")} onPress={props.onCancel} />
        </View>
        <View className="flex-1">
          <Button label={gt("Save changes")} tone="primary" loading={saving} onPress={save} />
        </View>
      </View>
    </>
  );
}

function payloadToText(payload: Readonly<Record<string, unknown>>): string {
  return Object.keys(payload).length === 0 ? "" : JSON.stringify(payload, null, 2);
}

/** Accepts a JSON object, or plain text stored as the `message` key; null when invalid. */
function parsePayload(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith("{")) return { message: trimmed };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function oneShotKindOf(action: EventListenerAction | null): OneShotKind {
  if (action === null) return "none";
  switch (action.kind) {
    case "bot_inbox":
    case "spawn_thread":
    case "thread_wake":
    case "thread_interrupt":
      return action.kind;
    default:
      return "none";
  }
}

/** Copies a source payload, adding or removing its `message` key. */
function replacePayloadMessage(
  payload: Readonly<Record<string, unknown>>,
  message: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...payload };
  if (message) next.message = message;
  else delete next.message;
  return next;
}

function ScheduleEventSheet(props: {
  readonly environments: ReadonlyArray<SettingsTarget>;
  readonly copyFrom?: CloneEventDraft | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const copyFrom = props.copyFrom ?? null;
  const copyScope = copyFrom?.event.scope ?? null;
  const copyAction = copyFrom?.oneShotAction ?? null;
  const copyMessage = copyFrom?.event.payload.message;
  const initialMessage = typeof copyMessage === "string" ? copyMessage : "";
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(
    copyFrom?.environmentId ?? props.environments[0]?.environmentId ?? null,
  );
  const [scopeKind, setScopeKind] = useState<"global" | "bot" | "channel" | "thread">(
    copyScope?.kind ?? "global",
  );
  const [botId, setBotId] = useState<string | null>(
    copyScope?.kind === "bot" ? copyScope.botId : null,
  );
  const [roomId, setRoomId] = useState<string | null>(
    copyScope?.kind === "channel" ? copyScope.roomId : null,
  );
  const [threadId, setThreadId] = useState<string | null>(
    copyScope?.kind === "thread" ? copyScope.threadId : null,
  );
  const [threadScopeEnvironmentId, setThreadScopeEnvironmentId] = useState<EnvironmentId | null>(
    copyScope?.kind === "thread" ? (copyScope.environmentId ?? null) : null,
  );
  const [urgency, setUrgency] = useState<EventUrgency>(copyFrom?.event.urgency ?? 3);
  const [eventType, setEventType] = useState(copyFrom?.event.eventType ?? DEFAULT_EVENT_TYPE);
  const [title, setTitle] = useState(copyFrom?.event.title ?? "");
  const [message, setMessage] = useState(initialMessage);
  const [threadQuery, setThreadQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [spawnPrompt, setSpawnPrompt] = useState(
    copyAction?.kind === "spawn_thread" ? copyAction.promptTemplate : "",
  );
  const [delayMinutes, setDelayMinutes] = useState(15);
  const [customDelay, setCustomDelay] = useState(false);
  const [customDelayText, setCustomDelayText] = useState("90");
  const [oneShot, setOneShot] = useState<OneShotKind>(oneShotKindOf(copyAction));
  const [oneShotTouched, setOneShotTouched] = useState(false);
  const [wakePrompt, setWakePrompt] = useState(
    copyAction?.kind === "thread_wake" ? (copyAction.promptTemplate ?? "") : "",
  );
  const [wakeFreshContext, setWakeFreshContext] = useState(
    copyAction?.kind === "thread_wake" && copyAction.freshContext === true,
  );
  const [interruptReason, setInterruptReason] = useState(
    copyAction?.kind === "thread_interrupt" ? (copyAction.reason ?? "") : "",
  );
  const [actionBotId, setActionBotId] = useState<string | null>(
    copyAction?.kind === "bot_inbox" ? copyAction.botId : null,
  );
  const [projectId, setProjectId] = useState<string | null>(
    copyAction?.kind === "spawn_thread" ? (copyAction.projectId ?? null) : null,
  );
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(
    copyAction?.kind === "spawn_thread" ? (copyAction.modelSelection ?? null) : null,
  );
  const [saving, setSaving] = useState(false);

  const bots = useEnvironmentQuery(
    environmentId ? serverEnvironment.botsLive({ environmentId, input: {} }) : null,
  );
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const allProjects = useProjects();
  const allThreads = useThreadShells();
  const emit = useAtomCommand(serverEnvironment.emitEvent, {
    label: "event emit",
    reportFailure: false,
  });
  const botList = bots.data?.bots ?? [];
  const roomList = bots.data?.rooms ?? [];
  const projects =
    environmentId === null
      ? []
      : allProjects.filter(
          (project) => project.environmentId === environmentId && project.archivedAt == null,
        );
  const threadList =
    environmentId === null
      ? []
      : allThreads.filter(
          (thread) =>
            thread.environmentId === environmentId &&
            thread.archivedAt == null &&
            thread.deletedAt == null,
        );
  const activeProject = projects.find((project) => project.id === projectId) ?? projects[0] ?? null;
  const { modelOptions, effectiveModel } = eventModelOptions(
    serverConfig,
    activeProject?.id ?? null,
    activeProject?.defaultModelSelection ?? null,
    modelSelection,
  );
  const threadFilter = threadQuery.trim().toLowerCase();
  const filteredThreads =
    threadFilter === ""
      ? threadList
      : threadList.filter(
          (entry) =>
            (entry.title || "").toLowerCase().includes(threadFilter) ||
            entry.id.toLowerCase().includes(threadFilter),
        );
  const modelFilter = modelQuery.trim().toLowerCase();
  const filteredModels =
    modelFilter === ""
      ? modelOptions
      : modelOptions.filter(
          (option) =>
            option.label.toLowerCase().includes(modelFilter) ||
            option.selection.model.toLowerCase().includes(modelFilter),
        );

  const selectProject = (nextProjectId: string | null) => {
    setProjectId(nextProjectId);
    setModelSelection(null);
    setModelQuery("");
    setOneShotTouched(true);
  };

  const scope: EventScope | null =
    scopeKind === "global"
      ? { kind: "global" }
      : scopeKind === "bot" && botId
        ? { kind: "bot", botId: BotId.make(botId) }
        : scopeKind === "channel" && roomId
          ? { kind: "channel", roomId: BotRoomId.make(roomId) }
          : scopeKind === "thread" && threadId
            ? {
                kind: "thread",
                threadId: ThreadId.make(threadId),
                ...(threadScopeEnvironmentId ? { environmentId: threadScopeEnvironmentId } : {}),
              }
            : null;

  const sameCloneEnv = copyFrom !== null && environmentId === copyFrom.environmentId;
  const copyInbox = copyAction?.kind === "bot_inbox" ? copyAction : null;
  const copySpawn = copyAction?.kind === "spawn_thread" ? copyAction : null;
  const effectiveActionBotId = scopeKind === "bot" ? botId : actionBotId;
  const allowedActions = allowedOneShotActionKindsForScope(scopeKind);
  const effectiveOneShot: OneShotKind =
    oneShot === "none" || allowedActions.includes(oneShot) ? oneShot : "none";
  const oneShotAction: EventListenerAction | null =
    effectiveOneShot === "bot_inbox" && effectiveActionBotId
      ? {
          ...(sameCloneEnv ? copyInbox : {}),
          kind: "bot_inbox",
          botId: BotId.make(effectiveActionBotId),
          whenIdleMinUrgency:
            copyInbox && copyInbox.whenIdleMinUrgency !== undefined
              ? copyInbox.whenIdleMinUrgency
              : 3,
          interruptMinUrgency:
            copyInbox && copyInbox.interruptMinUrgency !== undefined
              ? copyInbox.interruptMinUrgency
              : 5,
        }
      : effectiveOneShot === "spawn_thread" && effectiveModel
        ? {
            ...(sameCloneEnv ? copySpawn : {}),
            kind: "spawn_thread",
            promptTemplate: spawnPrompt.trim() || message.trim() || title.trim(),
            runtimeMode: copySpawn?.runtimeMode ?? "auto",
            title: copySpawn?.title ?? (title.trim() || undefined),
            ...(activeProject ? { projectId: activeProject.id } : { projectId: undefined }),
            modelSelection: effectiveModel,
          }
        : scopeKind === "thread" && threadId && effectiveOneShot === "thread_wake"
          ? {
              kind: "thread_wake",
              threadId: ThreadId.make(threadId),
              ...(wakePrompt.trim() ? { promptTemplate: wakePrompt.trim() } : {}),
              ...(wakeFreshContext ? { freshContext: true } : {}),
            }
          : scopeKind === "thread" && threadId && effectiveOneShot === "thread_interrupt"
            ? {
                kind: "thread_interrupt",
                threadId: ThreadId.make(threadId),
                ...(interruptReason.trim() ? { reason: interruptReason.trim() } : {}),
              }
            : null;

  const oneShotOptions: ReadonlyArray<{ readonly value: OneShotKind; readonly label: string }> = [
    { value: "none", label: gt("None") },
    ...(allowedActions.includes("bot_inbox") && scopeKind !== "thread"
      ? [{ value: "bot_inbox" as const, label: gt("Bot inbox") }]
      : []),
    ...(allowedActions.includes("spawn_thread")
      ? [{ value: "spawn_thread" as const, label: gt("Spawn thread") }]
      : []),
    ...(scopeKind === "thread" && allowedActions.includes("thread_wake")
      ? [{ value: "thread_wake" as const, label: gt("Wake thread") }]
      : []),
    ...(scopeKind === "thread" && allowedActions.includes("thread_interrupt")
      ? [{ value: "thread_interrupt" as const, label: gt("Interrupt") }]
      : []),
  ];

  const validation: string | null =
    scope === null
      ? scopeKind === "thread"
        ? gt("Choose a thread for the scope.")
        : scopeKind === "bot"
          ? gt("Choose a bot for the scope.")
          : gt("Choose a channel for the scope.")
      : effectiveOneShot === "bot_inbox" && effectiveActionBotId === null
        ? gt("Choose a bot for the bot inbox action.")
        : effectiveOneShot === "spawn_thread" && effectiveModel === null
          ? gt("No model is available on this environment. Add a provider model in Settings first.")
          : effectiveOneShot === "spawn_thread" &&
              !spawnPrompt.trim() &&
              !message.trim() &&
              !title.trim()
            ? gt("Add a prompt for the new thread.")
            : customDelay && delayMinutes <= 0
              ? gt("Enter a positive number of minutes.")
              : null;

  const save = (deliverAtIso: string) => {
    if (saving || !environmentId) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (!title.trim()) {
      Dialog.alert(gt("Add a title"), gt("An event needs a title."));
      return;
    }
    if (scope === null || validation !== null) {
      Dialog.alert(gt("Check the schedule"), validation ?? gt("Choose a scope for this event."));
      return;
    }
    const cloneSource = copyFrom && environmentId === copyFrom.environmentId ? copyFrom : null;
    const trimmedMessage = message.trim();
    const payload =
      cloneSource === null
        ? trimmedMessage
          ? { message: trimmedMessage }
          : {}
        : trimmedMessage === initialMessage.trim()
          ? null
          : replacePayloadMessage(cloneSource.event.payload, trimmedMessage);
    const inheritUneditableAction =
      cloneSource !== null &&
      !oneShotTouched &&
      oneShot === "none" &&
      copyAction !== null &&
      copyAction.kind !== "bot_inbox" &&
      copyAction.kind !== "spawn_thread" &&
      copyAction.kind !== "thread_wake" &&
      copyAction.kind !== "thread_interrupt";
    const clearInheritedAction =
      cloneSource !== null && copyAction !== null && oneShot === "none" && !inheritUneditableAction;
    const input: EventEmitInput = {
      eventType: eventType.trim() || DEFAULT_EVENT_TYPE,
      scope,
      urgency,
      title: title.trim(),
      ...(cloneSource ? { copyFromEventId: cloneSource.event.id } : {}),
      ...(payload ? { payload } : {}),
      deliverAt: deliverAtIso,
      ...(inheritUneditableAction
        ? {}
        : oneShotAction !== null
          ? { oneShotAction }
          : clearInheritedAction
            ? { oneShotAction: null }
            : {}),
    };
    setSaving(true);
    void emit({ environmentId, input })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not schedule event"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
          return;
        }
        props.onClose();
      })
      .finally(() => setSaving(false));
  };

  return (
    <Sheet title={copyFrom ? gt("Schedule again") : gt("Schedule event")} onClose={props.onClose}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pb-10 pt-4"
      >
        {props.environments.length > 1 ? (
          <Field label={gt("Environment")}>
            <View className="flex-row flex-wrap gap-2">
              {props.environments.map((environment) => (
                <Chip
                  key={environment.environmentId}
                  label={environment.label}
                  selected={environmentId === environment.environmentId}
                  onPress={() => {
                    setEnvironmentId(environment.environmentId);
                    setOneShotTouched(true);
                    setBotId(null);
                    setRoomId(null);
                    setThreadId(null);
                    setThreadScopeEnvironmentId(null);
                    setActionBotId(null);
                    setProjectId(null);
                    setModelSelection(null);
                    setThreadQuery("");
                    setModelQuery("");
                  }}
                />
              ))}
            </View>
          </Field>
        ) : null}
        <Field label={gt("Scope")}>
          <SegmentedControl
            options={[
              { value: "global", label: gt("Global") },
              { value: "bot", label: gt("Bot") },
              { value: "channel", label: gt("Channel") },
              { value: "thread", label: gt("Thread") },
            ]}
            selected={scopeKind}
            onSelect={(value) => {
              setScopeKind(value);
              setOneShotTouched(true);
              if (value === "thread") {
                setOneShot((current) =>
                  current === "bot_inbox" || current === "spawn_thread" ? "thread_wake" : current,
                );
                return;
              }
              setOneShot((current) =>
                current === "thread_wake" || current === "thread_interrupt" ? "none" : current,
              );
            }}
          />
        </Field>
        {scopeKind === "thread" ? (
          <Field label={gt("Thread")}>
            {threadList.length > 6 ? (
              <AppTextInput
                value={threadQuery}
                onChangeText={setThreadQuery}
                placeholder={gt("Filter threads…")}
                autoCapitalize="none"
                autoCorrect={false}
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-base text-foreground"
              />
            ) : null}
            <View className="flex-row flex-wrap gap-2">
              {filteredThreads.map((entry) => (
                <Chip
                  key={entry.id}
                  label={entry.title.trim() || entry.id.slice(0, 8)}
                  selected={threadId === entry.id}
                  onPress={() => {
                    setThreadId(entry.id);
                    setThreadScopeEnvironmentId(null);
                    setOneShotTouched(true);
                  }}
                />
              ))}
            </View>
            {threadList.length === 0 ? (
              <Text className="px-1 text-sm text-foreground-muted">
                {gt("No active threads in this environment yet.")}
              </Text>
            ) : filteredThreads.length === 0 ? (
              <Text className="px-1 text-sm text-foreground-muted">
                {gt("No threads match your filter.")}
              </Text>
            ) : null}
          </Field>
        ) : null}
        {scopeKind === "bot" || scopeKind === "channel" ? (
          <Field label={scopeKind === "bot" ? gt("Bot") : gt("Channel")}>
            <View className="flex-row flex-wrap gap-2">
              {(scopeKind === "bot" ? botList : roomList).map((entry) => (
                <Chip
                  key={entry.id}
                  label={entry.name}
                  selected={(scopeKind === "bot" ? botId : roomId) === entry.id}
                  onPress={() => (scopeKind === "bot" ? setBotId(entry.id) : setRoomId(entry.id))}
                />
              ))}
            </View>
            {(scopeKind === "bot" ? botList : roomList).length === 0 ? (
              <Text className="px-1 text-sm text-foreground-muted">
                {scopeKind === "bot"
                  ? gt("No bots in this environment yet.")
                  : gt("No channels in this environment yet.")}
              </Text>
            ) : null}
          </Field>
        ) : null}
        <FormField
          label={gt("Event type")}
          value={eventType}
          onChangeText={setEventType}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={DEFAULT_EVENT_TYPE}
        />
        <FormField label={gt("Title")} value={title} onChangeText={setTitle} />
        <FormField label={gt("Message")} value={message} onChangeText={setMessage} multiline />
        <Field label={gt("Urgency")}>
          <View className="flex-row flex-wrap gap-2">
            {URGENCIES.map((value) => (
              <Chip
                key={value}
                label={`${value}`}
                selected={urgency === value}
                onPress={() => setUrgency(value)}
              />
            ))}
          </View>
        </Field>
        <Field label={gt("Deliver after")}>
          <View className="flex-row flex-wrap gap-2">
            {DELAY_PRESETS.map((minutes) => (
              <Chip
                key={minutes}
                label={gt("{count}m", { count: minutes })}
                selected={!customDelay && delayMinutes === minutes}
                onPress={() => {
                  setCustomDelay(false);
                  setDelayMinutes(minutes);
                }}
              />
            ))}
            <Chip
              label={gt("Custom")}
              selected={customDelay}
              onPress={() => {
                setCustomDelay(true);
                setCustomDelayText("90");
                setDelayMinutes(90);
              }}
            />
          </View>
          {customDelay ? (
            <FormField
              label={gt("Custom delay (minutes)")}
              value={customDelayText}
              onChangeText={(value) => {
                const digits = value.replace(/[^0-9]/g, "").slice(0, 6);
                setCustomDelayText(digits);
                setDelayMinutes(digits === "" ? 0 : Number(digits));
              }}
              keyboardType="number-pad"
              placeholder="90"
            />
          ) : null}
          <Text className="px-1 text-sm text-foreground-muted">
            {gt("Fires in {count} minutes", { count: delayMinutes })}
          </Text>
        </Field>
        <Field label={gt("One-shot action")}>
          <SegmentedControl
            options={oneShotOptions}
            selected={effectiveOneShot}
            onSelect={(value) => {
              setOneShot(value);
              setOneShotTouched(true);
            }}
          />
        </Field>
        {effectiveOneShot === "bot_inbox" && scopeKind !== "bot" ? (
          <Field label={gt("Deliver to bot")}>
            <View className="flex-row flex-wrap gap-2">
              {botList.map((entry) => (
                <Chip
                  key={entry.id}
                  label={entry.name}
                  selected={effectiveActionBotId === entry.id}
                  onPress={() => {
                    setActionBotId(entry.id);
                    setOneShotTouched(true);
                  }}
                />
              ))}
            </View>
            {botList.length === 0 ? (
              <Text className="px-1 text-sm text-foreground-muted">
                {gt("No bots in this environment yet.")}
              </Text>
            ) : null}
          </Field>
        ) : null}
        {effectiveOneShot === "spawn_thread" ? (
          <>
            <FormField
              label={gt("Prompt")}
              value={spawnPrompt}
              onChangeText={(value) => {
                setSpawnPrompt(value);
                setOneShotTouched(true);
              }}
              multiline
              placeholder={gt("What should the new thread do?")}
            />
            <Field label={gt("Project")}>
              <View className="flex-row flex-wrap gap-2">
                {projects.map((project) => (
                  <Chip
                    key={project.id}
                    label={project.title}
                    selected={activeProject?.id === project.id}
                    onPress={() => selectProject(project.id)}
                  />
                ))}
                {projects.length === 0 ? (
                  <Chip label={gt("Scratch")} selected onPress={() => selectProject(null)} />
                ) : null}
              </View>
              {projects.length === 0 ? (
                <Text className="px-1 text-sm text-foreground-muted">
                  {gt("No projects in this environment. The thread starts in a scratch workspace.")}
                </Text>
              ) : null}
            </Field>
            <Field label={gt("Model")}>
              {modelOptions.length > 6 ? (
                <AppTextInput
                  value={modelQuery}
                  onChangeText={setModelQuery}
                  placeholder={gt("Filter models…")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-base text-foreground"
                />
              ) : null}
              <View className="flex-row flex-wrap gap-2">
                {filteredModels.map((option) => (
                  <Chip
                    key={option.key}
                    label={option.label}
                    size="small"
                    selected={
                      effectiveModel?.instanceId === option.selection.instanceId &&
                      effectiveModel.model === option.selection.model
                    }
                    onPress={() => {
                      setModelSelection(option.selection);
                      setOneShotTouched(true);
                    }}
                  />
                ))}
              </View>
              {modelOptions.length === 0 ? (
                <Text className="px-1 text-sm text-danger-foreground">
                  {gt(
                    "No model is available on this environment. Add a provider model in Settings first.",
                  )}
                </Text>
              ) : filteredModels.length === 0 ? (
                <Text className="px-1 text-sm text-foreground-muted">
                  {gt("No models match your filter.")}
                </Text>
              ) : null}
            </Field>
          </>
        ) : null}
        {effectiveOneShot === "thread_wake" ? (
          <>
            <FormField
              label={gt("Wake prompt")}
              value={wakePrompt}
              onChangeText={(value) => {
                setWakePrompt(value);
                setOneShotTouched(true);
              }}
              multiline
              placeholder={gt("Message to send when the thread wakes")}
            />
            <Field label={gt("Session")}>
              <View className="flex-row flex-wrap gap-2">
                <Chip
                  label={gt("Start fresh session")}
                  selected={wakeFreshContext}
                  onPress={() => {
                    setWakeFreshContext((current) => !current);
                    setOneShotTouched(true);
                  }}
                />
              </View>
            </Field>
          </>
        ) : null}
        {effectiveOneShot === "thread_interrupt" ? (
          <FormField
            label={gt("Reason (optional)")}
            value={interruptReason}
            onChangeText={(value) => {
              setInterruptReason(value);
              setOneShotTouched(true);
            }}
            placeholder={gt("Why should the thread stop?")}
          />
        ) : null}
        {validation !== null ? (
          <Text className="px-1 text-sm text-danger-foreground">{validation}</Text>
        ) : null}
        <Button
          label={gt("Schedule event")}
          tone="primary"
          loading={saving}
          disabled={validation !== null}
          onPress={() =>
            void save(new Date(Date.now() + Math.max(delayMinutes, 0) * 60_000).toISOString())
          }
        />
      </ScrollView>
    </Sheet>
  );
}

function NewGlobalListenerSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const allProjects = useProjects();
  const serverConfig = useEnvironmentServerConfig(props.environmentId);
  const projects = allProjects.filter(
    (project) => project.environmentId === props.environmentId && project.archivedAt == null,
  );
  const [name, setName] = useState("");
  const [pattern, setPattern] = useState("schedule.*");
  const [projectId, setProjectId] = useState<string | null>(projects[0]?.id ?? null);
  const [promptTemplate, setPromptTemplate] = useState("");
  const [saving, setSaving] = useState(false);

  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener, {
    label: "new global listener",
    reportFailure: false,
  });

  const activeProject = projects.find((project) => project.id === projectId) ?? projects[0] ?? null;
  const { effectiveModel } = eventModelOptions(
    serverConfig,
    activeProject?.id ?? null,
    activeProject?.defaultModelSelection ?? null,
  );

  const trimmedName = name.trim();
  const trimmedPattern = pattern.trim();
  const validation = !trimmedName
    ? gt("Enter a listener name.")
    : !trimmedPattern
      ? gt("Enter an event type pattern.")
      : activeProject === null
        ? gt("Add a project on this environment first.")
        : null;

  const save = async () => {
    if (saving || validation !== null || activeProject === null) return;
    if (!readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)) return;
    setSaving(true);
    const result = await upsertListener({
      environmentId: props.environmentId,
      input: {
        name: trimmedName,
        enabled: true,
        once: false,
        owner: { kind: "global" },
        scope: { kind: "global" },
        sourceId: null,
        eventTypePattern: trimmedPattern,
        filters: [],
        action: {
          kind: "spawn_thread",
          projectId: activeProject.id,
          promptTemplate: promptTemplate.trim() || trimmedName,
          ...(effectiveModel !== null ? { modelSelection: effectiveModel } : {}),
        },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt("Could not create listener"),
        formatCommandError(result, m, gt("An error occurred.")),
      );
      return;
    }
    props.onClose();
  };

  return (
    <Sheet onClose={props.onClose} title={gt("New global listener")}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="max-h-[82vh]"
        contentContainerClassName="gap-4 px-5 pb-6 pt-2"
      >
        <FormField
          label={gt("Name")}
          value={name}
          onChangeText={setName}
          placeholder={gt("Nightly checks")}
        />
        <FormField
          label={gt("Event type pattern")}
          value={pattern}
          onChangeText={setPattern}
          placeholder="schedule.*"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Field label={gt("Project")}>
          {projects.length === 0 ? (
            <Text className="px-1 text-sm text-foreground-muted">
              <T>No active projects in this environment.</T>
            </Text>
          ) : (
            <View className="flex-row flex-wrap gap-2">
              {projects.map((project) => (
                <Chip
                  key={project.id}
                  label={project.title}
                  size="small"
                  selected={activeProject?.id === project.id}
                  onPress={() => setProjectId(project.id)}
                />
              ))}
            </View>
          )}
        </Field>
        <FormField
          label={gt("Prompt (optional)")}
          value={promptTemplate}
          onChangeText={setPromptTemplate}
          multiline
          placeholder={gt("Instructions for the spawned thread")}
        />
        {validation !== null ? (
          <Text className="px-1 text-sm text-danger-foreground">{validation}</Text>
        ) : null}
        <Button
          label={gt("Create listener")}
          tone="primary"
          loading={saving}
          disabled={validation !== null}
          onPress={() => void save()}
        />
      </ScrollView>
    </Sheet>
  );
}

function Field(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="gap-2">
      <Text className="px-1 text-sm text-foreground-muted">{props.label}</Text>
      {props.children}
    </View>
  );
}

function FormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly multiline?: boolean;
  readonly placeholder?: string;
  readonly autoCapitalize?: "none" | "sentences" | "words" | "characters";
  readonly autoCorrect?: boolean;
  readonly keyboardType?: "number-pad";
}) {
  return (
    <View className="gap-1.5">
      <Text className="px-1 text-sm text-foreground-muted">{props.label}</Text>
      <AppTextInput
        value={props.value}
        onChangeText={props.onChangeText}
        multiline={props.multiline}
        placeholder={props.placeholder}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        keyboardType={props.keyboardType}
        className={props.multiline ? "min-h-24 text-base" : "h-11 text-base"}
      />
    </View>
  );
}

export type SettingsEventQueueParams =
  | {
      readonly eventId?: string | undefined;
      readonly environmentId?: EnvironmentId | undefined;
    }
  | undefined;
