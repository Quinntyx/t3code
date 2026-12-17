import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProviderDriverKind, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";
import { parseGenericCliVersion } from "@t3tools/provider-core/server/snapshotProbe";
import { buildStructuredOutputRepairPrompt } from "@t3tools/provider-core/server/textGenerationPrompts";
import type { PiSettings } from "../settings.ts";

import { makePiRpcConnection, piRecordField, piRecordString, resolvePiModelSlug } from "./rpc.ts";
import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { hubEndpoints } from "./discoverExtensionSource.ts";
import { isPiThinkingLevel, piDispatchModel } from "./modelCapabilities.ts";
import { runPiVersionCommand } from "./status.ts";

const PI_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);

// Pi's `errorMessage` is the provider's raw response text and can echo
// credentials, so only a leading HTTP status reaches the error detail.
const piTurnErrorDetail = (errorMessage: string | undefined) => {
  const status = errorMessage?.match(/^([45]\d\d)\b/)?.[1];
  return status === undefined
    ? "Pi could not generate text: the model provider reported an error."
    : `Pi could not generate text: the model provider returned HTTP ${status}.`;
};

export const makePiTextGeneration = Effect.fn("makePiTextGeneration")(function* (
  piSettings: PiSettings,
  environment?: NodeJS.ProcessEnv,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  cachedHubModels: Effect.Effect<ReadonlyArray<HubModelCatalog>> = Effect.succeed([]),
) {
  const resolvedEnvironment = environment ?? (yield* HostProcess.Environment);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const runPiJson: TextGenerationOperations.Runner = Effect.fn("PiTextGeneration.runPiJson")(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
      if (thinking !== undefined && isPiThinkingLevel(thinking)) {
        const output = yield* runPiVersionCommand(piSettings, resolvedEnvironment, cwd).pipe(
          Effect.timeoutOption(4_000),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const version =
          Option.isSome(output) && output.value.code === 0
            ? parseGenericCliVersion(`${output.value.stdout}\n${output.value.stderr}`)
            : null;
        const broken =
          version === null
            ? "T3 Code could not determine the Pi version. Update Pi and try again."
            : brokenVersionDetail({
                name: "Pi",
                version,
                advisory: yield* compatibility(ProviderDriverKind.make("pi"), version),
              });
        if (broken !== undefined) {
          return yield* new TextGenerationError({ operation, detail: broken });
        }
      }

      const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }
      const launch = buildPiRpcLaunch({
        launchArgs: resolvedLaunchArgs.args,
        environment: resolvedEnvironment,
        mcpSession: undefined,
        extensionPath: undefined,
        ephemeral: true,
        shortLived: true,
        disableExtensions: true,
        // Background naming/content helpers must never mutate the workspace.
        disableTools: true,
      });
      const connection = yield* makePiRpcConnection({
        command: piSettings.binaryPath || "pi",
        args: launch.args,
        cwd,
        env: launch.env,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      if (modelSelection.model !== "default") {
        // Reject unusable custom slugs; silently using Pi's default would misreport the requested model.
        const inventory = yield* connection
          .request({ type: "get_available_models" })
          .pipe(Effect.orElseSucceed(() => undefined));
        const models = piRecordField(inventory, "models");
        const model = piDispatchModel(modelSelection, Array.isArray(models) ? models : null, {
          hubs: hubEndpoints(yield* cachedHubModels),
        });
        const parsed = resolvePiModelSlug(model, models);
        if (parsed === null) {
          return yield* new TextGenerationError({
            operation,
            detail: `Pi model '${model}' must use provider/model format.`,
          });
        }
        yield* connection
          .request({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId })
          .pipe(
            // Model discovery loads extensions that this background helper disables.
            Effect.mapError((error) =>
              error._tag === "PiRpcError" && error.operation === "set_model"
                ? new TextGenerationError({
                    operation,
                    detail:
                      `Pi rejected model '${model}': ${error.detail ?? "unknown error"}. ` +
                      "If the model comes from a Pi extension or package, text generation cannot use it " +
                      "because it runs Pi with --no-extensions. Pick a built-in Pi model or one defined " +
                      "in Pi's models.json.",
                    cause: error,
                  })
                : error,
            ),
          );
      }

      if (thinking !== undefined && isPiThinkingLevel(thinking)) {
        // Pi rejects xhigh/max for models without a thinkingLevelMap entry; a stale saved
        // level falls back to Pi's default instead of failing the whole generation.
        yield* connection
          .request({ type: "set_thinking_level", level: thinking })
          .pipe(Effect.catchTags({ PiRpcError: () => Effect.void }));
      }

      // Provider failures (bad key, rate limit, 5xx) arrive on the assistant
      // `message_end`. Keep only the latest, since Pi can retry and still answer.
      const ask = Effect.fn("PiTextGeneration.ask")(function* (message: string) {
        yield* connection.request({ type: "prompt", message });
        let turnError: string | undefined;
        yield* Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(connection.events);
            if (event["type"] === "agent_settled") return;
            const eventMessage = event["message"];
            if (
              event["type"] === "message_end" &&
              piRecordString(eventMessage, "role") === "assistant"
            ) {
              turnError =
                piRecordString(eventMessage, "stopReason") === "error"
                  ? piTurnErrorDetail(piRecordString(eventMessage, "errorMessage"))
                  : undefined;
            }
          }
        });
        const data = yield* connection.request({ type: "get_last_assistant_text" });
        const text =
          typeof data === "object" &&
          data !== null &&
          typeof (data as { text?: unknown }).text === "string"
            ? (data as { text: string }).text.trim()
            : "";
        return { text, turnError };
      });

      const reply = yield* ask(prompt);
      if (reply.turnError !== undefined) {
        return yield* new TextGenerationError({ operation, detail: reply.turnError });
      }
      if (!reply.text) {
        return yield* new TextGenerationError({
          operation,
          detail: "Pi returned empty output.",
        });
      }

      const first = yield* TextGenerationOperations.decodeJsonReplyDetailed(
        request,
        reply.text,
      ).pipe(Effect.result);
      if (first._tag === "Success") return first.success;

      yield* Effect.logDebug("Pi reply did not decode; asking for a repair").pipe(
        Effect.annotateLogs({
          operation,
          replyLength: reply.text.length,
          reason: first.failure.reason,
        }),
      );
      const repaired = yield* ask(
        buildStructuredOutputRepairPrompt({
          failure: first.failure.reason,
          outputSchema: request.outputSchema,
        }),
      );
      if (repaired.turnError !== undefined) {
        return yield* new TextGenerationError({ operation, detail: repaired.turnError });
      }
      if (!repaired.text) {
        return yield* new TextGenerationError({
          operation,
          detail: `Pi returned invalid structured output: ${first.failure.reason} (the repair reply was empty).`,
        });
      }
      return yield* TextGenerationOperations.decodeJsonReplyDetailed(request, repaired.text).pipe(
        Effect.mapError(
          (failure) =>
            new TextGenerationError({
              operation,
              detail: `Pi returned invalid structured output: ${failure.reason} (after one repair attempt).`,
              cause: failure.cause,
            }),
        ),
      );
    },
    (effect, request) => {
      const { operation } = request;
      return effect.pipe(
        Effect.timeoutOption(PI_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(new TextGenerationError({ operation, detail: "Pi request timed out." })),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Pi text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      );
    },
  );

  return TextGenerationOperations.fromRunner(
    "PiTextGeneration",
    TextGenerationOperations.withoutInvestigation("Pi", runPiJson),
  );
});
