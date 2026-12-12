import {
  AuthOrchestrationOperateScope,
  BotId,
  EventSourceId,
  BOT_MEMORY_MARKDOWN_MAX_CHARS,
  BotRoomId,
  EnvironmentId,
  isEventSourceCompatibleWithListenerScope,
  resolveBotInboxThresholds,
  type Bot,
  type BotRoom,
  type EventListener,
  type EventListenerPauseBehavior,
  type EventListenerUpsertInput,
  type EventScope,
  type EventUrgency,
} from "@t3tools/contracts";
import {
  buildBotScheduleInput,
  getClientLocalTimeZone,
  toggleScheduleWeekday,
} from "@t3tools/client-runtime/event-bus";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotFormField, formatAbsoluteTime, formatCommandError, urgencyLabel } from "./botsUi";
import { EventListenerControlsRow, confirmResumeListenerBacklog } from "./EventListenerControlsRow";
import { m } from "../../i18n/messages";

export type BotProfileParams = {
  readonly environmentId: string;
  readonly botId: string;
};

type ProfileTab = "profile" | "memory" | "listeners";
type ListenerActionKind = "bot_inbox" | "bot_dream" | "bot_spawn_thread";

const URGENCIES: ReadonlyArray<EventUrgency> = [1, 2, 3, 4, 5];

