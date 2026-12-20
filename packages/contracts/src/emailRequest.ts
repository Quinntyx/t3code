import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import { EmailMessageRef, EmailMessageSummary } from "./emailInbox.ts";
import {
  OrchestrationV2EmailDraft,
  OrchestrationV2EmailDraftEditor,
  OrchestrationV2EmailReplyContext,
} from "./orchestrationV2.ts";

/** The server sends the email itself; both send and discard preserve the latest draft edits. */
export const EmailRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  baseRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  answer: Schema.Union([
    Schema.Struct({ type: Schema.Literal("send"), draft: OrchestrationV2EmailDraft }),
    Schema.Struct({
      type: Schema.Literal("close_unconfirmed"),
      deliveryAttemptId: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      type: Schema.Literal("discard"),
      draft: Schema.optional(OrchestrationV2EmailDraft),
    }),
  ]),
});
export type EmailRequestAnswerInput = typeof EmailRequestAnswerInput.Type;

export const EmailRequestUpdateDraftInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  draft: OrchestrationV2EmailDraft,
  baseRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type EmailRequestUpdateDraftInput = typeof EmailRequestUpdateDraftInput.Type;

export const EmailRequestUpdateDraftResult = Schema.Struct({
  draft: OrchestrationV2EmailDraft,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastEditedBy: OrchestrationV2EmailDraftEditor,
});
export type EmailRequestUpdateDraftResult = typeof EmailRequestUpdateDraftResult.Type;

export const EmailInboxSearchRpcInput = Schema.Struct({
  account: Schema.optional(TrimmedNonEmptyString),
  query: Schema.String.check(Schema.isMaxLength(4096)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type EmailInboxSearchRpcInput = typeof EmailInboxSearchRpcInput.Type;

export const EmailInboxSearchRpcResult = Schema.Struct({
  available: Schema.Boolean,
  accounts: Schema.Array(Schema.String),
  account: Schema.optionalKey(Schema.String),
  messages: Schema.Array(EmailMessageSummary),
  unavailableReason: Schema.optional(Schema.String),
});
export type EmailInboxSearchRpcResult = typeof EmailInboxSearchRpcResult.Type;

export const EmailResolveReplyInput = Schema.Struct({
  ref: EmailMessageRef,
  replyAll: Schema.optional(Schema.Boolean),
});
export type EmailResolveReplyInput = typeof EmailResolveReplyInput.Type;

export const EmailResolveReplyResult = Schema.Struct({
  replyTo: OrchestrationV2EmailReplyContext,
  inReplyTo: Schema.optional(Schema.String),
  references: Schema.optional(Schema.Array(Schema.String)),
  suggestedAccount: Schema.optional(TrimmedNonEmptyString),
  suggestedTo: Schema.Array(TrimmedNonEmptyString),
  suggestedCc: Schema.Array(TrimmedNonEmptyString),
  suggestedSubject: Schema.String,
});
export type EmailResolveReplyResult = typeof EmailResolveReplyResult.Type;

/** One aerc account and whether T3 Code can send from it. */
export const EmailAccountStatus = Schema.Struct({
  name: Schema.String,
  from: Schema.optionalKey(Schema.String),
  /** How it sends, e.g. "SMTP smtp.gmail.com:587 · OAuth2 token from outgoing-cred-cmd". */
  sending: Schema.optionalKey(Schema.String),
  /** Why T3 Code can't send from it. */
  problem: Schema.optionalKey(Schema.String),
});
export type EmailAccountStatus = typeof EmailAccountStatus.Type;

export const EmailAccountsReport = Schema.Struct({
  /** The accounts.conf that was read. */
  file: Schema.String,
  /** Could not read the file, e.g. "No such file". */
  fileProblem: Schema.optionalKey(Schema.String),
  accounts: Schema.Array(EmailAccountStatus),
});
export type EmailAccountsReport = typeof EmailAccountsReport.Type;

const EMAIL_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the email.",
  not_found: "This email no longer exists.",
  already_answered: "This email was already sent or discarded.",
  agent_stopped: "The agent that drafted this email has stopped.",
  no_recipients: "Add at least one recipient.",
  invalid_recipient: "Check the email addresses in To, Cc, and Bcc.",
  unknown_account: "That account is no longer in the mail client's config.",
  unsupported_account: "T3 Code can't send from this account's outgoing setting.",
  credentials_failed: "Could not get this account's credentials.",
  send_failed: "Could not send the email.",
  delivery_unknown:
    "Delivery is unconfirmed. Check your sent mail before composing another message.",
  record_failed: "Sent the email, but could not update the card.",
  draft_save_failed: "Could not save the email draft.",
  discard_failed: "Could not discard the email draft.",
  draft_conflict: "The email draft changed on the server.",
  invalid_attachment: "One or more attachments are missing or invalid.",
} as const;

export const EmailRequestFailureReason = Schema.Literals(
  Object.keys(EMAIL_REQUEST_FAILURE_MESSAGES) as Array<keyof typeof EMAIL_REQUEST_FAILURE_MESSAGES>,
);
export type EmailRequestFailureReason = typeof EmailRequestFailureReason.Type;

export class EmailRequestError extends Schema.TaggedError<EmailRequestError>()(
  "EmailRequestError",
  {
    reason: EmailRequestFailureReason,
    /** What the mail server or credential command said, for the user to act on. */
    detail: Schema.optionalKey(Schema.String),
    /** Authoritative latest server draft returned on `draft_conflict` so clients stay atomic. */
    currentDraft: Schema.optionalKey(OrchestrationV2EmailDraft),
    currentRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const base = EMAIL_REQUEST_FAILURE_MESSAGES[this.reason];
    return this.detail === undefined ? base : `${base} ${this.detail}`;
  }
}
