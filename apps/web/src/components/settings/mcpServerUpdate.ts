import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpServerUpdate,
  type McpServerUpdates,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { machineOf } from "./CapabilitiesSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";

export function useMcpTargets() {
  const { scope, targets } = useSettingsScope();
  const allowed = useEnvironmentsWithScope(targets, AuthSettingsWriteScope);
  return {
    scope,
    targets,
    writable: targets.filter(({ environmentId }) => allowed.has(environmentId)),
  };
}

/** Each environment's machine as Node names it, for judging which bundles run there. */
export function useMachineOf() {
  const { environments } = useEnvironments();
  return (environmentId: EnvironmentId) =>
    machineOf(
      environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
        ?.environment.platform,
    );
}

const NO_UPDATES: ReadonlyMap<string, McpServerUpdate> = new Map();
const NO_UPDATES_ATOM = Atom.make(AsyncResult.success<McpServerUpdates>({ updates: [] })).pipe(
  Atom.withLabel("web:mcp-server-updates:none"),
);

/** The later versions an environment found for the servers it installed, by server id. */
export function useMcpServerUpdates(environmentId: EnvironmentId | undefined) {
  // Listing updates takes settings-write, so a session without it never asks.
  const result = useAtomValue(
    environmentId !== undefined && readEnvironmentScope(environmentId, AuthSettingsWriteScope)
      ? serverEnvironment.mcpServerUpdates({ environmentId, input: {} })
      : NO_UPDATES_ATOM,
  );
  const updates = AsyncResult.getOrElse(result, () => null)?.updates;
  return updates === undefined
    ? NO_UPDATES
    : new Map(updates.map((update) => [update.id, update] as const));
}

export function useMcpServerUpdate(
  environmentId: EnvironmentId,
  name: string,
  available: McpServerUpdate | undefined,
) {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateMcpServer, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!available?.continues) return;
    const {
      id,
      version,
      continues: { artifact, variant },
    } = available;
    setBusy(true);
    const result = await update({
      environmentId,
      input: { id, artifact, ...(variant === undefined ? {} : { variant }) },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt("{name} was not updated", { name }),
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    const title = gt("{name} updated to {version}", { name, version });
    const { missing } = result.value;
    toastManager.add(
      missing.length === 0
        ? { type: "success", title }
        : {
            type: "warning",
            title,
            description: gt("It starts once you set {settings}.", { settings: missing.join(", ") }),
          },
    );
  };
  return { run, busy };
}
