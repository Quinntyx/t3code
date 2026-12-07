import { describe, expect, it } from "vite-plus/test";

import { renderEmailMarkdownToHtml } from "./emailHtml.ts";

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

  it("handles horizontal rules after paragraphs, trailing ATX #, escaped entities, indented code blocks, and parens in links", () => {
    const html = renderEmailMarkdownToHtml(
      [
        "one",
        "---",
        "## Issue #",
        "Escaped \\&copy; stays literal",
        "See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)_baz.html)",
        "",
        '    const p = "/a_b/c.ts"; // &copy;',
      ].join("\n"),
    );

    expect(html).toMatch(/<p[^>]*>one<\/p>\s*<hr/);
    expect(html).not.toContain(
      '<h2 style="margin:16px 0 8px 0;font-size:18px;font-weight:600;line-height:1.3;">one</h2>',
    );
    expect(html).toContain(">Issue #</h2>");
    expect(html).toContain("Escaped &amp;copy; stays literal");
    expect(html).not.toContain("©");
    expect(html).not.toContain("\\&copy;");
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Foo_(bar)_baz.html"');
    expect(html).not.toContain("%5C_");
    expect(html).toContain('const p = "/a_b/c.ts"; // &amp;copy;');
    expect(html).not.toContain("/a\\_b/c.ts");
  });
});
