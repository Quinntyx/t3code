import { useAtomValue } from "@effect/atom-react";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentBots, useEnvironmentEvents } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { BotForm } from "../bots/BotForm";
import { botAccentClasses } from "../bots/bots.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FALSE_ATOM = Atom.make(false);

function BotAvatar({ bot }: { readonly bot: Bot }) {
  const accent = botAccentClasses(bot.accentColor);
  return (
    <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-sm">
      <span aria-hidden="true">{bot.avatarEmoji ?? "🤖"}</span>
      <span
        aria-hidden="true"
        className={cn(
          "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background",
          accent.dot,
        )}
      />
    </span>
  );
}

export function BotsSettingsPanel(target: { readonly environmentId?: EnvironmentId | undefined }) {
  const gt = useGT();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment = environment ?? connectedEnvironments[0] ?? null;
  const activeEnvironmentId = target.environmentId ?? activeEnvironment?.environmentId ?? null;
  const { bots, categories, rooms } = useEnvironmentBots(activeEnvironmentId);
  const { sources, upcomingEvents } = useEnvironmentEvents(activeEnvironmentId);

  const [editingBot, setEditingBot] = useState<{ readonly bot: Bot | null } | null>(null);

  const canManageBots = useAtomValue(
    activeEnvironmentId
      ? serverEnvironment.upsertBot.permissionAtom(activeEnvironmentId)
      : FALSE_ATOM,
  );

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
                void navigate({
                  to: "/bots",
                  search: activeEnvironmentId ? { environmentId: activeEnvironmentId } : {},
                });
              }}
            >
              <ExternalLinkIcon className="mr-1 size-3" />
              <T>Open Bots view</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!activeEnvironmentId || !canManageBots}
              onClick={() => setEditingBot({ bot: null })}
            >
              <PlusIcon className="size-3" />
              <T>New bot</T>
            </Button>
          </div>
        }
      >
        <p className="max-w-2xl px-3 pt-3 pb-2 text-xs leading-normal text-muted-foreground text-pretty sm:px-4">
          <T>
            Persistent teammates with their own memory, model, and chat. Manage what publishes
            events to them under Event sources and inspect upcoming triggers in Event queue.
          </T>
        </p>

        {bots.length === 0 ? (
          <SettingsRow
            title={gt("No bots yet")}
            description={gt(
              "Create reactive bots with persistent memory, multi-bot channels, and event-driven triggers.",
            )}
            control={
              <Button
                size="xs"
                disabled={!activeEnvironmentId || !canManageBots}
                onClick={() => setEditingBot({ bot: null })}
              >
                <BotIcon className="mr-1.5 size-3.5" />
                <T>Create bot</T>
              </Button>
            }
          />
        ) : (
          bots.map((bot) => (
            <SettingsRow
              key={bot.id}
              title={
                <span className="flex min-w-0 items-center gap-2.5">
                  <BotAvatar bot={bot} />
                  <span className="truncate">{bot.name}</span>
                  <span className="shrink-0 rounded-full bg-muted/60 px-1.5 py-0.5 text-2xs leading-none font-normal text-muted-foreground">
                    @{bot.handle}
                  </span>
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="inline-flex shrink-0 outline-none" tabIndex={0} />}
                    >
                      {bot.hasActiveHeartbeat ? (
                        <Badge size="sm" variant="success">
                          <T>Heartbeat</T>
                        </Badge>
                      ) : (
                        <Badge size="sm" variant="outline">
                          <T>Reactive</T>
                        </Badge>
                      )}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {gt("Model {model}", { model: bot.modelSelection.model })}
                    </TooltipPopup>
                  </Tooltip>
                </span>
              }
              description={bot.description || undefined}
              control={
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void navigate({
                        to: "/bots",
                        search: {
                          botId: bot.id,
                          ...(activeEnvironmentId ? { environmentId: activeEnvironmentId } : {}),
                        },
                      });
                    }}
                  >
                    <T>Open chat</T>
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="outline"
                    disabled={!canManageBots}
                    onClick={() => setEditingBot({ bot })}
                    aria-label={gt("Edit {name}", { name: bot.name })}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                </div>
              }
            />
          ))
        )}

        {rooms.length > 0 ? (
          <SettingsRow
            title={gt("Channels")}
            description={gt("{count} active rooms configured in the Bots workspace", {
              count: rooms.length,
            })}
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  void navigate({
                    to: "/bots",
                    search: activeEnvironmentId ? { environmentId: activeEnvironmentId } : {},
                  });
                }}
              >
                <T>Open channels</T>
              </Button>
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={gt("Automation & events")}>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <RadioIcon className="size-3.5 text-muted-foreground" />
              <T>Event sources</T>
            </span>
          }
          description={gt(
            "{count} sources configured across timers, webhooks, and worker threads",
            {
              count: sources.length,
            },
          )}
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({
                  to: "/settings/event-sources",
                  search: activeEnvironmentId ? { machine: activeEnvironmentId } : {},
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
          description={gt("{count} queued upcoming events and scheduled runs", {
            count: upcomingEvents.length,
          })}
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: activeEnvironmentId ? { machine: activeEnvironmentId } : {},
                });
              }}
            >
              <T>Open queue</T>
              <ChevronRightIcon className="ml-1 size-3" />
            </Button>
          }
        />
      </SettingsSection>

      <Dialog
        open={editingBot !== null}
        onOpenChange={(open) => {
          if (!open) setEditingBot(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingBot?.bot ? <T>Edit bot</T> : <T>New bot</T>}</DialogTitle>
            <DialogDescription>
              <T>Configure identity, primary/fallback models, persona, and thread defaults.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {activeEnvironmentId && editingBot !== null ? (
              <BotForm
                environmentId={activeEnvironmentId}
                bot={editingBot.bot}
                categories={categories}
                onSaved={() => setEditingBot(null)}
                onDeleted={() => setEditingBot(null)}
                onCancel={() => setEditingBot(null)}
              />
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
