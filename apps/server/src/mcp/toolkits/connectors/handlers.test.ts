import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";

import { emailConnector } from "./handlers.ts";
import { ConnectorsToolkit } from "./tools.ts";

const thread = {
  threadId: ThreadId.make("thread-email-connector"),
  providerSessionId: "provider-session-email-connector",
  providerInstanceId: ProviderInstanceId.make("codex"),
};

it("hides compose_email from outside clients, which cannot act as a thread", () => {
  expect(emailConnector({ thread: undefined, email: true })).toMatchObject({
    enabled: false,
    tools: [],
  });
});

it("offers compose_email, read_email_draft, edit_email_draft, and read_email_draft_attachment to a thread's agent while drafts are on", () => {
  expect(emailConnector({ thread, email: true })).toMatchObject({
    enabled: true,
    tools: ["compose_email", "read_email_draft", "edit_email_draft", "read_email_draft_attachment"],
  });
  expect(emailConnector({ thread, email: false })).toMatchObject({
    enabled: false,
    tools: [],
  });
});

it("maps every ConnectorsToolkit tool in t3McpToolPresentation", () => {
  for (const name of Object.keys(ConnectorsToolkit.tools)) {
    expect(T3_MCP_TOOL_NAMES.has(name), `missing presentation for ${name}`).toBe(true);
  }
});
