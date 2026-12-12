import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  SecretProviderId,
  ServerSettingsError,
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
type HubAnswer = { readonly models: ReadonlyArray<string | Record<string, unknown>> } | "failing";

const modelsOnly = (
  catalogs: ReadonlyArray<{ readonly models: ReadonlyArray<{ readonly id: string }> }>,
) => catalogs.map((catalog) => catalog.models.map((model) => model.id));

const setup = (
  sources: Record<string, ReturnType<typeof hubConfig>>,
  initialAnswers: ReadonlyArray<readonly [string, HubAnswer]>,
  options?: { readonly getSecret?: () => string | undefined },
) => {
  const answers = new Map(initialAnswers);
  const reads: Array<string> = [];
  let onRead: (() => Effect.Effect<void>) | undefined;
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const mount = request.url.replace(/\/v8\/management\/models$/, "");
      reads.push(mount);
      if (onRead !== undefined) yield* onRead();
      if (request.headers["authorization"] === "Bearer stale-key") {
        return HttpClientResponse.fromWeb(request, Response.json({}, { status: 401 }));
      }
      const answer = answers.get(mount);
      return answer === undefined || answer === "failing"
        ? HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }))
        : HttpClientResponse.fromWeb(
            request,
            Response.json({
              data: answer.models.map((model) =>
                typeof model === "string" ? { id: model } : model,
              ),
            }),
          );
    }),
  );
  const layer = Layer.mergeAll(
    ServerSettings.layerTest({
      usageLimitSources: Object.fromEntries(
        Object.entries(sources).map(([id, config]) => [sourceId(id), config]),
      ),
    }),
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) => Effect.succeed(references.map(() => options?.getSecret?.())),
      invalidate: () => Effect.void,
    }),
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
  );
  return {
    answers,
    reads,
    setOnRead: (fn: (() => Effect.Effect<void>) | undefined) => {
      onRead = fn;
    },
    layer,
  };
};

it.effect(
  "caches catalogs for 60s, keeps last-known-good on failure, and retries after 15s",
  () => {
    const hub = setup({ hub: hubConfig(HUB) }, [[HUB, { models: ["cliproxyapi/first"] }]]);
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      let unavailable = false;
      const { read: catalogs, cached } = yield* makeHubModelCatalogs.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          getSettings: Effect.suspend(() =>
            unavailable
              ? Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "<memory>",
                    operation: "normalize",
                    cause: new Error("unavailable"),
                  }),
                )
              : settings.getSettings,
          ),
        }),
      );
      assert.deepEqual(yield* catalogs, [{ url: HUB, models: [{ id: "cliproxyapi/first" }] }]);
      unavailable = true;
      assert.deepEqual(yield* cached, yield* catalogs);
      unavailable = false;
      assert.equal(hub.reads.length, 1);
      // The cached read answers from the last read without asking the hub.
      assert.deepEqual(yield* cached, [{ url: HUB, models: [{ id: "cliproxyapi/first" }] }]);
      assert.equal(hub.reads.length, 1);

      yield* TestClock.adjust(Duration.seconds(59));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
      assert.equal(hub.reads.length, 1);

      // TTL expires while hub fails: LKG survives and retries on 15s window.
      hub.answers.set(HUB, "failing");
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
      assert.equal(hub.reads.length, 2);

      yield* TestClock.adjust(Duration.seconds(14));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/first"]]);
      assert.equal(hub.reads.length, 2);

      hub.answers.set(HUB, { models: ["cliproxyapi/recovered"] });
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/recovered"]]);
      assert.equal(hub.reads.length, 3);
    }).pipe(Effect.provide(hub.layer));
  },
);

