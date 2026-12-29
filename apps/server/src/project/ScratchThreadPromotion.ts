import {
  CommandId,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ProjectMoveThreadUndo,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  checkThreadMovable,
  collectOwnedMoveFamily,
} from "../orchestration-v2/ThreadProjectMove.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ScratchThreadPromotionError extends Schema.TaggedError<ScratchThreadPromotionError>()(
  "ScratchThreadPromotionError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ScratchThreadPromotion extends Context.Service<
  ScratchThreadPromotion,
  {
    /**
     * Turns a No project thread's folder into a project, in place, and moves every
     * thread working in that folder into it. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly created: boolean },
      ScratchThreadPromotionError
    >;
    /**
     * Atomically moves a top-level thread and its owned same-project descendants to another
     * project or to No project (`projectId: null`), detaching live provider sessions whenever a
     * member's working directory changes.
     */
    readonly moveToProject: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      readonly undoToken?: string | undefined;
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly undo?: ProjectMoveThreadUndo;
      },
      ScratchThreadPromotionError
    >;
  }
>()("t3/project/ScratchThreadPromotion") {}

const MAX_UNDO_RECORDS = 256;

interface MoveUndoRecord {
  readonly rootThreadId: ThreadId;
  readonly previousProjectId: ProjectId;
  readonly destinationProjectId: ProjectId;
  readonly threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly expectedWorktreePath: string | null;
    readonly worktreePath: string | null;
    readonly worktreeRepositoryRoot: string | null;
    readonly branch: string | null;
    readonly baseBranch: string | null;
  }>;
}

