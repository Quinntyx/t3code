import { PlatformEnvironmentRemovalError } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ClientConnectionSummary,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  handleDesktopAppActivationRequest,
  type DesktopAppActivationDependencies,
} from "./desktopAppActivation";

const environmentId = EnvironmentId.make("primary");
const existingProjectId = ProjectId.make("project-existing");
const createdProjectId = ProjectId.make("project-created");
const threadId = ThreadId.make("thread-1");
const request = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
} as const;

function dependencies(
  overrides: Partial<DesktopAppActivationDependencies> = {},
): DesktopAppActivationDependencies {
  return {
    getTarget: () => ({ environmentId, platform: "linux" }),
    findProject: () => ({
      id: existingProjectId,
      environmentId,
      workspaceRoot: request.workspaceRoot,
    }),
    createProject: vi.fn(async () => createdProjectId),
    waitForProject: vi.fn(async () => undefined),
    openThread: vi.fn(async () => ({ threadId })),
    ...overrides,
  };
}

describe("desktop app activation", () => {
  it("waits for a created project before it opens the thread", async () => {
    const order: string[] = [];
    const deps = dependencies({
      findProject: () => null,
      createProject: vi.fn(async () => {
        order.push("create");
        return createdProjectId;
      }),
      waitForProject: vi.fn(async () => {
        order.push("project-event");
      }),
      openThread: vi.fn(async () => {
        order.push("open-thread");
        return { threadId };
      }),
    });

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(order).toEqual(["create", "project-event", "open-thread"]);
    expect(response).toMatchObject({ ok: true, projectId: createdProjectId });
  });

  it("rejects a Windows path when the primary environment is WSL", async () => {
    const response = await handleDesktopAppActivationRequest(
      { ...request, platform: "win32" },
      dependencies({ getTarget: () => ({ environmentId, platform: "linux" }) }),
    );

    expect(response).toMatchObject({ ok: false, code: "platform-mismatch" });
  });

  it("handles list, pair, and remove client connection requests", async () => {
    const remoteId = EnvironmentId.make("env-remote");
    const remoteSummary: ClientConnectionSummary = {
      environmentId: remoteId,
      label: "Remote Host",
      kind: "bearer",
      url: "https://remote.example/",
      urls: ["https://remote.example/"],
      routes: [{ kind: "bearer", url: "https://remote.example/" }],
      enabled: true,
      removable: true,
      phase: "connected",
    };

    const deps = dependencies({
      clientConnections: {
        list: vi.fn(async () => [remoteSummary]),
        pair: vi.fn(async (input) => {
          if (input.pairingCode === "BAD") {
            throw new Error("This pairing code is for linking environments, not pairing a client.");
          }
          return remoteSummary;
        }),
        remove: vi.fn(async (id) => {
          if (id === environmentId) {
            throw new PlatformEnvironmentRemovalError({ environmentId: id });
          }
          return { environmentId: id, removed: id === remoteId };
        }),
      },
    });

    await expect(
      handleDesktopAppActivationRequest(
        { version: 1, requestId: "list-1", type: "list-client-connections" },
        deps,
      ),
    ).resolves.toMatchObject({
      ok: true,
      type: "list-client-connections",
      connections: [remoteSummary],
    });

    await expect(
      handleDesktopAppActivationRequest(
        {
          version: 1,
          requestId: "pair-1",
          type: "pair-client-connection",
          host: "https://remote.example",
          pairingCode: "GOOD",
        },
        deps,
      ),
    ).resolves.toMatchObject({
      ok: true,
      type: "pair-client-connection",
      connection: remoteSummary,
    });

    await expect(
      handleDesktopAppActivationRequest(
        {
          version: 1,
          requestId: "pair-bad",
          type: "pair-client-connection",
          host: "https://remote.example",
          pairingCode: "BAD",
        },
        deps,
      ),
    ).resolves.toMatchObject({
      ok: false,
      code: "pairing-failed",
      message: "This pairing code is for linking environments, not pairing a client.",
    });

    await expect(
      handleDesktopAppActivationRequest(
        {
          version: 1,
          requestId: "remove-local",
          type: "remove-client-connection",
          environmentId,
        },
        deps,
      ),
    ).resolves.toMatchObject({
      ok: false,
      code: "connection-not-removable",
    });

    await expect(
      handleDesktopAppActivationRequest(
        {
          version: 1,
          requestId: "remove-remote",
          type: "remove-client-connection",
          environmentId: remoteId,
        },
        deps,
      ),
    ).resolves.toMatchObject({
      ok: true,
      type: "remove-client-connection",
      environmentId: remoteId,
      removed: true,
    });
  });
});
