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
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { unwrapBotCommandResult } from "./bots.logic";

const UNSET_VALUE = "__none__";

export interface RoomFormProps {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly defaultCategoryId?: BotCategoryId | null;
  readonly onSaved?: (room: BotRoom) => void;
  readonly onDeleted?: (roomId: BotRoom["id"]) => void;
  readonly onCancel?: () => void;
}

export function RoomForm({
  environmentId,
  room,
  bots,
  categories,
  defaultCategoryId,
  onSaved,
  onDeleted,
  onCancel,
}: RoomFormProps) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [name, setName] = useState(room?.name ?? "");
  const [slug, setSlug] = useState(room?.slug ?? "");
  const [description, setDescription] = useState(room?.description ?? "");
  const [categoryId, setCategoryId] = useState<string>(
    room?.categoryId ??
      defaultCategoryId ??
      categories.find((c) => c.id === "cat:channels")?.id ??
      categories[0]?.id ??
      "",
  );
  const [projectId, setProjectId] = useState<string>(room?.projectId ?? UNSET_VALUE);
  const [leadBotId, setLeadBotId] = useState<string>(room?.leadBotId ?? UNSET_VALUE);
  const [memberBotIds, setMemberBotIds] = useState<ReadonlyArray<BotId>>(
    room?.memberBotIds ?? bots.map((b) => b.id),
  );
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const upsertRoom = useAtomCommand(serverEnvironment.upsertBotRoom);
  const deleteRoom = useAtomCommand(serverEnvironment.deleteBotRoom);
  const canSaveRoom = useAtomValue(serverEnvironment.upsertBotRoom.permissionAtom(environmentId));
  const canDeleteRoom = useAtomValue(serverEnvironment.deleteBotRoom.permissionAtom(environmentId));

  const toggleMember = (botId: BotId) => {
    setMemberBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;

    const normalizedSlug = slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");

    setSaving(true);
    const result = await upsertRoom({
      environmentId,
      input: {
        ...(room ? { id: room.id } : {}),
        name: trimmedName,
        ...(normalizedSlug ? { slug: normalizedSlug } : {}),
        description: description.trim(),
        categoryId: categoryId ? (categoryId as BotCategoryId) : null,
        projectId: projectId === UNSET_VALUE ? null : (projectId as ProjectId),
        leadBotId: leadBotId === UNSET_VALUE ? null : (leadBotId as BotId),
        memberBotIds: [...memberBotIds],
      },
    });
    const value = unwrapBotCommandResult(result, gt("Could not save channel"), m);
    if (value !== null) {
      onSaved?.(value.room);
    }
    setSaving(false);
  };

  const handleDelete = async () => {
    if (!room) return;
    setSaving(true);
    const result = await deleteRoom({ environmentId, input: { roomId: room.id } });
    if (unwrapBotCommandResult(result, gt("Could not delete channel"), m) !== null) {
      onDeleted?.(room.id);
    }
    setSaving(false);
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="room-name">
            <T>Channel name</T>
          </Label>
          <Input
            id="room-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={gt("ai-stuff")}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="room-slug">
            <T>Slug (#handle)</T>
          </Label>
          <Input
            id="room-slug"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder={gt("ai-stuff")}
          />
        </div>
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
            value={categoryId}
            onValueChange={(value) => {
              if (value !== null) setCategoryId(value);
            }}
          >
            <SelectTrigger>
              <SelectValue>
                {categories.find((cat) => cat.id === categoryId)?.name ?? ""}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {categories.map((cat) => (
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
                  const lead = bots.find((b) => b.id === leadBotId);
                  return lead ? `${lead.avatarEmoji ?? "🤖"} ${lead.name} (@${lead.handle})` : "";
                })()
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={UNSET_VALUE}>
              <T>None (wake only @mentioned bots)</T>
            </SelectItem>
            {bots.map((bot) => (
              <SelectItem key={bot.id} value={bot.id}>
                {bot.avatarEmoji ?? "🤖"} {bot.name} (@{bot.handle})
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>

      {bots.length > 0 ? (
        <div className="space-y-1.5">
          <Label>
            <T>Bots in this channel</T>
          </Label>
          <div className="grid gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-2.5 sm:grid-cols-2">
            {bots.map((bot) => {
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
          <Button type="submit" size="sm" disabled={saving || !canSaveRoom || !name.trim()}>
            {room ? <T>Save channel</T> : <T>Create channel</T>}
          </Button>
        </div>
      </div>
    </form>
  );
}
