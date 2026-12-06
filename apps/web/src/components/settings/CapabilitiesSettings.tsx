import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogInstallInput,
  type McpServerRuntimeState,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { parseMcpRegistration, type ParsedMcpRegistration } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  defaultToolName,
  groupInstalledServers,
  missingSettings,
  newServerId,
  readCustomServer,
  validateEntry,
  type CustomServerRead,
} from "./CapabilitiesSettings.logic";
import { McpDirectory } from "./McpDirectory";
import { useMcpServerUpdates } from "./mcpServerUpdate";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useUpdateScopedSettings } from "./useScopedSettings";

const EMPTY_STATES = Atom.make<
  ReadonlyArray<{ servers: ReadonlyArray<McpServerRuntimeState> } | null>
>([]).pipe(Atom.withLabel("web:mcp-runtime-states:empty"));

const runtimeStatesAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  const states = environmentIds.map((environmentId) =>
    serverEnvironment.mcpServerStates({ environmentId, input: {} }),
  );
  return Atom.make((get) =>
    states.map((state) => AsyncResult.getOrElse(get(state), () => null)),
  ).pipe(Atom.withLabel("web:mcp-runtime-states"));
});

/** Each environment's server runtimes, so a row can label the copy that lives there. */
function useMcpRuntimeStates(environmentIds: ReadonlyArray<EnvironmentId>) {
  const rows = useAtomValue(
    environmentIds.length === 0 ? EMPTY_STATES : runtimeStatesAtom(JSON.stringify(environmentIds)),
  );
  return (environmentId: EnvironmentId, id: string) => {
    const index = environmentIds.indexOf(environmentId);
    const servers = (index === -1 ? null : rows[index])?.servers ?? [];
    return servers.find((state) => state.id === id);
  };
}

export function CapabilitiesSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const stateOf = useMcpRuntimeStates(targets.map((target) => target.environmentId));
  // One environment, chosen or the only one, lists its servers with their pages and updates.
  const sole = targets.length === 1 ? targets[0] : undefined;
  const single = sole !== undefined;
  const entries = sole?.settings.registeredMcpServers ?? [];
  const grouped = groupInstalledServers(
    targets.map((target) => ({
      environmentId: target.environmentId,
      entries: target.settings.registeredMcpServers,
    })),
  );
  const labelOf = (environmentId: EnvironmentId) =>
    targets.find((target) => target.environmentId === environmentId)?.label ?? environmentId;

  const install = useAtomCommand(serverEnvironment.installMcpServer, { reportFailure: true });
  const removeServer = useAtomCommand(serverEnvironment.removeMcpServer, { reportFailure: true });
  const remove = (id: string, environmentIds: ReadonlyArray<EnvironmentId>) => {
    for (const environmentId of environmentIds) {
      // An environment this connection may only read keeps its copy.
      if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) continue;
      void removeServer({ environmentId, input: { id } });
    }
  };
  const writable = targets.filter((target) =>
    readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
  );
  const status = (environmentId: EnvironmentId, entry: RegisteredMcpServerEntry) => (
    <ServerStatus
      enabled={entry.enabled}
      waiting={isWaiting(entry)}
      state={stateOf(environmentId, entry.id)}
    />
  );

  return (
    <SettingsPageContainer>
      <McpDirectory />

      <SettingsSection id="capabilities" title={gt("Installed")}>
        {sole !== undefined
          ? entries.map((entry) => (
              <SettingsRow
                key={entry.id}
                id={`mcp-server-${entry.id}`}
                title={
                  <Link
                    to="/settings/mcp/$serverId"
                    params={{ serverId: entry.id }}
                    className="hover:underline"
                  >
                    {entry.name}
                  </Link>
                }
                description={
                  <>
                    {gt("Agents call its tools as {pattern}.", {
                      pattern: `${entry.toolName}_<tool>`,
                    })}{" "}
                    <UpdateLink environmentId={sole.environmentId} id={entry.id} />
                  </>
                }
                status={status(sole.environmentId, entry)}
                control={
                  <Switch
                    checked={entry.enabled}
                    onCheckedChange={(enabled) =>
                      updateSettings({ registeredMcpServers: { [entry.id]: { enabled } } })
                    }
                    aria-label={gt("Run {name}", { name: entry.name })}
                  />
                }
                resetAction={
                  <RemoveButton
                    name={entry.name}
                    onClick={() => remove(entry.id, [sole.environmentId])}
                  />
                }
              />
            ))
          : grouped.map((row) => {
              const badges = row.environments.flatMap(({ environmentId, entry }) => {
                const state = stateOf(environmentId, entry.id);
                const label = statusLabel(gt, state, entry.enabled, isWaiting(entry));
                return label === null ? [] : [{ environmentId, entry, state, label }];
              });
              return (
                <SettingsRow
                  key={row.id}
                  title={row.name}
                  status={
                    badges.length === 0 ? undefined : (
                      <div className="flex flex-wrap justify-end gap-1">
                        {badges.map(({ environmentId, entry, state, label }) => (
                          <StatusBadge
                            key={environmentId}
                            variant={statusVariant(state, entry.enabled, isWaiting(entry))}
                            note={entry.enabled ? state?.error : undefined}
                          >
                            {labelOf(environmentId)} · {label}
                          </StatusBadge>
                        ))}
                      </div>
                    )
                  }
                  control={
                    <Switch
                      checked={row.environments.every(({ entry }) => entry.enabled)}
                      onCheckedChange={(enabled) =>
                        updateSettings({ registeredMcpServers: { [row.id]: { enabled } } })
                      }
                      aria-label={gt("Run {name}", { name: row.name })}
                    />
                  }
                  resetAction={
                    <RemoveButton
                      name={row.name}
                      onClick={() =>
                        remove(
                          row.id,
                          row.environments.map(({ environmentId }) => environmentId),
                        )
                      }
                    />
                  }
                />
              );
            })}
        {single ? null : (
          <SettingsRow
            {...searchableSetting("registered-servers")}
            description={gt("Choose one environment to change a server's settings or sign it in.")}
          />
        )}
        {single && entries.length === 0 ? (
          <SettingsRow
            {...searchableSetting("registered-servers")}
            description={gt("No MCP servers are installed on this environment yet.")}
          />
        ) : null}
      </SettingsSection>

      <AddServerForm
        // Checked against every environment it is added to, so no prefix or id repeats on any of them.
        existing={targets.flatMap((target) => target.settings.registeredMcpServers)}
        writable={writable.map((target) => target.label)}
        onAdd={async (input) => {
          const results = await Promise.all(
            writable.map(({ environmentId }) => install({ environmentId, input })),
          );
          return results.every((result) => result._tag === "Success");
        }}
      />
    </SettingsPageContainer>
  );
}

