import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogSource,
  type McpInstallOption,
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
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { machineOf } from "./CapabilitiesSettings.logic";

/** One page of a directory, keyed as `[environmentId, source, query, cursor]` in JSON. */
export const catalogPageAtom = (key: string) => {
  const [environmentId, source, query, cursor] = JSON.parse(key) as [
    EnvironmentId,
    McpCatalogSource,
    string,
    string | null,
  ];
  return serverEnvironment.searchMcpCatalog({
    environmentId,
    input: { source, query, ...(cursor === null ? {} : { cursor }) },
  });
};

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
export function useMcpServerUpdates(environmentId: EnvironmentId) {
  // Listing updates takes settings-write, so a session without it never asks.
  const result = useAtomValue(
    readEnvironmentScope(environmentId, AuthSettingsWriteScope)
      ? serverEnvironment.mcpServerUpdates({ environmentId, input: {} })
      : NO_UPDATES_ATOM,
  );
  const updates = AsyncResult.getOrElse(result, () => null)?.updates;
  return updates === undefined
    ? NO_UPDATES
    : new Map(updates.map((update) => [update.id, update] as const));
}

/** Moves each server in `targets` to the option its update names, reporting each as a toast. */
export function useMcpServerUpdate() {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateMcpServer, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const run = async (
    targets: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: string;
      readonly name: string;
      readonly version: string;
      readonly option: McpInstallOption;
    }>,
  ) => {
    setBusy(true);
    await Promise.all(
      targets.map(async ({ environmentId, id, name, version, option }) => {
        const result = await update({
          environmentId,
          input: {
            id,
            artifact: option.artifact,
            ...(option.variant === undefined ? {} : { variant: option.variant }),
          },
        });
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: gt("{name} was not updated", { name }),
            description: formatEnvironmentQueryError(result.cause),
          });
        } else if (result.value.missing.length > 0) {
          toastManager.add({
            type: "warning",
            title: gt("{name} updated to {version}", { name, version }),
            description: gt("It starts once you set {settings}.", {
              settings: result.value.missing.join(", "),
            }),
          });
        } else {
          toastManager.add({
            type: "success",
            title: gt("{name} updated to {version}", { name, version }),
          });
        }
      }),
    );
    setBusy(false);
  };
  return { run, busy };
}
