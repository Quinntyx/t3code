import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { downloadMcpArtifact } from "./mcpDownload.ts";

const download = (url: string, origin: string | undefined, routes: Record<string, Response>) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    const fetch = (async (input: string | URL) => {
      seen.push(String(input));
      return routes[String(input)] ?? new Response(null, { status: 404 });
    }) as typeof globalThis.fetch;
    const result = yield* downloadMcpArtifact({
      httpClient: yield* HttpClient.HttpClient,
      url: new URL(url),
      ...(origin === undefined
        ? {}
        : { credential: { origin, headers: { authorization: "token secret" } } }),
      maxBytes: 8,
      label: "the forge",
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.result);
    return { result, seen };
  }).pipe(Effect.provide(FetchHttpClient.layer));

describe("downloadMcpArtifact", () => {
  it.effect("reads a forge served over plain HTTP from its own origin", () =>
    Effect.gen(function* () {
      const { result } = yield* download("http://forge.lan:3000/a", "http://forge.lan:3000", {
        "http://forge.lan:3000/a": new Response("bundle"),
      });
      expect(result._tag === "Success" && new TextDecoder().decode(result.success)).toBe("bundle");
    }),
  );

  it.effect.each([
    { label: "a plain-HTTP address", url: "http://example.com/x.mcpb", origin: undefined },
    {
      label: "the forge's host over plain HTTP when the forge is HTTPS",
      url: "http://gitlab.example/x.mcpb",
      origin: "https://gitlab.example",
    },
  ])("refuses $label before sending anything", ({ url, origin }) =>
    Effect.gen(function* () {
      const { result, seen } = yield* download(url, origin, {});
      expect(result._tag).toBe("Failure");
      expect(seen).toEqual([]);
    }),
  );

  it.effect("stops a download larger than its limit", () =>
    Effect.gen(function* () {
      const { result } = yield* download("https://cdn.example/a", undefined, {
        "https://cdn.example/a": new Response("more than eight bytes"),
      });
      expect(result._tag === "Failure" && result.failure.message).toContain("larger than");
    }),
  );
});
