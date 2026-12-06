import {
  maxMcpToolPrefixLength,
  type EnvironmentId,
  type McpServerRuntimeState,
  type RegisteredMcpServerEdit,
  type RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { isValidMcpToolName } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { useParams } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { McpConfigFields } from "./McpConfigFields";
import { McpServerSignInDialog } from "./McpServerSignInDialog";
import { McpInstallDialog } from "./McpInstallDialog";
import { useMcpServerUpdate, useMcpServerUpdates } from "./mcpServerUpdate";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function McpServerSettingsPanel() {
  const gt = useGT();
  const { serverId } = useParams({ from: "/_chat/settings/mcp/$serverId" });
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, scope } = useSettingsScope();
  const entry = settings.registeredMcpServers.find((server) => server.id === serverId);

  // A server runs on the machine that registered it, so these settings are that machine's alone.
  if (scope.kind !== "environment" || environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-server-scope" title={gt("MCP server")}>
          <SettingsScopeNotice target="environment" inline>
            {gt("Choose the environment this server runs on to change its settings.")}
          </SettingsScopeNotice>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  if (entry === undefined) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-server-missing" title={gt("MCP server")}>
          <SettingsRow
            title={gt("Not registered")}
            description={gt(
              "This server is no longer registered. Add it again from Settings → Capabilities.",
            )}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <ServerDetail
      entry={entry}
      others={settings.registeredMcpServers.filter((server) => server.id !== entry.id)}
      environmentId={environment.environmentId}
      onSave={(edit) => updateSettings({ registeredMcpServers: { [entry.id]: edit } })}
    />
  );
}

function ServerDetail({
  entry,
  others,
  environmentId,
  onSave,
}: {
  readonly entry: RegisteredMcpServerEntry;
  readonly others: ReadonlyArray<RegisteredMcpServerEntry>;
  readonly environmentId: EnvironmentId;
  readonly onSave: (edit: RegisteredMcpServerEdit) => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const restart = useAtomCommand(serverEnvironment.restartMcpServer, { reportFailure: true });
  const signOut = useAtomCommand(serverEnvironment.mcpServerSignOut, { reportFailure: true });
  const signInStart = useAtomCommand(serverEnvironment.mcpServerSignInStart, {
    reportFailure: false,
  });
  const states = useAtomValue(serverEnvironment.mcpServerStates({ environmentId, input: {} }));
  const canRestart = useAtomValue(serverEnvironment.restartMcpServer.permissionAtom(environmentId));
  const canSignIn = useAtomValue(
    serverEnvironment.mcpServerSignInStart.permissionAtom(environmentId),
  );
  const canSignOut = useAtomValue(serverEnvironment.mcpServerSignOut.permissionAtom(environmentId));
  const canUpdate = useAtomValue(serverEnvironment.updateMcpServer.permissionAtom(environmentId));
  const available = useMcpServerUpdates(environmentId).get(entry.id);
  const updater = useMcpServerUpdate();
  // A version that runs another package or endpoint is chosen and set up again in the dialog.
  const [choosing, setChoosing] = useState(false);
  // The approval page, once the server hands one out.
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const runtime = AsyncResult.getOrElse(states, () => ({ servers: [] })).servers.find(
    (state) => state.id === entry.id,
  );
  // The server sends a view of the source in place of the document, which it keeps to itself.
  const fields = entry.view?.fields ?? [];
  const remoteUrl = entry.view?.remoteOrigin ?? null;

  return (
    <SettingsPageContainer>
      <SettingsSection id="mcp-server" title={entry.name}>
        <SettingsRow
          serverScoped
          settingKeys={["registeredMcpServers"]}
          title={gt("Status")}
          description={<RuntimeStatus enabled={entry.enabled} state={runtime} />}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!canRestart}
              onClick={() => void restart({ environmentId, input: { id: entry.id } })}
            >
              <T>Restart</T>
            </Button>
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["registeredMcpServers"]}
          title={gt("Enabled")}
          description={gt(
            "While on, T3 Code runs this server and its tools are available to agents.",
          )}
          control={
            <Switch
              checked={entry.enabled}
              onCheckedChange={(next) => onSave({ enabled: Boolean(next) })}
              aria-label={gt("Run this MCP server")}
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["registeredMcpServers"]}
          title={gt("Tool name")}
          description={gt(
            "Agents call this server's tools as {pattern}. Lowercase letters, digits, _ and - only.",
            { pattern: `${entry.toolName}_<tool>` },
          )}
          control={
            <ToolNameInput
              // Another server, or a name saved elsewhere, must not keep this draft.
              key={`${entry.id}:${entry.toolName}`}
              value={entry.toolName}
              others={others}
              onCommit={(toolName) => onSave({ toolName })}
            />
          }
        />
        {entry.metadata?.version === undefined ? null : (
          <SettingsRow
            serverScoped
            settingKeys={["registeredMcpServers"]}
            title={gt("Version")}
            description={entry.metadata.version}
            control={
              available === undefined ? null : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!canUpdate || updater.busy}
                  onClick={() => {
                    const continues = available.continues;
                    if (continues === undefined) {
                      setChoosing(true);
                      return;
                    }
                    void updater.run([
                      {
                        environmentId,
                        id: entry.id,
                        name: entry.name,
                        version: available.version,
                        option: continues,
                      },
                    ]);
                  }}
                >
                  {gt("Update to {version}", { version: available.version })}
                </Button>
              )
            }
          />
        )}
      </SettingsSection>

      {remoteUrl === null ? null : (
        <SettingsSection id="mcp-server-remote" title={gt("Remote server")}>
          <SettingsRow
            {...searchableSetting("registered-servers")}
            serverScoped
            settingKeys={["registeredMcpServers"]}
            title={gt("Endpoint")}
            description={remoteUrl}
            control={
              <>
                {runtime?.signedIn === true ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canSignOut}
                    onClick={() => void signOut({ environmentId, input: { id: entry.id } })}
                  >
                    <T>Sign out</T>
                  </Button>
                ) : null}
                {/* A stored grant can expire or be revoked, so signing in again needs no sign-out. */}
                {runtime?.phase !== "needs-sign-in" ? null : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!canSignIn}
                    onClick={() => {
                      void (async () => {
                        const result = await signInStart({
                          environmentId,
                          input: { id: entry.id },
                        });
                        if (result._tag === "Failure") {
                          toastManager.add({
                            type: "error",
                            title: gt("Sign-in did not start"),
                            description: formatEnvironmentQueryError(result.cause),
                          });
                          return;
                        }
                        setAuthorizationUrl(result.value.authorizationUrl);
                      })();
                    }}
                  >
                    <T>Sign in</T>
                  </Button>
                )}
              </>
            }
          />
        </SettingsSection>
      )}

      {fields.length === 0 ? null : (
        <SettingsSection id="mcp-server-config" title={gt("Configuration")}>
          <McpConfigFields
            fields={fields}
            values={entry.config}
            layout="rows"
            onChange={(key, value) => onSave({ config: { [key]: value ?? null } })}
          />
        </SettingsSection>
      )}

      {!choosing || available === undefined || entry.metadata?.listing === undefined ? null : (
        <McpInstallDialog
          item={{
            listing: entry.metadata.listing,
            name: entry.name,
            displayName: entry.name,
            options: available.options,
          }}
          installedOn={() => false}
          linkedEnvironmentIds={[]}
          replacing={{ environmentId, id: entry.id }}
          onClose={() => setChoosing(false)}
        />
      )}

      {authorizationUrl === null ? null : (
        <McpServerSignInDialog
          environmentId={environmentId}
          id={entry.id}
          name={entry.name}
          authorizationUrl={authorizationUrl}
          onClose={() => setAuthorizationUrl(null)}
        />
      )}
    </SettingsPageContainer>
  );
}

