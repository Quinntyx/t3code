import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import {
  buildMoveThreadUndoInput,
  canKeepThreadsOnProjectDelete,
  canMoveThreadToProject,
  canTurnThreadIntoProject,
  isScratchProject,
  resolveThreadMoveDestinations,
} from "./projects.ts";

describe("isScratchProject", () => {
  it.each([null, undefined])(
    "recognises a loaded scratch project when its environment offers no available root (%s)",
    (scratchWorkspaceRoot) => {
      const project = { workspaceRoot: "/remote/scratch", isScratch: true as const };

      expect(isScratchProject(project, scratchWorkspaceRoot)).toBe(true);
    },
  );
});

describe("resolveThreadMoveDestinations", () => {
  const scratchProject = {
    id: "proj-scratch",
    environmentId: "env-1",
    workspaceRoot: "/scratch",
    title: "No project",
    archivedAt: null,
    pinnedAt: null,
    isScratch: true as const,
  };
  const projects = [
    scratchProject,
    {
      id: "proj-zeta",
      environmentId: "env-1",
      workspaceRoot: "/work/zeta",
      title: "Zeta",
      archivedAt: null,
      pinnedAt: null,
    },
    {
      id: "proj-archived",
      environmentId: "env-1",
      workspaceRoot: "/work/archived",
      title: "Archived",
      archivedAt: "2026-01-01T00:00:00Z",
      pinnedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "proj-other-env",
      environmentId: "env-2",
      workspaceRoot: "/work/other-env",
      title: "Other Env",
      archivedAt: null,
      pinnedAt: null,
    },
    {
      id: "proj-pinned",
      environmentId: "env-1",
      workspaceRoot: "/work/pinned",
      title: "Pinned",
      archivedAt: null,
      pinnedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "proj-alpha",
      environmentId: "env-1",
      workspaceRoot: "/work/alpha",
      title: "Alpha",
      archivedAt: null,
      pinnedAt: null,
    },
  ];
  const rootThreadId = ThreadId.make("thread-dest-1");
  const topLineage = {
    rootThreadId,
    parentThreadId: null,
    relationshipToParent: null,
    sideChat: false,
  } as const;
  const config = {
    scratchWorkspaceRoot: "/scratch",
    environment: { capabilities: { threadMoveToProject: true } },
  };

  it("filters to active non-scratch projects on the environment, pinned first, and locks worktrees to No project", () => {
    const fromScratch = resolveThreadMoveDestinations(
      {
        environmentId: "env-1",
        projectId: scratchProject.id,
        worktreePath: "/scratch/t",
        worktreeRepositoryRoot: null,
        lineage: topLineage,
      },
      scratchProject,
      projects,
      config,
    );
    expect(fromScratch.projects.map((p) => p.title)).toEqual(["Pinned", "Alpha", "Zeta"]);
    expect(fromScratch.includeNoProject).toBe(false);
    expect(fromScratch.lockedToWorktree).toBe(false);

    const alpha = projects.find((p) => p.id === "proj-alpha")!;
    const fromAlpha = resolveThreadMoveDestinations(
      {
        environmentId: "env-1",
        projectId: alpha.id,
        worktreePath: null,
        worktreeRepositoryRoot: null,
        lineage: topLineage,
      },
      alpha,
      projects,
      config,
    );
    expect(fromAlpha.projects.map((p) => p.title)).toEqual(["Pinned", "Zeta"]);
    expect(fromAlpha.includeNoProject).toBe(true);
    expect(fromAlpha.lockedToWorktree).toBe(false);

    const fromWorktree = resolveThreadMoveDestinations(
      {
        environmentId: "env-1",
        projectId: alpha.id,
        worktreePath: "/worktrees/alpha/feat",
        worktreeRepositoryRoot: null,
        lineage: topLineage,
      },
      alpha,
      projects,
      config,
    );
    expect(fromWorktree.projects).toEqual([]);
    expect(fromWorktree.includeNoProject).toBe(true);
    expect(fromWorktree.lockedToWorktree).toBe(true);

    // Worktree thread living in No project preserves worktreeRepositoryRoot through presentThreadShell,
    // only offers its owning repository, and hides the action if that project is gone.
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const scratchWorktreeShell = presentThreadShell(EnvironmentId.make("env-1"), {
      id: ThreadId.make("thread-wt-scratch"),
      projectId: ProjectId.make(scratchProject.id),
      title: "Worktree in scratch",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feat/wt",
      worktreePath: "/worktrees/alpha/feat",
      worktreeRepositoryRoot: "/work/alpha",
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: ThreadId.make("thread-wt-scratch"),
        parentThreadId: null,
        relationshipToParent: null,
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
    });
    expect(scratchWorktreeShell.worktreeRepositoryRoot).toBe("/work/alpha");
    const worktreeInScratch = resolveThreadMoveDestinations(
      scratchWorktreeShell,
      scratchProject,
      projects,
      config,
    );
    expect(worktreeInScratch.projects.map((p) => p.title)).toEqual(["Alpha"]);
    expect(worktreeInScratch.includeNoProject).toBe(false);
    expect(worktreeInScratch.lockedToWorktree).toBe(true);

    // Bare worktree container (<root>) and its normalized checkout (<root>/main) match each other.
    const bareContainerProjects = [
      ...projects,
      {
        id: "proj-bare-main",
        environmentId: "env-1",
        workspaceRoot: "/work/bare/main",
        title: "Bare Main",
        archivedAt: null,
        pinnedAt: null,
      },
    ];
    expect(
      resolveThreadMoveDestinations(
        {
          ...scratchWorktreeShell,
          worktreeRepositoryRoot: "/work/bare",
        },
        scratchProject,
        bareContainerProjects,
        config,
      ).projects.map((p) => p.title),
    ).toEqual(["Bare Main"]);
    expect(
      resolveThreadMoveDestinations(
        {
          ...scratchWorktreeShell,
          worktreeRepositoryRoot: "/work/alpha/main",
        },
        scratchProject,
        projects,
        config,
      ).projects.map((p) => p.title),
    ).toEqual(["Alpha"]);

    expect(
      canMoveThreadToProject(
        {
          ...scratchWorktreeShell,
          worktreePath: "/worktrees/deleted/feat",
          worktreeRepositoryRoot: "/work/deleted-repo",
        },
        scratchProject,
        projects,
        config,
      ),
    ).toBe(false);
  });

  it("builds typed Undo input directly from the server result payload", () => {
    const threadId = ThreadId.make("thread-undo-1");
    const previousProjectId = ProjectId.make("proj-prev");
    expect(
      buildMoveThreadUndoInput(threadId, { projectId: ProjectId.make("proj-next") }),
    ).toBeNull();
    expect(
      buildMoveThreadUndoInput(threadId, {
        projectId: ProjectId.make("proj-next"),
        undo: {
          projectId: previousProjectId,
          token: "undo-token-1",
        },
      }),
    ).toEqual({
      threadId,
      projectId: previousProjectId,
      undoToken: "undo-token-1",
    });
  });
});

