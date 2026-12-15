import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotCategory,
  BotCategoryId,
  BotId,
  BotRoom,
  BotRoomId,
  ContextMenuItem,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  HashIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
} from "lucide-react";
import { useContext, useEffect, useState, type ReactNode } from "react";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { useResizeDrag } from "../../hooks/useResizeDrag";
import { useViewportSize } from "../../hooks/useViewportSize";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { readLastVisitedThreadRoute } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project } from "../../types";
import {
  clampThreadSidebarWidth,
  notifyThreadSidebarWidthChange,
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_WIDTH_CHANGE_EVENT,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../threadSidebarWidth";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  botAccentInlineStyles,
  type BotProfileAnchor,
  reorderSidebarRows,
  resolveBotPresenceStatus,
  UNCATEGORIZED_SIDEBAR_KEY,
  unwrapBotCommandResult,
} from "./bots.logic";

export interface EnvironmentBot extends Bot {
  readonly environmentId: EnvironmentId;
}
export interface EnvironmentRoom extends BotRoom {
  readonly environmentId: EnvironmentId;
}
export interface EnvironmentCategory extends BotCategory {
  readonly environmentId: EnvironmentId;
}

export type SelectedBotChannel =
  | { readonly kind: "dm"; readonly environmentId: EnvironmentId; readonly botId: BotId }
  | { readonly kind: "room"; readonly environmentId: EnvironmentId; readonly roomId: BotRoomId };

type BotsContextTarget =
  | { readonly kind: "bot"; readonly bot: EnvironmentBot }
  | { readonly kind: "room"; readonly room: EnvironmentRoom }
  | { readonly kind: "category"; readonly category: EnvironmentCategory };

type SidebarRow =
  | {
      readonly key: string;
      readonly kind: "bot";
      readonly bot: EnvironmentBot;
      readonly categoryId: BotCategoryId | null;
      readonly position: number;
    }
  | {
      readonly key: string;
      readonly kind: "room";
      readonly room: EnvironmentRoom;
      readonly categoryId: BotCategoryId | null;
      readonly position: number;
    };

interface SidebarSection {
  readonly key: string;
  readonly category: EnvironmentCategory | null;
  readonly rows: ReadonlyArray<SidebarRow>;
}

interface OrderingOverride {
  readonly categoryId: BotCategoryId | null;
  readonly position: number;
}

interface OptimisticOrdering {
  readonly botOrders: ReadonlyMap<BotId, OrderingOverride>;
  readonly roomOrders: ReadonlyMap<BotRoomId, OrderingOverride>;
}

function sectionKey(categoryId: BotCategoryId | null): string {
  return `section:${categoryId ?? "none"}`;
}

function readStoredSidebarWidth(): number | null {
  if (typeof window === "undefined") return null;
  try {
    return getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite);
  } catch {
    return null;
  }
}

function persistSidebarWidth(width: number) {
  try {
    setLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, width, Schema.Finite);
  } catch (error) {
    console.error("Could not persist the bots sidebar width.", error);
  }
  notifyThreadSidebarWidthChange(width);
}

function rowLabel(row: SidebarRow): string {
  return row.kind === "bot" ? row.bot.name : row.room.name;
}

function sortRows(a: SidebarRow, b: SidebarRow): number {
  if (a.position !== b.position) return a.position - b.position;
  if (a.kind !== b.kind) return a.kind === "bot" ? -1 : 1;
  return rowLabel(a).localeCompare(rowLabel(b));
}

function buildRows(
  bots: ReadonlyArray<EnvironmentBot>,
  rooms: ReadonlyArray<EnvironmentRoom>,
  categories: ReadonlyArray<EnvironmentCategory>,
  ordering: OptimisticOrdering | null,
): Array<SidebarRow> {
  const knownCategories = new Set<string>(categories.map((category) => category.id));
  const categoryOf = (categoryId: BotCategoryId | null) =>
    categoryId && knownCategories.has(categoryId) ? categoryId : null;
  return [
    ...bots.map((bot) => {
      const override = ordering?.botOrders.get(bot.id);
      return {
        key: `bot:${bot.id}`,
        kind: "bot" as const,
        bot,
        categoryId: categoryOf(override ? override.categoryId : bot.categoryId),
        position: override?.position ?? bot.position,
      };
    }),
    ...rooms.map((room) => {
      const override = ordering?.roomOrders.get(room.id);
      return {
        key: `room:${room.id}`,
        kind: "room" as const,
        room,
        categoryId: categoryOf(override ? override.categoryId : room.categoryId),
        position: override?.position ?? room.position,
      };
    }),
  ].sort(sortRows);
}

