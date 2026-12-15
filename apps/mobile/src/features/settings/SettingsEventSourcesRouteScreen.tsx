import {
  AuthOrchestrationOperateScope,
  BotId,
  BotRoomId,
  EnvironmentId,
  type EventSource,
  type EventSourceConfig,
  type EventSourceScope,
  type EventSourceUpsertInput,
  eventSourceCapabilities,
  type EventUrgency,
  type WebhookSignature,
} from "@t3tools/contracts";
import { scheduleIntervalMs } from "@t3tools/client-runtime/event-bus";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import * as Clipboard from "expo-clipboard";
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
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { formatCommandError, formatEventTime, UrgencyBadge } from "../bots/botsUi";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type SourceKind = "timer_interval" | "timer_fixed_time" | "webhook" | "mcp_push";

const URGENCIES: ReadonlyArray<EventUrgency> = [1, 2, 3, 4, 5];

function kindLabel(source: EventSource): string {
  switch (source.config.kind) {
    case "timer_interval":
      return `every ${Math.round(source.config.everyMs / 60_000)}m`;
    case "timer_fixed_time":
      return `${source.config.timeOfDay}${source.config.weekdays?.length ? ` · ${source.config.weekdays.join(",")}` : ""}`;
    case "webhook":
      return "webhook";
    case "mcp_push":
      return `push · ${source.config.methodPattern}`;
    case "quota_refill":
      return "quota refill";
    case "peer_link":
      return "peer link";
    case "pull_request":
      return `PR #${source.config.number}`;
    case "thread_watch":
      return "thread watch";
  }
}

export function SettingsEventSourcesRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu();
  const [creating, setCreating] = useState(false);
  const operableEnvironments = useEnvironmentsWithScope(
    selectedTargets,
    AuthOrchestrationOperateScope,
  );

  return (
    <SettingsScreen
      title={gt("Event Sources")}
      actions={[
        {
          accessibilityLabel: gt("New event source"),
          icon: "plus",
          disabled: operableEnvironments.size === 0,
          onPress: () => setCreating(true),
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
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt("Connect an environment to see its event sources.")
              : gt("No environments match these filters. Change the filter above.")}
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentSources key={environment.environmentId} environment={environment} />
          ))
        )}
      </ScrollView>
      {creating ? (
        <SourceSheet
          environments={selectedTargets}
          source={null}
          onClose={() => setCreating(false)}
        />
      ) : null}
    </SettingsScreen>
  );
}

