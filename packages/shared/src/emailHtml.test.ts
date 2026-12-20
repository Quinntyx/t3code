import { describe, expect, it } from "vite-plus/test";

import { renderEmailMarkdownToHtml } from "./emailHtml.ts";
import {
  extractEmailImageAttachmentIds,
  formatEmailImageMarkdown,
  insertEmailImageInMarkdown,
  parseEmailImageLine,
  removeEmailImageReferences,
  renderEmailPlainText,
} from "./emailText.ts";

describe("renderEmailMarkdownToHtml", () => {
  it("renders rich markdown blocks, inline formatting, links, and task lists into inline-styled HTML", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "# Release Update",
        "",
        "Hi **Ada**, the _2.4_ build is ~~delayed~~ ready at [release notes](https://example.com/2.4).",
        "",
        "- [x] Verify `build`",
        "- [ ] Publish",
        "",
        "> Looks good to ship.",
        "",
        "```ts",
        "const ok = a < b && c > d;",
        "```",
      ].join("\n"),
    );

    expect(html).toContain('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body');
    expect(html).toContain("<h1 ");
    expect(html).toContain("<strong>Ada</strong>");
    expect(html).toContain("<em>2.4</em>");
    expect(html).toContain("<del>delayed</del>");
    expect(html).toContain('href="https://example.com/2.4"');
    expect(html).toContain("list-style-type:none;");
    expect(html).toContain("&#9745;&nbsp;");
    expect(html).toContain("&#9744;&nbsp;");
    expect(html).toContain("<blockquote ");
    expect(html).toContain("<pre ");
    expect(html).toContain("const ok = a &lt; b &amp;&amp; c &gt; d;");
  });

  it("escapes raw HTML and strips unsafe link protocols", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "<script>alert(1)</script>",
        "",
        "Try [click](javascript:alert(1)) and ~/docs/a and ~/docs/b",
      ].join("\n"),
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<a ");
    expect(html).toContain("click");
    // Single-tilde paths must not become strikethrough.
    expect(html).not.toContain("<del>");
  });

  it("preserves inline and reference-style markdown image syntax verbatim and emits a single text-align on aligned table cells", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "See ![Architecture diagram](https://example.com/arch.png) and ![Flow][flow-ref].",
        "",
        "[flow-ref]: https://example.com/flow.png",
        "",
        "| Metric | Value |",
        "| :--- | :---: |",
        "| Latency | 12ms |",
      ].join("\n"),
    );

    expect(html).not.toContain("<img");
    expect(html).toContain("![Architecture diagram](https://example.com/arch.png)");
    expect(html).toContain("![Flow][flow-ref]");
    expect(html).toContain('text-align:center;"');
    expect(html).not.toContain("text-align:left;text-align:center;");
  });

  it("renders non-1 ordered lists directly following a paragraph to match TipTap", () => {
    const html = renderEmailMarkdownToHtml(["Agenda", "2. Start here", "3. Next"].join("\n"));
    expect(html).toContain("<p ");
    expect(html).toContain("Agenda</p>");
    expect(html).toContain('<ol start="2"');
    expect(html).toContain("Start here</li>");
    expect(html).toContain("Next</li>");

    // 4-space indented line after a paragraph stays paragraph continuation, not a <pre> code block.
    const indented = renderEmailMarkdownToHtml("Notes\n    2. indented continuation");
    expect(indented).not.toContain("<pre");
  });

  it("preserves literal underscore paths like TipTap while keeping prose emphasis and bare URLs intact", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "Check _build_/file.ts and __init__.py, plus _yes_/_no_ and `_code_/_path_.ts` and <https://example.com/_a_/b>.",
        "",
        "Visit https://github.com/my_org/my_repo/blob/main/my_file.ts or www.example.com/foo_bar_baz or https://example.com/path?user_id=1&foo_bar=2.",
        "",
        "> quoted line",
        "not quoted",
        "",
        "Literal &copy; and &#169;",
      ].join("\n"),
    );
    expect(html).toContain("_build_/file.ts");
    expect(html).not.toContain("<em>build</em>");
    expect(html).toContain("__init__.py");
    expect(html).not.toContain("<strong>init</strong>");
    expect(html).toContain("<em>yes</em>/<em>no</em>");
    expect(html).toContain(">_code_/_path_.ts</code>");
    expect(html).toContain('href="https://example.com/_a_/b"');

    // Bare URLs with underscores and query parameters must NEVER be corrupted with backslashes or %5C_.
    expect(html).toContain('href="https://github.com/my_org/my_repo/blob/main/my_file.ts"');
    expect(html).toContain(">https://github.com/my_org/my_repo/blob/main/my_file.ts</a>");
    expect(html).toContain('href="http://www.example.com/foo_bar_baz"');
    expect(html).toContain('href="https://example.com/path?user_id=1&amp;foo_bar=2"');
    expect(html).not.toContain("%5C_");
    expect(html).not.toContain("\\_");

    // Unprefixed line after blockquote stays outside <blockquote> to match TipTap.
    expect(html).toMatch(
      /<blockquote[^>]*>[\s\S]*quoted line[\s\S]*<\/blockquote>\s*<p[^>]*>not quoted<\/p>/,
    );

    // Character references stay literal text to match TipTap.
    expect(html).toContain("Literal &amp;copy; and &amp;#169;");
    expect(html).not.toContain("©");
  });

  it("matches TipTap for rules after paragraphs, trailing ATX #, reference syntax, indented prose, loose nested lists, parens in bare URLs, and email autolinks", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "one",
        "---",
        "## Issue #",
        "Escaped \\&copy; stays literal",
        "See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)_baz.html) and https://example.com/a_(b)_c_d.html",
        "Contact <alice@example.com> vs <my_name@example.com>.",
        "",
        "[ref]: https://example.com",
        "",
        "[ref]",
        "",
        '    const p = "/a_b/c.ts"; // &copy;',
        "",
        "1. one",
        "2. two",
        "",
        "    - nested _a_/b.ts &copy;",
      ].join("\n"),
    );

    expect(html).toMatch(/<p[^>]*>one<\/p>\s*<hr/);
    expect(html).toContain(">Issue #</h2>");
    expect(html).not.toContain("©");
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Foo_(bar)_baz.html"');
    expect(html).toContain('href="https://example.com/a_(b)_c_d.html"');
    expect(html).toContain(">https://example.com/a_(b)_c_d.html</a>");
    expect(html).not.toContain("%5C_");
    expect(html).toContain('href="mailto:alice@example.com"');
    expect(html).toContain(">alice@example.com</a>");
    expect(html).toContain('href="mailto:my_name@example.com"');
    expect(html).toContain(">my_name@example.com</a>");
    expect(html).not.toContain("&lt;<a");
    // Reference definitions stay visible literal text just like TipTap.
    expect(html).toContain("[ref]: ");
    expect(html).toContain(">[ref]</p>");
    // 4-space indented prose stays paragraph text just like TipTap (only fenced blocks become <pre>).
    expect(html).not.toContain("<pre");
    expect(html).toContain('const p = "/a_b/c.ts"; // &amp;copy;');
    // Loose nested list preserves literal underscore path and HTML entity.
    expect(html).toContain("nested _a_/b.ts &amp;copy;");
    expect(html).not.toContain("<em>a</em>");

    // Combined marks wrapping links/bare URLs/inline code, plus backslash-escaped delimiters.
    const combined = renderEmailMarkdownToHtml(
      [
        "**See [the guide](https://example.com) before you deploy.**",
        "_Check https://example.com/run_book please_",
        "**`x`** and \\`not code\\` and \\[not a link](https://example.com)",
      ].join("\n\n"),
    );
    expect(combined).toContain(
      '<strong>See <a href="https://example.com" style="color:#0969da;text-decoration:underline;">the guide</a> before you deploy.</strong>',
    );
    expect(combined).toContain(
      '<em>Check <a href="https://example.com/run_book" style="color:#0969da;text-decoration:underline;">https://example.com/run_book</a> please</em>',
    );
    expect(combined).toMatch(/<strong><code[^>]*>x<\/code><\/strong>/);
    expect(combined).toContain("\\`not code\\`");
    expect(combined).not.toContain(">not code</code>");
    expect(combined).toContain("\\[not a link](");
    expect(combined).not.toContain(">not a link</a>");

    // Blank line separates two top-level ordered lists into two distinct <ol> elements.
    const splitLists = renderEmailMarkdownToHtml(
      ["1. First A", "2. First B", "", "1. Second A", "2. Second B"].join("\n"),
    );
    expect(splitLists.match(/<ol\b/g)?.length).toBe(2);
    const tickMismatch = "`a `` [link](https://example.com) ";
    expect(renderEmailMarkdownToHtml(tickMismatch)).toContain('href="https://example.com"');
    expect(renderEmailMarkdownToHtml(tickMismatch + "`")).not.toContain(
      'href="https://example.com"',
    );

    // Inline email image tokens resolve to CID <img> tags in HTML and readable placeholders in plain text.
    const inlineBody = [
      "Here is the chart:",
      "",
      formatEmailImageMarkdown("img-chart", "Q4 Chart"),
      "",
      formatEmailImageMarkdown("img-missing", "Missing Chart"),
      "",
      "Unresolved ![remote](https://example.com/pixel.png) stays literal.",
    ].join("\n");
    const afterTable = renderEmailMarkdownToHtml(
      "| A | B |\n| --- | --- |\n| a | b |\n![Before | After](t3-email-image://pic)",
      { resolveInlineImage: (id) => ({ cid: id, alt: "image" }) },
    );
    expect(afterTable).toContain('src="cid:pic"');
    expect(afterTable.indexOf("</table>")).toBeLessThan(afterTable.indexOf("<img"));
    const inlineHtml = renderEmailMarkdownToHtml(inlineBody, {
      resolveInlineImage: (id) =>
        id === "img-chart" ? { cid: "img-chart@t3code.inline", alt: "chart.png" } : null,
    });
    expect(inlineHtml).toContain(
      '<img src="cid:img-chart@t3code.inline" alt="Q4 Chart" style="max-width:100%;height:auto;display:block;border-radius:6px;" />',
    );
    expect(inlineHtml).toContain("[Image: Missing Chart]");
    expect(inlineHtml).not.toContain("t3-email-image://");
    expect(inlineHtml).not.toContain('src="https://example.com/pixel.png"');
    expect(inlineHtml).toContain("![remote](");
    const plainText = renderEmailPlainText(inlineBody);
    expect(plainText).toContain("[Image: Q4 Chart]");
    expect(plainText).not.toContain("t3-email-image://");

    // Removing a non-matching ID leaves Markdown (including blank lines in fences) byte-for-byte unchanged.
    const fencedDoc = "Intro\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nOutro";
    expect(removeEmailImageReferences(fencedDoc, "nonexistent")).toBe(fencedDoc);
    const token = formatEmailImageMarkdown("old", "old.png");
    for (const marked of [
      "**before after**",
      "[before after](https://example.org)",
      "`before after`",
      "**before *nested after* end**",
    ]) {
      const inserted = insertEmailImageInMarkdown(
        marked,
        "new",
        "new.png",
        marked.indexOf("after"),
      );
      expect(inserted.body).toBe(`${marked}\n\n${formatEmailImageMarkdown("new", "new.png")}`);
    }
    const nested = insertEmailImageInMarkdown(token, "new", "new.png", 6);
    expect(nested.body).toBe(`${token}\n\n${formatEmailImageMarkdown("new", "new.png")}`);
    expect(removeEmailImageReferences(`A\r\n\t  B  C ${token} D  \nE`, "old")).toBe(
      "A\r\n\t  B  C D  \nE",
    );
    for (const prefix of ["", "!"]) {
      const link = `${prefix}[label](https://example.org/${token})`;
      expect(renderEmailMarkdownToHtml(link)).not.toContain("t3-email-image://");
      expect(renderEmailPlainText(link)).not.toContain("t3-email-image://");
    }

    // Inserting inside a closed or unclosed fenced code block snaps outside the fence.
    const closedInsert = insertEmailImageInMarkdown(
      "```ts\nconst x = 1;\n```\nAfter",
      "img-1",
      "shot.png",
      10,
    );
    expect(closedInsert.body).toBe(
      "```ts\nconst x = 1;\n```\n\n![shot.png](t3-email-image://img-1)\n\nAfter",
    );
    const unclosedInsert = insertEmailImageInMarkdown("```ts\nconst x = 1;", "img-2", "shot.png");
    expect(unclosedInsert.body).toBe(
      "```ts\nconst x = 1;\n```\n\n![shot.png](t3-email-image://img-2)",
    );

    // Inline (non-standalone) image tokens inside paragraphs/lists resolve without leaking scheme,
    // and 1-3 space indented code fences agree between HTML and text extractors.
    const mixedInline = [
      "Look at ![Inline Shot](t3-email-image://img-inline) right here.",
      "- Bullet with ![Missing](t3-email-image://img-absent)",
      "  ```",
      "  ![Not Parsed](t3-email-image://img-fenced)",
      "  ```",
    ].join("\n");
    const mixedHtml = renderEmailMarkdownToHtml(mixedInline, {
      resolveInlineImage: (id) =>
        id === "img-inline" ? { cid: "img-inline@t3code.inline", alt: "shot.png" } : null,
    });
    expect(mixedHtml).toContain('src="cid:img-inline@t3code.inline"');
    expect(mixedHtml).toContain("[Image: Missing]");
    expect(mixedHtml).not.toContain('src="cid:img-fenced');
    expect(mixedHtml).toContain("![Not Parsed](t3-email-image://img-fenced)");
    const mixedPlain = renderEmailPlainText(mixedInline);
    expect(mixedPlain).toContain("Look at [Image: Inline Shot] right here.");
    expect(mixedPlain).toContain("- Bullet with [Image: Missing]");
    expect(mixedPlain).toContain("  ![Not Parsed](t3-email-image://img-fenced)");

    // CRLF fenced code blocks snap cleanly without injecting spurious closing fences.
    const crlfInsert = insertEmailImageInMarkdown(
      "```ts\r\nconst x = 1;\r\n```\r\nAfter",
      "img-crlf",
      "shot.png",
      12,
    );
    expect(crlfInsert.body).toBe(
      "```ts\r\nconst x = 1;\r\n```\r\n\r\n![shot.png](t3-email-image://img-crlf)\r\n\r\nAfter",
    );
    expect(parseEmailImageLine("![shot.png](t3-email-image://img-crlf)\r")).toEqual({
      attachmentId: "img-crlf",
      alt: "shot.png",
    });

    // Nested backtick runs require exact run-length closing so code spans agree between extract and HTML.
    const singleOuter = "`a `` b ![pic](t3-email-image://photo) `";
    expect(extractEmailImageAttachmentIds(singleOuter)).toEqual([]);
    expect(renderEmailPlainText(singleOuter)).toBe(singleOuter);
    expect(
      renderEmailMarkdownToHtml(singleOuter, {
        resolveInlineImage: (id) => ({ cid: id, alt: id }),
      }),
    ).not.toContain('src="cid:photo"');
    const nestedBackticks =
      "``code ` ![Inside](t3-email-image://img-inside) `` ![Outside](t3-email-image://img-outside)";
    expect(extractEmailImageAttachmentIds(nestedBackticks)).toEqual(["img-outside"]);
    const nestedHtml = renderEmailMarkdownToHtml(nestedBackticks, {
      resolveInlineImage: (id) => ({ cid: `${id}@t3code.inline`, alt: id }),
    });
    expect(nestedHtml).not.toContain('src="cid:img-inside@t3code.inline"');
    expect(nestedHtml).toContain('src="cid:img-outside@t3code.inline"');
  });
});
