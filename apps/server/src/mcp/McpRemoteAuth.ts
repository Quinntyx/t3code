import { McpServerSignInError } from "@t3tools/contracts";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type {
  AuthorizationServerMetadata,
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
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  credentialedFetch,
  isSecureAddress,
  RefusedRequest,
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

/**
 * Where a sign-in was made and how to renew it, all fixed when the user signed in: renewal goes to
 * the token endpoint found then, so a refresh token never follows discovery somewhere else.
 */
interface Grant {
  readonly authorizationServer: string;
  readonly metadata?: AuthorizationServerMetadata | undefined;
  readonly client: OAuthClientInformationMixed;
  /** The resource indicator sent at sign-in, sent again on renewal. */
  readonly resourceIndicator?: string | undefined;
  /** Where the server's challenge said its resource metadata is, for the next sign-in. */
  readonly resourceMetadataUrl?: string | undefined;
}

/** One registered server's sign-in, valid only for the endpoint it was made for. */
interface StoredSignIn extends Grant {
  readonly resource: string;
  readonly tokens: OAuthTokens;
}

interface PendingSignIn extends Grant {
  readonly resource: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly expiresAt: number;
}

/** What a refused request's challenge said, for the next sign-in to that endpoint. */
interface Challenge {
  readonly resource: string;
  readonly resourceMetadataUrl?: URL | undefined;
  readonly scope?: string | undefined;
}

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Each scope in either space-separated list, once. */
const scopeUnion = (left: string | undefined, right: string | undefined) => {
  const scopes = new Set(`${left ?? ""} ${right ?? ""}`.split(/\s+/u).filter(Boolean));
  return scopes.size === 0 ? undefined : [...scopes].join(" ");
};

/**
 * OAuth for registered remote MCP servers, held by the environment that connects to them. Only
 * `start` and `complete`, which the user drives, discover, register a client or ask for approval;
 * a connection only sends its token and renews it at the endpoint stored at sign-in. One lock per
 * server orders sign-in, renewal and sign-out, so none of them writes over another.
 */
export class McpRemoteAuth extends Context.Service<
  McpRemoteAuth,
  {
    /** The sign-in a connection to `resource` sends and renews. */
    readonly connection: (id: string, resource: string) => Effect.Effect<RemoteSignIn>;
    /** Whether `forget` has a sign-in to delete, whatever endpoint it was made for. */
    readonly signedIn: (id: string) => Effect.Effect<boolean>;
    /** The page to approve a new sign-in on. */
    readonly start: (id: string, resource: string) => Effect.Effect<string, McpServerSignInError>;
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

/** A renewal that failed: refused, so only signing in again helps, or the server was unreachable. */
class RenewalFailed extends Schema.TaggedError<RenewalFailed>()("RenewalFailed", {
  refused: Schema.Boolean,
}) {}

/** Only the OAuth error code is shown: the server's own text may echo what it was sent. */
const authFailure = (cause: unknown) =>
  signInError(
    cause instanceof OAuthError && /^[a-z_]{1,64}$/u.test(cause.errorCode)
      ? `The server refused the sign-in (${cause.errorCode}).`
      : cause instanceof RefusedRequest
        ? cause.message
        : "The sign-in could not be completed. Check the server's address and try again.",
  );

const OAUTH_REQUEST_TIMEOUT_MS = 30_000;
const unboundFetch = credentialedFetch({ origin: "null", headers: {} });

/**
 * Codes, verifiers and refresh tokens travel in request bodies, so a redirect of one is refused.
 * Each request has a deadline: it can hold a server's sign-in lock, which sign-out waits on.
 */
const oauthFetch: typeof unboundFetch = (input, init) => {
  const deadline = AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS);
  return unboundFetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
  });
};

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  // Several may wait at once, one per browser that started a sign-in; the callback's state says which.
  const pending = new Map<string, ReadonlyArray<PendingSignIn>>();
  const challenges = new Map<string, Challenge>();
  // Counts sign-outs per id, so a sign-in still discovering when one lands is not kept.
  const signOuts = new Map<string, number>();
  // Whether each id holds tokens, kept as this service writes them: every state snapshot asks.
  const holding = new Map<string, boolean>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const locked =
    (id: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      let lock = locks.get(id);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(id, lock);
      }
      return lock.withPermits(1)(effect);
    };

  /** The sign-in stored for `id`, whatever endpoint it was made for. */
  const read = (id: string) =>
    secrets.get(registeredMcpOAuthSecretName(id)).pipe(
      Effect.map((bytes) =>
        Option.isNone(bytes)
          ? undefined
          : (Option.getOrUndefined(decodeStored(new TextDecoder().decode(bytes.value))) as
              | StoredSignIn
              | undefined),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const write = Effect.fn("McpRemoteAuth.write")(function* (id: string, stored: StoredSignIn) {
    yield* secrets.set(
      registeredMcpOAuthSecretName(id),
      new TextEncoder().encode(yield* encodeStored(stored)),
    );
    holding.set(id, true);
  }, Effect.orDie);

  /** Renews `id`'s token at the endpoint stored at sign-in, unless another request just did. */
  const renew = (id: string, resource: string, refused: string | undefined) =>
    locked(id)(
      Effect.gen(function* () {
        const stored = yield* read(id);
        if (stored === undefined || stored.resource !== resource) {
          return yield* new RenewalFailed({ refused: true });
        }
        // Another connection renewed it meanwhile; a refresh token is often good only once.
        if (stored.tokens.access_token !== refused) return stored.tokens.access_token;
        const refreshToken = stored.tokens.refresh_token;
        if (refreshToken === undefined) return yield* new RenewalFailed({ refused: true });
        const tokens = yield* Effect.tryPromise({
          try: () =>
            refreshAuthorization(stored.authorizationServer, {
              ...(stored.metadata === undefined ? {} : { metadata: stored.metadata }),
              clientInformation: stored.client,
              refreshToken,
              ...(stored.resourceIndicator === undefined
                ? {}
                : { resource: stored.resourceIndicator }),
              fetchFn: oauthFetch,
            }),
          catch: (cause) =>
            new RenewalFailed({
              refused:
                (cause instanceof OAuthError && !(cause instanceof ServerError)) ||
                cause instanceof RefusedRequest,
            }),
        });
        yield* write(id, { ...stored, tokens });
        return tokens.access_token;
      }),
    );

  const connection = Effect.fn("McpRemoteAuth.connection")(function* (
    id: string,
    resource: string,
  ) {
    const stored = yield* read(id);
    // Read once and kept: every request sends it, and only `refresh` replaces it.
    let token = stored?.resource === resource ? stored.tokens.access_token : undefined;
    return {
      accessToken: () => token,
      refresh: async () => {
        const renewed = await run(
          renew(id, resource, token).pipe(
            Effect.match({ onFailure: (failed) => failed, onSuccess: (next) => ({ next }) }),
          ),
        );
        if ("next" in renewed) {
          token = renewed.next;
          return;
        }
        // An outage may pass, so the connection stays; anything refused means signing in again.
        throw renewed.refused
          ? new UnauthorizedError("Sign in again.")
          : new TypeError("The sign-in server could not be reached.");
      },
      refused: (challenge) => {
        const known = challenges.get(id);
        const seen = known?.resource === resource ? known : undefined;
        challenges.set(id, {
          resource,
          resourceMetadataUrl: challenge.resourceMetadataUrl ?? seen?.resourceMetadataUrl,
          scope: scopeUnion(seen?.scope, challenge.scope),
        });
      },
    } satisfies RemoteSignIn;
  });

  const start = Effect.fn("McpRemoteAuth.start")(function* (id: string, resource: string) {
    const signedOutBefore = signOuts.get(id) ?? 0;
    const previous = yield* read(id);
    // Hints from another endpoint, as before an update moved it, describe that endpoint only.
    const known = challenges.get(id);
    const seen = known?.resource === resource ? known : undefined;
    const remembered =
      seen?.resourceMetadataUrl ??
      (previous?.resource === resource ? previous.resourceMetadataUrl : undefined);
    const challenge = {
      ...(remembered === undefined ? {} : { resourceMetadataUrl: new URL(remembered) }),
      scope: seen?.scope,
    };
    const state = (yield* random.uuidV4()).replaceAll("-", "");
    const now = yield* Clock.currentTimeMillis;
    const flow = yield* Effect.tryPromise({
      try: async (): Promise<PendingSignIn & { readonly authorizationUrl: URL }> => {
        const info = await discoverOAuthServerInfo(resource, {
          ...(challenge.resourceMetadataUrl === undefined
            ? {}
            : { resourceMetadataUrl: challenge.resourceMetadataUrl }),
          fetchFn: oauthFetch,
        });
        const named = info.resourceMetadata?.resource;
        // A resource's metadata may only describe the endpoint it was fetched for, or a parent.
        if (
          named !== undefined &&
          !checkResourceAllowed({ requestedResource: resource, configuredResource: named })
        ) {
          throw new RefusedRequest("The server's sign-in metadata names another server.");
        }
        const scope =
          challenge.scope ?? info.resourceMetadata?.scopes_supported?.join(" ") ?? undefined;
        const metadata = info.authorizationServerMetadata;
        const client =
          previous?.authorizationServer === info.authorizationServerUrl
            ? previous.client
            : await registerClient(info.authorizationServerUrl, {
                ...(metadata === undefined ? {} : { metadata }),
                // A server that advertises no refresh grant may refuse a client asking for one.
                clientMetadata:
                  metadata?.grant_types_supported === undefined ||
                  metadata.grant_types_supported.includes("refresh_token")
                    ? CLIENT_METADATA
                    : { ...CLIENT_METADATA, grant_types: ["authorization_code"] },
                ...(scope === undefined ? {} : { scope }),
                fetchFn: oauthFetch,
              });
        const { authorizationUrl, codeVerifier } = await startAuthorization(
          info.authorizationServerUrl,
          {
            ...(metadata === undefined ? {} : { metadata }),
            clientInformation: client,
            redirectUrl: MCP_OAUTH_REDIRECT_URL,
            ...(scope === undefined ? {} : { scope }),
            state,
            ...(named === undefined ? {} : { resource: named }),
          },
        );
        return {
          resource,
          authorizationServer: info.authorizationServerUrl,
          metadata,
          client,
          resourceIndicator: named,
          resourceMetadataUrl: challenge.resourceMetadataUrl?.href,
          state,
          codeVerifier,
          expiresAt: now + PENDING_TTL_MS,
          authorizationUrl,
        };
      },
      catch: authFailure,
    });
    // The user types their password there, so it gets the same rule as a request T3 makes.
    if (!isSecureAddress(flow.authorizationUrl)) {
      return yield* signInError("The server's sign-in page is not on HTTPS.");
    }
    const { authorizationUrl, ...kept } = flow;
    yield* locked(id)(
      Effect.gen(function* () {
        if ((signOuts.get(id) ?? 0) !== signedOutBefore) {
          return yield* signInError(
            "The server was signed out meanwhile. Start the sign-in again.",
          );
        }
        pending.set(id, [...(pending.get(id) ?? []).filter((open) => open.expiresAt >= now), kept]);
      }),
    );
    return authorizationUrl.toString();
  });

  const complete = Effect.fn("McpRemoteAuth.complete")(function* (
    id: string,
    resource: string,
    callbackUrl: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* locked(id)(
      Effect.gen(function* () {
        const live = (pending.get(id) ?? []).filter((flow) => flow.expiresAt >= now);
        const open = live.filter((flow) => flow.resource === resource);
        if (open.length === 0) {
          return yield* signInError(
            live.length > 0
              ? "The server's address changed since this sign-in started. Start it again."
              : "This sign-in expired. Start it again.",
          );
        }
        const answered = open.flatMap((flow) => {
          try {
            return [
              { flow, callback: oauthCallbackUrl(callbackUrl, MCP_OAUTH_REDIRECT_URL, flow.state) },
            ];
          } catch {
            return [];
          }
        })[0];
        if (answered === undefined) {
          return yield* signInError("That address does not belong to this sign-in.");
        }
        const { flow, callback } = answered;
        // Only this attempt is used up; one started from another browser can still finish.
        pending.set(
          id,
          (pending.get(id) ?? []).filter((open) => open.state !== flow.state),
        );
        const denied = callback.searchParams.get("error");
        if (denied !== null) {
          return yield* signInError(
            /^[a-z_]{1,64}$/u.test(denied)
              ? `The sign-in was not approved (${denied}).`
              : "The sign-in was not approved.",
          );
        }
        const tokens = yield* Effect.tryPromise({
          try: () =>
            exchangeAuthorization(flow.authorizationServer, {
              ...(flow.metadata === undefined ? {} : { metadata: flow.metadata }),
              clientInformation: flow.client,
              authorizationCode: callback.searchParams.get("code") ?? "",
              codeVerifier: flow.codeVerifier,
              redirectUri: MCP_OAUTH_REDIRECT_URL,
              ...(flow.resourceIndicator === undefined ? {} : { resource: flow.resourceIndicator }),
              fetchFn: oauthFetch,
            }),
          catch: authFailure,
        });
        const { state: _state, codeVerifier: _verifier, expiresAt: _expires, ...grant } = flow;
        yield* write(id, { ...grant, tokens });
        challenges.delete(id);
      }),
    );
  });

  const forget = Effect.fn("McpRemoteAuth.forget")(function* (id: string) {
    yield* locked(id)(
      Effect.gen(function* () {
        pending.delete(id);
        challenges.delete(id);
        signOuts.set(id, (signOuts.get(id) ?? 0) + 1);
        yield* secrets
          .remove(registeredMcpOAuthSecretName(id))
          .pipe(Effect.mapError(() => signInError("The stored sign-in could not be deleted.")));
        holding.set(id, false);
      }),
    );
  });

  return McpRemoteAuth.of({
    connection,
    signedIn: Effect.fn("McpRemoteAuth.signedIn")(function* (id) {
      const known = holding.get(id);
      if (known !== undefined) return known;
      const held = (yield* read(id)) !== undefined;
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
  ServerSecretStore.ServerSecretStore | SecureRandom.SecureRandom
> = Layer.effect(McpRemoteAuth, make);
