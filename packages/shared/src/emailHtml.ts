import { defaultSchema, type Schema } from "hast-util-sanitize";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

type HastNode = {
  readonly type: string;
  readonly value?: string;
  readonly tagName?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: ReadonlyArray<HastNode>;
};

const EMAIL_SANITIZE_SCHEMA: Schema = {
  ...defaultSchema,
  tagNames: [
    "a",
    "blockquote",
    "br",
    "code",
    "del",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "input",
    "li",
    "ol",
    "p",
    "pre",
    "s",
    "strong",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  attributes: {
    a: ["href", "title"],
    input: [["type", "checkbox"], "checked", "disabled"],
    ol: ["start"],
    td: ["align"],
    th: ["align"],
  },
  protocols: {
    href: ["http", "https", "mailto"],
  },
};

type MdastNode = {
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  title?: string | null;
  label?: string | null;
  identifier?: string;
  referenceType?: "shortcut" | "collapsed" | "full";
  children?: MdastNode[];
};

/**
 * Converts raw HTML and Markdown images (inline and reference-style) into literal text so raw
 * `<tag>` text and image syntax seen in the editor are preserved verbatim instead of being
 * silently stripped by HTML sanitization.
 */
function remarkNormalizeEmailNodes() {
  return (tree: MdastNode) => {
    const transform = (node: MdastNode, inBlockContainer: boolean): MdastNode => {
      if (node.type === "html") {
        const textNode: MdastNode = { type: "text", value: node.value ?? "" };
        return inBlockContainer ? { type: "paragraph", children: [textNode] } : textNode;
      }
      if (node.type === "image") {
        const alt = node.alt ?? "";
        const url = node.url ?? "";
        const title = node.title ? ` "${node.title}"` : "";
        return { type: "text", value: `![${alt}](${url}${title})` };
      }
      if (node.type === "imageReference") {
        const alt = node.alt ?? "";
        const refLabel = node.label ?? node.identifier ?? "";
        const literal =
          node.referenceType === "shortcut"
            ? `![${alt}]`
            : node.referenceType === "collapsed"
              ? `![${alt}][]`
              : `![${alt}][${refLabel}]`;
        return { type: "text", value: literal };
      }
      if (Array.isArray(node.children)) {
        const childIsBlockContainer =
          node.type === "root" || node.type === "blockquote" || node.type === "listItem";
        node.children = node.children.map((child) => transform(child, childIsBlockContainer));
      }
      return node;
    };
    transform(tree, true);
  };
}

const emailMarkdownProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkNormalizeEmailNodes)
  .use(remarkBreaks)
  .use(remarkRehype, { allowDangerousHtml: false })
  .use(rehypeSanitize, EMAIL_SANITIZE_SCHEMA);

const VOID_TAGS = new Set(["br", "hr"]);

const TAG_INLINE_STYLES: Record<string, string> = {
  p: "margin:0 0 12px 0;",
  h1: "margin:18px 0 10px 0;font-size:20px;line-height:1.3;font-weight:600;",
  h2: "margin:16px 0 8px 0;font-size:17px;line-height:1.35;font-weight:600;",
  h3: "margin:14px 0 6px 0;font-size:15px;line-height:1.4;font-weight:600;",
  h4: "margin:12px 0 6px 0;font-size:14px;line-height:1.4;font-weight:600;",
  h5: "margin:10px 0 4px 0;font-size:13px;line-height:1.4;font-weight:600;",
  h6: "margin:10px 0 4px 0;font-size:12px;line-height:1.4;font-weight:600;color:#57606a;",
  blockquote:
    "margin:0 0 12px 0;padding:2px 0 2px 12px;border-left:3px solid #d0d7de;color:#57606a;",
  ul: "margin:0 0 12px 0;padding-left:24px;",
  ol: "margin:0 0 12px 0;padding-left:24px;",
  li: "margin:0 0 4px 0;",
  pre: "margin:0 0 12px 0;padding:10px 12px;background:#f6f8fa;border-radius:6px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;line-height:1.45;",
  code: "padding:1px 4px;background:#f6f8fa;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:0.9em;",
  hr: "border:0;border-top:1px solid #d0d7de;margin:16px 0;",
  table: "border-collapse:collapse;margin:0 0 12px 0;width:auto;",
  th: "border:1px solid #d0d7de;padding:6px 10px;background:#f6f8fa;font-weight:600;",
  td: "border:1px solid #d0d7de;padding:6px 10px;",
  a: "color:#0969da;text-decoration:underline;",
};

const BODY_STYLE =
  "margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1f2328;";

function escapeHtmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function isTaskList(node: HastNode): boolean {
  for (const child of node.children ?? []) {
    if (child.type !== "element" || child.tagName?.toLowerCase() !== "li") continue;
    for (const grand of child.children ?? []) {
      if (
        grand.type === "element" &&
        grand.tagName?.toLowerCase() === "input" &&
        grand.properties?.type === "checkbox"
      ) {
        return true;
      }
      if (grand.type === "element" && grand.tagName?.toLowerCase() === "p") {
        for (const inner of grand.children ?? []) {
          if (
            inner.type === "element" &&
            inner.tagName?.toLowerCase() === "input" &&
            inner.properties?.type === "checkbox"
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function serializeNode(node: HastNode, inPre: boolean): string {
  if (node.type === "text") {
    return escapeHtmlText(node.value ?? "");
  }
  if (node.type === "root") {
    return (node.children ?? []).map((child) => serializeNode(child, inPre)).join("");
  }
  if (node.type !== "element" || !node.tagName) {
    return "";
  }
  const tag = node.tagName.toLowerCase();
  const props = node.properties ?? {};

  // Email clients frequently strip form inputs; render task checkboxes as Unicode marks and drop other inputs.
  if (tag === "input") {
    if (props.type === "checkbox") {
      return props.checked === true ? "&#9745;&nbsp;" : "&#9744;&nbsp;";
    }
    return "";
  }

  // If sanitization stripped an unsafe href (e.g. javascript:), render plain text instead of a styled linkless <a>.
  if (tag === "a" && (typeof props.href !== "string" || props.href.length === 0)) {
    return (node.children ?? []).map((child) => serializeNode(child, inPre)).join("");
  }

  const attrs: string[] = [];
  if (tag === "a" && typeof props.href === "string" && props.href.length > 0) {
    attrs.push(`href="${escapeHtmlAttr(props.href)}"`);
    if (typeof props.title === "string" && props.title.length > 0) {
      attrs.push(`title="${escapeHtmlAttr(props.title)}"`);
    }
  } else if (tag === "ol" && (typeof props.start === "number" || typeof props.start === "string")) {
    const start = String(props.start);
    if (/^\d+$/.test(start) && start !== "1") {
      attrs.push(`start="${start}"`);
    }
  }

  let style =
    tag === "code" && inPre
      ? "font-family:inherit;font-size:inherit;"
      : tag === "ul" && isTaskList(node)
        ? "margin:0 0 12px 0;padding-left:4px;list-style-type:none;"
        : TAG_INLINE_STYLES[tag];
  if (tag === "td" || tag === "th") {
    const rawAlign = typeof props.align === "string" ? props.align.toLowerCase() : "";
    const align = rawAlign === "center" || rawAlign === "right" ? rawAlign : "left";
    style = `${style ?? ""}text-align:${align};`;
  }
  if (style) {
    attrs.push(`style="${escapeHtmlAttr(style)}"`);
  }

  const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  if (VOID_TAGS.has(tag)) {
    return `<${tag}${attrStr}>`;
  }
  const childInPre = inPre || tag === "pre";
  const inner = (node.children ?? []).map((child) => serializeNode(child, childInPre)).join("");
  return `<${tag}${attrStr}>${inner}</${tag}>`;
}

// Matches composer-rich-text.ts literal underscore-path protection so TipTap and HTML agree.
const PATH_TOKEN = /(?:[\p{L}\p{N}_/.:@%+=&?#-]|(?<!~)~(?!~))+/gu;
const FILE_EXTENSION = /^\.[a-z][a-z0-9]*(?::\d+){0,2}$/i;
const EMPHASIS_ALTERNATIVES = /^_[^/]+_(?:\/_[^/]+_)+$/;
const WORD_CHARACTER_AFTER = /^[\p{L}\p{M}\p{N}_]/u;

const BARE_URL_PREFIX = /^(?:https?:\/\/|www\.)/i;
const HTML_ENTITY_IN_TEXT = /&(?=[a-zA-Z][a-zA-Z0-9]{1,31};|#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};)/g;

function literalUnderscoreRuns(text: string): Set<number> {
  const literal = new Set<number>();
  if (!text.includes("_")) return literal;
  for (const match of text.matchAll(PATH_TOKEN)) {
    const token = match[0];
    // Never backslash-escape bare URLs; remark-gfm autolinks them verbatim without unescaping.
    if (BARE_URL_PREFIX.test(token)) continue;
    let bodyEnd = token.length;
    while (bodyEnd > 0 && ".:?".includes(token[bodyEnd - 1]!)) bodyEnd -= 1;
    if (EMPHASIS_ALTERNATIVES.test(token.slice(0, bodyEnd))) continue;
    while (bodyEnd > 0 && token[bodyEnd - 1] === "_") bodyEnd -= 1;
    const body = token.slice(0, bodyEnd);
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
    if (closesInside && body[0] === "_") literal.add(match.index);
  }
  return literal;
}

function normalizePlainTextSegment(segment: string): string {
  const literalRuns = literalUnderscoreRuns(segment);
  let escaped = segment;
  if (literalRuns.size > 0) {
    let out = "";
    let i = 0;
    while (i < segment.length) {
      if (literalRuns.has(i) && segment[i] === "_") {
        while (i < segment.length && segment[i] === "_") {
          out += "\\_";
          i += 1;
        }
        continue;
      }
      out += segment[i]!;
      i += 1;
    }
    escaped = out;
  }
  // TipTap displays character references like `&copy;` literally; escape `&` so remark-parse does not decode them.
  return escaped.includes("&") ? escaped.replace(HTML_ENTITY_IN_TEXT, "\\&") : escaped;
}

function findMatchingBacktickClose(line: string, start: number, ticks: number): number {
  let i = start;
  while (i < line.length) {
    if (line[i] === "`") {
      let run = 1;
      while (line[i + run] === "`") run += 1;
      if (run === ticks) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function normalizeInlineMarkdownLine(line: string): string {
  if (!line.includes("_") && !line.includes("&")) return line;
  let out = "";
  let plainStart = 0;
  let i = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out += normalizePlainTextSegment(line.slice(plainStart, end));
    }
  };
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += Math.min(2, line.length - i);
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (line[i + ticks] === "`") ticks += 1;
      const close = findMatchingBacktickClose(line, i + ticks, ticks);
      if (close !== -1) {
        flushPlain(i);
        const spanEnd = close + ticks;
        out += line.slice(i, spanEnd);
        i = spanEnd;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "<") {
      const close = line.indexOf(">", i + 1);
      if (close !== -1 && /^(?:https?:\/\/|mailto:)/i.test(line.slice(i + 1, close))) {
        flushPlain(i);
        out += line.slice(i, close + 1);
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    if (ch === "]" && line[i + 1] === "(") {
      const close = line.indexOf(")", i + 2);
      if (close !== -1) {
        flushPlain(i + 2);
        out += line.slice(i + 2, close + 1);
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    // Skip bare GFM autolinks (`https://...`, `http://...`, `www....`) so underscores and `&` query params stay untouched.
    const prevCh = i > 0 ? line[i - 1]! : " ";
    if ((ch === "h" || ch === "H" || ch === "w" || ch === "W") && /[\s([{<"']/.test(prevCh)) {
      const bareUrl = /^(?:https?:\/\/|www\.)[^\s<>()]+/i.exec(line.slice(i));
      if (bareUrl) {
        flushPlain(i);
        out += bareUrl[0];
        i += bareUrl[0].length;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushPlain(line.length);
  return out;
}

/** Aligns non-1 lists, non-lazy blockquotes, literal underscore paths, and entities with TipTap. */
function normalizeEmailMarkdown(markdown: string): string {
  const lines = markdown.split("\n");
  const out: Array<string> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const seq = fenceMatch[1]!;
      if (fenceChar === null) {
        fenceChar = seq[0] as "`" | "~";
        fenceLength = seq.length;
      } else if (
        seq[0] === fenceChar &&
        seq.length >= fenceLength &&
        /^\s*$/.test(line.slice(fenceMatch[0].length))
      ) {
        fenceChar = null;
        fenceLength = 0;
      }
      out.push(line);
      continue;
    }
    if (fenceChar === null && out.length > 0) {
      const prev = out[out.length - 1]!;
      const orderedNonOne = /^\s{0,3}(?!1\.)\d+\.\s+/.test(line);
      const prevIsQuote = /^\s{0,3}>/.test(prev);
      const currIsQuote = /^\s{0,3}>/.test(line);
      const prevIsPlainLine =
        prev.trim().length > 0 &&
        !/^\s{0,3}(?:\d+\.|[-*+])\s+/.test(prev) &&
        !prevIsQuote &&
        !/^\s{0,3}#{1,6}\s+/.test(prev);
      if (
        (orderedNonOne && prevIsPlainLine) ||
        (prevIsQuote && !currIsQuote && line.trim().length > 0)
      ) {
        out.push("");
      }
    }
    out.push(fenceChar === null ? normalizeInlineMarkdownLine(line) : line);
  }
  return out.join("\n");
}

/**
 * Renders an email composer's Markdown body into a sanitized, inline-styled HTML document
 * suitable for `multipart/alternative` HTML email delivery.
 */
export function renderEmailMarkdownToHtml(markdown: string): string {
  const normalized = normalizeEmailMarkdown(markdown.replace(/\r\n?/g, "\n"));
  const tree = emailMarkdownProcessor.runSync(emailMarkdownProcessor.parse(normalized)) as HastNode;
  const fragment = serializeNode(tree, false);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="${BODY_STYLE}">${fragment}</body></html>`;
}
