import { PlatformEnvironmentRemovalError } from "@t3tools/client-runtime/connection";
import type {
  ClientConnectionSummary,
  DesktopAppActivationFailure,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  DesktopAppOpenWorkspaceRequest,
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ProjectId,
  ScopedProjectRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export interface DesktopAppActivationProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export interface DesktopAppActivationTarget {
  readonly environmentId: EnvironmentId;
  readonly platform: ExecutionEnvironmentPlatformOs;
}

export interface DesktopAppClientConnectionsDependencies {
  readonly list: () => Promise<ReadonlyArray<ClientConnectionSummary>>;
  readonly pair: (input: {
    readonly pairingUrl?: string;
    readonly host?: string;
    readonly pairingCode?: string;
    readonly expectedEnvironmentId?: EnvironmentId;
  }) => Promise<ClientConnectionSummary>;
  readonly remove: (
    environmentId: EnvironmentId,
  ) => Promise<{ readonly environmentId: EnvironmentId; readonly removed: boolean }>;
}

export interface DesktopAppActivationDependencies {
  readonly getTarget: () => DesktopAppActivationTarget | null;
  readonly findProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => DesktopAppActivationProject | null;
  readonly createProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<ProjectId>;
  readonly waitForProject: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ readonly threadId: ThreadId } | null>;
  readonly clientConnections?: DesktopAppClientConnectionsDependencies;
}

const isPlatformEnvironmentRemovalError = Schema.is(PlatformEnvironmentRemovalError);

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: 1, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: DesktopAppOpenWorkspaceRequest["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  if (request.type === "list-client-connections") {
    if (!dependencies.clientConnections) {
      return failure(
        request.requestId,
        "catalog-unavailable",
        "The desktop client connection catalog is not available.",
      );
    }
    try {
      const connections = await dependencies.clientConnections.list();
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        type: "list-client-connections",
        connections,
      };
    } catch (error) {
      return failure(
        request.requestId,
        "internal-error",
        errorMessage(error, "Could not list client connections."),
      );
    }
  }

  if (request.type === "pair-client-connection") {
    if (!dependencies.clientConnections) {
      return failure(
        request.requestId,
        "catalog-unavailable",
        "The desktop client connection catalog is not available.",
      );
    }
    try {
      const connection = await dependencies.clientConnections.pair({
        ...(request.pairingUrl !== undefined ? { pairingUrl: request.pairingUrl } : {}),
        ...(request.host !== undefined ? { host: request.host } : {}),
        ...(request.pairingCode !== undefined ? { pairingCode: request.pairingCode } : {}),
        ...(request.expectedEnvironmentId !== undefined
          ? { expectedEnvironmentId: request.expectedEnvironmentId }
          : {}),
      });
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        type: "pair-client-connection",
        connection,
      };
    } catch (error) {
      return failure(
        request.requestId,
        "pairing-failed",
        errorMessage(error, "Could not pair the remote server."),
      );
    }
  }

  if (request.type === "remove-client-connection") {
    if (!dependencies.clientConnections) {
      return failure(
        request.requestId,
        "catalog-unavailable",
        "The desktop client connection catalog is not available.",
      );
    }
    try {
      const result = await dependencies.clientConnections.remove(request.environmentId);
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        type: "remove-client-connection",
        environmentId: result.environmentId,
        removed: result.removed,
      };
    } catch (error) {
      if (isPlatformEnvironmentRemovalError(error)) {
        return failure(request.requestId, "connection-not-removable", error.message);
      }
      return failure(
        request.requestId,
        "internal-error",
        errorMessage(error, "Could not remove the client connection."),
      );
    }
  }

  const target = dependencies.getTarget();
  if (target === null) {
    return failure(
      request.requestId,
      "environment-unavailable",
      "The desktop app's primary local environment is not connected.",
    );
  }

  const requestPlatform = desktopPlatformToEnvironmentOs(request.platform);
  if (requestPlatform !== target.platform) {
    return failure(
      request.requestId,
      "platform-mismatch",
      `The command path is for ${requestPlatform}, but the desktop app's primary environment uses ${target.platform}. Cross-platform path mapping is not supported.`,
    );
  }

  let projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  if (projectId === null) {
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch (error) {
      return failure(
        request.requestId,
        "project-create-failed",
        errorMessage(error, "T3 Code could not add the project."),
      );
    }
  }

  try {
    const opened = await dependencies.openThread({
      environmentId: target.environmentId,
      projectId,
    });
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "T3 Code could not open a new thread for the project.",
      );
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId,
      threadId: opened.threadId,
    };
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "T3 Code could not open a new thread for the project."),
    );
  }
}
