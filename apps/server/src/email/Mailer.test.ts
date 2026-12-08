import nodemailer from "nodemailer";
import { describe, expect, it } from "vite-plus/test";

import { buildMailOptions } from "./Mailer.ts";

describe("Mailer MIME compilation", () => {
  it("builds a multipart/alternative HTML + plain-text email with threading headers and attachments", async () => {
    const options = buildMailOptions(
      "Ada <ada@example.com>",
      {
        account: "work",
        to: ["bob@example.com"],
        cc: ["carol@example.com"],
        bcc: [],
        subject: "Re: Launch",
        body: "Hi **Bob**,\n\nSee the `plan` attached.",
        inReplyTo: "<prev@example.com>",
        references: ["<root@example.com>", "<prev@example.com>"],
      },
      [
        {
          filename: "plan.pdf",
          contentType: "application/pdf",
          content: new TextEncoder().encode("%PDF-1.7"),
        },
      ],
    );

    const transport = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: "unix",
    });
    const info = await transport.sendMail(options);
    const raw = info.message.toString("utf8");

    expect(raw).toContain("Content-Type: multipart/mixed;");
    expect(raw).toContain("Content-Type: multipart/alternative;");
    expect(raw).toContain("Content-Type: text/plain");
    expect(raw).toContain("Content-Type: text/html");
    expect(raw).toContain("<strong>Bob</strong>");
    expect(raw).toContain("In-Reply-To: <prev@example.com>");
    expect(raw).toContain("References: <root@example.com> <prev@example.com>");
    expect(raw).toContain("Content-Disposition: attachment; filename=plan.pdf");
  });

  it("embeds inline CID images in multipart/related HTML and replaces tokens in text/plain", async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const options = buildMailOptions(
      "Ada <ada@example.com>",
      {
        account: "work",
        to: ["bob@example.com"],
        cc: [],
        bcc: [],
        subject: "Chart",
        body: "See below:\n\n![Launch Chart](t3-email-image://img-1)\n\nThanks.",
      },
      [
        {
          id: "img-1",
          filename: "chart.png",
          contentType: "image/png",
          content: pngBytes,
          disposition: "inline",
          cid: "img-1@t3code.inline",
        },
      ],
    );

    const transport = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: "unix",
    });
    const info = await transport.sendMail(options);
    const raw = info.message.toString("utf8");

    expect(raw).toContain("Content-Type: multipart/related;");
    expect(raw).toContain("Content-ID: <img-1@t3code.inline>");
    expect(raw).toContain("Content-Disposition: inline; filename=chart.png");
    expect(raw).toContain('src=3D"cid:img-1@t3code.inline"');
    expect(raw).toContain("[Image: Launch Chart]");
    expect(raw).not.toContain("t3-email-image://");
  });
});
