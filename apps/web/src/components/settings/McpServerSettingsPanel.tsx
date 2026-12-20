import {
  maxMcpToolPrefixLength,
  type EnvironmentId,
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
import { McpServerStatus } from "./McpServerStatus";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { McpConfigFields } from "./McpConfigFields";
import { McpServerSignInDialog } from "./McpServerSignInDialog";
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
      key={`${environment.environmentId}:${entry.id}`}
      entry={entry}
      others={settings.registeredMcpServers.filter((server) => server.id !== entry.id)}
      environmentId={environment.environmentId}
    />
  );
}

function ServerDetail({
  entry,
  others,
  environmentId,
}: {
  readonly entry: RegisteredMcpServerEntry;
  readonly others: ReadonlyArray<RegisteredMcpServerEntry>;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const save = (edit: RegisteredMcpServerEdit) =>
    updateSettings({ registeredMcpServers: { [entry.id]: edit } });
  const target = { environmentId, input: { id: entry.id } };
  const restart = useAtomCommand(serverEnvironment.restartMcpServer);
  const signOut = useAtomCommand(serverEnvironment.mcpServerSignOut);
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
  const updater = useMcpServerUpdate(environmentId, entry.name, available);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const signIn = async () => {
    const result = await signInStart(target);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt("Sign-in did not start"),
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    setAuthorizationUrl(result.value.authorizationUrl);
  };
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
          description={
            entry.enabled ? (
              <McpServerStatus phase={runtime?.phase ?? "starting"} state={runtime} detail />
            ) : (
              <T>Off. Turn it on to run it.</T>
            )
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!canRestart}
              onClick={() => void restart(target)}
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
              onCheckedChange={(next) => save({ enabled: Boolean(next) })}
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
              onCommit={(toolName) => save({ toolName })}
            />
          }
        />
        {entry.metadata?.version === undefined ? null : (
          <SettingsRow
            serverScoped
            settingKeys={["registeredMcpServers"]}
            title={gt("Version")}
            description={
              available !== undefined && available.continues === undefined
                ? gt(
                    "{installed}. Version {version} cannot replace it in place: remove this server and install it again to move to it.",
                    { installed: entry.metadata.version, version: available.version },
                  )
                : entry.metadata.version
            }
            control={
              available?.continues === undefined ? null : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!canUpdate || updater.busy}
                  onClick={() => void updater.run()}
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
                    onClick={() => void signOut(target)}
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
                    onClick={() => void signIn()}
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
            onChange={(key, value) => save({ config: { [key]: value ?? null } })}
          />
        </SettingsSection>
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
