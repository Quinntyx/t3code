import {
  isEmailMarkdownFenceClosing,
  isEmailMarkdownFenceOpening,
  parseEmailImageLine,
  parseEmailImageTokenAt,
  parseInlineMarkdown,
  type RichTextMark,
} from "./emailText.ts";

const SAFE_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

const BODY_STYLE =
  "margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1f2328;";

const TAG_INLINE_STYLES: Readonly<Record<string, string>> = {
  p: "margin:0 0 12px 0;",
  h1: "margin:18px 0 10px 0;font-size:20px;line-height:1.3;font-weight:600;",
  h2: "margin:16px 0 8px 0;font-size:17px;line-height:1.35;font-weight:600;",
  h3: "margin:14px 0 6px 0;font-size:15px;line-height:1.4;font-weight:600;",
  h4: "margin:12px 0 6px 0;font-size:14px;line-height:1.4;font-weight:600;",
  h5: "margin:12px 0 6px 0;font-size:13px;line-height:1.4;font-weight:600;",
  h6: "margin:12px 0 6px 0;font-size:12px;line-height:1.4;font-weight:600;color:#57606a;",
  ul: "margin:0 0 12px 0;padding-left:22px;",
  ol: "margin:0 0 12px 0;padding-left:22px;",
  li: "margin:0 0 4px 0;",
  blockquote:
    "margin:0 0 12px 0;padding:2px 0 2px 12px;border-left:3px solid #d0d7de;color:#57606a;",
  pre: "margin:0 0 12px 0;padding:10px 12px;background:#f6f8fa;border-radius:6px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;line-height:1.45;",
  code: "padding:1px 4px;background:#f6f8fa;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;",
  hr: "border:0;border-top:1px solid #d0d7de;margin:16px 0;",
  a: "color:#0969da;text-decoration:underline;",
  table: "border-collapse:collapse;margin:0 0 12px 0;font-size:13px;",
  th: "border:1px solid #d0d7de;padding:6px 10px;background:#f6f8fa;font-weight:600;",
  td: "border:1px solid #d0d7de;padding:6px 10px;",
};

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
  return escapeHtmlText(text).replace(/"/g, "&quot;");
}

function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return SAFE_URL_PROTOCOLS.has(parsed.protocol) ? trimmed : null;
  } catch {
    return null;
  }
}

function findMatchingBacktickClose(text: string, start: number, ticks: number): number {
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

function findMarkdownLinkEnd(
  text: string,
  openBracket: number,
): { readonly label: string; readonly dest: string; readonly end: number } | null {
  let bracketDepth = 1;
  let i = openBracket + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      const close = findMatchingBacktickClose(text, i + ticks, ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) break;
    }
    i += 1;
  }
  if (bracketDepth !== 0 || text[i + 1] !== "(") return null;
  const label = text.slice(openBracket + 1, i);
  const destStart = i + 2;
  let parenDepth = 1;
  let inAngles = false;
  let j = destStart;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === "\\" && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (inAngles) {
      if (ch === ">") inAngles = false;
      j += 1;
      continue;
    }
    if (ch === "<") {
      inAngles = true;
      j += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        let rawDest = text.slice(destStart, j).trim();
        if (rawDest.startsWith("<") && rawDest.endsWith(">")) {
          rawDest = rawDest.slice(1, -1).trim();
        } else {
          // Strip optional link title after whitespace (`url "title"`).
          const spaceIdx = rawDest.search(/[ \t]/);
          if (spaceIdx > 0) {
            rawDest = rawDest.slice(0, spaceIdx);
          }
        }
        return { label, dest: rawDest, end: j + 1 };
      }
    }
    j += 1;
  }
  return null;
}