type ThreadWorkspaceKind =
  | { readonly kind: "main-checkout" }
  | { readonly kind: "direct-scratch" }
  | { readonly kind: "task-folder"; readonly projectId: ProjectId; readonly projectRoot: string }
  | {
      readonly kind: "linked-worktree";
      readonly commonDir: string | null;
      readonly recordedRepositoryRoot: string | null;
      readonly gitRepositoryRoot: string | null;
    };

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const undoRecords = new Map<string, MoveUndoRecord>();
  const recordUndo = (token: string, record: MoveUndoRecord) => {
    undoRecords.set(token, record);
    if (undoRecords.size > MAX_UNDO_RECORDS) {
      const oldest = undoRecords.keys().next().value;
      if (oldest !== undefined) undoRecords.delete(oldest);
    }
  };
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

  const fail = (reason: string) => (cause: unknown) =>
    new ScratchThreadPromotionError({ reason, cause });

  const dispatchFailureReason = (fallback: string) => (cause: unknown) => {
    const detail =
      typeof cause === "object" &&
      cause !== null &&
      "cause" in cause &&
      typeof cause.cause === "string"
        ? cause.cause
        : cause instanceof Error && cause.message.length > 0
          ? cause.message
          : fallback;
    return new ScratchThreadPromotionError({ reason: detail, cause });
  };

  const isDirectScratchDir = Effect.fn("ScratchThreadPromotion.isDirectScratchDir")(function* (
    folder: string,
  ) {
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    if (scratchRoot === undefined) return false;
    return (yield* realPath(path.dirname(folder))) === (yield* realPath(scratchRoot));
  });

  const isExistingDirectory = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const readGitFileTarget = (folder: string) =>
    fileSystem.stat(path.join(folder, ".git")).pipe(
      Effect.flatMap((info) =>
        info.type === "File"
          ? fileSystem.readFileString(path.join(folder, ".git"))
          : Effect.succeed(null),
      ),
      Effect.map((content) => {
        if (content === null) return null;
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
        return match?.[1] === undefined ? null : path.resolve(folder, match[1]);
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * Resolves the owning Git common directory and repository root of a linked Git worktree from its
   * `.git` file and `commondir` entry (submodules lack `commondir`, and main checkouts use a `.git` directory).
   */
  const linkedWorktreeInfo = Effect.fn("ScratchThreadPromotion.linkedWorktreeInfo")(function* (
    folder: string,
  ): Effect.fn.Return<{ readonly commonDir: string; readonly repositoryRoot: string } | null> {
    const gitDir = yield* readGitFileTarget(folder);
    if (gitDir === null) return null;
    const commonDirRaw = yield* fileSystem
      .readFileString(path.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => null));
    if (commonDirRaw === null) return null;
    const trimmed = commonDirRaw.trim();
    if (trimmed.length === 0) return null;
    const commonDir = path.resolve(gitDir, trimmed);
    const repositoryRoot =
      path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    return { commonDir, repositoryRoot };
  });

  const classifyWorkspace = Effect.fn("ScratchThreadPromotion.classifyWorkspace")(function* (
    member: Pick<OrchestrationV2ThreadShell, "worktreePath" | "worktreeRepositoryRoot">,
    inScratchProject: boolean,
  ): Effect.fn.Return<ThreadWorkspaceKind> {
    const { worktreePath } = member;
    if (worktreePath === null) return { kind: "main-checkout" };
    if (yield* isDirectScratchDir(worktreePath)) return { kind: "direct-scratch" };
    const taskFolder = yield* taskFolders
      .findContaining(worktreePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (taskFolder !== null) {
      return {
        kind: "task-folder",
        projectId: taskFolder.projectId,
        projectRoot: taskFolder.projectRoot,
      };
    }
    const isThreadOwnedWorktree =
      !inScratchProject ||
      member.worktreeRepositoryRoot != null ||
      (yield* isManagedWorktreePath(worktreePath));
    if (!isThreadOwnedWorktree) {
      return { kind: "main-checkout" };
    }
    const linked = yield* linkedWorktreeInfo(worktreePath);
    if (linked !== null) {
      return {
        kind: "linked-worktree",
        commonDir: linked.commonDir,
        recordedRepositoryRoot: member.worktreeRepositoryRoot ?? null,
        gitRepositoryRoot: linked.repositoryRoot,
      };
    }
    return {
      kind: "linked-worktree",
      commonDir: null,
      recordedRepositoryRoot: member.worktreeRepositoryRoot ?? null,
      gitRepositoryRoot: null,
    };
  });

  const workspaceOwnedByProject = Effect.fn("ScratchThreadPromotion.workspaceOwnedByProject")(
    function* (
      workspace: Extract<ThreadWorkspaceKind, { readonly kind: "linked-worktree" | "task-folder" }>,
      targetProject: { readonly id: ProjectId; readonly workspaceRoot: string },
    ): Effect.fn.Return<boolean> {
      const targetRealRoot = yield* realPath(targetProject.workspaceRoot);
      if (workspace.kind === "task-folder") {
        return (
          workspace.projectId === targetProject.id ||
          (yield* realPath(workspace.projectRoot)) === targetRealRoot
        );
      }
      if (
        (workspace.recordedRepositoryRoot !== null &&
          (yield* realPath(workspace.recordedRepositoryRoot)) === targetRealRoot) ||
        (workspace.gitRepositoryRoot !== null &&
          (yield* realPath(workspace.gitRepositoryRoot)) === targetRealRoot)
      ) {
        return true;
      }
      // Bare worktree containers point `.git` at `<root>/.bare`, and normalized `<container>/main`
      // checkouts share that bare commonDir through their worktree `commondir`.
      if (workspace.commonDir !== null) {
        const expectedCommonDir = yield* realPath(workspace.commonDir);
        const containerGitDir = yield* readGitFileTarget(targetProject.workspaceRoot);
        if (containerGitDir !== null && (yield* realPath(containerGitDir)) === expectedCommonDir) {
          return true;
        }
        if (path.basename(workspace.commonDir) !== ".git") {
          const targetLinked = yield* linkedWorktreeInfo(targetProject.workspaceRoot);
          if (
            targetLinked !== null &&
            (yield* realPath(targetLinked.commonDir)) === expectedCommonDir
          ) {
            return true;
          }
        }
      }
      return false;
    },
  );

  const promote: ScratchThreadPromotion["Service"]["promote"] = Effect.fn(
    "ScratchThreadPromotion.promote",
  )(function* (input) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ScratchThreadPromotionError({ reason: "Thread not found." }),
      ),
    );
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);
    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;
    if (
      folder === undefined ||
      !(yield* isDirectScratchDir(folder)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ScratchThreadPromotionError({
        reason: "Only a No project thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (isScratch) moveSet.set(thread.id, thread);
    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests", "subagents"], {
          turnItemTypes: [],
          omitSettledSubagentRecords: true,
        })
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
      const movable = checkThreadMovable(records);
      if (!movable.ok) {
        return yield* new ScratchThreadPromotionError({
          reason: `"${candidate.title}" ${movable.reason}`,
        });
      }
    }

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const { projectId, created } = yield* createProject(thread.title, folder);
        for (const candidate of moveSet.values()) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
            })
            .pipe(Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)));
        }
        return { projectId, created };
      }),
    );
  });

  const moveToProject: ScratchThreadPromotion["Service"]["moveToProject"] = Effect.fn(
    "ScratchThreadPromotion.moveToProject",
  )(function* (input) {
    const undoRecord = input.undoToken === undefined ? undefined : undoRecords.get(input.undoToken);
    if (
      input.undoToken !== undefined &&
      (undoRecord === undefined ||
        undoRecord.rootThreadId !== input.threadId ||
        (input.projectId !== null && input.projectId !== undoRecord.previousProjectId))
    ) {
      return yield* new ScratchThreadPromotionError({
        reason: "This move can no longer be undone.",
      });
    }

    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ScratchThreadPromotionError({ reason: "Thread not found." }),
      ),
    );
    if (!isListedThreadLineage(thread.lineage)) {
      return yield* new ScratchThreadPromotionError({
        reason: "Only top-level threads can be moved to a project.",
      });
    }
    if (undoRecord !== undefined && thread.projectId !== undoRecord.destinationProjectId) {
      return yield* new ScratchThreadPromotionError({
        reason: "This move can no longer be undone.",
      });
    }
    const requestedProjectId =
      undoRecord !== undefined ? undoRecord.previousProjectId : input.projectId;
    const sourceIsScratch = yield* managedFolders.isScratchProject(thread.projectId);
    const targetIsScratch =
      requestedProjectId === null || (yield* managedFolders.isScratchProject(requestedProjectId));
    if (sourceIsScratch && targetIsScratch) {
      return yield* new ScratchThreadPromotionError({
        reason: "Choose a project to move this thread into.",
      });
    }
    if (!targetIsScratch && requestedProjectId === thread.projectId) {
      return yield* new ScratchThreadPromotionError({
        reason: "Thread is already in that project.",
      });
    }

    const sourceProject = yield* projects.getById(thread.projectId).pipe(
      Effect.mapError(fail("Could not read the thread's project.")),
      Effect.filterOrFail(
        Option.isSome,
        () => new ScratchThreadPromotionError({ reason: "Source project was not found." }),
      ),
      Effect.map((option) => option.value),
    );

    const targetProject =
      targetIsScratch || requestedProjectId === null
        ? null
        : yield* projects.getById(requestedProjectId).pipe(
            Effect.mapError(fail("Could not read the destination project.")),
            Effect.filterOrFail(
              Option.isSome,
              () =>
                new ScratchThreadPromotionError({
                  reason: "Destination project was not found.",
                }),
            ),
            Effect.map((option) => option.value),
          );
    if (targetProject !== null && targetProject.archivedAt != null) {
      return yield* new ScratchThreadPromotionError({
        reason: "Cannot move a thread into an archived project.",
      });
    }

    const snapshot = yield* Effect.flatten(threads.readShellSnapshot({ familyOf: thread.id })).pipe(
      Effect.mapError(fail("Could not read related threads.")),
    );
    const sameProjectThreads = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (candidate) => candidate.projectId === thread.projectId,
    );
    const family = collectOwnedMoveFamily(thread, sameProjectThreads);

    const savedByThreadId = new Map(
      (undoRecord?.threads ?? []).map((entry) => [entry.threadId, entry]),
    );
    const targetRealRoot =
      targetProject === null ? null : yield* realPath(targetProject.workspaceRoot);
    const threadOverrides: Array<{
      readonly threadId: ThreadId;
      readonly worktreePath: string | null;
      readonly worktreeRepositoryRoot?: string | null;
      readonly branch?: string | null;
      readonly baseBranch?: string | null;
    }> = [];

    if (undoRecord !== undefined && family.length !== undoRecord.threads.length) {
      return yield* new ScratchThreadPromotionError({
        reason: "This move can no longer be undone.",
      });
    }

    for (const member of family) {
      if (undoRecord !== undefined) {
        const saved = savedByThreadId.get(member.id);
        if (saved === undefined || member.worktreePath !== saved.expectedWorktreePath) {
          return yield* new ScratchThreadPromotionError({
            reason: "This move can no longer be undone.",
          });
        }
        if (
          saved.worktreePath !== null &&
          saved.worktreePath !== member.worktreePath &&
          !(yield* isExistingDirectory(saved.worktreePath))
        ) {
          return yield* new ScratchThreadPromotionError({
            reason: "The previous workspace folder is no longer available.",
          });
        }
        threadOverrides.push({
          threadId: member.id,
          worktreePath: saved.worktreePath,
          worktreeRepositoryRoot: saved.worktreeRepositoryRoot,
          branch: saved.branch,
          baseBranch: saved.baseBranch,
        });
        continue;
      }

      if (!targetIsScratch) {
        if (
          member.worktreePath !== null &&
          (yield* realPath(member.worktreePath)) === targetRealRoot
        ) {
          threadOverrides.push({
            threadId: member.id,
            worktreePath: null,
            worktreeRepositoryRoot: null,
            branch: member.branch,
            baseBranch: member.baseBranch ?? null,
          });
          continue;
        }
        const workspace = yield* classifyWorkspace(member, sourceIsScratch);
        if (workspace.kind === "linked-worktree" || workspace.kind === "task-folder") {
          if (yield* workspaceOwnedByProject(workspace, targetProject!)) {
            threadOverrides.push({
              threadId: member.id,
              worktreePath: member.worktreePath,
              worktreeRepositoryRoot: null,
              branch: member.branch,
              baseBranch: member.baseBranch ?? null,
            });
            continue;
          }
          return yield* new ScratchThreadPromotionError({
            reason:
              workspace.kind === "task-folder"
                ? member.id === thread.id
                  ? "Threads in a task folder can only be moved to No project or their owning project."
                  : `"${member.title}" is in a task folder and cannot be moved to another project.`
                : member.id === thread.id
                  ? "Threads in a Git worktree can only be moved to No project or their owning repository."
                  : `"${member.title}" is in a Git worktree and cannot be moved to another project.`,
          });
        }
      }
    }

    // Check movability before lazily creating the No project record when moving to scratch.
    for (const member of family) {
      const records = yield* threads
        .getThreadRecords(member.id, ["runs", "runtimeRequests", "subagents"], {
          turnItemTypes: [],
          omitSettledSubagentRecords: true,
        })
        .pipe(Effect.mapError(fail(`Could not read "${member.title}".`)));
      const movable = checkThreadMovable(records);
      if (!movable.ok) {
        return yield* new ScratchThreadPromotionError({
          reason: `"${member.title}" ${movable.reason}`,
        });
      }
    }

    const targetProjectId = targetIsScratch
      ? requestedProjectId !== null
        ? requestedProjectId
        : (yield* managedFolders.ensureScratchProject.pipe(
            Effect.mapError((cause) => new ScratchThreadPromotionError({ reason: cause.message })),
          )).projectId
      : targetProject!.id;

    const targetBranch =
      targetProject === null
        ? undefined
        : yield* git
            .currentBranch(targetProject.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));

    const overrideByThreadId = new Map(threadOverrides.map((entry) => [entry.threadId, entry]));
    const nextUndoSnapshot: MoveUndoRecord = {
      rootThreadId: thread.id,
      previousProjectId: thread.projectId,
      destinationProjectId: targetProjectId,
      threads: family.map((member) => {
        const override = overrideByThreadId.get(member.id);
        const expectedWorktreePath =
          override !== undefined
            ? override.worktreePath
            : targetIsScratch
              ? (member.worktreePath ?? sourceProject.workspaceRoot)
              : null;
        return {
          threadId: member.id,
          expectedWorktreePath,
          worktreePath: member.worktreePath,
          worktreeRepositoryRoot: member.worktreeRepositoryRoot ?? null,
          branch: member.branch,
          baseBranch: member.baseBranch ?? null,
        };
      }),
    };

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const commandId = CommandId.make(`thread-move:${yield* randomId}`);
        yield* threads
          .dispatch({
            type: "thread.project.move",
            commandId,
            threadId: thread.id,
            projectId: targetProjectId,
            sourceIsScratch,
            targetIsScratch,
            expectedSourceProjectId: thread.projectId,
            ...(targetBranch === undefined ? {} : { targetBranch }),
            expectedMembers: family.map((member) => ({
              threadId: member.id,
              worktreePath: member.worktreePath,
            })),
            ...(threadOverrides.length === 0 ? {} : { threadOverrides }),
          })
          .pipe(
            Effect.mapError(dispatchFailureReason(`Could not move "${thread.title}". Try again.`)),
          );
        if (input.undoToken !== undefined) {
          undoRecords.delete(input.undoToken);
          return { projectId: targetProjectId };
        }
        const token = yield* randomId;
        recordUndo(token, nextUndoSnapshot);
        return {
          projectId: targetProjectId,
          undo: { projectId: thread.projectId, token },
        };
      }),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ScratchThreadPromotion.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const id = yield* randomId;
    return yield* projects
      .bootstrap({
        commandId: CommandId.make(`scratch-promotion-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.map(({ project, created }) => ({ projectId: project.id, created })),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            Effect.succeed({ projectId: conflict.conflictingProjectId, created: false }),
        }),
        Effect.mapError(fail("Could not create the project.")),
      );
  });

  return ScratchThreadPromotion.of({ promote, moveToProject });
});

export const layer = Layer.effect(ScratchThreadPromotion, make);
