import {
  buildEventListenerPatchInput,
  type EventListenerControlPatch,
} from "@t3tools/client-runtime/event-listener-controls";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type EventListener,
  type EventListenerAwaitMode,
  eventListenerCapabilities,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatCommandError } from "./botsUi";

const DEBOUNCE_PRESETS: ReadonlyArray<{
  readonly ms: number | null;
  readonly key: string;
  readonly suffix?: string;
}> = [
  { ms: null, key: "off" },
  { ms: 5_000, key: "5s", suffix: "5s" },
  { ms: 30_000, key: "30s", suffix: "30s" },
  { ms: 120_000, key: "2m", suffix: "2m" },
];

const MAX_WAIT_PRESETS: ReadonlyArray<{
  readonly ms: number | null;
  readonly key: string;
  readonly suffix?: string;
}> = [
  { ms: null, key: "auto" },
  { ms: 60_000, key: "1m", suffix: "1m" },
  { ms: 300_000, key: "5m", suffix: "5m" },
  { ms: 900_000, key: "15m", suffix: "15m" },
  { ms: 3_600_000, key: "1h", suffix: "1h" },
];

const RESUME_LISTENER_TITLE = msg("Resume listener");
const RESUME_LISTENER_BODY = msg(
  "{count} buffered events are waiting. Deliver them now or discard them?",
);
const RESUME_REMOTE_LISTENER_BODY = msg(
  "This remote listener may have unpulled events from its peer. Deliver them now or discard them?",
);
const DELIVER_BACKLOG_LABEL = msg("Deliver backlog");
const DISCARD_BACKLOG_LABEL = msg("Discard backlog");
const CANCEL_LABEL = msg("Cancel");

