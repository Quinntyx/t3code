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
  detectRasterImageMime,
  extractHtmlImageUrls,
  fetchSafeRemoteImage,
  isPublicUnicastIp,
} from "./remoteEmailImages.ts";

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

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
  expect(extracted.truncated).toBe(true);
  expect(extracted.allByUrl.has("https://cdn.example.com/21.png")).toBe(true);
  expect(detectRasterImageMime(VALID_PNG)).toBe("image/png");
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
