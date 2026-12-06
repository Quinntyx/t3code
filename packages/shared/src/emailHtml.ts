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

/**
 * CommonMark only lets ordered lists starting at `1.` interrupt a paragraph without a blank line,
 * whereas TipTap's Markdown parser accepts ordered lists starting at any number on the next line.
 * Insert a blank line before a non-1 ordered list item directly following a plain line outside code fences.
 */
function normalizeMarkdownBlockSeparators(markdown: string): string {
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
      const orderedNonOne = /^\s*(?!1\.)\d+\.\s+/.test(line);
      const prevIsPlainLine =
        prev.trim().length > 0 &&
        !/^\s*(?:\d+\.|[-*+])\s+/.test(prev) &&
        !/^\s*>/.test(prev) &&
        !/^\s*#{1,6}\s+/.test(prev);
      if (orderedNonOne && prevIsPlainLine) {
        out.push("");
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Renders an email composer's Markdown body into a sanitized, inline-styled HTML document
 * suitable for `multipart/alternative` HTML email delivery.
 */
export function renderEmailMarkdownToHtml(markdown: string): string {
  const normalized = normalizeMarkdownBlockSeparators(markdown.replace(/\r\n?/g, "\n"));
  const tree = emailMarkdownProcessor.runSync(emailMarkdownProcessor.parse(normalized)) as HastNode;
  const fragment = serializeNode(tree, false);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="${BODY_STYLE}">${fragment}</body></html>`;
}