/** Scans a bare `https://`, `http://`, or `www.` URL while respecting balanced parentheses. */
function scanBareUrl(text: string, start: number): string | null {
  const prefix = /^(?:https?:\/\/|www\.)/i.exec(text.slice(start));
  if (!prefix) return null;
  let i = start + prefix[0].length;
  let openParens = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s|[<>"'`]/.test(ch)) break;
    if (ch === "(") {
      openParens += 1;
    } else if (ch === ")") {
      if (openParens === 0) break;
      openParens -= 1;
    }
    i += 1;
  }
  let raw = text.slice(start, i);
  while (raw.length > prefix[0].length && /[.,;:!?]$/.test(raw)) {
    raw = raw.slice(0, -1);
  }
  return raw.length > prefix[0].length ? raw : null;
}

const ANGLE_EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;

function wrapMarks(html: string, marks: ReadonlyArray<RichTextMark>): string {
  let out = html;
  for (let i = marks.length - 1; i >= 0; i -= 1) {
    const mark = marks[i]!;
    if (mark === "code") {
      out = `<code style="${TAG_INLINE_STYLES.code}">${out}</code>`;
    } else if (mark === "bold") {
      out = `<strong>${out}</strong>`;
    } else if (mark === "italic") {
      out = `<em>${out}</em>`;
    } else if (mark === "strike") {
      out = `<del>${out}</del>`;
    }
  }
  return out;
}

/**
 * Renders inline Markdown using the exact same `parseInlineMarkdown` rules as TipTap,
 * shielding multi-backtick code spans, literal images, Markdown links, and autolinks
 * with sentinels *before* emphasis parsing so marks like `**See [guide](url) now**`
 * and `**\`x\`**` wrap links and code cleanly.
 */
type InlineImageResolver = RenderEmailHtmlOptions["resolveInlineImage"];

