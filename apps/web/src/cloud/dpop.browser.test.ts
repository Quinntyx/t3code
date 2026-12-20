import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import { layer, loadOrCreateProofKey } from "./dpop";

function removeKeys(factory: IDBFactory) {
  return new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase("t3code:cloud-auth");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

it.effect("keeps the existing desktop signer after the default IndexedDB store is lost", () =>
  Effect.gen(function* () {
    const load = loadOrCreateProofKey().pipe(Effect.provide(layer));
    const buckets = (
      navigator as Navigator & { storageBuckets: { delete(name: string): Promise<void> } }
    ).storageBuckets;
    yield* Effect.promise(() => buckets.delete("t3-identity"));
    yield* Effect.promise(() => removeKeys(indexedDB));
    const original = yield* load;
    vi.stubGlobal("desktopBridge", {});
    try {
      expect((yield* load).publicJwk).toEqual(original.publicJwk);
      yield* Effect.promise(() => removeKeys(indexedDB));
      expect((yield* load).publicJwk).toEqual(original.publicJwk);
    } finally {
      vi.unstubAllGlobals();
      yield* Effect.promise(() => buckets.delete("t3-identity"));
      yield* Effect.promise(() => removeKeys(indexedDB));
    }
  }),
);
