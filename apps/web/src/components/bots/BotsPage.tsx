import type { BotCategoryId, BotId, BotRoomId, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { useAllEnvironmentsBots } from "../../state/bots";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BotChatPane } from "./BotChatPane";
import { BotForm } from "./BotForm";
import { BotMiniProfileDialog } from "./BotMiniProfileDialog";
import { BotProfileModal, type BotProfileTab } from "./BotProfileModal";
import { BotRightPanel } from "./BotRightPanel";
import {
  BotsSidebar,
  type EnvironmentBot,
  type EnvironmentCategory,
  type EnvironmentRoom,
  type SelectedBotChannel,
} from "./BotsSidebar";
import { type BotProfileAnchor, unwrapBotCommandResult } from "./bots.logic";
import { AddBotsToChannelModal, ChannelListenersModal, EditChannelModal } from "./ChannelModals";
import { RoomForm } from "./RoomForm";

type ChannelModalKind = "edit" | "add_bots" | "listeners";

interface MiniProfileTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly anchor?: BotProfileAnchor;
}

export function BotsPage(props: {
  readonly initialBotId?: BotId;
  readonly initialRoomId?: BotRoomId;
  readonly initialEnvironmentId?: EnvironmentId;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machineById = useEnvironmentMachines();
  const connectedIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const preferredEnvironmentId =
    props.initialEnvironmentId ?? primaryEnvironmentId ?? environments[0]?.environmentId ?? null;

  const environmentIds = environments.map((environment) => environment.environmentId);
  const orderedEnvironmentIds =
    preferredEnvironmentId && environmentIds.includes(preferredEnvironmentId)
      ? [preferredEnvironmentId, ...environmentIds.filter((id) => id !== preferredEnvironmentId)]
      : environmentIds;
  const entries = useAllEnvironmentsBots(orderedEnvironmentIds);
  const environmentLabels: Record<string, string> = {};
  for (const environment of environments) {
    environmentLabels[environment.environmentId] = environment.label;
  }
  const multipleEnvironments = orderedEnvironmentIds.length > 1;

  const bots: EnvironmentBot[] = entries.flatMap((entry) =>
    entry.bots.map((bot) => ({ ...bot, environmentId: entry.environmentId })),
  );
  const rooms: EnvironmentRoom[] = entries.flatMap((entry) =>
    entry.rooms.map((room) => ({ ...room, environmentId: entry.environmentId })),
  );
  const categories: EnvironmentCategory[] = entries.flatMap((entry) =>
    entry.categories.map((category) => ({ ...category, environmentId: entry.environmentId })),
  );

  const initialSelectionKey = `${props.initialEnvironmentId ?? ""}:${props.initialRoomId ?? ""}:${props.initialBotId ?? ""}`;
  const [prevInitialSelectionKey, setPrevInitialSelectionKey] = useState(initialSelectionKey);
  const [selected, setSelected] = useState<SelectedBotChannel | null>(() => {
    const defaultEnvironmentId = preferredEnvironmentId;
    if (props.initialRoomId && defaultEnvironmentId) {
      return { kind: "room", environmentId: defaultEnvironmentId, roomId: props.initialRoomId };
    }
    if (props.initialBotId && defaultEnvironmentId) {
      return { kind: "dm", environmentId: defaultEnvironmentId, botId: props.initialBotId };
    }
    return null;
  });
  if (initialSelectionKey !== prevInitialSelectionKey) {
    setPrevInitialSelectionKey(initialSelectionKey);
    const defaultEnvironmentId =
      props.initialEnvironmentId ?? primaryEnvironmentId ?? environments[0]?.environmentId ?? null;
    if (props.initialRoomId && defaultEnvironmentId) {
      setSelected({
        kind: "room",
        environmentId: defaultEnvironmentId,
        roomId: props.initialRoomId,
      });
    } else if (props.initialBotId && defaultEnvironmentId) {
      setSelected({ kind: "dm", environmentId: defaultEnvironmentId, botId: props.initialBotId });
    }
  }

  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [dialogMode, setDialogMode] = useState<
    | {
        readonly kind: "bot";
        readonly environmentId: EnvironmentId;
        readonly categoryId?: BotCategoryId;
      }
    | {
        readonly kind: "room";
        readonly environmentId: EnvironmentId;
        readonly categoryId?: BotCategoryId;
      }
    | { readonly kind: "category"; readonly environmentId: EnvironmentId }
    | null
  >(null);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [savingCategory, setSavingCategory] = useState(false);
  const [miniProfileTarget, setMiniProfileTarget] = useState<MiniProfileTarget | null>(null);
  // Keep the last target mounted so the dialog's own presence hook can play its exit.
  const [lastMiniProfileTarget, setLastMiniProfileTarget] = useState<MiniProfileTarget | null>(
    null,
  );
  if (miniProfileTarget !== null && miniProfileTarget !== lastMiniProfileTarget) {
    setLastMiniProfileTarget(miniProfileTarget);
  }
  const miniProfileDisplayTarget = miniProfileTarget ?? lastMiniProfileTarget;
  const [profileModalState, setProfileModalState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly botId: BotId;
    readonly initialTab?: BotProfileTab;
  } | null>(null);
  const [channelModalState, setChannelModalState] = useState<{
    readonly kind: ChannelModalKind;
    readonly environmentId: EnvironmentId;
    readonly roomId: BotRoomId;
  } | null>(null);

  const upsertCategory = useAtomCommand(serverEnvironment.upsertBotCategory);

  const firstBot = bots.find((bot) => !bot.archived) ?? null;
  const firstRoom = rooms.find((room) => !room.archived) ?? null;
  const effectiveSelected: SelectedBotChannel | null =
    selected !== null &&
    (selected.kind === "dm"
      ? bots.some(
          (bot) =>
            !bot.archived &&
            bot.id === selected.botId &&
            bot.environmentId === selected.environmentId,
        )
      : rooms.some(
          (room) =>
            !room.archived &&
            room.id === selected.roomId &&
            room.environmentId === selected.environmentId,
        ))
      ? selected
      : firstBot
        ? { kind: "dm", environmentId: firstBot.environmentId, botId: firstBot.id }
        : firstRoom
          ? { kind: "room", environmentId: firstRoom.environmentId, roomId: firstRoom.id }
          : null;

  const selectedEnvironmentId =
    effectiveSelected?.environmentId ?? preferredEnvironmentId ?? orderedEnvironmentIds[0] ?? null;
  const selectedEntry =
    entries.find((entry) => entry.environmentId === selectedEnvironmentId) ?? null;
  const environmentId = selectedEnvironmentId;

  const findRawBot = (targetEnvironmentId: EnvironmentId, botId: BotId) =>
    entries
      .find((entry) => entry.environmentId === targetEnvironmentId)
      ?.bots.find((bot) => bot.id === botId) ?? null;
  const findRawRoom = (targetEnvironmentId: EnvironmentId, roomId: BotRoomId) =>
    entries
      .find((entry) => entry.environmentId === targetEnvironmentId)
      ?.rooms.find((room) => room.id === roomId) ?? null;

  const activeBot =
    effectiveSelected?.kind === "dm"
      ? findRawBot(effectiveSelected.environmentId, effectiveSelected.botId)
      : null;
  const activeRoom =
    effectiveSelected?.kind === "room"
      ? findRawRoom(effectiveSelected.environmentId, effectiveSelected.roomId)
      : null;

  const miniProfileBot = miniProfileDisplayTarget
    ? findRawBot(miniProfileDisplayTarget.environmentId, miniProfileDisplayTarget.botId)
    : null;
  const profileModalBot = profileModalState
    ? findRawBot(profileModalState.environmentId, profileModalState.botId)
    : null;
  const channelModalRoom = channelModalState
    ? findRawRoom(channelModalState.environmentId, channelModalState.roomId)
    : null;

  // Re-clicking the same avatar must not tear the popover down and rebuild it (flicker).
  const openBotProfile = (
    targetEnvironmentId: EnvironmentId,
    botId: BotId,
    anchor?: BotProfileAnchor,
  ) =>
    setMiniProfileTarget((prev) => {
      if (prev && prev.botId === botId && prev.environmentId === targetEnvironmentId) return prev;
      return anchor
        ? { environmentId: targetEnvironmentId, botId, anchor }
        : { environmentId: targetEnvironmentId, botId };
    });
  const editBotProfile = (
    targetEnvironmentId: EnvironmentId,
    botId: BotId,
    initialTab?: BotProfileTab,
  ) => {
    setMiniProfileTarget(null);
    setProfileModalState(
      initialTab
        ? { environmentId: targetEnvironmentId, botId, initialTab }
        : { environmentId: targetEnvironmentId, botId },
    );
  };
  const messageBot = (targetEnvironmentId: EnvironmentId, botId: BotId) => {
    setMiniProfileTarget(null);
    setSelected({ kind: "dm", environmentId: targetEnvironmentId, botId });
  };
  const openChannelModal = (
    targetEnvironmentId: EnvironmentId,
    room: { readonly id: BotRoomId },
    kind: ChannelModalKind,
  ) => {
    setChannelModalState({ kind, environmentId: targetEnvironmentId, roomId: room.id });
  };

  const panelAnimations = usePanelAnimationSettings();
  const inspectorPresence = usePanelPresence(
    inspectorOpen && (activeBot !== null || activeRoom !== null),
    activeRoom?.id ?? activeBot?.id ?? null,
    panelAnimations.active,
    `${environmentId ?? ""}:${activeRoom?.id ?? activeBot?.id ?? ""}`,
    panelAnimations.durationMs,
  );

  if (!environmentId) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Connect an environment to manage bots and channels.</T>
      </div>
    );
  }

  const botsForEnvironment = bots.filter((bot) => bot.environmentId === environmentId);
  const environmentBots = (targetEnvironmentId: EnvironmentId) =>
    bots.filter((bot) => bot.environmentId === targetEnvironmentId);
  const environmentRooms = (targetEnvironmentId: EnvironmentId) =>
    rooms.filter((room) => room.environmentId === targetEnvironmentId);
  const environmentCategories = (targetEnvironmentId: EnvironmentId) =>
    categories.filter((category) => category.environmentId === targetEnvironmentId);

  const categoryDialogEnvironmentId =
    dialogMode?.kind === "category" ? dialogMode.environmentId : environmentId;
  const categoryTargetEnvironment = environments.find(
    (environment) => environment.environmentId === categoryDialogEnvironmentId,
  );
  const connectedEnvironments = environments
    .filter((environment) => connectedIds.includes(environment.environmentId))
    .slice()
    .sort((a, b) =>
      a.environmentId === categoryDialogEnvironmentId
        ? -1
        : b.environmentId === categoryDialogEnvironmentId
          ? 1
          : 0,
    );
  const categoryEnvironmentPicker =
    connectedEnvironments.length > 1 ? (
      <div className="space-y-1.5">
        <Label>
          <T>Machine</T>
        </Label>
        <Select
          value={categoryDialogEnvironmentId}
          onValueChange={(value) => {
            if (value === null) return;
            setDialogMode((prev) =>
              prev?.kind === "category" ? { ...prev, environmentId: value as EnvironmentId } : prev,
            );
          }}
        >
          <SelectTrigger>
            <SelectValue>{categoryTargetEnvironment?.label ?? ""}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {connectedEnvironments.map((environment) => (
              <SelectItem key={environment.environmentId} value={environment.environmentId}>
                <span className="inline-flex items-center gap-1.5">
                  <EnvironmentMachineIcon
                    kind={machineById.get(environment.environmentId) ?? "server"}
                    className="size-3.5 shrink-0"
                  />
                  <span>{environment.label}</span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    ) : null;

  const handleCreateCategorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCategoryName.trim();
    if (!trimmed || savingCategory || dialogMode?.kind !== "category") return;
    setSavingCategory(true);
    const result = await upsertCategory({
      environmentId: dialogMode.environmentId,
      input: {
        name: trimmed,
        position: environmentCategories(dialogMode.environmentId).length,
      },
    });
    setSavingCategory(false);
    const created = unwrapBotCommandResult(result, gt("Could not create category"));
    if (created !== null) {
      setNewCategoryName("");
      setDialogMode(null);
    }
  };

  return (
    <div className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden bg-background text-foreground">
      <BotsSidebar
        environmentIds={orderedEnvironmentIds}
        environmentLabels={environmentLabels}
        showEnvironmentBadges={multipleEnvironments}
        selectedEnvironmentId={environmentId}
        categories={categories}
        bots={bots}
        rooms={rooms}
        selected={effectiveSelected}
        onSelect={setSelected}
        onCreateBot={(targetEnvironmentId, categoryId) =>
          setDialogMode(
            categoryId
              ? { kind: "bot", environmentId: targetEnvironmentId, categoryId }
              : { kind: "bot", environmentId: targetEnvironmentId },
          )
        }
        onCreateRoom={(targetEnvironmentId, categoryId) =>
          setDialogMode(
            categoryId
              ? { kind: "room", environmentId: targetEnvironmentId, categoryId }
              : { kind: "room", environmentId: targetEnvironmentId },
          )
        }
        onCreateCategory={(targetEnvironmentId) =>
          setDialogMode({ kind: "category", environmentId: targetEnvironmentId })
        }
        onOpenBotProfile={openBotProfile}
        onEditBotProfile={editBotProfile}
        onEditRoom={(room) => openChannelModal(room.environmentId, room, "edit")}
        onAddBotsToRoom={(room) => openChannelModal(room.environmentId, room, "add_bots")}
        onManageRoomListeners={(room) => openChannelModal(room.environmentId, room, "listeners")}
      />

      <BotChatPane
        environmentId={environmentId}
        environmentLabel={environmentLabels[environmentId] ?? null}
        showEnvironmentBadge={multipleEnvironments}
        activeBot={activeBot}
        activeRoom={activeRoom}
        allBots={botsForEnvironment}
        activeThinking={selectedEntry?.activeThinking ?? []}
        threadAssignments={selectedEntry?.threadAssignments ?? []}
        threadLifetimes={selectedEntry?.threadLifetimes ?? {}}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((prev) => !prev)}
        onOpenBotProfile={(botId, anchor) => openBotProfile(environmentId, botId, anchor)}
        onEditRoom={(room) => openChannelModal(environmentId, room, "edit")}
        onAddBotsToRoom={(room) => openChannelModal(environmentId, room, "add_bots")}
      />

      {inspectorPresence.present && (activeBot || activeRoom) ? (
        <div
          className={cn(
            "flex h-full shrink-0 overflow-hidden",
            panelAnimations.active && "transition-opacity ease-out",
          )}
          style={{
            opacity: inspectorOpen ? 1 : 0,
            transitionDuration: panelAnimations.active
              ? `${panelAnimations.durationMs}ms`
              : undefined,
          }}
        >
          <BotRightPanel
            environmentId={environmentId}
            activeBot={activeBot}
            activeRoom={activeRoom}
            bots={botsForEnvironment}
            threadAssignments={selectedEntry?.threadAssignments ?? []}
            threadLifetimes={selectedEntry?.threadLifetimes ?? {}}
            open={inspectorOpen}
            animated={panelAnimations.active}
            animationDurationMs={panelAnimations.durationMs}
            onOpenBotProfile={(botId, anchor) => openBotProfile(environmentId, botId, anchor)}
            onEditBotProfile={(botId, initialTab) =>
              editBotProfile(environmentId, botId, initialTab)
            }
            onEditRoom={(room) => openChannelModal(environmentId, room, "edit")}
            onAddBotsToRoom={(room) => openChannelModal(environmentId, room, "add_bots")}
            onOpenChannelListeners={(room) => openChannelModal(environmentId, room, "listeners")}
            onClose={() => setInspectorOpen(false)}
          />
        </div>
      ) : null}

      {miniProfileBot && miniProfileDisplayTarget ? (
        <BotMiniProfileDialog
          environmentId={miniProfileDisplayTarget.environmentId}
          bot={miniProfileBot}
          open={miniProfileTarget !== null}
          anchor={miniProfileDisplayTarget.anchor}
          showMessageButton={activeBot?.id !== miniProfileBot.id}
          threadAssignments={
            entries.find((entry) => entry.environmentId === miniProfileDisplayTarget.environmentId)
              ?.threadAssignments ?? []
          }
          threadLifetimes={
            entries.find((entry) => entry.environmentId === miniProfileDisplayTarget.environmentId)
              ?.threadLifetimes ?? {}
          }
          onOpenChange={(open) => {
            if (!open) setMiniProfileTarget(null);
          }}
          onEditProfile={(botId, initialTab) =>
            editBotProfile(miniProfileDisplayTarget.environmentId, botId, initialTab)
          }
          onMessageBot={(botId) => messageBot(miniProfileDisplayTarget.environmentId, botId)}
        />
      ) : null}

      {profileModalBot && profileModalState ? (
        <BotProfileModal
          environmentId={profileModalState.environmentId}
          bot={profileModalBot}
          open
          initialTab={profileModalState.initialTab}
          categories={environmentCategories(profileModalState.environmentId)}
          rooms={environmentRooms(profileModalState.environmentId)}
          threadAssignments={
            entries.find((entry) => entry.environmentId === profileModalState.environmentId)
              ?.threadAssignments ?? []
          }
          threadLifetimes={
            entries.find((entry) => entry.environmentId === profileModalState.environmentId)
              ?.threadLifetimes ?? {}
          }
          onOpenChange={(open) => {
            if (!open) setProfileModalState(null);
          }}
          onMessageBot={(botId) => {
            setProfileModalState(null);
            messageBot(profileModalState.environmentId, botId);
          }}
          onDeleted={(botId) => {
            setProfileModalState(null);
            if (
              effectiveSelected?.kind === "dm" &&
              effectiveSelected.botId === botId &&
              effectiveSelected.environmentId === profileModalState.environmentId
            ) {
              setSelected(null);
            }
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "edit" ? (
        <EditChannelModal
          environmentId={channelModalState.environmentId}
          room={channelModalRoom}
          bots={environmentBots(channelModalState.environmentId)}
          categories={environmentCategories(channelModalState.environmentId)}
          open
          onOpenChange={(open) => {
            if (!open) setChannelModalState(null);
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "add_bots" ? (
        <AddBotsToChannelModal
          environmentId={channelModalState.environmentId}
          room={channelModalRoom}
          bots={environmentBots(channelModalState.environmentId)}
          open
          onOpenChange={(open) => {
            if (!open) setChannelModalState(null);
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "listeners" ? (
        <ChannelListenersModal
          environmentId={channelModalState.environmentId}
          room={channelModalRoom}
          open
          onOpenChange={(open) => {
            if (!open) setChannelModalState(null);
          }}
        />
      ) : null}

      <Dialog
        open={dialogMode?.kind === "bot"}
        onOpenChange={(open) => {
          if (!open) setDialogMode(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>New bot</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Create a persistent reactive bot with its own memory and isolated worker threads.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {dialogMode?.kind === "bot" ? (
              <BotForm
                environmentId={dialogMode.environmentId}
                bot={null}
                categories={environmentCategories(dialogMode.environmentId)}
                defaultCategoryId={dialogMode.categoryId ?? null}
                onSaved={(created, savedEnvironmentId) => {
                  setSelected({
                    kind: "dm",
                    environmentId: savedEnvironmentId ?? dialogMode.environmentId,
                    botId: created.id,
                  });
                  setDialogMode(null);
                }}
                onCancel={() => setDialogMode(null)}
              />
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={dialogMode?.kind === "room"}
        onOpenChange={(open) => {
          if (!open) setDialogMode(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>New channel</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Create a shared room for one or more bots, optionally bound to a default project.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {dialogMode?.kind === "room" ? (
              <RoomForm
                environmentId={dialogMode.environmentId}
                room={null}
                bots={environmentBots(dialogMode.environmentId)}
                categories={environmentCategories(dialogMode.environmentId)}
                defaultCategoryId={dialogMode.categoryId ?? null}
                onSaved={(created, savedEnvironmentId) => {
                  setSelected({
                    kind: "room",
                    environmentId: savedEnvironmentId ?? dialogMode.environmentId,
                    roomId: created.id,
                  });
                  setDialogMode(null);
                }}
                onCancel={() => setDialogMode(null)}
              />
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={dialogMode?.kind === "category"}
        onOpenChange={(open) => {
          if (!open) setDialogMode(null);
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              <T>New category</T>
            </DialogTitle>
            <DialogDescription>
              <T>Group bots and channels in the sidebar.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form onSubmit={(e) => void handleCreateCategorySubmit(e)} className="space-y-4">
              {categoryEnvironmentPicker}
              <div className="space-y-1.5">
                <Label htmlFor="category-name">
                  <T>Category name</T>
                </Label>
                <Input
                  id="category-name"
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  placeholder={gt("Table Crew")}
                  required
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setDialogMode(null)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={savingCategory || !newCategoryName.trim()}
                >
                  <T>Create category</T>
                </Button>
              </div>
            </form>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
