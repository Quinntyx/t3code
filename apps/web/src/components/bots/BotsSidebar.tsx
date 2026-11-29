import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotCategory,
  BotCategoryId,
  BotId,
  BotRoom,
  BotRoomId,
  EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BellIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  HashIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  botAccentInlineStyles,
  type BotProfileAnchor,
  groupBotsAndRoomsByCategory,
  resolveBotPresenceStatus,
  unwrapBotCommandResult,
} from "./bots.logic";

export type SelectedBotChannel =
  | { readonly kind: "dm"; readonly botId: BotId }
  | { readonly kind: "room"; readonly roomId: BotRoomId };

type BotsContextTarget =
  | { readonly kind: "bot"; readonly bot: Bot }
  | { readonly kind: "room"; readonly room: BotRoom }
  | { readonly kind: "category"; readonly category: BotCategory };

interface BotsContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly target: BotsContextTarget;
  readonly confirmDelete: boolean;
}

export interface BotsSidebarProps {
  readonly environmentId: EnvironmentId;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly bots: ReadonlyArray<Bot>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly selected: SelectedBotChannel | null;
  readonly onSelect: (target: SelectedBotChannel) => void;
  readonly onCreateBot: (categoryId?: BotCategoryId) => void;
  readonly onCreateRoom: (categoryId?: BotCategoryId) => void;
  readonly onCreateCategory: () => void;
  readonly onOpenBotProfile: (botId: BotId, anchor?: BotProfileAnchor) => void;
  readonly onEditBotProfile: (botId: BotId, tab?: "profile" | "listeners") => void;
  readonly onEditRoom: (room: BotRoom) => void;
  readonly onAddBotsToRoom: (room: BotRoom) => void;
  readonly onManageRoomListeners: (room: BotRoom) => void;
}

