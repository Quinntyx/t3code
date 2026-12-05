import type {
  EnvironmentId,
  McpCatalogItem,
  McpCatalogSource,
  RegisteredMcpServerEntry,
} from "@t3tools/contracts";
import { mcpUpdateVersion } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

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

const NO_LISTING_ATOM = Atom.make<Atom.Type<ReturnType<typeof catalogPageAtom>>>(
  AsyncResult.initial(),
).pipe(Atom.withLabel("web:mcp-listing-update:none"));

/**
 * The newer listing of the server `entry` was installed from, found by searching where it came
 * from for its name: its registry, or the environment's own repositories for its repository's
 * path. Null while searching, or when it is current.
 */
export function useMcpListingUpdate(
  environmentId: EnvironmentId,
  entry: RegisteredMcpServerEntry,
): { readonly item: McpCatalogItem; readonly version: string } | null {
  const origin = entry.metadata?.origin;
  const result = useAtomValue(
    origin === undefined
      ? NO_LISTING_ATOM
      : catalogPageAtom(
          JSON.stringify(
            origin.kind === "registry"
              ? [environmentId, origin.registry, origin.name, null]
              : [environmentId, "linked", origin.repository, null],
          ),
        ),
  );
  for (const item of AsyncResult.getOrElse(result, () => null)?.items ?? []) {
    const version = mcpUpdateVersion(entry.metadata, item);
    if (version !== undefined) return { item, version };
  }
  return null;
}

/** Updates each install in `targets` to its listing, reporting each result as a toast. */
export function useMcpServerUpdate() {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateMcpServer, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const run = async (
    targets: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: string;
      readonly label: string;
      readonly item: McpCatalogItem;
      readonly version: string;
    }>,
  ) => {
    setBusy(true);
    await Promise.all(
      targets.map(async ({ environmentId, id, label, item, version }) => {
        const result = await update({ environmentId, input: { id, ref: item.ref } });
        const where = targets.length > 1 ? label : item.displayName;
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: gt("{name} was not updated", { name: where }),
            description: formatEnvironmentQueryError(result.cause),
          });
        } else if (result.value.missing.length > 0) {
          toastManager.add({
            type: "warning",
            title: gt("{name} updated to {version}", { name: where, version }),
            description: gt("It stays off until you set {settings}.", {
              settings: result.value.missing.join(", "),
            }),
          });
        } else {
          toastManager.add({
            type: "success",
            title: gt("{name} updated to {version}", { name: where, version }),
          });
        }
      }),
    );
    setBusy(false);
  };
  return { run, busy };
}
