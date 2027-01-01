import { PlatformEnvironmentRemovalError } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ClientConnectionSummary,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDesktopAppActivationController,
  handleDesktopAppActivationRequest,
  type DesktopAppActivationBridge,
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

  it("converts unexpected errors in open-workspace dependencies into internal-error responses", async () => {
    const targetThrow = await handleDesktopAppActivationRequest(
      request,
      dependencies({
        getTarget: () => {
          throw new Error("boom in getTarget");
        },
      }),
    );
    expect(targetThrow).toMatchObject({
      ok: false,
      code: "internal-error",
      message: "boom in getTarget",
    });

    const findThrow = await handleDesktopAppActivationRequest(
      request,
      dependencies({
        findProject: () => {
          throw new Error("boom in findProject");
        },
      }),
    );
    expect(findThrow).toMatchObject({
      ok: false,
      code: "internal-error",
      message: "boom in findProject",
    });
  });
});

describe("createDesktopAppActivationController", () => {
  function makeBridge() {
    let listener: Parameters<DesktopAppActivationBridge["onRequest"]>[0] | null = null;
    const readyCalls: Array<boolean> = [];
    const completions: Array<unknown> = [];
    const bridge: DesktopAppActivationBridge = {
      onRequest: (next) => {
        listener = next;
        return () => {
          if (listener === next) listener = null;
        };
      },
      setReady: async (ready) => {
        readyCalls.push(ready);
      },
      complete: async (response) => {
        completions.push(response);
      },
    };
    return {
      bridge,
      readyCalls,
      completions,
      dispatch: (req: Parameters<NonNullable<typeof listener>>[0]) => {
        if (!listener) throw new Error("bridge listener not attached");
        listener(req);
      },
    };
  }

  it("skips spurious setReady(false) when detached before microtask readiness (StrictMode double-mount)", async () => {
    const { bridge, readyCalls } = makeBridge();
    const controller = createDesktopAppActivationController({
      initialLocalWorkspaceReady: false,
      clientConnections: {
        list: async () => [],
        pair: async () => {
          throw new Error("unused");
        },
        remove: async (id) => ({ environmentId: id, removed: false }),
      },
    });

    const detachFirst = controller.attach(bridge, {
      openLocalWorkspace: async () => {
        throw new Error("unused");
      },
    });
    detachFirst();
    const detachSecond = controller.attach(bridge, {
      openLocalWorkspace: async () => {
        throw new Error("unused");
      },
    });

    await Promise.resolve();
    expect(readyCalls).toEqual([true]);

    detachSecond();
    expect(readyCalls).toEqual([true, false]);
  });

  it("does not head-of-line block client-catalog requests behind a waiting open-workspace or dead subscription", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, completions, dispatch } = makeBridge();
      const firstOpenGate = Promise.withResolvers<void>();
      const openCalls: Array<string> = [];
      const controller = createDesktopAppActivationController({
        initialLocalWorkspaceReady: false,
        clientConnections: {
          list: async () => [],
          pair: async () => {
            throw new Error("unused");
          },
          remove: async (id) => ({ environmentId: id, removed: false }),
        },
      });

      const detach1 = controller.attach(bridge, {
        openLocalWorkspace: async (req) => {
          openCalls.push(req.requestId);
          await firstOpenGate.promise;
          return {
            version: 1,
            requestId: req.requestId,
            ok: true,
            projectId: existingProjectId,
            threadId,
          };
        },
      });
      await Promise.resolve();

      // Dispatch an open-workspace that waits for localWorkspaceReady, then immediately a list request.
      dispatch({ ...request, requestId: "open-waiting" });
      dispatch({ version: 1, requestId: "list-fast", type: "list-client-connections" });
      await Promise.resolve();
      await Promise.resolve();

      expect(completions).toEqual([
        {
          version: 1,
          requestId: "list-fast",
          ok: true,
          type: "list-client-connections",
          connections: [],
        },
      ]);
      expect(openCalls).toEqual([]);

      // Unblock readiness so open-waiting enters openLocalWorkspace and stalls on firstOpenGate.
      controller.setLocalWorkspaceReady(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(openCalls).toEqual(["open-waiting"]);

      // Detach and remount while open-waiting is still mid-flight; new open-workspace must not be blocked.
      detach1();
      const detach2 = controller.attach(bridge, {
        openLocalWorkspace: async (req) => ({
          version: 1,
          requestId: req.requestId,
          ok: true,
          projectId: existingProjectId,
          threadId,
        }),
      });
      await Promise.resolve();

      dispatch({ ...request, requestId: "open-new" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(completions).toContainEqual(
        expect.objectContaining({ requestId: "open-new", ok: true }),
      );

      // Releasing the orphaned first subscription must NOT call complete().
      firstOpenGate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        completions.filter(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "requestId" in entry &&
            entry.requestId === "open-waiting",
        ),
      ).toEqual([]);

      detach2();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports internal-error to complete() when openLocalWorkspace throws and leaks zero timers across randomized schedules", async () => {
    vi.useFakeTimers();
    try {
      const nextRng = (state: { value: number }) => {
        state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0;
        return state.value / 0x100000000;
      };

      for (let seed = 1; seed <= 32; seed += 1) {
        const rng = { value: seed };
        const { bridge, completions, dispatch } = makeBridge();
        let activeOpenCount = 0;
        let maxConcurrentOpenInSub = 0;
        let currentSubGeneration = 0;
        const controller = createDesktopAppActivationController({
          initialLocalWorkspaceReady: false,
          readyWaitTimeoutMs: 1_000,
          clientConnections: {
            list: async () => [],
            pair: async () => {
              throw new Error("pair failed");
            },
            remove: async (id) => ({ environmentId: id, removed: false }),
          },
        });

        let detach: (() => void) | null = null;
        let nextReqId = 1;
        for (let step = 0; step < 25; step += 1) {
          const roll = nextRng(rng);
          if (roll < 0.2) {
            if (detach === null) {
              currentSubGeneration += 1;
              const subGen = currentSubGeneration;
              let openInThisSub = 0;
              detach = controller.attach(bridge, {
                openLocalWorkspace: async (req) => {
                  openInThisSub += 1;
                  activeOpenCount += 1;
                  maxConcurrentOpenInSub = Math.max(maxConcurrentOpenInSub, openInThisSub);
                  try {
                    await Promise.resolve();
                    if (req.requestId.endsWith("-open-throw")) {
                      throw new Error("unexpected throw");
                    }
                    return {
                      version: 1,
                      requestId: req.requestId,
                      ok: true,
                      projectId: existingProjectId,
                      threadId,
                    };
                  } finally {
                    openInThisSub -= 1;
                    activeOpenCount -= 1;
                    void subGen;
                  }
                },
              });
            } else {
              detach();
              detach = null;
            }
          } else if (roll < 0.4) {
            controller.setLocalWorkspaceReady(nextRng(rng) < 0.5);
          } else if (roll < 0.8 && detach !== null) {
            const kind = nextRng(rng);
            if (kind < 0.5) {
              const id = `r-${seed}-${nextReqId++}${nextRng(rng) < 0.2 ? "-open-throw" : ""}`;
              dispatch({ ...request, requestId: id });
            } else if (kind < 0.8) {
              const id = `r-${seed}-${nextReqId++}`;
              dispatch({ version: 1, requestId: id, type: "list-client-connections" });
            } else {
              const id = `r-${seed}-${nextReqId++}`;
              dispatch({
                version: 1,
                requestId: id,
                type: "pair-client-connection",
                host: "https://remote.example",
                pairingCode: "ABCD2345EFGH",
              });
            }
          } else {
            await vi.advanceTimersByTimeAsync(1_000);
          }
          await Promise.resolve();
          await Promise.resolve();
        }

        detach?.();
        await vi.advanceTimersByTimeAsync(2_000);
        await Promise.resolve();
        await Promise.resolve();

        expect(maxConcurrentOpenInSub).toBeLessThanOrEqual(1);
        expect(activeOpenCount).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        // Any throwing openLocalWorkspace that completed while subscribed produced internal-error.
        for (const item of completions) {
          if (
            typeof item === "object" &&
            item !== null &&
            "requestId" in item &&
            typeof item.requestId === "string" &&
            item.requestId.endsWith("-open-throw") &&
            "code" in item
          ) {
            expect(item.code).toBe("internal-error");
          }
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
