import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  eventListenerCapabilities,
  eventSourceCapabilities,
  streamEventCapabilities,
  type AutomationId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, CalendarClockIcon, PlayIcon, RadioIcon, ZapIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";

import {
  formatEventSourceDisplayName,
  formatListenerActionLabel,
  formatRelativeFutureTime,
  parseNowMinuteMs,
} from "../bots/bots.logic";
import { EventUrgencyBadge } from "../EventUrgencyBadge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

const FALSE_ATOM = Atom.make(false);

export function AutomationInspectPanel(props: {
  readonly automationId: AutomationId;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = parseNowMinuteMs(useNowMinute());
  const { environment, connectedEnvironments } = useSettingsScope();
  const environmentId =
    props.environmentId ??
    environment?.environmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;

  const eventsQuery = useEnvironmentQuery(
    environmentId
      ? serverEnvironment.eventsLive({
          environmentId,
          input: {},
        })
      : null,
    m,
  );
  const canOperate = useAtomValue(
    environmentId !== null
      ? serverEnvironment.setAutomationEnabled.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const canTrigger = useAtomValue(
    environmentId !== null
      ? serverEnvironment.triggerEventSourceNow.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const setAutomationEnabled = useAtomCommand(serverEnvironment.setAutomationEnabled, {
    label: "automation toggle",
  });
  const triggerSourceNow = useAtomCommand(serverEnvironment.triggerEventSourceNow, {
    label: "automation source trigger",
  });
  const editEvent = useAtomCommand(serverEnvironment.editEvent, {
    label: "automation event pull forward",
  });
  const cancelEvent = useAtomCommand(serverEnvironment.cancelEvent, {
    label: "automation event cancel",
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const snapshot = eventsQuery.data;
  const automation = (snapshot?.automations ?? []).find(
    (candidate) => candidate.id === props.automationId,
  );
  const sources = (snapshot?.sources ?? []).filter(
    (source) => source.automationId === props.automationId,
  );
  const listeners = (snapshot?.listeners ?? []).filter(
    (listener) => listener.automationId === props.automationId,
  );
  const sourceIds = new Set(sources.map((source) => source.id));
  const pendingEvents = (snapshot?.upcomingEvents ?? []).filter(
    (event) =>
      (event.status === "pending" || event.status === "paused") &&
      event.sourceId !== null &&
      sourceIds.has(event.sourceId),
  );

  const run = async (
    id: string,
    errorTitle: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    successTitle?: string,
  ) => {
    if (busyId !== null || environmentId === null) return;
    setBusyId(id);
    const result = await command();
    setBusyId(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: errorTitle,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            String(squashAtomCommandFailure(result)),
        }),
      );
      return;
    }
    if (successTitle !== undefined) {
      toastManager.add(stackedThreadToast({ type: "success", title: successTitle }));
    }
  };

  return (
    <SettingsPageContainer width="wide">
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            if (typeof window !== "undefined" && window.history.length > 1) {
              window.history.back();
              return;
            }
            void navigate({ to: "/settings/event-sources" });
          }}
        >
          <ArrowLeftIcon className="mr-1 size-3.5" />
          <T>Back</T>
        </Button>
      </div>

      {environmentId === null ? (
        <p className="text-sm text-muted-foreground">
          <T>No environment is connected.</T>
        </p>
      ) : eventsQuery.error !== null ? (
        <p className="text-sm text-destructive">
          <T>
            Could not load automation: <Var>{eventsQuery.error}</Var>
          </T>
        </p>
      ) : automation === undefined ? (
        <p className="text-sm text-muted-foreground">
          <T>Automation not found.</T>
        </p>
      ) : (
        <>
          <SettingsSection
            title={automation.name}
            variant="plain"
            headerAction={
              <Switch
                checked={automation.enabled}
                disabled={!canOperate || busyId !== null}
                aria-label={
                  automation.enabled
                    ? gt("Pause {name}", { name: automation.name })
                    : gt("Resume {name}", { name: automation.name })
                }
                onCheckedChange={(enabled) =>
                  void run(`automation:${automation.id}`, gt("Could not update automation"), () =>
                    setAutomationEnabled({
                      environmentId,
                      input: { automationId: automation.id, enabled },
                    }),
                  )
                }
              />
            }
          >
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                {gt("{sources} sources · {listeners} listeners", {
                  sources: sources.length,
                  listeners: listeners.length,
                })}
              </p>
              <CentralSection
                title={gt("Event sources ({count})", { count: sources.length })}
                empty={gt("No event sources in this automation.")}
                isEmpty={sources.length === 0}
              >
                <ul className="space-y-1.5">
                  {sources.map((source) => {
                    const caps = eventSourceCapabilities(source);
                    const canFire = caps.canTrigger && source.enabled && canTrigger;
                    return (
                      <li
                        key={source.id}
                        className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                      >
                        <CalendarClockIcon className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {formatEventSourceDisplayName(source, m)}
                            </span>
                            <Badge size="sm" variant="outline">
                              {source.config.kind}
                            </Badge>
                            {!source.enabled ? (
                              <Badge size="sm" variant="outline">
                                <T>Paused</T>
                              </Badge>
                            ) : null}
                            <EventUrgencyBadge urgency={source.defaultUrgency} />
                          </div>
                          <p className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                            {source.config.eventType ?? source.name}
                          </p>
                        </div>
                        {caps.canTrigger ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canFire || busyId !== null}
                            onClick={() =>
                              void run(
                                `source:${source.id}`,
                                gt("Could not trigger event source"),
                                () =>
                                  triggerSourceNow({
                                    environmentId,
                                    input: { sourceId: source.id },
                                  }),
                                gt("Event source triggered"),
                              )
                            }
                          >
                            <ZapIcon className="mr-1 size-3" />
                            <T>Trigger now</T>
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </CentralSection>

              <CentralSection
                title={gt("Listeners ({count})", { count: listeners.length })}
                empty={gt("No listeners in this automation.")}
                isEmpty={listeners.length === 0}
              >
                <ul className="space-y-1.5">
                  {listeners.map((listener) => {
                    const caps = eventListenerCapabilities(listener);
                    return (
                      <li
                        key={listener.id}
                        className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                      >
                        <RadioIcon className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {listener.name}
                            </span>
                            {!listener.enabled ? (
                              <Badge size="sm" variant="outline">
                                <T>Paused</T>
                              </Badge>
                            ) : null}
                            {listener.minUrgency !== undefined && listener.minUrgency > 1 ? (
                              <EventUrgencyBadge urgency={listener.minUrgency} />
                            ) : null}
                          </div>
                          <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                            <span className="font-mono">{listener.eventTypePattern}</span>
                            {" · "}
                            {formatListenerActionLabel(listener.action, m)}
                          </p>
                        </div>
                        {caps.canEditControls ? (
                          <Badge size="sm" variant="secondary">
                            <T>Listener</T>
                          </Badge>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </CentralSection>

              {pendingEvents.length > 0 ? (
                <CentralSection
                  title={gt("Pending events ({count})", { count: pendingEvents.length })}
                  empty=""
                  isEmpty={false}
                >
                  <ul className="space-y-1.5">
                    {pendingEvents.map((event) => {
                      const caps = streamEventCapabilities(event);
                      const fireAtMs = Date.parse(event.deliverAt);
                      return (
                        <li
                          key={event.id}
                          className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                        >
                          <RadioIcon className="size-4 shrink-0 text-muted-foreground" />
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {event.title.trim() || event.eventType}
                            </span>
                            <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                              <EventUrgencyBadge urgency={event.urgency} />
                              <span>
                                {Number.isFinite(fireAtMs)
                                  ? formatRelativeFutureTime(fireAtMs, nowMs, m)
                                  : event.deliverAt}
                              </span>
                            </span>
                          </div>
                          {caps.canPullForward ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!canOperate || busyId !== null}
                              onClick={() =>
                                void run(
                                  `event:${event.id}`,
                                  gt("Could not pull event forward"),
                                  () =>
                                    editEvent({
                                      environmentId,
                                      input: { eventId: event.id, pullForward: true },
                                    }),
                                  gt("Event delivered"),
                                )
                              }
                            >
                              <PlayIcon className="mr-1 size-3" />
                              <T>Pull forward</T>
                            </Button>
                          ) : null}
                          {caps.canCancel ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={!canOperate || busyId !== null}
                              onClick={() =>
                                void run(
                                  `event:${event.id}:cancel`,
                                  gt("Could not cancel event"),
                                  () =>
                                    cancelEvent({
                                      environmentId,
                                      input: { eventId: event.id },
                                    }),
                                )
                              }
                            >
                              <T>Cancel</T>
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </CentralSection>
              ) : null}
            </div>
          </SettingsSection>
        </>
      )}
    </SettingsPageContainer>
  );
}

function CentralSection(props: {
  readonly title: string;
  readonly empty: string;
  readonly isEmpty: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-foreground">{props.title}</h3>
      {props.isEmpty ? (
        <p className="text-xs text-muted-foreground">{props.empty}</p>
      ) : (
        props.children
      )}
    </section>
  );
}
