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

export type DesktopAppClientConnectionRequest = Exclude<
  DesktopAppActivationRequest,
  DesktopAppOpenWorkspaceRequest
>;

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

export interface DesktopAppOpenWorkspaceDependencies {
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
}

export interface DesktopAppActivationDependencies extends DesktopAppOpenWorkspaceDependencies {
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

async function handleDesktopAppClientConnectionRequest(
  request: DesktopAppClientConnectionRequest,
  clientConnections: DesktopAppClientConnectionsDependencies | undefined,
): Promise<DesktopAppActivationResponse> {
  if (!clientConnections) {
    return failure(
      request.requestId,
      "catalog-unavailable",
      "The desktop client connection catalog is not available.",
    );
  }

  if (request.type === "list-client-connections") {
    try {
      const connections = await clientConnections.list();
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
    try {
      const connection = await clientConnections.pair({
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

  try {
    const result = await clientConnections.remove(request.environmentId);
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

const OPEN_WORKSPACE_READY_WAIT_MS = 10_000;

export interface DesktopAppActivationBridge {
  readonly onRequest: (listener: (request: DesktopAppActivationRequest) => void) => () => void;
  readonly setReady: (ready: boolean) => Promise<void>;
  readonly complete: (response: DesktopAppActivationResponse) => Promise<void>;
}

export interface DesktopAppActivationController {
  readonly setLocalWorkspaceReady: (ready: boolean) => void;
  readonly attach: (
    activation: DesktopAppActivationBridge,
    handlers: {
      readonly openLocalWorkspace: (
        request: DesktopAppOpenWorkspaceRequest,
      ) => Promise<DesktopAppActivationResponse>;
    },
  ) => () => void;
}

export function createDesktopAppActivationController(input: {
  readonly initialLocalWorkspaceReady: boolean;
  readonly clientConnections: DesktopAppClientConnectionsDependencies;
  readonly readyWaitTimeoutMs?: number;
}): DesktopAppActivationController {
  const readyWaitTimeoutMs = input.readyWaitTimeoutMs ?? OPEN_WORKSPACE_READY_WAIT_MS;
  let localWorkspaceReady = input.initialLocalWorkspaceReady;
  const waiters = new Set<() => void>();

  const setLocalWorkspaceReady = (ready: boolean) => {
    localWorkspaceReady = ready;
    if (!ready) return;
    for (const wake of waiters) wake();
  };

  const awaitLocalWorkspaceReady = (subscriptionWaiters: Set<() => void>) => {
    if (localWorkspaceReady) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(done);
        subscriptionWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, readyWaitTimeoutMs);
      waiters.add(done);
      subscriptionWaiters.add(done);
    });
  };

  const attach: DesktopAppActivationController["attach"] = (activation, handlers) => {
    let subscribed = true;
    let announcedReady = false;
    let openWorkspaceQueue = Promise.resolve();
    const subscriptionWaiters = new Set<() => void>();

    const completeIfSubscribed = async (response: DesktopAppActivationResponse) => {
      if (!subscribed) return;
      await activation.complete(response).catch(() => undefined);
    };

    const runOpenWorkspace = async (request: DesktopAppOpenWorkspaceRequest) => {
      if (!subscribed) return;
      await awaitLocalWorkspaceReady(subscriptionWaiters);
      if (!subscribed) return;
      let response: DesktopAppActivationResponse;
      try {
        response = await handlers.openLocalWorkspace(request);
      } catch (error) {
        response = failure(
          request.requestId,
          "internal-error",
          errorMessage(error, "T3 Code could not open the workspace."),
        );
      }
      await completeIfSubscribed(response);
    };

    const runClientConnection = async (request: DesktopAppClientConnectionRequest) => {
      if (!subscribed) return;
      let response: DesktopAppActivationResponse;
      try {
        response = await handleDesktopAppClientConnectionRequest(request, input.clientConnections);
      } catch (error) {
        response = failure(
          request.requestId,
          "internal-error",
          errorMessage(error, "T3 Code could not process the client connection request."),
        );
      }
      await completeIfSubscribed(response);
    };

    const unsubscribe = activation.onRequest((request) => {
      if (!subscribed) return;
      if (request.type === "open-workspace") {
        openWorkspaceQueue = openWorkspaceQueue
          .then(() => runOpenWorkspace(request))
          .catch(() => undefined);
        return;
      }
      void runClientConnection(request);
    });

    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (!subscribed) return;
      announcedReady = true;
      void activation.setReady(true).catch(() => undefined);
    });

    return () => {
      subscribed = false;
      for (const wake of subscriptionWaiters) wake();
      subscriptionWaiters.clear();
      unsubscribe();
      if (announcedReady) {
        void activation.setReady(false).catch(() => undefined);
      }
    };
  };

  return { setLocalWorkspaceReady, attach };
}

export async function handleDesktopAppOpenWorkspaceRequest(
  request: DesktopAppOpenWorkspaceRequest,
  dependencies: DesktopAppOpenWorkspaceDependencies,
): Promise<DesktopAppActivationResponse> {
  let target: DesktopAppActivationTarget | null;
  try {
    target = dependencies.getTarget();
  } catch (error) {
    return failure(
      request.requestId,
      "internal-error",
      errorMessage(error, "T3 Code could not inspect the primary local environment."),
    );
  }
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

  let projectId: ProjectId | null;
  try {
    projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  } catch (error) {
    return failure(
      request.requestId,
      "internal-error",
      errorMessage(error, "T3 Code could not look up the project."),
    );
  }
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

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  if (request.type === "open-workspace") {
    return handleDesktopAppOpenWorkspaceRequest(request, dependencies);
  }
  return handleDesktopAppClientConnectionRequest(request, dependencies.clientConnections);
}
