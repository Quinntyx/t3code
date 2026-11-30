import { createFileRoute } from "@tanstack/react-router";
import { BotId, BotRoomId, EnvironmentId } from "@t3tools/contracts";

import { BotsPage } from "../components/bots/BotsPage";

function BotsRoute() {
  const search = Route.useSearch();
  return (
    <BotsPage
      {...(search.botId ? { initialBotId: search.botId } : {})}
      {...(search.roomId ? { initialRoomId: search.roomId } : {})}
      {...(search.environmentId ? { initialEnvironmentId: search.environmentId } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.botId === "string" && raw.botId.trim() ? { botId: BotId.make(raw.botId) } : {}),
    ...(typeof raw.roomId === "string" && raw.roomId.trim()
      ? { roomId: BotRoomId.make(raw.roomId) }
      : {}),
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
  }),
  component: BotsRoute,
});
