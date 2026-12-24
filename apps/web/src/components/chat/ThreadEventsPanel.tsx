import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, Var, useGT, useMessages } from "gt-react";
import { CalendarClockIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

/**
 * Automations owned by this thread. Each row is a container of event sources and listeners; the
 * inspect screen shows its parts and can trigger individual sources early.
 */
export function ThreadEventsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const eventsQuery = useEnvironmentQuery(
    serverEnvironment.eventsLive({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
    m,
  );
  const canOperate = useAtomValue(
    serverEnvironment.setAutomationEnabled.permissionAtom(props.environmentId),
  );
  const setAutomationEnabled = useAtomCommand(serverEnvironment.setAutomationEnabled, {
    label: "thread automation toggle",
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const snapshot = eventsQuery.data;
  const automations = (snapshot?.automations ?? []).filter(
    (automation) =>
      automation.owner.kind === "thread" && automation.owner.threadId === props.threadId,
  );

  if (eventsQuery.error === null && automations.length === 0) {
    return null;
  }

  const run = async (
    id: string,
    errorTitle: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busyId !== null || !canOperate) return;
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
    }
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-automations-heading"
      title={gt("Automations")}
      data-thread-automations-panel
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {automations.map((automation) => {
          const sources = (snapshot?.sources ?? []).filter(
            (source) => source.automationId === automation.id,
          );
          const listeners = (snapshot?.listeners ?? []).filter(
            (listener) => listener.automationId === automation.id,
          );
          return (
            <li
              key={automation.id}
              className={`group flex items-center gap-1 rounded-lg py-1.5 ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}`}
            >
              <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <div className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground/80">
                  {automation.name}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 truncate text-2xs text-muted-foreground">
                  {gt("{sources} sources", { sources: sources.length })}
                  <span aria-hidden="true">·</span>
                  {gt("{listeners} listeners", { listeners: listeners.length })}
                </span>
              </div>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Inspect {name}", { name: automation.name })}
                      onClick={() =>
                        void navigate({
                          to: "/settings/automations/$automationId",
                          params: { automationId: automation.id },
                          search: { environmentId: props.environmentId },
                        })
                      }
                    >
                      <Settings2Icon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                />
                <TooltipPopup>
                  <T>Inspect automation</T>
                </TooltipPopup>
              </Tooltip>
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
                      environmentId: props.environmentId,
                      input: { automationId: automation.id, enabled },
                    }),
                  )
                }
              />
            </li>
          );
        })}
      </ul>
      {/* Kept last: the details card treats a section whose last child is empty as empty. */}
      {eventsQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          <T>
            Could not load automations: <Var>{eventsQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
