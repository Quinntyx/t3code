import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DesktopAppOpenWorkspaceRequest } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import {
  listClientConnectionsCommand,
  pairClientConnectionCommand,
  removeClientConnectionCommand,
} from "../../connection/clientCatalog";
import {
  createDesktopAppActivationController,
  type DesktopAppClientConnectionsDependencies,
} from "../../desktopAppActivation";
import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const clientConnectionsDependencies: DesktopAppClientConnectionsDependencies = {
  list: async () => {
    const result = await runAtomCommand(appAtomRegistry, listClientConnectionsCommand, undefined, {
      reportFailure: false,
      reportDefect: false,
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    return result.value;
  },
  pair: async (input) => {
    const result = await runAtomCommand(appAtomRegistry, pairClientConnectionCommand, input, {
      reportFailure: false,
      reportDefect: false,
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    return result.value;
  },
  remove: async (environmentId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      removeClientConnectionCommand,
      environmentId,
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    return result.value;
  },
};

export function DesktopAppActivationCoordinator() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const openLocalWorkspace = useOpenLocalWorkspace();
  const activation = window.desktopBridge?.appActivation;
  const ready = activation !== undefined && catalog.isReady;

  const [controller] = useState(() =>
    createDesktopAppActivationController({
      initialLocalWorkspaceReady: openLocalWorkspace.ready,
      clientConnections: clientConnectionsDependencies,
    }),
  );

  // Invoked after awaiting readiness so it reads the post-connect `openLocalWorkspace` closure.
  const openLatestLocalWorkspace = useEffectEvent((request: DesktopAppOpenWorkspaceRequest) =>
    openLocalWorkspace.open(request),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks local workspace readiness and wakes queued open-workspace requests once connected
  useEffect(() => {
    controller.setLocalWorkspaceReady(openLocalWorkspace.ready);
  }, [controller, openLocalWorkspace.ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || activation === undefined) return;
    return controller.attach(activation, {
      openLocalWorkspace: openLatestLocalWorkspace,
    });
  }, [activation, controller, ready]);

  return null;
}
