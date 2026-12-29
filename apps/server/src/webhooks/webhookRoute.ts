import { EnvironmentHttpApi, EventSourceId } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Tracer from "effect/Tracer";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EventBusService from "../bots/EventBusService.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";

/** The relay enforces the same cap. */
const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

// The relay records this outcome header.
const WEBHOOK_OUTCOME_HEADER = "x-t3-hook-outcome";

const json = (
  status: number,
  body: Record<string, string>,
  outcome: string,
  headers?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...headers, [WEBHOOK_OUTCOME_HEADER]: outcome },
  });

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "webhooks",
  Effect.fnUntraced(function* (handlers) {
    const relayDeliveryProof = yield* RelayDeliveryProof.RelayDeliveryProof;
    const workflows = yield* Workflows.Workflows;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const eventBusOption = yield* Effect.serviceOption(EventBusService.EventBusService);
    /**
     * The endpoint is raw so the signature is checked over the exact body
     * bytes; the target service checks the token and signature.
     */
    const handler = Effect.fnUntraced(function* ({
      params,
      request,
    }: {
      readonly params: { readonly hookId: string; readonly token: string };
      readonly request: HttpServerRequest.HttpServerRequest;
    }) {
      const sourceLabel = request.headers["x-t3-relay-delivery-id"] ? "relay" : "direct";
      const respond = (
        status: number,
        body: Record<string, string>,
        outcome: string,
        headers?: Record<string, string>,
        verifiedSource: "relay" | "direct" = sourceLabel,
      ) =>
        Metrics.increment(Metrics.webhookDeliveriesTotal, {
          outcome,
          source: verifiedSource,
        }).pipe(Effect.as(json(status, body, outcome, headers)));

      // The router answers HEAD with the GET route; link checkers probe with HEAD.
      if (request.method === "HEAD") {
        return yield* respond(405, { error: "method_not_allowed" }, "method_not_allowed", {
          allow: "GET, POST, PUT, PATCH",
        });
      }
      const contentLength = Number(request.headers["content-length"] ?? "0");
      if (!Number.isFinite(contentLength) || contentLength > WEBHOOK_MAX_BODY_BYTES) {
        return yield* respond(413, { error: "body_too_large" }, "body_too_large");
      }
      // Chunked requests carry no content-length, so the reader itself is capped.
      const body = yield* request.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES),
        ),
        Effect.option,
      );
      const tooLarge = (error: string) => respond(413, { error }, "body_too_large");
      if (Option.isNone(body)) return yield* tooLarge("body_too_large_or_unreadable");
      if (body.value.byteLength > WEBHOOK_MAX_BODY_BYTES) {
        return yield* tooLarge("body_too_large");
      }

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        // Webhook senders do not use cookies, so the request a task reads carries none.
        if (typeof value === "string" && name.toLowerCase() !== "cookie") {
          headers[name.toLowerCase()] = value;
        }
      }
      const queryIndex = request.url.indexOf("?");
      const rawRequestPath = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
      const encodedToken = encodeURIComponent(params.token);
      const requestPath = rawRequestPath.endsWith(`/${params.token}`)
        ? rawRequestPath.slice(0, -(params.token.length + 1))
        : rawRequestPath.endsWith(`/${encodedToken}`)
          ? rawRequestPath.slice(0, -(encodedToken.length + 1))
          : `/api/hooks/${encodeURIComponent(params.hookId)}`;
      const requestQuery = queryIndex === -1 ? "" : request.url.slice(queryIndex + 1);
      // The relay's delivery id and receive time count only with its signed
      // proof; the URL can also be called directly. The receive time matters
      // for requests the relay held while we were offline.
      const relay = yield* relayDeliveryProof.verify({ headers, hookId: params.hookId });
      const verifiedSource: "relay" | "direct" = Option.isSome(relay) ? "relay" : "direct";
      const relayDeliveryId = Option.isSome(relay) ? relay.value.deliveryId : undefined;
      const relayReceivedAt = Option.isSome(relay) ? relay.value.receivedAt : undefined;

      // A relay delivery joins the relay's trace, and goes to the T3 Connect
      // tracer with it. Anyone else's traceparent is never trusted.
      const relayParent = Option.isSome(relay)
        ? HttpTraceContext.fromHeaders(request.headers)
        : Option.none<Tracer.ExternalSpan>();

      if (params.hookId.startsWith("evtsrc:") && Option.isSome(eventBusOption)) {
        const outcome = yield* eventBusOption.value
          .handleWebhook({
            sourceId: EventSourceId.make(params.hookId),
            token: params.token,
            method: request.method,
            path: requestPath,
            query: requestQuery,
            rawBody: body.value,
            headers,
            ...(relayDeliveryId ? { relayDeliveryId } : {}),
            ...(relayReceivedAt ? { relayReceivedAt } : {}),
          })
          .pipe(
            Option.isSome(relayParent)
              ? (effect) => effect.pipe(Effect.withParentSpan(relayParent.value))
              : (effect) => effect,
          );
        if (outcome.ok) {
          const outcomeLabel = outcome.outcome ?? "accepted";
          return yield* respond(
            202,
            {
              status: outcomeLabel,
              ...(outcome.eventId ? { deliveryId: outcome.eventId, eventId: outcome.eventId } : {}),
            },
            outcomeLabel,
            undefined,
            verifiedSource,
          );
        }
        const failureOutcome =
          outcome.outcome ?? (outcome.status === 429 ? "rate_limited" : "rejected");
        return yield* respond(
          outcome.status,
          { error: outcome.error },
          failureOutcome,
          undefined,
          verifiedSource,
        );
      }
      if (params.hookId.startsWith(Workflows.HOOK_PREFIX)) {
        if (ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined) {
          return yield* respond(
            403,
            { error: "blocked_by_policy" },
            "blocked_by_policy",
            undefined,
            verifiedSource,
          );
        }
        // Answered only once the run is stored, so a sender that hears nothing may send again.
        const started = yield* workflows
          .deliver({
            hookId: params.hookId,
            token: params.token,
            request: {
              method: request.method,
              headers,
              query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
              body: new TextDecoder().decode(body.value),
            },
            ...(relayDeliveryId ? { deliveryId: `relay:${relayDeliveryId}` } : {}),
          })
          .pipe(
            Option.isSome(relayParent)
              ? (effect) => effect.pipe(Effect.withParentSpan(relayParent.value))
              : (effect) => effect,
            Effect.result,
          );
        if (Result.isFailure(started)) {
          if (started.failure._tag === "WorkflowInputError") {
            return yield* respond(
              400,
              { error: "invalid_request", problem: started.failure.problem },
              "invalid",
              undefined,
              verifiedSource,
            );
          }
          yield* Effect.logWarning("Workflow hook delivery failed", { hookId: params.hookId });
          return yield* respond(
            500,
            { error: "internal_error" },
            "error",
            undefined,
            verifiedSource,
          );
        }
        return Option.isNone(started.success)
          ? yield* respond(404, { error: "hook_not_found" }, "not_found", undefined, verifiedSource)
          : yield* respond(
              202,
              { runId: started.success.value.runId },
              "accepted",
              undefined,
              verifiedSource,
            );
      }

      return yield* respond(
        404,
        { error: "hook_not_found" },
        "not_found",
        undefined,
        verifiedSource,
      );
    });

    return handlers
      .handleRaw("webhookPost", handler)
      .handleRaw("webhookPut", handler)
      .handleRaw("webhookPatch", handler)
      .handleRaw("webhookGet", handler);
  }),
);
