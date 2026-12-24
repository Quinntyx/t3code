import { AutomationId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const automationId = AutomationId.make("evtauto:1");

const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  setAutomationEnabled: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: state.snapshot, error: null }) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      eventsLive: (() => null) as never,
      setAutomationEnabled: {
        permissionAtom: () => Atom.make(true),
      } as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.setAutomationEnabled) as never,
}));

import { ThreadEventsPanel } from "./ThreadEventsPanel";

function setup() {
  state.setAutomationEnabled.mockReset().mockResolvedValue({ _tag: "Success" });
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
        id: "evtsrc:1",
        automationId,
        name: "Morning timer",
        enabled: true,
        scope: { kind: "thread", threadId },
        config: { kind: "timer_interval", everyMs: 600_000, eventType: "auto.tick" },
        defaultUrgency: 3,
        nextFireAt: null,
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
    upcomingEvents: [],
  };
}

it("shows one row per automation with only its switch and inspect button", async () => {
  setup();
  await using screen = await render(
    <ThreadEventsPanel environmentId={environmentId} threadId={threadId} />,
  );

  await expect.element(screen.getByRole("heading", { name: "Automations" })).toBeInTheDocument();
  await expect.element(screen.getByText("Morning ops")).toBeInTheDocument();
  const row = screen.getByRole("listitem");
  await expect.element(row).toHaveTextContent("Morning ops1 sources·1 listeners");
  const inspect = screen.getByRole("button", { name: "Inspect Morning ops" });
  await expect.element(inspect).toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("Trigger now");
  expect(screen.container.textContent).not.toContain("Run now");

  await userEvent.click(screen.getByRole("switch", { name: "Pause Morning ops" }));
  await vi.waitFor(() =>
    expect(state.setAutomationEnabled).toHaveBeenCalledWith({
      environmentId,
      input: { automationId, enabled: false },
    }),
  );
});
