import {
  isListedThreadLineage,
  type ProjectMoveThreadInput,
  type ProjectMoveThreadResult,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isExplicitRelativePath,
  isUncPath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";

export { normalizeProjectPathForComparison };

export const isWindowsPlatform = (platform: string): boolean => {
  return /^win(dows)?/i.test(platform);
};

function getAbsolutePathKind(value: string): "unix" | "windows" | null {
  if (isWindowsDrivePath(value) || isUncPath(value)) {
    return "windows";
  }
  if (value.startsWith("/")) {
    return "unix";
  }
  return null;
}

function preferredPathSeparator(value: string): "/" | "\\" {
  const absolutePathKind = getAbsolutePathKind(value);
  if (absolutePathKind === "windows") return "\\";
  if (absolutePathKind === "unix") return "/";
  return value.includes("\\") ? "\\" : "/";
}

export function hasTrailingPathSeparator(value: string): boolean {
  return (getAbsolutePathKind(value) === "unix" ? /\/$/ : /[\\/]$/).test(value);
}

export { isExplicitRelativePath as isExplicitRelativeProjectPath };

function splitPathSegments(value: string, separator: "/" | "\\"): string[] {
  return value.split(separator === "/" ? /\/+/ : /[\\/]+/).filter(Boolean);
}

function getLastPathSeparatorIndex(value: string): number {
  if (getAbsolutePathKind(value) === "unix") {
    return value.lastIndexOf("/");
  }
  return Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
}

function splitAbsolutePath(value: string): {
  root: string;
  separator: "/" | "\\";
  segments: string[];
} | null {
  if (isWindowsDrivePath(value)) {
    const root = `${value.slice(0, 2)}\\`;
    const segments = splitPathSegments(value.slice(root.length), "\\");
    return { root, separator: "\\", segments };
  }
  if (isUncPath(value)) {
    const segments = splitPathSegments(value, "\\");
    const [server, share, ...rest] = segments;
    if (!server || !share) return null;
    return {
      root: `\\\\${server}\\${share}\\`,
      separator: "\\",
      segments: rest,
    };
  }
  if (value.startsWith("/")) {
    return {
      root: "/",
      separator: "/",
      segments: splitPathSegments(value.slice(1), "/"),
    };
  }
  return null;
}

export function isFilesystemBrowseQuery(value: string, platform = ""): boolean {
  const allowWindowsPaths = isWindowsPlatform(platform);
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value.startsWith("/") ||
    value.startsWith("~/") ||
    (allowWindowsPaths && isWindowsAbsolutePath(value))
  );
}

export function isUnsupportedWindowsProjectPath(value: string, platform: string): boolean {
  return isWindowsAbsolutePath(value) && !isWindowsPlatform(platform);
}

export function resolveProjectPathForDispatch(value: string, cwd?: string | null): string {
  const trimmedValue = value.trim();
  if (!isExplicitRelativePath(trimmedValue) || !cwd) {
    return normalizeProjectPathForDispatch(trimmedValue);
  }

  const absoluteBase = splitAbsolutePath(normalizeProjectPathForDispatch(cwd));
  if (!absoluteBase) {
    return normalizeProjectPathForDispatch(trimmedValue);
  }

  const nextSegments = [...absoluteBase.segments];
  for (const segment of trimmedValue.split(/[\\/]+/)) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      nextSegments.pop();
      continue;
    }
    nextSegments.push(segment);
  }

  const joinedPath = nextSegments.join(absoluteBase.separator);
  return normalizeProjectPathForDispatch(
    joinedPath.length === 0 ? absoluteBase.root : `${absoluteBase.root}${joinedPath}`,
  );
}

export function findProjectByPath<T extends { workspaceRoot?: string; cwd?: string }>(
  projects: ReadonlyArray<T>,
  candidatePath: string,
): T | undefined {
  const normalizedCandidate = normalizeProjectPathForComparison(candidatePath);
  if (normalizedCandidate.length === 0) {
    return undefined;
  }
  return projects.find((project) => {
    const cwd = project.workspaceRoot ?? project.cwd;
    return cwd ? normalizeProjectPathForComparison(cwd) === normalizedCandidate : false;
  });
}

export function isScratchProject(
  project: { readonly workspaceRoot: string; readonly isScratch?: true },
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  return (
    project.isScratch === true ||
    (scratchWorkspaceRoot != null &&
      findProjectByPath([project], scratchWorkspaceRoot) !== undefined)
  );
}

/** True when `folderPath` sits directly inside `scratchWorkspaceRoot` (a thread's own scratch folder). */
function isDirectScratchFolder(
  folderPath: string | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  if (!folderPath || !scratchWorkspaceRoot) return false;
  const parent = getBrowseParentPath(folderPath);
  return (
    parent !== null &&
    normalizeProjectPathForComparison(parent) ===
      normalizeProjectPathForComparison(scratchWorkspaceRoot)
  );
}

