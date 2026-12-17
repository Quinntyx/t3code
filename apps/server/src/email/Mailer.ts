import {
  EmailRequestError,
  type EmailAccountsReport,
  type OrchestrationV2EmailAccount,
  type OrchestrationV2EmailDraft,
} from "@t3tools/contracts";
import { renderEmailMarkdownToHtml } from "@t3tools/shared/emailHtml";
import { isInlineImageMimeType, renderEmailPlainText } from "@t3tools/shared/emailText";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Nodemailer from "nodemailer";
import parseAddresses from "nodemailer/lib/addressparser/index.js";

import * as ServerSettings from "../serverSettings.ts";
import {
  describeAercAccounts,
  findAercAccount,
  parseAercAccounts,
  parseAercOutgoing,
  type AercAccount,
} from "./aercAccounts.ts";

const CREDENTIAL_TIMEOUT = Duration.seconds(30);
const SMTP_TIMEOUTS = { connectionTimeout: 30_000, greetingTimeout: 30_000, socketTimeout: 60_000 };

export interface ResolvedEmailAttachment {
  readonly id?: string;
  readonly filename: string;
  readonly contentType: string;
  readonly content: Uint8Array;
  readonly disposition?: "attachment" | "inline";
  readonly cid?: string;
}

/** Sends mail as the server host's aerc accounts. */
export class Mailer extends Context.Service<
  Mailer,
  {
    /** Empty when this host has no aerc account that can send. */
    readonly accounts: Effect.Effect<ReadonlyArray<OrchestrationV2EmailAccount>>;
    readonly send: (
      sender: OrchestrationV2EmailAccount,
      draft: OrchestrationV2EmailDraft,
      attachments?: ReadonlyArray<ResolvedEmailAttachment>,
    ) => Effect.Effect<{ readonly rejectedRecipients: readonly string[] }, EmailRequestError>;
    /** Every account in the configured accounts.conf and whether it can send, for settings. */
    readonly report: Effect.Effect<EmailAccountsReport>;
  }
>()("t3/email/Mailer") {}

