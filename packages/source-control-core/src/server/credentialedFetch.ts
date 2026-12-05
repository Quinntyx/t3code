import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";

/**
 * Where a credential may go: one origin, or one exact path on it. Every credentialed request T3
 * makes for MCP servers goes through {@link credentialedFetch}, so call sites never set these
 * headers themselves and no request path can carry them elsewhere.
 */
export interface CredentialBinding {
  /** Scheme, host and port, such as `https://api.github.com`. */
  readonly origin: string;
  /** Only this exact path, as for an MCP endpoint; the whole origin when absent. */
  readonly pathname?: string | undefined;
  /** Read for each request, so a credential that is renewed meanwhile goes out current. */
  readonly headers:
    | Readonly<Record<string, string>>
    | (() => Promise<Readonly<Record<string, string>>>);
}

const MAX_REDIRECTS = 5;

/** A request this module would not send, in fixed words a caller may show. */
export class RefusedRequest extends TypeError {}

const isRedirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

const isLoopback = (url: URL) =>
  url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";

const PRIVATE_IPV4 = [
  /^127\./u,
  /^10\./u,
  /^192\.168\./u,
  /^169\.254\./u,
  /^172\.(1[6-9]|2\d|3[01])\./u,
  /^0\./u,
];

/**
 * HTTPS to a host that is not this machine or a private network, by name or address literal: where
 * an address a listing names may be fetched. A name that resolves to a private address is not
 * caught, which is as far as a check without DNS goes.
 */
export const isPublicAddress = (url: URL) => {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  if (PRIVATE_IPV4.some((range) => range.test(host))) return false;
  return !(
    host === "::1" ||
    host === "::" ||
    /^(fc|fd|fe8|fe9|fea|feb)/u.test(host) ||
    host.startsWith("::ffff:")
  );
};

/** HTTPS, or plain HTTP to this machine: where a credential or a sign-in may go unbound. */
export const isSecureAddress = (url: URL) =>
  url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url));

/** Plain HTTP reaches only this machine, or the binding's own origin when the user serves it so. */
const allowedScheme = (binding: CredentialBinding, url: URL) =>
  url.protocol === "https:" ||
  (url.protocol === "http:" && (isLoopback(url) || url.origin === binding.origin));

const within = (binding: CredentialBinding, url: URL) =>
  url.origin === binding.origin &&
  (binding.pathname === undefined || url.pathname === binding.pathname);

/**
 * `fetch` that adds `binding.headers` only to requests inside the binding and follows redirects
 * itself, judging every hop again. The caller's own headers go only to the first address's
 * origin. Every hop must use HTTPS, except to this machine or the binding's own plain-HTTP
 * origin; a redirect from HTTPS to HTTP, or of a request other than GET or HEAD, is refused.
 */
export const credentialedFetch =
  (binding: CredentialBinding, base: typeof globalThis.fetch = globalThis.fetch) =>
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new RefusedRequest("A credentialed request takes an address, not a Request.");
    }
    const first = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let url = first;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (url.username !== "" || url.password !== "") {
        throw new RefusedRequest("A request address must not embed credentials.");
      }
      if (!allowedScheme(binding, url)) {
        throw new RefusedRequest("The server needs a plain-HTTP request, which T3 Code refuses.");
      }
      const headers = new Headers(url.origin === first.origin ? init?.headers : undefined);
      if (within(binding, url)) {
        const bound =
          typeof binding.headers === "function" ? await binding.headers() : binding.headers;
        for (const [name, value] of Object.entries(bound)) headers.set(name, value);
      }
      const response = await base(url, { ...init, headers, redirect: "manual" });
      const location = response.headers.get("location");
      if (!isRedirect(response.status) || location === null) return response;
      await response.body?.cancel();
      const next = new URL(location, url);
      if (method !== "GET" && method !== "HEAD") {
        throw new RefusedRequest(
          "The server redirects this address. Use the address it redirects to, such as one with a trailing slash.",
        );
      }
      if (url.protocol === "https:" && next.protocol !== "https:") {
        throw new RefusedRequest("The server redirects to plain HTTP, which T3 Code refuses.");
      }
      url = next;
    }
    throw new RefusedRequest("The server redirects too many times.");
  };

/**
 * Runs `effect` with the fetch-based HTTP client sending `binding` through
 * {@link credentialedFetch}, and with no request URLs in traces, since a signed redirect address
 * is a credential too. Any other HTTP client gets no credential at all.
 */
export const withCredential =
  (binding: CredentialBinding | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Effect.service(FetchHttpClient.Fetch), (base) =>
      effect.pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          credentialedFetch(binding ?? { origin: "null", headers: {} }, base) as typeof fetch,
        ),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      ),
    );
