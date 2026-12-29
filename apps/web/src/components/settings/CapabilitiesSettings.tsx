import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogInstallInput,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { missingMcpFields } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpServerStatus } from "./McpServerStatus";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

import {
  defaultToolName,
  groupInstalledServers,
  newServerId,
  readCustomServer,
  validateEntry,
  type CustomServerDraft,
} from "./CapabilitiesSettings.logic";
import { McpDirectory } from "./McpDirectory";
import { useMcpServerUpdates, useMcpTargets } from "./mcpServerUpdate";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useUpdateScopedSettings } from "./useScopedSettings";

const runtimeStatesAtom = environmentAtomList("web:mcp-runtime-states", (environmentId) =>
  serverEnvironment.mcpServerStates({ environmentId, input: {} }),
);

export function CapabilitiesSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const ids = targets.map((target) => target.environmentId);
  const results = useAtomValue(runtimeStatesAtom(environmentIdsKey(ids)));
  const states = new Map(
    results.map(
      (result, i) => [ids[i]!, AsyncResult.getOrElse(result, () => null)?.servers] as const,
    ),
  );
  // One environment, chosen or the only one, lists its servers with their pages and updates.
  const sole = targets.length === 1 ? targets[0] : undefined;
  const single = sole !== undefined;
  const entries = sole?.settings.registeredMcpServers ?? [];
  const updates = useMcpServerUpdates(entries.length > 0 ? sole?.environmentId : undefined);
  const grouped = groupInstalledServers(
    targets.map((target) => ({
      environmentId: target.environmentId,
      entries: target.settings.registeredMcpServers,
    })),
  );
  const labelOf = (environmentId: EnvironmentId) =>
    targets.find((target) => target.environmentId === environmentId)?.label ?? environmentId;

  const removeServer = useAtomCommand(serverEnvironment.removeMcpServer);
  const remove = async ({ id, name, environments }: (typeof grouped)[number]) => {
    const question = gt("Remove {name}?", { name });
    const detail = gt(
      "Its settings, its sign-in and any bundle T3 Code installed for it are deleted.",
    );
    const confirmed = await ensureLocalApi().dialogs.confirm(`${question}\n${detail}`, {
      variant: "destructive",
    });
    if (!confirmed) return;
    for (const { environmentId } of environments) {
      // An environment this connection may only read keeps its copy.
      if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) continue;
      void removeServer({ environmentId, input: { id } });
    }
  };

  return (
    <SettingsPageContainer>
      <McpDirectory />

      <SettingsSection id="capabilities" title={gt("Installed")}>
        {grouped.map((row) => {
          const { id, name, environments } = row;
          const update = updates.get(id);
          const detailLink = (label: string) => (
            <Link
              to="/settings/mcp/$serverId"
              params={{ serverId: id }}
              className="hover:underline"
            >
              {label}
            </Link>
          );
          const badges = environments.flatMap(({ environmentId, entry }) => {
            const state = states.get(environmentId)?.find((server) => server.id === id);
            const phase = !entry.enabled ? "off" : isWaiting(entry) ? "waiting" : state?.phase;
            if (phase === undefined) return [];
            return [
              <McpServerStatus
                key={environmentId}
                phase={phase}
                state={state}
                environment={single ? undefined : labelOf(environmentId)}
              />,
            ];
          });
          return (
            <SettingsRow
              key={id}
              {...(single ? { id: `mcp-server-${id}` } : {})}
              title={single ? detailLink(name) : name}
              description={
                sole && (
                  <>
                    {gt("Agents call its tools as {pattern}.", {
                      pattern: `${environments[0]?.entry.toolName}_<tool>`,
                    })}{" "}
                    {update && detailLink(gt("Update to {version}", { version: update.version }))}
                  </>
                )
              }
              status={
                single || badges.length === 0 ? (
                  badges[0]
                ) : (
                  <div className="flex flex-wrap justify-end gap-1">{badges}</div>
                )
              }
              control={
                <Switch
                  checked={environments.every(({ entry }) => entry.enabled)}
                  onCheckedChange={(enabled) =>
                    updateSettings({ registeredMcpServers: { [id]: { enabled } } })
                  }
                  aria-label={gt("Run {name}", { name })}
                />
              }
              resetAction={
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={gt("Remove {name}", { name })}
                  onClick={() => void remove(row)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              }
            />
          );
        })}
        {!single || entries.length === 0 ? (
          <SettingsRow
            {...searchableSetting("registered-servers")}
            description={
              single
                ? gt("No MCP servers are installed on this environment yet.")
                : gt("Choose one environment to change a server's settings or sign it in.")
            }
          />
        ) : null}
      </SettingsSection>

      <RegisterServerForm />
    </SettingsPageContainer>
  );
}

/** A server switched on that cannot start until a required setting is filled in. */
const isWaiting = (entry: RegisteredMcpServerEntry) =>
  missingMcpFields(entry.view?.fields ?? [], entry.config).length > 0;

interface AddDraft extends CustomServerDraft {
  /** Chosen once, so adding again after some environment failed finishes the same server. */
  readonly id: string;
}

function RegisterServerForm() {
  const { targets, writable } = useMcpTargets();
  const install = useAtomCommand(serverEnvironment.installMcpServer);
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
    setDraft({ ...read, id: newServerId(read.parsed.name) });
    setToolName(defaultToolName(read.parsed.name));
  };

  const add = async () => {
    if (draft === null) return;
    if (!writable.length) return setError(gt("This connection cannot change settings here."));
    const mcpb = draft.parsed.sourceKind === "mcpb";
    const candidate = { id: draft.id, toolName: toolName.trim() };
    // An environment that already added this very server holds its prefix, not a conflict.
    const problem = validateEntry(
      candidate,
      targets
        .flatMap((target) => target.settings.registeredMcpServers)
        .filter((entry) => entry.id !== draft.id),
    );
    if (problem !== null) return setError(problem);
    if (mcpb && bundleDir.trim() === "") {
      return setError(gt("Set the bundle directory the manifest's files live in."));
    }
    if (mcpb && writable.length > 1) {
      return setError(
        gt("A bundle directory is a path on one machine. Choose one environment to add it."),
      );
    }
    const input: McpCatalogInstallInput = {
      ...candidate,
      source: {
        kind: "document",
        document: draft.document,
        ...(mcpb ? { bundleDir: bundleDir.trim() } : {}),
      },
      config: {},
    };
    const results = await Promise.all(
      writable.map(({ environmentId }) => install({ environmentId, input })),
    );
    if (results.some((result) => result._tag === "Failure")) return;
    readText("");
    setBundleDir("");
    setToolName("");
  };

  return (
    <SettingsSection id="register-mcp-server" title={gt("Add an MCP server")}>
      <SettingsRow
        {...searchableSetting("register-mcp-server")}
        title={gt("Register a server")}
        description={
          writable.length > 1
            ? gt(
                "Paste its server.json, an MCPB manifest.json, or its https:// address. It is added to {environments}.",
                {
                  environments: writable.map((target) => target.label).join(", "),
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
            <Button
              size="sm"
              variant="secondary"
              disabled={draft === null}
              onClick={() => void add()}
            >
              <PlusIcon className="size-3.5" />
              <T>Register</T>
            </Button>
          </div>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