export function buildMailOptions(
  from: string,
  draft: OrchestrationV2EmailDraft,
  attachments: ReadonlyArray<ResolvedEmailAttachment> = [],
) {
  const referencedInlineIds = new Set<string>();
  const inlineById = new Map<string, { readonly cid: string; readonly filename: string }>();
  for (const att of attachments) {
    if (
      att.id !== undefined &&
      att.disposition === "inline" &&
      isInlineImageMimeType(att.contentType)
    ) {
      inlineById.set(att.id, {
        cid: att.cid ?? `${att.id}@t3code.inline`,
        filename: att.filename,
      });
    }
  }
  const plainText = renderEmailPlainText(
    draft.body,
    (attachmentId) => inlineById.get(attachmentId)?.filename ?? null,
  );
  const html = renderEmailMarkdownToHtml(draft.body, {
    resolveInlineImage: (attachmentId) => {
      const entry = inlineById.get(attachmentId);
      if (entry) referencedInlineIds.add(attachmentId);
      return entry === undefined ? null : { cid: entry.cid, alt: entry.filename };
    },
  });
  const deliveredAttachments = attachments.filter(
    (att) =>
      att.disposition !== "inline" || (att.id !== undefined && referencedInlineIds.has(att.id)),
  );
  return {
    from,
    to: [...draft.to],
    ...(draft.cc.length > 0 ? { cc: [...draft.cc] } : {}),
    ...(draft.bcc.length > 0 ? { bcc: [...draft.bcc] } : {}),
    subject: draft.subject,
    text: plainText,
    html,
    ...(deliveredAttachments.length > 0
      ? {
          attachments: deliveredAttachments.map((att) => {
            const inline = att.id !== undefined ? inlineById.get(att.id) : undefined;
            return {
              filename: att.filename,
              content: Buffer.from(att.content),
              contentType: att.contentType,
              ...(inline !== undefined
                ? { cid: inline.cid, contentDisposition: "inline" as const }
                : {}),
            };
          }),
        }
      : {}),
    ...(draft.inReplyTo === undefined ? {} : { inReplyTo: draft.inReplyTo }),
    ...(draft.references === undefined ? {} : { references: [...draft.references] }),
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* Config.all({
    home: Config.String("HOME").pipe(Config.withDefault("")),
    configHome: Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault("")),
  }).pipe(Effect.orDie);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const defaultAccountsFile = path.join(
    env.configHome || path.join(env.home, ".config"),
    "aerc",
    "accounts.conf",
  );
  const accountsFile = Option.match(serverSettings, {
    onNone: () => Effect.succeed(defaultAccountsFile),
    onSome: (service) =>
      service.getSettings.pipe(
        Effect.map(({ emailAccountsFile: file }) =>
          file === ""
            ? defaultAccountsFile
            : file === "~" || file.startsWith("~/")
              ? path.join(env.home, file.slice(1))
              : file,
        ),
        Effect.orElseSucceed(() => defaultAccountsFile),
      ),
  });

  // Read on each use so edits to the mail client's config apply without a restart.
  const loadAccounts = accountsFile.pipe(
    Effect.flatMap((file) => fileSystem.readFileString(file)),
    Effect.map(parseAercAccounts),
    Effect.orElseSucceed((): ReadonlyArray<AercAccount> => []),
  );

  const report = Effect.gen(function* () {
    const file = yield* accountsFile;
    return yield* fileSystem.readFileString(file).pipe(
      Effect.map((text): EmailAccountsReport => ({ file, accounts: describeAercAccounts(text) })),
      Effect.catch((error) =>
        Effect.succeed<EmailAccountsReport>({
          file,
          fileProblem:
            error.reason._tag === "NotFound" ? "No file at this path." : "Could not read the file.",
          accounts: [],
        }),
      ),
    );
  }).pipe(Effect.withSpan("Mailer.report"));

  const credential = Effect.fn("Mailer.credential")(function* (command: string) {
    const output = yield* spawner
      .spawn(
        ChildProcess.make("sh", ["-c", command], {
          stdin: "ignore",
          stderr: "pipe",
        }),
      )
      .pipe(
        Effect.flatMap((handle) =>
          Effect.all(
            [
              handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
              handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          ),
        ),
        Effect.scoped,
        Effect.timeoutOption(CREDENTIAL_TIMEOUT),
        Effect.mapError((cause) => new EmailRequestError({ reason: "credentials_failed", cause })),
      );
    if (Option.isNone(output)) {
      return yield* new EmailRequestError({
        reason: "credentials_failed",
        detail: "The credential command timed out.",
      });
    }
    const [stdout, stderr, exitCode] = output.value;
    const value = stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (exitCode !== 0 || value === "") {
      const said = stderr.trim().split(/\r?\n/).at(-1);
      return yield* new EmailRequestError({
        reason: "credentials_failed",
        ...(said ? { detail: said } : {}),
      });
    }
    return value;
  });

  const transportFor = Effect.fn("Mailer.transportFor")(function* (account: AercAccount) {
    const outgoing = parseAercOutgoing(account.outgoing);
    switch (outgoing.kind) {
      case "unsupported":
        return yield* new EmailRequestError({
          reason: "unsupported_account",
          ...(outgoing.scheme ? { detail: `(${outgoing.scheme})` } : {}),
        });
      case "sendmail":
        return Nodemailer.createTransport({
          sendmail: true,
          path: outgoing.command,
          ...(outgoing.args.length > 0 ? { args: [...outgoing.args] } : {}),
          newline: "unix",
        });
      case "smtp": {
        const password =
          account.outgoingCredCmd === undefined
            ? outgoing.password
            : yield* credential(account.outgoingCredCmd);
        const user = outgoing.user ?? "";
        return Nodemailer.createTransport({
          host: outgoing.host,
          port: outgoing.port,
          secure: outgoing.tls === "implicit",
          requireTLS: outgoing.tls === "starttls",
          ignoreTLS: outgoing.tls === "none",
          ...SMTP_TIMEOUTS,
          // Like aerc, an account without credentials sends unauthenticated.
          ...(outgoing.auth === "none" || (user === "" && password === undefined)
            ? {}
            : outgoing.auth === "xoauth2"
              ? {
                  auth: {
                    type: "OAuth2" as const,
                    user,
                    accessToken: password ?? "",
                  },
                }
              : {
                  authMethod: outgoing.auth === "login" ? "LOGIN" : "PLAIN",
                  auth: { user, pass: password ?? "" },
                }),
        });
      }
    }
  });

  const send: Mailer["Service"]["send"] = Effect.fn("Mailer.send")(function* (
    sender,
    draft,
    attachments = [],
  ) {
    const account = findAercAccount(yield* loadAccounts, sender);
    if (account === undefined) return yield* new EmailRequestError({ reason: "unknown_account" });
    const transport = yield* transportFor(account);
    // A disconnect after DATA can hide an acceptance. Only explicit rejection or pre-DATA failure is retryable.
    const info = yield* Effect.tryPromise({
      try: () => transport.sendMail(buildMailOptions(account.from, draft, attachments)),
      catch: (cause) =>
        new EmailRequestError({
          reason: isDefiniteRejection(cause) ? "send_failed" : "delivery_unknown",
          ...(cause instanceof Error && cause.message ? { detail: cause.message } : {}),
          cause,
        }),
    }).pipe(Effect.ensuring(Effect.sync(() => transport.close())));
    return {
      // The sendmail transport omits rejected at runtime despite Nodemailer's declarations.
      rejectedRecipients: (info.rejected ?? []).map((entry) =>
        typeof entry === "string" ? entry : entry.address,
      ),
    };
  });

  return Mailer.of({
    accounts: loadAccounts.pipe(
      Effect.map((accounts) => accounts.map(({ name, from }) => ({ name, from }))),
    ),
    send,
    report,
  });
});

