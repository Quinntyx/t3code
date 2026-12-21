import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";

const envId = EnvironmentId.make("env-1");
const scratchProjectId = ProjectId.make("proj-scratch");
const alphaProjectId = ProjectId.make("proj-alpha");
const betaProjectId = ProjectId.make("proj-beta");
const threadId = ThreadId.make("thread-1");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

type MockProject = {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt: null;
  readonly pinnedAt: string | null;
  readonly isScratch?: true;
};

const state = vi.hoisted(() => ({
  thread: null as EnvironmentThreadShell | null,
  projects: [] as ReadonlyArray<MockProject>,
  serverConfigs: new Map<
    EnvironmentId,
    {
      readonly scratchWorkspaceRoot: string | null;
      readonly environment: { readonly capabilities: { readonly threadMoveToProject: boolean } };
    }
  >(),
}));

vi.mock(import("~/state/entities"), () => ({
  useThreadShell: (() => state.thread) as never,
  useProjects: (() => state.projects) as never,
  useServerConfigs: (() => state.serverConfigs) as never,
}));

vi.mock(import("./ProjectFavicon"), () => ({
  ProjectFavicon: (() => null) as never,
}));

import {
  MoveThreadToProjectDialogHost,
  requestMoveThreadToProject,
} from "./MoveThreadToProjectDialog";

function setup(threadOverrides?: Partial<OrchestrationV2ThreadShell>) {
  state.projects = [
    {
      id: scratchProjectId,
      environmentId: envId,
      title: "No project",
      workspaceRoot: "/scratch",
      archivedAt: null,
      pinnedAt: null,
      isScratch: true,
    },
    {
      id: alphaProjectId,
      environmentId: envId,
      title: "Alpha App",
      workspaceRoot: "/work/alpha",
      archivedAt: null,
      pinnedAt: null,
    },
    {
      id: betaProjectId,
      environmentId: envId,
      title: "Beta Service",
      workspaceRoot: "/work/beta",
      archivedAt: null,
      pinnedAt: null,
    },
  ];
  state.serverConfigs = new Map([
    [
      envId,
      {
        scratchWorkspaceRoot: "/scratch",
        environment: { capabilities: { threadMoveToProject: true } },
      },
    ],
  ]);
  state.thread = presentThreadShell(envId, {
    id: threadId,
    projectId: scratchProjectId,
    title: "Quick notes",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: "/scratch/quick-notes",
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
      sideChat: false,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...threadOverrides,
  });
}

describe("MoveThreadToProjectDialog", () => {
  it("filters destinations by search query and resolves the chosen project via keyboard", async () => {
    setup();
    // MoveThreadToProjectDialog reads store mocks directly and never touches router hooks.
    await using _screen = await render(<MoveThreadToProjectDialogHost />, { router: false });

    const choicePromise = requestMoveThreadToProject({ environmentId: envId, threadId });
    const searchInput = page.getByPlaceholder("Search projects…");
    await expect.element(searchInput).toBeVisible();
    await userEvent.fill(searchInput, "beta");
    await expect.element(page.getByText("Beta Service")).toBeVisible();
    await expect.element(page.getByText("Alpha App")).not.toBeInTheDocument();

    await userEvent.keyboard("{Enter}");
    await expect(choicePromise).resolves.toEqual({
      projectId: betaProjectId,
      projectTitle: "Beta Service",
    });
  });

  it("explains worktree restriction, hides search, and confirms No project from the keyboard", async () => {
    setup({
      projectId: alphaProjectId,
      worktreePath: "/worktrees/alpha/feat",
    });
    // MoveThreadToProjectDialog reads store mocks directly and never touches router hooks.
    await using _screen = await render(<MoveThreadToProjectDialogHost />, { router: false });

    const choicePromise = requestMoveThreadToProject({ environmentId: envId, threadId });
    await expect
      .element(page.getByText("Threads in a Git worktree can only be moved to No project."))
      .toBeVisible();
    await expect.element(page.getByPlaceholder("Search projects…")).not.toBeInTheDocument();
    await expect.element(page.getByText("Beta Service")).not.toBeInTheDocument();

    const noProjectButton = page.getByRole("button", { name: /No project/ });
    await expect.element(noProjectButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(choicePromise).resolves.toEqual({
      projectId: null,
      projectTitle: "No project",
    });
  });

  it("restricts a No project worktree thread to its owning repository and confirms from the keyboard", async () => {
    setup({
      projectId: scratchProjectId,
      worktreePath: "/worktrees/alpha/feat",
      worktreeRepositoryRoot: "/work/alpha",
    });
    // MoveThreadToProjectDialog reads store mocks directly and never touches router hooks.
    await using _screen = await render(<MoveThreadToProjectDialogHost />, { router: false });

    const choicePromise = requestMoveThreadToProject({ environmentId: envId, threadId });
    await expect
      .element(
        page.getByText("Threads in a Git worktree can only be moved back to their owning project."),
      )
      .toBeVisible();
    await expect.element(page.getByText("Beta Service")).not.toBeInTheDocument();

    const ownerButton = page.getByRole("button", { name: /Alpha App/ });
    await expect.element(ownerButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(choicePromise).resolves.toEqual({
      projectId: alphaProjectId,
      projectTitle: "Alpha App",
    });
  });
});
