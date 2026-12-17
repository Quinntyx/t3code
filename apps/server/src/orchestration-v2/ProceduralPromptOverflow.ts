import {
  DEFAULT_PROCEDURAL_PROMPT_MAX_CHARS,
  MessageId,
  type OrchestrationMessageContext,
  type ThreadId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const SAFE_SEGMENT_MAX_CHARS = 96;
let atomicTempCounter = 0;

function deterministicSpillDigest(input: string): string {
  // Dual independent 32-bit FNV-1a passes produce a collision-resistant 16-hex-char suffix
  // without importing Node's crypto module or requiring an Effect service.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function sanitizeProceduralPromptSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, SAFE_SEGMENT_MAX_CHARS);
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return "prompt";
  }
  return cleaned;
}

export function proceduralPromptDirForThread(
  attachmentsDir: string,
  threadId: ThreadId,
  path: Path.Path,
): string {
  const hash = deterministicSpillDigest(threadId);
  return path.join(
    attachmentsDir,
    "prompts",
    `${sanitizeProceduralPromptSegment(threadId)}-${hash}`,
  );
}

export function proceduralPromptFilePath(input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly messageId: MessageId | string;
  readonly path: Path.Path;
}): string {
  const hash = deterministicSpillDigest(`${input.threadId}\0${input.messageId}`);
  return input.path.join(
    proceduralPromptDirForThread(input.attachmentsDir, input.threadId, input.path),
    `${sanitizeProceduralPromptSegment(input.messageId)}-${hash}.txt`,
  );
}

function safeSliceCodeUnitBoundary(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= str.length) return str;
  const lastCode = str.charCodeAt(maxUnits - 1);
  const nextCode = str.charCodeAt(maxUnits);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
    return str.slice(0, maxUnits - 1);
  }
  return str.slice(0, maxUnits);
}

export function formatProceduralPromptOverflow(input: {
  readonly text: string;
  readonly maxChars: number;
  readonly filePath: string;
}): {
  readonly spilled: boolean;
  readonly text: string;
  readonly totalChars: number;
  readonly totalLines: number;
} {
  const maxChars = Math.max(0, Math.trunc(input.maxChars));
  const totalChars = input.text.length;
  const totalLines = totalChars === 0 ? 0 : input.text.split("\n").length;
  if (totalChars <= maxChars) {
    return { spilled: false, text: input.text, totalChars, totalLines };
  }
  const fullFooter = `\n\n[Procedural prompt truncated: full text (${totalChars.toLocaleString("en-US")} chars, ${totalLines.toLocaleString("en-US")} lines) saved to ${input.filePath}]`;
  let footer: string;
  if (fullFooter.length <= maxChars) {
    footer = fullFooter;
  } else {
    const basename = input.filePath.split(/[\\/]/).pop() ?? input.filePath;
    const compactFooter = `\n[Truncated -> ${basename}]`;
    footer = compactFooter.length <= maxChars ? compactFooter : "[Truncated]".slice(0, maxChars);
  }
  const prefixBudget = Math.max(0, maxChars - footer.length);
  const truncated = safeSliceCodeUnitBoundary(input.text, prefixBudget).trimEnd();
  return {
    spilled: true,
    text: safeSliceCodeUnitBoundary(`${truncated}${footer}`, maxChars),
    totalChars,
    totalLines,
  };
}

/**
 * Spills oversized server-generated procedural prompts (`creationSource === "server"`) into
 * durable thread storage inside `attachmentsDir` so agents can read the full file on demand
 * without blowing out inline prompt context. Never runs on user-authored composer prompts.
 */
