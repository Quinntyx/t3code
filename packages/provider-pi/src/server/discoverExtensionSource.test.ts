// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; this loads one into a VM.
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";

import {
  PI_T3_DISCOVER_EXTENSION_SOURCE,
  withHubModelsEnvironment,
} from "./discoverExtensionSource.ts";

interface RegistryModel {
  readonly provider: string;
  readonly id: string;
  readonly [key: string]: unknown;
}

async function startSession(
  env: NodeJS.ProcessEnv,
  models: ReadonlyArray<RegistryModel>,
  options: {
    readonly registeredProviders?: ReadonlyArray<string>;
    readonly otherModels?: ReadonlyArray<RegistryModel>;
    readonly refusedProviders?: ReadonlyArray<string>;
  } = {},
) {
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
      registerProvider: (name: string, config: { models: ReadonlyArray<RegistryModel> }) => {
        if (options.refusedProviders?.includes(name)) throw new Error("invalid provider");
        registered.push({ name, config });
      },
    },
  });
  handlers.get("session_start")?.(
    { type: "session_start" },
    {
      modelRegistry: {
        getAll: () => models,
        getRegisteredProviderIds: () => options.registeredProviders ?? [],
        getProvider: (name: string) => ({
          getAllModels: () =>
            [...models, ...(options.otherModels ?? [])].filter((model) => model.provider === name),
        }),
      },
    },
  );
  return registered;
}

const hubEnv = (catalogs: ReadonlyArray<HubModelCatalog>) => withHubModelsEnvironment({}, catalogs);
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const fast = [{ id: "fast", name: "Fast" }];
const priority = [{ id: "priority", name: "Fast" }];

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
const clone = (template: RegistryModel, id: string) => ({
  ...template,
  id,
  name: id,
  cost: zeroCost,
});

describe("Pi hub model catalogs", () => {
  it("adds a hub's unlisted models to each provider on that hub's host", async () => {
    const env = hubEnv([
      {
        url: "http://hub.test:8317/management.html",
        models: [{ id: "gpt-6.1-sol" }, { id: "my-custom-model" }, { id: "my-custom-model:fast" }],
      },
    ]);

    assert.deepEqual(await startSession(env, [sol, direct]), [
      {
        name: "cliproxyapi",
        config: {
          models: [sol, clone(sol, "my-custom-model"), clone(sol, "my-custom-model:fast")],
        },
      },
    ]);
  });

  it("leaves providers alone without a usable catalog or with nothing new in it", async () => {
    assert.deepEqual(await startSession({}, [sol, direct]), []);
    const known = hubEnv([{ url: "http://hub.test:8317", models: [{ id: "gpt-6.1-sol" }] }]);
    assert.deepEqual(await startSession(known, [sol, direct]), []);
    assert.deepEqual(await startSession({ T3_HUB_MODELS: "not json" }, [sol, direct]), []);
    const malformed = JSON.stringify([
      null,
      { url: 7, models: [{ id: "x" }] },
      {
        url: "http://hub.test:8317",
        models: ["legacy-id", null, { id: 7 }, { id: "gpt-6.1-sol" }],
      },
    ]);
    assert.deepEqual(await startSession({ T3_HUB_MODELS: malformed }, [sol, direct]), []);
  });

  it("gives hub speed tiers to models without their own and never copies the template's", async () => {
    const sun = { ...sol, id: "gpt-6.1-sun", serviceTiers: priority };
    const optedOut = { ...sol, id: "gpt-6.1-mini", serviceTiers: [] };
    const env = hubEnv([
      {
        url: "http://hub.test:8317",
        models: [
          { id: "gpt-6.1-sun", serviceTiers: [{ id: "ultrafast", name: "Ultrafast" }] },
          { id: "gpt-6.1-sol", serviceTiers: priority },
          { id: "gpt-6.1-mini", serviceTiers: priority },
          { id: "deepseek-v4.1-flash-1017", serviceTiers: fast },
          { id: "z-ai/glm-5.3-flash" },
        ],
      },
    ]);

    const [registered] = await startSession(env, [sun, sol, optedOut]);

    const { serviceTiers: _sunTiers, ...template } = sun;
    assert.deepEqual(registered?.config.models, [
      sun,
      { ...sol, serviceTiers: priority },
      optedOut,
      { ...clone(template, "deepseek-v4.1-flash-1017"), serviceTiers: fast },
      clone(template, "z-ai/glm-5.3-flash"),
    ]);

    // A tier alone re-registers the provider; non-chat models survive and are never cloned.
    const image = { ...sol, id: "gpt-image-3", type: "image" };
    const virtual = { provider: "cliproxyapi", id: "auto", api: "pi-virtual" };
    const withImageId = hubEnv([
      {
        url: "http://hub.test:8317",
        models: [{ id: "gpt-6.1-sol", serviceTiers: priority }, { id: "gpt-image-3" }],
      },
    ]);
    assert.deepEqual(await startSession(withImageId, [sol, virtual], { otherModels: [image] }), [
      { name: "cliproxyapi", config: { models: [{ ...sol, serviceTiers: priority }, image] } },
    ]);
  });

  it("matches each model to its own hub and clones only from models on that hub", async () => {
    const other = { ...sol, id: "gpt-6.1-sol", baseUrl: "http://other.test:9000/v1" };
    const onHub = { ...sol, id: "gpt-6.1-mini" };
    const env = hubEnv([
      { url: "http://other.test:9000/a", models: [{ id: "other-a" }] },
      {
        url: "http://hub.test:8317",
        models: [{ id: "gpt-6.1-sol", serviceTiers: priority }, { id: "hub-only" }],
      },
      { url: "http://other.test:9000/b", models: [{ id: "other-a" }, { id: "other-b" }] },
    ]);

    assert.deepEqual(await startSession(env, [other, onHub]), [
      {
        name: "cliproxyapi",
        config: {
          models: [
            other,
            onHub,
            clone(other, "other-a"),
            clone(other, "other-b"),
            clone(onHub, "hub-only"),
          ],
        },
      },
    ]);
  });

  it("leaves extension-registered providers alone and survives a refused registration", async () => {
    const env = hubEnv([
      { url: "http://hub.test:8317", models: [{ id: "gpt-6.1-sol", serviceTiers: priority }] },
    ]);
    const second = { ...sol, provider: "cliproxyapi-2" };
    assert.deepEqual(
      await startSession(env, [sol, second], { registeredProviders: ["cliproxyapi"] }),
      [{ name: "cliproxyapi-2", config: { models: [{ ...second, serviceTiers: priority }] } }],
    );
    assert.deepEqual(
      await startSession(env, [sol, second], { refusedProviders: ["cliproxyapi"] }),
      [{ name: "cliproxyapi-2", config: { models: [{ ...second, serviceTiers: priority }] } }],
    );
  });

  it("leaves out a catalog too large for one environment variable", () => {
    const models = Array.from({ length: 2000 }, (_, index) => ({
      id: `model-${index}`,
      serviceTiers: [{ id: "priority", name: "Fast", description: "Priority processing" }],
    }));
    assert.deepEqual(
      withHubModelsEnvironment({ KEEP: "1" }, [{ url: "http://hub.test", models }]),
      { KEEP: "1" },
    );
  });
});
