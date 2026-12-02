import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { downloadMcpArtifact } from "./mcpDownload.ts";

/** Answers each address from `routes`, recording the authorization header each request carried. */
const client = (routes: Readonly<Record<string, Response>>) => {
  const seen: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push({ url: request.url, authorization: request.headers["authorization"] });
      return HttpClientResponse.fromWeb(
        request,
        routes[request.url]?.clone() ?? new Response(null, { status: 404 }),
      );
    }),
  );
  return { httpClient, seen };
};

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const credentials = (origin: string) => ({ origin, headers: { authorization: "token secret" } });

describe("downloadMcpArtifact", () => {
  it.effect("sends a forge's credentials only to its own origin, even after a redirect", () =>
    Effect.gen(function* () {
      const { httpClient, seen } = client({
        "http://forge.lan:3000/asset": redirect("https://cdn.example/asset"),
        "https://cdn.example/asset": new Response("bundle"),
      });
      const bytes = yield* downloadMcpArtifact({
        httpClient,
        url: new URL("http://forge.lan:3000/asset"),
        credentials: credentials("http://forge.lan:3000"),
        maxBytes: 1024,
        label: "the forge",
      });
      expect(new TextDecoder().decode(bytes)).toBe("bundle");
      expect(seen).toEqual([
        { url: "http://forge.lan:3000/asset", authorization: "token secret" },
        { url: "https://cdn.example/asset", authorization: undefined },
      ]);
    }),
  );

  it.effect.each([
    { label: "a public plain-http address", url: "http://example.com/x.mcpb", forge: undefined },
    {
      // The same host over another scheme is another origin, so it gets neither HTTP nor the token.
      label: "the forge's host over plain http when the forge is https",
      url: "http://gitlab.example/x.mcpb",
      forge: "https://gitlab.example",
    },
  ])("refuses $label", ({ url, forge }) =>
    Effect.gen(function* () {
      const { httpClient, seen } = client({});
      const error = yield* Effect.flip(
        downloadMcpArtifact({
          httpClient,
          url: new URL(url),
          ...(forge === undefined ? {} : { credentials: credentials(forge) }),
          maxBytes: 1024,
          label: "the forge",
        }),
      );
      expect(error.message).toContain("non-HTTPS");
      expect(seen).toEqual([]);
    }),
  );
});