export function BotProfileRouteScreen({ route }: StaticScreenProps<BotProfileParams>) {
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const botId = BotId.make(route.params.botId);
  const [tab, setTab] = useState<ProfileTab>("profile");

  const bots = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const bot = bots.data?.bots.find((entry) => entry.id === botId);

  return (
    <SettingsScreen title={bot?.name ?? gt("Bot")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pb-10 pt-4"
      >
        <SegmentedControl
          options={[
            { value: "profile", label: gt("Profile") },
            { value: "memory", label: gt("Memory") },
            { value: "listeners", label: gt("Listeners") },
          ]}
          selected={tab}
          onSelect={(value) => setTab(value)}
        />
        {bot === undefined ? (
          <Text className="px-1 text-base text-foreground-muted">
            {bots.data === null ? <T>Loading bot…</T> : <T>This bot is no longer available.</T>}
          </Text>
        ) : tab === "profile" ? (
          <ProfileSection environmentId={environmentId} bot={bot} />
        ) : tab === "memory" ? (
          <MemorySection environmentId={environmentId} bot={bot} />
        ) : (
          <ListenersSection
            environmentId={environmentId}
            bot={bot}
            rooms={bots.data?.rooms ?? []}
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function ProfileSection(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const { environmentId, bot } = props;
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description ?? "");
  const [personaPrompt, setPersonaPrompt] = useState(bot.personaPrompt ?? "");
  const [saving, setSaving] = useState(false);
  const upsertBot = useAtomCommand(serverEnvironment.upsertBot, {
    label: "bot profile save",
    reportFailure: false,
  });
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const modelOptions = buildModelOptions(serverConfig, bot.modelSelection, undefined, null);
  const modelLabel =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === bot.modelSelection.instanceId &&
        option.selection.model === bot.modelSelection.model,
    )?.label ?? bot.modelSelection.model;
  const dirty =
    name !== bot.name ||
    description !== (bot.description ?? "") ||
    personaPrompt !== (bot.personaPrompt ?? "");

  const save = () => {
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      Dialog.alert(gt("Add a name"), gt("A name is required."));
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setSaving(true);
    void upsertBot({
      environmentId,
      input: {
        id: bot.id,
        handle: bot.handle,
        name: trimmed,
        description: description.trim(),
        personaPrompt,
        modelSelection: bot.modelSelection,
        runtimeMode: bot.runtimeMode,
      },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not save bot"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
        }
      })
      .finally(() => setSaving(false));
  };

  return (
    <SettingsSection title={gt("Profile")}>
      <View className="gap-4 p-4">
        <BotFormField label={gt("Name")} value={name} onChangeText={setName} />
        <BotFormField
          label={gt("Description")}
          value={description}
          onChangeText={setDescription}
          multiline
        />
        <BotFormField
          label={gt("System prompt")}
          value={personaPrompt}
          onChangeText={setPersonaPrompt}
          multiline
          numberOfLines={6}
        />
        <View className="gap-2">
          <Text className="px-1 text-2xs font-t3-bold uppercase tracking-[0.8px] text-foreground-muted">
            {gt("Model")}
          </Text>
          <Text className="px-1 text-base text-foreground">{modelLabel}</Text>
          <Text className="px-1 text-sm text-foreground-muted">
            {gt("Change the model in the bot's thread settings.")}
          </Text>
        </View>
        <View className="gap-1">
          <Text className="text-sm text-foreground-muted">
            {gt("Runtime")}: {bot.runtimeMode}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {gt("Last activity")}: {formatAbsoluteTime(bot.lastActivityAt)}
          </Text>
        </View>
        <Button
          label={gt("Save profile")}
          tone="primary"
          disabled={!dirty}
          loading={saving}
          onPress={() => void save()}
        />
      </View>
    </SettingsSection>
  );
}

function MemorySection(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const { environmentId, bot } = props;
  const [override, setOverride] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const updateMemory = useAtomCommand(serverEnvironment.updateBotMemory, {
    label: "bot memory save",
    reportFailure: false,
  });
  const reflectNow = useAtomCommand(serverEnvironment.reflectBotNow, {
    label: "bot dream",
    reportFailure: false,
  });
  const markdown = override ?? bot.memory.markdown;
  const dirty = override !== null && override !== bot.memory.markdown;

  const save = () => {
    if (saving) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setSaving(true);
    void updateMemory({
      environmentId,
      input: { botId: bot.id, patch: { markdown } },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not save memory"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
          return;
        }
        setOverride(null);
      })
      .finally(() => setSaving(false));
  };

  const dream = () => {
    if (dreaming) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setDreaming(true);
    void reflectNow({ environmentId, input: { botId: bot.id } })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not dream"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
        }
      })
      .finally(() => setDreaming(false));
  };

  return (
    <SettingsSection title={gt("Memory")}>
      <View className="gap-4 p-4">
        <Text className="text-sm text-foreground-muted">
          {gt("Updated {when}", { when: formatAbsoluteTime(bot.memory.updatedAt) })}
        </Text>
        <BotFormField
          label={gt("Markdown memory")}
          value={markdown}
          onChangeText={setOverride}
          multiline
          numberOfLines={12}
          placeholder={gt("Everything the bot has learned so far.")}
        />
        <Text className="text-sm text-foreground-muted">
          {gt("{count} of {max} characters", {
            count: markdown.length,
            max: BOT_MEMORY_MARKDOWN_MAX_CHARS,
          })}
        </Text>
        <View className="flex-row gap-2">
          <View className="flex-1">
            <Button
              label={gt("Save memory")}
              tone="primary"
              disabled={!dirty}
              loading={saving}
              onPress={() => void save()}
            />
          </View>
          <View className="flex-1">
            <Button label={gt("Dream now")} loading={dreaming} onPress={() => void dream()} />
          </View>
        </View>
      </View>
    </SettingsSection>
  );
}

function ListenersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly rooms: ReadonlyArray<BotRoom>;
}) {
  const gt = useGT();
  const { environmentId, bot, rooms } = props;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [adding, setAdding] = useState(false);
  const [addingSchedule, setAddingSchedule] = useState(false);
  const events = useEnvironmentQuery(serverEnvironment.eventsLive({ environmentId, input: {} }));
  const setEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "listener toggle",
    reportFailure: false,
  });
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "listener delete",
    reportFailure: false,
  });
  const allListeners = events.data?.listeners ?? [];
  const owned = allListeners.filter(
    (listener) => listener.owner.kind === "bot" && listener.owner.botId === bot.id,
  );

  const toggle = (listener: EventListener, enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const applyToggle = (discardBuffered?: boolean) => {
      void setEnabled({
        environmentId,
        input: {
          listenerId: listener.id,
          enabled,
          syncExclusiveBotTimerSource: true,
          ...(discardBuffered ? { discardBuffered: true } : {}),
        },
      }).then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not update listener"),
              formatCommandError(result, m, gt("An error occurred.")),
            );
          }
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

  const remove = (listener: EventListener) => {
    Dialog.confirm({
      title: gt("Delete listener"),
      message: gt("Delete {name}?", { name: listener.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void deleteListener({
          environmentId,
          input: { listenerId: listener.id, syncExclusiveBotTimerSource: true },
        }).then((result) => {
          if (result._tag === "Failure") {
            if (!isAtomCommandInterrupted(result)) {
              Dialog.alert(
                gt("Could not delete listener"),
                formatCommandError(result, m, gt("An error occurred.")),
              );
            }
          }
        });
      },
    });
  };

  return (
    <SettingsSection title={gt("Listeners")}>
      {owned.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt("No listeners")}
          detail={gt("Listeners route events from the stream into this bot.")}
        />
      ) : (
        <View className="px-4">
          {owned.map((listener) => (
            <EventListenerControlsRow
              key={listener.id}
              environmentId={environmentId}
              listener={listener}
              disabled={!canOperate}
              description={describeListener(listener, {
                never: gt("Never"),
                dropPaused: gt("Drop paused"),
                debounce: (seconds) => gt("Debounce {seconds}s", { seconds }),
                buffered: (count) => gt("{count} buffered", { count }),
              })}
              onToggleEnabled={(enabled) => toggle(listener, enabled)}
              onDelete={() => remove(listener)}
            />
          ))}
        </View>
      )}
      <View className="gap-2 p-4">
        <Button label={gt("Add listener")} disabled={!canOperate} onPress={() => setAdding(true)} />
        <Button
          label={gt("Add schedule")}
          tone="secondary"
          disabled={!canOperate}
          onPress={() => setAddingSchedule(true)}
        />
      </View>
      {adding ? (
        <AddListenerSheet
          environmentId={environmentId}
          bot={bot}
          rooms={rooms}
          onClose={() => setAdding(false)}
        />
      ) : null}
      {addingSchedule ? (
        <AddBotScheduleSheet
          environmentId={environmentId}
          bot={bot}
          onClose={() => setAddingSchedule(false)}
        />
      ) : null}
    </SettingsSection>
  );
}

function describeListener(
  listener: EventListener,
  labels: {
    readonly never: string;
    readonly dropPaused: string;
    readonly debounce: (seconds: number) => string;
    readonly buffered: (count: number) => string;
  },
): string {
  const pattern = listener.eventTypePattern || "*";
  const parts: Array<string> = [pattern];
  if (listener.action.kind === "bot_inbox") {
    const thresholds = resolveBotInboxThresholds(listener.action);
    const idleLabel =
      thresholds.whenIdleMinUrgency === null
        ? labels.never
        : `${thresholds.whenIdleMinUrgency} (${urgencyLabel(thresholds.whenIdleMinUrgency)})`;
    const interruptLabel =
      thresholds.interruptMinUrgency === null
        ? labels.never
        : `${thresholds.interruptMinUrgency} (${urgencyLabel(thresholds.interruptMinUrgency)})`;
    parts.push(`${idleLabel} / ${interruptLabel}`);
  } else {
    parts.push(listener.action.kind);
  }
  if (listener.pauseBehavior === "drop") parts.push(labels.dropPaused);
  if (listener.debounceMs) parts.push(labels.debounce(Math.round(listener.debounceMs / 1000)));
  if ((listener.bufferedCount ?? 0) > 0) parts.push(labels.buffered(listener.bufferedCount ?? 0));
  return parts.join(" · ");
}

function AddListenerSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, bot, rooms, onClose } = props;
  const [name, setName] = useState(bot.name);
  const [eventTypePattern, setEventTypePattern] = useState("*");
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [minUrgency, setMinUrgency] = useState<EventUrgency>(1);
  const [action, setAction] = useState<ListenerActionKind>("bot_inbox");
  const [whenIdle, setWhenIdle] = useState<EventUrgency | null>(3);
  const [interrupt, setInterrupt] = useState<EventUrgency | null>(5);
  const [scopeMode, setScopeMode] = useState<"global" | "bot" | "channel">("global");
  const [channelId, setChannelId] = useState<BotRoomId | null>(null);
  const [spawnPrompt, setSpawnPrompt] = useState("");
  const [pauseBehavior, setPauseBehavior] = useState<EventListenerPauseBehavior>("buffer");
  const [debounceMs, setDebounceMs] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const upsert = useAtomCommand(serverEnvironment.upsertEventListener, {
    label: "listener upsert",
    reportFailure: false,
  });
  const events = useEnvironmentQuery(
    serverEnvironment.eventsLive({ environmentId, input: { botId: bot.id } }),
  );

  const memberRooms = rooms.filter(
    (room) => !room.archived && (room.leadBotId === bot.id || room.memberBotIds.includes(bot.id)),
  );
  const scope: EventScope =
    scopeMode === "bot"
      ? { kind: "bot", botId: bot.id }
      : scopeMode === "channel" && channelId !== null
        ? { kind: "channel", roomId: channelId }
        : { kind: "global" };
  const compatibleSources = (events.data?.sources ?? []).filter((source) =>
    isEventSourceCompatibleWithListenerScope(source.scope, scope),
  );

  const save = () => {
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      Dialog.alert(gt("Add a name"), gt("A listener needs a name."));
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const listenerAction: EventListenerUpsertInput["action"] =
      action === "bot_inbox"
        ? {
            kind: "bot_inbox",
            botId: bot.id,
            ...(channelId ? { roomId: channelId } : {}),
            whenIdleMinUrgency: whenIdle,
            interruptMinUrgency: interrupt,
          }
        : action === "bot_dream"
          ? { kind: "bot_dream", botId: bot.id }
          : {
              kind: "bot_spawn_thread",
              botId: bot.id,
              promptTemplate: spawnPrompt.trim() || gt("Handle this event and report back."),
              runtimeMode: bot.runtimeMode,
            };
    const input: EventListenerUpsertInput = {
      name: trimmed,
      owner: { kind: "bot", botId: bot.id },
      scope,
      eventTypePattern: eventTypePattern.trim() || "*",
      ...(minUrgency ? { minUrgency } : {}),
      ...(sourceId ? { sourceId: EventSourceId.make(sourceId) } : {}),
      pauseBehavior,
      ...(debounceMs !== null ? { debounceMs, maxWaitMs: null } : {}),
      action: listenerAction,
    };
    setSaving(true);
    void upsert({ environmentId, input })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not save listener"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
          return;
        }
        onClose();
      })
      .finally(() => setSaving(false));
  };

  return (
    <Sheet title={gt("Add listener")} onClose={onClose}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pb-8 pt-4"
      >
        <BotFormField label={gt("Name")} value={name} onChangeText={setName} />
        <BotFormField
          label={gt("Event type pattern")}
          value={eventTypePattern}
          onChangeText={setEventTypePattern}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="*"
        />
        <Field label={gt("Minimum event urgency")}>
          <UrgencyPicker value={minUrgency} onChange={(value) => setMinUrgency(value ?? 1)} />
          <Text className="text-sm text-foreground-muted">
            {`${urgencyLabel(minUrgency)} · `}
            <T>Only events at or above this urgency reach the bot.</T>
          </Text>
        </Field>
        <Field label={gt("Scope")}>
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt("Global")}
              selected={scopeMode === "global"}
              onPress={() => {
                setScopeMode("global");
                setChannelId(null);
                setSourceId(null);
              }}
            />
            <Chip
              label={bot.name}
              selected={scopeMode === "bot"}
              onPress={() => {
                setScopeMode("bot");
                setChannelId(null);
                setSourceId(null);
              }}
            />
            {memberRooms.map((room) => (
              <Chip
                key={room.id}
                label={room.name}
                selected={scopeMode === "channel" && channelId === room.id}
                onPress={() => {
                  setScopeMode("channel");
                  setChannelId(room.id);
                  setSourceId(null);
                }}
              />
            ))}
          </View>
        </Field>
        <Field label={gt("Action")}>
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt("Bot inbox")}
              selected={action === "bot_inbox"}
              onPress={() => setAction("bot_inbox")}
            />
            <Chip
              label={gt("Dream")}
              selected={action === "bot_dream"}
              onPress={() => setAction("bot_dream")}
            />
            <Chip
              label={gt("Spawn thread")}
              selected={action === "bot_spawn_thread"}
              onPress={() => setAction("bot_spawn_thread")}
            />
          </View>
        </Field>
        {action === "bot_inbox" ? (
          <>
            <Field label={gt("When idle urgency")}>
              <UrgencyPicker value={whenIdle} onChange={setWhenIdle} allowNever />
            </Field>
            <Field label={gt("Interrupt urgency")}>
              <UrgencyPicker value={interrupt} onChange={setInterrupt} allowNever />
            </Field>
          </>
        ) : null}
        {action === "bot_spawn_thread" ? (
          <BotFormField
            label={gt("Prompt")}
            value={spawnPrompt}
            onChangeText={setSpawnPrompt}
            multiline
            placeholder={gt("What should the new thread do?")}
          />
        ) : null}
        <Field label={gt("While paused")}>
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt("Buffer")}
              selected={pauseBehavior === "buffer"}
              onPress={() => setPauseBehavior("buffer")}
            />
            <Chip
              label={gt("Drop")}
              selected={pauseBehavior === "drop"}
              onPress={() => setPauseBehavior("drop")}
            />
          </View>
        </Field>
        <Field label={gt("Debounce")}>
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt("Off")}
              selected={debounceMs === null}
              onPress={() => setDebounceMs(null)}
            />
            <Chip
              label={gt("5s")}
              selected={debounceMs === 5_000}
              onPress={() => setDebounceMs(5_000)}
            />
            <Chip
              label={gt("30s")}
              selected={debounceMs === 30_000}
              onPress={() => setDebounceMs(30_000)}
            />
            <Chip
              label={gt("2m")}
              selected={debounceMs === 120_000}
              onPress={() => setDebounceMs(120_000)}
            />
          </View>
        </Field>
        <Field label={gt("Source")}>
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt("Any source")}
              selected={sourceId === null}
              onPress={() => setSourceId(null)}
            />
            {compatibleSources.map((source) => (
              <Chip
                key={source.id}
                label={source.name}
                selected={sourceId === source.id}
                onPress={() => setSourceId(source.id)}
              />
            ))}
          </View>
        </Field>
        <Button
          label={gt("Save listener")}
          tone="primary"
          loading={saving}
          onPress={() => void save()}
        />
      </ScrollView>
    </Sheet>
  );
}

