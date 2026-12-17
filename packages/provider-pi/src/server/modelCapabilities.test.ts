import { assert, describe, it } from "@effect/vitest";

import { ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { hubEndpoints } from "./discoverExtensionSource.ts";
import { piDispatchModel, piModelCapabilities, piSpeedTiers } from "./modelCapabilities.ts";

const fast = [{ id: "priority", name: "Fast" }];
const hubModels = [
  {
    url: "http://hub.test:8317/a/management.html",
    models: [{ id: "x", serviceTiers: [{ id: "flex", name: "Flex" }] }],
  },
  { url: "http://hub.test:8317/", models: [{ id: "x", serviceTiers: fast }, { id: "y" }] },
];

describe("piDispatchModel", () => {
  const base = { provider: "hub", id: "x", baseUrl: "https://example.org/v1" };
  const sibling = { ...base, id: "x:fast" };
  const selection = createModelSelection(ProviderInstanceId.make("pi"), "hub/x", [
    { id: "fastMode", value: true },
  ]);
  it.each([
    { label: "no inventory", models: null },
    { label: "missing base", models: [sibling] },
    { label: "missing endpoint", models: [base, { ...sibling, baseUrl: undefined }] },
    { label: "tiered sibling", models: [base, { ...sibling, serviceTiers: fast }] },
  ])("keeps the base for a saved Fast choice with $label", ({ models }) => {
    assert.equal(piDispatchModel(selection, models, { hubs: new Map() }), "hub/x");
  });
});

describe("piSpeedTiers", () => {
  it("does not borrow tiers across ambiguous nested API mounts", () => {
    const url = "http://hub.test:8317/a/v1";
    const nested = { url, models: [{ id: "x", serviceTiers: fast }] };
    const hubs = hubEndpoints([...hubModels, nested]);
    assert.deepEqual(piSpeedTiers({ id: "x", baseUrl: url }, hubs), []);
    assert.deepEqual(piSpeedTiers({ id: "x", baseUrl: `${url}/v1` }, hubs), fast);
  });
  it("distinguishes priority from fast when a provider offers both", () => {
    const speed = piModelCapabilities(
      { serviceTiers: [{ id: "fast" }, { id: "priority" }] },
      undefined,
    ).optionDescriptors?.[0];
    assert.equal(speed?.type, "select");
    if (speed?.type === "select")
      assert.deepEqual(
        speed.options.map(({ label }) => label),
        ["Standard", "Fast (fast)", "Fast (priority)"],
      );
  });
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
    assert.deepEqual(piSpeedTiers(model, hubEndpoints(hubModels)), expected);
  });
});