describe("thread project move and delete eligibility", () => {
  const scratchProject = {
    id: "proj-scratch",
    environmentId: "env-1",
    workspaceRoot: "/scratch",
    title: "No project",
    archivedAt: null,
    pinnedAt: null,
    isScratch: true as const,
  };
  const alphaProject = {
    id: "proj-alpha",
    environmentId: "env-1",
    workspaceRoot: "/work/alpha",
    title: "Alpha",
    archivedAt: null,
    pinnedAt: null,
  };
  const rootThreadId = ThreadId.make("thread-1");
  const topLineage = {
    rootThreadId,
    parentThreadId: null,
    relationshipToParent: null,
    sideChat: false,
  } as const;
  const sideChatLineage = {
    rootThreadId,
    parentThreadId: rootThreadId,
    relationshipToParent: "fork" as const,
    sideChat: true,
  } as const;
  const fullConfig = {
    scratchWorkspaceRoot: "/scratch",
    environment: {
      capabilities: {
        projectDeleteKeepThreads: true,
        threadProjectFromScratch: true,
        threadMoveToProject: true,
      },
    },
  };

  it("checks keep-threads delete, promotion, and move eligibility consistently", () => {
    expect(canKeepThreadsOnProjectDelete(alphaProject, fullConfig)).toBe(true);
    expect(canKeepThreadsOnProjectDelete(scratchProject, fullConfig)).toBe(false);
    expect(
      canKeepThreadsOnProjectDelete(alphaProject, { ...fullConfig, scratchWorkspaceRoot: null }),
    ).toBe(false);

    expect(
      canTurnThreadIntoProject({ worktreePath: "/scratch/my-thread" }, scratchProject, fullConfig),
    ).toBe(true);
    expect(
      canTurnThreadIntoProject({ worktreePath: "/work/alpha" }, scratchProject, fullConfig),
    ).toBe(false);

    // Scratch thread can move when another active project exists.
    expect(
      canMoveThreadToProject(
        {
          environmentId: "env-1",
          projectId: scratchProject.id,
          worktreePath: "/scratch/t",
          worktreeRepositoryRoot: null,
          lineage: topLineage,
        },
        scratchProject,
        [scratchProject, alphaProject],
        fullConfig,
      ),
    ).toBe(true);
    // Side chats cannot move independently.
    expect(
      canMoveThreadToProject(
        {
          environmentId: "env-1",
          projectId: scratchProject.id,
          worktreePath: "/scratch/t",
          worktreeRepositoryRoot: null,
          lineage: sideChatLineage,
        },
        scratchProject,
        [scratchProject, alphaProject],
        fullConfig,
      ),
    ).toBe(false);
    // Regular worktree thread can move to No project when scratch is available, but not without scratch.
    expect(
      canMoveThreadToProject(
        {
          environmentId: "env-1",
          projectId: alphaProject.id,
          worktreePath: "/worktrees/wt-1",
          worktreeRepositoryRoot: null,
          lineage: topLineage,
        },
        alphaProject,
        [alphaProject, { ...alphaProject, id: "proj-beta", workspaceRoot: "/work/beta" }],
        fullConfig,
      ),
    ).toBe(true);
    expect(
      canMoveThreadToProject(
        {
          environmentId: "env-1",
          projectId: alphaProject.id,
          worktreePath: "/worktrees/wt-1",
          worktreeRepositoryRoot: null,
          lineage: topLineage,
        },
        alphaProject,
        [alphaProject, { ...alphaProject, id: "proj-beta", workspaceRoot: "/work/beta" }],
        { ...fullConfig, scratchWorkspaceRoot: null },
      ),
    ).toBe(false);
  });
});
