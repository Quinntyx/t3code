import nodemailer from "nodemailer";
import { describe, expect, it } from "vite-plus/test";

import { buildMailOptions, isDefiniteRejection } from "./Mailer.ts";

it("distinguishes SMTP refusals and pre-session connect failures from post-DATA socket drops", () => {
  expect(isDefiniteRejection({ command: "DATA", responseCode: 550 })).toBe(true);
  expect(isDefiniteRejection({ command: "CONN", code: "EDNS" })).toBe(true);
  expect(isDefiniteRejection({ command: "CONN", code: "ESOCKET", syscall: "connect" })).toBe(true);
  expect(isDefiniteRejection({ command: "CONN", code: "ECONNREFUSED" })).toBe(true);
  expect(isDefiniteRejection({ command: "CONN", code: "EAUTH" })).toBe(true);
  expect(isDefiniteRejection({ command: "API", code: "EENVELOPE" })).toBe(true);
  for (const code of ["ENOENT", "EACCES"]) {
    expect(isDefiniteRejection({ syscall: "spawn /usr/sbin/sendmail", code })).toBe(true);
    expect(isDefiniteRejection({ syscall: "open", code })).toBe(false);
  }
  for (const code of ["ETIMEDOUT", "ESOCKET", "ECONNECTION"]) {
    expect(isDefiniteRejection({ command: "CONN", code })).toBe(false);
  }
});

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

  it("embeds inline CID images in multipart/related HTML, replaces tokens in text/plain, and omits unreferenced inline images", async () => {
    const pngBytes = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const options = buildMailOptions(
      "Ada <ada@example.com>",
      {
        account: "work",
        to: ["bob@example.com"],
        cc: [],
        bcc: [],
        subject: "Chart",
        body: "See below:\n\n![Launch Chart](t3-email-image://img-1)\n\n[Thanks](https://example.org/![hidden](t3-email-image://img-deleted))\n\n| A | B |\n| --- | --- |\n| x | y | ![hidden](t3-email-image://img-deleted) |",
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
        {
          id: "img-deleted",
          filename: "deleted-screenshot.png",
          contentType: "image/png",
          content: pngBytes,
          disposition: "inline",
          cid: "img-deleted@t3code.inline",
        },
      ],
    );

    expect(options.attachments).toHaveLength(1);
    expect(options.attachments?.[0]?.filename).toBe("chart.png");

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
