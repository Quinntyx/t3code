export type RichTextMark = "bold" | "italic" | "strike" | "code";

export interface RichTextSpan {
  text: string;
  marks: RichTextMark[];
}

export const RICH_TEXT_DELIMITERS: Record<RichTextMark, string> = {
  bold: "**",
  italic: "*",
  strike: "~~",
  code: "`",
};

/** Marks text the composer shows as editable Markdown source while the caret is in it. */
export const MARKDOWN_SOURCE_MARK = "markdownSource";

interface SourcePiece {
  start: number;
  end: number;
  marks: RichTextMark[];
}

function sameMarks(left: readonly RichTextMark[], right: readonly RichTextMark[]): boolean {
  return left.length === right.length && left.every((mark, index) => mark === right[index]);
}

// Brackets, quotes, commas, and Markdown delimiters end a URL or path token; a lone `~` does not.
const PATH_TOKEN = /(?:[\p{L}\p{N}_/.:@%+=&?#-]|(?<!~)~(?!~))+/gu;
const FILE_EXTENSION = /^\.[a-z][a-z0-9]*(?::\d+){0,2}$/i;
// `_yes_/_no_`: each side of a slash is its own emphasis span, so the word is not a path.
const EMPHASIS_ALTERNATIVES = /^_[^/]+_(?:\/_[^/]+_)+$/;
// Word characters in any script; callers pass two code units so a letter outside the BMP matches whole.
const WORD_CHARACTER_BEFORE = /[\p{L}\p{M}\p{N}_]$/u;
const WORD_CHARACTER_AFTER = /^[\p{L}\p{M}\p{N}_]/u;

/**
 * Starts of underscore runs that belong to a URL, path, or filename, not to emphasis.
 * A run ending the token stays a delimiter so emphasis wrapped around the token still closes.
 * Shared between TipTap's rich-text parser and the HTML email Markdown renderer so they cannot drift.
 */
function literalUnderscoreRuns(text: string): Set<number> {
  const literal = new Set<number>();
  if (!text.includes("_")) return literal;
  for (const match of text.matchAll(PATH_TOKEN)) {
    const token = match[0];
    let bodyEnd = token.length;
    while (bodyEnd > 0 && ".:?".includes(token[bodyEnd - 1]!)) bodyEnd -= 1;
    if (EMPHASIS_ALTERNATIVES.test(token.slice(0, bodyEnd))) continue;
    while (bodyEnd > 0 && token[bodyEnd - 1] === "_") bodyEnd -= 1;
    const body = token.slice(0, bodyEnd);
    // A slash alone is prose (`and/_or_`); a path also has a dot, a scheme or port, or a root.
    const isPath = body.includes("/")
      ? /^~?\/|[.:]/.test(body)
      : FILE_EXTENSION.test(body.slice(body.lastIndexOf(".")));
    if (!isPath) continue;
    let closesInside = false;
    let start = body.indexOf("_");
    while (start !== -1) {
      let end = start;
      while (body[end] === "_") end += 1;
      if (start > 0) {
        literal.add(match.index + start);
        closesInside ||= !WORD_CHARACTER_AFTER.test(body.slice(end, end + 2));
      }
      start = body.indexOf("_", end);
    }
    // A leading run could only pair with a run inside the name, as in `__init__.py`.
    if (closesInside && body[0] === "_") literal.add(match.index);
  }
  return literal;
}

function parseInlineMarkdownPieces(text: string): SourcePiece[] {
  const literalRuns = literalUnderscoreRuns(text);
  const root: SourcePiece[] = [];
  const stack: { delimiter: string; mark: RichTextMark; start: number; pieces: SourcePiece[] }[] =
    [];
  const push = (start: number, end: number, marks: RichTextMark[] = []) => {
    if (end <= start) return;
    const pieces = stack.at(-1)?.pieces ?? root;
    const last = pieces.at(-1);
    if (last && last.end === start && sameMarks(last.marks, marks)) last.end = end;
    else pieces.push({ start, end, marks });
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\\") {
      push(index, Math.min(index + 2, text.length));
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = text.slice(index).match(/^`+/)![0];
      const close = text.indexOf(run, index + run.length);
      if (
        run.length === 1 &&
        close > index + 1 &&
        !text.slice(index, close).includes("\n") &&
        text[close + 1] !== "`"
      ) {
        push(index + 1, close, ["code"]);
        index = close + 1;
      } else {
        push(index, index + run.length);
        index += run.length;
      }
      continue;
    }
    if (char !== "*" && char !== "_" && char !== "~") {
      push(index, index + 1);
      index += 1;
      continue;
    }
    let end = index;
    while (text[end] === char) end += 1;
    if (literalRuns.has(index)) {
      push(index, end);
      index = end;
      continue;
    }
    const before = text[index - 1] ?? "";
    const after = text[end] ?? "";
    const wordAfter = WORD_CHARACTER_AFTER.test(text.slice(end, end + 2));
    const wordBefore = WORD_CHARACTER_BEFORE.test(text.slice(Math.max(0, index - 2), index));
    const canClose = before !== "" && !/\s/.test(before) && (char !== "_" || !wordAfter);
    const canOpen = after !== "" && !/\s/.test(after) && (char !== "_" || !wordBefore);
    while (index < end) {
      const top = stack.at(-1);
      const opensNestedBold =
        top?.mark === "italic" &&
        end - index === 2 &&
        canOpen &&
        (char === "*" || char === "_") &&
        !stack.some((frame) => frame.mark === "bold");
      if (
        !opensNestedBold &&
        canClose &&
        top &&
        text.startsWith(top.delimiter, index) &&
        index + top.delimiter.length <= end
      ) {
        stack.pop();
        for (const piece of top.pieces) push(piece.start, piece.end, [top.mark, ...piece.marks]);
        index += top.delimiter.length;
      } else if (canOpen && (char !== "~" || end - index >= 2)) {
        const length = char === "~" || end - index >= 2 ? 2 : 1;
        const mark = char === "~" ? "strike" : length === 2 ? "bold" : "italic";
        if (stack.some((frame) => frame.mark === mark)) {
          push(index, end);
          index = end;
          continue;
        }
        stack.push({ delimiter: char.repeat(length), mark, start: index, pieces: [] });
        index += length;
      } else {
        push(index, end);
        index = end;
      }
    }
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    push(frame.start, frame.start + frame.delimiter.length);
    for (const piece of frame.pieces) push(piece.start, piece.end, piece.marks);
  }
  return root;
}

/** Shared inline Markdown parser used by both TipTap's rich-text composer and HTML email rendering. */
export function parseInlineMarkdown(text: string): RichTextSpan[] {
  const spans: RichTextSpan[] = [];
  for (const { start, end, marks } of parseInlineMarkdownPieces(text)) {
    const last = spans.at(-1);
    if (last && sameMarks(last.marks, marks)) {
      last.text += text.slice(start, end);
    } else {
      spans.push({ text: text.slice(start, end), marks });
    }
  }
  return spans;
}

/** Marks for each UTF-16 unit of `text`, or null for a delimiter that parsing drops. */
export function inlineMarkdownUnitMarks(text: string): Array<RichTextMark[] | null> {
  const result: Array<RichTextMark[] | null> = Array.from({ length: text.length }, () => null);
  for (const { start, end, marks } of parseInlineMarkdownPieces(text)) {
    result.fill(marks, start, end);
  }
  return result;
}

/**
 * Splits an RFC 5322 address list header or user-typed recipient string into individual mailbox entries.
 * Respects quoted strings with `\` escapes, nested `(...)` comments, `<...>` route-addrs, and group syntax.
 */
export function parseEmailAddressList(raw: string | undefined): Array<string> {
  if (!raw) return [];
  const result: Array<string> = [];
  let current = "";
  let inQuotes = false;
  let inAngles = false;
  let commentDepth = 0;
  let inGroup = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        current += ch + raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
      }
      current += ch;
      continue;
    }

    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < raw.length) {
        current += ch + raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "(") {
        commentDepth += 1;
      } else if (ch === ")") {
        commentDepth -= 1;
      }
      current += ch;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      current += ch;
      continue;
    }
    if (ch === "<") {
      inAngles = true;
      current += ch;
      continue;
    }
    if (ch === ">") {
      inAngles = false;
      current += ch;
      continue;
    }

    if (!inAngles) {
      if (ch === ":" && !inGroup && !current.includes("@") && !/^mailto$/i.test(current.trim())) {
        current = "";
        inGroup = true;
        continue;
      }
      if (ch === "," || ch === ";" || ch === "\n" || ch === "\r") {
        const trimmed = current.trim();
        if (trimmed) result.push(trimmed);
        current = "";
        if (ch === ";") {
          inGroup = false;
        }
        continue;
      }
    }

    current += ch;
  }

  const trimmed = current.trim();
  if (trimmed) result.push(trimmed);
  return result;
}

