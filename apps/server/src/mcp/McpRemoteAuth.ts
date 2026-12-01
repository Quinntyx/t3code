import { McpServerSignInError } from "@t3tools/contracts";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/**
 * A fixed loopback address every authorization server accepts for a native client. The browser
 * may be on another machine than the environment, so the user pastes the address it lands on.
 */
const MCP_OAUTH_REDIRECT_URL = "http://127.0.0.1:33418/callback";
const PENDING_TTL_MS = 10 * 60_000;

const CLIENT_METADATA: OAuthClientMetadata = {
  client_name: "T3 Code",
  redirect_uris: [MCP_OAUTH_REDIRECT_URL],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

/** One registered server's sign-in, valid only for the endpoint it was made for. */
interface StoredSignIn {
  readonly resource: string;
  readonly clientInformation?: OAuthClientInformationMixed | undefined;
  readonly tokens?: OAuthTokens | undefined;
}

interface PendingSignIn {
  readonly resource: string;
  readonly state: string;
  readonly expiresAt: number;
  verifier?: string | undefined;
}

const secretName = (id: string) =>
  `registered-mcp-oauth-${Buffer.from(id, "utf8").toString("base64url")}`;
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * OAuth for registered remote MCP servers, held by the environment that connects to them.
 * Tokens live in the secret store; a background connection only uses and refreshes them, so
 * only `start` and `complete`, which the user drives, register a client or ask for approval.
 */
export class McpRemoteAuth extends Context.Service<
  McpRemoteAuth,
  {
    /** A provider for an unattended connection, or none when `id` has no sign-in for `resource`. */
    readonly connectionProvider: (
      id: string,
      resource: string,
    ) => Effect.Effect<OAuthClientProvider | undefined>;
    readonly signedIn: (id: string, resource: string) => Effect.Effect<boolean>;
    /** The approval page, or null when the stored sign-in still works. */
    readonly start: (
      id: string,
      resource: string,
    ) => Effect.Effect<string | null, McpServerSignInError>;
    readonly complete: (
      id: string,
      resource: string,
      callbackUrl: string,
    ) => Effect.Effect<void, McpServerSignInError>;
    readonly forget: (id: string) => Effect.Effect<void>;
  }
>()("t3/mcp/McpRemoteAuth") {}

const signInError = (message: string) => new McpServerSignInError({ message });

/** The authorization server's reason, without anything from the request it answered. */
const authFailure = (cause: unknown) =>
  signInError(
    cause instanceof Error && cause.message.length > 0 && cause.message.length <= 300
      ? `The server refused the sign-in: ${cause.message}`
      : "The server refused the sign-in.",
  );

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const pending = new Map<string, PendingSignIn>();
  // Bumped by `forget`, so a refresh that finishes afterwards cannot write its tokens back.
  const generations = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const read = (id: string, resource: string) =>
    secrets.get(secretName(id)).pipe(
      Effect.map((bytes) =>
        Option.isNone(bytes)
          ? undefined
          : (Option.getOrUndefined(decodeStored(new TextDecoder().decode(bytes.value))) as
              | StoredSignIn
              | undefined),
      ),
      Effect.orElseSucceed(() => undefined),
      Effect.map((stored) => (stored?.resource === resource ? stored : undefined)),
    );

  const generationOf = (id: string) =>
    Ref.get(generations).pipe(Effect.map((all) => all.get(id) ?? 0));

  const update = Effect.fn("McpRemoteAuth.update")(function* (
    id: string,
    resource: string,
    generation: number,
    change: (stored: StoredSignIn) => StoredSignIn,
  ) {
    if ((yield* generationOf(id)) !== generation) return;
    const next = yield* encodeStored(change((yield* read(id, resource)) ?? { resource }));
    yield* secrets.set(secretName(id), new TextEncoder().encode(next));
  }, Effect.orDie);

  const provider = (
    id: string,
    resource: string,
    generation: number,
    flow: PendingSignIn | undefined,
    onRedirect: (url: URL) => void,
  ): OAuthClientProvider => ({
    get redirectUrl() {
      return MCP_OAUTH_REDIRECT_URL;
    },
    get clientMetadata() {
      return CLIENT_METADATA;
    },
    ...(flow === undefined ? {} : { state: () => flow.state }),
    clientInformation: () => run(read(id, resource).pipe(Effect.map((s) => s?.clientInformation))),
    saveClientInformation: (clientInformation) =>
      run(update(id, resource, generation, (s) => ({ ...s, clientInformation }))),
    tokens: () => run(read(id, resource).pipe(Effect.map((s) => s?.tokens))),
    saveTokens: (tokens) => run(update(id, resource, generation, (s) => ({ ...s, tokens }))),
    redirectToAuthorization: onRedirect,
    // An unattended connection never starts a sign-in, so it has no verifier to keep.
    saveCodeVerifier: (verifier) => {
      if (flow !== undefined) flow.verifier = verifier;
    },
    codeVerifier: () => {
      if (flow?.verifier === undefined) throw new Error("No sign-in is in progress.");
      return flow.verifier;
    },
    invalidateCredentials: (scope) =>
      run(
        update(id, resource, generation, (s) => ({
          resource: s.resource,
          ...(scope === "all" || scope === "client"
            ? {}
            : { clientInformation: s.clientInformation }),
          ...(scope === "all" || scope === "tokens" ? {} : { tokens: s.tokens }),
        })),
      ),
  });

  const connectionProvider = Effect.fn("McpRemoteAuth.connectionProvider")(function* (
    id: string,
    resource: string,
  ) {
    const stored = yield* read(id, resource);
    if (stored?.tokens === undefined) return undefined;
    return provider(id, resource, yield* generationOf(id), undefined, () => {});
  });

  const start = Effect.fn("McpRemoteAuth.start")(function* (id: string, resource: string) {
    const now = yield* Clock.currentTimeMillis;
    const flow: PendingSignIn = {
      resource,
      state: (yield* random.uuidV4()).replaceAll("-", ""),
      expiresAt: now + PENDING_TTL_MS,
    };
    let authorizationUrl: string | undefined;
    const result = yield* Effect.tryPromise({
      try: async () =>
        auth(
          provider(id, resource, await run(generationOf(id)), flow, (url) => {
            authorizationUrl = url.toString();
          }),
          { serverUrl: resource },
        ),
      catch: authFailure,
    });
    if (result === "AUTHORIZED") return null;
    if (authorizationUrl === undefined)
      return yield* signInError("The server sent no sign-in page.");
    pending.set(id, flow);
    return authorizationUrl;
  });

  const complete = Effect.fn("McpRemoteAuth.complete")(function* (
    id: string,
    resource: string,
    callbackUrl: string,
  ) {
    const flow = pending.get(id);
    const now = yield* Clock.currentTimeMillis;
    if (flow === undefined || flow.resource !== resource || flow.expiresAt < now) {
      return yield* signInError("This sign-in expired. Start it again.");
    }
    const callback = yield* Effect.try({
      try: () => oauthCallbackUrl(callbackUrl, MCP_OAUTH_REDIRECT_URL, flow.state),
      catch: () => signInError("That address does not belong to this sign-in."),
    });
    pending.delete(id);
    const denied = callback.searchParams.get("error");
    if (denied !== null) return yield* signInError(`The sign-in was not approved (${denied}).`);
    const generation = yield* generationOf(id);
    const result = yield* Effect.tryPromise({
      try: () =>
        auth(
          provider(id, resource, generation, flow, () => {}),
          {
            serverUrl: resource,
            authorizationCode: callback.searchParams.get("code") ?? "",
          },
        ),
      catch: authFailure,
    });
    if (result !== "AUTHORIZED")
      return yield* signInError("The server did not accept the sign-in.");
  });

  const forget = Effect.fn("McpRemoteAuth.forget")(function* (id: string) {
    pending.delete(id);
    yield* Ref.update(generations, (all) => new Map(all).set(id, (all.get(id) ?? 0) + 1));
    yield* secrets.remove(secretName(id)).pipe(Effect.ignore);
  });

  return McpRemoteAuth.of({
    connectionProvider,
    signedIn: Effect.fn("McpRemoteAuth.signedIn")(function* (id, resource) {
      return (yield* read(id, resource))?.tokens !== undefined;
    }),
    start,
    complete,
    forget,
  });
});

export const layer: Layer.Layer<
  McpRemoteAuth,
  never,
  ServerSecretStore.ServerSecretStore | SecureRandom.SecureRandom
> = Layer.effect(McpRemoteAuth, make);
