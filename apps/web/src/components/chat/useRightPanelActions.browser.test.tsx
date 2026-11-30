import {
  EnvironmentId,
  RunId,
  ThreadId,
  TurnItemId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useDiffPanelStore } from "../../diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { render } from "../../../test/render";
import { useRightPanelActions } from "./useRightPanelActions";

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));
vi.mock("../../state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("../ChatOverlayHosts", () => ({ openDeviceSetupDialog: () => {} }));
vi.mock("../../lib/terminalFocus", () => ({
  focusActivePanelTerminal: () => {},
  focusTerminal: () => {},
}));
vi.mock("../../lib/workspaceFocus", () => ({
  requestWorkspaceContentFocus: () => {},
  requestWorkspaceFocus: () => {},
}));
vi.mock("../../previewStateStore", async (original) => ({
  ...(await original()),
  setActivePreviewTab: () => {},
  useThreadPreviewState: () => ({}),
}));
vi.mock("../preview/addBrowserSurface", () => ({ addBrowserSurface: async () => ({}) }));
vi.mock("../preview/agentOpenedPreviews", () => ({ floatDeviceSurface: () => {} }));
vi.mock("../../previewMiniPlayerStore", () => ({
  browserMiniPlayerSource: () => ({}),
  usePreviewMiniPlayerStore: { getState: () => ({ open: () => {} }) },
}));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: () => ({}),
  toastManager: { add: () => {} },
}));

const ref: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-A"),
};

function Harness() {
  const diffOpen = useRightPanelStore((state) => {
    const panel = selectThreadRightPanelState(state.byThreadKey, ref);
    return panel.isOpen && panel.activeSurfaceId === "diff";
  });
  const { onOpenTurnDiffStable, onOpenToolDiffStable } = useRightPanelActions({
    activeThreadRef: ref,
    activeProject: null,
    activeRightPanelSurface: null,
    activePreviewState: {} as never,
    deviceState: {} as never,
    deviceStateLoaded: false,
    pullRequestPanelTarget: null,
    threadPanelPresentation: "inline",
    isServerThread: true,
    embedded: false,
    diffAvailable: true,
    browserAvailable: false,
    canOperatePreview: false,
    diffOpen,
    previewPanelOpen: false,
    rightPanelOpen: true,
    canMaximizeRightPanel: true,
    rightPanelMaximized: false,
    supportsPullRequests: false,
    pullRequestsSurfaceAvailable: false,
    gitCwd: null,
    activeProjectCwd: null,
    onDiffPanelOpen: undefined,
    closeRightPanelSurface: () => {},
  });
  return (
    <>
      <button onClick={() => onOpenTurnDiffStable(RunId.make("turn-1"))}>Open turn diff</button>
      <button
        onClick={() =>
          onOpenToolDiffStable({
            threadId: ref.threadId,
            itemId: TurnItemId.make("item-1"),
            revision: "r1",
          })
        }
      >
        Open tool diff
      </button>
    </>
  );
}

function reset() {
  useRightPanelStore.setState({
    byThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
  useDiffPanelStore.setState({
    byThreadKey: {},
    branchBaseRefByThreadKey: {},
  });
}

it("keeps the requested tool diff when Diff was not on screen", async () => {
  reset();

  await using screen = await render(<Harness />, {
    // Nothing here navigates; the harness only calls panel actions.
    router: false,
  });
  await screen.getByRole("button", { name: "Open tool diff" }).click();

  expect(useDiffPanelStore.getState().byThreadKey["env-1:thread-A"]).toMatchObject({
    kind: "tool-call",
    itemId: "item-1",
  });
});
