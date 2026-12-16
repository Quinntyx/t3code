import type { CodexAppServerClient } from "effect-codex-app-server/client";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decodeCredential = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("codex"),
      account_id: Schema.NonEmptyString,
      access_token: Schema.NonEmptyString,
      plan_type: Schema.optionalKey(Schema.NonEmptyString),
      disabled: Schema.optionalKey(Schema.Boolean),
      expired: Schema.String,
    }),
  ),
);

const proxyConfig = Schema.is(
  Schema.Struct({
    model_provider: Schema.Literal("cliproxyapi"),
    model_providers: Schema.Struct({
      cliproxyapi: Schema.Struct({ requires_openai_auth: Schema.Literal(false) }),
    }),
    chatgpt_base_url: Schema.Literals([
      "https://chatgpt.com/backend-api/",
      "https://chatgpt.com/backend-api",
    ]),
    cli_auth_credentials_store: Schema.Literal("ephemeral"),
  }),
);

// CLIProxyAPI owns OAuth refresh. Re-read the selected file when Codex asks for a new
// access token, but never switch workspaces in an existing app-server session.
export const loginCodexApps = Effect.fn("loginCodexApps")(function* (
  client: CodexAppServerClient["Service"],
  fs: FileSystem.FileSystem,
  path: string,
) {
  const { config } = yield* client.request("config/read", { includeLayers: false });
  if (!proxyConfig(config)) {
    return yield* Effect.logWarning(
      "Skipping Codex Apps login because the proxy configuration is incompatible.",
    );
  }
  const unavailable = CodexAppServerRequestError.internalError(
    "Codex Apps credential unavailable.",
  );
  const read = Effect.gen(function* () {
    const credential = yield* fs.readFileString(path).pipe(
      Effect.flatMap(decodeCredential),
      Effect.mapError(() => unavailable),
    );
    const now = yield* Clock.currentTimeMillis;
    if (credential.disabled || !(Date.parse(credential.expired) > now)) return yield* unavailable;
    return {
      accessToken: credential.access_token,
      chatgptAccountId: credential.account_id,
      chatgptPlanType: credential.plan_type ?? null,
    };
  });
  const tokens = yield* read;
  const accountId = tokens.chatgptAccountId;
  yield* client.handleServerRequest("account/chatgptAuthTokens/refresh", ({ previousAccountId }) =>
    Effect.gen(function* () {
      if (previousAccountId != null && previousAccountId !== accountId) return yield* unavailable;
      const updated = yield* read;
      if (updated.chatgptAccountId !== accountId) return yield* unavailable;
      return updated;
    }),
  );
  yield* client.request("account/login/start", { type: "chatgptAuthTokens", ...tokens });
});
