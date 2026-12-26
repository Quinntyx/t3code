import { EnvironmentHttpApi, EventSourceId, StreamEventId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EventBusService from "../bots/EventBusService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import * as WebhookRoute from "./webhookRoute.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const makeWebHandler = (overrides?: {
  readonly handleWebhook?: EventBusService.EventBusService["Service"]["handleWebhook"];
  readonly deliverWorkflow?: Workflows.Workflows["Service"]["deliver"];
}) => {
  const apiLayer = HttpApiBuilder.layer(WebhookTestApi).pipe(
    Layer.provide(WebhookRoute.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(RelayDeliveryProof.RelayDeliveryProof)({
          verify: () => Effect.succeedNone,
        }),
        Layer.mock(Workflows.Workflows)({
          deliver: overrides?.deliverWorkflow ?? (() => Effect.succeedNone),
        }),
        ManagedPolicy.layerTest(),
        Layer.mock(EventBusService.EventBusService)({
          handleWebhook:
            overrides?.handleWebhook ??
            (() =>
              Effect.succeed({
                ok: true as const,
                eventId: StreamEventId.make("evt:test-hook"),
              })),
        }),
      ),
    ),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(NodeServices.layer),
  );
  return HttpRouter.toWebHandler(apiLayer);
};

it.effect(
  "routes evtsrc: webhooks to EventBusService, wf: to Workflows, and rejects unknown hooks with 404",
  () =>
    Effect.gen(function* () {
      const busCalls: Array<EventSourceId> = [];
      const workflowCalls: Array<string> = [];
      const { handler, dispose } = makeWebHandler({
        handleWebhook: (req) =>
          Effect.sync(() => {
            busCalls.push(req.sourceId);
            return { ok: true as const, eventId: StreamEventId.make("evt:accepted") };
          }),
        deliverWorkflow: (req) =>
          Effect.sync(() => {
            workflowCalls.push(req.hookId);
            return Option.some({ runId: "wf-run:1" } as never);
          }),
      });
      try {
        const evtsrcResp = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/hooks/evtsrc%3Adeploy/secret-token", {
              method: "POST",
              body: JSON.stringify({ sha: "abc" }),
            }),
          ),
        );
        expect(evtsrcResp.status).toBe(202);

        const wfHookId = `${Workflows.HOOK_PREFIX}nightly`;
        const wfResp = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost/api/hooks/${encodeURIComponent(wfHookId)}/secret-token`, {
              method: "POST",
              body: "{}",
            }),
          ),
        );
        expect(wfResp.status).toBe(202);
        expect(workflowCalls).toEqual([wfHookId]);

        const unknownResp = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/hooks/unknown-hook/secret-token", {
              method: "POST",
              body: "{}",
            }),
          ),
        );
        expect(unknownResp.status).toBe(404);
        expect(busCalls).toEqual([EventSourceId.make("evtsrc:deploy")]);
      } finally {
        yield* Effect.promise(() => dispose());
      }
    }),
);

it.effect("keeps a browser's session cookie out of the webhook request a task reads", () =>
  Effect.gen(function* () {
    const received: Array<{
      headers: Readonly<Record<string, string | undefined>>;
    }> = [];
    const { handler, dispose } = makeWebHandler({
      handleWebhook: (req) =>
        Effect.sync(() => {
          received.push({ headers: req.headers });
          return { ok: true as const, eventId: StreamEventId.make("evt:accepted") };
        }),
    });
    try {
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/hooks/evtsrc%3Adeploy/secret-token", {
            method: "POST",
            headers: { Cookie: "t3_session=session-secret", "x-github-event": "push" },
          }),
        ),
      );
      expect(response.status).toBe(202);
      expect(received[0]?.headers).not.toHaveProperty("cookie");
      expect(received[0]?.headers["x-github-event"]).toBe("push");
    } finally {
      yield* Effect.promise(() => dispose());
    }
  }),
);
