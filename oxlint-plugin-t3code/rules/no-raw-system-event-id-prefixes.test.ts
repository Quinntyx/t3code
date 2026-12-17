import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-system-event-id-prefixes", {
  filename: "apps/server/src/bots/EventBusSources.ts",
});
const contractsFile = createOxlintRuleHarness("t3code/no-raw-system-event-id-prefixes", {
  filename: "packages/contracts/src/eventBus.ts",
});
const testFile = createOxlintRuleHarness("t3code/no-raw-system-event-id-prefixes", {
  filename: "apps/server/src/bots/EventBusService.test.ts",
});

describe("t3code/no-raw-system-event-id-prefixes", () => {
  rule.valid(
    "allows typed constructors and unrelated ID prefixes",
    `
      import { isPullRequestWatchSourceId, pullRequestWatchSourceId } from "@t3tools/contracts";
      const ok = isPullRequestWatchSourceId(id);
      const userPrefix = id.startsWith("evtsrc:");
    `,
  );

  rule.invalid(
    "flags raw evtsrc:pr_watch: string literal checks",
    `const bad = source.id.startsWith("evtsrc:pr_watch:");`,
  );

  rule.invalid(
    "flags raw template literal system source ID construction",
    `const bad = \`evtsrc:thread_watch:\${watcherId}:\${targetId}\`;`,
  );

  rule.invalid(
    "flags raw evtlis:lifetime: listener ID construction",
    `const bad = \`evtlis:lifetime:\${threadId}\`;`,
  );

  contractsFile.valid(
    "allows canonical definitions in packages/contracts/src/eventBus.ts",
    `export const PREFIX = "evtsrc:pr:";`,
  );

  testFile.valid(
    "allows explicit fixture strings in tests",
    `const id = "evtsrc:quota_refill:codex";`,
  );
});
