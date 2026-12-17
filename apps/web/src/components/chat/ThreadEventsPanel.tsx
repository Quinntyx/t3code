import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { CalendarClockIcon, PlayIcon, RadioIcon, Settings2Icon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  eventListenerCapabilities,
  eventSourceCapabilities,
  streamEventCapabilities,
  type EnvironmentId,
  type EventListener,
  type EventSource,
  type StreamEvent,
  type ThreadId,
} from "@t3tools/contracts";

import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  formatEventSourceDisplayName,
  formatRelativeFutureTime,
  parseNowMinuteMs,
} from "../bots/bots.logic";
import {
  EventListenerControlsMenu,
  EventListenerToggleSwitch,
} from "../bots/EventListenerControlsMenu";
import { EventUrgencyBadge } from "../EventUrgencyBadge";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

/**
 * Everything the Event Bus knows about this thread: its recurring sources, its pending one-off
 * events, and the listeners it owns. Renders nothing until one of the three exists.
 */
export function ThreadEventsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const eventsQuery = useEnvironmentQuery(
    serverEnvironment.eventsLive({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
    m,
  );
  const canOperate = useAtomValue(
    serverEnvironment.setEventSourceEnabled.permissionAtom(props.environmentId),
  );
  const setSourceEnabled = useAtomCommand(serverEnvironment.setEventSourceEnabled, {
    label: "thread event source toggle",
  });
  const triggerSourceNow = useAtomCommand(serverEnvironment.triggerEventSourceNow, {
    label: "thread event source run now",
  });
  const deleteSource = useAtomCommand(serverEnvironment.deleteEventSource, {
    label: "thread event source delete",
  });
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "thread event listener toggle",
  });
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "thread event listener delete",
  });
  const editEvent = useAtomCommand(serverEnvironment.editEvent, {
    label: "thread event pull forward",
  });
  const cancelEvent = useAtomCommand(serverEnvironment.cancelEvent, {
    label: "thread event cancel",
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const snapshot = eventsQuery.data;
  const sources = (snapshot?.sources ?? []).filter(
    (source) => source.scope.kind === "thread" && source.scope.threadId === props.threadId,
  );
  const pendingEvents = (snapshot?.upcomingEvents ?? []).filter(
    (event) =>
      (event.status === "pending" || event.status === "paused") &&
      ((event.scope.kind === "thread" && event.scope.threadId === props.threadId) ||
        event.createdByThreadId === props.threadId),
  );
  const listeners = (snapshot?.listeners ?? []).filter(
    (listener) => listener.owner.kind === "thread" && listener.owner.threadId === props.threadId,
  );

  if (
    eventsQuery.error === null &&
    sources.length === 0 &&
    pendingEvents.length === 0 &&
    listeners.length === 0
  ) {
    return null;
  }

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const run = async (
    id: string,
    errorTitle: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    successTitle?: string,
  ) => {
    if (busyId !== null || !canOperate) return;
    setBusyId(id);
    const result = await command();
    setBusyId(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      reportFailure(errorTitle, squashAtomCommandFailure(result));
      return;
    }
    if (successTitle !== undefined) {
      toastManager.add(stackedThreadToast({ type: "success", title: successTitle }));
    }
  };

  const rowActionsDisabled = !canOperate || busyId !== null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-events-heading"
      title={gt("Events")}
      data-thread-events-panel
      actions={
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Open the event queue")}
                onClick={() =>
                  void navigate({
                    to: "/settings/event-queue",
                    search: { environmentId: props.environmentId },
                  })
                }
              >
                <Settings2Icon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>
            <T>Open the event queue</T>
          </TooltipPopup>
        </Tooltip>
      }
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {sources.map((source) => (
          <SourceRow
            key={source.id}
            source={source}
            disabled={rowActionsDisabled}
            onToggle={(enabled) =>
              void run(`source:${source.id}`, gt("Could not update event source"), () =>
                setSourceEnabled({
                  environmentId: props.environmentId,
                  input: { sourceId: source.id, enabled },
                }),
              )
            }
            onTrigger={() =>
              void run(
                `source:${source.id}`,
                gt("Could not trigger event source"),
                () =>
                  triggerSourceNow({
                    environmentId: props.environmentId,
                    input: { sourceId: source.id },
                  }),
                gt("Event source triggered"),
              )
            }
            onDelete={() =>
              void run(`source:${source.id}`, gt("Could not delete event source"), () =>
                deleteSource({
                  environmentId: props.environmentId,
                  input: { sourceId: source.id },
                }),
              )
            }
          />
        ))}
        {pendingEvents.map((event) => (
          <PendingEventRow
            key={event.id}
            event={event}
            nowMs={nowMs}
            disabled={rowActionsDisabled}
            onPullForward={() =>
              void run(
                `event:${event.id}`,
                gt("Could not pull event forward"),
                () =>
                  editEvent({
                    environmentId: props.environmentId,
                    input: { eventId: event.id, pullForward: true },
                  }),
                gt("Event delivered"),
              )
            }
            onCancel={() =>
              void run(`event:${event.id}`, gt("Could not cancel event"), () =>
                cancelEvent({
                  environmentId: props.environmentId,
                  input: { eventId: event.id },
                }),
              )
            }
          />
        ))}
        {listeners.map((listener) => (
          <ListenerRow
            key={listener.id}
            environmentId={props.environmentId}
            listener={listener}
            disabled={rowActionsDisabled}
            onToggle={(enabled, options) =>
              void run(`listener:${listener.id}`, gt("Could not update event listener"), () =>
                setListenerEnabled({
                  environmentId: props.environmentId,
                  input: {
                    listenerId: listener.id,
                    enabled,
                    ...(options?.discardBuffered === true ? { discardBuffered: true } : {}),
                  },
                }),
              )
            }
            onDelete={() =>
              void run(`listener:${listener.id}`, gt("Could not delete event listener"), () =>
                deleteListener({
                  environmentId: props.environmentId,
                  input: { listenerId: listener.id },
                }),
              )
            }
          />
        ))}
      </ul>
      {/* Kept last: the details card treats a section whose last child is empty as empty. */}
      {eventsQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          <T>
            Could not load events: <Var>{eventsQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}

function SourceRow(props: {
  readonly source: EventSource;
  readonly disabled: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onTrigger: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const caps = eventSourceCapabilities(props.source);
  return (
    <li
      className={cn(
        "group flex items-center gap-1 rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground/80">
          {formatEventSourceDisplayName(props.source, m)}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 truncate text-2xs text-muted-foreground">
          <EventUrgencyBadge urgency={props.source.defaultUrgency} className="gap-0.5" />
          <span className="truncate font-mono">{props.source.name}</span>
        </span>
      </div>
      {caps.canTrigger ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Trigger {name} now", { name: props.source.name })}
                disabled={props.disabled || !props.source.enabled}
                onClick={props.onTrigger}
              >
                <PlayIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>
            <T>Trigger now</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {caps.canDelete ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Delete {name}", { name: props.source.name })}
                disabled={props.disabled}
                onClick={props.onDelete}
              >
                <Trash2Icon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>
            <T>Delete event source</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {caps.canToggle ? (
        <Switch
          checked={props.source.enabled}
          disabled={props.disabled}
          aria-label={
            props.source.enabled
              ? gt("Pause {name}", { name: props.source.name })
              : gt("Resume {name}", { name: props.source.name })
          }
          onCheckedChange={props.onToggle}
        />
      ) : null}
    </li>
  );
}

function PendingEventRow(props: {
  readonly event: StreamEvent;
  readonly nowMs: number;
  readonly disabled: boolean;
  readonly onPullForward: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const fireAtMs = Date.parse(props.event.deliverAt);
  return (
    <li
      className={cn(
        "group flex items-center gap-1 rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <RadioIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground/80">
          {props.event.title.trim() || props.event.eventType}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 truncate text-2xs text-muted-foreground">
          <EventUrgencyBadge urgency={props.event.urgency} className="gap-0.5" />
          <span className="truncate">
            {Number.isFinite(fireAtMs)
              ? formatRelativeFutureTime(fireAtMs, props.nowMs, m)
              : props.event.deliverAt}
          </span>
        </span>
      </div>
      {(() => {
        const eventCaps = streamEventCapabilities(props.event);
        return (
          <>
            {eventCaps.canPullForward ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={props.disabled}
                      onClick={props.onPullForward}
                    >
                      <T>Pull forward</T>
                    </Button>
                  }
                />
                <TooltipPopup>
                  <T>Deliver this event now</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {eventCaps.canCancel ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Cancel {title}", {
                        title: props.event.title.trim() || props.event.eventType,
                      })}
                      disabled={props.disabled}
                      onClick={props.onCancel}
                    >
                      <Trash2Icon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                />
                <TooltipPopup>
                  <T>Cancel event</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </>
        );
      })()}
    </li>
  );
}

function ListenerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly listener: EventListener;
  readonly disabled: boolean;
  readonly onToggle: (enabled: boolean, options?: { readonly discardBuffered?: boolean }) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const awaitMode = props.listener.awaitMode ?? "none";
  const caps = eventListenerCapabilities(props.listener);
  return (
    <li
      className={cn(
        "group flex items-center gap-1 rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <RadioIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground/80">
          {props.listener.name}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 truncate text-2xs text-muted-foreground">
          <span className="truncate font-mono">{props.listener.eventTypePattern}</span>
          {props.listener.minUrgency !== undefined && props.listener.minUrgency > 1 ? (
            <EventUrgencyBadge urgency={props.listener.minUrgency} className="gap-0.5" />
          ) : null}
          {awaitMode !== "none" ? (
            <span className="shrink-0 rounded bg-muted px-1 text-3xs">
              {awaitMode === "snoozed" ? <T>Snoozed</T> : <T>Working</T>}
            </span>
          ) : null}
          {props.listener.blocking ? (
            <span className="shrink-0 rounded bg-muted px-1 text-3xs">
              <T>Blocking</T>
            </span>
          ) : null}
          {(props.listener.bufferedCount ?? 0) > 0 ? (
            <span className="shrink-0 rounded bg-muted px-1 text-3xs">
              {gt("{count} buffered", { count: props.listener.bufferedCount ?? 0 })}
            </span>
          ) : null}
          {props.listener.once ? (
            <span className="shrink-0 rounded bg-muted px-1 text-3xs">
              <T>Once</T>
            </span>
          ) : null}
        </span>
      </div>
      {caps.canEditControls ? (
        <EventListenerControlsMenu
          environmentId={props.environmentId}
          listener={props.listener}
          disabled={props.disabled}
        />
      ) : null}
      {caps.canToggle ? (
        <EventListenerToggleSwitch
          listener={props.listener}
          disabled={props.disabled}
          onToggle={props.onToggle}
        />
      ) : null}
      {caps.canDelete ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Delete {name}", { name: props.listener.name })}
                disabled={props.disabled}
                onClick={props.onDelete}
              >
                <Trash2Icon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>
            <T>Delete listener</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}
