import "~/index.css";
import { EventListenerId, ThreadId, type EventListener } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { EventListenerToggleSwitch } from "./EventListenerControlsMenu";

function makeListener(overrides: Partial<EventListener> = {}): EventListener {
  return {
    id: EventListenerId.make("evtlis:test-1"),
    name: "Deploy watcher",
    enabled: false,
    once: false,
    owner: { kind: "thread", threadId: ThreadId.make("thread:ui-1") },
    scope: { kind: "global" },
    sourceId: null,
    eventTypePattern: "deploy.*",
    minUrgency: 1,
    filters: [],
    action: { kind: "thread_wake", threadId: ThreadId.make("thread:ui-1") },
    runtimeModeCeiling: "full-access",
    lastTriggeredAt: null,
    triggerCount: 0,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    bufferedCount: 0,
    ...overrides,
  };
}

describe("EventListenerToggleSwitch", () => {
  it("prompts to deliver or discard buffered events when resuming a paused listener", async () => {
    const onToggle = vi.fn();
    await using screen = await render(
      <EventListenerToggleSwitch
        listener={makeListener({ enabled: false, bufferedCount: 3 })}
        onToggle={onToggle}
      />,
      // Standalone control test; no router navigation involved.
      { router: false },
    );

    await userEvent.click(screen.getByRole("switch"));
    await expect.element(screen.getByText("Resume listener")).toBeVisible();
    await expect
      .element(screen.getByText("3 buffered events are waiting. Deliver them now or discard them?"))
      .toBeVisible();
    expect(onToggle).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Discard backlog" }));
    expect(onToggle).toHaveBeenCalledWith(true, { discardBuffered: true });
  });

  it("delivers buffered events when Deliver backlog is selected and disables cleanly for read-only callers", async () => {
    const onToggle = vi.fn();
    await using screen = await render(
      <EventListenerToggleSwitch
        listener={makeListener({ enabled: false, bufferedCount: 2 })}
        variant="icon-button"
        onToggle={onToggle}
      />,
      // Standalone control test; no router navigation involved.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Resume Deploy watcher" }));
    await userEvent.click(screen.getByRole("button", { name: "Deliver backlog" }));
    expect(onToggle).toHaveBeenCalledWith(true, { discardBuffered: false });

    await screen.rerender(
      <EventListenerToggleSwitch
        listener={makeListener({ enabled: true, bufferedCount: 0 })}
        variant="icon-button"
        disabled
        onToggle={onToggle}
      />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Pause Deploy watcher" }))
      .toBeDisabled();
  });
});
