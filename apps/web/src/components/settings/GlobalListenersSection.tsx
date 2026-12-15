import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  EventListener,
  EventUrgency,
  ModelSelection,
  ProjectId,
  ServerProvider,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, RadioIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useAllEnvironmentsEvents } from "../../state/bots";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatListenerActionLabel, unwrapBotCommandResult } from "../bots/bots.logic";
import {
  EventListenerControlsMenu,
  EventListenerToggleSwitch,
} from "../bots/EventListenerControlsMenu";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { EventUrgencyBadge, EventUrgencySelect } from "../EventUrgencyBadge";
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
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const FALSE_ATOM = Atom.make(false);
const EMPTY_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyArray<ServerProvider> | null>(null);

/**
 * Listeners that are not owned by a bot, a channel, or a thread. The useful case today is a
 * pattern that spawns a standalone thread, which needs no bot to exist first.
 */
export function GlobalListenersSection(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentIds = props.environmentIds;
  const eventEntries = useAllEnvironmentsEvents(environmentIds);
  const projects = useProjects();
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener, {
    label: "global listener delete",
  });
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled, {
    label: "global listener toggle",
  });
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener, {
    label: "global listener upsert",
  });
  const activeEnvironmentId = environmentIds[0] ?? null;
  const canCreate = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_ATOM
      : serverEnvironment.upsertEventListener.permissionAtom(activeEnvironmentId),
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const machineLabel = (environmentId: EnvironmentId): string | null => {
    if (props.environments.length <= 1) return null;
    const environment = props.environments.find((item) => item.environmentId === environmentId);
    return environment ? settingsScopeEnvironmentLabel(environment, props.environments) : null;
  };

  const listeners = eventEntries.flatMap((entry) =>
    entry.listeners
      .filter((listener) => listener.owner.kind === "global")
      .map((listener) => ({ environmentId: entry.environmentId, listener })),
  );

  const handleToggle = (
    environmentId: EnvironmentId,
    listener: EventListener,
    enabled: boolean,
    options?: { readonly discardBuffered?: boolean },
  ) => {
    setBusyId(listener.id);
    void setListenerEnabled({
      environmentId,
      input: {
        listenerId: listener.id,
        enabled,
        ...(options?.discardBuffered === true ? { discardBuffered: true } : {}),
      },
    })
      .then((result) => {
        unwrapBotCommandResult(result, gt("Could not update listener"), m);
      })
      .finally(() => setBusyId(null));
  };

  const handleDelete = (environmentId: EnvironmentId, listener: EventListener) => {
    setBusyId(listener.id);
    void deleteListener({ environmentId, input: { listenerId: listener.id } })
      .then((result) => {
        if (unwrapBotCommandResult(result, gt("Could not delete listener"), m) !== null) {
          toastManager.add(stackedThreadToast({ type: "success", title: gt("Listener deleted") }));
        }
      })
      .finally(() => setBusyId(null));
  };

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-foreground">
            <T>Global listeners</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>Start a thread from a matching event without going through a bot.</T>
          </p>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!canCreate || activeEnvironmentId === null}
          onClick={() => setDialogOpen(true)}
        >
          <PlusIcon className="mr-1 size-3" />
          <T>New listener</T>
        </Button>
      </div>
      {listeners.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border/70 bg-card/40 p-4 text-center text-xs text-muted-foreground">
          <T>No global listeners yet.</T>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {listeners.map(({ environmentId, listener }) => (
            <GlobalListenerRow
              key={`${environmentId}:${listener.id}`}
              environmentId={environmentId}
              listener={listener}
              machineLabel={machineLabel(environmentId)}
              busy={busyId === listener.id}
              onToggle={(enabled, options) =>
                handleToggle(environmentId, listener, enabled, options)
              }
              onDelete={() => handleDelete(environmentId, listener)}
            />
          ))}
        </ul>
      )}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>New global listener</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <NewGlobalListenerForm
              key={dialogOpen ? "open" : "closed"}
              environmentId={activeEnvironmentId}
              projects={projects}
              disabled={!canCreate || activeEnvironmentId === null}
              onSubmit={(input) => {
                if (activeEnvironmentId === null) return;
                void upsertListener({ environmentId: activeEnvironmentId, input }).then(
                  (result) => {
                    if (
                      unwrapBotCommandResult(result, gt("Could not create listener"), m) === null
                    ) {
                      return;
                    }
                    toastManager.add(
                      stackedThreadToast({ type: "success", title: gt("Listener created") }),
                    );
                    setDialogOpen(false);
                  },
                );
              }}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </section>
  );
}

function GlobalListenerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly listener: EventListener;
  readonly machineLabel: string | null;
  readonly busy: boolean;
  readonly onToggle: (enabled: boolean, options?: { readonly discardBuffered?: boolean }) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canToggle = useAtomValue(
    serverEnvironment.setEventListenerEnabled.permissionAtom(props.environmentId),
  );
  const canDelete = useAtomValue(
    serverEnvironment.deleteEventListener.permissionAtom(props.environmentId),
  );
  const { listener } = props;

  return (
    <li className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2 py-1.5 text-xs">
      <RadioIcon className="size-3 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <p className="truncate font-medium text-foreground">{listener.name}</p>
          {!listener.enabled ? (
            <span className="shrink-0 text-3xs text-muted-foreground">
              <T>Paused</T>
              {(listener.bufferedCount ?? 0) > 0 ? ` (${listener.bufferedCount})` : null}
            </span>
          ) : null}
          {listener.minUrgency !== undefined && listener.minUrgency > 1 ? (
            <EventUrgencyBadge urgency={listener.minUrgency} className="gap-0.5" />
          ) : null}
          {props.machineLabel ? (
            <span className="shrink-0 text-3xs text-muted-foreground">{props.machineLabel}</span>
          ) : null}
        </div>
        <p className="truncate text-3xs text-muted-foreground">
          <span className="font-mono">{listener.eventTypePattern}</span>
          {" · "}
          {formatListenerActionLabel(listener.action, m)}
        </p>
      </div>
      <EventListenerControlsMenu
        environmentId={props.environmentId}
        listener={listener}
        disabled={props.busy}
      />
      <EventListenerToggleSwitch
        listener={listener}
        variant="icon-button"
        disabled={!canToggle || props.busy}
        onToggle={props.onToggle}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-micro"
        aria-label={gt("Delete {name}", { name: listener.name })}
        disabled={!canDelete || props.busy}
        onClick={props.onDelete}
      >
        <Trash2Icon className="size-3" />
      </Button>
    </li>
  );
}