/** A server switched on that cannot start until a required setting is filled in. */
const isWaiting = (entry: RegisteredMcpServerEntry) =>
  entry.enabled && missingSettings(entry.view?.fields ?? [], entry.config).length > 0;

/**
 * The badge text for a server, or null when this environment has not reported its runtime yet, so
 * an unknown phase does not read as a server stuck starting.
 */
const statusLabel = (
  gt: (message: string) => string,
  state: McpServerRuntimeState | undefined,
  enabled: boolean,
  waiting: boolean,
): string | null => {
  if (!enabled) return gt("Off");
  if (waiting) return gt("Needs settings");
  if (state === undefined) return null;
  switch (state.phase) {
    case "running":
      return gt("Running");
    case "needs-sign-in":
      return gt("Needs sign-in");
    case "error":
      return gt("Error");
    case "starting":
      return gt("Starting");
    default:
      return gt("Off");
  }
};

const statusVariant = (
  state: McpServerRuntimeState | undefined,
  enabled: boolean,
  waiting: boolean,
) => {
  if (!enabled || state?.phase === "stopped") return "outline" as const;
  if (waiting) return "warning" as const;
  switch (state?.phase) {
    case "running":
      return "success" as const;
    case "needs-sign-in":
      return "warning" as const;
    case "error":
      return "error" as const;
    default:
      return "info" as const;
  }
};

function ServerStatus({
  enabled,
  waiting,
  state,
}: {
  readonly enabled: boolean;
  readonly waiting: boolean;
  readonly state: McpServerRuntimeState | undefined;
}) {
  const gt = useGT();
  const label = statusLabel(gt, state, enabled, waiting);
  if (label === null) return null;
  return (
    <StatusBadge
      variant={statusVariant(state, enabled, waiting)}
      note={enabled ? state?.error : undefined}
    >
      {label}
    </StatusBadge>
  );
}

/** The later version an environment found for a server, linking to its page to update it. */
function UpdateLink({
  environmentId,
  id,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: string;
}) {
  const gt = useGT();
  const update = useMcpServerUpdates(environmentId).get(id);
  if (update === undefined) return null;
  return (
    <Link to="/settings/mcp/$serverId" params={{ serverId: id }} className="hover:underline">
      {gt("Update to {version}", { version: update.version })}
    </Link>
  );
}

/** A phase badge whose error, when there is one, is readable on hover and by keyboard. */
function StatusBadge({
  variant,
  note,
  children,
}: {
  readonly variant: ComponentProps<typeof Badge>["variant"];
  readonly note: string | undefined;
  readonly children: ReactNode;
}) {
  const badge = (
    <Badge size="sm" variant={variant}>
      {children}
    </Badge>
  );
  if (note === undefined) return badge;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{badge}</TooltipTrigger>
      <TooltipPopup>{note}</TooltipPopup>
    </Tooltip>
  );
}