/** Extracts the normalized addr-spec from an RFC 5322 mailbox string, ignoring angle brackets inside quotes and comments. */
export function extractEmailAddress(raw: string): string {
  let inQuotes = false;
  let commentDepth = 0;
  let lastAngle: string | null = null;
  let uncommented = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === "(") commentDepth += 1;
      else if (ch === ")") commentDepth -= 1;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        uncommented += raw.slice(i, i + 2);
        i += 1;
        continue;
      }
      uncommented += ch;
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      uncommented += ch;
      continue;
    }
    if (ch === "<") {
      const close = raw.indexOf(">", i + 1);
      if (close !== -1) {
        const inside = raw.slice(i + 1, close).trim();
        if (/^[^<>\s]+@[^<>\s]+$/.test(inside)) {
          lastAngle = inside;
        }
        i = close;
        continue;
      }
    }
    uncommented += ch;
  }
  return (lastAngle ?? uncommented).trim().toLowerCase();
}

const EMAIL_IMAGE_SCHEME = "t3-email-image://";
const EMAIL_IMAGE_LINE_PATTERN =
  /^[ \t]*!\[((?:[^\]\\\n]|\\.)*)\]\(t3-email-image:\/\/([a-zA-Z0-9._-]+)\)[ \t]*\r?$/;