function NewGlobalListenerForm(props: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly environmentId: EnvironmentId;
    readonly defaultModelSelection?: ModelSelection | null;
  }>;
  readonly disabled: boolean;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly owner: { readonly kind: "global" };
    readonly scope: { readonly kind: "global" };
    readonly eventTypePattern: string;
    readonly minUrgency?: EventUrgency;
    readonly action: {
      readonly kind: "spawn_thread";
      readonly projectId: ProjectId | null;
      readonly modelSelection: ModelSelection;
      readonly title?: string;
      readonly promptTemplate: string;
    };
  }) => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [pattern, setPattern] = useState("*");
  const [minUrgency, setMinUrgency] = useState<EventUrgency>(1);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(null);
  const [promptTemplate, setPromptTemplate] = useState("");

  const providers =
    useAtomValue(
      props.environmentId
        ? serverEnvironment.providersValueAtom(props.environmentId)
        : EMPTY_PROVIDERS_ATOM,
    ) ?? EMPTY_SERVER_PROVIDERS;
  const envSettings = useEnvironmentSettings(props.environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, envSettings, null);
  const environmentProjects =
    props.environmentId === null
      ? []
      : props.projects.filter((project) => project.environmentId === props.environmentId);
  const selectedProjectDefaultModel =
    environmentProjects.find((project) => project.id === projectId)?.defaultModelSelection ?? null;
  const firstAvailableModel: ModelSelection | null = (() => {
    const entry =
      instanceEntries.find((candidate) => candidate.enabled && candidate.models.length > 0) ??
      instanceEntries.find((candidate) => candidate.models.length > 0);
    const firstModel = entry?.models[0];
    return entry && firstModel ? { instanceId: entry.instanceId, model: firstModel.slug } : null;
  })();
  const effectiveModelSelection =
    modelSelection ?? selectedProjectDefaultModel ?? firstAvailableModel;

  const canSubmit =
    !props.disabled &&
    name.trim().length > 0 &&
    pattern.trim().length > 0 &&
    promptTemplate.trim().length > 0 &&
    effectiveModelSelection !== null;

  return (
    <>
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="global-listener-name">
              <T>Name</T>
            </Label>
            <Input
              id="global-listener-name"
              value={name}
              placeholder={gt("Nightly audit")}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="global-listener-pattern">
              <T>Event type pattern</T>
            </Label>
            <Input
              id="global-listener-pattern"
              value={pattern}
              placeholder="timer.*"
              onChange={(event) => setPattern(event.target.value)}
            />
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>
              <T>Minimum event urgency</T>
            </Label>
            <EventUrgencySelect
              value={minUrgency}
              onValueChange={(value) => setMinUrgency(value ?? 1)}
              ariaLabel={gt("Minimum event urgency")}
              disabled={props.disabled}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="global-listener-project">
              <T>Project</T>
            </Label>
            <Select
              value={projectId ?? "__root__"}
              onValueChange={(value) =>
                setProjectId(value === null || value === "__root__" ? null : (value as ProjectId))
              }
            >
              <SelectTrigger id="global-listener-project">
                <SelectValue>
                  {projectId === null
                    ? gt("Workspace root")
                    : (environmentProjects.find((project) => project.id === projectId)?.title ??
                      gt("Workspace root"))}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="__root__">{gt("Workspace root")}</SelectItem>
                {environmentProjects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Label>
              <T>Model</T>
            </Label>
            {props.environmentId && effectiveModelSelection ? (
              <ProviderModelPicker
                environmentId={props.environmentId}
                disabled={props.disabled}
                activeInstanceId={effectiveModelSelection.instanceId}
                model={effectiveModelSelection.model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  envSettings,
                  providers,
                  effectiveModelSelection.instanceId,
                  effectiveModelSelection.model,
                )}
                isComposerOwned={false}
                compact
                onInstanceModelChange={(instanceId, model) =>
                  setModelSelection({ instanceId, model })
                }
              />
            ) : null}
          </div>
          {effectiveModelSelection === null ? (
            <p className="text-2xs text-destructive">
              <T>Configure a provider model on this machine before scheduling a thread.</T>
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor="global-listener-prompt">
            <T>Prompt for the new thread</T>
          </Label>
          <Textarea
            id="global-listener-prompt"
            rows={4}
            value={promptTemplate}
            placeholder={gt("Review what changed since the last run.")}
            onChange={(event) => setPromptTemplate(event.target.value)}
          />
        </div>
      </div>
      <DialogFooter>
        <Button
          type="button"
          size="sm"
          disabled={!canSubmit || effectiveModelSelection === null}
          onClick={() => {
            if (effectiveModelSelection === null) return;
            props.onSubmit({
              name: name.trim(),
              owner: { kind: "global" },
              scope: { kind: "global" },
              eventTypePattern: pattern.trim(),
              ...(minUrgency > 1 ? { minUrgency } : {}),
              action: {
                kind: "spawn_thread",
                projectId,
                modelSelection: effectiveModelSelection,
                promptTemplate: promptTemplate.trim(),
              },
            });
          }}
        >
          <T>Create listener</T>
        </Button>
      </DialogFooter>
    </>
  );
}
