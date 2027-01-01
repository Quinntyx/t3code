import { it, describe, expect } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import sharp from "sharp";

import { assetFileResponse } from "../http.ts";
import * as ImagePreviewService from "./ImagePreviewService.ts";
import { openMediaFile } from "./MediaFile.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpPlatform.layer,
  ImagePreviewService.layer.pipe(Layer.provide(NodeServices.layer)),
);

async function makeNoisyPng(width: number, height: number): Promise<Uint8Array> {
  const raw = Buffer.allocUnsafe(width * height * 3);
  let state = 0x12345678;
  for (let index = 0; index < raw.length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    raw[index] = state >>> 24;
  }
  const buffer = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer();
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

describe("parseImagePreviewWidth", () => {
  it("snaps positive widths to fixed buckets and rejects invalid input", () => {
    expect(ImagePreviewService.parseImagePreviewWidth(null)).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("")).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("0")).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("-100")).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("abc")).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("99999")).toBeNull();
    expect(ImagePreviewService.parseImagePreviewWidth("320")).toBe(640);
    expect(ImagePreviewService.parseImagePreviewWidth("640")).toBe(640);
    expect(ImagePreviewService.parseImagePreviewWidth("1000")).toBe(1200);
    expect(ImagePreviewService.parseImagePreviewWidth("1200")).toBe(1200);
    expect(ImagePreviewService.parseImagePreviewWidth("2400")).toBe(1920);
  });
});

describe("ImagePreviewService", () => {
  it.layer(testLayer)(
    "resizes large PNGs to smaller WebP previews and caches by revision",
    (it) => {
      it.effect("shrinks a large high-res PNG via OpenMediaFile and skips downloads/ranges", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-image-preview-" });
          const filePath = path.join(dir, "render.png");
          const pngBytes = yield* Effect.promise(() => makeNoisyPng(2400, 1600));
          expect(pngBytes.byteLength).toBeGreaterThan(200 * 1024);
          yield* fs.writeFile(filePath, pngBytes);
          const canonicalPath = yield* fs.realPath(filePath);

          const previewFile = yield* openMediaFile(canonicalPath);
          expect(previewFile).not.toBeNull();
          const previewResponse = HttpServerResponse.toWeb(
            yield* assetFileResponse(
              { path: canonicalPath, file: previewFile!, mimeType: "image/png" },
              undefined,
              undefined,
              "GET",
              false,
              1200,
            ),
          );
          expect(previewResponse.status).toBe(200);
          expect(previewResponse.headers.get("content-type")).toBe("image/webp");
          expect(previewResponse.headers.get("x-t3-image-preview")).toBe("resized");
          const resizedBuffer = yield* Effect.promise(() => previewResponse.arrayBuffer());
          const resizedBytes = new Uint8Array(resizedBuffer);
          expect(resizedBytes.byteLength).toBeLessThan(pngBytes.byteLength / 2);

          const metadata = yield* Effect.promise(() => sharp(resizedBytes).metadata());
          expect(metadata.format).toBe("webp");
          expect(metadata.width).toBe(1200);
          expect(metadata.height).toBe(800);

          // Downloads always serve the untouched original bytes even if previewWidth is set.
          const downloadFile = yield* openMediaFile(canonicalPath);
          expect(downloadFile).not.toBeNull();
          const downloadResponse = HttpServerResponse.toWeb(
            yield* assetFileResponse(
              {
                path: canonicalPath,
                file: downloadFile!,
                mimeType: "image/png",
                download: true,
                fileName: "render.png",
              },
              undefined,
              undefined,
              "GET",
              false,
              1200,
            ),
          );
          expect(downloadResponse.headers.get("x-t3-image-preview")).toBeNull();
          const downloadBuffer = yield* Effect.promise(() => downloadResponse.arrayBuffer());
          expect(downloadBuffer.byteLength).toBe(pngBytes.byteLength);

          // Requests without previewWidth serve the untouched original PNG.
          const originalFile = yield* openMediaFile(canonicalPath);
          expect(originalFile).not.toBeNull();
          const originalResponse = HttpServerResponse.toWeb(
            yield* assetFileResponse(
              { path: canonicalPath, file: originalFile!, mimeType: "image/png" },
              undefined,
              undefined,
              "GET",
            ),
          );
          expect(originalResponse.headers.get("content-type")).toBe("image/png");
          expect(originalResponse.headers.get("x-t3-image-preview")).toBeNull();
          const originalBuffer = yield* Effect.promise(() => originalResponse.arrayBuffer());
          expect(originalBuffer.byteLength).toBe(pngBytes.byteLength);
        }),
      );

      it.effect("skips small images and SVGs without transcoding", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const preview = yield* ImagePreviewService.ImagePreviewService;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-image-preview-skip-" });

          const tinyPngPath = path.join(dir, "tiny.png");
          const tinyPng = yield* Effect.promise(() => makeNoisyPng(32, 32));
          yield* fs.writeFile(tinyPngPath, tinyPng);

          const tinyResult = yield* preview.resizeFile({
            path: tinyPngPath,
            mimeType: "image/png",
            maxDimension: 1200,
          });
          expect(tinyResult).toBeNull();

          const svgResult = yield* preview.resizeFile({
            path: tinyPngPath,
            mimeType: "image/svg+xml",
            maxDimension: 1200,
          });
          expect(svgResult).toBeNull();
        }),
      );
    },
  );
});