function rowMatchesQuery(row: SidebarRow, query: string): boolean {
  if (query.length === 0) return true;
  const haystack =
    row.kind === "bot"
      ? `${row.bot.name} ${row.bot.handle} ${row.bot.description}`
      : `${row.room.name} ${row.room.slug} ${row.room.description}`;
  return haystack.toLowerCase().includes(query);
}

function buildSections(
  rows: ReadonlyArray<SidebarRow>,
  categories: ReadonlyArray<EnvironmentCategory>,
  query: string,
): Array<SidebarSection> {
  const visibleRows = rows.filter((row) => rowMatchesQuery(row, query));
  const sections: Array<SidebarSection> = [];
  const uncategorized = visibleRows.filter((row) => row.categoryId === null).sort(sortRows);
  if (uncategorized.length > 0) {
    sections.push({ key: sectionKey(null), category: null, rows: uncategorized });
  }
  const sortedCategories = [...categories].sort((a, b) => a.position - b.position);
  for (const category of sortedCategories) {
    const categoryRows = visibleRows.filter((row) => row.categoryId === category.id).sort(sortRows);
    if (categoryRows.length === 0 && query.length > 0) continue;
    sections.push({ key: sectionKey(category.id), category, rows: categoryRows });
  }
  return sections;
}

export interface BotsSidebarProps {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentLabels: Readonly<Record<string, string>>;
  readonly showEnvironmentBadges: boolean;
  readonly selectedEnvironmentId: EnvironmentId;
  readonly categories: ReadonlyArray<EnvironmentCategory>;
  readonly bots: ReadonlyArray<EnvironmentBot>;
  readonly rooms: ReadonlyArray<EnvironmentRoom>;
  readonly selected: SelectedBotChannel | null;
  readonly onSelect: (target: SelectedBotChannel) => void;
  readonly onCreateBot: (environmentId: EnvironmentId, categoryId?: BotCategoryId) => void;
  readonly onCreateRoom: (environmentId: EnvironmentId, categoryId?: BotCategoryId) => void;
  readonly onCreateCategory: (environmentId: EnvironmentId) => void;
  readonly onOpenBotProfile: (
    environmentId: EnvironmentId,
    botId: BotId,
    anchor?: BotProfileAnchor,
  ) => void;
  readonly onEditBotProfile: (
    environmentId: EnvironmentId,
    botId: BotId,
    tab?: "profile" | "listeners",
  ) => void;
  readonly onEditRoom: (room: EnvironmentRoom) => void;
  readonly onAddBotsToRoom: (room: EnvironmentRoom) => void;
  readonly onManageRoomListeners: (room: EnvironmentRoom) => void;
}

const allEnvironmentsCanCreateBotAtom = environmentAtomList(
  "web-bots-sidebar-can-create-bot",
  (environmentId) => serverEnvironment.upsertBot.permissionAtom(environmentId),
);
const allEnvironmentsCanCreateRoomAtom = environmentAtomList(
  "web-bots-sidebar-can-create-room",
  (environmentId) => serverEnvironment.upsertBotRoom.permissionAtom(environmentId),
);
const allEnvironmentsCanManageCategoriesAtom = environmentAtomList(
  "web-bots-sidebar-can-manage-categories",
  (environmentId) => serverEnvironment.upsertBotCategory.permissionAtom(environmentId),
);

function pickPermittedEnvironmentId(
  environmentIds: ReadonlyArray<EnvironmentId>,
  permissions: ReadonlyArray<boolean>,
  preferred: EnvironmentId,
): EnvironmentId | null {
  const preferredIndex = environmentIds.indexOf(preferred);
  if (preferredIndex >= 0 && permissions[preferredIndex]) return preferred;
  const fallbackIndex = permissions.findIndex(Boolean);
  return fallbackIndex >= 0 ? (environmentIds[fallbackIndex] ?? null) : null;
}