const EMAIL_IMAGE_INLINE_AT_PATTERN =
  /^!\[((?:[^\]\\\n]|\\.)*)\]\(t3-email-image:\/\/([a-zA-Z0-9._-]+)\)/;
const INLINE_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function escapeEmailImageAlt(alt: string): string {
  return alt
    .replace(/\r\n?|\n/g, " ")
    .replace(/[\\[\]]/g, (character) => `\\${character}`)
    .trim();
}

function unescapeEmailImageAlt(alt: string): string {
  return alt.replace(/\\([\\[\]])/g, "$1");
}

/** Shared CommonMark fenced code block opener (0–3 leading spaces) used by text and HTML layers. */
export function isEmailMarkdownFenceOpening(
  line: string,
): { readonly marker: "`" | "~"; readonly length: number } | null {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (match === null) return null;
  const fence = match[1]!;
  const marker = fence[0] as "`" | "~";
  if (marker === "`" && match[2]!.includes("`")) return null;
  return { marker, length: fence.length };
}

/** Shared CommonMark fenced code block closer (0–3 leading spaces) used by text and HTML layers. */
export function isEmailMarkdownFenceClosing(
  line: string,
  fence: { readonly marker: "`" | "~"; readonly length: number },
): boolean {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return match !== null && match[1]![0] === fence.marker && match[1]!.length >= fence.length;
}

