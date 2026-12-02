import { McpServerSignInError } from "@t3tools/contracts";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import {
  auth,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  type OAuthClientProvider,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  credentialedFetch,
  isSecureAddress,
  withCredential,
} from "@t3tools/source-control-core/server/credentialedFetch";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { RemoteSignIn } from "./RemoteMcpConnection.ts";
import { registeredMcpOAuthSecretName } from "../settingsSecrets.ts";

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
  /** Scope a request was refused for, asked for at the next sign-in. */
  readonly scope?: string | undefined;
}

/** Each scope in either space-separated list, once. */
const scopeUnion = (left: string | undefined, right: string | undefined) => {
  const scopes = new Set(`${left ?? ""} ${right ?? ""}`.split(/\s+/u).filter(Boolean));
  return scopes.size === 0 ? undefined : [...scopes].join(" ");
};

interface PendingSignIn {
  readonly resource: string;
  /** What the server's own challenge named, used again when the code is exchanged. */
  readonly challenge: { readonly resourceMetadataUrl?: URL; readonly scope?: string };
  readonly state: string;
  readonly expiresAt: number;
  /** The sign-in generation it started under; a sign-out since then voids it. */
  readonly generation: number;
  verifier?: string | undefined;
}

const secretName = registeredMcpOAuthSecretName;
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
    /** The sign-in an unattended connection sends, or none when `id` has none for `resource`. */
    readonly connection: (id: string, resource: string) => Effect.Effect<RemoteSignIn | undefined>;
    /** Whether `forget` has a sign-in to delete, whatever endpoint it was made for. */
    readonly signedIn: (id: string) => Effect.Effect<boolean>;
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
    /** Fails when the stored sign-in could not be deleted, so it is still there. */
    readonly forget: (id: string) => Effect.Effect<void, McpServerSignInError>;
  }
>()("t3/mcp/McpRemoteAuth") {}

const signInError = (message: string) => new McpServerSignInError({ message });

/** Only the OAuth error code is shown: the server's own text may echo what it was sent. */
const authFailure = (cause: unknown) =>
  signInError(
    cause instanceof OAuthError && /^[a-z_]{1,64}$/u.test(cause.errorCode)
      ? `The server refused the sign-in (${cause.errorCode}).`
      : "The sign-in could not be completed. Check the server's address and try again.",
  );

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t3-code", version: "1" },
  },
});

/**
 * The metadata address and scope a server names in its `WWW-Authenticate` challenge, which a
 * client must use over the well-known address when present.
 */
const readChallenge = (http: HttpClient.HttpClient, resource: string) =>
  http
    .execute(
      HttpClientRequest.post(resource).pipe(
        HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        HttpClientRequest.bodyText(INITIALIZE, "application/json"),
      ),
    )
    .pipe(
      // The endpoint can carry a secret path or query value, so the probe leaves no URL in traces.
      withCredential(undefined),
      Effect.map((response): PendingSignIn["challenge"] => {
        const header = response.headers["www-authenticate"];
        if (response.status !== 401 || header === undefined) return {};
        // The SDK reads the challenge from a fetch Response; only the header matters to it.
        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(
          new Response(null, { status: 401, headers: { "www-authenticate": header } }),
        );
        return {
          ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
          ...(scope === undefined ? {} : { scope }),
        };
      }),
      Effect.orElseSucceed((): PendingSignIn["challenge"] => ({})),
    );

