import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotRoom, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HashIcon,
  ListChecksIcon,
  MessageSquareIcon,
  MonitorIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useAllEnvironmentsBots, useAllEnvironmentsEvents } from "../../state/bots";
import type { EnvironmentPresentation } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotForm } from "../bots/BotForm";
import { BotProfileModal } from "../bots/BotProfileModal";
import { ChannelListenersModal, EditChannelModal } from "../bots/ChannelModals";
import { RoomForm } from "../bots/RoomForm";
import {
  botAccentInlineStyles,
  formatBotModelDisplayName,
  unwrapBotCommandResult,
} from "../bots/bots.logic";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function BotAvatar(props: { readonly bot: Bot; readonly size?: "default" | "xs" }) {
  const { bot, size = "default" } = props;
  return (
    <span
      className={
        size === "xs"
          ? "relative flex size-5 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-2xs"
          : "relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-sm"
      }
    >
      {bot.avatarImage ? (
        <img src={bot.avatarImage} alt="" className="size-full rounded-full object-cover" />
      ) : (
        <span aria-hidden="true">{bot.avatarEmoji ?? "🤖"}</span>
      )}
      <span
        aria-hidden="true"
        style={botAccentInlineStyles(bot.accentColor).dotStyle}
        className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background"
      />
    </span>
  );
}

/** Which machine owns a row, shown only once settings span more than one. */
function MachineBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const environment = props.environments.find(
    (entry) => entry.environmentId === props.environmentId,
  );
  if (!environment) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
      <MonitorIcon aria-hidden="true" className="size-3" />
      {settingsScopeEnvironmentLabel(environment, props.environments)}
    </span>
  );
}

function StatPill(props: { readonly children: React.ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
      {props.children}
    </span>
  );
}

function BotRow(props: {
  readonly bot: Bot;
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly showMachine: boolean;
  readonly listenerCount: number;
  readonly onSchedules: () => void;
  readonly onOpen: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { bot, environmentId } = props;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const providerEntry =
    providerInstanceEntriesFor(providers, settings, null).find(
      (entry) => entry.instanceId === bot.modelSelection.instanceId,
    ) ?? null;

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-start gap-2.5">
          <BotAvatar bot={bot} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{bot.name}</span>
              <span className="shrink-0 rounded-full bg-muted/60 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
                @{bot.handle}
              </span>
              {props.listenerCount > 0 ? (
                <StatPill>
                  <ListChecksIcon aria-hidden="true" className="size-3" />
                  {props.listenerCount === 1
                    ? gt("1 listener")
                    : gt("{count} listeners", { count: props.listenerCount })}
                </StatPill>
              ) : null}
              {props.showMachine ? (
                <MachineBadge environmentId={environmentId} environments={props.environments} />
              ) : null}
            </span>
            <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {providerEntry ? (
                <ProviderInstanceIcon
                  driverKind={providerEntry.driverKind}
                  displayName={providerEntry.displayName}
                  accentColor={providerEntry.accentColor}
                  acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                  acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                  size="compact"
                  iconClassName="opacity-70"
                />
              ) : null}
              <span className="truncate">
                {formatBotModelDisplayName(bot.modelSelection, providers)}
              </span>
            </span>
          </span>
        </span>
      }
      description={
        bot.description ? (
          <span className="line-clamp-2 whitespace-pre-line">{bot.description}</span>
        ) : undefined
      }
      control={
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" onClick={props.onSchedules}>
            <ListChecksIcon className="mr-1 size-3" />
            <T>Schedules</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={props.onOpen}>
            <MessageSquareIcon className="mr-1 size-3" />
            <T>Open</T>
          </Button>
          <Button
            size="icon-xs"
            variant="outline"
            onClick={props.onEdit}
            aria-label={gt("Edit {name}", { name: bot.name })}
          >
            <PencilIcon className="size-3" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={props.onDelete}
            aria-label={gt("Delete {name}", { name: bot.name })}
          >
            <Trash2Icon className="size-3 text-destructive" />
          </Button>
        </div>
      }
    />
  );
}

