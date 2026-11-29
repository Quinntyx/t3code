import { useAtomValue } from "@effect/atom-react";
import {
  type Bot,
  type BotId,
  type BotListResult,
  type BotMessageId,
  type BotRoomId,
  type BotThreadLifetime,
  type EnvironmentId,
  type EventBusSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

const EMPTY_BOT_ID_ATOM = Atom.make<BotId | null>(null);
const MAX_CACHED_THREAD_BOT_ATOMS = 500;
const threadBotIdAtoms = new Map<string, Atom.Atom<BotId | null>>();

function getThreadBotIdAtom(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Atom.Atom<BotId | null> {
  const key = `${environmentId}\0${threadId}`;
  let atom = threadBotIdAtoms.get(key);
  if (atom !== undefined) {
    // Refresh insertion order for simple LRU eviction.
    threadBotIdAtoms.delete(key);
    threadBotIdAtoms.set(key, atom);
    return atom;
  }
  const listAtom = serverEnvironment.botsLive({ environmentId, input: {} });
  atom = Atom.make((get) => {
    const data = AsyncResult.getOrElse(get(listAtom), () => null);
    return data?.threadBotMap[threadId] ?? null;
  });
  if (threadBotIdAtoms.size >= MAX_CACHED_THREAD_BOT_ATOMS) {
    const oldestKey = threadBotIdAtoms.keys().next().value;
    if (oldestKey !== undefined) threadBotIdAtoms.delete(oldestKey);
  }
  threadBotIdAtoms.set(key, atom);
  return atom;
}

/** Subscribes ONLY to whether a specific thread is assigned to a bot, keeping unassigned sidebar rows stable. */
export function useThreadBotId(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): BotId | null {
  return useAtomValue(
    environmentId !== null && threadId !== null
      ? getThreadBotIdAtom(environmentId, threadId)
      : EMPTY_BOT_ID_ATOM,
  );
}

const EMPTY_BOT_LIST: BotListResult = {
  bots: [],
  categories: [],
  rooms: [],
  threadBotMap: {},
  threadLifetimes: {},
  activeThinking: [],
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
    activeThinking: data.activeThinking ?? EMPTY_BOT_LIST.activeThinking ?? [],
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

/** One-shot hydration for specific bot messages by ID (e.g. older Agent Trace bubbles beyond the latest chat page). */
export function useHydratedBotMessages(
  environmentId: EnvironmentId | null,
  botId: BotId | null,
  includeMessageIds: ReadonlyArray<BotMessageId>,
) {
  return useEnvironmentQuery(
    environmentId && botId && includeMessageIds.length > 0
      ? serverEnvironment.botMessagesList({
          environmentId,
          input: { botId, limit: 1, includeMessageIds },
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
