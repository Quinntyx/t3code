import { useAtomValue } from "@effect/atom-react";
import {
  type Bot,
  type BotCategory,
  type BotId,
  type BotListResult,
  type BotMessageId,
  type BotRoom,
  type BotRoomId,
  type BotThreadLifetime,
  type EnvironmentId,
  type EventBusSnapshot,
  type EventListener,
  type EventSource,
  type StreamEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

const EMPTY_BOT_ID_ATOM = Atom.make<BotId | null>(null);
const MAX_CACHED_THREAD_BOT_ATOMS = 500;
const threadBotIdAtoms = new Map<string, Atom.Atom<BotId | null>>();

const allEnvironmentsBotsAtom = environmentAtomList("web-all-environments-bots", (environmentId) =>
  serverEnvironment.botsLive({ environmentId, input: {} }),
);

const allEnvironmentsEventsAtom = environmentAtomList(
  "web-all-environments-events",
  (environmentId) => serverEnvironment.eventsLive({ environmentId, input: {} }),
);

const LAST_THREAD_ROUTE_STORAGE_KEY = "t3code:bots:last-thread-route";

export interface RememberedThreadRoute {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

let lastVisitedThreadRouteMemory: RememberedThreadRoute | null = null;

export function rememberLastVisitedThreadRoute(route: RememberedThreadRoute): void {
  lastVisitedThreadRouteMemory = route;
  try {
    if (typeof window !== "undefined") {
      window.sessionStorage.setItem(LAST_THREAD_ROUTE_STORAGE_KEY, JSON.stringify(route));
    }
  } catch {
    // Ignore storage errors in private/restricted browser contexts.
  }
}

export function readLastVisitedThreadRoute(): RememberedThreadRoute | null {
  if (lastVisitedThreadRouteMemory !== null) return lastVisitedThreadRouteMemory;
  try {
    if (typeof window !== "undefined") {
      const raw = window.sessionStorage.getItem(LAST_THREAD_ROUTE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RememberedThreadRoute>;
        if (typeof parsed.environmentId === "string" && typeof parsed.threadId === "string") {
          lastVisitedThreadRouteMemory = {
            environmentId: parsed.environmentId as EnvironmentId,
            threadId: parsed.threadId as ThreadId,
          };
          return lastVisitedThreadRouteMemory;
        }
      }
    }
  } catch {
    // Ignore parse/storage errors.
  }
  return null;
}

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
    if (!data) return null;
    const match = resolveThreadAssignments(data).find(
      (assignment) =>
        assignment.threadId === threadId &&
        (assignment.environmentId == null || assignment.environmentId === environmentId),
    );
    return match?.botId ?? null;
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
    threadAssignments: resolveThreadAssignments(data),
    activeThinking: data.activeThinking ?? EMPTY_BOT_LIST.activeThinking ?? [],
  };
}

function resolveThreadAssignments(data: BotListResult): ReadonlyArray<BotThreadLifetime> {
  return data.threadAssignments ?? Object.values(data.threadLifetimes);
}

export interface EnvironmentBotsEntry {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly categories: ReadonlyArray<BotCategory>;
  readonly rooms: ReadonlyArray<BotRoom>;
  readonly threadBotMap: Readonly<Record<string, BotId>>;
  readonly threadLifetimes: Readonly<Record<string, BotThreadLifetime>>;
  readonly threadAssignments: ReadonlyArray<BotThreadLifetime>;
  readonly activeThinking: ReadonlyArray<{
    readonly botId: BotId;
    readonly roomId: BotRoomId | null;
  }>;
  readonly isInitialLoading: boolean;
}

export function useAllEnvironmentsBots(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentBotsEntry> {
  const results = useAtomValue(allEnvironmentsBotsAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => {
    const result = results[index];
    const data = result ? AsyncResult.getOrElse(result, () => null) : null;
    const isInitialLoading = result ? AsyncResult.isInitial(result) : false;
    return {
      environmentId,
      bots: data?.bots ?? EMPTY_BOT_LIST.bots,
      categories: data?.categories ?? EMPTY_BOT_LIST.categories,
      rooms: data?.rooms ?? EMPTY_BOT_LIST.rooms,
      threadBotMap: data?.threadBotMap ?? EMPTY_BOT_LIST.threadBotMap,
      threadLifetimes: data?.threadLifetimes ?? EMPTY_BOT_LIST.threadLifetimes,
      threadAssignments: data ? resolveThreadAssignments(data) : [],
      activeThinking: data?.activeThinking ?? EMPTY_BOT_LIST.activeThinking ?? [],
      isInitialLoading,
    };
  });
}

export interface EnvironmentEventsEntry {
  readonly environmentId: EnvironmentId;
  readonly sources: ReadonlyArray<EventSource>;
  readonly listeners: ReadonlyArray<EventListener>;
  readonly upcomingEvents: ReadonlyArray<StreamEvent>;
  readonly recentEvents: ReadonlyArray<StreamEvent>;
  readonly serverTimeZone?: string | undefined;
  readonly isInitialLoading: boolean;
}

export function useAllEnvironmentsEvents(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentEventsEntry> {
  const results = useAtomValue(allEnvironmentsEventsAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => {
    const result = results[index];
    const data = result ? AsyncResult.getOrElse(result, () => null) : null;
    const isInitialLoading = result ? AsyncResult.isInitial(result) : false;
    return {
      environmentId,
      sources: data?.sources ?? EMPTY_EVENT_BUS.sources,
      listeners: data?.listeners ?? EMPTY_EVENT_BUS.listeners,
      upcomingEvents: data?.upcomingEvents ?? EMPTY_EVENT_BUS.upcomingEvents,
      recentEvents: data?.recentEvents ?? [],
      ...(data?.serverTimeZone !== undefined ? { serverTimeZone: data.serverTimeZone } : {}),
      isInitialLoading,
    };
  });
}

export function useBotForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): {
  readonly bot: Bot | null;
  readonly lifetime: BotThreadLifetime | null;
} {
  const { bots, threadAssignments } = useEnvironmentBots(environmentId);
  if (threadId === null || environmentId === null) return { bot: null, lifetime: null };
  const lifetime =
    threadAssignments.find(
      (assignment) =>
        assignment.threadId === threadId &&
        (assignment.environmentId == null || assignment.environmentId === environmentId),
    ) ?? null;
  const bot = lifetime ? (bots.find((candidate) => candidate.id === lifetime.botId) ?? null) : null;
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
    recentEvents: data.recentEvents ?? [],
    ...(data.serverTimeZone !== undefined ? { serverTimeZone: data.serverTimeZone } : {}),
  };
}