function renderInlineHtml(
  text: string,
  allowLinks = true,
  resolveInlineImage?: InlineImageResolver,
): string {
  if (!text) return "";
  let sentinel = "\uFFFC";
  for (let codePoint = 0xe000; text.includes(sentinel); codePoint += 1) {
    sentinel = String.fromCodePoint(codePoint);
  }
  const placeholders: Array<string> = [];
  let shielded = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // Respect backslash escapes identically to TipTap's `parseInlineMarkdown` before matching code/links.
    if (ch === "\\" && i + 1 < text.length) {
      shielded += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Single-backtick spans are parsed natively by `parseInlineMarkdown` (so `**\`x\`**` matches TipTap);
    // multi-backtick spans (```` ``a ` b`` ````) are shielded here as literal code spans.
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      if (ticks === 1) {
        const close = text.indexOf("`", i + 1);
        if (close > i + 1 && !text.slice(i + 1, close).includes("\n") && text[close + 1] !== "`") {
          shielded += text.slice(i, close + 1);
          i = close + 1;
          continue;
        }
        shielded += "`";
        i += 1;
        continue;
      }
      const close = findMatchingBacktickClose(text, i + ticks, ticks);
      if (close !== -1) {
        let contentStart = i + ticks;
        let contentEnd = close;
        if (
          contentEnd - contentStart >= 2 &&
          text[contentStart] === " " &&
          text[contentEnd - 1] === " " &&
          text.slice(contentStart, contentEnd).trim().length > 0
        ) {
          contentStart += 1;
          contentEnd -= 1;
        }
        placeholders.push(
          `<code style="${TAG_INLINE_STYLES.code}">${escapeHtmlText(text.slice(contentStart, contentEnd))}</code>`,
        );
        shielded += sentinel;
        i = close + ticks;
        continue;
      }
      shielded += text.slice(i, i + ticks);
      i += ticks;
      continue;
    }

    // Resolve internal `t3-email-image://<id>` tokens to CID <img> tags (or readable fallback,
    // never leaking the internal URI scheme). Preserve external `![alt](url)` syntax verbatim so
    // sending never embeds remote <img> tracking pixels.
    if (ch === "!" && text[i + 1] === "[") {
      const emailImg = parseEmailImageTokenAt(text.slice(i));
      if (emailImg !== null) {
        const resolved = resolveInlineImage?.(emailImg.attachmentId) ?? null;
        if (resolved !== null) {
          const alt = emailImg.alt || resolved.alt || "";
          placeholders.push(
            `<img src="cid:${escapeHtmlAttr(resolved.cid)}" alt="${escapeHtmlAttr(alt)}" style="max-width:100%;height:auto;vertical-align:middle;border-radius:6px;" />`,
          );
        } else {
          const fallbackAlt = emailImg.alt.trim();
          const label = fallbackAlt.length > 0 ? `[Image: ${fallbackAlt}]` : "[Image]";
          placeholders.push(escapeHtmlText(label));
        }
        shielded += sentinel;
        i += emailImg.length;
        continue;
      }
      const img = findMarkdownLinkEnd(text, i + 1);
      if (img !== null) {
        placeholders.push(escapeHtmlText(text.slice(i, img.end)));
        shielded += sentinel;
        i = img.end;
        continue;
      }
    }

    if (allowLinks && ch === "[") {
      const link = findMarkdownLinkEnd(text, i);
      if (link !== null) {
        const href = safeHref(link.dest);
        const labelHtml = renderInlineHtml(link.label, false, resolveInlineImage);
        placeholders.push(
          href !== null
            ? `<a href="${escapeHtmlAttr(href)}" style="${TAG_INLINE_STYLES.a}">${labelHtml}</a>`
            : labelHtml,
        );
        shielded += sentinel;
        i = link.end;
        continue;
      }
    }

    if (allowLinks && ch === "<") {
      const close = text.indexOf(">", i + 1);
      if (close !== -1) {
        const inside = text.slice(i + 1, close);
        if (/^(?:https?:\/\/|mailto:)/i.test(inside) && !/\s/.test(inside)) {
          const href = safeHref(inside);
          if (href !== null) {
            const display = inside.replace(/^mailto:/i, "");
            placeholders.push(
              `<a href="${escapeHtmlAttr(href)}" style="${TAG_INLINE_STYLES.a}">${escapeHtmlText(display)}</a>`,
            );
            shielded += sentinel;
            i = close + 1;
            continue;
          }
        } else if (ANGLE_EMAIL.test(inside)) {
          placeholders.push(
            `<a href="${escapeHtmlAttr(`mailto:${inside}`)}" style="${TAG_INLINE_STYLES.a}">${escapeHtmlText(inside)}</a>`,
          );
          shielded += sentinel;
          i = close + 1;
          continue;
        }
      }
    }

    if (allowLinks) {
      const prevCh = i > 0 ? text[i - 1]! : " ";
      if ((ch === "h" || ch === "H" || ch === "w" || ch === "W") && /[\s([{<"'*_~]/.test(prevCh)) {
        const url = scanBareUrl(text, i);
        if (url !== null) {
          const href = safeHref(/^www\./i.test(url) ? `http://${url}` : url);
          if (href !== null) {
            placeholders.push(
              `<a href="${escapeHtmlAttr(href)}" style="${TAG_INLINE_STYLES.a}">${escapeHtmlText(url)}</a>`,
            );
            shielded += sentinel;
            i += url.length;
            continue;
          }
        }
      }
    }

    shielded += ch;
    i += 1;
  }

  let placeholderIndex = 0;
  return parseInlineMarkdown(shielded)
    .map((span) => {
      if (!span.text.includes(sentinel)) {
        return wrapMarks(escapeHtmlText(span.text), span.marks);
      }
      const parts = span.text.split(sentinel);
      let inner = "";
      for (let idx = 0; idx < parts.length; idx += 1) {
        if (idx > 0) {
          inner += placeholders[placeholderIndex++] ?? "";
        }
        const piece = parts[idx]!;
        if (piece) inner += escapeHtmlText(piece);
      }
      return wrapMarks(inner, span.marks);
    })
    .join("");
}

type ListPrefix =
  | { readonly kind: "task"; readonly indent: string; readonly checked: boolean }
  | { readonly kind: "ordered"; readonly indent: string; readonly start: number }
  | { readonly kind: "bullet"; readonly indent: string };

function parseListPrefix(
  line: string,
): { readonly prefix: ListPrefix; readonly content: string } | null {
  const task = /^([ \t]*)[-*+][ \t]+\[([ xX])\](?:[ \t]+|$)/.exec(line);
  if (task) {
    return {
      prefix: { kind: "task", indent: task[1]!, checked: task[2]!.toLowerCase() === "x" },
      content: line.slice(task[0].length),
    };
  }
  const ordered = /^([ \t]*)(\d+)[.)](?:[ \t]+|$)/.exec(line);
  if (ordered) {
    return {
      prefix: {
        kind: "ordered",
        indent: ordered[1]!,
        start: Number.parseInt(ordered[2]!, 10) || 1,
      },
      content: line.slice(ordered[0].length),
    };
  }
  const bullet = /^([ \t]*)[-*+](?:[ \t]+|$)/.exec(line);
  if (bullet) {
    return {
      prefix: { kind: "bullet", indent: bullet[1]! },
      content: line.slice(bullet[0].length),
    };
  }
  return null;
}

type TableAlign = "left" | "center" | "right";

function splitTableRow(line: string): Array<string> | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const stripped = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: Array<string> = [];
  let current = "";
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === "\\" && stripped[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells.length >= 2 || trimmed.startsWith("|") ? cells : null;
}

function parseTableDelimiter(line: string, expectedCols: number): Array<TableAlign> | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) return null;
  const aligns: Array<TableAlign> = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

interface PendingListItem {
  readonly prefix: ListPrefix;
  readonly content: string;
  readonly children: Array<PendingList>;
}

interface PendingList {
  readonly kind: ListPrefix["kind"];
  readonly start: number;
  readonly items: Array<PendingListItem>;
}

function renderListHtml(list: PendingList, resolveInlineImage?: InlineImageResolver): string {
  const itemsHtml = list.items
    .map((item) => {
      const inner = renderInlineHtml(item.content, true, resolveInlineImage);
      const childrenHtml = item.children
        .map((child) => renderListHtml(child, resolveInlineImage))
        .join("\n");
      const prefix =
        item.prefix.kind === "task"
          ? item.prefix.checked
            ? "&#9745;&nbsp;"
            : "&#9744;&nbsp;"
          : "";
      return `<li style="${TAG_INLINE_STYLES.li}">${prefix}${inner}${childrenHtml ? `\n${childrenHtml}` : ""}</li>`;
    })
    .join("\n");
  if (list.kind === "ordered") {
    const startAttr = list.start !== 1 ? ` start="${list.start}"` : "";
    return `<ol${startAttr} style="${TAG_INLINE_STYLES.ol}">\n${itemsHtml}\n</ol>`;
  }
  const style =
    list.kind === "task"
      ? "margin:0 0 12px 0;padding-left:4px;list-style-type:none;"
      : TAG_INLINE_STYLES.ul;
  return `<ul style="${style}">\n${itemsHtml}\n</ul>`;
}

export interface RenderEmailHtmlOptions {
  readonly resolveInlineImage?: (attachmentId: string) => {
    readonly cid: string;
    readonly alt?: string;
  } | null;
}

/**
 * Renders an email composer's Markdown body into a sanitized, inline-styled HTML document
 * suitable for `multipart/alternative` HTML email delivery. Uses the same block and inline
 * Markdown grammar as TipTap (`composer-rich-text-doc.ts` + `emailText.ts`) so sent HTML
 * matches what the user saw in the editor.
 */
export function renderEmailMarkdownToHtml(
  markdown: string,
  options?: RenderEmailHtmlOptions,
): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Array<string> = [];
  let paragraphLines: Array<string> = [];
  let quoteLines: Array<string> = [];
  let rootLists: Array<PendingList> = [];
  let listStack: Array<{
    indent: string;
    list: PendingList;
    container: Array<PendingList>;
  }> = [];

  const resolveInlineImage = options?.resolveInlineImage;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const inner = paragraphLines
      .map((line) => renderInlineHtml(line, true, resolveInlineImage))
      .join("<br>\n");
    blocks.push(`<p style="${TAG_INLINE_STYLES.p}">${inner}</p>`);
    paragraphLines = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const inner = quoteLines
      .map((line) => renderInlineHtml(line, true, resolveInlineImage))
      .join("<br>\n");
    blocks.push(
      `<blockquote style="${TAG_INLINE_STYLES.blockquote}"><p style="${TAG_INLINE_STYLES.p}">${inner}</p></blockquote>`,
    );
    quoteLines = [];
  };

  const flushLists = () => {
    for (const list of rootLists) {
      blocks.push(renderListHtml(list, resolveInlineImage));
    }
    rootLists = [];
    listStack = [];
  };

  const openList = (
    container: Array<PendingList>,
    kind: ListPrefix["kind"],
    start: number,
  ): PendingList => {
    const list: PendingList = { kind, start, items: [] };
    container.push(list);
    return list;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    // 1. Fenced code block (shared 0–3 leading space matcher with emailText.ts)
    const opening = isEmailMarkdownFenceOpening(line);
    if (opening !== null) {
      flushParagraph();
      flushQuote();
      flushLists();
      const codeLines: Array<string> = [];
      let cursor = i + 1;
      while (cursor < lines.length) {
        const candidate = lines[cursor]!;
        if (isEmailMarkdownFenceClosing(candidate, opening)) {
          break;
        }
        codeLines.push(candidate);
        cursor += 1;
      }
      const codeText = codeLines.length > 0 ? `${codeLines.join("\n")}\n` : "";
      blocks.push(
        `<pre style="${TAG_INLINE_STYLES.pre}"><code style="font-family:inherit;font-size:inherit;">${escapeHtmlText(codeText)}</code></pre>`,
      );
      i = cursor;
      continue;
    }

    // 2. Blank line separates blocks (preserving loose nested lists when the next non-blank line is an indented list item)
    if (line.trim().length === 0) {
      flushParagraph();
      flushQuote();
      if (rootLists.length > 0) {
        let lookahead = i + 1;
        while (lookahead < lines.length && lines[lookahead]!.trim().length === 0) {
          lookahead += 1;
        }
        const nextParsed = lookahead < lines.length ? parseListPrefix(lines[lookahead]!) : null;
        if (nextParsed === null || nextParsed.prefix.indent.length === 0) {
          flushLists();
        }
      }
      continue;
    }

    // 2.5. Standalone inline email image (`![alt](t3-email-image://<attachmentId>)`) resolved to CID
    const inlineImage = parseEmailImageLine(line);
    if (inlineImage !== null) {
      flushParagraph();
      flushQuote();
      flushLists();
      const resolved = resolveInlineImage?.(inlineImage.attachmentId) ?? null;
      if (resolved !== null) {
        const alt = inlineImage.alt || resolved.alt || "";
        blocks.push(
          `<p style="${TAG_INLINE_STYLES.p}"><img src="cid:${escapeHtmlAttr(resolved.cid)}" alt="${escapeHtmlAttr(alt)}" style="max-width:100%;height:auto;display:block;border-radius:6px;" /></p>`,
        );
      } else {
        const fallbackAlt = inlineImage.alt.trim();
        const label = fallbackAlt.length > 0 ? `[Image: ${fallbackAlt}]` : "[Image]";
        blocks.push(`<p style="${TAG_INLINE_STYLES.p}">${escapeHtmlText(label)}</p>`);
      }
      continue;
    }

    // 3. Horizontal rule (matches TipTap directly, even right after a paragraph line)
    if (/^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      flushParagraph();
      flushQuote();
      flushLists();
      blocks.push(`<hr style="${TAG_INLINE_STYLES.hr}">`);
      continue;
    }

    // 4. ATX heading (matches TipTap directly, preserving literal trailing `#`)
    const heading = /^(#{1,6})([ \t]+)([^\n]*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushQuote();
      flushLists();
      const tag = `h${heading[1]!.length}`;
      blocks.push(
        `<${tag} style="${TAG_INLINE_STYLES[tag]}">${renderInlineHtml(heading[3]!, true, resolveInlineImage)}</${tag}>`,
      );
      continue;
    }

    // 5. Blockquote (non-lazy, matching TipTap)
    const quote = /^>[ \t]?([^\n]*)$/.exec(line);
    if (quote) {
      flushParagraph();
      flushLists();
      quoteLines.push(quote[1]!);
      continue;
    }

    // 6. GFM table
    if (i + 1 < lines.length) {
      const headerCells = splitTableRow(line);
      if (headerCells !== null) {
        const aligns = parseTableDelimiter(lines[i + 1]!, headerCells.length);
        if (aligns !== null) {
          flushParagraph();
          flushQuote();
          flushLists();
          const ths = headerCells
            .map(
              (cell, col) =>
                `<th style="${TAG_INLINE_STYLES.th}text-align:${aligns[col] ?? "left"};">${renderInlineHtml(cell, true, resolveInlineImage)}</th>`,
            )
            .join("");
          const bodyRows: Array<string> = [];
          let cursor = i + 2;
          while (cursor < lines.length) {
            const rowLine = lines[cursor]!;
            if (rowLine.trim().length === 0) break;
            const rowCells = splitTableRow(rowLine);
            if (rowCells === null) break;
            const tds = aligns
              .map(
                (align, col) =>
                  `<td style="${TAG_INLINE_STYLES.td}text-align:${align};">${renderInlineHtml(rowCells[col] ?? "", true, resolveInlineImage)}</td>`,
              )
              .join("");
            bodyRows.push(`<tr>${tds}</tr>`);
            cursor += 1;
          }
          const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.join("")}</tbody>` : "";
          blocks.push(
            `<table style="${TAG_INLINE_STYLES.table}"><thead><tr>${ths}</tr></thead>${tbody}</table>`,
          );
          i = cursor - 1;
          continue;
        }
      }
    }

    // 7. Lists (bullet, ordered with arbitrary start, task)
    const listMatch = parseListPrefix(line);
    if (listMatch !== null) {
      flushParagraph();
      flushQuote();
      const { prefix, content } = listMatch;
      const item: PendingListItem = { prefix, content, children: [] };
      const indent = prefix.indent;
      const start = prefix.kind === "ordered" ? prefix.start : 1;
      for (;;) {
        const top = listStack.at(-1);
        if (!top) {
          listStack.push({
            indent,
            list: openList(rootLists, prefix.kind, start),
            container: rootLists,
          });
          continue;
        }
        if (top.indent === indent) {
          if (top.list.kind !== prefix.kind) {
            top.list = openList(top.container, prefix.kind, start);
          }
          top.list.items.push(item);
          break;
        }
        if (top.indent !== "" && !indent.startsWith(top.indent)) {
          if (listStack.length > 1) {
            listStack.pop();
            continue;
          }
          top.indent = indent;
          if (top.list.kind !== prefix.kind) {
            top.list = openList(top.container, prefix.kind, start);
          }
          top.list.items.push(item);
          break;
        }
        const parent = top.list.items.at(-1);
        if (!parent) {
          top.list.items.push(item);
          break;
        }
        const childList = openList(parent.children, prefix.kind, start);
        listStack.push({ indent, list: childList, container: parent.children });
        childList.items.push(item);
        break;
      }
      continue;
    }

    // 8. Plain paragraph line (never turns 4-space indented prose into a code block, matching TipTap)
    flushQuote();
    flushLists();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushQuote();
  flushLists();

  const fragment = blocks.join("\n");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="${BODY_STYLE}">${fragment}</body></html>`;
}
