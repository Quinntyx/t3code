import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildMoveThreadUndoInput,
  canKeepThreadsOnProjectDelete,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type ProjectId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { showLocalThreadUndoNotice } from "../home/thread-undo-notice";

export async function turnThreadIntoProject(thread: EnvironmentThreadShell): Promise<void> {
  const title = m(msg("Could not turn thread into a project"));
  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) {
    Dialog.alert(title, m(msg("This connection cannot change threads.")));
    return;
  }
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.createFromThread,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
    }
    return;
  }
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId);
  if (result.value.created === true && canKeepThreadsOnProjectDelete({}, config)) {
    const projectId = result.value.projectId;
    showLocalThreadUndoNotice(async () => {
      const undoResult = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.delete,
        { environmentId: thread.environmentId, input: { projectId, keepThreads: true } },
        { reportFailure: false },
      );
      if (undoResult._tag === "Failure" && !isAtomCommandInterrupted(undoResult)) {
        const error = squashAtomCommandFailure(undoResult);
        Dialog.alert(
          m(msg("Could not undo project creation")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
      }
    }, "ProjectCreated");
  } else {
    showLocalThreadUndoNotice(null, "ProjectCreated");
  }
}

export async function moveThreadToProject(
  thread: EnvironmentThreadShell,
  projectId: ProjectId | null,
  options?: {
    readonly undoToken?: string;
    readonly showUndo?: boolean;
  },
): Promise<boolean> {
  const title = m(msg("Could not move thread to project"));
  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) {
    Dialog.alert(title, m(msg("This connection cannot change threads.")));
    return false;
  }
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.moveThread,
    {
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        projectId,
        ...(options?.undoToken === undefined ? {} : { undoToken: options.undoToken }),
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
    }
    return false;
  }
  const undoInput = buildMoveThreadUndoInput(thread.id, result.value);
  if (options?.showUndo !== false && undoInput !== null) {
    showLocalThreadUndoNotice(async () => {
      const undoResult = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.moveThread,
        {
          environmentId: thread.environmentId,
          input: undoInput,
        },
        { reportFailure: false },
      );
      if (undoResult._tag === "Failure" && !isAtomCommandInterrupted(undoResult)) {
        const error = squashAtomCommandFailure(undoResult);
        Dialog.alert(
          m(msg("Could not undo moving thread")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
      }
    }, "ThreadMoved");
  }
  return true;
}
