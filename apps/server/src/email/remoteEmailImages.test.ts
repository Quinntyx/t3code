// @effect-diagnostics nodeBuiltinImport:off -- Exercises the real Node HTTP socket boundary against a local test server.
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import {
  createSharedByteBudget,
  decodeHtmlEntitiesBasic,
  extractHtmlImageUrls,
  extractHtmlImageUrlsFromParts,
  fetchSafeRemoteImage,
  isPublicUnicastIp,
} from "./remoteEmailImages.ts";
import { detectRasterImageMime, visionImageMime } from "./emailVision.ts";

const VALID_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
    "base64",
  ),
);

const withLocalServer = <A, E>(
  handler: NodeHttp.RequestListener,
  run: (baseUrl: string) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.callback<{ readonly server: NodeHttp.Server; readonly baseUrl: string }>((resume) => {
      const server = NodeHttp.createServer(handler);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        resume(Effect.succeed({ server, baseUrl: `http://127.0.0.1:${port}` }));
      });
    }),
    ({ baseUrl }) => run(baseUrl),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections?.();
        server.close(() => resume(Effect.void));
      }),
  );

it("enforces strict IPv4/IPv6 SSRF allowlist, single-pass entity decoding, and standard ports", () => {
  // Blocked IPv4 & IPv6 special-use ranges
  for (const blocked of [
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.88.99.1",
    "192.168.1.10",
    "::",
    "::1",
    "::127.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:0:127.0.0.1",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "2002:7f00:1::1",
    "2001::1",
    "2001:db8::1",
    "3fff::1",
    "fc00::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
  ]) {
    expect(isPublicUnicastIp(blocked), blocked).toBe(false);
  }

  // Allowed public unicast IPv4 & IPv6
  for (const allowed of [
    "93.184.216.34",
    "::ffff:93.184.216.34",
    "2606:2800:220:1:248:1893:25c8:1946",
  ]) {
    expect(isPublicUnicastIp(allowed), allowed).toBe(true);
  }

  // Single-pass HTML entity decoding (no double-decode of &amp;#65;)
  expect(decodeHtmlEntitiesBasic("https://a.test/?a=1&amp;b=2&amp;#65;")).toBe(
    "https://a.test/?a=1&b=2&#65;",
  );

  // Listing caps at 20 while retaining all URLs in allByUrl and setting truncated: true
  const manyImgs = Array.from(
    { length: 22 },
    (_, idx) => `<img src="https://cdn.example.com/${idx + 1}.png" alt="img-${idx + 1}">`,
  ).join("");
  const extracted = extractHtmlImageUrls(manyImgs);
  expect(extracted.listed).toHaveLength(20);
  expect(extracted.allByUrl.size).toBe(22);
  expect(extracted.truncated).toBe(true);

  // HTML5 tokenizer skips comments, raw-text/RCDATA blocks, and src= inside other attributes,
  // while parsing real <img> tags with > inside quoted attribute values.
  const trickyHtml = [
    "İ<style>body{}</style>",
    '<!-- <img src="https://comment.example/secret.png"> -->',
    '<script>const x = "<img src=\\"https://script.example/a.png\\">";</script>',
    '<style>/* <img src="https://style.example/b.png"> */</style>',
    '<style/><img src="https://selfclose-style.example/d.png"></style>',
    '<textarea><img src="https://textarea.example/c.png"></textarea>',
    '<img data-note=\'src="https://fake.example/attr.png"\' alt="a > b" src="https://real.example/ok.png">',
  ].join("\n");
  expect(extractHtmlImageUrls('<img src src="https://ignored.example/a">').listed).toEqual([]);
  const tricky = extractHtmlImageUrls(trickyHtml);
  expect(tricky.listed).toEqual([{ url: "https://real.example/ok.png", alt: "a > b" }]);

  // Linear scanning over many repeated raw-text elements (no O(N^2) full-document lowercasing).
  const manyScripts = `${"<script></script>".repeat(5_000)}<img src="https://linear.example/ok.png">`;
  expect(extractHtmlImageUrls(manyScripts).listed).toEqual([
    { url: "https://linear.example/ok.png" },
  ]);

  expect(extracted.allByUrl.has("https://cdn.example.com/21.png")).toBe(true);
  // Strip fragments on dedup and isolate separate HTML MIME documents.
  expect(
    extractHtmlImageUrls(
      '<img src="https://cdn.example.com/a.png#1"><img src="https://cdn.example.com/a.png#2">',
    ).listed,
  ).toEqual([{ url: "https://cdn.example.com/a.png" }]);
  expect(
    extractHtmlImageUrlsFromParts([
      "<img ",
      'src="https://cross-part.example/a.png">',
      "<!-- unclosed comment in part 3",
      '<img src="https://part4.example/ok.png">',
    ]).listed,
  ).toEqual([{ url: "https://part4.example/ok.png" }]);

  expect(detectRasterImageMime(VALID_PNG)).toBe("image/png");
  expect(visionImageMime(VALID_PNG)).toBe("image/png");
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z",
    "base64",
  );
  expect(visionImageMime(jpeg)).toBe("image/jpeg");
  // Truncated JPEG missing EOI marker and truncated PNG missing IEND chunk are rejected.
  expect(visionImageMime(jpeg.subarray(0, -2))).toBeNull();
  expect(visionImageMime(VALID_PNG.subarray(0, -8))).toBeNull();
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const headerOnly = Buffer.from(
    "524946461600000057454250565038580a00000000000000000000000000",
    "hex",
  );
  expect(visionImageMime(headerOnly)).toBeNull();
  const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA", "base64");
  expect(visionImageMime(webp)).toBe("image/webp");
  expect(visionImageMime(gif)).toBe("image/gif");
  expect(visionImageMime(Buffer.from("GIF89astub!!"))).toBeNull();
  expect(visionImageMime(Buffer.from("474946383961010001000000002c3b", "hex"))).toBeNull();
  expect(visionImageMime(gif.subarray(0, -1))).toBeNull();
  expect(extractHtmlImageUrls(`<img src="https://example.org/${"é".repeat(400)}">`).listed).toEqual(
    [],
  );
});

