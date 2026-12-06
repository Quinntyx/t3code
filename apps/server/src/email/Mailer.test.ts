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
});
