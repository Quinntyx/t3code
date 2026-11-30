import type { BotCategoryId, BotId, BotRoomId, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentBots } from "../../state/bots";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { BotChatPane } from "./BotChatPane";
import { BotForm } from "./BotForm";
import { BotMiniProfileDialog } from "./BotMiniProfileDialog";
import { BotProfileModal, type BotProfileTab } from "./BotProfileModal";
import { BotRightPanel } from "./BotRightPanel";
import { BotsSidebar, type SelectedBotChannel } from "./BotsSidebar";
import { type BotProfileAnchor, unwrapBotCommandResult } from "./bots.logic";
import { AddBotsToChannelModal, ChannelListenersModal, EditChannelModal } from "./ChannelModals";
import { RoomForm } from "./RoomForm";

type ChannelModalKind = "edit" | "add_bots" | "listeners";

export function BotsPage(props: {
  readonly initialBotId?: BotId;
  readonly initialRoomId?: BotRoomId;
  readonly initialEnvironmentId?: EnvironmentId;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId =
    props.initialEnvironmentId ?? primaryEnvironmentId ?? environments[0]?.environmentId ?? null;

  const { bots, categories, rooms, threadBotMap, threadLifetimes, activeThinking } =
    useEnvironmentBots(environmentId);

  const initialSelectionKey = `${props.initialRoomId ?? ""}:${props.initialBotId ?? ""}`;
  const [prevInitialSelectionKey, setPrevInitialSelectionKey] = useState(initialSelectionKey);
  const [selected, setSelected] = useState<SelectedBotChannel | null>(() => {
    if (props.initialRoomId) return { kind: "room", roomId: props.initialRoomId };
    if (props.initialBotId) return { kind: "dm", botId: props.initialBotId };
    return null;
  });
  if (initialSelectionKey !== prevInitialSelectionKey) {
    setPrevInitialSelectionKey(initialSelectionKey);
    if (props.initialRoomId) {
      setSelected({ kind: "room", roomId: props.initialRoomId });
    } else if (props.initialBotId) {
      setSelected({ kind: "dm", botId: props.initialBotId });
    }
  }
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [dialogMode, setDialogMode] = useState<
    | { readonly kind: "bot"; readonly categoryId?: BotCategoryId }
    | { readonly kind: "room"; readonly categoryId?: BotCategoryId }
    | { readonly kind: "category" }
    | null
  >(null);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [savingCategory, setSavingCategory] = useState(false);
  const [miniProfileTarget, setMiniProfileTarget] = useState<{
    readonly botId: BotId;
    readonly anchor?: BotProfileAnchor;
  } | null>(null);
  const [profileModalState, setProfileModalState] = useState<{
    readonly botId: BotId;
    readonly initialTab?: BotProfileTab;
  } | null>(null);
  const [channelModalState, setChannelModalState] = useState<{
    readonly kind: ChannelModalKind;
    readonly roomId: BotRoomId;
  } | null>(null);

  const upsertCategory = useAtomCommand(serverEnvironment.upsertBotCategory);

  const firstBot = bots.find((b) => !b.archived) ?? null;
  const firstRoom = rooms.find((r) => !r.archived) ?? null;
  const effectiveSelected: SelectedBotChannel | null =
    selected !== null &&
    ((selected.kind === "dm" && bots.some((b) => b.id === selected.botId && !b.archived)) ||
      (selected.kind === "room" && rooms.some((r) => r.id === selected.roomId && !r.archived)))
      ? selected
      : firstBot
        ? { kind: "dm", botId: firstBot.id }
        : firstRoom
          ? { kind: "room", roomId: firstRoom.id }
          : null;

  const activeBot =
    effectiveSelected?.kind === "dm"
      ? (bots.find((b) => b.id === effectiveSelected.botId) ?? null)
      : null;
  const activeRoom =
    effectiveSelected?.kind === "room"
      ? (rooms.find((r) => r.id === effectiveSelected.roomId) ?? null)
      : null;

  const miniProfileBot = miniProfileTarget
    ? (bots.find((bot) => bot.id === miniProfileTarget.botId) ?? null)
    : null;
  const profileModalBot = profileModalState
    ? (bots.find((bot) => bot.id === profileModalState.botId) ?? null)
    : null;
  const channelModalRoom = channelModalState
    ? (rooms.find((room) => room.id === channelModalState.roomId) ?? null)
    : null;

  const openBotProfile = (botId: BotId, anchor?: BotProfileAnchor) =>
    setMiniProfileTarget(anchor ? { botId, anchor } : { botId });
  const editBotProfile = (botId: BotId, initialTab?: BotProfileTab) => {
    setMiniProfileTarget(null);
    setProfileModalState(initialTab ? { botId, initialTab } : { botId });
  };
  const messageBot = (botId: BotId) => {
    setMiniProfileTarget(null);
    setSelected({ kind: "dm", botId });
  };
  const openChannelModal = (room: { readonly id: BotRoomId }, kind: ChannelModalKind) => {
    setChannelModalState({ kind, roomId: room.id });
  };

  if (!environmentId) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Connect an environment to manage bots and channels.</T>
      </div>
    );
  }

  const handleCreateCategorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCategoryName.trim();
    if (!trimmed || savingCategory) return;
    setSavingCategory(true);
    const result = await upsertCategory({
      environmentId,
      input: {
        name: trimmed,
        position: categories.length,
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
    <div className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden">
      <BotsSidebar
        environmentId={environmentId}
        categories={categories}
        bots={bots}
        rooms={rooms}
        selected={effectiveSelected}
        onSelect={setSelected}
        onCreateBot={(categoryId) =>
          setDialogMode(categoryId ? { kind: "bot", categoryId } : { kind: "bot" })
        }
        onCreateRoom={(categoryId) =>
          setDialogMode(categoryId ? { kind: "room", categoryId } : { kind: "room" })
        }
        onCreateCategory={() => setDialogMode({ kind: "category" })}
        onOpenBotProfile={openBotProfile}
        onEditBotProfile={editBotProfile}
        onEditRoom={(room) => openChannelModal(room, "edit")}
        onAddBotsToRoom={(room) => openChannelModal(room, "add_bots")}
        onManageRoomListeners={(room) => openChannelModal(room, "listeners")}
      />

      <BotChatPane
        environmentId={environmentId}
        activeBot={activeBot}
        activeRoom={activeRoom}
        allBots={bots}
        activeThinking={activeThinking}
        threadBotMap={threadBotMap}
        threadLifetimes={threadLifetimes}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((prev) => !prev)}
        onOpenBotProfile={openBotProfile}
        onEditRoom={(room) => openChannelModal(room, "edit")}
        onAddBotsToRoom={(room) => openChannelModal(room, "add_bots")}
      />

      {inspectorOpen && (activeBot || activeRoom) ? (
        <BotRightPanel
          environmentId={environmentId}
          activeBot={activeBot}
          activeRoom={activeRoom}
          bots={bots}
          threadBotMap={threadBotMap}
          threadLifetimes={threadLifetimes}
          onOpenBotProfile={openBotProfile}
          onEditBotProfile={editBotProfile}
          onEditRoom={(room) => openChannelModal(room, "edit")}
          onAddBotsToRoom={(room) => openChannelModal(room, "add_bots")}
          onOpenChannelListeners={(room) => openChannelModal(room, "listeners")}
          onClose={() => setInspectorOpen(false)}
        />
      ) : null}

      {miniProfileBot && miniProfileTarget ? (
        <BotMiniProfileDialog
          environmentId={environmentId}
          bot={miniProfileBot}
          open
          anchor={miniProfileTarget.anchor}
          showMessageButton={activeBot?.id !== miniProfileBot.id}
          threadBotMap={threadBotMap}
          threadLifetimes={threadLifetimes}
          onOpenChange={(open) => {
            if (!open) setMiniProfileTarget(null);
          }}
          onEditProfile={editBotProfile}
          onMessageBot={messageBot}
        />
      ) : null}

      {profileModalBot && profileModalState ? (
        <BotProfileModal
          environmentId={environmentId}
          bot={profileModalBot}
          open
          initialTab={profileModalState.initialTab}
          categories={categories}
          rooms={rooms}
          threadBotMap={threadBotMap}
          threadLifetimes={threadLifetimes}
          onOpenChange={(open) => {
            if (!open) setProfileModalState(null);
          }}
          onMessageBot={(botId) => {
            setProfileModalState(null);
            messageBot(botId);
          }}
          onDeleted={(botId) => {
            setProfileModalState(null);
            if (effectiveSelected?.kind === "dm" && effectiveSelected.botId === botId) {
              setSelected(null);
            }
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "edit" ? (
        <EditChannelModal
          environmentId={environmentId}
          room={channelModalRoom}
          bots={bots}
          categories={categories}
          open
          onOpenChange={(open) => {
            if (!open) setChannelModalState(null);
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "add_bots" ? (
        <AddBotsToChannelModal
          environmentId={environmentId}
          room={channelModalRoom}
          bots={bots}
          open
          onOpenChange={(open) => {
            if (!open) setChannelModalState(null);
          }}
        />
      ) : null}

      {channelModalState && channelModalRoom && channelModalState.kind === "listeners" ? (
        <ChannelListenersModal
          environmentId={environmentId}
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
            <BotForm
              environmentId={environmentId}
              bot={null}
              categories={categories}
              defaultCategoryId={
                dialogMode?.kind === "bot" ? (dialogMode.categoryId ?? null) : null
              }
              onSaved={(created) => {
                setSelected({ kind: "dm", botId: created.id });
                setDialogMode(null);
              }}
              onCancel={() => setDialogMode(null)}
            />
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
            <RoomForm
              environmentId={environmentId}
              room={null}
              bots={bots}
              categories={categories}
              defaultCategoryId={
                dialogMode?.kind === "room" ? (dialogMode.categoryId ?? null) : null
              }
              onSaved={(created) => {
                setSelected({ kind: "room", roomId: created.id });
                setDialogMode(null);
              }}
              onCancel={() => setDialogMode(null)}
            />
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
