import { AutomationId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const automationId = AutomationId.make("evtauto:1");
const sourceId = "evtsrc:1";
const eventId = "evtevt:1";

const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  setAutomationEnabled: vi.fn(),
  triggerSourceNow: vi.fn(),
  editEvent: vi.fn(),
  cancelEvent: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: state.snapshot, error: null }) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const command = (kind: string) => ({ kind, permissionAtom: () => Atom.make(true) });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      eventsLive: (() => null) as never,
      setAutomationEnabled: command("setAutomationEnabled") as never,
      triggerEventSourceNow: command("triggerSourceNow") as never,
      editEvent: command("editEvent") as never,
      cancelEvent: command("cancelEvent") as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { kind?: string }) => {
    if (command.kind === "setAutomationEnabled") return state.setAutomationEnabled;
    if (command.kind === "triggerSourceNow") return state.triggerSourceNow;
    if (command.kind === "editEvent") return state.editEvent;
    return state.cancelEvent;
  }) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId },
    connectedEnvironments: [],
  })) as never,
}));
vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-12-23T12:00:00.000Z",
}));

import { AutomationInspectPanel } from "./AutomationInspectPanel";

function setup() {
  state.setAutomationEnabled.mockReset().mockResolvedValue({ _tag: "Success" });
  state.triggerSourceNow.mockReset().mockResolvedValue({ _tag: "Success" });
  state.editEvent.mockReset().mockResolvedValue({ _tag: "Success" });
  state.cancelEvent.mockReset().mockResolvedValue({ _tag: "Success" });
  state.snapshot = {
    automations: [
      {
        id: automationId,
        name: "Morning ops",
        enabled: true,
        owner: { kind: "thread", threadId },
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      },
    ],
    sources: [
      {
        id: sourceId,
        automationId,
        name: "Morning timer",
        enabled: true,
        scope: { kind: "thread", threadId },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "auto.tick" },
        defaultUrgency: 3,
        nextFireAt: "2026-12-23T12:10:00.000Z",
        lastFiredAt: null,
        fireCount: 0,
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      },
    ],
    listeners: [
      {
        id: "evtlis:1",
        automationId,
        name: "Wake thread",
        enabled: true,
        once: false,
        owner: { kind: "thread", threadId },
        scope: { kind: "thread", threadId },
        sourceId: null,
        eventTypePattern: "auto.tick",
        filters: [],
        action: { kind: "thread_wake", threadId },
        runtimeModeCeiling: "full-access",
        lastTriggeredAt: null,
        triggerCount: 0,
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      },
    ],
    upcomingEvents: [
      {
        id: eventId,
        sourceId,
        eventType: "auto.tick",
        scope: { kind: "thread", threadId },
        urgency: 3,
        title: "Morning check",
        payload: {},
        deliverAt: "2026-12-23T12:30:00.000Z",
        status: "pending",
        createdAt: "2026-12-23T12:00:00.000Z",
        deliveredAt: null,
      },
    ],
  };
}

it("lists an automation's parts and fires supported work early", async () => {
  setup();
  await using screen = await render(
    <AutomationInspectPanel automationId={automationId} environmentId={environmentId} />,
  );

  await expect.element(screen.getByRole("heading", { name: "Morning ops" })).toBeInTheDocument();
  await expect.element(screen.getByText("Morning timer")).toBeInTheDocument();
  await expect.element(screen.getByText("Wake thread")).toBeInTheDocument();
  await expect.element(screen.getByText("Morning check")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Trigger now" }));
  await vi.waitFor(() =>
    expect(state.triggerSourceNow).toHaveBeenCalledWith({
      environmentId,
      input: { sourceId },
    }),
  );

  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Pull forward" })).not.toBeDisabled(),
  );
  await userEvent.click(screen.getByRole("button", { name: "Pull forward" }));
  await vi.waitFor(() =>
    expect(state.editEvent).toHaveBeenCalledWith({
      environmentId,
      input: { eventId, pullForward: true },
    }),
  );

  await vi.waitFor(() =>
    expect(screen.getByRole("switch", { name: "Pause Morning ops" })).not.toBeDisabled(),
  );
  await userEvent.click(screen.getByRole("switch", { name: "Pause Morning ops" }));
  await vi.waitFor(() =>
    expect(state.setAutomationEnabled).toHaveBeenCalledWith({
      environmentId,
      input: { automationId, enabled: false },
    }),
  );
});