export const guardProceduralPromptText = Effect.fn(
  "ProceduralPromptOverflow.guardProceduralPromptText",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId | string;
  readonly text: string;
  readonly maxChars?: number | undefined;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const maxChars = input.maxChars ?? DEFAULT_PROCEDURAL_PROMPT_MAX_CHARS;
  if (input.text.length <= maxChars) {
    return input.text;
  }
  const dir = proceduralPromptDirForThread(input.attachmentsDir, input.threadId, input.path);
  const filePath = proceduralPromptFilePath({
    attachmentsDir: input.attachmentsDir,
    threadId: input.threadId,
    messageId: input.messageId,
    path: input.path,
  });
  const formatted = formatProceduralPromptOverflow({
    text: input.text,
    maxChars,
    filePath,
  });
  // Preserve an existing full spill file on disk so re-guarding a previously truncated queued
  // prompt (e.g. after lowering `proceduralPromptMaxChars`) never overwrites the original text.
  const alreadySpilled = yield* input.fileSystem
    .exists(filePath)
    .pipe(Effect.orElseSucceed(() => false));
  if (alreadySpilled) {
    return formatted.text;
  }
  const writeAtomically = Effect.gen(function* () {
    atomicTempCounter += 1;
    const tmpPath = `${filePath}.tmp-${process.pid}-${atomicTempCounter}`;
    yield* input.fileSystem.makeDirectory(dir, { recursive: true });
    yield* input.fileSystem.writeFileString(tmpPath, input.text);
    yield* input.fileSystem
      .rename(tmpPath, filePath)
      .pipe(
        Effect.onError(() => input.fileSystem.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
      );
  });
  const writeFailure = yield* writeAtomically.pipe(
    Effect.as<string | null>(null),
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to write procedural prompt overflow file", {
        threadId: input.threadId,
        filePath,
        cause,
      }).pipe(Effect.as(String(cause))),
    ),
  );
  if (writeFailure === null) {
    return formatted.text;
  }
  const fullFailFooter = [
    "",
    "",
    `[Procedural prompt truncated: ${input.text.length.toLocaleString()} chars exceeded inline budget (${maxChars.toLocaleString()} chars), and writing the overflow file failed. Inline content was capped to stay within budget.]`,
  ].join("\n");
  const effectiveMax = Math.max(0, Math.trunc(maxChars));
  const failFooter =
    fullFailFooter.length <= effectiveMax ? fullFailFooter : "[Truncated]".slice(0, effectiveMax);
  const headBudget = Math.max(0, effectiveMax - failFooter.length);
  return safeSliceCodeUnitBoundary(
    `${safeSliceCodeUnitBoundary(input.text, headBudget).trimEnd()}${failFooter}`,
    effectiveMax,
  );
});

/**
 * Single provider-message text assembly boundary for turn start and turn steering.
 * Reserves space for `requiredSuffix` so guarded server prompts never exceed `maxChars`.
 */
export const assembleProviderMessageText = Effect.fn(
  "ProceduralPromptOverflow.assembleProviderMessageText",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly message: Parameters<typeof withMessageSenderNote>[0] & {
    readonly id: MessageId;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | null | undefined;
  };
  readonly requiredSuffix?: string | undefined;
  readonly maxChars?: number | undefined;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const assembled = withMessageSenderNote(
    input.message,
    projectComposerContextForProvider({
      text: input.message.text,
      records: input.message.context?.records ?? [],
    }),
  );
  const suffixWithSep =
    input.requiredSuffix !== undefined && input.requiredSuffix.length > 0
      ? `\n\n${input.requiredSuffix}`
      : "";
  if (input.message.creationSource !== "server") {
    return `${assembled}${suffixWithSep}`;
  }
  const maxChars = Math.max(0, Math.trunc(input.maxChars ?? DEFAULT_PROCEDURAL_PROMPT_MAX_CHARS));
  if (assembled.length + suffixWithSep.length <= maxChars) {
    return `${assembled}${suffixWithSep}`;
  }
  if (suffixWithSep.length > 0 && suffixWithSep.length < maxChars) {
    const guardedBody = yield* guardProceduralPromptText({
      threadId: input.threadId,
      messageId: input.message.id,
      text: assembled,
      maxChars: maxChars - suffixWithSep.length,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
      path: input.path,
    });
    return `${guardedBody}${suffixWithSep}`;
  }
  return yield* guardProceduralPromptText({
    threadId: input.threadId,
    messageId: input.message.id,
    text: `${assembled}${suffixWithSep}`,
    maxChars,
    attachmentsDir: input.attachmentsDir,
    fileSystem: input.fileSystem,
    path: input.path,
  });
});

/**
 * Structured final provider-boundary budget enforcement applied when inline handoff context,
 * restart notes, the wake/request message, and `requiredSuffix` are combined into a
 * server-authored prompt. Always prioritizes preserving `requestText` and `requiredSuffix`
 * inline by spilling oversized `context` first.
 */