function EnvironmentSources(props: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = props.environment.environmentId;
  const canOperateEvents = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const events = useEnvironmentQuery(serverEnvironment.eventsLive({ environmentId, input: {} }));
  const bots = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const [creatingHere, setCreatingHere] = useState(false);
  const [editing, setEditing] = useState<EventSource | null>(null);
  const setEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled, {
    label: "source toggle",
    reportFailure: false,
  });
  const trigger = useAtomCommand(serverEnvironment.triggerEventSourceNow, {
    label: "source trigger",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteEventSource, {
    label: "source delete",
    reportFailure: false,
  });

  const sources = events.data?.sources ?? [];
  const botName = (botId: string) => bots.data?.bots.find((bot) => bot.id === botId)?.name;
  const roomName = (roomId: string) => bots.data?.rooms.find((room) => room.id === roomId)?.name;
  const scopeText = (scope: EventSourceScope) =>
    scope.kind === "global"
      ? gt("Global")
      : scope.kind === "bot"
        ? (botName(scope.botId) ?? gt("Bot"))
        : scope.kind === "channel"
          ? (roomName(scope.roomId) ?? gt("Channel"))
          : gt("Thread");

  const enabledToggle = (source: EventSource, enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    void setEnabled({ environmentId, input: { sourceId: source.id, enabled } }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not update source"),
          formatCommandError(result, m, gt("An error occurred.")),
        );
      }
    });
  };

  const triggerNow = (source: EventSource) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    void trigger({ environmentId, input: { sourceId: source.id } }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not trigger source"),
          formatCommandError(result, m, gt("An error occurred.")),
        );
      }
    });
  };

  const removeSource = (source: EventSource) => {
    Dialog.confirm({
      title: gt("Delete event source"),
      message: gt("Delete {name}? Its listeners stop receiving events.", { name: source.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void remove({ environmentId, input: { sourceId: source.id } }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not delete source"),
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
      trailing={<Text className="text-sm text-foreground-muted">{sources.length}</Text>}
    >
      {events.error ? (
        <Text className="p-4 text-base text-danger-foreground">{events.error}</Text>
      ) : events.data === null ? (
        <Text className="p-4 text-base text-foreground-muted">
          <T>Loading sources…</T>
        </Text>
      ) : sources.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt("No event sources")}
          detail={gt("Sources push events on a timer or from a webhook.")}
        />
      ) : (
        sources.map((source) => {
          const caps = eventSourceCapabilities(source);
          return (
            <View key={source.id} className="gap-2 p-4">
              {!caps.canToggle ? (
                <View className="gap-0.5">
                  <Text className="text-base font-medium text-foreground">{source.name}</Text>
                  <Text className="text-sm text-foreground-muted">
                    {`${kindLabel(source)} · ${scopeText(source.scope)} · ${source.nextFireAt ? formatEventTime(source.nextFireAt) : gt("no next run")}`}
                  </Text>
                </View>
              ) : (
                <ListToggleRow
                  label={source.name}
                  description={`${kindLabel(source)} · ${scopeText(source.scope)} · ${source.nextFireAt ? formatEventTime(source.nextFireAt) : gt("no next run")}`}
                  value={source.enabled}
                  disabled={!canOperateEvents}
                  onValueChange={(enabled) => enabledToggle(source, enabled)}
                />
              )}
              {source.forecast && source.forecast.length > 0 ? (
                <View className="gap-1 rounded-lg bg-surface-muted px-3 py-2">
                  {source.forecast.map((item) => (
                    <Text
                      key={`${item.eventType}:${item.expectedAt}:${item.summary}`}
                      className="text-xs text-foreground-muted"
                    >
                      {`${item.summary} · ${formatEventTime(item.expectedAt)}`}
                    </Text>
                  ))}
                </View>
              ) : null}
              <View className="flex-row items-center justify-between gap-3">
                <UrgencyBadge urgency={source.defaultUrgency} />
                {caps.canTrigger || caps.canEdit || caps.canDelete ? (
                  <View className="flex-row gap-2">
                    {caps.canTrigger ? (
                      <Button
                        label={gt("Trigger now")}
                        size="compact"
                        disabled={!canOperateEvents || !source.enabled}
                        onPress={() => triggerNow(source)}
                      />
                    ) : null}
                    {caps.canEdit ? (
                      <Button
                        label={gt("Edit")}
                        size="compact"
                        disabled={!canOperateEvents}
                        onPress={() => setEditing(source)}
                      />
                    ) : null}
                    {caps.canDelete ? (
                      <Button
                        label={gt("Delete")}
                        tone="danger"
                        size="compact"
                        disabled={!canOperateEvents}
                        onPress={() => removeSource(source)}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            </View>
          );
        })
      )}
      <ListActionRow
        icon="plus"
        label={gt("New event source")}
        disabled={!canOperateEvents}
        onPress={() => setCreatingHere(true)}
      />
      {creatingHere || editing ? (
        <SourceSheet
          environments={[props.environment]}
          source={editing}
          onClose={() => {
            setCreatingHere(false);
            setEditing(null);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function SourceSheet(props: {
  readonly environments: ReadonlyArray<SettingsTarget>;
  readonly source: EventSource | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const existing = props.source;
  // MCP Push triggers come from the server and thread scope comes from its thread; both are
  // read-only here so saving cannot rewrite them.
  const mcpPushPattern =
    existing?.config.kind === "mcp_push" ? existing.config.methodPattern : null;
  const threadScoped = existing?.scope.kind === "thread";
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(
    props.environments[0]?.environmentId ?? null,
  );
  const [name, setName] = useState(existing?.name ?? "");
  const initialKind: SourceKind =
    existing &&
    (existing.config.kind === "timer_interval" ||
      existing.config.kind === "timer_fixed_time" ||
      existing.config.kind === "webhook" ||
      existing.config.kind === "mcp_push")
      ? existing.config.kind
      : "timer_interval";
  const [kind, setKind] = useState<SourceKind>(initialKind);
  const [scopeKind, setScopeKind] = useState<"global" | "bot" | "channel">(
    existing?.scope.kind === "bot"
      ? "bot"
      : existing?.scope.kind === "channel"
        ? "channel"
        : "global",
  );
  const [botId, setBotId] = useState<BotId | null>(
    existing?.scope.kind === "bot" ? existing.scope.botId : null,
  );
  const [roomId, setRoomId] = useState<BotRoomId | null>(
    existing?.scope.kind === "channel" ? existing.scope.roomId : null,
  );
  const [defaultUrgency, setDefaultUrgency] = useState<EventUrgency>(existing?.defaultUrgency ?? 3);
  const [everyMinutes, setEveryMinutes] = useState(() =>
    existing?.config.kind === "timer_interval" ? String(existing.config.everyMs / 60_000) : "60",
  );
  const [timeOfDay, setTimeOfDay] = useState(() =>
    existing?.config.kind === "timer_fixed_time" ? existing.config.timeOfDay : "09:00",
  );
  const [weekdays, setWeekdays] = useState<ReadonlyArray<number>>(() =>
    existing?.config.kind === "timer_fixed_time" ? (existing.config.weekdays ?? []) : [],
  );
  const [requireSignature, setRequireSignature] = useState(
    existing?.config.kind === "webhook" && Boolean(existing.config.signature),
  );
  const [saving, setSaving] = useState(false);
  const [createdCredentials, setCreatedCredentials] = useState<{
    readonly webhookUrl: string | null;
    readonly webhookSigningSecret: string | null;
  } | null>(null);
  const weekdayOptions = [
    { value: 0, label: gt("Sun") },
    { value: 1, label: gt("Mon") },
    { value: 2, label: gt("Tue") },
    { value: 3, label: gt("Wed") },
    { value: 4, label: gt("Thu") },
    { value: 5, label: gt("Fri") },
    { value: 6, label: gt("Sat") },
  ];

  const bots = useEnvironmentQuery(
    environmentId ? serverEnvironment.botsLive({ environmentId, input: {} }) : null,
  );
  const eventsSnapshot = useEnvironmentQuery(
    environmentId ? serverEnvironment.eventsLive({ environmentId, input: {} }) : null,
  );
  const serverTimeZone = eventsSnapshot.data?.serverTimeZone;
  const upsert = useAtomCommand(serverEnvironment.upsertEventSource, {
    label: "source upsert",
    reportFailure: false,
  });
  const botList = bots.data?.bots ?? [];
  const roomList = bots.data?.rooms ?? [];

  const scope: EventSourceScope =
    existing?.scope.kind === "thread"
      ? existing.scope
      : scopeKind === "bot" && botId
        ? { kind: "bot", botId }
        : scopeKind === "channel" && roomId
          ? { kind: "channel", roomId }
          : { kind: "global" };

  const webhookSignature: WebhookSignature | null = requireSignature
    ? ((existing?.config.kind === "webhook" ? existing.config.signature : null) ?? {
        header: "x-t3-signature",
        encoding: "hex",
        prefix: "",
      })
    : null;

  const config: EventSourceConfig =
    existing?.config.kind === "mcp_push"
      ? existing.config
      : kind === "timer_interval"
        ? {
            kind: "timer_interval",
            everyMs: scheduleIntervalMs(everyMinutes),
            ...(existing?.config.kind === "timer_interval" && existing.config.eventType
              ? { eventType: existing.config.eventType }
              : {}),
          }
        : kind === "timer_fixed_time"
          ? {
              kind: "timer_fixed_time",
              timeOfDay,
              ...(weekdays.length > 0 ? { weekdays: [...weekdays] } : {}),
              ...(existing?.config.kind === "timer_fixed_time" && existing.config.eventType
                ? { eventType: existing.config.eventType }
                : {}),
              ...(existing?.config.kind === "timer_fixed_time" && existing.config.timeZone
                ? { timeZone: existing.config.timeZone }
                : {}),
            }
          : {
              ...(existing?.config.kind === "webhook" ? existing.config : {}),
              kind: "webhook",
              signature: webhookSignature,
            };

  const save = () => {
    if (saving || !environmentId) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const trimmed = name.trim();
    if (!trimmed) {
      Dialog.alert(gt("Add a name"), gt("A source needs a name."));
      return;
    }
    if (!threadScoped && scopeKind === "bot" && !botId) {
      Dialog.alert(gt("Choose a bot"), gt("Pick the bot this source is scoped to."));
      return;
    }
    if (!threadScoped && scopeKind === "channel" && !roomId) {
      Dialog.alert(gt("Choose a channel"), gt("Pick the channel this source is scoped to."));
      return;
    }
    const input: EventSourceUpsertInput = {
      ...(existing ? { id: existing.id } : {}),
      name: trimmed,
      scope,
      config,
      defaultUrgency,
    };
    setSaving(true);
    void upsert({ environmentId, input })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not save source"),
              formatCommandError(result, m, gt("An error occurred.")),
            );
          }
          return;
        }
        const webhookUrl = result.value.webhookUrl ?? null;
        const webhookSigningSecret = result.value.webhookSigningSecret ?? null;
        if (webhookUrl || webhookSigningSecret) {
          setCreatedCredentials({ webhookUrl, webhookSigningSecret });
          return;
        }
        props.onClose();
      })
      .finally(() => setSaving(false));
  };

  return (
    <Sheet
      title={
        createdCredentials
          ? gt("Webhook credentials")
          : existing
            ? gt("Edit event source")
            : gt("New event source")
      }
      onClose={props.onClose}
    >
      {createdCredentials ? (
        <WebhookCredentials
          webhookUrl={createdCredentials.webhookUrl}
          webhookSigningSecret={createdCredentials.webhookSigningSecret}
          onClose={props.onClose}
        />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          className="flex-1"
          contentContainerClassName="gap-4 px-5 pb-10 pt-4"
        >
          {!existing && props.environments.length > 1 ? (
            <Field label={gt("Environment")}>
              <View className="flex-row flex-wrap gap-2">
                {props.environments.map((environment) => (
                  <Chip
                    key={environment.environmentId}
                    label={environment.label}
                    selected={environmentId === environment.environmentId}
                    onPress={() => {
                      setEnvironmentId(environment.environmentId);
                      setBotId(null);
                      setRoomId(null);
                    }}
                  />
                ))}
              </View>
            </Field>
          ) : null}
          <FormField label={gt("Name")} value={name} onChangeText={setName} />
          {mcpPushPattern === null && !existing ? (
            <Field label={gt("Kind")}>
              <SegmentedControl
                options={[
                  { value: "timer_interval", label: gt("Interval") },
                  { value: "timer_fixed_time", label: gt("Fixed time") },
                  { value: "webhook", label: gt("Webhook") },
                ]}
                selected={kind}
                onSelect={(value) => setKind(value)}
              />
            </Field>
          ) : mcpPushPattern === null ? (
            <Field label={gt("Kind")}>
              <Text className="text-base text-foreground-muted">
                {kind === "timer_interval"
                  ? gt("Interval")
                  : kind === "timer_fixed_time"
                    ? gt("Fixed time")
                    : gt("Webhook")}
              </Text>
            </Field>
          ) : (
            <Field label={gt("Kind")}>
              <Text className="text-base text-foreground-muted">
                {gt("MCP Push source ({methodPattern}). Its trigger config is preserved on save.", {
                  methodPattern: mcpPushPattern,
                })}
              </Text>
            </Field>
          )}
          {kind === "timer_interval" ? (
            <FormField
              label={gt("Every (minutes)")}
              value={everyMinutes}
              onChangeText={setEveryMinutes}
              keyboardType="decimal-pad"
            />
          ) : null}
          {kind === "timer_fixed_time" ? (
            <>
              <View className="gap-1.5">
                <FormField
                  label={gt("Time of day (HH:MM)")}
                  value={timeOfDay}
                  onChangeText={setTimeOfDay}
                />
                <Text className="px-1 text-sm text-foreground-muted">
                  {existing?.config.kind === "timer_fixed_time" && existing.config.timeZone
                    ? gt("Time ({timeZone})", { timeZone: existing.config.timeZone })
                    : serverTimeZone
                      ? `${gt("Server local time (HH:MM)")} (${serverTimeZone})`
                      : gt("Server local time (HH:MM)")}
                </Text>
              </View>
              <Field label={gt("Days")}>
                <View className="flex-row flex-wrap gap-2">
                  {weekdayOptions.map((day) => (
                    <Chip
                      key={day.value}
                      label={day.label}
                      size="small"
                      selected={weekdays.includes(day.value)}
                      onPress={() =>
                        setWeekdays((current) =>
                          current.includes(day.value)
                            ? current.filter((value) => value !== day.value)
                            : [...current, day.value],
                        )
                      }
                    />
                  ))}
                </View>
                <Text className="px-1 text-sm text-foreground-muted">
                  {gt("No days selected runs every day.")}
                </Text>
              </Field>
            </>
          ) : null}
          {kind === "webhook" ? (
            <ListToggleRow
              label={gt("Require signed deliveries")}
              description={gt("Verify each request with the source's signing secret.")}
              value={requireSignature}
              onValueChange={setRequireSignature}
            />
          ) : null}
          {threadScoped ? (
            <Field label={gt("Scope")}>
              <Text className="text-base text-foreground-muted">
                {gt("Scoped to its thread. The scope is preserved on save.")}
              </Text>
            </Field>
          ) : (
            <>
              <Field label={gt("Scope")}>
                <SegmentedControl
                  options={[
                    { value: "global", label: gt("Global") },
                    { value: "bot", label: gt("Bot") },
                    { value: "channel", label: gt("Channel") },
                  ]}
                  selected={scopeKind}
                  onSelect={(value) => setScopeKind(value)}
                />
              </Field>
              {scopeKind !== "global" ? (
                <Field label={scopeKind === "bot" ? gt("Bot") : gt("Channel")}>
                  <View className="flex-row flex-wrap gap-2">
                    {(scopeKind === "bot" ? botList : roomList).map((entry) => (
                      <Chip
                        key={entry.id}
                        label={entry.name}
                        selected={(scopeKind === "bot" ? botId : roomId) === entry.id}
                        onPress={() => {
                          if (scopeKind === "bot") setBotId(BotId.make(entry.id));
                          else setRoomId(BotRoomId.make(entry.id));
                        }}
                      />
                    ))}
                  </View>
                </Field>
              ) : null}
            </>
          )}
          <Field label={gt("Default urgency")}>
            <View className="flex-row flex-wrap gap-2">
              {URGENCIES.map((urgency) => (
                <Chip
                  key={urgency}
                  label={`${urgency}`}
                  selected={defaultUrgency === urgency}
                  onPress={() => setDefaultUrgency(urgency)}
                />
              ))}
            </View>
          </Field>
          <Button
            label={existing ? gt("Save source") : gt("Create source")}
            tone="primary"
            loading={saving}
            onPress={() => void save()}
          />
        </ScrollView>
      )}
    </Sheet>
  );
}

function WebhookCredentials(props: {
  readonly webhookUrl: string | null;
  readonly webhookSigningSecret: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const webhookUrl = props.webhookUrl;
  const webhookSigningSecret = props.webhookSigningSecret;
  const copy = (value: string | null) => {
    if (!value) return;
    void Clipboard.setStringAsync(value).catch(() => undefined);
  };

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      className="flex-1"
      contentContainerClassName="gap-4 px-5 pb-10 pt-4"
    >
      <Text className="text-base text-foreground-muted">
        {gt("Save these webhook credentials now. The URL token cannot be recovered after closing.")}
      </Text>
      {webhookUrl ? (
        <Field label={gt("Webhook URL")}>
          <Text selectable className="font-mono text-sm text-foreground">
            {webhookUrl}
          </Text>
          <Button label={gt("Copy URL")} onPress={() => copy(webhookUrl)} />
        </Field>
      ) : null}
      {webhookSigningSecret ? (
        <Field label={gt("Signing secret")}>
          <Text selectable className="font-mono text-sm text-foreground">
            {webhookSigningSecret}
          </Text>
          <Button label={gt("Copy signing secret")} onPress={() => copy(webhookSigningSecret)} />
        </Field>
      ) : null}
      <Button label={gt("Done")} tone="primary" onPress={props.onClose} />
    </ScrollView>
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
  readonly keyboardType?: "default" | "decimal-pad";
}) {
  return (
    <View className="gap-1.5">
      <Text className="px-1 text-sm text-foreground-muted">{props.label}</Text>
      <AppTextInput
        value={props.value}
        onChangeText={props.onChangeText}
        keyboardType={props.keyboardType}
        className="h-11 text-base"
      />
    </View>
  );
}