export function hasValidRecipients(draft: OrchestrationV2EmailDraft): boolean {
  return [...draft.to, ...draft.cc, ...draft.bcc].every((field) => {
    const addresses = parseAddresses(field, { flatten: true });
    return addresses.length > 0 && addresses.every(({ address }) => /^.+@[^@\s]+$/.test(address));
  });
}

export function isDefiniteRejection(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if (
    "responseCode" in cause &&
    typeof cause.responseCode === "number" &&
    cause.responseCode >= 400 &&
    cause.responseCode < 600
  )
    return true;
  // Nodemailer reports socket errors and timeouts as CONN even while waiting for the final DATA reply.
  // Connection establishment, DNS resolution, process spawn, and pre-session auth/TLS errors occur
  // before any DATA payload can be accepted, so they are always safe to retry.
  if ("code" in cause && typeof cause.code === "string") {
    if (
      [
        "EDNS",
        "ECONNREFUSED",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "ENOTFOUND",
        "EAI_AGAIN",
        "EAUTH",
        "ETLS",
      ].includes(cause.code)
    ) {
      return true;
    }
  }
  if ("syscall" in cause && typeof cause.syscall === "string") {
    if (
      cause.syscall === "connect" ||
      cause.syscall === "getaddrinfo" ||
      cause.syscall.startsWith("spawn ")
    ) {
      return true;
    }
  }
  if (
    "code" in cause &&
    cause.code === "EENVELOPE" &&
    "command" in cause &&
    cause.command === "API"
  )
    return true;
  return (
    "command" in cause &&
    typeof cause.command === "string" &&
    ["EHLO", "HELO", "STARTTLS", "AUTH", "MAIL FROM", "RCPT TO"].includes(cause.command)
  );
}

export const layer = Layer.effect(Mailer, make);
