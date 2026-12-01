import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  SecretProviderId,
  SecretReferencePath,
  UsageLimitSourceId,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import { makeHubModelCatalogs } from "./HubModelCatalogs.ts";

const HUB = "https://hub.test";
const OTHER_HUB = "https://other-hub.test";

const hubConfig = (url: string, enabled = true, managementKey: SettingsSecretValue = "secret") => ({
  kind: "cliproxy" as const,
  url,
  managementKey,
  enabled,
});

const sourceId = (id: string) => UsageLimitSourceId.make(id);

const layerSecrets = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

/** A hub answers with its current models, or 503 while it is recorded as failing. */
type HubAnswer = { readonly models: ReadonlyArray<string> } | "failing";

const makeHubHttp = (answers: Map<string, HubAnswer>) => {
  const reads: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const origin = new URL(request.url).origin;
      reads.push(origin);
      const answer = answers.get(origin);
      return answer === undefined || answer === "failing"
        ? HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }))
        : HttpClientResponse.fromWeb(
            request,
            Response.json({ data: answer.models.map((id) => ({ id })) }),
          );
    }),
  );
  return { http, reads };
};

const runtimeLayer = (
  sources: Record<string, ReturnType<typeof hubConfig>>,
  http: HttpClient.HttpClient,
) =>
  Layer.mergeAll(
    ServerSettings.layerTest({
      usageLimitSources: Object.fromEntries(
        Object.entries(sources).map(([id, config]) => [sourceId(id), config]),
      ),
    }),
    layerSecrets,
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
  );

const modelsOnly = (catalogs: ReadonlyArray<{ readonly models: ReadonlyArray<string> }>) =>
  catalogs.map((catalog) => catalog.models);

const setup = (
  sources: Record<string, ReturnType<typeof hubConfig>>,
  initialAnswers: ReadonlyArray<readonly [string, HubAnswer]>,
) => {
  const answers = new Map(initialAnswers);
  const { http, reads } = makeHubHttp(answers);
  return { answers, reads, layer: runtimeLayer(sources, http) };
};

it.effect("caches a successful catalog for a minute and keeps it when a refresh fails", () => {
  const hub = setup({ hub: hubConfig(HUB) }, [[HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }]]);
  return Effect.gen(function* () {
    const catalogs = yield* makeHubModelCatalogs;

    assert.deepEqual(yield* catalogs, [{ url: HUB, models: ["cliproxyapi/gpt-6.2-sol"] }]);
    assert.equal(hub.reads.length, 1);

    // Inside the minute the cache answers without reading the hub again.
    yield* TestClock.adjust(Duration.seconds(59));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 1);

    // The TTL expires while the hub is down: the last known good catalog survives.
    hub.answers.set(HUB, "failing");
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 2);
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 2);
  }).pipe(Effect.provide(hub.layer));
});

it.effect("retries a failed refresh after 15 seconds and picks up recovered models", () => {
  const hub = setup({ hub: hubConfig(HUB) }, [[HUB, { models: ["cliproxyapi/first"] }]]);
  return Effect.gen(function* () {
    const catalogs = yield* makeHubModelCatalogs;

    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
    assert.equal(hub.reads.length, 1);

    hub.answers.set(HUB, "failing");
    yield* TestClock.adjust(Duration.seconds(60));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
    assert.equal(hub.reads.length, 2);

    // A failed refresh retries on the short window, not the success TTL.
    yield* TestClock.adjust(Duration.seconds(14));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
    assert.equal(hub.reads.length, 2);

    hub.answers.set(HUB, { models: ["cliproxyapi/recovered"] });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/recovered"]]);
    assert.equal(hub.reads.length, 3);
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/recovered"]]);
    assert.equal(hub.reads.length, 3);
  }).pipe(Effect.provide(hub.layer));
});

it.effect("drops a cached catalog as soon as its hub is removed or disabled", () => {
  const hub = setup({ hub: hubConfig(HUB), other: hubConfig(OTHER_HUB) }, [
    [HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }],
    [OTHER_HUB, { models: ["cliproxyapi/other"] }],
  ]);
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const catalogs = yield* makeHubModelCatalogs;

    assert.deepEqual(modelsOnly(yield* catalogs), [
      ["cliproxyapi/gpt-6.2-sol"],
      ["cliproxyapi/other"],
    ]);
    assert.equal(hub.reads.length, 2);

    yield* settings.updateSettings({ usageLimitSources: { [sourceId("other")]: null } });
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 2);

    yield* settings.updateSettings({
      usageLimitSources: { [sourceId("hub")]: hubConfig(HUB, false) },
    });
    assert.deepEqual(modelsOnly(yield* catalogs), []);
    assert.equal(hub.reads.length, 2);
  }).pipe(Effect.provide(hub.layer));
});