/** True when `project` can be deleted while moving its threads to No project. */
export function canKeepThreadsOnProjectDelete(
  project: { readonly workspaceRoot?: string; readonly isScratch?: boolean } | null | undefined,
  serverConfig:
    | {
        readonly scratchWorkspaceRoot?: string | null;
        readonly environment: {
          readonly capabilities: { readonly projectDeleteKeepThreads?: boolean };
        };
      }
    | null
    | undefined,
): boolean {
  if (project?.isScratch === true) return false;
  if (
    project?.workspaceRoot !== undefined &&
    serverConfig?.scratchWorkspaceRoot != null &&
    findProjectByPath(
      [{ workspaceRoot: project.workspaceRoot }],
      serverConfig.scratchWorkspaceRoot,
    ) !== undefined
  ) {
    return false;
  }
  return (
    serverConfig?.environment.capabilities.projectDeleteKeepThreads === true &&
    serverConfig.scratchWorkspaceRoot != null
  );
}

/** True when a No project thread sits in its own direct scratch folder and can become a project. */
export function canTurnThreadIntoProject(
  thread: { readonly worktreePath: string | null },
  project: { readonly workspaceRoot?: string; readonly isScratch?: true } | null | undefined,
  serverConfig:
    | {
        readonly scratchWorkspaceRoot?: string | null;
        readonly environment: {
          readonly capabilities: { readonly threadProjectFromScratch?: boolean };
        };
      }
    | null
    | undefined,
): boolean {
  const inScratch =
    project != null &&
    (project.isScratch === true ||
      (project.workspaceRoot !== undefined &&
        isScratchProject(
          {
            workspaceRoot: project.workspaceRoot,
            ...(project.isScratch ? { isScratch: true } : {}),
          },
          serverConfig?.scratchWorkspaceRoot,
        )));
  return (
    inScratch &&
    thread.worktreePath !== null &&
    serverConfig?.environment.capabilities.threadProjectFromScratch === true &&
    isDirectScratchFolder(thread.worktreePath, serverConfig.scratchWorkspaceRoot)
  );
}

/** Active non-scratch projects on `environmentId` that a thread can move into, pinned first. */
function listMoveTargetProjects<
  T extends {
    readonly id: string;
    readonly environmentId: string;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly archivedAt?: unknown;
    readonly pinnedAt?: unknown;
    readonly isScratch?: true;
  },
>(
  projects: ReadonlyArray<T>,
  environmentId: string,
  scratchWorkspaceRoot: string | null | undefined,
  options?: { readonly excludeProjectId?: string },
): ReadonlyArray<T> {
  const excludeProjectId = options?.excludeProjectId;
  return projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        project.archivedAt == null &&
        project.id !== excludeProjectId &&
        !isScratchProject(project, scratchWorkspaceRoot),
    )
    .sort((left, right) => {
      const leftPinned = left.pinnedAt != null ? 0 : 1;
      const rightPinned = right.pinnedAt != null ? 0 : 1;
      if (leftPinned !== rightPinned) return leftPinned - rightPinned;
      return left.title.localeCompare(right.title);
    });
}

export interface ThreadMoveDestinations<TProject> {
  readonly projects: ReadonlyArray<TProject>;
  readonly includeNoProject: boolean;
  readonly lockedToWorktree: boolean;
}

function worktreeRepositoryMatchesProject(
  projectWorkspaceRoot: string,
  worktreeRepositoryRoot: string,
): boolean {
  const projectPath = normalizeProjectPathForComparison(projectWorkspaceRoot);
  const repositoryPath = normalizeProjectPathForComparison(worktreeRepositoryRoot);
  if (projectPath === repositoryPath) return true;
  // Bare worktree containers (<root>) and their normalized main checkouts (<root>/main) share ownership.
  return projectPath === `${repositoryPath}/main` || repositoryPath === `${projectPath}/main`;
}

/**
 * Single source of truth for where a top-level thread can be moved on its environment
 * (used for both action availability and move pickers on web and mobile).
 */
export function resolveThreadMoveDestinations<
  TProject extends {
    readonly id: string;
    readonly environmentId: string;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly archivedAt?: unknown;
    readonly pinnedAt?: unknown;
    readonly isScratch?: true;
  },
