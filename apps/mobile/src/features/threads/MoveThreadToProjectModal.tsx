import { useAtomValue } from "@effect/atom-react";
import { resolveThreadMoveDestinations } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useMemo, useState, useSyncExternalStore } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useThreadShell } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { moveThreadToProject } from "./turnThreadIntoProject";

let activeThreadRef: ScopedThreadRef | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getActiveThreadRef() {
  return activeThreadRef;
}

export function openMoveThreadToProjectPicker(thread: EnvironmentThreadShell): void {
  activeThreadRef = { environmentId: thread.environmentId, threadId: thread.id };
  notify();
}

function closePicker(): void {
  activeThreadRef = null;
  notify();
}

export function MoveThreadToProjectHost() {
  const threadRef = useSyncExternalStore(subscribe, getActiveThreadRef, getActiveThreadRef);
  if (threadRef === null) return null;
  return (
    <MoveThreadToProjectModal
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
    />
  );
}

type DestinationOption =
  | { readonly kind: "project"; readonly project: EnvironmentProject }
  | { readonly kind: "scratch"; readonly title: string; readonly subtitle: string };

function MoveThreadToProjectModal({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const thread = useThreadShell(threadRef);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const serverConfig = serverConfigs.get(threadRef.environmentId);
  const [query, setQuery] = useState("");

  const destinations = useMemo(() => {
    if (thread === null) {
      return { projects: [], includeNoProject: false, lockedToWorktree: false };
    }
    const currentProject =
      projects.find(
        (project) =>
          project.environmentId === thread.environmentId && project.id === thread.projectId,
      ) ?? null;
    return resolveThreadMoveDestinations(thread, currentProject, projects, serverConfig);
  }, [projects, serverConfig, thread]);

  const options = useMemo<ReadonlyArray<DestinationOption>>(() => {
    const list: Array<DestinationOption> = destinations.projects.map((project) => ({
      kind: "project",
      project,
    }));
    if (destinations.includeNoProject) {
      list.push({
        kind: "scratch",
        title: gt("No project"),
        subtitle: gt("Keep thread outside any project"),
      });
    }
    return list;
  }, [destinations.includeNoProject, destinations.projects, gt]);
  const showSearch = !destinations.lockedToWorktree || options.length > 1;

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) return options;
    return options.filter((option) =>
      option.kind === "project"
        ? option.project.title.toLowerCase().includes(trimmed) ||
          option.project.workspaceRoot.toLowerCase().includes(trimmed)
        : option.title.toLowerCase().includes(trimmed) ||
          option.subtitle.toLowerCase().includes(trimmed),
    );
  }, [options, query]);

  const handleSelect = (projectId: ProjectId | null) => {
    // Dismiss the sheet before starting the RPC so any error alert on iOS is not dropped by Modal teardown.
    closePicker();
    if (thread !== null) {
      void moveThreadToProject(thread, projectId);
    }
  };

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      animationType="slide"
      onRequestClose={closePicker}
    >
      <KeyboardAvoidingView behavior="padding" className="flex-1 justify-end bg-black/50">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Close")}
          className="flex-1"
          onPress={closePicker}
        />
        <View
          className="max-h-[75%] rounded-t-2xl border-t border-border bg-card px-4 pt-4"
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
        >
          <View className="mb-3 flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1">
              <Text className="font-t3-semibold text-base text-foreground">
                <T>Move to project</T>
              </Text>
              <Text className="mt-0.5 text-xs text-muted-foreground" numberOfLines={2}>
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
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={closePicker}
              className="rounded-full px-3 py-1.5"
            >
              <Text className="font-t3-medium text-sm text-muted-foreground">
                <T>Cancel</T>
              </Text>
            </Pressable>
          </View>
          {showSearch ? (
            <AppTextInput
              value={query}
              onChangeText={setQuery}
              placeholder={gt("Search projects…")}
              autoCorrect={false}
              autoCapitalize="none"
              className="mb-3 rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground"
            />
          ) : null}
          {filtered.length === 0 ? (
            <Text className="py-6 text-center text-xs text-muted-foreground">
              {options.length === 0 ? (
                <T>No projects available on this environment.</T>
              ) : (
                <T>No matching projects.</T>
              )}
            </Text>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="pb-2">
              {filtered.map((option) =>
                option.kind === "scratch" ? (
                  <Pressable
                    key="__no-project__"
                    accessibilityRole="button"
                    onPress={() => handleSelect(null)}
                    className="flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-accent"
                  >
                    <SymbolView name="folder" size={18} tintColorClassName="accent-icon" />
                    <View className="min-w-0 flex-1">
                      <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                        {option.title}
                      </Text>
                      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                        {option.subtitle}
                      </Text>
                    </View>
                  </Pressable>
                ) : (
                  <Pressable
                    key={option.project.id}
                    accessibilityRole="button"
                    onPress={() => handleSelect(option.project.id)}
                    className="flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-accent"
                  >
                    <ProjectFavicon
                      environmentId={option.project.environmentId}
                      projectTitle={option.project.title}
                      workspaceRoot={option.project.workspaceRoot}
                      faviconPath={option.project.faviconPath}
                      projectIcon={option.project.projectIcon}
                      size={18}
                    />
                    <View className="min-w-0 flex-1">
                      <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                        {option.project.title}
                      </Text>
                      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                        {option.project.workspaceRoot}
                      </Text>
                    </View>
                  </Pressable>
                ),
              )}
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
