import {
  type ConnectionOnboarding,
  listClientConnections,
  pairClientConnection,
  removeClientConnection,
} from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "./runtime";

const clientCatalogScheduler = createAtomCommandScheduler();

export const listClientConnectionsCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:client-catalog:list",
  scheduler: clientCatalogScheduler,
  execute: (_input: void) => listClientConnections,
});

export const pairClientConnectionCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:client-catalog:pair",
  scheduler: clientCatalogScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.PairingConnectionInput) =>
      JSON.stringify([
        input.pairingUrl ?? null,
        input.host ?? null,
        input.pairingCode ?? null,
        input.expectedEnvironmentId ?? null,
      ]),
  },
  execute: (input: ConnectionOnboarding.PairingConnectionInput) => pairClientConnection(input),
});

export const removeClientConnectionCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:client-catalog:remove",
  scheduler: clientCatalogScheduler,
  concurrency: {
    mode: "serial",
    key: () => "client-catalog-remove",
  },
  execute: (environmentId: EnvironmentId) => removeClientConnection(environmentId),
});
