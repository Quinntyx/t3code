import { ProjectId, ThreadId, type DesktopAppActivationRequest } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { DesktopAppActivationBroker } from "./DesktopAppActivationBroker.ts";

const request: DesktopAppActivationRequest = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
};

describe("DesktopAppActivationBroker", () => {
  it("focuses immediately and waits for renderer readiness", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });

    const response = broker.request(request);
    expect(activate).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();

    broker.registerRenderer(send);
    expect(send).toHaveBeenCalledWith(request);
    broker.complete({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(response).resolves.toMatchObject({ ok: true, projectId: "project-1" });
    broker.close();
  });

  it("fails an in-flight request when the renderer goes away", async () => {
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    broker.registerRenderer(vi.fn());

    const response = broker.request(request);
    broker.clearRenderer();

    await expect(response).resolves.toMatchObject({
      ok: false,
      code: "renderer-unavailable",
    });
    broker.close();
  });

  it("never sends a canceled request that was queued behind another request", async () => {
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    broker.registerRenderer(send);
    const secondRequest = { ...request, requestId: "request-2" };

    const firstResponse = broker.request(request);
    const secondResponse = broker.request(secondRequest);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(request);

    broker.cancel(secondRequest.requestId);
    broker.complete({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(firstResponse).resolves.toMatchObject({ ok: true });
    await expect(secondResponse).resolves.toMatchObject({ ok: false });
    expect(send).toHaveBeenCalledTimes(1);
    broker.close();
  });

  it("does not focus the desktop window for client connection catalog requests", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });

    // Without an attached renderer, client-catalog requests fail fast instead of hanging.
    const noWindowRequest: DesktopAppActivationRequest = {
      version: 1,
      requestId: "list-no-window",
      type: "list-client-connections",
    };
    await expect(broker.request(noWindowRequest)).resolves.toMatchObject({
      ok: false,
      code: "renderer-unavailable",
    });
    expect(activate).not.toHaveBeenCalled();

    broker.registerRenderer(send);

    const listRequest: DesktopAppActivationRequest = {
      version: 1,
      requestId: "list-1",
      type: "list-client-connections",
    };
    const response = broker.request(listRequest);
    expect(activate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(listRequest);

    broker.complete({
      version: 1,
      requestId: listRequest.requestId,
      ok: true,
      type: "list-client-connections",
      connections: [],
    });
    await expect(response).resolves.toMatchObject({
      ok: true,
      type: "list-client-connections",
      connections: [],
    });
    broker.close();
  });

  it("fails queued client-catalog requests immediately when the renderer detaches", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
      broker.registerRenderer(send);

      const first = broker.request(request);
      const queuedList = broker.request({
        version: 1,
        requestId: "list-queued",
        type: "list-client-connections",
      });
      expect(send).toHaveBeenCalledTimes(1);

      broker.clearRenderer();

      await expect(first).resolves.toMatchObject({
        ok: false,
        code: "renderer-unavailable",
      });
      await expect(queuedList).resolves.toMatchObject({
        ok: false,
        code: "renderer-unavailable",
      });
      expect(vi.getTimerCount()).toBe(0);
      broker.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails client-catalog requests immediately when the renderer sender throws", async () => {
    vi.useFakeTimers();
    try {
      const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
      broker.registerRenderer(() => {
        throw new Error("webContents destroyed");
      });

      const listResponse = broker.request({
        version: 1,
        requestId: "list-throw",
        type: "list-client-connections",
      });

      await expect(listResponse).resolves.toMatchObject({
        ok: false,
        code: "renderer-unavailable",
      });
      expect(vi.getTimerCount()).toBe(0);
      broker.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores complete() for requests that have not been dispatched yet", async () => {
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    broker.registerRenderer(send);

    const first = broker.request(request);
    const second = broker.request({
      version: 1,
      requestId: "list-queued",
      type: "list-client-connections",
    });

    // Attempt to complete the queued second request before it has been dispatched.
    broker.complete({
      version: 1,
      requestId: "list-queued",
      ok: true,
      type: "list-client-connections",
      connections: [],
    });

    broker.complete({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });
    await expect(first).resolves.toMatchObject({ ok: true });

    // The second request must now be dispatched and only settle once completed after dispatch.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "list-queued" }));

    broker.complete({
      version: 1,
      requestId: "list-queued",
      ok: true,
      type: "list-client-connections",
      connections: [],
    });
    await expect(second).resolves.toMatchObject({ ok: true, type: "list-client-connections" });
    broker.close();
  });

  it("preserves single-in-flight and liveness invariants across deterministic randomized schedules", async () => {
    vi.useFakeTimers();
    try {
      const nextSeed = (state: { value: number }) => {
        state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0;
        return state.value / 0x100000000;
      };

      for (let seed = 1; seed <= 64; seed += 1) {
        const rng = { value: seed };
        const broker = new DesktopAppActivationBroker({
          requestTimeoutMs: 1_000,
          activate: () => undefined,
        });

        let rendererAttached = false;
        let throwOnNextSend = false;
        let nextId = 1;
        const dispatchedIds = new Set<string>();
        const everDispatched = new Set<string>();
        const active = new Map<
          string,
          {
            readonly request: DesktopAppActivationRequest;
            settledCount: number;
            response: unknown;
          }
        >();

        const attachRenderer = () => {
          rendererAttached = true;
          broker.registerRenderer((dispatched) => {
            if (throwOnNextSend) {
              throwOnNextSend = false;
              rendererAttached = false;
              throw new Error("simulated IPC send error");
            }
            expect(everDispatched.has(dispatched.requestId)).toBe(false);
            expect(dispatchedIds.size).toBe(0);
            everDispatched.add(dispatched.requestId);
            dispatchedIds.add(dispatched.requestId);
          });
        };

        const checkInvariants = () => {
          expect(dispatchedIds.size).toBeLessThanOrEqual(1);
          if (!rendererAttached) {
            for (const entry of active.values()) {
              if (entry.settledCount === 0) {
                expect(entry.request.type).toBe("open-workspace");
              }
            }
          }
        };

        for (let step = 0; step < 30; step += 1) {
          const roll = nextSeed(rng);
          if (roll < 0.18) {
            throwOnNextSend = nextSeed(rng) < 0.25;
            attachRenderer();
          } else if (roll < 0.3) {
            rendererAttached = false;
            dispatchedIds.clear();
            broker.clearRenderer();
          } else if (roll < 0.58) {
            const id = `req-${seed}-${nextId++}`;
            const kind = nextSeed(rng);
            const req: DesktopAppActivationRequest =
              kind < 0.4
                ? {
                    version: 1,
                    requestId: id,
                    type: "open-workspace",
                    workspaceRoot: `/workspace/${id}`,
                    platform: "linux",
                  }
                : kind < 0.7
                  ? { version: 1, requestId: id, type: "list-client-connections" }
                  : {
                      version: 1,
                      requestId: id,
                      type: "pair-client-connection",
                      host: "https://remote.example",
                      pairingCode: "ABCD2345EFGH",
                    };
            const record = { request: req, settledCount: 0, response: undefined as unknown };
            active.set(id, record);
            void broker.request(req).then((response) => {
              record.settledCount += 1;
              record.response = response;
              dispatchedIds.delete(id);
            });
          } else if (roll < 0.76) {
            const keys = [...active.keys()];
            if (keys.length > 0) {
              const id = keys[Math.floor(nextSeed(rng) * keys.length)]!;
              const record = active.get(id)!;
              const wasDispatched = dispatchedIds.has(id);
              broker.complete(
                record.request.type === "open-workspace"
                  ? {
                      version: 1,
                      requestId: id,
                      ok: true,
                      projectId: ProjectId.make("project-1"),
                      threadId: ThreadId.make("thread-1"),
                    }
                  : {
                      version: 1,
                      requestId: id,
                      ok: true,
                      type: "list-client-connections",
                      connections: [],
                    },
              );
              if (wasDispatched) {
                dispatchedIds.delete(id);
              }
            }
          } else if (roll < 0.88) {
            const keys = [...active.keys()];
            if (keys.length > 0) {
              const id = keys[Math.floor(nextSeed(rng) * keys.length)]!;
              dispatchedIds.delete(id);
              broker.cancel(id);
            }
          } else {
            await vi.advanceTimersByTimeAsync(nextSeed(rng) < 0.5 ? 1_000 : 25_000);
          }
          await Promise.resolve();
          checkInvariants();
        }

        broker.close();
        // Registering after close must be ignored.
        broker.registerRenderer(() => {
          throw new Error("should not dispatch after close");
        });
        await Promise.resolve();

        for (const entry of active.values()) {
          expect(entry.settledCount).toBe(1);
        }
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
