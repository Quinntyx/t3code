import {
  ProjectId,
  ThreadId,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
  type DesktopAppOpenWorkspaceRequest,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";

const state = vi.hoisted(() => ({
  catalogReady: true,
  localWorkspaceReady: false,
  openCalls: [] as Array<{ readyAtRender: boolean; request: DesktopAppOpenWorkspaceRequest }>,
  listConnectionsResult: [] as Array<unknown>,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ isReady: state.catalogReady }),
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: {} },
}));

vi.mock("../../connection/clientCatalog", () => ({
  listClientConnectionsCommand: "listClientConnections",
  pairClientConnectionCommand: "pairClientConnection",
  removeClientConnectionCommand: "removeClientConnection",
}));

vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {},
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: vi.fn(async (_registry: unknown, command: unknown) => {
    if (command === "listClientConnections") {
      return { _tag: "Success", value: state.listConnectionsResult };
    }
    return { _tag: "Success", value: undefined };
  }) as never,
  squashAtomCommandFailure: ((result: unknown) => new Error(String(result))) as never,
}));

vi.mock("../../hooks/useOpenLocalWorkspace", () => ({
  useOpenLocalWorkspace: () => {
    // Capture the render-time readiness flag to detect stale closures after awaiting readiness.
    const readyAtRender = state.localWorkspaceReady;
    return {
      ready: readyAtRender,
      open: async (
        request: DesktopAppOpenWorkspaceRequest,
      ): Promise<DesktopAppActivationResponse> => {
        state.openCalls.push({ readyAtRender, request });
        if (!readyAtRender) {
          return {
            version: 1,
            requestId: request.requestId,
            ok: false,
            code: "environment-unavailable",
            message: "stale pre-connect closure",
          };
        }
        return {
          version: 1,
          requestId: request.requestId,
          ok: true,
          projectId: ProjectId.make("project-1"),
          threadId: ThreadId.make("thread-1"),
        };
      },
    };
  },
}));

import { DesktopAppActivationCoordinator } from "./DesktopAppActivationCoordinator";

const openRequest: DesktopAppOpenWorkspaceRequest = {
  version: 1,
  requestId: "open-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
};

function setup() {
  state.catalogReady = true;
  state.localWorkspaceReady = false;
  state.openCalls = [];
  state.listConnectionsResult = [];

  let requestHandler: ((request: DesktopAppActivationRequest) => void) | null = null;
  const setReady = vi.fn(async () => undefined);
  const complete = vi.fn(async (_response: DesktopAppActivationResponse) => undefined);
  const bridge = {
    appActivation: {
      onRequest: (listener: (request: DesktopAppActivationRequest) => void) => {
        requestHandler = listener;
        return () => {
          requestHandler = null;
        };
      },
      setReady,
      complete,
    },
  };

  return {
    bridge,
    setReady,
    complete,
    dispatch: (request: DesktopAppActivationRequest) => {
      if (!requestHandler) throw new Error("request listener not registered");
      requestHandler(request);
    },
  };
}

describe("DesktopAppActivationCoordinator", () => {
  it("invokes the post-connect open closure once local workspace becomes ready", async () => {
    const { bridge, setReady, complete, dispatch } = setup();
    using _desktopBridge = stubGlobal("desktopBridge", bridge);
    // Coordinator renders null and does not read router state.
    await using screen = await render(<DesktopAppActivationCoordinator />, { router: false });

    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(true));

    dispatch(openRequest);
    expect(state.openCalls).toEqual([]);

    state.localWorkspaceReady = true;
    await screen.rerender(<DesktopAppActivationCoordinator />);

    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(state.openCalls).toEqual([{ readyAtRender: true, request: openRequest }]);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        requestId: "open-1",
        projectId: ProjectId.make("project-1"),
        threadId: ThreadId.make("thread-1"),
      }),
    );
  });

  it("does not run open or complete when unmounted while waiting for local workspace readiness", async () => {
    const { bridge, setReady, complete, dispatch } = setup();
    using _desktopBridge = stubGlobal("desktopBridge", bridge);
    // Coordinator renders null and does not read router state.
    await using screen = await render(<DesktopAppActivationCoordinator />, { router: false });

    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(true));

    dispatch(openRequest);
    await screen.unmount();
    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(false));

    expect(state.openCalls).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("serves client-catalog requests before local workspace is ready", async () => {
    const { bridge, setReady, complete, dispatch } = setup();
    using _desktopBridge = stubGlobal("desktopBridge", bridge);
    // Coordinator renders null and does not read router state.
    await using _screen = await render(<DesktopAppActivationCoordinator />, { router: false });

    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(true));

    dispatch({
      version: 1,
      requestId: "list-1",
      type: "list-client-connections",
    });

    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledWith({
      version: 1,
      requestId: "list-1",
      ok: true,
      type: "list-client-connections",
      connections: [],
    });
  });

  it("handles catalog readiness toggling without head-of-line blocking client-catalog requests behind open-workspace", async () => {
    const { bridge, setReady, complete, dispatch } = setup();
    using _desktopBridge = stubGlobal("desktopBridge", bridge);
    // Coordinator renders null and does not read router state.
    await using screen = await render(<DesktopAppActivationCoordinator />, { router: false });

    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(true));

    // Queue an open-workspace while localWorkspaceReady is still false; list must complete right away.
    dispatch(openRequest);
    dispatch({ version: 1, requestId: "list-while-waiting", type: "list-client-connections" });

    await vi.waitFor(() =>
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "list-while-waiting", ok: true }),
      ),
    );
    expect(state.openCalls).toEqual([]);

    // Toggle catalog.isReady false -> true to simulate remounting subscription while open-workspace waited.
    state.catalogReady = false;
    await screen.rerender(<DesktopAppActivationCoordinator />);
    await vi.waitFor(() => expect(setReady).toHaveBeenCalledWith(false));

    state.catalogReady = true;
    state.localWorkspaceReady = true;
    await screen.rerender(<DesktopAppActivationCoordinator />);
    await vi.waitFor(() => expect(setReady).toHaveBeenCalledTimes(3));

    dispatch({ ...openRequest, requestId: "open-after-toggle" });
    await vi.waitFor(() =>
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "open-after-toggle", ok: true }),
      ),
    );
    expect(state.openCalls).toEqual([
      { readyAtRender: true, request: { ...openRequest, requestId: "open-after-toggle" } },
    ]);
  });
});
