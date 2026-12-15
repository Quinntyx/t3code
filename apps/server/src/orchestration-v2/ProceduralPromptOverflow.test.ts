import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import {
  assembleFinalProceduralPromptText,
  assembleProviderMessageText,
  formatProceduralPromptOverflow,
  guardFinalProceduralPromptText,
  guardProceduralPromptText,
  proceduralPromptDirForThread,
  proceduralPromptFilePath,
  sanitizeProceduralPromptSegment,
} from "./ProceduralPromptOverflow.ts";

describe("ProceduralPromptOverflow", () => {
  it.effect("passes through prompts within the threshold without writing a file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "prompt-overflow-" });
      const threadId = ThreadId.make("thread:short-1");
      const messageId = MessageId.make("message:short-1");

      const result = yield* guardProceduralPromptText({
        threadId,
        messageId,
        text: "Short procedural prompt",
        maxChars: 100,
        attachmentsDir,
        fileSystem: fs,
        path,
      });

      expect(result).toBe("Short procedural prompt");
      const dir = proceduralPromptDirForThread(attachmentsDir, threadId, path);
      expect(yield* fs.exists(dir)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "spills oversized procedural prompts into durable thread storage with exact metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "prompt-overflow-" });
        const threadId = ThreadId.make("thread:spill/unsafe:id");
        const messageId = MessageId.make("message:../escape");
        const lines = Array.from({ length: 60 }, (_, idx) => `Line ${idx + 1}: ${"x".repeat(40)}`);
        const fullText = lines.join("\n");

        const result = yield* guardProceduralPromptText({
          threadId,
          messageId,
          text: fullText,
          maxChars: 500,
          attachmentsDir,
          fileSystem: fs,
          path,
        });

        const expectedPath = proceduralPromptFilePath({
          attachmentsDir,
          threadId,
          messageId,
          path,
        });
        expect(expectedPath.startsWith(path.join(attachmentsDir, "prompts"))).toBe(true);
        expect(sanitizeProceduralPromptSegment("..")).toBe("prompt");
        expect(result.length).toBeLessThan(fullText.length);
        expect(result).toContain(expectedPath);
        expect(result).toContain(`${fullText.length.toLocaleString("en-US")} chars`);
        expect(result).toContain("60 lines");

        const saved = yield* fs.readFileString(expectedPath);
        expect(saved).toBe(fullText);

        const formatted = formatProceduralPromptOverflow({
          text: fullText,
          maxChars: 500,
          filePath: expectedPath,
        });
        expect(formatted.spilled).toBe(true);
        expect(formatted.totalChars).toBe(fullText.length);
        expect(formatted.totalLines).toBe(60);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed with bounded truncated text when writing the overflow file fails", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const failingFs = {
        exists: () => Effect.succeed(false),
        makeDirectory: () => Effect.fail(new Error("ENOSPC: no space left on device") as never),
        writeFileString: () => Effect.fail(new Error("ENOSPC: no space left on device") as never),
        rename: () => Effect.fail(new Error("ENOSPC: no space left on device") as never),
        remove: () => Effect.void,
      } as unknown as FileSystem.FileSystem;
      const fullText = "A".repeat(4_000);

      const result = yield* guardProceduralPromptText({
        threadId: ThreadId.make("thread:spill-fail"),
        messageId: MessageId.make("message:spill-fail"),
        text: fullText,
        maxChars: 500,
        attachmentsDir: "/nonexistent/readonly",
        fileSystem: failingFs,
        path,
      });

      expect(result.length).toBeLessThanOrEqual(500);
      expect(result).toContain("writing the overflow file failed");
      expect(result).not.toBe(fullText);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves an existing full spill file when re-guarded after lowering proceduralPromptMaxChars",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped();
        const threadId = ThreadId.make("thread:spill-preserve");
        const messageId = MessageId.make("message:spill-preserve");
        const fullText = "ORIGINAL_FULL_PROMPT_".repeat(200);

        const firstResult = yield* guardProceduralPromptText({
          threadId,
          messageId,
          text: fullText,
          maxChars: 1_000,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        const spillPath = proceduralPromptFilePath({ attachmentsDir, threadId, messageId, path });
        expect(yield* fs.readFileString(spillPath)).toBe(fullText);

        // Simulate lowering proceduralPromptMaxChars while the queued run waits to start.
        const secondResult = yield* guardProceduralPromptText({
          threadId,
          messageId,
          text: firstResult,
          maxChars: 400,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        expect(secondResult.length).toBeLessThan(firstResult.length);
        // The spill file on disk MUST still hold the original untruncated text.
        expect(yield* fs.readFileString(spillPath)).toBe(fullText);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "avoids spill filename collisions on long shared-prefix IDs and strictly caps inline output to maxChars",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "prompt-collision-" });
        const threadId = ThreadId.make("thread:collision");
        const sharedPrefix = "message:" + "a".repeat(120);
        const messageA = MessageId.make(`${sharedPrefix}-A`);
        const messageB = MessageId.make(`${sharedPrefix}-B`);

        const pathA = proceduralPromptFilePath({
          attachmentsDir,
          threadId,
          messageId: messageA,
          path,
        });
        const pathB = proceduralPromptFilePath({
          attachmentsDir,
          threadId,
          messageId: messageB,
          path,
        });
        expect(pathA).not.toBe(pathB);

        // Distinct thread IDs sharing an identical 80-char prefix must also get distinct spill dirs.
        const threadPrefix = "thread-" + "a".repeat(80);
        const dirA = proceduralPromptDirForThread(
          attachmentsDir,
          ThreadId.make(`${threadPrefix}-one`),
          path,
        );
        const dirB = proceduralPromptDirForThread(
          attachmentsDir,
          ThreadId.make(`${threadPrefix}-two`),
          path,
        );
        expect(dirA).not.toBe(dirB);

        const textA = `BODY_A_${"x".repeat(800)}`;
        const textB = `BODY_B_${"y".repeat(800)}`;
        const resultA = yield* guardProceduralPromptText({
          threadId,
          messageId: messageA,
          text: textA,
          maxChars: 350,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        const resultB = yield* guardProceduralPromptText({
          threadId,
          messageId: messageB,
          text: textB,
          maxChars: 350,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        expect(resultA.length).toBeLessThanOrEqual(350);
        expect(resultB.length).toBeLessThanOrEqual(350);
        expect(yield* fs.readFileString(pathA)).toBe(textA);
        expect(yield* fs.readFileString(pathB)).toBe(textB);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "assembleProviderMessageText reserves space for requiredSuffix and bounds tiny maxChars footers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "prompt-assemble-" });
        const threadId = ThreadId.make("thread:assemble-1");
        const messageId = MessageId.make("message:assemble-1");
        const suffix = 'Return JSON matching schema: {"ok": boolean}';
        const assembled = yield* assembleProviderMessageText({
          threadId,
          message: {
            id: messageId,
            text: "Procedural body ".repeat(40),
            context: null,
            creationSource: "server",
            createdBy: "agent",
          },
          requiredSuffix: suffix,
          maxChars: 260,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        expect(assembled.length).toBeLessThanOrEqual(260);
        expect(assembled.endsWith(suffix)).toBe(true);

        // Even when maxChars is smaller than the full absolute-path footer, output stays <= maxChars.
        const tiny = formatProceduralPromptOverflow({
          text: "X".repeat(500),
          maxChars: 40,
          filePath:
            "/very/long/absolute/path/to/attachments/prompts/thread/message-abcdef1234567890.txt",
        });
        expect(tiny.spilled).toBe(true);
        expect(tiny.text.length).toBeLessThanOrEqual(40);

        // Final provider text guard caps combined context + restart note + body to maxChars
        // while preserving requiredSuffix verbatim.
        const finalCombined = [
          "<context>\n" + "System context ".repeat(40) + "\n</context>",
          "[Session restarted after crash.]",
          "Procedural body ".repeat(20),
          suffix,
        ].join("\n\n");
        const finalGuarded = yield* guardFinalProceduralPromptText({
          threadId,
          messageId: MessageId.make("message:assemble-final"),
          text: finalCombined,
          requiredSuffix: suffix,
          maxChars: 300,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        expect(finalGuarded.length).toBeLessThanOrEqual(300);
        expect(finalGuarded.endsWith(suffix)).toBe(true);

        // Structured context + wake request budget ALWAYS preserves the actual User message
        // instruction and requiredSuffix inline while spilling only oversized handoff context.
        const wakeRequest = `Review PR #42 and fix failing checks.\n\n${suffix}`;
        const hugeContext = `Handoff history 🚀 ${"Context line with details. ".repeat(1200)}`;
        const structured = yield* assembleFinalProceduralPromptText({
          threadId,
          messageId: MessageId.make("message:assemble-structured"),
          context: hugeContext,
          requestText: wakeRequest,
          requiredSuffix: suffix,
          maxChars: 420,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        expect(structured.length).toBeLessThanOrEqual(420);
        expect(structured).toContain("\n\nUser message:\nReview PR #42 and fix failing checks.");
        expect(structured.endsWith(suffix)).toBe(true);
        const emojiSpill = formatProceduralPromptOverflow({
          text: "🚀".repeat(50),
          maxChars: 31,
          filePath: "/tmp/emoji.txt",
        });
        expect(emojiSpill.text.length).toBeLessThanOrEqual(31);
        expect(emojiSpill.text.isWellFormed()).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
