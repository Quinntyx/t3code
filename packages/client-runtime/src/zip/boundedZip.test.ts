import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { boundedZip } from "./boundedZip.ts";

describe("boundedZip", () => {
  it("enforces xmlLimit case-insensitively on ZIP entries", async () => {
    const payload = "x".repeat(200);
    const bytes = await new JSZip()
      .file("word/document.XML", payload)
      .generateAsync({ type: "arraybuffer", compression: "STORE" });
    await expect(boundedZip(bytes, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });
  });
});