it.effect(
  "handles removal, disable, empty 200, rekeying, in-flight invalidation, and dual credentials per URL",
  () => {
    const hub = setup(
      { primary: hubConfig(HUB), duplicate: hubConfig(HUB), other: hubConfig(OTHER_HUB) },
      [
        [HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }],
        [OTHER_HUB, { models: ["cliproxyapi/other"] }],
      ],
    );
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const { read: catalogs, cached } = yield* makeHubModelCatalogs;

      // Two identical sources at HUB read once; OTHER_HUB reads once.
      assert.deepEqual(modelsOnly(yield* catalogs), [
        ["cliproxyapi/gpt-6.2-sol"],
        ["cliproxyapi/other"],
      ]);
      assert.equal(hub.reads.length, 2);

      // Removal drops cached catalog without re-reading.
      yield* settings.updateSettings({ usageLimitSources: { [sourceId("other")]: null } });
      assert.deepEqual(modelsOnly(yield* cached), [["cliproxyapi/gpt-6.2-sol"]]);
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
      assert.equal(hub.reads.length, 2);

      const nested = `${HUB}/v1`;
      const withNested = [
        { url: HUB, models: [{ id: "cliproxyapi/gpt-6.2-sol" }] },
        { url: nested, models: [] },
      ];
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("other")]: hubConfig(nested) },
      });
      assert.deepEqual(yield* cached, withNested);
      assert.deepEqual(yield* catalogs, withNested);
      hub.answers.set(nested, { models: [] });
      yield* TestClock.adjust(Duration.seconds(15));
      assert.deepEqual(yield* catalogs, withNested);
      yield* settings.updateSettings({ usageLimitSources: { [sourceId("other")]: null } });

      // Valid 200 empty list replaces stale models.
      hub.answers.set(HUB, { models: [] });
      yield* TestClock.adjust(Duration.seconds(60));
      const empty = [{ url: HUB, models: [] }];
      assert.deepEqual(yield* catalogs, empty);

      // Re-populate, then clear managementKey -> drops immediately.
      hub.answers.set(HUB, { models: ["cliproxyapi/fresh"] });
      yield* TestClock.adjust(Duration.seconds(60));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/fresh"]]);
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId("primary")]: hubConfig(HUB, true, ""),
          [sourceId("duplicate")]: null,
        },
      });
      assert.deepEqual(yield* catalogs, empty);

      // Rekeying while failing must NOT retain previous credential's models.
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, true, "key-a") },
      });
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/fresh"]]);
      hub.answers.set(HUB, "failing");
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, true, "key-b") },
      });
      assert.deepEqual(yield* cached, empty);
      assert.deepEqual(yield* catalogs, empty);

      // Rekeying or disabling mid-refresh discards stale in-flight response.
      hub.answers.set(HUB, { models: ["cliproxyapi/from-key-c"] });
      yield* settings.updateSettings({
        usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, true, "key-c") },
      });
      hub.setOnRead(() =>
        settings
          .updateSettings({
            usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, true, "key-d") },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      assert.deepEqual(yield* catalogs, empty);
      hub.setOnRead(undefined);
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/from-key-c"]]);

      yield* TestClock.adjust(Duration.seconds(60));
      hub.setOnRead(() =>
        settings
          .updateSettings({ usageLimitSources: { [sourceId("primary")]: hubConfig(HUB, false) } })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      assert.deepEqual(yield* catalogs, []);
      hub.setOnRead(undefined);

      // Distinct credentials at the same URL are both tried so a stale source cannot mask a working one.
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId("primary")]: hubConfig(HUB, true, "stale-key"),
          [sourceId("working")]: hubConfig(HUB, true, "good-key"),
        },
      });
      hub.answers.set(HUB, {
        models: [
          { id: "cliproxyapi/from-working-key", service_tiers: [{ id: "priority", name: "Fast" }] },
        ],
      });
      const prevReads = hub.reads.length;
      assert.deepEqual(yield* catalogs, [
        {
          url: HUB,
          models: [
            {
              id: "cliproxyapi/from-working-key",
              serviceTiers: [{ id: "priority", name: "Fast" }],
            },
          ],
        },
      ]);
      assert.equal(hub.reads.length - prevReads, 2);

      // The first credential stops working while a second one serves the same mount.
      hub.answers.set(HUB, "failing");
      yield* TestClock.adjust(Duration.seconds(60));
      yield* catalogs;
      hub.answers.set(HUB, { models: ["cliproxyapi/from-working-key", "added"] });
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId("alias")]: hubConfig(`${HUB}/management.html`, true, "new-key"),
        },
      });
      assert.deepEqual(yield* catalogs, [
        { url: HUB, models: [{ id: "cliproxyapi/from-working-key" }, { id: "added" }] },
      ]);
      hub.answers.set(HUB, { models: [{ id: " " }] });
      yield* TestClock.adjust(Duration.seconds(60));
      assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/from-working-key", "added"]]);
    }).pipe(Effect.provide(hub.layer));
  },
);

it.effect("keeps last-known-good models on a transient secret lookup failure", () => {
  let resolvedSecret: string | undefined = "secret-v1";
  const secretRef = {
    provider: SecretProviderId.make("1password"),
    reference: SecretReferencePath.make("op://vault/hub/management-key"),
  };
  const hub = setup(
    { "secret-hub": hubConfig(HUB, true, secretRef) },
    [[HUB, { models: ["cliproxyapi/gpt-6.2-sol"] }]],
    { getSecret: () => resolvedSecret },
  );
  return Effect.gen(function* () {
    const { read: catalogs } = yield* makeHubModelCatalogs;
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 1);

    resolvedSecret = undefined;
    yield* TestClock.adjust(Duration.seconds(60));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    assert.equal(hub.reads.length, 1);

    yield* TestClock.adjust(Duration.seconds(14));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/gpt-6.2-sol"]]);
    resolvedSecret = "secret-v1";
    hub.answers.set(HUB, { models: ["cliproxyapi/recovered"] });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(modelsOnly(yield* catalogs), [["cliproxyapi/recovered"]]);
    assert.equal(hub.reads.length, 2);
  }).pipe(Effect.provide(hub.layer));
});
