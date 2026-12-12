import { useAtomValue } from "@effect/atom-react";
import {
  buildEventListenerPatchInput,
  type EventListenerControlPatch,
} from "@t3tools/client-runtime/event-listener-controls";
import { eventListenerCapabilities } from "@t3tools/contracts";
import type {
  EnvironmentId,
  EventListener,
  EventListenerAwaitMode,
  EventListenerPauseBehavior,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MoreHorizontalIcon, PauseIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Switch } from "../ui/switch";
import { unwrapBotCommandResult } from "./bots.logic";

const DEBOUNCE_PRESETS: ReadonlyArray<{ readonly value: string; readonly ms: number | null }> = [
  { value: "off", ms: null },
  { value: "5000", ms: 5_000 },
  { value: "30000", ms: 30_000 },
  { value: "120000", ms: 120_000 },
];

const MAX_WAIT_PRESETS: ReadonlyArray<{ readonly value: string; readonly ms: number | null }> = [
  { value: "auto", ms: null },
  { value: "60000", ms: 60_000 },
  { value: "300000", ms: 300_000 },
  { value: "900000", ms: 900_000 },
  { value: "3600000", ms: 3_600_000 },
];

export function EventListenerControlsMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly listener: EventListener;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, listener } = props;
  const [busy, setBusy] = useState(false);
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener, {
    label: "event listener options update",
  });
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "event listener resume",
  });
  const canOperate = useAtomValue(
    serverEnvironment.upsertEventListener.permissionAtom(environmentId),
  );
  const disabled = Boolean(props.disabled) || busy || !canOperate;
  const { canDiscard } = eventListenerCapabilities(listener);
  const bufferedCount = listener.bufferedCount ?? 0;
  const pauseBehavior: EventListenerPauseBehavior = listener.pauseBehavior ?? "buffer";
  const awaitMode: EventListenerAwaitMode = listener.awaitMode ?? "none";
  const blocking = listener.blocking ?? false;
  const debounceValue =
    listener.debounceMs != null &&
    DEBOUNCE_PRESETS.some((preset) => preset.ms === listener.debounceMs)
      ? String(listener.debounceMs)
      : listener.debounceMs != null
        ? String(listener.debounceMs)
        : "off";
  const maxWaitValue = listener.maxWaitMs != null ? String(listener.maxWaitMs) : "auto";

  const applyPatch = (overrides: EventListenerControlPatch) => {
    setBusy(true);
    void upsertListener({
      environmentId,
      input: buildEventListenerPatchInput(listener, overrides),
    })
      .then((result) => unwrapBotCommandResult(result, gt("Could not update listener"), m))
      .finally(() => setBusy(false));
  };

  const resume = (discardBuffered: boolean) => {
    setBusy(true);
    void setListenerEnabled({
      environmentId,
      input: {
        listenerId: listener.id,
        enabled: true,
        ...(discardBuffered ? { discardBuffered: true } : {}),
      },
    })
      .then((result) => unwrapBotCommandResult(result, gt("Could not resume listener"), m))
      .finally(() => setBusy(false));
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-micro"
            disabled={disabled}
            aria-label={gt("Options for {name}", { name: listener.name })}
          >
            <MoreHorizontalIcon className="size-3" />
          </Button>
        }
      />
      <MenuPopup align="end">
        {!listener.enabled && (bufferedCount > 0 || listener.sourceEnvironmentId !== undefined) ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>
                <T>Paused backlog</T>
              </MenuGroupLabel>
              <MenuItem onClick={() => resume(false)}>
                {bufferedCount > 0
                  ? gt("Resume and flush ({count})", { count: bufferedCount })
                  : gt("Deliver backlog")}
              </MenuItem>
              {canDiscard ? (
                <MenuItem onClick={() => resume(true)}>
                  <T>Resume and discard backlog</T>
                </MenuItem>
              ) : null}
            </MenuGroup>
            <MenuSeparator />
          </>
        ) : null}

        <MenuGroup>
          <MenuGroupLabel>
            <T>While paused</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={pauseBehavior}
            onValueChange={(value) => {
              if (value === "buffer" || value === "drop") {
                applyPatch({ pauseBehavior: value });
              }
            }}
          >
            <MenuRadioItem value="buffer">
              <T>Buffer matching events</T>
            </MenuRadioItem>
            <MenuRadioItem value="drop" disabled={!canDiscard}>
              <T>Drop matching events</T>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>

        <MenuSeparator />

        <MenuGroup>
          <MenuGroupLabel>
            <T>Debounce batching</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={debounceValue}
            onValueChange={(value) => {
              const preset = DEBOUNCE_PRESETS.find((item) => item.value === value);
              if (preset) {
                applyPatch({ debounceMs: preset.ms });
              }
            }}
          >
            <MenuRadioItem value="off">
              <T>Immediate</T>
            </MenuRadioItem>
            <MenuRadioItem value="5000">
              <T>5 seconds</T>
            </MenuRadioItem>
            <MenuRadioItem value="30000">
              <T>30 seconds</T>
            </MenuRadioItem>
            <MenuRadioItem value="120000">
              <T>2 minutes</T>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>

        {(listener.debounceMs ?? 0) > 0 ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Max wait</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={maxWaitValue}
                onValueChange={(value) => {
                  const preset = MAX_WAIT_PRESETS.find((item) => item.value === value);
                  if (preset) {
                    applyPatch({ maxWaitMs: preset.ms });
                  }
                }}
              >
                <MenuRadioItem value="auto">
                  <T>Auto (4× debounce)</T>
                </MenuRadioItem>
                <MenuRadioItem value="60000">
                  <T>1 minute</T>
                </MenuRadioItem>
                <MenuRadioItem value="300000">
                  <T>5 minutes</T>
                </MenuRadioItem>
                <MenuRadioItem value="900000">
                  <T>15 minutes</T>
                </MenuRadioItem>
                <MenuRadioItem value="3600000">
                  <T>1 hour</T>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuGroup>
          </>
        ) : null}

        {listener.owner.kind === "thread" ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Wait state</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={awaitMode}
                onValueChange={(value) => {
                  if (value === "none" || value === "working" || value === "snoozed") {
                    applyPatch({ awaitMode: value });
                  }
                }}
              >
                <MenuRadioItem value="none">
                  <T>None</T>
                </MenuRadioItem>
                <MenuRadioItem value="working">
                  <T>Working</T>
                </MenuRadioItem>
                <MenuRadioItem value="snoozed">
                  <T>Snoozed</T>
                </MenuRadioItem>
              </MenuRadioGroup>
              <MenuCheckboxItem
                checked={blocking}
                onCheckedChange={(checked) => applyPatch({ blocking: Boolean(checked) })}
              >
                <T>Block other wakes until fired</T>
              </MenuCheckboxItem>
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function EventListenerToggleSwitch(props: {
  readonly listener: EventListener;
  readonly disabled?: boolean | undefined;
  readonly variant?: "switch" | "icon-button" | undefined;
  readonly onToggle: (enabled: boolean, options?: { readonly discardBuffered?: boolean }) => void;
}) {
  const gt = useGT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const bufferedCount = props.listener.bufferedCount ?? 0;
  const ariaLabel = props.listener.enabled
    ? gt("Pause {name}", { name: props.listener.name })
    : gt("Resume {name}", { name: props.listener.name });

  const handleRequestToggle = (nextEnabled: boolean) => {
    if (
      nextEnabled &&
      eventListenerCapabilities(props.listener).canDiscard &&
      !props.listener.enabled &&
      (bufferedCount > 0 || props.listener.sourceEnvironmentId !== undefined)
    ) {
      setConfirmOpen(true);
      return;
    }
    props.onToggle(nextEnabled);
  };

  return (
    <>
      {props.variant === "icon-button" ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-micro"
          disabled={props.disabled}
          aria-label={ariaLabel}
          onClick={() => handleRequestToggle(!props.listener.enabled)}
        >
          {props.listener.enabled ? (
            <PauseIcon className="size-3" />
          ) : (
            <PlayIcon className="size-3" />
          )}
        </Button>
      ) : (
        <Switch
          checked={props.listener.enabled}
          disabled={props.disabled}
          aria-label={ariaLabel}
          onCheckedChange={handleRequestToggle}
        />
      )}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Resume listener</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {bufferedCount > 0 ? (
                gt("{count} buffered events are waiting. Deliver them now or discard them?", {
                  count: bufferedCount,
                })
              ) : (
                <T>
                  This remote listener may have unpulled events from its peer. Deliver them now or
                  discard them?
                </T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive-outline"
              onClick={() => {
                setConfirmOpen(false);
                props.onToggle(true, { discardBuffered: true });
              }}
            >
              <T>Discard backlog</T>
            </Button>
            <Button
              onClick={() => {
                setConfirmOpen(false);
                props.onToggle(true, { discardBuffered: false });
              }}
            >
              <T>Deliver backlog</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
