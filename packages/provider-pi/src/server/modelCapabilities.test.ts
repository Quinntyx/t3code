import { assert, describe, it } from "@effect/vitest";

import { piSpeedTiers } from "./modelCapabilities.ts";

const fast = [{ id: "priority", name: "Fast" }];
const hubModels = [
  {
    url: "http://hub.test:8317/a/management.html",
    models: [{ id: "x", serviceTiers: [{ id: "flex", name: "Flex" }] }],
  },
  { url: "http://hub.test:8317/", models: [{ id: "x", serviceTiers: fast }, { id: "y" }] },
];

describe("piSpeedTiers", () => {
  it.each([
    {
      label: "the hub behind the matching path prefix",
      model: { id: "x", baseUrl: "http://hub.test:8317/a/backend-api/" },
      expected: [{ id: "flex", name: "Flex" }],
    },
    {
      label: "nothing for a separate gateway on the same host",
      model: { id: "x", baseUrl: "http://hub.test:8317/b/v1" },
      expected: [],
    },
    {
      label: "the root hub's tiers",
      model: { id: "x", baseUrl: "http://hub.test:8317/v1" },
      expected: fast,
    },
    {
      label: "nothing for a model the hub lists without tiers",
      model: { id: "y", baseUrl: "http://hub.test:8317/v1" },
      expected: [],
    },
    {
      label: "nothing for the same id on another host",
      model: { id: "x", baseUrl: "http://other.test/v1" },
      expected: [],
    },
    {
      label: "its hub's tiers when its own name none",
      model: { id: "x", baseUrl: "http://hub.test:8317/v1", serviceTiers: [{ id: " " }] },
      expected: fast,
    },
    {
      label: "the model's own tiers over its hub's",
      model: { id: "x", baseUrl: "http://hub.test:8317/v1", serviceTiers: [{ id: "ultrafast" }] },
      expected: [{ id: "ultrafast", name: "Ultrafast" }],
    },
    {
      label: "trimmed, unique ids without blanks or Standard",
      model: {
        id: "z",
        serviceTiers: [
          { id: " priority ", name: " Fast ", description: "2x" },
          { id: "priority", name: "Again" },
          { id: "  " },
          { id: "default" },
          null,
        ],
      },
      expected: [{ id: "priority", name: "Fast", description: "2x" }],
    },
  ])("offers $label", ({ model, expected }) => {
    assert.deepEqual(piSpeedTiers(model, hubModels), expected);
  });
});
