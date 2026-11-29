import type { Bot, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BotIcon, CheckIcon, ChevronDownIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "../../lib/utils";
import { useBotForThread, useEnvironmentBots } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { botAccentClasses } from "./bots.logic";

export const ComposerBotPicker = memo(function ComposerBotPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly onApplyBotModel: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const { environmentId, threadId, disabled, compact, onApplyBotModel } = props;
  const gt = useGT();
  const { bots } = useEnvironmentBots(environmentId);
  const { bot: assignedBot } = useBotForThread(environmentId, threadId);
  const [draftBotId, setDraftBotId] = useState<Bot["id"] | null>(null);
  const assignBotThread = useAtomCommand(serverEnvironment.assignBotThread);

  if (bots.length === 0) return null;

  const activeBot =
    threadId !== null
      ? assignedBot
      : draftBotId
        ? (bots.find((candidate) => candidate.id === draftBotId) ?? null)
        : null;

  const handleSelectBot = (bot: Bot | null) => {
    if (threadId !== null) {
      void assignBotThread({
        environmentId,
        input: {
          threadId,
          botId: bot?.id ?? null,
          ...(bot?.defaultThreadLifetimeMinutes != null
            ? { lifetimeMinutes: bot.defaultThreadLifetimeMinutes }
            : {}),
        },
      });
    } else {
      setDraftBotId(bot?.id ?? null);
    }
    if (bot !== null) {
      onApplyBotModel(bot.modelSelection.instanceId, bot.modelSelection.model);
    }
  };

  const accent = activeBot ? botAccentClasses(activeBot.accentColor) : null;

  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        render={
          <Button
            type="button"
            variant="ghost"
            size={compact ? "xs" : "sm"}
            aria-label={
              activeBot
                ? gt("Assigned to bot {name}", { name: activeBot.name })
                : gt("Assign to a bot")
            }
          />
        }
      >
        {activeBot ? (
          <>
            <span className={cn("size-1.5 rounded-full", accent?.dot)} />
            <span className="text-xs leading-none">{activeBot.avatarEmoji ?? "🤖"}</span>
            {!compact ? <span className="max-w-20 truncate">{activeBot.name}</span> : null}
          </>
        ) : (
          <BotIcon className="size-3.5" />
        )}
        <ChevronDownIcon className="size-3 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="start" className="min-w-48">
        <MenuItem onClick={() => handleSelectBot(null)}>
          <span className="flex flex-1 items-center justify-between gap-2 text-xs">
            <T>No bot (top-level thread)</T>
            {activeBot === null ? <CheckIcon className="size-3.5" /> : null}
          </span>
        </MenuItem>
        <MenuSeparator />
        {bots.map((bot) => {
          const botAccent = botAccentClasses(bot.accentColor);
          const isSelected = activeBot?.id === bot.id;
          return (
            <MenuItem key={bot.id} onClick={() => handleSelectBot(bot)}>
              <span className="flex flex-1 items-center justify-between gap-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className={cn("size-1.5 shrink-0 rounded-full", botAccent.dot)} />
                  <span>{bot.avatarEmoji ?? "🤖"}</span>
                  <span className="truncate font-medium">{bot.name}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                  <span className="max-w-24 truncate">{bot.modelSelection.model}</span>
                  {isSelected ? <CheckIcon className="size-3.5 text-foreground" /> : null}
                </span>
              </span>
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
});
