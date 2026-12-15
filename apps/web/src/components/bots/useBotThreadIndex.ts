import type { BotThreadLifetime, EnvironmentId } from "@t3tools/contracts";
import { useProjects, useThreadShells } from "../../state/entities";

export function useBotThreadIndex(environmentId: EnvironmentId) {
  const projectsByEnvKey = new Map(
    useProjects().map((project) => [`${project.environmentId}\0${project.id}`, project]),
  );
  const threadShellsByEnvKey = new Map(
    useThreadShells().map((shell) => [`${shell.environmentId}\0${shell.id}`, shell]),
  );
  function resolveWorker(lifetime: BotThreadLifetime) {
    // An assigned thread can live on another machine, so its shell and project follow it there.
    const workerEnvId = lifetime.environmentId ?? environmentId;
    const key = `${workerEnvId}\0${lifetime.threadId}`;
    const shell = threadShellsByEnvKey.get(key);
    return {
      key,
      threadId: lifetime.threadId,
      workerEnvId,
      lifetime,
      shell,
      project: shell?.projectId
        ? (projectsByEnvKey.get(`${workerEnvId}\0${shell.projectId}`) ?? null)
        : null,
    };
  }
  return { projectsByEnvKey, threadShellsByEnvKey, resolveWorker };
}