it.effect(
  "clears cached models on a valid empty catalog or cleared key, deduplicates shared URLs, and drops hubs disabled mid-refresh",
  () => {
    const answers = new Map<string, HubAnswer>([[HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }]]);
    const reads: Array<string> = [];
    let onRead: (() => Effect.Effect<void>) | undefined;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const origin = new URL(request.url).origin;
        reads.push(origin);
        if (onRead !== undefined) yield* onRead();
        if (request.headers["authorization"] === "Bearer stale-key") {
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 401 }));
        }
        const answer = answers.get(origin);
        return answer === undefined || answer === "failing"
          ? HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }))
          : HttpClientResponse.fromWeb(
              request,
              Response.json({ data: answer.models.map((id) => ({ id })) }),
            );
      }),
    );
    const layer = runtimeLayer(
      {
        primary: hubConfig(HUB),
        duplicate: hubConfig(HUB),
      },
      http,
    );
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const catalogs = yield* makeHubModelCatalogs;

      // Two enabled sources pointing at the same URL read once and emit one catalog.
      assert.deepEqual(yield* catalogs, [{ url: HUB, models: ["cliproxyapi/gpt-6.2-sol"] }]);
      assert.equal(reads.length, 1);

      // A valid 200 empty list replaces stale models instead of retaining them.
      answers.set(HUB, { models: [] });
      yield* TestClock.adjust(Duration.seconds(60));
      assert.deepEqual(yield* catalogs, []);
      assert.equal(reads.length, 2);

      // Re-populate, then clear the management key: drops cached models immediately without waiting TTL.
      answers.set(HUB, { models: ["cliproxyapi/fresh"] });
      yield* TestClock.adjust(Duration.seconds(60));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/fresh"]]);
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "" },
          [sourceId("duplicate")]: null,
        },
      });
      assert.deepEqual(yield* catalogs, []);

      // Re-enable with key-a, cache models, then switch to key-b while failing: must NOT retain key-a's models.
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "key-a" } },
      });
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/fresh"]]);
      answers.set(HUB, "failing");
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "key-b" } },
      });
      assert.deepEqual(yield* catalogs, []);

      // Rekeying mid-refresh discards the stale in-flight response from the previous key.
      answers.set(HUB, { models: ["cliproxyapi/from-key-c"] });
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "key-c" } },
      });
      onRead = () =>
        settings
          .updateSettings({
            usageLimitSources: {
              [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "key-d" },
            },
          })
          .pipe(Effect.asVoid, Effect.orDie);
      assert.deepEqual(yield* catalogs, []);
      onRead = undefined;
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/from-key-c"]]);

      // Disable the hub while a refresh is in flight -> dropped immediately.
      yield* TestClock.adjust(Duration.seconds(60));
      onRead = () =>
        settings
          .updateSettings({
            usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, false) },
          })
          .pipe(Effect.asVoid, Effect.orDie);
      assert.deepEqual(yield* catalogs, []);
      onRead = undefined;

      // A stale first source at a URL must not mask a working second source at the same URL.
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId("primary")]: { ...hubConfig(HUB), managementKey: "stale-key" },
          [sourceId("working")]: { ...hubConfig(HUB), managementKey: "good-key" },
        },
      });
      answers.set(HUB, { models: ["cliproxyapi/from-working-key"] });
      const prevReads = reads.length;
      const dualResult = yield* catalogs;
      assert.deepEqual(dualResult, [{ url: HUB, models: ["cliproxyapi/from-working-key"] }]);
      // Distinct credentials at the same URL are both tried (neither masks the other).
      assert.equal(reads.length - prevReads, 2);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps last-known-good models on a transient secret lookup failure", () => {
  const secretRef = {
    provider: SecretProviderId.make("1password"),
    reference: SecretReferencePath.make("op://vault/hub/management-key"),
  };
  let resolvedSecret: string | undefined = "secret-v1";
  const answers = new Map<string, HubAnswer>([[HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }]]);
  const { http, reads } = makeHubHttp(answers);
  const layer = Layer.mergeAll(
    ServerSettings.layerTest({
      usageLimitSources: {
        [sourceId("secret-hub")]: hubConfig(HUB, true, secretRef),
      },
    }),
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) => Effect.succeed(references.map(() => resolvedSecret)),
      invalidate: () => Effect.void,
    }),
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
  );
  return Effect.gen(function* () {
    const catalogs = yield* makeHubModelCatalogs;
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(reads.length, 1);

    // Secret provider temporarily fails after TTL expires -> LKG survives with 15s retry window.
    resolvedSecret = undefined;
    yield* TestClock.adjust(Duration.seconds(60));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(reads.length, 1);

    // Inside 15s retry TTL no extra refresh runs; once secret recovers after 15s, new catalog loads.
    yield* TestClock.adjust(Duration.seconds(14));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    resolvedSecret = "secret-v1";
    answers.set(HUB, { models: ["cliproxyapi/recovered"] });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/recovered"]]);
    assert.equal(reads.length, 2);
  }).pipe(Effect.provide(layer));
});
