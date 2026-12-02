import { McpCatalogError } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type CredentialBinding, withCredential } from "./credentialedFetch.ts";

const DOWNLOAD_TIMEOUT = Duration.seconds(60);

const isMcpCatalogError = Schema.is(McpCatalogError);
const failed = (message: string) => new McpCatalogError({ reason: "unavailable", message });

/**
 * Downloads at most `maxBytes` from `url`, with `credential` sent only inside its binding. A
 * download must use HTTPS unless it starts at the credential's own origin, for a forge the user
 * serves over plain HTTP.
 */
export const downloadMcpArtifact = Effect.fn("McpDownload.downloadMcpArtifact")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: URL;
  readonly credential?: CredentialBinding | undefined;
  readonly maxBytes: number;
  /** Names the source in messages, such as "GitHub" or "the registry". */
  readonly label: string;
}) {
  if (input.url.protocol !== "https:" && input.url.origin !== input.credential?.origin) {
    return yield* failed(`${input.label} offered the download over plain HTTP.`);
  }
  const answered = yield* input.httpClient.get(input.url.toString()).pipe(
    withCredential(input.credential),
    Effect.timeoutOption(DOWNLOAD_TIMEOUT),
    Effect.mapError(() => failed(`Could not download from ${input.label}.`)),
  );
  if (Option.isNone(answered)) return yield* failed(`${input.label} did not answer in time.`);
  const response = answered.value;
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
});
