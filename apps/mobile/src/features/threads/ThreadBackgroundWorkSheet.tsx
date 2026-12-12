import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  backgroundCommandOutputFile,
  deriveBackgroundWorkDetails,
  followOutputFileCommand,
  type BackgroundWorkDetail,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  toolCallLines,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type EventListener,
  type EventSource,
  type StreamEvent,
  type ThreadId,
  eventSourceCapabilities,
  streamEventCapabilities,
} from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { m as i18nMessages } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { formatCommandError, formatEventTime } from "../bots/botsUi";
import {
  EventListenerControlsRow,
  confirmResumeListenerBacklog,
} from "../bots/EventListenerControlsRow";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { stageCommandTerminalLaunch } from "../terminal/terminalLaunchContext";
import { ThreadCommandOutput, useCommandOutputStreaming } from "./thread-command-output";
import { useVisibleSecondClock } from "./use-visible-second-clock";

const KIND_LABELS = {
  subagent: msg("Subagent"),
  command: msg("Command", { $context: "noun, a running shell command" }),
  monitor: msg("Monitor", { $context: "noun, a background watcher task" }),
  background_task: msg("Background task"),
} as const;

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const target = route.params;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useQuietThreadShell(threadRef);
  const structure = useQuietThreadStructure(threadRef);
  const project = useProject(
    thread ? { environmentId: target.environmentId, projectId: thread.projectId } : null,
  );
  const canOperateTerminal = useEnvironmentScope(target.environmentId, AuthTerminalOperateScope);
  const canOperateEvents = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const threadEvents = useEnvironmentQuery(
    serverEnvironment.eventsLive({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "thread listener toggle",
    reportFailure: false,
  });
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "thread listener delete",
    reportFailure: false,
  });
  const editEvent = useAtomCommand(serverEnvironment.editEvent, {
    label: "thread event pull forward",
    reportFailure: false,
  });
  const cancelEvent = useAtomCommand(serverEnvironment.cancelEvent, {
    label: "thread event cancel",
    reportFailure: false,
  });
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled, {
    label: "thread source toggle",
    reportFailure: false,
  });
  const triggerSourceNow = useAtomCommand(serverEnvironment.triggerEventSourceNow, {
    label: "thread source trigger",
    reportFailure: false,
  });
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource, {
    label: "thread source delete",
    reportFailure: false,
  });
  const ownedListeners = (threadEvents.data?.listeners ?? []).filter(
    (listener) => listener.owner.kind === "thread" && listener.owner.threadId === target.threadId,
  );
  const threadSources = (threadEvents.data?.sources ?? []).filter(
    (source) => source.scope.kind === "thread" && source.scope.threadId === target.threadId,
  );
  const pendingEvents = (threadEvents.data?.upcomingEvents ?? []).filter(
    (event) =>
      (event.status === "pending" || event.status === "paused") &&
      ((event.scope.kind === "thread" && event.scope.threadId === target.threadId) ||
        event.createdByThreadId === target.threadId),
  );
  const toggleListener = (listener: EventListener, enabled: boolean) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    const applyToggle = (discardBuffered?: boolean) => {
      void setListenerEnabled({
        environmentId: target.environmentId,
        input: {
          listenerId: listener.id,
          enabled,
          ...(discardBuffered ? { discardBuffered: true } : {}),
        },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not update listener"),
            formatCommandError(result, i18nMessages, gt("An error occurred.")),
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
  const toggleThreadSource = (source: EventSource, enabled: boolean) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    void setSourceEnabled({
      environmentId: target.environmentId,
      input: { sourceId: source.id, enabled },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not update source"),
          formatCommandError(result, i18nMessages, gt("An error occurred.")),
        );
      }
    });
  };
  const runThreadSourceNow = (source: EventSource) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    void triggerSourceNow({
      environmentId: target.environmentId,
      input: { sourceId: source.id },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not trigger source"),
          formatCommandError(result, i18nMessages, gt("An error occurred.")),
        );
      }
    });
  };
  const removeThreadSource = (source: EventSource) => {
    Dialog.confirm({
      title: gt("Delete source"),
      message: gt("Delete {name}?", { name: source.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
        void deleteSource({
          environmentId: target.environmentId,
          input: { sourceId: source.id },
        }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not delete source"),
              formatCommandError(result, i18nMessages, gt("An error occurred.")),
            );
          }
        });
      },
    });
  };
  const removeListener = (listener: EventListener) => {
    Dialog.confirm({
      title: gt("Delete listener"),
      message: gt("Delete {name}?", { name: listener.name }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
        void deleteListener({
          environmentId: target.environmentId,
          input: { listenerId: listener.id },
        }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not delete listener"),
              formatCommandError(result, i18nMessages, gt("An error occurred.")),
            );
          }
        });
      },
    });
  };
  const pullForwardEvent = (event: StreamEvent) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    void editEvent({
      environmentId: target.environmentId,
      input: { eventId: event.id, pullForward: true },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not deliver event"),
          formatCommandError(result, i18nMessages, gt("An error occurred.")),
        );
      }
    });
  };
  const cancelPendingEvent = (event: StreamEvent) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    void cancelEvent({
      environmentId: target.environmentId,
      input: { eventId: event.id },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not cancel event"),
          formatCommandError(result, i18nMessages, gt("An error occurred.")),
        );
      }
    });
  };
  const work = deriveBackgroundWorkDetails({
    tasks: thread?.pendingBackgroundTasks ?? [],
    turnItems: structure?.projection.turnItems ?? [],
    pullRequests: thread?.pullRequests,
    resolve: m,
  });
  const followOutput = (path: string) => {
    if (
      !project?.workspaceRoot ||
      !readEnvironmentScope(target.environmentId, AuthTerminalOperateScope)
    )
      return;
    void Haptics.selectionAsync();
    const terminalId = nextTerminalId([], uuidv4());
    stageCommandTerminalLaunch({
      target: { ...target, terminalId },
      workspaceRoot: project.workspaceRoot,
      threadShellWorktreePath: thread?.worktreePath ?? null,
      threadDetailWorktreePath: structure?.projection.thread.worktreePath ?? null,
      command: followOutputFileCommand(path),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(target.environmentId),
      threadId: String(target.threadId),
      terminalId,
    });
  };
  const openThread = (threadId: ThreadId) => {
    void Haptics.selectionAsync();
    // A thread replaces the leaf sheet so workspace back navigation still works.
    navigation.dispatch(
      StackActions.replace("Thread", { environmentId: target.environmentId, threadId }),
    );
  };
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {work === null &&
      ownedListeners.length === 0 &&
      threadSources.length === 0 &&
      pendingEvents.length === 0 ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>Nothing running in the background.</T>
        </Text>
      ) : (
        <>
          {work?.details.map((detail) => (
            <BackgroundWorkRow
              key={detail.item.taskId}
              detail={detail}
              target={target}
              onOpen={openThread}
              onFollow={canOperateTerminal && project?.workspaceRoot ? followOutput : undefined}
            />
          ))}
          {ownedListeners.length > 0 ? (
            <View className="mt-4 gap-2">
              <Text className="text-xs font-medium uppercase tracking-wide text-foreground-muted">
                <T>Event listeners</T>
              </Text>
              {ownedListeners.map((listener) => {
                const badges: Array<string> = [listener.eventTypePattern];
                if (listener.awaitMode === "snoozed") badges.push(gt("Snoozed"));
                else if (listener.awaitMode === "working") badges.push(gt("Working"));
                if (listener.blocking) badges.push(gt("Blocking"));
                if (listener.pauseBehavior === "drop") badges.push(gt("Drop paused"));
                if ((listener.bufferedCount ?? 0) > 0) {
                  badges.push(gt("{count} buffered", { count: listener.bufferedCount ?? 0 }));
                }
                if (listener.debounceMs && listener.debounceMs > 0) {
                  badges.push(gt("Debounce {ms}ms", { ms: listener.debounceMs }));
                }
                return (
                  <EventListenerControlsRow
                    key={listener.id}
                    environmentId={target.environmentId}
                    listener={listener}
                    description={badges.join(" · ")}
                    disabled={!canOperateEvents}
                    onToggleEnabled={(enabled) => toggleListener(listener, enabled)}
                    onDelete={() => removeListener(listener)}
                  />
                );
              })}
            </View>
          ) : null}
          {threadSources.length > 0 ? (
            <View className="mt-4 gap-2">
              <Text className="text-xs font-medium uppercase tracking-wide text-foreground-muted">
                <T>Event sources</T>
              </Text>
              {threadSources.map((source) => {
                const caps = eventSourceCapabilities(source);
                const details: Array<string> = [source.config.kind];
                if (source.nextFireAt) details.push(formatEventTime(source.nextFireAt));
                return (
                  <View key={source.id} className="gap-2 border-t border-border/60 py-2.5">
                    {caps.canToggle ? (
                      <ListToggleRow
                        label={source.name}
                        description={details.join(" · ")}
                        value={source.enabled}
                        disabled={!canOperateEvents}
                        onValueChange={(enabled) => toggleThreadSource(source, enabled)}
                      />
                    ) : (
                      <View className="gap-0.5">
                        <Text className="font-t3-medium text-sm text-foreground">
                          {source.name}
                        </Text>
                        <Text className="text-xs text-foreground-muted">{details.join(" · ")}</Text>
                      </View>
                    )}
                    {caps.canTrigger || caps.canDelete ? (
                      <View className="flex-row justify-end gap-2">
                        {caps.canTrigger ? (
                          <Button
                            label={gt("Run now")}
                            size="compact"
                            disabled={!canOperateEvents || !source.enabled}
                            onPress={() => runThreadSourceNow(source)}
                          />
                        ) : null}
                        {caps.canDelete ? (
                          <Button
                            label={gt("Delete")}
                            tone="danger"
                            size="compact"
                            disabled={!canOperateEvents}
                            onPress={() => removeThreadSource(source)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {pendingEvents.length > 0 ? (
            <View className="mt-4 gap-2">
              <Text className="text-xs font-medium uppercase tracking-wide text-foreground-muted">
                <T>Upcoming events</T>
              </Text>
              {pendingEvents.map((event) => {
                const eventCaps = streamEventCapabilities(event);
                return (
                  <View key={event.id} className="gap-2 border-b border-border py-3">
                    <Text className="font-t3-medium text-sm text-foreground">
                      {event.title.trim() || event.eventType}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {`${event.eventType} · ${formatEventTime(event.deliverAt)}`}
                    </Text>
                    {eventCaps.canPullForward || eventCaps.canCancel ? (
                      <View className="flex-row justify-end gap-2">
                        {eventCaps.canPullForward ? (
                          <Button
                            label={gt("Deliver now")}
                            size="compact"
                            disabled={!canOperateEvents}
                            onPress={() => pullForwardEvent(event)}
                          />
                        ) : null}
                        {eventCaps.canCancel ? (
                          <Button
                            label={gt("Cancel")}
                            tone="danger"
                            size="compact"
                            disabled={!canOperateEvents}
                            onPress={() => cancelPendingEvent(event)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Background work")} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function BackgroundWorkElapsed({ startedAtMs }: { readonly startedAtMs: number | null }) {
  const nowMs = useVisibleSecondClock(startedAtMs !== null);
  return startedAtMs === null ? null : (
    <Text className="text-xs text-foreground-muted">
      {` · ${formatDuration(Math.max(0, nowMs - startedAtMs))}`}
    </Text>
  );
}

function BackgroundWorkRow(props: {
  readonly detail: BackgroundWorkDetail;
  readonly target: BackgroundWorkTarget;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onFollow: ((path: string) => void) | undefined;
}) {
  const { item, childThreadId } = props.detail;
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const focused = useIsFocused();
  return (
    <View className="border-b border-border">
      <Pressable
        accessibilityRole={childThreadId === undefined ? "button" : "link"}
        accessibilityLabel={
          childThreadId === undefined
            ? item.label
            : gt("Open subagent {label}", { label: item.label })
        }
        accessibilityState={childThreadId === undefined ? { expanded } : undefined}
        onPress={() => {
          if (childThreadId !== undefined) {
            props.onOpen(childThreadId);
          } else {
            void Haptics.selectionAsync();
            setExpanded((value) => !value);
          }
        }}
        className="active:opacity-70"
      >
        <View className="flex-row items-center gap-3 py-3.5">
          <SymbolView
            name={
              item.kind === "subagent" ? "person.2" : item.kind === "monitor" ? "clock" : "terminal"
            }
            size={15}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <View className="min-w-0 flex-1">
            <Text className="font-t3-medium text-sm text-foreground">{item.label}</Text>
            <Text className="text-xs text-foreground-muted">
              {m(KIND_LABELS[item.kind])}
              <BackgroundWorkElapsed startedAtMs={props.detail.startedAtMs} />
            </Text>
          </View>
          <SymbolView
            name={expanded && childThreadId === undefined ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-icon-subtle"
          />
        </View>
      </Pressable>
      {expanded && focused ? (
        <BackgroundWorkInspection
          detail={props.detail}
          target={props.target}
          onFollow={props.onFollow}
        />
      ) : null}
    </View>
  );
}

function BackgroundWorkInspection(props: {
  readonly detail: BackgroundWorkDetail;
  readonly target: BackgroundWorkTarget;
  readonly onFollow: ((path: string) => void) | undefined;
}) {
  const { detail, target, onFollow } = props;
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const streaming = useCommandOutputStreaming(target.environmentId);
  const item = detail.turnItem;
  const inspectableItem =
    item?.type === "command_execution" || item?.type === "dynamic_tool" ? item : null;
  const needsFetch = inspectableItem !== null && turnItemNeedsDetailFetch(inspectableItem);
  const fetched = useEnvironmentQuery(
    needsFetch
      ? orchestrationEnvironment.turnItem({
          environmentId: target.environmentId,
          input: {
            threadId: inspectableItem.threadId,
            itemId: inspectableItem.id,
            revision: turnItemDetailRevision(inspectableItem),
          },
        })
      : null,
  );
  const shownItem = fetched.data?.item ?? item;
  const commandItem = shownItem?.type === "command_execution" ? shownItem : null;
  const toolItem = shownItem?.type === "dynamic_tool" ? shownItem : null;
  const subagent = shownItem?.type === "subagent" ? shownItem : null;
  const command = commandItem?.input ?? detail.command;
  const description = shownItem?.title?.trim() || detail.item.label;
  const outputFile = detail.outputFile ?? backgroundCommandOutputFile(commandItem?.output);
  const loading = needsFetch && fetched.data === null && fetched.error === null;
  const streamsOutput = streaming && commandItem !== null && outputFile === null && !loading;
  const output = inspectableItem ? turnItemOutputText(fetched.data?.item ?? inspectableItem) : null;
  const toolInput = toolItem ? toolCallLines({ args: toolItem.input }) : null;
  const inputText =
    toolInput?.args?.map(([name, value]) => `${name}: ${value}`).join("\n") ??
    toolInput?.argsText ??
    subagent?.prompt;
  return (
    <View className="gap-3 pb-4 pl-7">
      {description !== command?.trim() ? (
        <Text selectable className="text-sm text-foreground-muted">
          {description}
        </Text>
      ) : null}
      {command ? (
        <View className="rounded-lg bg-subtle p-3">
          <ScrollView horizontal nestedScrollEnabled>
            <Text selectable className="font-mono text-xs leading-normal text-foreground">
              {command}
            </Text>
          </ScrollView>
        </View>
      ) : null}
      {toolItem ? (
        <Text selectable className="font-t3-medium text-xs text-foreground">
          {toolItem.toolName ?? gt("Tool")}
        </Text>
      ) : null}
      {inputText ? (
        <Text selectable className="font-mono text-xs leading-normal text-foreground-muted">
          {inputText}
        </Text>
      ) : null}
      {outputFile !== null ? (
        <>
          <Text className="text-xs text-foreground-muted">
            <T>Output file on this environment</T>
          </Text>
          <Text selectable className="font-mono text-xs text-foreground-muted">
            {outputFile}
          </Text>
          {onFollow ? (
            <Button
              label={gt("Follow in terminal")}
              icon="terminal"
              onPress={() => onFollow(outputFile)}
            />
          ) : null}
        </>
      ) : streamsOutput && commandItem ? (
        <ThreadCommandOutput
          environmentId={target.environmentId}
          threadId={commandItem.threadId}
          itemId={commandItem.id}
          themeAppearance={themeAppearance}
        />
      ) : (
        <ScrollView nestedScrollEnabled className="max-h-60">
          <Text selectable className="font-mono text-2xs leading-normal text-foreground-muted">
            {loading
              ? gt("Loading output…")
              : fetched.error
                ? gt("Couldn't load output: {error}", { error: String(fetched.error) })
                : (output ?? subagent?.progress ?? subagent?.result ?? gt("No output yet."))}
          </Text>
        </ScrollView>
      )}
      <Text selectable className="font-mono text-3xs text-foreground-subtle">
        {gt("Task {taskId}", { taskId: detail.item.taskId })}
      </Text>
    </View>
  );
}