export function BotsSidebar({
  environmentIds,
  environmentLabels,
  showEnvironmentBadges,
  selectedEnvironmentId,
  categories,
  bots,
  rooms,
  selected,
  onSelect,
  onCreateBot,
  onCreateRoom,
  onCreateCategory,
  onOpenBotProfile,
  onEditBotProfile,
  onEditRoom,
  onAddBotsToRoom,
  onManageRoomListeners,
}: BotsSidebarProps) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const projects = useProjects();
  const { width: viewportWidth } = useViewportSize();
  const [searchQuery, setSearchQuery] = useState("");

  const deleteCategory = useAtomCommand(serverEnvironment.deleteBotCategory);
  const deleteRoom = useAtomCommand(serverEnvironment.deleteBotRoom);
  const envKey = environmentIdsKey(environmentIds);
  const createBotEnvId = pickPermittedEnvironmentId(
    environmentIds,
    useAtomValue(allEnvironmentsCanCreateBotAtom(envKey)),
    selectedEnvironmentId,
  );
  const createRoomEnvId = pickPermittedEnvironmentId(
    environmentIds,
    useAtomValue(allEnvironmentsCanCreateRoomAtom(envKey)),
    selectedEnvironmentId,
  );
  const createCategoryEnvId = pickPermittedEnvironmentId(
    environmentIds,
    useAtomValue(allEnvironmentsCanManageCategoriesAtom(envKey)),
    selectedEnvironmentId,
  );
  const canCreateBot = createBotEnvId !== null;
  const canCreateRoom = createRoomEnvId !== null;
  const canManageCategories = createCategoryEnvId !== null;

  const minimumWidth = resolveThreadSidebarMinimumWidth(0);
  const maximumWidth = resolveThreadSidebarMaximumWidth(viewportWidth, minimumWidth);
  const [rawWidth, setRawWidth] = useState(() =>
    resolveInitialThreadSidebarWidth(readStoredSidebarWidth()),
  );
  const width = clampThreadSidebarWidth(rawWidth, minimumWidth, maximumWidth);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the persisted width that Thread View writes, in this tab and in others
  useEffect(() => {
    const sync = (event: Event) => {
      const width = (event as CustomEvent<number>).detail;
      if (typeof width === "number" && Number.isFinite(width)) setRawWidth(width);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === THREAD_SIDEBAR_WIDTH_STORAGE_KEY) {
        setRawWidth(resolveInitialThreadSidebarWidth(readStoredSidebarWidth()));
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(THREAD_SIDEBAR_WIDTH_CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(THREAD_SIDEBAR_WIDTH_CHANGE_EVENT, sync);
    };
  }, []);

  const resizeDrag = useResizeDrag<HTMLDivElement>((event) => {
    event.preventDefault();
    const startWidth = width;
    return {
      width: startWidth,
      edge: "right",
      bounds: { min: minimumWidth, max: maximumWidth },
      resize(nextWidth) {
        setRawWidth(nextWidth);
        return nextWidth;
      },
      finish(finalWidth, moved) {
        if (moved) persistSidebarWidth(finalWidth);
      },
    };
  });
  const [railRef] = useState(() => resizeDrag.ref);

  const query = searchQuery.trim().toLowerCase();

  const showTargetContextMenu = (
    position: { readonly x: number; readonly y: number },
    target: BotsContextTarget,
    anchorRect?: DOMRect,
  ) => {
    const api = readLocalApi();
    if (!api) return;

    const targetEnvId =
      target.kind === "room"
        ? target.room.environmentId
        : target.kind === "bot"
          ? target.bot.environmentId
          : target.category.environmentId;
    const canEditTargetBot = registry.get(serverEnvironment.upsertBot.permissionAtom(targetEnvId));
    const canEditTargetRoom = registry.get(
      serverEnvironment.upsertBotRoom.permissionAtom(targetEnvId),
    );
    const canDeleteTargetRoom = registry.get(
      serverEnvironment.deleteBotRoom.permissionAtom(targetEnvId),
    );
    const canManageTargetListeners = registry.get(
      serverEnvironment.upsertEventListener.permissionAtom(targetEnvId),
    );
    const canDeleteTargetCategory = registry.get(
      serverEnvironment.deleteBotCategory.permissionAtom(targetEnvId),
    );

    if (target.kind === "room") {
      type RoomAction = "edit-room" | "add-bots" | "room-listeners" | "delete-room";
      const items: ReadonlyArray<ContextMenuItem<RoomAction>> = [
        { id: "edit-room", label: gt("Edit channel"), disabled: !canEditTargetRoom },
        { id: "add-bots", label: gt("Add bots"), disabled: !canEditTargetRoom },
        {
          id: "room-listeners",
          label: gt("Channel listeners"),
          disabled: !canManageTargetListeners,
        },
        {
          id: "delete-room",
          label: gt("Delete channel"),
          confirmLabel: gt("Confirm delete channel"),
          destructive: true,
          separatorBefore: true,
          disabled: !canDeleteTargetRoom,
        },
      ];
      void api.contextMenu.show(items, position).then((action) => {
        switch (action) {
          case "edit-room":
            onEditRoom(target.room);
            break;
          case "add-bots":
            onAddBotsToRoom(target.room);
            break;
          case "room-listeners":
            onManageRoomListeners(target.room);
            break;
          case "delete-room":
            removeRoom(target.room);
            break;
        }
      });
      return;
    }

    if (target.kind === "bot") {
      type BotAction = "view-profile" | "edit-profile" | "event-listeners";
      const items: ReadonlyArray<ContextMenuItem<BotAction>> = [
        { id: "view-profile", label: gt("View profile") },
        { id: "edit-profile", label: gt("Edit profile"), disabled: !canEditTargetBot },
        {
          id: "event-listeners",
          label: gt("Event listeners"),
          disabled: !canManageTargetListeners,
        },
      ];
      void api.contextMenu.show(items, position).then((action) => {
        switch (action) {
          case "view-profile": {
            const rect = anchorRect ?? new DOMRect(position.x, position.y, 1, 1);
            onOpenBotProfile(target.bot.environmentId, target.bot.id, {
              rect,
              preferredSide: "right",
            });
            break;
          }
          case "edit-profile":
            onEditBotProfile(target.bot.environmentId, target.bot.id, "profile");
            break;
          case "event-listeners":
            onEditBotProfile(target.bot.environmentId, target.bot.id, "listeners");
            break;
        }
      });
      return;
    }

    type CategoryAction = "new-bot" | "new-room" | "delete-category";
    const items: ReadonlyArray<ContextMenuItem<CategoryAction>> = [
      { id: "new-bot", label: gt("New bot here"), disabled: !canEditTargetBot },
      { id: "new-room", label: gt("New channel here"), disabled: !canEditTargetRoom },
      {
        id: "delete-category",
        label: gt("Delete category"),
        confirmLabel: gt("Confirm delete category"),
        destructive: true,
        separatorBefore: true,
        disabled: !canDeleteTargetCategory,
      },
    ];
    void api.contextMenu.show(items, position).then((action) => {
      switch (action) {
        case "new-bot":
          onCreateBot(target.category.environmentId, target.category.id);
          break;
        case "new-room":
          onCreateRoom(target.category.environmentId, target.category.id);
          break;
        case "delete-category":
          removeCategory(target.category);
          break;
      }
    });
  };

  const openContextMenu = (event: React.MouseEvent, target: BotsContextTarget) => {
    event.preventDefault();
    event.stopPropagation();
    showTargetContextMenu(
      { x: event.clientX, y: event.clientY },
      target,
      event.currentTarget.getBoundingClientRect(),
    );
  };

  const openTriggerMenu = (event: React.MouseEvent, target: BotsContextTarget) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    showTargetContextMenu({ x: rect.right, y: rect.bottom + 4 }, target, rect);
  };

  const removeRoom = (room: EnvironmentRoom) => {
    void deleteRoom({ environmentId: room.environmentId, input: { roomId: room.id } }).then(
      (result) => {
        if (unwrapBotCommandResult(result, gt("Could not delete channel"), m) !== null) {
          toastManager.add(stackedThreadToast({ type: "success", title: gt("Channel deleted") }));
        }
      },
    );
  };

  const removeCategory = (category: EnvironmentCategory) => {
    void deleteCategory({
      environmentId: category.environmentId,
      input: { categoryId: category.id },
    }).then((result) => {
      if (unwrapBotCommandResult(result, gt("Could not delete category"), m) !== null) {
        toastManager.add(stackedThreadToast({ type: "success", title: gt("Category deleted") }));
      }
    });
  };

  const backToThreads = () => {
    const lastRoute = readLastVisitedThreadRoute();
    if (lastRoute) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: lastRoute.environmentId, threadId: lastRoute.threadId },
      });
      return;
    }
    navigateToMainApp();
  };

  const environmentSections = environmentIds.map((environmentId) => ({
    environmentId,
    label: environmentLabels[environmentId] ?? environmentId,
    bots: bots.filter((bot) => bot.environmentId === environmentId),
    rooms: rooms.filter((room) => room.environmentId === environmentId),
    categories: categories.filter((category) => category.environmentId === environmentId),
  }));
  // A machine with nothing on it renders as a bare label, so drop it while others have content.
  const populatedEnvironmentSections = environmentSections.filter(
    (section) =>
      section.bots.length > 0 || section.rooms.length > 0 || section.categories.length > 0,
  );
  const renderedEnvironmentSections =
    environmentSections.length > 1 && populatedEnvironmentSections.length > 0
      ? populatedEnvironmentSections
      : environmentSections;
  const visibleEnvironmentSections =
    query.length === 0
      ? renderedEnvironmentSections
      : renderedEnvironmentSections.filter((section) => {
          const rows = buildRows(section.bots, section.rooms, section.categories, null);
          return rows.some((row) => rowMatchesQuery(row, query));
        });

  return (
    <aside
      aria-label={gt("Bots and channels")}
      style={{ width: `${width}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-border bg-sidebar text-foreground"
    >
      <div
        ref={railRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={gt("Resize bots sidebar")}
        onPointerDown={(event) => {
          if (!event.defaultPrevented) resizeDrag.onPointerDown(event);
        }}
        onPointerMove={(event) => {
          if (!event.defaultPrevented) resizeDrag.onPointerMove(event);
        }}
        onPointerUp={(event) => {
          if (!event.defaultPrevented) resizeDrag.onPointerUp(event);
        }}
        onPointerCancel={(event) => {
          if (!event.defaultPrevented) resizeDrag.onPointerCancel(event);
        }}
        onLostPointerCapture={(event) => {
          if (!event.defaultPrevented) resizeDrag.onLostPointerCapture(event);
        }}
        className="group/rail absolute inset-y-0 -end-1 z-20 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:end-1 after:w-px after:bg-transparent after:transition-colors hover:after:bg-border/80"
      />

      {/* Header: back to the last thread + title + quick create */}
      <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Back to threads")}
            onClick={backToThreads}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <h1 className="truncate text-base font-bold tracking-tight">
            <T>Bots</T>
          </h1>
        </div>
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={gt("Create bot, channel, or category")}
              />
            }
          >
            <PlusIcon className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-44">
            <MenuItem
              disabled={!canCreateBot}
              onClick={() => onCreateBot(createBotEnvId ?? selectedEnvironmentId)}
            >
              <BotIcon className="mr-2 size-3.5" />
              <T>New bot</T>
            </MenuItem>
            <MenuItem
              disabled={!canCreateRoom}
              onClick={() => onCreateRoom(createRoomEnvId ?? selectedEnvironmentId)}
            >
              <HashIcon className="mr-2 size-3.5" />
              <T>New channel</T>
            </MenuItem>
            <MenuItem
              disabled={!canManageCategories}
              onClick={() => onCreateCategory(createCategoryEnvId ?? selectedEnvironmentId)}
            >
              <FolderPlusIcon className="mr-2 size-3.5" />
              <T>New category</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                void navigate({
                  to: "/settings/bots",
                  search: { machine: selectedEnvironmentId },
                });
              }}
            >
              <SettingsIcon className="mr-2 size-3.5" />
              <T>Bots & Events settings</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      <div className="px-3 pb-2">
        <label className="flex h-8 items-center gap-2 rounded-full border border-border bg-background/70 px-3 text-sm text-muted-foreground focus-within:border-ring focus-within:text-foreground">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={gt("Search")}
            aria-label={gt("Search bots and channels")}
            className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </label>
      </div>

      <nav className="flex-1 overflow-x-hidden overflow-y-auto px-2 pb-4">
        {visibleEnvironmentSections.map((section) => (
          <EnvironmentSidebar
            key={section.environmentId}
            environmentId={section.environmentId}
            environmentLabel={section.label}
            showEnvironmentBadge={showEnvironmentBadges}
            bots={section.bots}
            rooms={section.rooms}
            categories={section.categories}
            projects={projects}
            selected={selected}
            query={query}
            onSelect={onSelect}
            onCreateBot={onCreateBot}
            onCreateRoom={onCreateRoom}
            onOpenBotProfile={onOpenBotProfile}
            onEditBotProfile={onEditBotProfile}
            onEditRoom={onEditRoom}
            onAddBotsToRoom={onAddBotsToRoom}
            onManageRoomListeners={onManageRoomListeners}
            onOpenMenu={openContextMenu}
            onOpenTriggerMenu={openTriggerMenu}
          />
        ))}

        {bots.length === 0 && rooms.length === 0 ? (
          <div className="mt-4 rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
            <p className="mb-2">
              <T>Create your first reactive bot or channel to get started.</T>
            </p>
            <Button
              type="button"
              size="xs"
              disabled={!canCreateBot}
              onClick={() => onCreateBot(createBotEnvId ?? selectedEnvironmentId)}
            >
              <PlusIcon className="mr-1 size-3" />
              <T>New bot</T>
            </Button>
          </div>
        ) : null}
      </nav>
    </aside>
  );
}

function EnvironmentSidebar(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentBadge: boolean;
  readonly bots: ReadonlyArray<EnvironmentBot>;
  readonly rooms: ReadonlyArray<EnvironmentRoom>;
  readonly categories: ReadonlyArray<EnvironmentCategory>;
  readonly projects: ReadonlyArray<Project>;
  readonly selected: SelectedBotChannel | null;
  readonly query: string;
  readonly onSelect: (target: SelectedBotChannel) => void;
  readonly onCreateBot: (environmentId: EnvironmentId, categoryId?: BotCategoryId) => void;
  readonly onCreateRoom: (environmentId: EnvironmentId, categoryId?: BotCategoryId) => void;
  readonly onOpenBotProfile: (
    environmentId: EnvironmentId,
    botId: BotId,
    anchor?: BotProfileAnchor,
  ) => void;
  readonly onEditBotProfile: (
    environmentId: EnvironmentId,
    botId: BotId,
    tab?: "profile" | "listeners",
  ) => void;
  readonly onEditRoom: (room: EnvironmentRoom) => void;
  readonly onAddBotsToRoom: (room: EnvironmentRoom) => void;
  readonly onManageRoomListeners: (room: EnvironmentRoom) => void;
  readonly onOpenMenu: (event: React.MouseEvent, target: BotsContextTarget) => void;
  readonly onOpenTriggerMenu: (event: React.MouseEvent, target: BotsContextTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    environmentId,
    environmentLabel,
    showEnvironmentBadge,
    bots,
    rooms,
    categories,
    projects,
    selected,
    query,
  } = props;
  const [optimistic, setOptimistic] = useState<OptimisticOrdering | null>(null);
  const [localCollapsed, setLocalCollapsed] = useState<Readonly<Record<string, boolean>>>({});
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const upsertCategory = useAtomCommand(serverEnvironment.upsertBotCategory);
  const reorderSidebar = useAtomCommand(serverEnvironment.reorderBotSidebar);
  const canCreateBot = useAtomValue(serverEnvironment.upsertBot.permissionAtom(environmentId));
  const canManageCategories = useAtomValue(
    serverEnvironment.upsertBotCategory.permissionAtom(environmentId),
  );
  const canReorder = useAtomValue(
    serverEnvironment.reorderBotSidebar.permissionAtom(environmentId),
  );

  const projectsById = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const rows = buildRows(bots, rooms, categories, optimistic);
  const sections = buildSections(rows, categories, query);
  const searching = query.length > 0;
  // Uncategorized has no rows to anchor it, but it still needs a drop target to drag rows out of every category.
  const showUncategorizedDropTarget =
    activeDragId !== null &&
    query.length === 0 &&
    !sections.some((section) => section.key === sectionKey(null));

  const toggleCategoryCollapse = (category: EnvironmentCategory) => {
    const currentCollapsed = localCollapsed[category.id] ?? category.collapsed;
    if (!canManageCategories) {
      setLocalCollapsed((prev) => ({ ...prev, [category.id]: !currentCollapsed }));
      return;
    }
    void upsertCategory({
      environmentId,
      input: {
        id: category.id,
        name: category.name,
        position: category.position,
        collapsed: !category.collapsed,
      },
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragId(null);
    if (!canReorder || event.over === null) return;
    const activeKey = String(event.active.id);
    const overKey = String(event.over.id);
    if (activeKey === overKey) return;

    const overRow = rows.find((row) => row.key === overKey);
    let targetCategoryId: BotCategoryId | null | undefined;
    if (overRow) {
      targetCategoryId = overRow.categoryId;
    } else if (overKey === sectionKey(null)) {
      targetCategoryId = null;
    } else if (overKey.startsWith("section:")) {
      const candidate = overKey.slice("section:".length);
      targetCategoryId = categories.some((category) => category.id === candidate)
        ? (candidate as BotCategoryId)
        : undefined;
    }
    if (targetCategoryId === undefined) return;

    const categoryIds: Array<BotCategoryId | null> = [
      null,
      ...categories.map((category) => category.id),
    ];
    const lists = reorderSidebarRows({
      rows,
      activeKey,
      overKey: overRow ? overKey : null,
      targetCategoryId,
      compare: sortRows,
    });
    if (lists === null) return;

    const botOrders: Array<{
      id: BotId;
      categoryId: BotCategoryId | null;
      position: number;
    }> = [];
    const roomOrders: Array<{
      id: BotRoomId;
      categoryId: BotCategoryId | null;
      position: number;
    }> = [];
    for (const categoryId of categoryIds) {
      const list = lists.get(categoryId ?? UNCATEGORIZED_SIDEBAR_KEY) ?? [];
      list.forEach((row, index) => {
        if (row.kind === "bot") {
          botOrders.push({ id: row.bot.id, categoryId, position: index });
        } else {
          roomOrders.push({ id: row.room.id, categoryId, position: index });
        }
      });
    }

    const botOverride = new Map<BotId, OrderingOverride>();
    for (const order of botOrders) {
      botOverride.set(order.id, { categoryId: order.categoryId, position: order.position });
    }
    const roomOverride = new Map<BotRoomId, OrderingOverride>();
    for (const order of roomOrders) {
      roomOverride.set(order.id, { categoryId: order.categoryId, position: order.position });
    }
    setOptimistic({ botOrders: botOverride, roomOrders: roomOverride });

    void reorderSidebar({
      environmentId,
      input: {
        ...(botOrders.length > 0 ? { botOrders } : {}),
        ...(roomOrders.length > 0 ? { roomOrders } : {}),
      },
    }).then((result) => {
      setOptimistic(null);
      if (unwrapBotCommandResult(result, gt("Could not reorder bots"), m) === null) return;
    });
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis]}
      onDragEnd={handleDragEnd}
      onDragStart={(event) => setActiveDragId(String(event.active.id))}
      onDragCancel={() => setActiveDragId(null)}
    >
      {showEnvironmentBadge ? (
        <div className="mt-2 mb-1 flex items-center gap-1.5 px-1.5 text-3xs font-semibold tracking-wide text-muted-foreground/70 uppercase">
          <span className="truncate">{environmentLabel}</span>
        </div>
      ) : null}

      {sections.map((section) => {
        const isCollapsed =
          section.category !== null &&
          !searching &&
          (canManageCategories
            ? section.category.collapsed
            : (localCollapsed[section.category.id] ?? section.category.collapsed));
        return (
          <section key={section.key} className="mb-1">
            {section.category ? (
              <div
                className="group flex items-center justify-between px-1.5 py-1"
                onContextMenu={(event) =>
                  props.onOpenMenu(event, {
                    kind: "category",
                    category: section.category as EnvironmentCategory,
                  })
                }
              >
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() =>
                    section.category ? toggleCategoryCollapse(section.category) : undefined
                  }
                  className="flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRightIcon className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronDownIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">{section.category.name}</span>
                </button>
                {canCreateBot ? (
                  <button
                    type="button"
                    onClick={() =>
                      section.category
                        ? props.onCreateBot(environmentId, section.category.id)
                        : undefined
                    }
                    aria-label={gt("Add bot to {category}", {
                      category: section.category.name,
                    })}
                    className="rounded-md p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100"
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>
            ) : null}

            <DroppableSection
              id={section.key}
              items={section.rows.map((row) => row.key)}
              disabled={!canReorder || searching}
              className={cn(
                "rounded-lg",
                section.category === null && sections.length === 1 && "mt-0.5",
              )}
            >
              {isCollapsed ? null : section.rows.length === 0 ? (
                <div className="px-3 py-1 text-xs text-muted-foreground/70">
                  <T>Empty</T>
                </div>
              ) : (
                section.rows.map((row) => {
                  const isSelected =
                    selected !== null &&
                    selected.environmentId === environmentId &&
                    (row.kind === "bot"
                      ? selected.kind === "dm" && selected.botId === row.bot.id
                      : selected.kind === "room" && selected.roomId === row.room.id);
                  return (
                    <SortableSidebarRow
                      key={row.key}
                      row={row}
                      selected={isSelected}
                      disabled={!canReorder || searching}
                      projectsById={projectsById}
                      onSelect={props.onSelect}
                      onOpenMenu={props.onOpenMenu}
                      onOpenTriggerMenu={props.onOpenTriggerMenu}
                    />
                  );
                })
              )}
            </DroppableSection>
          </section>
        );
      })}

      {showUncategorizedDropTarget ? (
        <section className="mb-1">
          <DroppableSection
            id={sectionKey(null)}
            items={[]}
            disabled={!canReorder}
            className="rounded-lg"
          >
            <div className="rounded-lg border border-dashed border-border/70 px-3 py-1.5 text-xs text-muted-foreground/70">
              <T>Drag here to uncategorize</T>
            </div>
          </DroppableSection>
        </section>
      ) : null}
    </DndContext>
  );
}

function DroppableSection(props: {
  readonly id: string;
  readonly items: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: props.id, disabled: props.disabled });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "min-h-5 space-y-0.5 transition-colors",
        isOver && "bg-accent/20 ring-1 ring-border/60 ring-inset",
        props.className,
      )}
    >
      <SortableContext items={[...props.items]} strategy={verticalListSortingStrategy}>
        {props.children}
      </SortableContext>
    </div>
  );
}

function SortableSidebarRow(props: {
  readonly row: SidebarRow;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly projectsById: ReadonlyMap<string, Project>;
  readonly onSelect: (target: SelectedBotChannel) => void;
  readonly onOpenMenu: (event: React.MouseEvent, target: BotsContextTarget) => void;
  readonly onOpenTriggerMenu: (event: React.MouseEvent, target: BotsContextTarget) => void;
}) {
  const gt = useGT();
  const { row } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: row.key,
    disabled: props.disabled,
  });

  const unreadCount = row.kind === "bot" ? row.bot.unreadCount : row.room.unreadCount;
  const hasUnread = unreadCount > 0;
  const presence = row.kind === "bot" ? resolveBotPresenceStatus(row.bot) : null;
  const contextTarget: BotsContextTarget =
    row.kind === "bot" ? { kind: "bot", bot: row.bot } : { kind: "room", room: row.room };

  const select = () =>
    props.onSelect(
      row.kind === "bot"
        ? {
            kind: "dm",
            environmentId: row.bot.environmentId,
            botId: row.bot.id,
          }
        : {
            kind: "room",
            environmentId: row.room.environmentId,
            roomId: row.room.id,
          },
    );

  const boundProject =
    row.kind === "room" && row.room.projectId
      ? (props.projectsById.get(row.room.projectId) ?? null)
      : null;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      onContextMenu={(event) => props.onOpenMenu(event, contextTarget)}
      className={cn("group/row relative touch-pan-y", isDragging && "z-10 opacity-60")}
    >
      <button
        type="button"
        {...attributes}
        {...(listeners ?? {})}
        onClick={select}
        aria-current={props.selected ? "true" : undefined}
        className={cn(
          "relative flex w-full items-center gap-2.5 rounded-lg p-1 pe-8 text-left transition-colors",
          props.selected
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        )}
      >
        {hasUnread && !props.selected ? (
          <span
            aria-hidden="true"
            className="absolute -start-2 h-2 w-1 rounded-e-full bg-foreground/80"
          />
        ) : null}

        {row.kind === "bot" ? (
          <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-sm">
            {row.bot.avatarImage ? (
              <img
                src={row.bot.avatarImage}
                alt=""
                className="size-full rounded-full object-cover"
              />
            ) : (
              <span aria-hidden="true">{row.bot.avatarEmoji ?? "🤖"}</span>
            )}
            <span
              aria-hidden="true"
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-sidebar",
                presence === "working"
                  ? "bg-warning"
                  : presence === "active"
                    ? "bg-success"
                    : presence === "attention"
                      ? "bg-destructive"
                      : "border-2 border-muted-foreground/70 bg-sidebar",
              )}
            />
          </span>
        ) : (
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
            {boundProject ? (
              <ProjectFavicon project={boundProject} className="size-4" />
            ) : (
              <HashIcon className="size-4" />
            )}
          </span>
        )}

        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "truncate text-sm leading-tight",
                hasUnread || props.selected
                  ? "font-semibold text-foreground"
                  : "font-medium text-muted-foreground group-hover/row:text-foreground",
              )}
              style={
                row.kind === "bot"
                  ? botAccentInlineStyles(row.bot.accentColor).textStyle
                  : undefined
              }
            >
              {row.kind === "bot" ? row.bot.name : row.room.slug}
            </span>
          </span>
        </span>

        {row.kind === "bot" && row.bot.activeThreadCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <span
              className="size-1.5 rounded-full"
              style={botAccentInlineStyles(row.bot.accentColor).dotStyle}
            />
            <span>{row.bot.activeThreadCount}</span>
          </span>
        ) : null}
      </button>

      <button
        type="button"
        aria-label={row.kind === "bot" ? gt("Bot actions") : gt("Channel actions")}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => props.onOpenTriggerMenu(event, contextTarget)}
        className="absolute end-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100"
      >
        <MoreHorizontalIcon className="size-3.5" />
      </button>
    </div>
  );
}
