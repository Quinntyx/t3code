import { useAtomValue } from "@effect/atom-react";
import type { Bot, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, CheckIcon, ChevronDownIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "../../lib/utils";
import { useBotForThread, useEnvironmentBots } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { botAccentClasses, unwrapBotCommandResult } from "./bots.logic";

export const ComposerBotPicker = memo(function ComposerBotPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly onApplyBotModel: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const { environmentId, threadId, disabled, compact, onApplyBotModel } = props;
  const gt = useGT();
  const m = useMessages();
  const { bots } = useEnvironmentBots(environmentId);
  const { bot: assignedBot } = useBotForThread(environmentId, threadId);
  const assignBotThread = useAtomCommand(serverEnvironment.assignBotThread);
  const canAssign = useAtomValue(serverEnvironment.assignBotThread.permissionAtom(environmentId));

  if (threadId === null || bots.length === 0) return null;

  const activeBot = assignedBot;

  const handleSelectBot = async (bot: Bot | null) => {
    const result = await assignBotThread({
      environmentId,
      input: {
        threadId,
        botId: bot?.id ?? null,
        ...(bot?.defaultThreadLifetimeMinutes != null
          ? { lifetimeMinutes: bot.defaultThreadLifetimeMinutes }
          : {}),
      },
    });
    const assigned = unwrapBotCommandResult(result, gt("Could not save bot"), m);
    if (assigned !== null && bot !== null) {
      onApplyBotModel(bot.modelSelection.instanceId, bot.modelSelection.model);
    }
  };

  const accent = activeBot ? botAccentClasses(activeBot.accentColor) : null;

  return (
    <Menu>
      <MenuTrigger
        disabled={disabled || !canAssign}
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
        <MenuItem onClick={() => void handleSelectBot(null)}>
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
            <MenuItem key={bot.id} onClick={() => void handleSelectBot(bot)}>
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