export function BotsSidebar({
  environmentId,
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
  const navigate = useNavigate();
  const projectsById = new Map(
    useProjects()
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [localCollapsed, setLocalCollapsed] = useState<Readonly<Record<string, boolean>>>({});
  const [contextMenu, setContextMenu] = useState<BotsContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const upsertCategory = useAtomCommand(serverEnvironment.upsertBotCategory);
  const deleteCategory = useAtomCommand(serverEnvironment.deleteBotCategory);
  const deleteRoom = useAtomCommand(serverEnvironment.deleteBotRoom);
  const canCreateBot = useAtomValue(serverEnvironment.upsertBot.permissionAtom(environmentId));
  const canCreateRoom = useAtomValue(serverEnvironment.upsertBotRoom.permissionAtom(environmentId));
  const canDeleteRoom = useAtomValue(serverEnvironment.deleteBotRoom.permissionAtom(environmentId));
  const canDeleteCategory = useAtomValue(
    serverEnvironment.deleteBotCategory.permissionAtom(environmentId),
  );
  const canManageCategories = useAtomValue(
    serverEnvironment.upsertBotCategory.permissionAtom(environmentId),
  );

  const groups = groupBotsAndRoomsByCategory({
    categories,
    bots,
    rooms,
    searchQuery,
  });

  const menuSessionKey = contextMenu
    ? `${contextMenu.x}:${contextMenu.y}:${contextMenu.target.kind}:${
        contextMenu.target.kind === "room"
          ? contextMenu.target.room.id
          : contextMenu.target.kind === "bot"
            ? contextMenu.target.bot.id
            : contextMenu.target.category.id
      }`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the first enabled menuitem when a context menu opens (not on inline confirmDelete toggle)
  useEffect(() => {
    if (!menuSessionKey) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [menuSessionKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document-level dismissal and keyboard navigation for the cursor context menu
  useEffect(() => {
    if (!menuSessionKey) return;
    const getItems = () =>
      Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
          [],
      );
    const close = () => setContextMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        return;
      }
      const items = getItems();
      if (items.length === 0) return;
      const currentIndex = items.findIndex((el) => el === document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(currentIndex + 1 + items.length) % items.length]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(currentIndex - 1 + items.length) % items.length]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menuSessionKey]);

  const toggleCategoryCollapse = (category: BotCategory) => {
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

  const openContextMenu = (event: React.MouseEvent, target: BotsContextTarget) => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ x: event.clientX, y: event.clientY, target, confirmDelete: false });
  };

  const openTriggerMenu = (event: React.MouseEvent, target: BotsContextTarget) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setContextMenu({
      x: rect.right - 176,
      y: rect.bottom + 4,
      target,
      confirmDelete: false,
    });
  };

  const runAction = (action: () => void) => {
    setContextMenu(null);
    action();
  };

  const removeRoom = (room: BotRoom) => {
    void deleteRoom({ environmentId, input: { roomId: room.id } }).then((result) => {
      if (unwrapBotCommandResult(result, gt("Could not delete channel"), m) !== null) {
        toastManager.add(stackedThreadToast({ type: "success", title: gt("Channel deleted") }));
      }
    });
  };

  const removeCategory = (category: BotCategory) => {
    void deleteCategory({
      environmentId,
      input: { categoryId: category.id },
    }).then((result) => {
      if (unwrapBotCommandResult(result, gt("Could not delete category"), m) !== null) {
        toastManager.add(stackedThreadToast({ type: "success", title: gt("Category deleted") }));
      }
    });
  };

  const menuPosition =
    contextMenu && typeof window !== "undefined"
      ? {
          left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 200)),
          top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 200)),
        }
      : null;
  const contextTarget = contextMenu?.target ?? null;
  const roomTarget = contextTarget?.kind === "room" ? contextTarget : null;
  const botTarget = contextTarget?.kind === "bot" ? contextTarget : null;
  const categoryTarget = contextTarget?.kind === "category" ? contextTarget : null;

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-border/70 bg-sidebar/60">
      {/* Discord Favorites-style header: back-to-threads + bold title + quick-create menu */}
      <div className="flex items-center justify-between px-3 pt-3.5 pb-2">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Back to threads")}
            onClick={() => {
              void navigate({ to: "/" });
            }}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <h1 className="text-base font-bold tracking-tight text-foreground">
            <T>Bots</T>
          </h1>
          <ChevronRightIcon className="size-4 text-muted-foreground/80" />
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
            <MenuItem disabled={!canCreateBot} onClick={() => onCreateBot()}>
              <BotIcon className="mr-2 size-3.5" />
              <T>New bot</T>
            </MenuItem>
            <MenuItem disabled={!canCreateRoom} onClick={() => onCreateRoom()}>
              <HashIcon className="mr-2 size-3.5" />
              <T>New channel</T>
            </MenuItem>
            <MenuItem disabled={!canManageCategories} onClick={onCreateCategory}>
              <FolderPlusIcon className="mr-2 size-3.5" />
              <T>New category</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                void navigate({ to: "/settings/bots", search: { machine: environmentId } });
              }}
            >
              <SettingsIcon className="mr-2 size-3.5" />
              <T>Bots & Events settings</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {/* Centered pill-shaped Search input matching Discord Favorites */}
      <div className="px-3.5 pb-2.5">
        <label className="flex h-9 items-center justify-center gap-2 rounded-full border border-border/70 bg-background/80 px-3.5 text-sm text-muted-foreground focus-within:border-ring focus-within:text-foreground">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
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

      {/* Collapsible categories: DMs, Channels, and custom categories */}
      <nav className="flex-1 overflow-y-auto px-2 pb-4" aria-label={gt("Bots and channels")}>
        {groups.map(({ category, bots: catBots, rooms: catRooms }) => {
          const isCollapsed =
            (canManageCategories
              ? category.collapsed
              : (localCollapsed[category.id] ?? category.collapsed)) &&
            searchQuery.trim().length === 0;
          const isChannelsDefault = category.id === "cat:channels";
          const canAddToCategory = isChannelsDefault ? canCreateRoom : canCreateBot;
          return (
            <section key={category.id} className="mb-3">
              <div
                className="group flex items-center justify-between px-1.5 py-1"
                onContextMenu={(event) => openContextMenu(event, { kind: "category", category })}
              >
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleCategoryCollapse(category)}
                  className="flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRightIcon className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronDownIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">{category.name}</span>
                </button>
                {canAddToCategory ? (
                  <button
                    type="button"
                    onClick={() =>
                      isChannelsDefault ? onCreateRoom(category.id) : onCreateBot(category.id)
                    }
                    aria-label={
                      isChannelsDefault
                        ? gt("Add channel to {category}", { category: category.name })
                        : gt("Add bot to {category}", { category: category.name })
                    }
                    className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover:opacity-100 focus:opacity-100"
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>

              {!isCollapsed ? (
                <div className="mt-0.5 space-y-0.5">
                  {/* DM Bot Rows */}
                  {catBots.map((bot) => {
                    const isSelected = selected?.kind === "dm" && selected.botId === bot.id;
                    const hasUnread = bot.unreadCount > 0;
                    const presence = resolveBotPresenceStatus(bot);
                    const accentStyle = botAccentInlineStyles(bot.accentColor);

                    return (
                      <div
                        key={bot.id}
                        className="group/row relative"
                        onContextMenu={(event) => openContextMenu(event, { kind: "bot", bot })}
                      >
                        <button
                          type="button"
                          onClick={() => onSelect({ kind: "dm", botId: bot.id })}
                          className={cn(
                            "group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 pe-8 text-left transition-colors",
                            isSelected
                              ? "bg-accent text-foreground"
                              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                          )}
                        >
                          {/* Far-left Discord unread pill indicator */}
                          {hasUnread && !isSelected ? (
                            <span
                              aria-hidden="true"
                              className="absolute left-0 h-2 w-1 rounded-r-full bg-foreground"
                            />
                          ) : null}

                          {/* Circular avatar + bottom-right presence dot */}
                          <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted text-sm">
                            {bot.avatarImage ? (
                              <img
                                src={bot.avatarImage}
                                alt=""
                                className="size-full rounded-full object-cover"
                              />
                            ) : (
                              <span aria-hidden="true">{bot.avatarEmoji ?? "🤖"}</span>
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

                          <span className="min-w-0 flex-1">
                            <span
                              className={cn(
                                "block truncate text-sm leading-tight",
                                hasUnread || isSelected
                                  ? "font-semibold text-foreground"
                                  : "font-medium text-muted-foreground group-hover:text-foreground",
                              )}
                            >
                              {bot.name}
                            </span>
                          </span>

                          {bot.activeThreadCount > 0 ? (
                            <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                              <span
                                className="size-1.5 rounded-full"
                                style={accentStyle.dotStyle}
                              />
                              <span>{bot.activeThreadCount}</span>
                            </span>
                          ) : null}
                        </button>
                        <button
                          type="button"
                          aria-label={gt("Bot actions")}
                          onClick={(event) => openTriggerMenu(event, { kind: "bot", bot })}
                          className="absolute end-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100"
                        >
                          <MoreHorizontalIcon className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {/* Room / Channel Rows */}
                  {catRooms.map((room) => {
                    const isSelected = selected?.kind === "room" && selected.roomId === room.id;
                    const hasUnread = room.unreadCount > 0;
                    return (
                      <div
                        key={room.id}
                        className="group/row relative"
                        onContextMenu={(event) => openContextMenu(event, { kind: "room", room })}
                      >
                        <button
                          type="button"
                          onClick={() => onSelect({ kind: "room", roomId: room.id })}
                          className={cn(
                            "group relative flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 pe-8 text-left transition-colors",
                            isSelected
                              ? "bg-accent text-foreground"
                              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                          )}
                        >
                          {hasUnread && !isSelected ? (
                            <span
                              aria-hidden="true"
                              className="absolute left-0 h-2 w-1 rounded-r-full bg-foreground"
                            />
                          ) : null}

                          <span className="relative flex size-6 shrink-0 items-center justify-center text-muted-foreground">
                            {(() => {
                              const boundProject = room.projectId
                                ? (projectsById.get(room.projectId) ?? null)
                                : null;
                              return boundProject ? (
                                <ProjectFavicon project={boundProject} className="size-4" />
                              ) : (
                                <HashIcon className="size-4" />
                              );
                            })()}
                          </span>

                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate text-sm",
                              hasUnread || isSelected
                                ? "font-semibold text-foreground"
                                : "font-medium text-muted-foreground group-hover:text-foreground",
                            )}
                          >
                            {room.slug}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={gt("Channel actions")}
                          onClick={(event) => openTriggerMenu(event, { kind: "room", room })}
                          className="absolute end-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100"
                        >
                          <MoreHorizontalIcon className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  {catBots.length === 0 && catRooms.length === 0 ? (
                    <p className="px-3 py-1 text-xs text-muted-foreground/70">
                      <T>Empty</T>
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}

        {bots.length === 0 && rooms.length === 0 ? (
          <div className="mt-4 rounded-lg border border-dashed border-border/70 p-3 text-center text-xs text-muted-foreground">
            <p className="mb-2">
              <T>Create your first reactive bot or channel to get started.</T>
            </p>
            <Button type="button" size="xs" disabled={!canCreateBot} onClick={() => onCreateBot()}>
              <PlusIcon className="mr-1 size-3" />
              <T>New bot</T>
            </Button>
          </div>
        ) : null}
      </nav>

      {contextMenu && menuPosition
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={gt("Actions")}
              className="dropdown-glass fixed z-[130] min-w-48 rounded-lg p-1 shadow-lg outline-none"
              style={{ left: menuPosition.left, top: menuPosition.top }}
            >
              {roomTarget ? (
                <>
                  <ContextMenuButton
                    icon={<PencilIcon />}
                    onClick={() => runAction(() => onEditRoom(roomTarget.room))}
                  >
                    <T>Edit channel</T>
                  </ContextMenuButton>
                  <ContextMenuButton
                    icon={<UsersIcon />}
                    onClick={() => runAction(() => onAddBotsToRoom(roomTarget.room))}
                  >
                    <T>Add bots</T>
                  </ContextMenuButton>
                  <ContextMenuButton
                    icon={<BellIcon />}
                    onClick={() => runAction(() => onManageRoomListeners(roomTarget.room))}
                  >
                    <T>Channel listeners</T>
                  </ContextMenuButton>
                  <div className="my-1 h-px bg-border/70" />
                  <ContextMenuButton
                    icon={<Trash2Icon />}
                    destructive
                    disabled={!canDeleteRoom}
                    onClick={() => {
                      if (!contextMenu.confirmDelete) {
                        setContextMenu({ ...contextMenu, confirmDelete: true });
                        return;
                      }
                      runAction(() => removeRoom(roomTarget.room));
                    }}
                  >
                    {contextMenu.confirmDelete ? (
                      <T>Confirm delete channel</T>
                    ) : (
                      <T>Delete channel</T>
                    )}
                  </ContextMenuButton>
                </>
              ) : null}

              {botTarget ? (
                <>
                  <ContextMenuButton
                    icon={<UserIcon />}
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      runAction(() =>
                        onOpenBotProfile(botTarget.bot.id, { rect, preferredSide: "right" }),
                      );
                    }}
                  >
                    <T>View profile</T>
                  </ContextMenuButton>
                  <ContextMenuButton
                    icon={<PencilIcon />}
                    onClick={() => runAction(() => onEditBotProfile(botTarget.bot.id, "profile"))}
                  >
                    <T>Edit profile</T>
                  </ContextMenuButton>
                  <ContextMenuButton
                    icon={<BellIcon />}
                    onClick={() => runAction(() => onEditBotProfile(botTarget.bot.id, "listeners"))}
                  >
                    <T>Event listeners</T>
                  </ContextMenuButton>
                </>
              ) : null}

              {categoryTarget ? (
                <>
                  <ContextMenuButton
                    icon={<BotIcon />}
                    disabled={!canCreateBot}
                    onClick={() => runAction(() => onCreateBot(categoryTarget.category.id))}
                  >
                    <T>New bot here</T>
                  </ContextMenuButton>
                  <ContextMenuButton
                    icon={<HashIcon />}
                    disabled={!canCreateRoom}
                    onClick={() => runAction(() => onCreateRoom(categoryTarget.category.id))}
                  >
                    <T>New channel here</T>
                  </ContextMenuButton>
                  {categoryTarget.category.id !== "cat:dms" &&
                  categoryTarget.category.id !== "cat:channels" ? (
                    <>
                      <div className="my-1 h-px bg-border/70" />
                      <ContextMenuButton
                        icon={<Trash2Icon />}
                        destructive
                        disabled={!canDeleteCategory}
                        onClick={() => {
                          if (!contextMenu.confirmDelete) {
                            setContextMenu({ ...contextMenu, confirmDelete: true });
                            return;
                          }
                          runAction(() => removeCategory(categoryTarget.category));
                        }}
                      >
                        {contextMenu.confirmDelete ? (
                          <T>Confirm delete category</T>
                        ) : (
                          <T>Delete category</T>
                        )}
                      </ContextMenuButton>
                    </>
                  ) : null}
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </aside>
  );
}

function ContextMenuButton(props: {
  readonly icon: ReactNode;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={props.disabled}
      onClick={props.onClick}
      className={cn(
        "flex min-h-7 w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-64 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:opacity-80",
        props.destructive
          ? "text-destructive-foreground hover:bg-destructive/10 [&>svg]:text-current"
          : "text-foreground [&>svg]:text-muted-foreground",
      )}
    >
      {props.icon}
      <span className="flex-1">{props.children}</span>
    </button>
  );
}