// Codes, verifiers and refresh tokens travel in request bodies, so a redirect of one is refused.
const oauthFetch = credentialedFetch({ origin: "null", headers: {} });

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const pending = new Map<string, PendingSignIn>();
  // Bumped by `forget`, so a refresh that finishes afterwards cannot write its tokens back. Each
  // write checks it and stores under one lock, so a check cannot pass just before a sign-out.
  const generations = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const writes = yield* Semaphore.make(1);
  // Whether each id holds tokens, kept as this service writes them: every state snapshot asks.
  const holding = new Map<string, boolean>();

  /** The sign-in stored for `id`, whatever endpoint it was made for. */
  const readAny = (id: string) =>
    secrets.get(secretName(id)).pipe(
      Effect.map((bytes) =>
        Option.isNone(bytes)
          ? undefined
          : (Option.getOrUndefined(decodeStored(new TextDecoder().decode(bytes.value))) as
              | StoredSignIn
              | undefined),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const read = (id: string, resource: string) =>
    readAny(id).pipe(Effect.map((stored) => (stored?.resource === resource ? stored : undefined)));

  const generationOf = (id: string) =>
    Ref.get(generations).pipe(Effect.map((all) => all.get(id) ?? 0));

  const update = Effect.fn("McpRemoteAuth.update")(function* (
    id: string,
    resource: string,
    generation: number,
    change: (stored: StoredSignIn) => StoredSignIn,
  ) {
    yield* writes.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* generationOf(id)) !== generation) return;
        const changed = change((yield* read(id, resource)) ?? { resource });
        yield* secrets.set(secretName(id), new TextEncoder().encode(yield* encodeStored(changed)));
        holding.set(id, changed.tokens !== undefined);
      }),
    );
  }, Effect.orDie);

  /** The provider for a sign-in the user started; nothing unattended uses one. */
  const provider = (
    id: string,
    resource: string,
    generation: number,
    flow: PendingSignIn,
    onRedirect: (url: URL) => void,
  ): OAuthClientProvider => ({
    get redirectUrl() {
      return MCP_OAUTH_REDIRECT_URL;
    },
    get clientMetadata() {
      return CLIENT_METADATA;
    },
    state: () => flow.state,
    clientInformation: () => run(read(id, resource).pipe(Effect.map((s) => s?.clientInformation))),
    saveClientInformation: (clientInformation) =>
      run(update(id, resource, generation, (s) => ({ ...s, clientInformation }))),
    tokens: () => run(read(id, resource).pipe(Effect.map((s) => s?.tokens))),
    saveTokens: (tokens) => run(update(id, resource, generation, (s) => ({ ...s, tokens }))),
    redirectToAuthorization: onRedirect,
    saveCodeVerifier: (verifier) => {
      flow.verifier = verifier;
    },
    codeVerifier: () => {
      if (flow.verifier === undefined) throw new Error("No sign-in is in progress.");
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

  const connection = Effect.fn("McpRemoteAuth.connection")(function* (
    id: string,
    resource: string,
  ) {
    // Every operation takes its generation before anything it awaits, so a sign-out during the
    // wait invalidates it rather than lending it the new generation.
    const generation = yield* generationOf(id);
    const stored = yield* read(id, resource);
    if (stored?.tokens === undefined) return undefined;
    // Unattended, a sign-in can only be renewed: no discovery result, however it changed, can
    // register a client or send anyone to a sign-in page. Anything else means signing in again.
    return {
      accessToken: () => run(read(id, resource).pipe(Effect.map((s) => s?.tokens?.access_token))),
      refresh: async () => {
        const current = await run(read(id, resource));
        const refreshToken = current?.tokens?.refresh_token;
        const client = current?.clientInformation;
        if (refreshToken === undefined || client === undefined) {
          throw new UnauthorizedError("Sign in again.");
        }
        const challenge = await run(readChallenge(http, resource));
        const server = await discoverOAuthServerInfo(resource, {
          ...(challenge.resourceMetadataUrl === undefined
            ? {}
            : { resourceMetadataUrl: challenge.resourceMetadataUrl }),
          fetchFn: oauthFetch,
        });
        const issuer = (client as { readonly issuer?: unknown }).issuer;
        if (typeof issuer === "string" && issuer !== server.authorizationServerMetadata?.issuer) {
          throw new UnauthorizedError("Sign in again.");
        }
        const tokens = await refreshAuthorization(server.authorizationServerUrl, {
          ...(server.authorizationServerMetadata === undefined
            ? {}
            : { metadata: server.authorizationServerMetadata }),
          clientInformation: client,
          refreshToken,
          resource: server.resourceMetadata?.resource ?? resource,
          fetchFn: oauthFetch,
        }).catch((cause: unknown) => {
          // The server answered and refused: only signing in again can help.
          throw cause instanceof OAuthError ? new UnauthorizedError("Sign in again.") : cause;
        });
        await run(update(id, resource, generation, (s) => ({ ...s, tokens })));
      },
      requireScope: (scope) =>
        run(update(id, resource, generation, (s) => ({ ...s, scope: scopeUnion(s.scope, scope) }))),
    } satisfies RemoteSignIn;
  });

  const start = Effect.fn("McpRemoteAuth.start")(function* (id: string, resource: string) {
    const generation = yield* generationOf(id);
    const now = yield* Clock.currentTimeMillis;
    const asked = yield* readChallenge(http, resource);
    // A scope a request was refused for is asked for too, so signing in again grants it.
    const scope = scopeUnion(asked.scope, (yield* read(id, resource))?.scope);
    const challenge = { ...asked, ...(scope === undefined ? {} : { scope }) };
    const flow: PendingSignIn = {
      resource,
      challenge,
      generation,
      state: (yield* random.uuidV4()).replaceAll("-", ""),
      expiresAt: now + PENDING_TTL_MS,
    };
    let authorizationUrl: string | undefined;
    const result = yield* Effect.tryPromise({
      try: async () =>
        auth(
          provider(id, resource, generation, flow, (url) => {
            authorizationUrl = url.toString();
          }),
          { serverUrl: resource, ...challenge, fetchFn: oauthFetch },
        ),
      catch: authFailure,
    });
    if (result === "AUTHORIZED") return null;
    if (authorizationUrl === undefined)
      return yield* signInError("The server sent no sign-in page.");
    // The user types their password there, so it gets the same rule as a request T3 makes.
    if (!isSecureAddress(new URL(authorizationUrl))) {
      return yield* signInError("The server's sign-in page is not on HTTPS.");
    }
    if ((yield* generationOf(id)) !== generation) {
      return yield* signInError("The server was signed out meanwhile. Start the sign-in again.");
    }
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
    if (
      flow === undefined ||
      flow.resource !== resource ||
      flow.expiresAt < now ||
      flow.generation !== (yield* generationOf(id))
    ) {
      return yield* signInError("This sign-in expired. Start it again.");
    }
    const callback = yield* Effect.try({
      try: () => oauthCallbackUrl(callbackUrl, MCP_OAUTH_REDIRECT_URL, flow.state),
      catch: () => signInError("That address does not belong to this sign-in."),
    });
    pending.delete(id);
    const denied = callback.searchParams.get("error");
    if (denied !== null) {
      return yield* signInError(
        /^[a-z_]{1,64}$/u.test(denied)
          ? `The sign-in was not approved (${denied}).`
          : "The sign-in was not approved.",
      );
    }
    const generation = flow.generation;
    const result = yield* Effect.tryPromise({
      try: () =>
        auth(
          provider(id, resource, generation, flow, () => {}),
          {
            serverUrl: resource,
            ...flow.challenge,
            authorizationCode: callback.searchParams.get("code") ?? "",
            fetchFn: oauthFetch,
          },
        ),
      catch: authFailure,
    });
    if (result !== "AUTHORIZED")
      return yield* signInError("The server did not accept the sign-in.");
    // A sign-out or removal during the exchange voided it, and its tokens were not kept.
    if ((yield* generationOf(id)) !== generation) {
      return yield* signInError("The server was signed out meanwhile. Start the sign-in again.");
    }
  });

  const forget = Effect.fn("McpRemoteAuth.forget")(function* (id: string) {
    pending.delete(id);
    yield* writes.withPermits(1)(
      Ref.update(generations, (all) => new Map(all).set(id, (all.get(id) ?? 0) + 1)).pipe(
        Effect.andThen(
          secrets.remove(secretName(id)).pipe(
            Effect.mapError(() => signInError("The stored sign-in could not be deleted.")),
            Effect.tap(() => Effect.sync(() => holding.set(id, false))),
          ),
        ),
      ),
    );
  });

  return McpRemoteAuth.of({
    connection,
    signedIn: Effect.fn("McpRemoteAuth.signedIn")(function* (id) {
      const known = holding.get(id);
      if (known !== undefined) return known;
      const held = (yield* readAny(id))?.tokens !== undefined;
      // A write or sign-out that landed while this read ran knows better than the read.
      if (!holding.has(id)) holding.set(id, held);
      return held;
    }),
    start,
    complete,
    forget,
  });
});

export const layer: Layer.Layer<
  McpRemoteAuth,
  never,
  ServerSecretStore.ServerSecretStore | SecureRandom.SecureRandom | HttpClient.HttpClient
> = Layer.effect(McpRemoteAuth, make);
