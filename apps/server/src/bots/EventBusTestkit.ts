import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect } from "@effect/vitest";
import type {
  EnvironmentId,
  ThreadId,
  EventListenerUpsertInput,
  EventEmitInput,
  EventSourceUpsertInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as BotDatabase from "./BotDatabase.ts";
import * as EventBusService from "./EventBusService.ts";

type ListenerOptions = Omit<
  EventListenerUpsertInput,
  "owner" | "action" | "name" | "eventTypePattern" | "scope"
>;
const user = { authority: { kind: "user" } } as const;
const asUser =
  <I, O, R>(operation: (input: I, options: O | typeof user) => R) =>
  (input: I, options: O | typeof user = user) =>
    operation(input, options);

export const userEventBus = Effect.map(EventBusService.EventBusService, (bus) => ({
  ...bus,
  emitGlobal: (
    eventType: string,
    title: string,
    options: Omit<EventEmitInput, "eventType" | "title" | "scope"> = {},
  ) => bus.emit({ eventType, title, scope: { kind: "global" }, ...options }, user),
  globalSource: (
    name: string,
    config: EventSourceUpsertInput["config"],
    options: Omit<EventSourceUpsertInput, "name" | "config" | "scope"> = {},
  ) => bus.upsertSource({ name, scope: { kind: "global" }, config, ...options }, user),
  listenForWake: (
    threadId: ThreadId,
    name: string,
    eventTypePattern: string,
    overrides: ListenerOptions & { scope?: EventListenerUpsertInput["scope"] } = {},
    options: Parameters<typeof bus.upsertListener>[1] = user,
  ) =>
    bus.upsertListener(
      {
        name,
        eventTypePattern,
        owner: { kind: "thread", threadId },
        action: { kind: "thread_wake", threadId },
        scope: { kind: "global" },
        ...overrides,
      },
      options,
    ),
  listenForSpawn: (
    name: string,
    eventTypePattern: string,
    promptTemplate: string,
    overrides: ListenerOptions = {},
  ) =>
    bus.upsertListener(
      {
        name,
        eventTypePattern,
        owner: { kind: "global" },
        action: { kind: "spawn_thread", promptTemplate },
        scope: { kind: "global" },
        ...overrides,
      },
      user,
    ),
  attachDreamingPreset: asUser(bus.attachDreamingPreset),
  attachHeartbeatPreset: asUser(bus.attachHeartbeatPreset),
  cancelEvent: asUser(bus.cancelEvent),
  createBotSchedule: asUser(bus.createBotSchedule),
  deleteListener: asUser(bus.deleteListener),
  deleteSource: asUser(bus.deleteSource),
  emit: asUser(bus.emit),
  rotateWebhookToken: asUser(bus.rotateWebhookToken),
  setListenerEnabled: asUser(bus.setListenerEnabled),
  setSourceEnabled: asUser(bus.setSourceEnabled),
  triggerSourceNow: asUser(bus.triggerSourceNow),
  upsertListener: asUser(bus.upsertListener),
  upsertSource: asUser(bus.upsertSource),
}));

export const makeEventBusTestLayer = (options?: {
  readonly linkedPeers?: ReadonlySet<EnvironmentId>;
  readonly awaitedByThread?: Map<string, Set<string>>;
  readonly failWaitDispatch?: boolean;
  readonly onGetThreadRecords?: (threadId: string) => Effect.Effect<void>;
  readonly policyDocument?: Parameters<typeof ManagedPolicy.layerTest>[0];
}) => {
  const awaitedByThread = options?.awaitedByThread ?? new Map<string, Set<string>>();
  const mockThreadManagement = Layer.mock(ThreadManagementService)({
    getThreadShell: () => Effect.succeed(null),
    getThreadRecords: Effect.fn("EventBusTestkit.getThreadRecords")(function* (threadId: string) {
      if (options?.onGetThreadRecords) {
        yield* options.onGetThreadRecords(threadId);
      }
      return {
        thread: {
          id: threadId,
          deletedAt: null,
          runtimeMode: "full-access",
          awaitedEventListenerIds: [...(awaitedByThread.get(threadId) ?? [])],
        },
      } as never;
    }),
    dispatch: (command) => {
      if (command.type === "thread.metadata.update" && command.eventListenerWait !== undefined) {
        if (options?.failWaitDispatch) {
          return Effect.fail(new Error("Simulated wait dispatch failure") as never);
        }
        const set = awaitedByThread.get(command.threadId) ?? new Set<string>();
        for (const listenerId of command.eventListenerWait.listenerIds) {
          if (command.eventListenerWait.awaited) set.add(listenerId);
          else set.delete(listenerId);
        }
        awaitedByThread.set(command.threadId, set);
      }
      return Effect.succeed({ sequence: 1 } as never);
    },
  });
  const base = EventBusService.layer.pipe(
    Layer.provideMerge(BotDatabase.layerMemory),
    Layer.provide(mockThreadManagement),
    Layer.provide(ManagedPolicy.layerTest(options?.policyDocument)),
    Layer.provide(NodeCrypto.layer),
  );
  if (options?.linkedPeers === undefined) {
    return base;
  }
  const peerLinks = Layer.mock(PeerLinks.PeerLinks)({
    get: (envId) =>
      Effect.succeed(
        options.linkedPeers!.has(envId)
          ? Option.some({ environmentId: envId, label: String(envId) } as never)
          : Option.none(),
      ),
  });
  return base.pipe(Layer.provide(peerLinks));
};

export const tokenFromWebhookUrl = (url: string | null | undefined): string => {
  expect(url).toBeTruthy();
  return decodeURIComponent((url ?? "").split("/").at(-1) ?? "");
};