export const assembleFinalProceduralPromptText = Effect.fn(
  "ProceduralPromptOverflow.assembleFinalProceduralPromptText",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly context: string;
  readonly requestText: string;
  readonly requiredSuffix?: string | undefined;
  readonly maxChars?: number | undefined;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const maxChars = Math.max(0, Math.trunc(input.maxChars ?? DEFAULT_PROCEDURAL_PROMPT_MAX_CHARS));
  const separator = "\n\nUser message:\n";
  const hasContext = input.context.length > 0;
  const fullText = hasContext
    ? `${input.context}${separator}${input.requestText}`
    : input.requestText;
  if (fullText.length <= maxChars) {
    return fullText;
  }

  const suffixWithSep =
    input.requiredSuffix !== undefined && input.requiredSuffix.length > 0
      ? `\n\n${input.requiredSuffix}`
      : "";
  const hasTrailingSuffix =
    suffixWithSep.length > 0 &&
    suffixWithSep.length < maxChars &&
    input.requestText.endsWith(suffixWithSep);
  const requestBody = hasTrailingSuffix
    ? input.requestText.slice(0, -suffixWithSep.length)
    : input.requestText;
  const preservedSuffix = hasTrailingSuffix ? suffixWithSep : "";

  if (!hasContext) {
    const bodyBudget = Math.max(0, maxChars - preservedSuffix.length);
    const guardedBody = yield* guardProceduralPromptText({
      threadId: input.threadId,
      messageId: input.messageId,
      text: requestBody,
      maxChars: bodyBudget,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
      path: input.path,
    });
    return `${guardedBody}${preservedSuffix}`;
  }

  const availableWithoutSuffix = Math.max(0, maxChars - preservedSuffix.length);
  if (availableWithoutSuffix <= separator.length) {
    // Tiny budget cannot hold both separator and request; preserve the request + suffix first.
    const guardedRequest = yield* guardProceduralPromptText({
      threadId: input.threadId,
      messageId: input.messageId,
      text: requestBody,
      maxChars: availableWithoutSuffix,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
      path: input.path,
    });
    return `${guardedRequest}${preservedSuffix}`;
  }

  const bodyPlusContextBudget = availableWithoutSuffix - separator.length;
  // Reserve full requestBody when it fits with room for a context spill note; otherwise split
  // budget favoring the request (at least 60%) so the wake instruction is never dropped.
  const minContextNoteReserve = Math.min(256, Math.floor(bodyPlusContextBudget * 0.4));
  const requestBudget =
    requestBody.length + minContextNoteReserve <= bodyPlusContextBudget
      ? requestBody.length
      : Math.min(requestBody.length, Math.max(0, bodyPlusContextBudget - minContextNoteReserve));
  const guardedRequestBody =
    requestBody.length <= requestBudget
      ? requestBody
      : yield* guardProceduralPromptText({
          threadId: input.threadId,
          messageId: input.messageId,
          text: requestBody,
          maxChars: requestBudget,
          attachmentsDir: input.attachmentsDir,
          fileSystem: input.fileSystem,
          path: input.path,
        });
  const contextBudget = Math.max(0, bodyPlusContextBudget - guardedRequestBody.length);
  if (contextBudget === 0) {
    return `${guardedRequestBody}${preservedSuffix}`;
  }
  const guardedContext = yield* guardProceduralPromptText({
    threadId: input.threadId,
    messageId: MessageId.make(`${input.messageId}:context`),
    text: input.context,
    maxChars: contextBudget,
    attachmentsDir: input.attachmentsDir,
    fileSystem: input.fileSystem,
    path: input.path,
  });
  return `${guardedContext}${separator}${guardedRequestBody}${preservedSuffix}`;
});

/**
 * Final provider-boundary budget enforcement for callers that pass an already-combined string.
 * Splits `context` and `User message:` when present so the request and `requiredSuffix` stay inline.
 */
export const guardFinalProceduralPromptText = Effect.fn(
  "ProceduralPromptOverflow.guardFinalProceduralPromptText",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly requiredSuffix?: string | undefined;
  readonly maxChars?: number | undefined;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const marker = "\n\nUser message:\n";
  const markerIndex = input.text.lastIndexOf(marker);
  if (markerIndex !== -1) {
    return yield* assembleFinalProceduralPromptText({
      threadId: input.threadId,
      messageId: input.messageId,
      context: input.text.slice(0, markerIndex),
      requestText: input.text.slice(markerIndex + marker.length),
      requiredSuffix: input.requiredSuffix,
      maxChars: input.maxChars,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
      path: input.path,
    });
  }
  return yield* assembleFinalProceduralPromptText({
    threadId: input.threadId,
    messageId: input.messageId,
    context: "",
    requestText: input.text,
    requiredSuffix: input.requiredSuffix,
    maxChars: input.maxChars,
    attachmentsDir: input.attachmentsDir,
    fileSystem: input.fileSystem,
    path: input.path,
  });
});
