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
  });
});
