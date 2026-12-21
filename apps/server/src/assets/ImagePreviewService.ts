// @effect-diagnostics nodeBuiltinImport:off -- sharp is an external native addon; createRequire also resolves it from a Node SEA executable.
import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { mediaFileRevision, readMediaFileBytes, type OpenMediaFile } from "./MediaFile.ts";

const IMAGE_PREVIEW_WIDTH_BUCKETS = [640, 1200, 1920] as const;

const MAX_REQUESTED_WIDTH = 16_384;
const MIN_SOURCE_BYTES_TO_RESIZE = 128 * 1024;
const MAX_SOURCE_BYTES_TO_RESIZE = 100 * 1024 * 1024;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_RESIZES = 4;
const PREVIEW_WEBP_QUALITY = 82;
const PREVIEW_WEBP_EFFORT = 2;

const RESIZABLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/tiff",
  "image/avif",
]);

export function parseImagePreviewWidth(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_REQUESTED_WIDTH) return null;
  for (const bucket of IMAGE_PREVIEW_WIDTH_BUCKETS) {
    if (parsed <= bucket) return bucket;
  }
  return IMAGE_PREVIEW_WIDTH_BUCKETS[IMAGE_PREVIEW_WIDTH_BUCKETS.length - 1] ?? 1920;
}

export function isResizableImageMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  return normalized !== undefined && RESIZABLE_IMAGE_MIME_TYPES.has(normalized);
}

export interface ImagePreviewResult {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/webp";
}

type CacheEntry =
  | { readonly kind: "hit"; readonly result: ImagePreviewResult }
  | { readonly kind: "skip" };

type ResizeOutcome =
  | { readonly kind: "hit"; readonly result: ImagePreviewResult }
  | { readonly kind: "skip" }
  | { readonly kind: "transient-error" };

type SharpFactory = (typeof import("sharp"))["default"];

const requireSharp = NodeModule.createRequire(import.meta.url);

export class ImagePreviewService extends Context.Service<
  ImagePreviewService,
  {
    readonly resizeFile: (input: {
      readonly path: string;
      readonly mimeType: string;
      readonly maxDimension: number;
      readonly file?: OpenMediaFile;
    }) => Effect.Effect<ImagePreviewResult | null>;
    readonly resizeBytes: (input: {
      readonly cacheKey: string;
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly maxDimension: number;
    }) => Effect.Effect<ImagePreviewResult | null>;
  }