export function EventListenerControlsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly listener: EventListener;
  readonly description: string;
  readonly disabled?: boolean;
  readonly syncExclusiveBotTimerSource?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "event listener toggle",
    reportFailure: false,
  });
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "event listener delete",
    reportFailure: false,
  });
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener, {
    label: "event listener controls update",
    reportFailure: false,
  });

  const { environmentId, listener, disabled = false } = props;
  const canEditWaitState = listener.owner.kind === "thread";
  const caps = eventListenerCapabilities(listener);

  const reportUpdate = (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt("Could not update listener"),
        formatCommandError(result, m, gt("An error occurred.")),
      );
    }
  };
  const listenerInput = {
    listenerId: listener.id,
    ...(props.syncExclusiveBotTimerSource ? { syncExclusiveBotTimerSource: true } : {}),
  };
  const toggle = (enabled: boolean) => {
    const applyToggle = (discardBuffered = false) => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
      void setListenerEnabled({
        environmentId,
        input: { ...listenerInput, enabled, ...(discardBuffered ? { discardBuffered: true } : {}) },
      }).then(reportUpdate);
    };
    const bufferedCount = listener.bufferedCount ?? 0;
    const needsConfirmation = bufferedCount > 0 || listener.sourceEnvironmentId !== undefined;
    if (!enabled || listener.enabled || !caps.canDiscard || !needsConfirmation) {
      applyToggle();
      return;
    }
    const message =
      bufferedCount > 0
        ? m(RESUME_LISTENER_BODY, { count: bufferedCount })
        : m(RESUME_REMOTE_LISTENER_BODY);
    Dialog.alert(m(RESUME_LISTENER_TITLE), message, [
      { text: m(DELIVER_BACKLOG_LABEL), onPress: () => applyToggle() },
      { text: m(DISCARD_BACKLOG_LABEL), style: "destructive", onPress: () => applyToggle(true) },
      { text: m(CANCEL_LABEL), style: "cancel" },
    ]);
  };
  const removeListener = () => {
    Dialog.confirm({
      title: gt("Delete listener"),
      message: gt("Delete {name}?", { name: listener.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void deleteListener({
          environmentId,
          input: listenerInput,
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
  const savePatch = (patch: EventListenerControlPatch) => {
    if (disabled || saving) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const input = buildEventListenerPatchInput(listener, patch);
    setSaving(true);
    void upsertListener({ environmentId, input })
      .then(reportUpdate)
      .finally(() => setSaving(false));
  };

  return (
    <View className="gap-2 border-t border-border/60 py-2.5">
      <ListToggleRow
        label={listener.name}
        description={props.description}
        value={listener.enabled}
        disabled={disabled || !caps.canToggle}
        onValueChange={toggle}
      />
      {caps.canEditControls || caps.canDelete ? (
        <View className="flex-row justify-end gap-2">
          {caps.canEditControls ? (
            <Button
              label={expanded ? gt("Hide controls") : gt("Controls")}
              size="compact"
              disabled={disabled}
              onPress={() => setExpanded((current) => !current)}
            />
          ) : null}
          {caps.canDelete ? (
            <Button
              label={gt("Delete")}
              tone="danger"
              size="compact"
              disabled={disabled}
              onPress={removeListener}
            />
          ) : null}
        </View>
      ) : null}
      {expanded && caps.canEditControls ? (
        <View className="gap-3 rounded-lg bg-surface-muted/40 p-3">
          <View className="gap-1.5">
            <Text className="text-xs font-medium text-foreground-muted">{gt("While paused")}</Text>
            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt("Buffer")}
                size="small"
                selected={(listener.pauseBehavior ?? "buffer") === "buffer"}
                onPress={() => savePatch({ pauseBehavior: "buffer" })}
              />
              {caps.canDiscard ? (
                <Chip
                  label={gt("Drop")}
                  size="small"
                  selected={listener.pauseBehavior === "drop"}
                  onPress={() => savePatch({ pauseBehavior: "drop" })}
                />
              ) : null}
            </View>
          </View>
          <View className="gap-1.5">
            <Text className="text-xs font-medium text-foreground-muted">{gt("Debounce")}</Text>
            <View className="flex-row flex-wrap gap-2">
              {DEBOUNCE_PRESETS.map((preset) => (
                <Chip
                  key={preset.key}
                  label={preset.suffix ?? gt("Off")}
                  size="small"
                  selected={(listener.debounceMs ?? null) === preset.ms}
                  onPress={() => savePatch({ debounceMs: preset.ms })}
                />
              ))}
            </View>
          </View>
          {(listener.debounceMs ?? 0) > 0 ? (
            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground-muted">{gt("Max wait")}</Text>
              <View className="flex-row flex-wrap gap-2">
                {MAX_WAIT_PRESETS.map((preset) => (
                  <Chip
                    key={preset.key}
                    label={preset.suffix ?? gt("Auto")}
                    size="small"
                    selected={(listener.maxWaitMs ?? null) === preset.ms}
                    onPress={() => savePatch({ maxWaitMs: preset.ms })}
                  />
                ))}
              </View>
            </View>
          ) : null}
          {canEditWaitState ? (
            <>
              <View className="gap-1.5">
                <Text className="text-xs font-medium text-foreground-muted">{gt("Wait mode")}</Text>
                <View className="flex-row flex-wrap gap-2">
                  {(
                    [
                      ["none", gt("None")],
                      ["working", gt("Working")],
                      ["snoozed", gt("Snoozed")],
                    ] as ReadonlyArray<[EventListenerAwaitMode, string]>
                  ).map(([mode, label]) => (
                    <Chip
                      key={mode}
                      label={label}
                      size="small"
                      selected={(listener.awaitMode ?? "none") === mode}
                      onPress={() => savePatch({ awaitMode: mode })}
                    />
                  ))}
                </View>
              </View>
              <ListToggleRow
                label={gt("Block other wakes")}
                description={gt("Hold other thread wakes until this listener fires")}
                value={listener.blocking === true}
                disabled={disabled || saving}
                onValueChange={(blocking) => savePatch({ blocking })}
              />
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