it.effect("rejects non-standard ports by default", () =>
  Effect.gen(function* () {
    const err = yield* fetchSafeRemoteImage("https://93.184.216.34:8443/img.png").pipe(Effect.flip);
    expect(err).toContain("standard HTTP (80) or HTTPS (443)");
  }),
);

it.live(
  "handles multi-record lookup with autoSelectFamily off, redirects, streaming byte budget, overall deadline, and fiber interruption",
  () =>
    Effect.gen(function* () {
      const stalledRequestSeen = yield* Deferred.make<void>();
      const stalledRequestClosed = yield* Deferred.make<void>();

      yield* withLocalServer(
        (req, res) => {
          if (req.url === "/oversized-url") {
            res.writeHead(302, { Location: `/${"x".repeat(2048)}` });
            res.end();
            return;
          }
          if (req.url === "/truncated" || req.url === "/excessive") {
            const bytes = VALID_PNG.slice();
            if (req.url === "/excessive") bytes[16] = 1;
            res.end(req.url === "/truncated" ? bytes.subarray(0, 32) : bytes);
            return;
          }
          if (req.url === "/redirect") {
            res.writeHead(302, { Location: "/ok.png" });
            res.end("redirect body that should not be drained");
            return;
          }
          if (req.url === "/ok.png") {
            res.writeHead(200, { "Content-Type": "image/png" });
            res.end(Buffer.from(VALID_PNG));
            return;
          }
          if (req.url === "/slow-drip.png") {
            res.writeHead(200, { "Content-Type": "image/png" });
            res.write(Buffer.from(VALID_PNG.subarray(0, 8)));
            // Intentionally keep stream open without ending to exercise overall deadline.
            return;
          }
          if (req.url === "/hang.png") {
            res.writeHead(200, { "Content-Type": "image/png" });
            res.write(Buffer.from(VALID_PNG.subarray(0, 8)));
            Deferred.doneUnsafe(stalledRequestSeen, Exit.void);
            req.on("close", () => {
              Deferred.doneUnsafe(stalledRequestClosed, Exit.void);
            });
            return;
          }
          if (req.url === "/drop.png") {
            res.writeHead(200, {
              "Content-Type": "image/png",
              "Content-Length": String(VALID_PNG.byteLength),
            });
            res.write(VALID_PNG.subarray(0, 12));
            res.socket?.destroy();
            return;
          }
          res.writeHead(404);
          res.end("not found");
        },
        (baseUrl) =>
          Effect.gen(function* () {
            const parsed = new URL(baseUrl);
            const lookupMulti = async () => [
              { address: "127.0.0.1", family: 4 as const },
              { address: "127.0.0.1", family: 4 as const },
            ];

            // Multi-record lookup works cleanly with autoSelectFamily: false AND follows redirect.
            const ok = yield* fetchSafeRemoteImage(`http://img.test:${parsed.port}/redirect`, {
              allowUnsafeForTest: true,
              autoSelectFamily: false,
              lookupForTest: lookupMulti,
            });
            expect(ok.mimeType).toBe("image/png");
            expect(ok.sizeBytes).toBe(VALID_PNG.byteLength);
            for (const path of ["/truncated", "/excessive", "/oversized-url"]) {
              const budget = createSharedByteBudget(1024);
              const failure = yield* fetchSafeRemoteImage(`${baseUrl}${path}`, {
                allowUnsafeForTest: true,
                budget,
              }).pipe(Effect.flip);
              expect(failure).toContain(path === "/oversized-url" ? "URL" : "raster");
              expect(budget.reserve(1024)).toBe(true);
            }

            // Premature socket drop fails immediately (well before 10s timeout) and releases budget.
            const dropBudget = createSharedByteBudget(1024);
            const dropErr = yield* fetchSafeRemoteImage(`${baseUrl}/drop.png`, {
              allowUnsafeForTest: true,
              budget: dropBudget,
              timeoutMs: 10_000,
            }).pipe(Effect.flip);
            expect(dropErr.toLowerCase()).toMatch(/closed|aborted|reset|socket|premature/);
            expect(dropBudget.reserve(1024)).toBe(true);

            // Streaming aggregate byte budget aborts mid-read when remaining budget is too small.
            const tinyBudget = createSharedByteBudget(8);
            const overBudget = yield* fetchSafeRemoteImage(`${baseUrl}/ok.png`, {
              allowUnsafeForTest: true,
              budget: tinyBudget,
            }).pipe(Effect.flip);
            expect(overBudget).toContain("12 MiB");

            // Overall deadline aborts a slow/stalled open stream.
            const timedOut = yield* fetchSafeRemoteImage(`${baseUrl}/slow-drip.png`, {
              allowUnsafeForTest: true,
              timeoutMs: 80,
            }).pipe(Effect.flip);
            expect(timedOut).toContain("timed out");

            // Effect fiber interruption destroys the active request socket.
            const fiber = yield* fetchSafeRemoteImage(`${baseUrl}/hang.png`, {
              allowUnsafeForTest: true,
              timeoutMs: 10_000,
            }).pipe(Effect.forkChild);
            yield* Deferred.await(stalledRequestSeen);
            yield* Fiber.interrupt(fiber);
            yield* Deferred.await(stalledRequestClosed);
          }),
      );
    }),
);
