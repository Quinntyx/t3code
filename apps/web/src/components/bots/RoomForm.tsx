import { useAtomValue } from "@effect/atom-react";
import {
  type Bot,
  type BotCategory,
  type BotCategoryId,
  type BotId,
  type BotRoom,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironmentBots } from "../../state/bots";
import {
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useEnvironments,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { sanitizeChannelSlugInput, unwrapBotCommandResult } from "./bots.logic";

const UNSET_VALUE = "__none__";

export interface RoomFormProps {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly defaultCategoryId?: BotCategoryId | null;
  /** Creating a channel lets the user pick which connected machine hosts it. */
  readonly allowEnvironmentSelection?: boolean | undefined;
  readonly onSaved?: (room: BotRoom, environmentId?: EnvironmentId) => void;
  readonly onDeleted?: (roomId: BotRoom["id"]) => void;
  readonly onCancel?: () => void;
}

export function RoomForm({
  environmentId,
  room,
  bots,
  categories,
  defaultCategoryId,
  allowEnvironmentSelection = true,
  onSaved,
  onDeleted,
  onCancel,
}: RoomFormProps) {
  const gt = useGT();
  const m = useMessages();

  const [targetEnvironmentId, setTargetEnvironmentId] = useState<EnvironmentId>(environmentId);
  const hostsAnotherEnvironment = targetEnvironmentId !== environmentId;
  const otherEnvironment = useEnvironmentBots(hostsAnotherEnvironment ? targetEnvironmentId : null);
  const availableBots = hostsAnotherEnvironment ? otherEnvironment.bots : bots;
  const availableCategories = hostsAnotherEnvironment ? otherEnvironment.categories : categories;

  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const machineById = useEnvironmentMachines();
  const connectedEnvironments = environments
    .filter((environment) => connectedIds.includes(environment.environmentId))
    .slice()
    .sort((a, b) =>
      a.environmentId === environmentId ? -1 : b.environmentId === environmentId ? 1 : 0,
    );
  const showEnvironmentPicker =
    room === null && allowEnvironmentSelection && connectedEnvironments.length > 1;
  const targetEnvironment = environments.find(
    (environment) => environment.environmentId === targetEnvironmentId,
  );

  const projects = useProjects().filter((project) => project.environmentId === targetEnvironmentId);
  const [name, setName] = useState(room ? sanitizeChannelSlugInput(room.slug || room.name) : "");
  const [description, setDescription] = useState(room?.description ?? "");
  const [categoryId, setCategoryId] = useState<string>(room?.categoryId ?? defaultCategoryId ?? "");
  const [projectId, setProjectId] = useState<string>(room?.projectId ?? UNSET_VALUE);
  const [leadBotId, setLeadBotId] = useState<string>(room?.leadBotId ?? UNSET_VALUE);
  const [memberBotIds, setMemberBotIds] = useState<ReadonlyArray<BotId>>(
    room?.memberBotIds ?? bots.map((b) => b.id),
  );
  const [userTouchedMembers, setUserTouchedMembers] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Bot, category, and project ids only exist on the machine that owns them: switching machines
  // starts the channel from that machine's own entities instead of Machine A's.
  const [appliedEnvironmentId, setAppliedEnvironmentId] = useState<EnvironmentId>(environmentId);
  if (targetEnvironmentId !== appliedEnvironmentId) {
    setAppliedEnvironmentId(targetEnvironmentId);
    setMemberBotIds(availableBots.map((bot) => bot.id));
    setUserTouchedMembers(false);
    setLeadBotId(UNSET_VALUE);
    setProjectId(UNSET_VALUE);
    setCategoryId("");
  }
  // A machine's bots arrive after the switch; adopt them until the user picks members by hand.
  if (
    room === null &&
    !userTouchedMembers &&
    memberBotIds.length === 0 &&
    availableBots.length > 0
  ) {
    setMemberBotIds(availableBots.map((bot) => bot.id));
  }

  const upsertRoom = useAtomCommand(serverEnvironment.upsertBotRoom);
  const deleteRoom = useAtomCommand(serverEnvironment.deleteBotRoom);
  const canSaveRoom = useAtomValue(
    serverEnvironment.upsertBotRoom.permissionAtom(targetEnvironmentId),
  );
  const canDeleteRoom = useAtomValue(
    serverEnvironment.deleteBotRoom.permissionAtom(targetEnvironmentId),
  );

  const toggleMember = (botId: BotId) => {
    setUserTouchedMembers(true);
    setMemberBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const channelName = sanitizeChannelSlugInput(name.trim()).replace(/[-_]+$/, "");
    if (!channelName) return;

    const categoryExists = availableCategories.some((category) => category.id === categoryId);
    const leadExists = availableBots.some((bot) => bot.id === leadBotId);
    const availableBotIds = new Set(availableBots.map((bot) => bot.id));

    setSaving(true);
    const result = await upsertRoom({
      environmentId: targetEnvironmentId,
      input: {
        ...(room ? { id: room.id } : {}),
        name: channelName,
        slug: channelName,
        description: description.trim(),
        categoryId: categoryExists ? (categoryId as BotCategoryId) : null,
        projectId: projectId === UNSET_VALUE ? null : (projectId as ProjectId),
        leadBotId: !leadExists ? null : leadBotId === UNSET_VALUE ? null : (leadBotId as BotId),
        memberBotIds: memberBotIds.filter((botId) => availableBotIds.has(botId)),
      },
    });
    const value = unwrapBotCommandResult(result, gt("Could not save channel"), m);
    if (value !== null) {
      onSaved?.(value.room, targetEnvironmentId);
    }
    setSaving(false);
  };

  const handleDelete = async () => {
    if (!room) return;
    setSaving(true);
    const result = await deleteRoom({
      environmentId: targetEnvironmentId,
      input: { roomId: room.id },
    });
    if (unwrapBotCommandResult(result, gt("Could not delete channel"), m) !== null) {
      onDeleted?.(room.id);
    }
    setSaving(false);
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      {showEnvironmentPicker ? (
        <div className="space-y-1.5">
          <Label>
            <T>Machine</T>
          </Label>
          <Select
            value={targetEnvironmentId}
            onValueChange={(value) => {
              if (value !== null) setTargetEnvironmentId(value as EnvironmentId);
            }}
          >
            <SelectTrigger>
              <SelectValue>{targetEnvironment?.label ?? ""}</SelectValue>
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
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="room-name">
          <T>Channel name</T>
        </Label>
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className="text-sm font-medium text-muted-foreground">
            #
          </span>
          <Input
            id="room-name"
            value={name}
            onChange={(e) => setName(sanitizeChannelSlugInput(e.target.value))}
            placeholder={gt("ai-stuff")}
            autoComplete="off"
            required
          />
        </div>
        <p className="text-2xs text-muted-foreground">
          <T>Lowercase letters, numbers, and dashes. Spaces become dashes.</T>
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="room-description">
          <T>Topic</T>
        </Label>
        <Input
          id="room-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={gt("Shared room for planning and bot collaboration")}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label>
            <T>Category</T>
          </Label>
          <Select
            value={categoryId === "" ? UNSET_VALUE : categoryId}
            onValueChange={(value) => {
              if (value !== null) setCategoryId(value === UNSET_VALUE ? "" : value);
            }}
          >
            <SelectTrigger>
              <SelectValue>
                {availableCategories.find((cat) => cat.id === categoryId)?.name ??
                  gt("No category")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET_VALUE}>
                <T>No category</T>
              </SelectItem>
              {availableCategories.map((cat) => (
                <SelectItem key={cat.id} value={cat.id}>
                  {cat.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label>
            <T>Bound project (optional)</T>
          </Label>
          <Select
            value={projectId}
            onValueChange={(value) => {
              if (value !== null) setProjectId(value);
            }}
          >
            <SelectTrigger>
              <SelectValue>
                {projectId === UNSET_VALUE ? (
                  <T>Any project (unbound)</T>
                ) : (
                  (projects.find((project) => project.id === projectId)?.title ?? "")
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET_VALUE}>
                <T>Any project (unbound)</T>
              </SelectItem>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label>
          <T>Default responder when nobody is @mentioned (optional)</T>
        </Label>
        <Select
          value={leadBotId}
          onValueChange={(value) => {
            if (value !== null) setLeadBotId(value);
          }}
        >
          <SelectTrigger>
            <SelectValue>
              {leadBotId === UNSET_VALUE ? (
                <T>None (wake only @mentioned bots)</T>
              ) : (
                (() => {
                  const lead = availableBots.find((b) => b.id === leadBotId);
                  return lead ? `${lead.avatarEmoji ?? "🤖"} ${lead.name} (@${lead.handle})` : "";
                })()
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={UNSET_VALUE}>
              <T>None (wake only @mentioned bots)</T>
            </SelectItem>
            {availableBots.map((bot) => (
              <SelectItem key={bot.id} value={bot.id}>
                {bot.avatarEmoji ?? "🤖"} {bot.name} (@{bot.handle})
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>

      {availableBots.length > 0 ? (
        <div className="space-y-1.5">
          <Label>
            <T>Bots in this channel</T>
          </Label>
          <div className="grid gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-2.5 sm:grid-cols-2">
            {availableBots.map((bot) => {
              const checked = memberBotIds.includes(bot.id);
              return (
                <label
                  key={bot.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/50"
                >
                  <Checkbox checked={checked} onCheckedChange={() => toggleMember(bot.id)} />
                  <span>{bot.avatarEmoji ?? "🤖"}</span>
                  <span className="truncate font-medium">{bot.name}</span>
                  <span className="text-2xs text-muted-foreground">@{bot.handle}</span>
                </label>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <div>
          {room ? (
            confirmDelete ? (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={saving || !canDeleteRoom}
                  onClick={() => void handleDelete()}
                >
                  <T>Confirm delete</T>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  <T>Cancel</T>
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!canDeleteRoom}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2Icon className="mr-1.5 size-3.5" />
                <T>Delete channel</T>
              </Button>
            )
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              <T>Cancel</T>
            </Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            disabled={saving || !canSaveRoom || !sanitizeChannelSlugInput(name.trim())}
          >
            {room ? <T>Save channel</T> : <T>Create channel</T>}
          </Button>
        </div>
      </div>
    </form>
  );
}