/** Asks first: removing a server also deletes its sign-in and the bundle it installed. */
function RemoveButton({ name, onClick }: { readonly name: string; readonly onClick: () => void }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="icon-xs"
        variant="ghost-destructive"
        aria-label={gt("Remove {name}", { name })}
        onClick={() => setOpen(true)}
      >
        <Trash2Icon className="size-3.5" />
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Its settings, its sign-in and any bundle T3 Code installed for it are deleted.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onClick();
              }}
            >
              <T>Remove server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

interface AddDraft {
  readonly read: CustomServerRead;
  readonly json: unknown;
  readonly parsed: ParsedMcpRegistration;
  /** Chosen once, so adding again after some environment failed finishes the same server. */
  readonly id: string;
}

function AddServerForm({
  existing,
  writable,
  onAdd,
}: {
  readonly existing: ReadonlyArray<RegisteredMcpServerEntry>;
  readonly writable: ReadonlyArray<string>;
  /** Whether every environment added it; what was pasted stays until then. */
  readonly onAdd: (input: McpCatalogInstallInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [text, setText] = useState("");
  const [bundleDir, setBundleDir] = useState("");
  const [draft, setDraft] = useState<AddDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toolName, setToolName] = useState("");

  const readText = (next: string) => {
    setText(next);
    setError(null);
    setDraft(null);
    if (next.trim() === "") return;
    const read = readCustomServer(next);
    if (read.kind === "error") {
      setError(read.message);
      return;
    }
    const json = read.kind === "url" ? read.document : read.json;
    const parsed = parseMcpRegistration(json);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    setDraft({
      read,
      json,
      parsed: parsed.registration,
      id: newServerId(parsed.registration.name),
    });
    setToolName(defaultToolName(parsed.registration.name));
  };

  const add = () => {
    if (draft === null) return;
    if (writable.length === 0) {
      setError(gt("This connection cannot change settings here."));
      return;
    }
    const mcpb = draft.parsed.sourceKind === "mcpb";
    const candidate = { id: draft.id, toolName: toolName.trim() };
    // An environment that already added this very server holds its prefix, not a conflict.
    const problem = validateEntry(
      candidate,
      existing.filter((entry) => entry.id !== draft.id),
    );
    if (problem !== null) {
      setError(problem);
      return;
    }
    if (mcpb && bundleDir.trim() === "") {
      setError(gt("Set the bundle directory the manifest's files live in."));
      return;
    }
    if (mcpb && writable.length > 1) {
      setError(
        gt("A bundle directory is a path on one machine. Choose one environment to add it."),
      );
      return;
    }
    void (async () => {
      const added = await onAdd({
        ...candidate,
        source: {
          kind: "document",
          document: draft.json,
          ...(mcpb ? { bundleDir: bundleDir.trim() } : {}),
        },
        config: {},
      });
      if (!added) return;
      setText("");
      setBundleDir("");
      setDraft(null);
      setToolName("");
      setError(null);
    })();
  };

  return (
    <SettingsSection id="register-mcp-server" title={gt("Add a server")}>
      <SettingsRow
        {...searchableSetting("register-mcp-server")}
        title={gt("Register a server")}
        description={
          writable.length > 1
            ? gt(
                "Paste its server.json, an MCPB manifest.json, or its https:// address. It is added to {environments}.",
                {
                  environments: writable.join(", "),
                },
              )
            : gt(
                "Paste its server.json, an MCPB manifest.json, or a remote server's https:// address.",
              )
        }
      >
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={gt("Server document")}
            className="min-h-32 w-full"
            spellCheck={false}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- literal example
            placeholder='{"name": "io.acme/team-notes", "packages": [ … ]}'
            value={text}
            onChange={(event) => readText(event.currentTarget.value)}
          />
          {draft?.parsed.sourceKind === "mcpb" ? (
            <Input
              aria-label={gt("Bundle directory")}
              spellCheck={false}
              placeholder={gt("Directory holding the MCPB manifest and its files")}
              value={bundleDir}
              onChange={(event) => {
                setBundleDir(event.currentTarget.value);
                setError(null);
              }}
            />
          ) : null}
          {draft === null ? null : (
            <Input
              aria-label={gt("Tool name prefix")}
              spellCheck={false}
              placeholder={defaultToolName(draft.parsed.name)}
              value={toolName}
              onChange={(event) => {
                setToolName(event.currentTarget.value);
                setError(null);
              }}
            />
          )}
          {error === null ? null : <p className="text-xs text-destructive-foreground">{error}</p>}
          <div className="flex items-center justify-end">
            <Button size="sm" variant="secondary" disabled={draft === null} onClick={add}>
              <PlusIcon className="size-3.5" />
              <T>Register</T>
            </Button>
          </div>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
