import { type ProjectMutation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type ManagedProjectFolders } from "./ManagedProjectFolders.ts";
import { type ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import { ProjectInvalidError, type ProjectService } from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

type ProjectDeleteScratchFolders = Pick<
  ManagedProjectFolders["Service"],
  "ensureScratchProject" | "isScratchProject"
>;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
  managedFolders?: ProjectDeleteScratchFolders,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
      });

    case "project.update":
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.workspaceRoot === undefined ? {} : { workspaceRoot: mutation.workspaceRoot }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
        ...(mutation.trackFolders === undefined ? {} : { trackFolders: mutation.trackFolders }),
        ...(mutation.untrackFolders === undefined
          ? {}
          : { untrackFolders: mutation.untrackFolders }),
        ...(mutation.pinned === undefined ? {} : { pinned: mutation.pinned }),
        ...(mutation.archived === undefined ? {} : { archived: mutation.archived }),
      });

    case "project.delete": {
      if (mutation.keepThreads === true) {
        if (mutation.force === true) {
          return yield* new ProjectInvalidError({
            projectId: mutation.projectId,
            detail: "Pass either force or keepThreads, not both.",
          });
        }
        if (managedFolders === undefined) {
          return yield* new ProjectInvalidError({
            projectId: mutation.projectId,
            detail: "Threads without a project are not available on this environment.",
          });
        }
        if (yield* managedFolders.isScratchProject(mutation.projectId)) {
          return yield* new ProjectInvalidError({
            projectId: mutation.projectId,
            detail: 'Cannot keep threads when removing "No project".',
          });
        }
        return yield* projects.delete({
          commandId: mutation.commandId,
          projectId: mutation.projectId,
          threads: {
            mode: "move",
            resolveTargetProjectId: managedFolders.ensureScratchProject.pipe(
              Effect.map(({ projectId }) => projectId),
              Effect.mapError(
                (cause) =>
                  new ProjectInvalidError({
                    projectId: mutation.projectId,
                    detail: cause.message,
                  }),
              ),
            ),
          },
        });
      }
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === true ? { threads: { mode: "delete" as const } } : {}),
        ...(mutation.expectedThreadIds === undefined
          ? {}
          : { expectedThreadIds: mutation.expectedThreadIds }),
        ...(mutation.snapshotSequence === undefined
          ? {}
          : { snapshotSequence: mutation.snapshotSequence }),
      });
    }
  }
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations,
  clones: Pick<ProjectCloneTracker["Service"], "discard">,
  mutation: ProjectMutation,
  managedFolders?: ProjectDeleteScratchFolders,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation, managedFolders);
  return yield* projectMutationOperation(projects, mutation, managedFolders).pipe(
    Effect.tap(() => clones.discard(mutation.projectId)),
    Effect.uninterruptible,
  );
});
