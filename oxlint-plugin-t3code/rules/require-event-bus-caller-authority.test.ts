import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const wsFile = createOxlintRuleHarness("t3code/require-event-bus-caller-authority", {
  filename: "apps/server/src/ws.ts",
});
const mcpFile = createOxlintRuleHarness("t3code/require-event-bus-caller-authority", {
  filename: "apps/server/src/mcp/toolkits/bot/handlers.ts",
});
const otherFile = createOxlintRuleHarness("t3code/require-event-bus-caller-authority", {
  filename: "apps/server/src/bots/EventBusService.test.ts",
});

describe("t3code/require-event-bus-caller-authority", () => {
  wsFile.valid(
    "allows Event Bus writes with explicit authority",
    `
      eventBus.emit(input, { authority: { kind: "user" } });
      eventBus.emitBatch(inputs, { authority: { kind: "user" } });
      eventBus.editEvent(input, undefined, { kind: "user" });
      eventBus.upsertListener(input, { authority: { kind: "user" } });
      eventBus.setListenerEnabled(input, { authority: { kind: "user" } });
      eventBus.deleteListener(input, { authority: { kind: "user" } });
      eventBus.upsertSource(input, { authority: { kind: "user" } });
      eventBus.setSourceEnabled(input, { authority: { kind: "user" } });
      eventBus.deleteSource(input, { authority: { kind: "user" } });
      eventBus.triggerSourceNow(input, { authority: { kind: "user" } });
      eventBus.cancelEvent(input, { authority: { kind: "user" } });
      eventBus.rotateWebhookToken(input, { authority: { kind: "user" } });
      eventBus.attachHeartbeatPreset(input, { authority: { kind: "user" } });
      eventBus.attachDreamingPreset(input, { authority: { kind: "user" } });
      eventBus.createBotSchedule(input, { authority: { kind: "user" } });
      eventBus.cancelCallerOwnedEvent({ eventId, owner, authority });
    `,
  );

  wsFile.invalid("flags eventBus.emit without origin authority in ws.ts", `eventBus.emit(input);`);

  wsFile.invalid(
    "flags eventBus.setSourceEnabled without authority in ws.ts",
    `eventBus.setSourceEnabled(input);`,
  );

  wsFile.invalid(
    "flags eventBus.cancelEvent without authority in ws.ts",
    `eventBus.cancelEvent(input);`,
  );

  wsFile.invalid(
    "flags eventBus.createBotSchedule without authority in ws.ts",
    `eventBus.createBotSchedule(input);`,
  );

  wsFile.invalid(
    "flags eventBus.rotateWebhookToken without authority in ws.ts",
    `eventBus.rotateWebhookToken(input);`,
  );

  wsFile.invalid(
    "flags system authority escalation in ws.ts",
    `eventBus.deleteListener(input, { authority: { kind: "system" } });`,
  );

  wsFile.invalid(
    "flags system authority escalation on editEvent in ws.ts",
    `eventBus.editEvent(input, undefined, { kind: "system" });`,
  );

  wsFile.invalid(
    "flags eventBus.emit with empty options object lacking authority in ws.ts",
    `eventBus.emit(input, {});`,
  );

  wsFile.invalid(
    "flags eventBus.upsertListener without authority in ws.ts",
    `eventBus.upsertListener(input);`,
  );

  wsFile.invalid(
    "flags eventBus.deleteListener without authority in ws.ts",
    `eventBus.deleteListener(input);`,
  );

  mcpFile.invalid(
    "flags eventBus.editEvent without authority in MCP handler",
    `eventBus.editEvent(input, owner);`,
  );

  mcpFile.invalid(
    "flags eventBus.cancelCallerOwnedEvent without authority property in MCP handler",
    `eventBus.cancelCallerOwnedEvent({ eventId, owner });`,
  );

  otherFile.valid("ignores test files", `eventBus.emit(input);`);
});
