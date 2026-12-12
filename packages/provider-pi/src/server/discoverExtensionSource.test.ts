// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; this loads one into a VM.
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";

import {
  PI_T3_DISCOVER_EXTENSION_SOURCE,
  withHubModelsEnvironment,
} from "./discoverExtensionSource.ts";

interface RegistryModel {
  readonly provider: string;
  readonly id: string;
  readonly [key: string]: unknown;
}

async function startSession(env: NodeJS.ProcessEnv, models: ReadonlyArray<RegistryModel>) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const registered: Array<{ name: string; config: { models: ReadonlyArray<RegistryModel> } }> = [];
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_DISCOVER_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nregisterDiscoveredServices(pi)`, {
    process: { env },
    URL,
    pi: {
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) =>
        handlers.set(name, handler),
      registerProvider: (name: string, config: { models: ReadonlyArray<RegistryModel> }) =>
        registered.push({ name, config }),
    },
  });
  handlers.get("session_start")?.(
    { type: "session_start" },
    { modelRegistry: { getAll: () => models } },
  );
  return registered;
}

const sol = {
  provider: "cliproxyapi",
  id: "gpt-6.1-sol",
  name: "GPT-6.1 Sol",
  api: "openai-codex-responses",
  baseUrl: "http://hub.test:8317/backend-api",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  contextWindow: 400000,
  maxTokens: 128000,
};
const direct = {
  provider: "openrouter",
  id: "deepseek/deepseek-v4.1-flash-1017",
  api: "openai-completions",
  baseUrl: "https://openrouter.ai/api/v1",
};

describe("Pi hub model catalogs", () => {
  it("adds a hub's unlisted models to each provider on that hub's host", async () => {
    const env = withHubModelsEnvironment({}, [
      {
        url: "http://hub.test:8317/management.html",
        models: [
          { id: "gpt-6.1-sol", serviceTiers: [{ id: "priority", name: "Fast" }] },
          { id: "my-custom-model" },
          { id: "my-custom-model:fast" },
        ],
      },
    ]);
    // Speed tiers stay in T3, and a configured model's own tiers never reach the hub's models.
    const tiered = { ...sol, serviceTiers: [{ id: "flex", name: "Flex" }] };

    const registered = await startSession(env, [tiered, direct]);

    assert.deepEqual(registered, [
      {
        name: "cliproxyapi",
        config: {
          models: [
            tiered,
            ...["my-custom-model", "my-custom-model:fast"].map((id) => ({
              ...sol,
              id,
              name: id,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
          ],
        },
      },
    ]);
  });

  it("adds each mount's models once, preferring configured ids then the first catalog", async () => {
    const a = { ...sol, baseUrl: "http://hub.test/a/v1" };
    const b = { ...sol, id: "manual", baseUrl: "http://hub.test/b/v1" };
    const env = withHubModelsEnvironment({}, [
      { url: "http://hub.test/a", models: [{ id: "one" }, { id: "manual" }] },
      { url: "http://hub.test/b", models: [{ id: "two" }, { id: "one" }] },
    ]);
    for (const models of [
      [a, b],
      [b, a],
    ]) {
      const registered = await startSession(env, models);
      assert.equal(registered.length, 1);
      assert.deepEqual(
        registered[0]?.config.models.map(({ id, baseUrl }) => [id, baseUrl]),
        [...models.map(({ id, baseUrl }) => [id, baseUrl]), ["one", a.baseUrl], ["two", b.baseUrl]],
      );
    }
  });

  it("clones hub models from a model on the hub's host and never writes virtual models", async () => {
    const elsewhere = { ...sol, id: "local-model", baseUrl: "http://hub.test:8317/other/v1" };
    const env = withHubModelsEnvironment({}, [
      { url: "http://hub.test:8317", models: [{ id: "gpt-6.1-sol" }, { id: "hub-only" }] },
    ]);

    const virtual = { provider: "cliproxyapi", id: "auto", api: "pi-virtual" };
    const [registered] = await startSession(env, [elsewhere, virtual, sol]);
    assert.notInclude(registered?.config.models.map((model) => model.id) ?? [], "auto");

    assert.deepEqual(registered?.config.models.at(-1), {
      ...sol,
      id: "hub-only",
      name: "hub-only",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("skips a template that could belong to either of two nested mounts", async () => {
    const baseUrl = "http://hub.test/a/v1";
    const env = withHubModelsEnvironment({}, [
      { url: "http://hub.test/a", models: [{ id: "one" }] },
      { url: baseUrl, models: [{ id: "two" }] },
    ]);
    assert.deepEqual(await startSession(env, [{ ...sol, baseUrl }]), []);
  });

  it("leaves providers alone without a catalog or with nothing new in it", async () => {
    assert.deepEqual(await startSession({}, [sol, direct]), []);
    const known = withHubModelsEnvironment({}, [
      { url: "http://hub.test:8317", models: [{ id: sol.id }] },
    ]);
    assert.deepEqual(await startSession(known, [sol, direct]), []);
    assert.deepEqual(await startSession({ T3_HUB_MODELS: "not json" }, [sol, direct]), []);
  });
});
