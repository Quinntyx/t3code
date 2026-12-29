import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
import { FolderMinusIcon } from "lucide-react";
import { create } from "zustand";
import { resolveThreadMoveDestinations } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";

import { useProjects, useServerConfigs, useThreadShell } from "../state/entities";
import { ProjectFavicon } from "./ProjectFavicon";
import { Button } from "./ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export interface MoveThreadToProjectChoice {
  readonly projectId: ProjectId | null;
  readonly projectTitle: string;
}

type Request = {
  readonly threadRef: ScopedThreadRef;
  readonly resolve: (choice: MoveThreadToProjectChoice | null) => void;
};

const useRequest = create<{ request: Request | null }>(() => ({ request: null }));

export function requestMoveThreadToProject(
  threadRef: ScopedThreadRef,
): Promise<MoveThreadToProjectChoice | null> {
  useRequest.getState().request?.resolve(null);
  return new Promise((resolve) => useRequest.setState({ request: { threadRef, resolve } }));
}

function finish(choice: MoveThreadToProjectChoice | null) {
  const request = useRequest.getState().request;
  useRequest.setState({ request: null });
  request?.resolve(choice);
}

export function MoveThreadToProjectDialogHost() {
  const request = useRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending picker promise with null when the dialog host unmounts
  useEffect(() => () => finish(null), []);
  return request ? (
    <MoveThreadToProjectDialog
      key={`${request.threadRef.environmentId}:${request.threadRef.threadId}`}
      threadRef={request.threadRef}
    />
  ) : null;
}

type DestinationOption =
  | { readonly kind: "project"; readonly project: EnvironmentProject }
  | { readonly kind: "scratch"; readonly title: string; readonly subtitle: string };

function MoveThreadToProjectDialog({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const projects = useProjects();
  const serverConfig = useServerConfigs().get(threadRef.environmentId);
  const [query, setQuery] = useState("");

  const currentProject =
    thread == null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === threadRef.environmentId && project.id === thread.projectId,
        ) ?? null);
  const destinations =
    thread == null
      ? { projects: [], includeNoProject: false, lockedToWorktree: false }
      : resolveThreadMoveDestinations(thread, currentProject, projects, serverConfig);

  const options: Array<DestinationOption> = destinations.projects.map((project) => ({
    kind: "project",
    project,
  }));
  if (destinations.includeNoProject) {
    options.push({
      kind: "scratch",
      title: gt("No project"),
      subtitle: gt("Keep thread outside any project"),
    });
  }
  const showSearch = !destinations.lockedToWorktree || options.length > 1;

  const trimmed = query.trim().toLowerCase();
  const filtered =
    trimmed.length === 0
      ? options
      : options.filter((option) =>
          option.kind === "project"
            ? option.project.title.toLowerCase().includes(trimmed) ||
              option.project.workspaceRoot.toLowerCase().includes(trimmed)
            : option.title.toLowerCase().includes(trimmed) ||
              option.subtitle.toLowerCase().includes(trimmed),
        );

  const selectOption = (option: DestinationOption) => {
    if (option.kind === "scratch") {
      finish({ projectId: null, projectTitle: option.title });
      return;
    }
    finish({ projectId: option.project.id, projectTitle: option.project.title });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Move to project</T>
          </DialogTitle>
          <DialogDescription>
            {destinations.lockedToWorktree ? (
              destinations.includeNoProject ? (
                <T>Threads in a Git worktree can only be moved to No project.</T>
              ) : (
                <T>Threads in a Git worktree can only be moved back to their owning project.</T>
              )
            ) : thread ? (
              gt('Choose a destination for "{title}".', {
                title: thread.title,
              })
            ) : (
              <T>Choose a destination for this thread.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {showSearch ? (
            <Command
              mode="none"
              value={query}
              onValueChange={setQuery}
              aria-label={gt("Move to project")}
            >
              <CommandInput placeholder={gt("Search projects…")} />
              <CommandList className="max-h-64 overflow-y-auto">
                {filtered.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    {options.length === 0 ? (
                      <T>No projects available on this environment.</T>
                    ) : (
                      <T>No matching projects.</T>
                    )}
                  </p>
                ) : (
                  filtered.map((option) =>
                    option.kind === "scratch" ? (
                      <CommandItem
                        key="__no-project__"
                        value="__no-project__"
                        onClick={() => selectOption(option)}
                      >
                        <FolderMinusIcon
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">{option.title}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {option.subtitle}
                          </span>
                        </span>
                      </CommandItem>
                    ) : (
                      <CommandItem
                        key={option.project.id}
                        value={option.project.id}
                        onClick={() => selectOption(option)}
                      >
                        <ProjectFavicon project={option.project} className="size-4 shrink-0" />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">
                            {option.project.title}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {option.project.workspaceRoot}
                          </span>
                        </span>
                      </CommandItem>
                    ),
                  )
                )}
              </CommandList>
            </Command>
          ) : options.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              <T>No projects available on this environment.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-1" role="group" aria-label={gt("Move to project")}>
              {options.map((option, index) => (
                <button
                  key={option.kind === "scratch" ? "__no-project__" : option.project.id}
                  type="button"
                  autoFocus={index === 0}
                  onClick={() => selectOption(option)}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  {option.kind === "scratch" ? (
                    <>
                      <FolderMinusIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium">{option.title}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {option.subtitle}
                        </span>
                      </span>
                    </>
                  ) : (
                    <>
                      <ProjectFavicon project={option.project} className="size-4 shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium">{option.project.title}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {option.project.workspaceRoot}
                        </span>
                      </span>
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => finish(null)}>
            <T>Cancel</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
