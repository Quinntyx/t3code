import type { Bot, BotId } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import { botAccentInlineStyles, type BotProfileAnchor } from "./bots.logic";

/** Shared Discord-style accent-colored clickable `@handle` mention pill for Chat and Agent Trace. */
export function renderBotMentionReference(
  ref: ChatMarkdownContextReference,
  botsByHandle: ReadonlyMap<string, Bot>,
  onOpenBotProfile?: ((botId: BotId, anchor?: BotProfileAnchor) => void) | undefined,
): ReactNode {
  if (ref.kind !== "bot-mention") return <span>{ref.label}</span>;
  const mentioned = botsByHandle.get(ref.contextId.toLowerCase());
  if (!mentioned) return <span>{ref.label}</span>;
  const accentStyle = botAccentInlineStyles(mentioned.accentColor);
  return (
    <button
      type="button"
      data-bot-profile-trigger={mentioned.id}
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        onOpenBotProfile?.(mentioned.id, { rect, preferredSide: "right" });
      }}
      style={accentStyle.mentionPillStyle}
      className={cn(
        "mx-0.5 inline-flex items-baseline rounded px-1 py-0 align-baseline font-medium transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
      )}
    >
      @{mentioned.handle}
    </button>
  );
}
