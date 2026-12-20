import { McpCatalogError } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { type CredentialBinding, withCredential } from "./credentialedFetch.ts";

const DOWNLOAD_TIMEOUT = Duration.seconds(60);

/** Stop at the first chunk beyond the budget. Never return a truncated manifest or bundle. */
export const readMcpBytes = Effect.fn("McpDownload.readMcpBytes")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* Stream.runForEachWhile(stream, (chunk) =>
    Effect.sync(() => {
      size += chunk.byteLength;
      if (size > maxBytes) return false;
      chunks.push(chunk);
      return true;
    }),
  );
  return size > maxBytes ? undefined : Buffer.concat(chunks, size);
});

const failed = (message: string) => new McpCatalogError({ reason: "unavailable", message });

/** Downloads at most `maxBytes` from `url`, with `credential` sent only inside its binding. */
export const downloadMcpArtifact = Effect.fn("McpDownload.downloadMcpArtifact")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: URL;
  readonly credential?: CredentialBinding | undefined;
  readonly maxBytes: number;
  /** Names the source in messages, such as "GitHub" or "the registry". */
  readonly label: string;
}) {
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
  const read = yield* readMcpBytes(response.stream, input.maxBytes).pipe(
    Effect.mapError(() => failed(`The download from ${input.label} broke off.`)),
    Effect.timeoutOption(DOWNLOAD_TIMEOUT),
  );
  if (Option.isNone(read)) return yield* failed(`The download from ${input.label} timed out.`);
  if (read.value === undefined) {
    return yield* failed(
      `The download is larger than ${Math.round(input.maxBytes / 2 ** 20)} MiB.`,
    );
  }
  return read.value;
});