function ChannelRow(props: {
  readonly room: BotRoom;
  readonly bots: ReadonlyArray<Bot>;
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly showMachine: boolean;
  readonly activeListenerCount: number;
  readonly onListeners: () => void;
  readonly onEdit: () => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { room } = props;
  const members = props.bots.filter((bot) => room.memberBotIds.includes(bot.id));

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/40">
            <HashIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </span>
          <span className="truncate font-medium text-foreground">{room.slug}</span>
          {room.name && room.name !== room.slug ? (
            <span className="truncate text-xs text-muted-foreground">{room.name}</span>
          ) : null}
          {members.length > 0 ? (
            <span className="flex shrink-0 items-center gap-1">
              <span className="flex items-center -space-x-1.5">
                {members.slice(0, 3).map((member) => (
                  <BotAvatar key={member.id} bot={member} size="xs" />
                ))}
              </span>
              <span className="text-2xs text-muted-foreground">
                {members.length === 1 ? gt("1 bot") : gt("{count} bots", { count: members.length })}
              </span>
            </span>
          ) : null}
          <Badge size="sm" variant="outline">
            <ListChecksIcon aria-hidden="true" className="size-3" />
            {props.activeListenerCount === 1
              ? gt("1 listener")
              : gt("{count} listeners", { count: props.activeListenerCount })}
          </Badge>
          {props.showMachine ? (
            <MachineBadge environmentId={props.environmentId} environments={props.environments} />
          ) : null}
        </span>
      }
      description={
        room.description ? (
          <span className="line-clamp-1 whitespace-pre-line">{room.description}</span>
        ) : undefined
      }
      control={
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" onClick={props.onListeners}>
            <ListChecksIcon className="mr-1 size-3" />
            <T>Listeners</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={props.onEdit}>
            <PencilIcon className="mr-1 size-3" />
            <T>Edit</T>
          </Button>
          <Button size="xs" variant="outline" onClick={props.onOpen}>
            <ExternalLinkIcon className="mr-1 size-3" />
            <T>Open</T>
          </Button>
        </div>
      }
    />
  );
}

