import {
  type Bot,
  type BotId,
  type BotListResult,
  type BotRoomId,
  type BotThreadLifetime,
  type EnvironmentId,
  type EventBusSnapshot,
  type ThreadId,
} from "@t3tools/contracts";

import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

const EMPTY_BOT_LIST: BotListResult = {
  bots: [],
  categories: [],
  rooms: [],
  threadBotMap: {},
  threadLifetimes: {},
};

const EMPTY_EVENT_BUS: EventBusSnapshot = {
  sources: [],
  listeners: [],
  upcomingEvents: [],
};

export function useEnvironmentBots(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId ? serverEnvironment.botsLive({ environmentId, input: {} }) : null,
  );
  const data = query.data ?? EMPTY_BOT_LIST;
  return {
    ...query,
    bots: data.bots ?? EMPTY_BOT_LIST.bots,
    categories: data.categories ?? EMPTY_BOT_LIST.categories,
    rooms: data.rooms ?? EMPTY_BOT_LIST.rooms,
    threadBotMap: data.threadBotMap ?? EMPTY_BOT_LIST.threadBotMap,
    threadLifetimes: data.threadLifetimes ?? EMPTY_BOT_LIST.threadLifetimes,
  };
}

export function useBotForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): {
  readonly bot: Bot | null;
  readonly lifetime: BotThreadLifetime | null;
} {
  const { bots, threadBotMap, threadLifetimes } = useEnvironmentBots(environmentId);
  if (threadId === null) return { bot: null, lifetime: null };
  const botId = threadBotMap[threadId];
  const bot = botId ? (bots.find((candidate) => candidate.id === botId) ?? null) : null;
  const lifetime = threadLifetimes[threadId] ?? null;
  return { bot, lifetime };
}

export function useBotMessages(
  environmentId: EnvironmentId | null,
  target:
    | { readonly kind: "dm"; readonly botId: BotId }
    | { readonly kind: "room"; readonly roomId: BotRoomId }
    | null,
) {
  return useEnvironmentQuery(
    environmentId && target
      ? serverEnvironment.botMessagesLive({
          environmentId,
          input: target.kind === "dm" ? { botId: target.botId } : { roomId: target.roomId },
        })
      : null,
  );
}

export function useBotInbox(environmentId: EnvironmentId | null, botId: BotId | null) {
  return useEnvironmentQuery(
    environmentId && botId
      ? serverEnvironment.botInbox({ environmentId, input: { botId, includeDigested: false } })
      : null,
  );
}

export function useEnvironmentEvents(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId ? serverEnvironment.eventsLive({ environmentId, input: {} }) : null,
  );
  const data = query.data ?? EMPTY_EVENT_BUS;
  return {
    ...query,
    sources: data.sources ?? EMPTY_EVENT_BUS.sources,
    listeners: data.listeners ?? EMPTY_EVENT_BUS.listeners,
    upcomingEvents: data.upcomingEvents ?? EMPTY_EVENT_BUS.upcomingEvents,
  };
}
