import { type EnvironmentId, isListedThreadLineage } from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** The shell sequence `threads` were read at, per environment. */
    readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
    /** Whether the server can move the project's threads to No project instead of deleting them. */
    readonly canKeepThreads?: boolean;
  },
  resolve: MFunctionType = mFallback,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length +
    (options.unloadedThreadCount ?? 0);
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const canKeepThreads = options.canKeepThreads === true;
  const locationLines = singleMember
    ? [
        resolve(msg("Path: {path}", { path: singleMember.workspaceRoot })),
        ...(singleMember.environmentLabel
          ? [
              resolve(
                msg("Environment: {environment}", {
                  environment: singleMember.environmentLabel,
                }),
              ),
            ]
          : []),
      ]
    : [resolve(msg("This removes {count} grouped project entries.", { count: members.length }))];
  const diskLine =
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected."));
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg(
              '{count, plural, one {Remove checkout "{label}" and delete its {count} thread?} other {Remove checkout "{label}" and delete its {count} threads?}}',
              { count: threadCount, label: targetLabel },
            ),
          )
        : resolve(
            msg(
              '{count, plural, one {Remove project "{label}" and delete its {count} thread?} other {Remove project "{label}" and delete its {count} threads?}}',
              { count: threadCount, label: targetLabel },
            ),
          )
      : targetKind === "checkout"
        ? resolve(msg('Remove checkout "{label}"?', { label: targetLabel }))
        : resolve(msg('Remove project "{label}"?', { label: targetLabel })),
    ...locationLines,
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from T3 Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from T3 Code. Provider sessions are kept."),
          ),
        ]),
    diskLine,
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  // Read now, with `threads`: a later sequence would vouch for threads this confirm never counted.
  const sequences = new Map(
    members.map((member) => [
      member.environmentId,
      options.snapshotSequence?.(member.environmentId),
    ]),
  );
  /** What a member's delete sends so the server refuses threads this confirm did not count. */
  const confirmedThreads = (member: Pick<EnvironmentProject, "id" | "environmentId">) => {
    const snapshotSequence = sequences.get(member.environmentId);
    return snapshotSequence === undefined
      ? {}
      : {
          expectedThreadIds: projectThreads.flatMap((thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id
              ? [thread.id]
              : [],
          ),
          snapshotSequence,
        };
  };

  const choiceTitle =
    targetKind === "checkout"
      ? resolve(msg('Remove checkout "{label}"?', { label: targetLabel }))
      : resolve(msg('Remove project "{label}"?', { label: targetLabel }));
  const choiceDescription = [
    threadCount > 0
      ? resolve(
          msg(
            "{count, plural, one {Choose whether to move its {count} thread (and any archived threads) to No project or delete them from T3 Code.} other {Choose whether to move its {count} threads (and any archived threads) to No project or delete them from T3 Code.}}",
            { count: threadCount },
          ),
        )
      : resolve(
          msg(
            "Choose whether to move any archived threads to No project or delete them from T3 Code.",
          ),
        ),
    ...locationLines,
    diskLine,
  ].join("\n");

  return {
    projectThreads,
    threadCount,
    isWholeGroup,
    targetKind,
    targetLabel,
    canKeepThreads,
    confirmationMessage,
    confirmedThreads,
    choiceTitle,
    choiceDescription,
  };
}