function UrgencyPicker(props: {
  readonly value: EventUrgency | null;
  readonly onChange: (value: EventUrgency | null) => void;
  readonly allowNever?: boolean;
}) {
  const gt = useGT();
  return (
    <View className="flex-row flex-wrap gap-2">
      {URGENCIES.map((urgency) => (
        <Chip
          key={urgency}
          label={`${urgency}`}
          selected={props.value === urgency}
          onPress={() => props.onChange(urgency)}
        />
      ))}
      {props.allowNever ? (
        <Chip
          label={gt("Never")}
          selected={props.value === null}
          onPress={() => props.onChange(null)}
        />
      ) : null}
    </View>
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

function AddBotScheduleSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, bot, onClose } = props;
  const localTimeZone = getClientLocalTimeZone();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"timer_interval" | "timer_fixed_time">("timer_interval");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [daysOfWeek, setDaysOfWeek] = useState<ReadonlyArray<number>>([]);
  const [action, setAction] = useState<"bot_inbox" | "bot_dream">("bot_inbox");
  const [saving, setSaving] = useState(false);
  const createBotSchedule = useAtomCommand(serverEnvironment.createBotSchedule, {
    label: "bot schedule create",
    reportFailure: false,
  });

  const weekdays: ReadonlyArray<{ readonly day: number; readonly label: string }> = [
    { day: 0, label: gt("Sun") },
    { day: 1, label: gt("Mon") },
    { day: 2, label: gt("Tue") },
    { day: 3, label: gt("Wed") },
    { day: 4, label: gt("Thu") },
    { day: 5, label: gt("Fri") },
    { day: 6, label: gt("Sat") },
  ];

  const toggleDay = (day: number) => {
    setDaysOfWeek((prev) => toggleScheduleWeekday(prev, day));
  };

  const save = () => {
    if (saving) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const scheduleInput = buildBotScheduleInput({
      botId: bot.id,
      name,
      defaultIntervalName: gt("Interval timer"),
      defaultDailyName: gt("Daily timer"),
      kind,
      intervalMinutes,
      timeOfDay,
      timeZone: localTimeZone,
      daysOfWeek,
      actionKind: action,
      defaultUrgency: 3,
    });
    setSaving(true);
    void createBotSchedule({ environmentId, input: scheduleInput })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not save schedule"),
              formatCommandError(result, m, gt("An error occurred.")),
            );
          }
          return;
        }
        onClose();
      })
      .finally(() => setSaving(false));
  };

  return (
    <Sheet title={gt("Add schedule")} onClose={onClose}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pb-8 pt-4"
      >
        <BotFormField
          label={gt("Name")}
          value={name}
          onChangeText={setName}
          placeholder={gt("Daily check-in")}
        />
        <Field label={gt("Schedule")}>
          <SegmentedControl
            options={[
              { value: "timer_interval", label: gt("Interval") },
              { value: "timer_fixed_time", label: gt("Daily") },
            ]}
            selected={kind}
            onSelect={(value) => setKind(value)}
          />
        </Field>
        {kind === "timer_interval" ? (
          <BotFormField
            label={gt("Minutes")}
            value={intervalMinutes}
            onChangeText={setIntervalMinutes}
            keyboardType="number-pad"
          />
        ) : (
          <>
            <BotFormField
              label={gt("Time ({timeZone})", { timeZone: localTimeZone })}
              value={timeOfDay}
              onChangeText={setTimeOfDay}
              placeholder="09:00"
            />
            <Field label={gt("Days")}>
              <View className="flex-row flex-wrap gap-2">
                {weekdays.map((item) => (
                  <Chip
                    key={item.day}
                    label={item.label}
                    selected={daysOfWeek.includes(item.day)}
                    onPress={() => toggleDay(item.day)}
                  />
                ))}
              </View>
            </Field>
          </>
        )}
        <Field label={gt("Action")}>
          <SegmentedControl
            options={[
              { value: "bot_inbox", label: gt("Send to bot inbox") },
              { value: "bot_dream", label: gt("Run memory dreaming") },
            ]}
            selected={action}
            onSelect={(value) => setAction(value)}
          />
        </Field>
        <Button label={gt("Save")} loading={saving} onPress={save} />
      </ScrollView>
    </Sheet>
  );
}