export function emailAttachmentHeader(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

/** Whether a MIME type is a raster image format safe for inline email embedding and vision blocks. */
export function isInlineImageMimeType(mimeType: string): boolean {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return INLINE_IMAGE_MIME_TYPES.has(base);
}

/** Infers a supported inline raster image MIME type from a filename extension. */
export function inferImageMimeFromFilename(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  switch (name.slice(dot + 1).toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    default:
      return null;
  }
}

/** Appends a matching raster extension when an inlineable image filename lacks one. */
export function ensureInlineImageUploadName(name: string, mimeType: string): string {
  if (inferImageMimeFromFilename(name) !== null) return name;
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext =
    normalizedMime === "image/png"
      ? "png"
      : normalizedMime === "image/jpeg"
        ? "jpg"
        : normalizedMime === "image/gif"
          ? "gif"
          : normalizedMime === "image/webp"
            ? "webp"
            : null;
  return ext === null ? name : `${name}.${ext}`;
}

/** Formats a standalone Markdown token referencing a draft's inline image attachment. */
export function formatEmailImageMarkdown(attachmentId: string, alt = ""): string {
  return `![${escapeEmailImageAlt(alt)}](${EMAIL_IMAGE_SCHEME}${attachmentId})`;
}

/** Parses a standalone inline email image Markdown line (`![alt](t3-email-image://<id>)`). */
export function parseEmailImageLine(
  line: string,
): { readonly attachmentId: string; readonly alt: string } | null {
  const match = EMAIL_IMAGE_LINE_PATTERN.exec(line);
  if (match === null) return null;
  return { attachmentId: match[2]!, alt: unescapeEmailImageAlt(match[1]!) };
}

/** Parses a `![alt](t3-email-image://<id>)` token starting at index 0 of `slice`. */
export function parseEmailImageTokenAt(
  slice: string,
): { readonly attachmentId: string; readonly alt: string; readonly length: number } | null {
  const match = EMAIL_IMAGE_INLINE_AT_PATTERN.exec(slice);
  if (match === null) return null;
  return {
    attachmentId: match[2]!,
    alt: unescapeEmailImageAlt(match[1]!),
    length: match[0].length,
  };
}

export function findMatchingBacktickClose(text: string, start: number, ticks: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      if (run === ticks) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Scans a single non-fenced Markdown line, skipping inline backtick code spans, and invokes
 * `replacer` for every `![alt](t3-email-image://<id>)` token found.
 */
function replaceEmailImageTokensInLine(
  line: string,
  replacer: (token: {
    readonly attachmentId: string;
    readonly alt: string;
    readonly raw: string;
    readonly start: number;
  }) => string,
): string {
  if (!line.includes(EMAIL_IMAGE_SCHEME)) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      out += i + 1 < line.length ? line.slice(i, i + 2) : ch;
      i += i + 1 < line.length ? 2 : 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (line[i + ticks] === "`") ticks += 1;
      const close = findMatchingBacktickClose(line, i + ticks, ticks);
      if (close !== -1) {
        out += line.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
      out += line.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if (ch === "!" && line[i + 1] === "[") {
      const parsed = parseEmailImageTokenAt(line.slice(i));
      if (parsed !== null) {
        const raw = line.slice(i, i + parsed.length);
        out += replacer({ attachmentId: parsed.attachmentId, alt: parsed.alt, raw, start: i });
        i += parsed.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Returns unique inline image attachment IDs referenced outside fenced code blocks and inline
 * code spans in Markdown (both standalone lines and inline occurrences).
 */
export function extractEmailImageAttachmentIds(markdown: string): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const seen = new Set<string>();
  let fence: { readonly marker: "`" | "~"; readonly length: number } | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (fence !== null) {
      if (isEmailMarkdownFenceClosing(line, fence)) fence = null;
      continue;
    }
    const opening = isEmailMarkdownFenceOpening(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    replaceEmailImageTokensInLine(line, ({ attachmentId, raw }) => {
      if (!seen.has(attachmentId)) {
        seen.add(attachmentId);
        ids.push(attachmentId);
      }
      return raw;
    });
  }
  return ids;
}

/**
 * Inserts a standalone inline email image Markdown token at `cursor` (or EOF), snapping outside
 * any fenced code block so the rendered HTML always resolves the image instead of treating it as code.
 */
export function insertEmailImageInMarkdown(
  markdown: string,
  attachmentId: string,
  alt: string,
  cursor?: number,
): { readonly body: string; readonly cursor: number } {
  const token = formatEmailImageMarkdown(attachmentId, alt);
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split("\n");
  const lineStarts: Array<number> = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  interface FenceBlock {
    readonly startOffset: number;
    readonly endOffset: number;
    readonly closed: boolean;
    readonly marker: "`" | "~";
    readonly length: number;
  }
  const fences: Array<FenceBlock> = [];
  let openFence: { startOffset: number; marker: "`" | "~"; length: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineStart = lineStarts[i]!;
    const lineEnd = lineStart + line.length;
    if (openFence !== null) {
      if (isEmailMarkdownFenceClosing(line, openFence)) {
        fences.push({
          startOffset: openFence.startOffset,
          endOffset: lineEnd,
          closed: true,
          marker: openFence.marker,
          length: openFence.length,
        });
        openFence = null;
      }
      continue;
    }
    const opening = isEmailMarkdownFenceOpening(line);
    if (opening !== null) {
      openFence = { startOffset: lineStart, marker: opening.marker, length: opening.length };
    }
  }
  if (openFence !== null) {
    fences.push({
      startOffset: openFence.startOffset,
      endOffset: markdown.length,
      closed: false,
      marker: openFence.marker,
      length: openFence.length,
    });
  }

  let requested =
    cursor === undefined ? markdown.length : Math.max(0, Math.min(markdown.length, cursor));
  if (requested > 0 && markdown[requested - 1] === "\r" && markdown[requested] === "\n") {
    requested -= 1;
  }
  const start = markdown.lastIndexOf("\n", requested - 1) + 1;
  const end = markdown.indexOf("\n", requested);
  const line = markdown.slice(start, end < 0 ? undefined : end).replace(/\r$/, "");
  // A paragraph break can strand a paired delimiter, link destination or image token.
  if (requested > start && requested < start + line.length && /[*_~`[<]|:\/\//.test(line)) {
    requested = start + line.length;
  }
  let targetOffset = requested;
  let closeFencePrefix = "";
  for (const fence of fences) {
    if (requested > fence.startOffset && requested <= fence.endOffset) {
      targetOffset = fence.endOffset;
      if (!fence.closed) {
        closeFencePrefix = `${eol}${fence.marker.repeat(fence.length)}`;
      }
      break;
    }
  }

  const rawBefore = markdown.slice(0, targetOffset) + closeFencePrefix;
  const rawAfter = markdown.slice(targetOffset);
  const before = rawBefore.replace(/[ \t]+$/g, "");
  const after = rawAfter.replace(/^[ \t]+/g, "");

  const leadingSep =
    before.trim().length === 0
      ? ""
      : /(?:\r?\n){2}$/.test(before)
        ? ""
        : /\r?\n$/.test(before)
          ? eol
          : `${eol}${eol}`;
  const trailingSep =
    after.trim().length === 0
      ? ""
      : /^(?:\r?\n){2}/.test(after)
        ? ""
        : /^\r?\n/.test(after)
          ? eol
          : `${eol}${eol}`;
  const prefix = before.trim().length === 0 ? "" : `${before}${leadingSep}`;
  const suffix = after.trim().length === 0 ? "" : `${trailingSep}${after}`;
  const nextBody = `${prefix}${token}${suffix}`;
  return {
    body: nextBody,
    cursor: prefix.length + token.length,
  };
}

/**
 * Removes standalone inline email image lines matching `attachmentId` outside fenced code blocks.
 * Returns `markdown` byte-for-byte unchanged when no token matches, and touches only the removed
 * token's immediate separator lines when one does.
 */
export function removeEmailImageReferences(markdown: string, attachmentId: string): string {
  const endings = markdown.match(/\r\n|\n|\r/g) ?? [];
  const lines = markdown.split(/\r\n|\n|\r/);
  const matchedLineIndices = new Set<number>();
  let inlineModified = false;
  let fence: { readonly marker: "`" | "~"; readonly length: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence !== null) {
      if (isEmailMarkdownFenceClosing(line, fence)) fence = null;
      continue;
    }
    const opening = isEmailMarkdownFenceOpening(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    const parsed = parseEmailImageLine(line);
    if (parsed !== null && parsed.attachmentId === attachmentId) {
      matchedLineIndices.add(i);
      continue;
    }
    if (line.includes(EMAIL_IMAGE_SCHEME)) {
      let kept = "";
      let from = 0;
      replaceEmailImageTokensInLine(line, (token) => {
        if (token.attachmentId === attachmentId) {
          kept += line.slice(from, token.start);
          from = token.start + token.raw.length;
          if (kept.endsWith(" ") && line[from] === " ") from++;
        }
        return token.raw;
      });
      if (from > 0) {
        inlineModified = true;
        lines[i] = kept + line.slice(from);
      }
    }
  }
  if (matchedLineIndices.size === 0 && !inlineModified) return markdown;

  const dropIndices = new Set<number>(matchedLineIndices);
  for (const idx of matchedLineIndices) {
    const prevBlank = idx > 0 && !dropIndices.has(idx - 1) && lines[idx - 1]!.trim().length === 0;
    const nextBlank =
      idx + 1 < lines.length && !dropIndices.has(idx + 1) && lines[idx + 1]!.trim().length === 0;
    if (prevBlank && nextBlank) {
      // Collapse the pair of blank lines surrounding the removed block down to one separator line.
      dropIndices.add(idx - 1);
    } else if (prevBlank && (idx + 1 >= lines.length || dropIndices.has(idx + 1))) {
      dropIndices.add(idx - 1);
    } else if (nextBlank && (idx === 0 || dropIndices.has(idx - 1))) {
      dropIndices.add(idx + 1);
    }
  }
  const kept: string[] = [];
  for (const [i, line] of lines.entries()) {
    if (dropIndices.has(i)) continue;
    if (kept.length > 0) kept.push(endings[i - 1]!);
    kept.push(line);
  }
  return kept.join("");
}

/** Converts internal `t3-email-image://` tokens to readable placeholders for the `text/plain` MIME part. */
export function renderEmailPlainText(
  markdown: string,
  resolveAlt?: (attachmentId: string) => string | null,
): string {
  let fence: { readonly marker: "`" | "~"; readonly length: number } | null = null;
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      if (fence !== null) {
        if (isEmailMarkdownFenceClosing(line, fence)) fence = null;
        return line;
      }
      const opening = isEmailMarkdownFenceOpening(line);
      if (opening !== null) {
        fence = opening;
        return line;
      }
      const parsed = parseEmailImageLine(line);
      if (parsed !== null) {
        const alt = parsed.alt.trim() || resolveAlt?.(parsed.attachmentId)?.trim() || "";
        return alt.length > 0 ? `[Image: ${alt}]` : "[Image]";
      }
      return replaceEmailImageTokensInLine(line, (token) => {
        const alt = token.alt.trim() || resolveAlt?.(token.attachmentId)?.trim() || "";
        return alt.length > 0 ? `[Image: ${alt}]` : "[Image]";
      });
    })
    .join("\n");
}
