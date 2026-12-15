import { useAtomValue } from "@effect/atom-react";
import type {
  Bot,
  BotCategory,
  BotId,
  BotRoom,
  EnvironmentId,
  EventListener,
  EventListenerUpsertInput,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BellIcon, CheckIcon, PlusIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentEvents } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EventListenerControlsMenu, EventListenerToggleSwitch } from "./EventListenerControlsMenu";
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
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotAvatar } from "./BotRightPanel";
import { RoomForm } from "./RoomForm";
import {
  botAccentInlineStyles,
  defaultEventPatternForSource,
  formatAutoListenerName,
  formatEventSourceDisplayName,
  formatEventSourceOptionLabel,
  unwrapBotCommandResult,
} from "./bots.logic";

export interface EditChannelModalProps {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function EditChannelModal({
  environmentId,
  room,
  bots,
  categories,
  open,
  onOpenChange,
}: EditChannelModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Edit channel</T>
          </DialogTitle>
          <DialogDescription>
            <T>Rename the channel, change its lead bot, or adjust membership.</T>
          </DialogDescription>
        </DialogHeader>
        {room ? (
          <DialogPanel>
            <RoomForm
              key={room.id}
              environmentId={environmentId}
              room={room}
              bots={bots}
              categories={categories}
              allowEnvironmentSelection={false}
              onSaved={() => onOpenChange(false)}
              onDeleted={() => onOpenChange(false)}
              onCancel={() => onOpenChange(false)}
            />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export interface AddBotsToChannelModalProps {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function AddBotsToChannelModal({
  environmentId,
  room,
  bots,
  open,
  onOpenChange,
}: AddBotsToChannelModalProps) {
  const gt = useGT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add bots to channel</T>
          </DialogTitle>
          <DialogDescription>
            {room ? gt("Pick who participates in #{channel}.", { channel: room.slug }) : null}
          </DialogDescription>
        </DialogHeader>
        {room ? (
          <DialogPanel>
            <AddBotsEditor
              key={`${room.id}:${room.leadBotId ?? ""}:${room.memberBotIds.join(",")}`}
              environmentId={environmentId}
              room={room}
              bots={bots}
              onOpenChange={onOpenChange}
            />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function AddBotsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom;
  readonly bots: ReadonlyArray<Bot>;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { environmentId, room, bots } = props;
  const gt = useGT();
  const m = useMessages();
  const baselineMemberIds: ReadonlyArray<BotId> =
    room.leadBotId && !room.memberBotIds.includes(room.leadBotId)
      ? [room.leadBotId, ...room.memberBotIds]
      : room.memberBotIds;
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<ReadonlyArray<BotId>>(baselineMemberIds);
  const [saving, setSaving] = useState(false);
  const upsertRoom = useAtomCommand(serverEnvironment.upsertBotRoom);
  const canEdit = useAtomValue(serverEnvironment.upsertBotRoom.permissionAtom(environmentId));

  const query = search.trim().toLowerCase();
  const visibleBots = bots.filter(
    (bot) =>
      !bot.archived &&
      (query.length === 0 ||
        bot.name.toLowerCase().includes(query) ||
        bot.handle.toLowerCase().includes(query)),
  );
  const byBotId = new Map(bots.map((bot) => [bot.id, bot]));
  const orderedSelection = [
    ...(room.leadBotId && selected.includes(room.leadBotId) ? [room.leadBotId] : []),
    ...selected.filter((id) => id !== room.leadBotId),
  ];
  const selectedSet = new Set(selected);
  const dirty =
    selected.length !== baselineMemberIds.length ||
    baselineMemberIds.some((botId) => !selectedSet.has(botId));

  const toggle = (botId: BotId) => {
    setSelected((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const save = async () => {
    setSaving(true);
    const result = await upsertRoom({
      environmentId,
      input: {
        id: room.id,
        slug: room.slug,
        name: room.name,
        description: room.description,
        categoryId: room.categoryId,
        projectId: room.projectId,
        leadBotId: room.leadBotId && selected.includes(room.leadBotId) ? room.leadBotId : null,
        memberBotIds: orderedSelection,
        archived: room.archived,
      },
    });
    setSaving(false);
    if (unwrapBotCommandResult(result, gt("Could not save channel members"), m) !== null) {
      toastManager.add(stackedThreadToast({ type: "success", title: gt("Channel members saved") }));
      props.onOpenChange(false);
    }
  };

  return (
    <div className="space-y-3">
      <Input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={gt("Search bots")}
      />

      {selected.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {orderedSelection.map((botId) => {
            const bot = byBotId.get(botId);
            if (!bot) return null;
            return (
              <button
                key={botId}
                type="button"
                onClick={() => toggle(botId)}
                style={botAccentInlineStyles(bot.accentColor).textStyle}
                className="flex items-center gap-1 rounded-full border border-border/70 bg-accent/60 py-0.5 pe-1.5 ps-1 text-2xs"
              >
                <span aria-hidden="true">{bot.avatarEmoji ?? "🤖"}</span>
                <span className="max-w-24 truncate">{bot.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="max-h-72 space-y-0.5 overflow-y-auto">
        {visibleBots.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            <T>No bots match that search.</T>
          </p>
        ) : (
          visibleBots.map((bot) => {
            const checked = selected.includes(bot.id);
            const isLead = room.leadBotId === bot.id;
            return (
              <button
                key={bot.id}
                type="button"
                aria-pressed={checked}
                onClick={() => toggle(bot.id)}
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-accent/50"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                    checked
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-input bg-background",
                  )}
                >
                  {checked ? <CheckIcon className="size-3" /> : null}
                </span>
                <BotAvatar bot={bot} size="sm" />
                <span className="min-w-0 flex-1">
                  <span
                    style={botAccentInlineStyles(bot.accentColor).textStyle}
                    className="flex items-center gap-1 truncate text-xs font-medium"
                  >
                    {bot.name}
                    {isLead ? (
                      <span className="text-3xs text-muted-foreground">
                        <T>Lead</T>
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    @{bot.handle}
                  </span>
                </span>
                {checked ? (
                  <span className="text-3xs text-muted-foreground">
                    <T>In channel</T>
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-3">
        <span className="text-2xs text-muted-foreground">
          <UsersIcon className="me-1 inline size-3" />
          {gt("{count} members", { count: selected.length })}
        </span>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => props.onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canEdit || saving || !dirty}
            onClick={() => void save()}
          >
            <T>Save members</T>
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface ChannelListenersModalProps {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function ChannelListenersModal({
  environmentId,
  room,
  open,
  onOpenChange,
}: ChannelListenersModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Channel listeners</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Publish from existing event sources straight into this channel as a visible message.
            </T>
          </DialogDescription>
        </DialogHeader>
        {room ? (
          <DialogPanel>
            <ChannelListenersEditor key={room.id} environmentId={environmentId} room={room} />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ChannelListenersEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly room: BotRoom;
}) {
  const { environmentId, room } = props;
  const gt = useGT();
  const m = useMessages();
  const { sources, listeners } = useEnvironmentEvents(environmentId);
  const [adding, setAdding] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [eventTypePattern, setEventTypePattern] = useState("");
  const [filterFieldPath, setFilterFieldPath] = useState("");
  const [filterEquals, setFilterEquals] = useState("");
  const [messageTemplate, setMessageTemplate] = useState("");
  const [busy, setBusy] = useState(false);

  const navigate = useNavigate();
  const upsertListener = useAtomCommand(serverEnvironment.upsertEventListener);
  const setListenerEnabled = useAtomCommand(serverEnvironment.setEventListenerEnabled);
  const deleteListener = useAtomCommand(serverEnvironment.deleteEventListener);
  const canManage = useAtomValue(
    serverEnvironment.upsertEventListener.permissionAtom(environmentId),
  );

  const roomListeners = listeners.filter(
    (listener) =>
      (listener.owner.kind === "room" && listener.owner.roomId === room.id) ||
      (listener.action.kind === "room_message" && listener.action.roomId === room.id),
  );

  // Bot-scoped sources cannot publish directly into a shared channel.
  const eligibleSources = sources.filter((source) => {
    if (source.scope.kind === "bot") return false;
    if (source.scope.kind === "channel" && source.scope.roomId !== room.id) return false;
    return true;
  });
  const selectedSource = eligibleSources.find((source) => source.id === sourceId) ?? null;
  const defaultPattern = defaultEventPatternForSource(selectedSource);
  const pattern = eventTypePattern.trim() || defaultPattern;

  const sourceName = (listener: EventListener) => {
    if (listener.sourceId === null) return gt("Any source");
    const matched = sources.find((source) => source.id === listener.sourceId);
    return matched ? formatEventSourceDisplayName(matched, m) : gt("Deleted event source");
  };

  const addListener = async () => {
    if (!selectedSource) return;
    const filters = filterFieldPath.trim()
      ? [
          {
            fieldPath: filterFieldPath.trim(),
            ...(filterEquals.trim() ? { equals: filterEquals.trim() } : {}),
          },
        ]
      : [];
    const input: EventListenerUpsertInput = {
      name: formatAutoListenerName(
        formatEventSourceDisplayName(selectedSource, m),
        `#${room.slug}`,
      ),
      owner: { kind: "room", roomId: room.id },
      scope: selectedSource.scope,
      sourceId: selectedSource.id,
      eventTypePattern: pattern,
      filters,
      action: {
        kind: "room_message",
        roomId: room.id,
        ...(messageTemplate.trim() ? { messageTemplate: messageTemplate.trim() } : {}),
      },
    };
    setBusy(true);
    const result = await upsertListener({ environmentId, input });
    setBusy(false);
    if (unwrapBotCommandResult(result, gt("Could not add listener"), m) !== null) {
      toastManager.add(stackedThreadToast({ type: "success", title: gt("Listener added") }));
      setAdding(false);
      setSourceId("");
      setEventTypePattern("");
      setFilterFieldPath("");
      setFilterEquals("");
      setMessageTemplate("");
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-2xs text-muted-foreground">
          <T>Matching events post here immediately. Event sources are managed in Settings.</T>
        </p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!canManage}
          onClick={() => setAdding((prev) => !prev)}
        >
          <PlusIcon className="mr-1 size-3" />
          <T>Add listener</T>
        </Button>
      </div>

      {adding ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
          {eligibleSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No compatible event sources yet. Create one in Settings first.</T>
            </p>
          ) : (
            <>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>
                    <T>Event source</T>
                  </Label>
                  <Select
                    value={sourceId}
                    onValueChange={(value) => {
                      if (value !== null) setSourceId(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {selectedSource
                          ? formatEventSourceOptionLabel(
                              selectedSource,
                              [],
                              [room],
                              m,
                              eligibleSources,
                            )
                          : gt("Select a source")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {eligibleSources.map((source) => (
                        <SelectItem key={source.id} value={source.id}>
                          {formatEventSourceOptionLabel(source, [], [room], m, eligibleSources)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="channel-listener-pattern">
                    <T>Event type pattern</T>
                  </Label>
                  <Input
                    id="channel-listener-pattern"
                    value={eventTypePattern}
                    onChange={(event) => setEventTypePattern(event.target.value)}
                    placeholder={defaultPattern}
                  />
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="channel-listener-filter-path">
                    <T>Payload field (optional)</T>
                  </Label>
                  <Input
                    id="channel-listener-filter-path"
                    value={filterFieldPath}
                    onChange={(event) => setFilterFieldPath(event.target.value)}
                    placeholder="body.action"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="channel-listener-filter-equals">
                    <T>Equals value</T>
                  </Label>
                  <Input
                    id="channel-listener-filter-equals"
                    value={filterEquals}
                    onChange={(event) => setFilterEquals(event.target.value)}
                    placeholder="opened"
                    disabled={!filterFieldPath.trim()}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="channel-listener-template">
                  <T>Message template (optional)</T>
                </Label>
                <Textarea
                  id="channel-listener-template"
                  rows={2}
                  value={messageTemplate}
                  onChange={(event) => setMessageTemplate(event.target.value)}
                  placeholder={gt("Deploy finished on main")}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="xs" onClick={() => setAdding(false)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!canManage || busy || !selectedSource}
                  onClick={() => void addListener()}
                >
                  <T>Create listener</T>
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {roomListeners.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border/70 px-3 py-6 text-center text-xs text-muted-foreground">
          <T>No listeners post to this channel yet.</T>
        </p>
      ) : (
        <ul className="space-y-1">
          {roomListeners.map((listener) => (
            <li
              key={listener.id}
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2"
            >
              <BellIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <p className="truncate text-xs font-medium text-foreground">{listener.name}</p>
                  {!listener.enabled ? (
                    <span className="shrink-0 rounded border border-border px-1 text-3xs text-muted-foreground">
                      <T>Paused</T>
                      {(listener.bufferedCount ?? 0) > 0 ? ` (${listener.bufferedCount})` : null}
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-2xs text-muted-foreground">
                  {sourceName(listener)} · {listener.eventTypePattern}
                  {listener.lastTriggeredAt ? (
                    <>
                      {" · "}
                      {gt("Fired {count}×", { count: listener.triggerCount })}
                    </>
                  ) : null}
                </p>
              </div>
              <EventListenerControlsMenu
                environmentId={environmentId}
                listener={listener}
                disabled={busy}
              />
              <EventListenerToggleSwitch
                listener={listener}
                variant="icon-button"
                disabled={busy || !canManage}
                onToggle={(enabled, options) => {
                  setBusy(true);
                  void setListenerEnabled({
                    environmentId,
                    input: {
                      listenerId: listener.id,
                      enabled,
                      ...(options?.discardBuffered === true ? { discardBuffered: true } : {}),
                    },
                  })
                    .then((result) =>
                      unwrapBotCommandResult(result, gt("Could not update listener"), m),
                    )
                    .finally(() => setBusy(false));
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-micro"
                aria-label={gt("Delete listener")}
                disabled={busy || !canManage}
                onClick={() => {
                  setBusy(true);
                  void deleteListener({
                    environmentId,
                    input: { listenerId: listener.id },
                  })
                    .then((result) =>
                      unwrapBotCommandResult(result, gt("Could not delete listener"), m),
                    )
                    .finally(() => setBusy(false));
                }}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Button
        type="button"
        variant="ghost-muted"
        size="xs"
        className="w-full"
        onClick={() => {
          void navigate({ to: "/settings/event-sources", search: { machine: environmentId } });
        }}
      >
        <T>Manage event sources in Settings</T>
      </Button>
    </div>
  );
}