>()("t3/assets/ImagePreviewService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const semaphore = Semaphore.makeUnsafe(MAX_CONCURRENT_RESIZES);
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Deferred.Deferred<ImagePreviewResult | null>>();
  let cacheBytes = 0;
  let sharpLoaded = false;
  let sharpInstance: SharpFactory | null = null;

  const loadSharp = (): SharpFactory | null => {
    if (!sharpLoaded) {
      sharpLoaded = true;
      try {
        const mod = requireSharp("sharp") as SharpFactory | { readonly default?: SharpFactory };
        sharpInstance = typeof mod === "function" ? mod : (mod.default ?? null);
      } catch {
        sharpInstance = null;
      }
    }
    return sharpInstance;
  };

  const entrySize = (entry: CacheEntry): number =>
    entry.kind === "hit" ? entry.result.bytes.byteLength : 64;

  const getCached = (key: string): CacheEntry | undefined => {
    const existing = cache.get(key);
    if (existing === undefined) return undefined;
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  };

  const putCached = (key: string, entry: CacheEntry): void => {
    const prev = cache.get(key);
    if (prev !== undefined) {
      cache.delete(key);
      cacheBytes -= entrySize(prev);
    }
    const size = entrySize(entry);
    if (size > CACHE_MAX_BYTES) return;
    cache.set(key, entry);
    cacheBytes += size;
    for (const [oldestKey, oldestEntry] of cache) {
      if (cacheBytes <= CACHE_MAX_BYTES) break;
      cache.delete(oldestKey);
      cacheBytes -= entrySize(oldestEntry);
    }
  };

  const encodePreview = Effect.fn("ImagePreviewService.encodePreview")(function* (
    sourceBytes: Uint8Array,
    maxDimension: number,
  ): Effect.fn.Return<ResizeOutcome> {
    if (
      sourceBytes.byteLength < MIN_SOURCE_BYTES_TO_RESIZE ||
      sourceBytes.byteLength > MAX_SOURCE_BYTES_TO_RESIZE
    ) {
      return { kind: "skip" };
    }
    const sharp = loadSharp();
    if (sharp === null) return { kind: "transient-error" };

    return yield* Effect.tryPromise({
      try: async (): Promise<ResizeOutcome> => {
        const metadata = await sharp(sourceBytes, { failOn: "none" }).metadata();
        // Preserve animated WebP/APNG/GIF frames by serving the untouched original.
        if ((metadata.pages ?? 1) > 1) return { kind: "skip" };

        const output = await sharp(sourceBytes, { failOn: "none" })
          .rotate()
          .resize({
            width: maxDimension,
            height: maxDimension,
            fit: "inside",
            withoutEnlargement: true,
          })
          .webp({ quality: PREVIEW_WEBP_QUALITY, effort: PREVIEW_WEBP_EFFORT })
          .toBuffer();

        if (output.byteLength === 0 || output.byteLength >= sourceBytes.byteLength) {
          return { kind: "skip" };
        }
        return {
          kind: "hit",
          result: {
            bytes: new Uint8Array(output.buffer, output.byteOffset, output.byteLength),
            mimeType: "image/webp",
          },
        };
      },
      catch: () => "encode-failed" as const,
    }).pipe(Effect.orElseSucceed((): ResizeOutcome => ({ kind: "transient-error" })));
  });

  const runCached = (
    cacheKey: string,
    compute: () => Effect.Effect<ResizeOutcome>,
  ): Effect.Effect<ImagePreviewResult | null> =>
    Effect.suspend(() => {
      const cached = getCached(cacheKey);
      if (cached !== undefined) {
        return Effect.succeed(cached.kind === "hit" ? cached.result : null);
      }
      const existing = inFlight.get(cacheKey);
      if (existing !== undefined) {
        return Deferred.await(existing);
      }
      const deferred = Deferred.makeUnsafe<ImagePreviewResult | null>();
      inFlight.set(cacheKey, deferred);
      return compute().pipe(
        semaphore.withPermit,
        Effect.map((outcome) => {
          if (outcome.kind === "hit") {
            putCached(cacheKey, outcome);
            return outcome.result;
          }
          if (outcome.kind === "skip") {
            putCached(cacheKey, outcome);
          }
          return null;
        }),
        Effect.tap((result) => Deferred.succeed(deferred, result)),
        Effect.onExit(() =>
          Effect.sync(() => {
            if (inFlight.get(cacheKey) === deferred) {
              inFlight.delete(cacheKey);
            }
          }).pipe(Effect.andThen(Deferred.succeed(deferred, null)), Effect.ignore),
        ),
      );
    });

  const resizeFile = Effect.fn("ImagePreviewService.resizeFile")(function* (input: {
    readonly path: string;
    readonly mimeType: string;
    readonly maxDimension: number;
    readonly file?: OpenMediaFile;
  }) {
    if (!isResizableImageMimeType(input.mimeType)) return null;

    let size: number;
    let revision: string;
    if (input.file !== undefined) {
      size = Number(input.file.info.size);
      revision = mediaFileRevision(input.file.info);
    } else {
      const info = yield* fileSystem
        .stat(input.path)
        .pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
      if (Option.isNone(info) || info.value.type !== "File") return null;
      size = Number(info.value.size);
      const mtimeMs = Option.getOrElse(
        Option.map(info.value.mtime, (date) => date.getTime()),
        () => 0,
      );
      revision = `${input.path}:${size}:${mtimeMs}`;
    }

    if (
      !Number.isSafeInteger(size) ||
      size < MIN_SOURCE_BYTES_TO_RESIZE ||
      size > MAX_SOURCE_BYTES_TO_RESIZE
    ) {
      return null;
    }

    const cacheKey = `${revision}:w=${input.maxDimension}`;
    return yield* runCached(cacheKey, () =>
      Effect.gen(function* () {
        const sourceBytes =
          input.file !== undefined
            ? yield* readMediaFileBytes(input.path, input.file, MAX_SOURCE_BYTES_TO_RESIZE).pipe(
                Effect.orElseSucceed(() => null),
              )
            : yield* fileSystem.readFile(input.path).pipe(Effect.orElseSucceed(() => null));
        if (sourceBytes === null) return { kind: "transient-error" } as const;
        return yield* encodePreview(sourceBytes, input.maxDimension);
      }),
    );
  });

  const resizeBytes = Effect.fn("ImagePreviewService.resizeBytes")(function* (input: {
    readonly cacheKey: string;
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly maxDimension: number;
  }) {
    if (
      !isResizableImageMimeType(input.mimeType) ||
      input.bytes.byteLength < MIN_SOURCE_BYTES_TO_RESIZE ||
      input.bytes.byteLength > MAX_SOURCE_BYTES_TO_RESIZE
    ) {
      return null;
    }
    const cacheKey = `bytes:${input.cacheKey}:w=${input.maxDimension}`;
    return yield* runCached(cacheKey, () => encodePreview(input.bytes, input.maxDimension));
  });

  return ImagePreviewService.of({ resizeFile, resizeBytes });
});

export const layer = Layer.effect(ImagePreviewService, make);
