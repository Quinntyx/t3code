import { renderEmailMarkdownToHtml } from "@t3tools/shared/emailHtml";
import { describe, expect, it } from "vite-plus/test";

import { buildTiptapContent } from "~/composer-rich-text-doc";

describe("TipTap composer to HTML email parity", () => {
  it("renders matching structure for non-1 lists, blockquotes, underscore paths, and literal entities", () => {
    const body = [
      "Agenda",
      "2. Start here",
      "3. Next",
      "",
      "> quoted line",
      "not quoted",
      "",
      "Check _build_/file.ts and Literal &copy; and https://github.com/my_org/my_repo/blob/main/my_file.ts",
    ].join("\n");

    const tiptapNodes = buildTiptapContent(body, () => null, { inlineTokens: false });
    const html = renderEmailMarkdownToHtml(body);

    // 1. Ordered list starting at 2 directly after plain paragraph.
    const ordered = tiptapNodes.find((node) => node.type === "orderedList") as
      | { attrs?: { start?: number } }
      | undefined;
    expect(ordered?.attrs?.start).toBe(2);
    expect(html).toContain('<ol start="2"');

    // 2. Unprefixed line after blockquote is a separate paragraph outside blockquote in both.
    const quoteIdx = tiptapNodes.findIndex((node) => node.type === "blockquote");
    expect(quoteIdx).toBeGreaterThan(-1);
    const afterQuote = tiptapNodes[quoteIdx + 1] as {
      type?: string;
      content?: Array<{ text?: string }>;
    };
    expect(afterQuote.type).toBe("paragraph");
    expect(afterQuote.content?.[0]?.text).toBe("not quoted");
    expect(html).toMatch(
      /<blockquote[^>]*>[\s\S]*quoted line[\s\S]*<\/blockquote>\s*<p[^>]*>not quoted<\/p>/,
    );

    // 3. Underscore path and HTML entity stay literal in both TipTap and sent HTML, and bare URL stays intact.
    const finalParagraph = tiptapNodes.at(-1) as {
      content?: Array<{ text?: string; marks?: Array<{ type: string }> }>;
    };
    const finalText = (finalParagraph.content ?? []).map((n) => n.text ?? "").join("");
    expect(finalText).toContain("_build_/file.ts");
    expect(finalText).toContain("Literal &copy;");
    expect(finalParagraph.content?.some((n) => n.marks?.some((m) => m.type === "italic"))).toBe(
      false,
    );
    expect(html).toContain("_build_/file.ts");
    expect(html).not.toContain("<em>build</em>");
    expect(html).toContain("Literal &amp;copy;");
    expect(html).not.toContain("©");
    expect(html).toContain('href="https://github.com/my_org/my_repo/blob/main/my_file.ts"');
    expect(html).not.toContain("%5C_");
  });

  it("keeps untouched agent drafts with paragraph+rule, trailing heading #, reference lines, and indented prose aligned with TipTap", () => {
    const body = [
      "one",
      "---",
      "## Issue #",
      "",
      "[ref]: https://example.com",
      "",
      "[ref]",
      "",
      "    indented prose line",
    ].join("\n");
    const tiptapNodes = buildTiptapContent(body, () => null, { inlineTokens: false });
    const html = renderEmailMarkdownToHtml(body);

    expect(tiptapNodes[0]?.type).toBe("paragraph");
    expect(tiptapNodes[1]?.type).toBe("horizontalRule");
    expect(tiptapNodes[2]?.type).toBe("heading");
    expect(tiptapNodes.some((node) => node.type === "codeBlock")).toBe(false);
    expect(html).toMatch(/<p[^>]*>one<\/p>\s*<hr/);
    expect(html).toContain(">Issue #</h2>");
    expect(html).toContain("[ref]: ");
    expect(html).toContain(">[ref]</p>");
    expect(html).not.toContain("<pre");
    expect(html).toContain("indented prose line");

    // Combined inline formatting around links, bare URLs, inline code, and escaped backticks matches TipTap.
    const combinedBody = [
      "**See [the guide](https://example.com) before you deploy.**",
      "_Check https://example.com please_",
      "**`x`** and \\`not code\\`",
    ].join("\n\n");
    const combinedNodes = buildTiptapContent(combinedBody, () => null, { inlineTokens: false });
    const combinedHtml = renderEmailMarkdownToHtml(combinedBody);
    const boldLinkParagraph = combinedNodes[0] as {
      content?: Array<{ text?: string; marks?: Array<{ type: string }> }>;
    };
    expect(
      boldLinkParagraph.content?.every((node) => node.marks?.some((mark) => mark.type === "bold")),
    ).toBe(true);
    expect(combinedHtml).toContain(
      '<strong>See <a href="https://example.com" style="color:#0969da;text-decoration:underline;">the guide</a> before you deploy.</strong>',
    );
    expect(combinedHtml).toContain(
      '<em>Check <a href="https://example.com" style="color:#0969da;text-decoration:underline;">https://example.com</a> please</em>',
    );
    expect(combinedHtml).toMatch(/<strong><code[^>]*>x<\/code><\/strong>/);
    expect(combinedHtml).toContain("\\`not code\\`");
    expect(combinedHtml).not.toContain(">not code</code>");
  });
});
