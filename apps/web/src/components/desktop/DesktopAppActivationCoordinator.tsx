import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopAppActivationRequest,
  DesktopAppOpenWorkspaceRequest,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

import { environmentCatalog } from "../../connection/catalog";
import {
  listClientConnectionsCommand,
  pairClientConnectionCommand,
  removeClientConnectionCommand,
} from "../../connection/clientCatalog";
import {
  handleDesktopAppClientConnectionRequest,
  type DesktopAppClientConnectionsDependencies,
} from "../../desktopAppActivation";
import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const OPEN_WORKSPACE_READY_WAIT_MS = 10_000;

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
  const queueRef = useRef(Promise.resolve());
  const localWorkspaceReadyRef = useRef(openLocalWorkspace.ready);
  const localWorkspaceWaitersRef = useRef<Array<() => void>>([]);
  const activation = window.desktopBridge?.appActivation;
  const ready = activation !== undefined && catalog.isReady;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks local workspace readiness and wakes queued open-workspace requests once connected
  useEffect(() => {
    localWorkspaceReadyRef.current = openLocalWorkspace.ready;
    if (!openLocalWorkspace.ready) return;
    const waiters = localWorkspaceWaitersRef.current.splice(0);
    for (const resolve of waiters) resolve();
  }, [openLocalWorkspace.ready]);

  const awaitLocalWorkspaceReady = useEffectEvent(async () => {
    if (localWorkspaceReadyRef.current) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = localWorkspaceWaitersRef.current.indexOf(done);
        if (index !== -1) localWorkspaceWaitersRef.current.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(done, OPEN_WORKSPACE_READY_WAIT_MS);
      localWorkspaceWaitersRef.current.push(done);
    });
  });

  // Invoked after awaiting readiness so it reads the post-connect `openLocalWorkspace` closure.
  const openLatestLocalWorkspace = useEffectEvent((request: DesktopAppOpenWorkspaceRequest) =>
    openLocalWorkspace.open(request),
  );

  const processRequest = useEffectEvent(
    async (request: DesktopAppActivationRequest, isSubscribed: () => boolean) => {
      if (request.type === "open-workspace") {
        await awaitLocalWorkspaceReady();
        if (!isSubscribed()) return null;
        return openLatestLocalWorkspace(request);
      }
      return handleDesktopAppClientConnectionRequest(request, clientConnectionsDependencies);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || activation === undefined) return;

    let subscribed = true;
    const isSubscribed = () => subscribed;
    const unsubscribe = activation.onRequest((request) => {
      queueRef.current = queueRef.current.then(async () => {
        if (!subscribed) return;
        const response = await processRequest(request, isSubscribed);
        if (!subscribed || response === null) return;
        await activation.complete(response);
      });
      queueRef.current = queueRef.current.catch(() => undefined);
    });
    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (subscribed) void activation.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      for (const resolve of localWorkspaceWaitersRef.current.splice(0)) resolve();
      void activation.setReady(false).catch(() => undefined);
      unsubscribe();
    };
  }, [activation, ready]);

  return null;
}