>(
  thread: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly worktreePath: string | null;
    readonly worktreeRepositoryRoot: string | null;
    readonly lineage: Parameters<typeof isListedThreadLineage>[0];
  },
  currentProject:
    | { readonly id: string; readonly workspaceRoot?: string; readonly isScratch?: true }
    | null
    | undefined,
  projects: ReadonlyArray<TProject>,
  serverConfig:
    | {
        readonly scratchWorkspaceRoot?: string | null;
        readonly environment: {
          readonly capabilities: { readonly threadMoveToProject?: boolean };
        };
      }
    | null
    | undefined,
): ThreadMoveDestinations<TProject> {
  if (
    !isListedThreadLineage(thread.lineage) ||
    currentProject == null ||
    serverConfig?.environment.capabilities.threadMoveToProject !== true
  ) {
    return { projects: [], includeNoProject: false, lockedToWorktree: false };
  }
  const inScratch =
    currentProject.isScratch === true ||
    (currentProject.workspaceRoot !== undefined &&
      isScratchProject(
        {
          workspaceRoot: currentProject.workspaceRoot,
          ...(currentProject.isScratch ? { isScratch: true } : {}),
        },
        serverConfig.scratchWorkspaceRoot,
      ));
  const worktreeInScratch = inScratch && thread.worktreeRepositoryRoot != null;
  const lockedToWorktree = (!inScratch && thread.worktreePath !== null) || worktreeInScratch;
  const targetProjects = worktreeInScratch
    ? listMoveTargetProjects(
        projects,
        thread.environmentId,
        serverConfig.scratchWorkspaceRoot,
      ).filter((project) =>
        worktreeRepositoryMatchesProject(project.workspaceRoot, thread.worktreeRepositoryRoot!),
      )
    : lockedToWorktree
      ? []
      : listMoveTargetProjects(
          projects,
          thread.environmentId,
          serverConfig.scratchWorkspaceRoot,
          inScratch ? undefined : { excludeProjectId: currentProject.id },
        );
  const includeNoProject = !inScratch && serverConfig.scratchWorkspaceRoot != null;
  return {
    projects: targetProjects,
    includeNoProject,
    lockedToWorktree,
  };
}

/** True when a top-level thread has at least one valid project (or No project) destination on its environment. */
export function canMoveThreadToProject(
  thread: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly worktreePath: string | null;
    readonly worktreeRepositoryRoot: string | null;
    readonly lineage: Parameters<typeof isListedThreadLineage>[0];
  },
  project:
    | { readonly id: string; readonly workspaceRoot?: string; readonly isScratch?: true }
    | null
    | undefined,
  projects: ReadonlyArray<{
    readonly id: string;
    readonly environmentId: string;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly archivedAt?: unknown;
    readonly pinnedAt?: unknown;
    readonly isScratch?: true;
  }>,
  serverConfig:
    | {
        readonly scratchWorkspaceRoot?: string | null;
        readonly environment: {
          readonly capabilities: { readonly threadMoveToProject?: boolean };
        };
      }
    | null
    | undefined,
): boolean {
  const destinations = resolveThreadMoveDestinations(thread, project, projects, serverConfig);
  return destinations.projects.length > 0 || destinations.includeNoProject;
}

/** Builds the server-validated Undo RPC input from a completed `projects.moveThread` result. */
export function buildMoveThreadUndoInput(
  threadId: ThreadId,
  result: ProjectMoveThreadResult,
): ProjectMoveThreadInput | null {
  if (result.undo === undefined) return null;
  return {
    threadId,
    projectId: result.undo.projectId,
    undoToken: result.undo.token,
  };
}

export function inferProjectTitleFromPath(value: string): string {
  const normalized = normalizeProjectPathForDispatch(value);
  const absolutePath = splitAbsolutePath(normalized);
  if (absolutePath) {
    return absolutePath.segments.findLast(Boolean) ?? normalized;
  }
  const segments = normalized.split(/[/\\]/);
  return segments.findLast(Boolean) ?? normalized;
}

export function appendBrowsePathSegment(currentPath: string, segment: string): string {
  const separator = preferredPathSeparator(currentPath);
  return `${getBrowseDirectoryPath(currentPath)}${segment}${separator}`;
}

export function getBrowseLeafPathSegment(currentPath: string): string {
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath);
  return currentPath.slice(lastSeparatorIndex + 1);
}

export function getBrowseDirectoryPath(currentPath: string): string {
  if (hasTrailingPathSeparator(currentPath)) {
    return currentPath;
  }
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath);
  return lastSeparatorIndex < 0 ? currentPath : currentPath.slice(0, lastSeparatorIndex + 1);
}

export function ensureBrowseDirectoryPath(currentPath: string): string {
  const trimmed = currentPath.trim();
  if (trimmed.length === 0 || hasTrailingPathSeparator(trimmed)) {
    return trimmed;
  }
  return `${trimmed}${preferredPathSeparator(trimmed)}`;
}

export function getBrowseParentPath(currentPath: string): string | null {
  const trimmed = normalizeProjectPathForDispatch(currentPath);
  const absolutePath = splitAbsolutePath(trimmed);
  if (absolutePath) {
    if (absolutePath.segments.length === 0) return null;
    if (absolutePath.segments.length === 1) return absolutePath.root;
    const parentSegments = absolutePath.segments.slice(0, -1).join(absolutePath.separator);
    return `${absolutePath.root}${parentSegments}${absolutePath.separator}`;
  }

  const separator = preferredPathSeparator(currentPath);
  const lastSeparatorIndex = getLastPathSeparatorIndex(trimmed);
  if (lastSeparatorIndex < 0) return null;
  if (lastSeparatorIndex === 2 && /^[a-zA-Z]:/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${separator}`;
  }
  return trimmed.slice(0, lastSeparatorIndex + 1);
}

export function canNavigateUp(currentPath: string): boolean {
  return hasTrailingPathSeparator(currentPath) && getBrowseParentPath(currentPath) !== null;
}

export * from "./projectCommands.ts";
export * from "./projectEntities.ts";
export * from "./projectRemoval.ts";
export * from "./projectTrackedFolders.ts";
