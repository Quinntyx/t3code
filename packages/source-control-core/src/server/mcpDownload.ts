import { McpCatalogError } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, type HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const DOWNLOAD_TIMEOUT = Duration.seconds(60);
const MAX_REDIRECTS = 5;

const isRedirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

const isMcpCatalogError = Schema.is(McpCatalogError);
const failed = (message: string) => new McpCatalogError({ reason: "unavailable", message });

/**
 * Downloads at most `maxBytes` from `url`, following redirects itself so `credentials` go only to
 * `url`'s own origin: once a redirect leaves it, later hops are sent without them. Only HTTPS is
 * followed, except a plain-http forge's own origin.
 */
export const downloadMcpArtifact = Effect.fn("McpDownload.downloadMcpArtifact")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: URL;
  readonly credentials?: Readonly<Record<string, string>> | undefined;
  readonly maxBytes: number;
  /** Names the source in messages, such as "GitHub" or "the registry". */
  readonly label: string;
}) {
  const origin = input.url.origin;
  let url = input.url;
  let credentialed = input.credentials !== undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (url.username !== "" || url.password !== "") {
      return yield* failed("A download address must not embed credentials.");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.origin === origin)) {
      return yield* failed(`${input.label} sent the download to a non-HTTPS address.`);
    }
    const request = HttpClientRequest.get(url.toString()).pipe(
      HttpClientRequest.setHeaders(credentialed ? (input.credentials ?? {}) : {}),
    );
    const answered = yield* input.httpClient.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeoutOption(DOWNLOAD_TIMEOUT),
      Effect.mapError(() => failed(`Could not reach ${input.label} for the download.`)),
    );
    if (Option.isNone(answered)) return yield* failed(`${input.label} did not answer in time.`);
    const response = answered.value;
    if (isRedirect(response.status)) {
      const next = URL.parse(response.headers["location"] ?? "", url.href);
      if (next === null)
        return yield* failed(`${input.label} redirected to an unreadable address.`);
      credentialed = credentialed && next.origin === origin;
      url = next;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* failed(`${input.label} answered ${response.status} for the download.`);
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    const read = yield* response.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          total += chunk.byteLength;
          if (total > input.maxBytes) {
            return Effect.fail(
              failed(`The download is larger than ${Math.round(input.maxBytes / 2 ** 20)} MiB.`),
            );
          }
          chunks.push(chunk);
          return Effect.void;
        }),
      ),
      Effect.mapError((error) =>
        isMcpCatalogError(error) ? error : failed(`The download from ${input.label} broke off.`),
      ),
      Effect.timeoutOption(DOWNLOAD_TIMEOUT),
    );
    if (Option.isNone(read)) return yield* failed(`The download from ${input.label} timed out.`);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  return yield* failed(`${input.label} redirected the download too many times.`);
});
