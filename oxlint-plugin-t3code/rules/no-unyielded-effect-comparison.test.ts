import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unyielded-effect-comparison", {
  filename: "apps/server/src/bots/EventBusListeners.ts",
});

describe("t3code/no-unyielded-effect-comparison", () => {
  rule.valid(
    "allows comparing yielded Effect codec results",
    `
      function* run() {
        const a = yield* encodeFilters(x);
        const b = yield* encodeFilters(y);
        return a !== b;
      }
    `,
  );

  rule.invalid(
    "flags comparing unyielded encodeFilters bindings",
    `
      function* run() {
        const a = encodeFilters(x);
        const b = encodeFilters(y);
        return a !== b;
      }
    `,
  );

  rule.invalid(
    "flags inline comparison of unyielded encodeAction calls",
    `
      const changed = encodeAction(a) !== encodeAction(b);
    `,
  );

  rule.invalid(
    "flags comparing unyielded Schema.encodeUnknownEffect calls",
    `
      const a = Schema.encodeUnknownEffect(MySchema)(x);
      const b = Schema.encodeUnknownEffect(MySchema)(y);
      const same = a === b;
    `,
  );
});