function RuntimeStatus({
  enabled,
  state,
}: {
  readonly enabled: boolean;
  readonly state: McpServerRuntimeState | undefined;
}) {
  const gt = useGT();
  if (!enabled) return <T>Off. Turn it on to run it.</T>;
  const phase = state?.phase ?? "starting";
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Badge
        size="sm"
        variant={
          phase === "running"
            ? "success"
            : phase === "error"
              ? "error"
              : phase === "needs-sign-in"
                ? "warning"
                : phase === "stopped"
                  ? "outline"
                  : "info"
        }
      >
        {phase === "running"
          ? gt("Running")
          : phase === "error"
            ? gt("Error")
            : phase === "needs-sign-in"
              ? gt("Needs sign-in")
              : phase === "stopped"
                ? gt("Stopped")
                : gt("Starting")}
      </Badge>
      {state?.error === undefined ? null : <span>{state.error}</span>}
    </span>
  );
}

function ToolNameInput({
  value,
  others,
  onCommit,
}: {
  readonly value: string;
  readonly others: ReadonlyArray<RegisteredMcpServerEntry>;
  readonly onCommit: (toolName: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(value);
  const problem = !isValidMcpToolName(draft)
    ? gt("Start with a lowercase letter and use only a-z, 0-9, _ and - (up to {maxLength}).", {
        maxLength: maxMcpToolPrefixLength,
      })
    : others.some((entry) => entry.toolName === draft)
      ? gt("Another registered server already uses that tool name.")
      : null;
  return (
    <div className="flex flex-col items-end gap-1">
      <Input
        size="sm"
        className="w-52"
        spellCheck={false}
        aria-label={gt("Tool name prefix")}
        aria-invalid={problem !== null}
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          if (problem !== null) {
            setDraft(value);
            toastManager.add({
              type: "warning",
              title: gt("Tool name not saved"),
              description: problem,
            });
            return;
          }
          if (draft !== value) onCommit(draft);
        }}
      />
      {problem === null ? null : (
        <span className="text-xs text-destructive-foreground">{problem}</span>
      )}
    </div>
  );
}