export function BotsSettingsPanel(target: { readonly environmentId?: EnvironmentId | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const { scope, environments, connectedEnvironments } = useSettingsScope();

  const scopedIds =
    scope.environmentIds.length > 0
      ? scope.environmentIds
      : connectedEnvironments.map((environment) => environment.environmentId);
  const environmentIds = (
    target.environmentId !== undefined ? [target.environmentId] : scopedIds
  ).filter((environmentId, index, all) => all.indexOf(environmentId) === index);

  const botEntries = useAllEnvironmentsBots(environmentIds);
  const eventEntries = useAllEnvironmentsEvents(environmentIds);
  const showMachine = environmentIds.length > 1;
  const defaultEnvironmentId = environmentIds[0] ?? null;

  // Ownership is per machine, so counts are keyed by `${environmentId}\0${id}`.
  const listenerCountByBotId = new Map<string, number>();
  const listenerCountByRoomId = new Map<string, number>();
  for (const entry of eventEntries) {
    for (const listener of entry.listeners) {
      if (!listener.enabled) continue;
      if (listener.owner.kind === "bot") {
        const key = `${entry.environmentId}\0${listener.owner.botId}`;
        listenerCountByBotId.set(key, (listenerCountByBotId.get(key) ?? 0) + 1);
      } else if (listener.owner.kind === "room") {
        const key = `${entry.environmentId}\0${listener.owner.roomId}`;
        listenerCountByRoomId.set(key, (listenerCountByRoomId.get(key) ?? 0) + 1);
      }
    }
  }
  const sourceCount = eventEntries.reduce((total, entry) => total + entry.sources.length, 0);
  const upcomingCount = eventEntries.reduce(
    (total, entry) => total + entry.upcomingEvents.length,
    0,
  );

  const [botDialog, setBotDialog] = useState<{
    readonly bot: Bot | null;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [schedulesBot, setSchedulesBot] = useState<{
    readonly bot: Bot;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [newRoomEnvironmentId, setNewRoomEnvironmentId] = useState<EnvironmentId | null>(null);
  const [editingRoom, setEditingRoom] = useState<{
    readonly room: BotRoom;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [listenersRoom, setListenersRoom] = useState<{
    readonly room: BotRoom;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    readonly bot: Bot;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot);

  const entryFor = (environmentId: EnvironmentId) =>
    botEntries.find((entry) => entry.environmentId === environmentId) ?? null;

  const confirmDelete = async () => {
    if (pendingDelete === null) return;
    const { bot, environmentId } = pendingDelete;
    setPendingDelete(null);
    const result = await deleteBot({ environmentId, input: { botId: bot.id } });
    unwrapBotCommandResult(result, gt("Could not delete bot"), m);
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("bots")}
        title={gt("Bots")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                void navigate({ to: "/bots", search: {} });
              }}
            >
              <ExternalLinkIcon className="mr-1 size-3" />
              <T>Open Bots</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={defaultEnvironmentId === null}
              onClick={() => {
                if (defaultEnvironmentId !== null)
                  setBotDialog({ bot: null, environmentId: defaultEnvironmentId });
              }}
            >
              <PlusIcon className="size-3" />
              <T>New bot</T>
            </Button>
          </div>
        }
      >
        {botEntries.some((entry) => entry.bots.length > 0) ? (
          botEntries.flatMap((entry) =>
            entry.bots.map((bot) => (
              <BotRow
                key={`${entry.environmentId}:${bot.id}`}
                bot={bot}
                environmentId={entry.environmentId}
                environments={environments}
                showMachine={showMachine}
                listenerCount={listenerCountByBotId.get(`${entry.environmentId}\0${bot.id}`) ?? 0}
                onSchedules={() => setSchedulesBot({ bot, environmentId: entry.environmentId })}
                onOpen={() => {
                  void navigate({
                    to: "/bots",
                    search: { botId: bot.id, environmentId: entry.environmentId },
                  });
                }}
                onEdit={() => setBotDialog({ bot, environmentId: entry.environmentId })}
                onDelete={() => setPendingDelete({ bot, environmentId: entry.environmentId })}
              />
            )),
          )
        ) : (
          <SettingsRow
            title={gt("No bots yet")}
            description={gt("Give an agent a name, a bio, and a model to start.")}
            control={
              <Button
                size="xs"
                disabled={defaultEnvironmentId === null}
                onClick={() => {
                  if (defaultEnvironmentId !== null)
                    setBotDialog({ bot: null, environmentId: defaultEnvironmentId });
                }}
              >
                <BotIcon className="mr-1.5 size-3.5" />
                <T>Create bot</T>
              </Button>
            }
          />
        )}
      </SettingsSection>

      <SettingsSection
        title={gt("Channels")}
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={defaultEnvironmentId === null}
            onClick={() => {
              if (defaultEnvironmentId !== null) setNewRoomEnvironmentId(defaultEnvironmentId);
            }}
          >
            <PlusIcon className="size-3" />
            <T>New channel</T>
          </Button>
        }
      >
        {botEntries.some((entry) => entry.rooms.length > 0) ? (
          botEntries.flatMap((entry) =>
            entry.rooms.map((room) => (
              <ChannelRow
                key={`${entry.environmentId}:${room.id}`}
                room={room}
                bots={entry.bots}
                environmentId={entry.environmentId}
                environments={environments}
                showMachine={showMachine}
                activeListenerCount={
                  listenerCountByRoomId.get(`${entry.environmentId}\0${room.id}`) ?? 0
                }
                onListeners={() => setListenersRoom({ room, environmentId: entry.environmentId })}
                onEdit={() => setEditingRoom({ room, environmentId: entry.environmentId })}
                onOpen={() => {
                  void navigate({
                    to: "/bots",
                    search: { roomId: room.id, environmentId: entry.environmentId },
                  });
                }}
              />
            )),
          )
        ) : (
          <SettingsRow
            title={gt("No channels yet")}
            description={gt("A channel gathers bots that share one conversation.")}
            control={
              <Button
                size="xs"
                disabled={defaultEnvironmentId === null}
                onClick={() => {
                  if (defaultEnvironmentId !== null) setNewRoomEnvironmentId(defaultEnvironmentId);
                }}
              >
                <HashIcon className="mr-1.5 size-3.5" />
                <T>Create channel</T>
              </Button>
            }
          />
        )}
      </SettingsSection>

      <SettingsSection title={gt("Automation")}>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <RadioIcon className="size-3.5 text-muted-foreground" />
              <T>Event sources</T>
            </span>
          }
          description={gt("{count} sources", { count: sourceCount })}
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({
                  to: "/settings/event-sources",
                  search: defaultEnvironmentId !== null ? { machine: defaultEnvironmentId } : {},
                });
              }}
            >
              <T>Manage</T>
              <ChevronRightIcon className="ml-1 size-3" />
            </Button>
          }
        />
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <CalendarClockIcon className="size-3.5 text-muted-foreground" />
              <T>Event queue</T>
            </span>
          }
          description={gt("{count} upcoming", { count: upcomingCount })}
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({ to: "/settings/event-queue", search: {} });
              }}
            >
              <T>Open queue</T>
              <ChevronRightIcon className="ml-1 size-3" />
            </Button>
          }
        />
      </SettingsSection>

      <Dialog
        open={botDialog !== null}
        onOpenChange={(open) => {
          if (!open) setBotDialog(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{botDialog?.bot ? <T>Edit bot</T> : <T>New bot</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              {botDialog !== null ? (
                <BotForm
                  environmentId={botDialog.environmentId}
                  bot={botDialog.bot}
                  allowEnvironmentSelection={botDialog.bot === null}
                  categories={entryFor(botDialog.environmentId)?.categories ?? []}
                  onSaved={() => setBotDialog(null)}
                  onDeleted={() => setBotDialog(null)}
                  onCancel={() => setBotDialog(null)}
                />
              ) : null}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={newRoomEnvironmentId !== null}
        onOpenChange={(open) => {
          if (!open) setNewRoomEnvironmentId(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>New channel</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              {newRoomEnvironmentId !== null ? (
                <RoomForm
                  environmentId={newRoomEnvironmentId}
                  room={null}
                  bots={entryFor(newRoomEnvironmentId)?.bots ?? []}
                  categories={entryFor(newRoomEnvironmentId)?.categories ?? []}
                  onSaved={() => setNewRoomEnvironmentId(null)}
                  onCancel={() => setNewRoomEnvironmentId(null)}
                />
              ) : null}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      {editingRoom ? (
        <EditChannelModal
          environmentId={editingRoom.environmentId}
          room={editingRoom.room}
          bots={entryFor(editingRoom.environmentId)?.bots ?? []}
          categories={entryFor(editingRoom.environmentId)?.categories ?? []}
          open
          onOpenChange={(open) => {
            if (!open) setEditingRoom(null);
          }}
        />
      ) : null}

      {schedulesBot ? (
        <BotProfileModal
          environmentId={schedulesBot.environmentId}
          bot={
            entryFor(schedulesBot.environmentId)?.bots.find(
              (item) => item.id === schedulesBot.bot.id,
            ) ?? schedulesBot.bot
          }
          open
          initialTab="listeners"
          categories={entryFor(schedulesBot.environmentId)?.categories ?? []}
          rooms={entryFor(schedulesBot.environmentId)?.rooms ?? []}
          threadLifetimes={entryFor(schedulesBot.environmentId)?.threadLifetimes ?? {}}
          onOpenChange={(open) => {
            if (!open) setSchedulesBot(null);
          }}
          onDeleted={() => setSchedulesBot(null)}
        />
      ) : null}

      {listenersRoom ? (
        <ChannelListenersModal
          environmentId={listenersRoom.environmentId}
          room={listenersRoom.room}
          open
          onOpenChange={(open) => {
            if (!open) setListenersRoom(null);
          }}
        />
      ) : null}

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              <T>Delete bot?</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                <T>This deletes the bot and its inbox. Channels it joined stay.</T>
              </p>
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="outline" onClick={() => setPendingDelete(null)}>
                  <T>Cancel</T>
                </Button>
                <Button size="sm" variant="destructive" onClick={() => void confirmDelete()}>
                  <T>Delete</T>
                </Button>
              </div>
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
