import { McpCatalogError } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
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
 * Downloads at most `maxBytes` from `url`, following redirects itself. Credential headers go only
 * to requests whose origin is exactly `credentials.origin` (the forge's own, scheme included), and
 * every address must be HTTPS except that origin when the forge itself is served over plain HTTP.
 */
export const downloadMcpArtifact = Effect.fn("McpDownload.downloadMcpArtifact")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: URL;
  readonly credentials?:
    | { readonly origin: string; readonly headers: Readonly<Record<string, string>> }
    | undefined;
  readonly maxBytes: number;
  /** Names the source in messages, such as "GitHub" or "the registry". */
  readonly label: string;
}) {
  const forgeOrigin = input.credentials?.origin;
  let url = input.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (url.username !== "" || url.password !== "") {
      return yield* failed("A download address must not embed credentials.");
    }
    if (url.protocol !== "https:" && url.origin !== forgeOrigin) {
      return yield* failed(`${input.label} sent the download to a non-HTTPS address.`);
    }
    const request = HttpClientRequest.get(url.toString()).pipe(
      HttpClientRequest.setHeaders(
        url.origin === forgeOrigin ? (input.credentials?.headers ?? {}) : {},
      ),
    );
    const answered = yield* input.httpClient.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      // A signed redirect address is a credential, so these requests leave no URL in traces.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeoutOption(DOWNLOAD_TIMEOUT),
      Effect.mapError(() => failed(`Could not reach ${input.label} for the download.`)),
    );
    if (Option.isNone(answered)) return yield* failed(`${input.label} did not answer in time.`);
    const response = answered.value;
    if (isRedirect(response.status)) {
      const next = URL.parse(response.headers["location"] ?? "", url.href);
      if (next === null)
        return yield* failed(`${input.label} redirected to an unreadable address.`);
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
