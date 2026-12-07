import type {
  EmailMessageSummary,
  OrchestrationV2EmailAccount,
  OrchestrationV2EmailReplyContext,
} from "@t3tools/contracts";
import { parseEmailAddressList } from "@t3tools/shared/emailText";

import { findAercAccount } from "./aercAccounts.ts";

/** Extracts the normalized addr-spec from an RFC 5322 mailbox string, ignoring angle brackets inside quotes. */
export const extractEmailAddress = (raw: string): string => {
  let inQuotes = false;
  let lastAngle: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "<") {
      const close = raw.indexOf(">", i + 1);
      if (close !== -1) {
        const inside = raw.slice(i + 1, close).trim();
        if (/^[^<>\s]+@[^<>\s]+$/.test(inside)) {
          lastAngle = inside;
        }
        i = close;
      }
    }
  }
  return (lastAngle ?? raw).trim().toLowerCase();
};

export interface DerivedReplyFields {
  readonly reply: EmailMessageSummary;
  readonly replyTo: OrchestrationV2EmailReplyContext;
  readonly inReplyTo: string | undefined;
  readonly references: ReadonlyArray<string> | undefined;
  readonly suggestedAccount: string | undefined;
  readonly suggestedTo: ReadonlyArray<string>;
  readonly suggestedCc: ReadonlyArray<string>;
  readonly suggestedSubject: string;
}

/**
 * Derives RFC 5322 reply threading headers, recipient suggestions, and subject from an inbox message.
 * Handles multi-address `Reply-To`, replies to the user's own sent mail, and Reply-All deduplication.
 */
export function deriveReplyFields(
  reply: EmailMessageSummary,
  accounts: ReadonlyArray<OrchestrationV2EmailAccount>,
  replyAll: boolean,
): DerivedReplyFields {
  const header = (name: string) =>
    reply.headers[name] ??
    Object.entries(reply.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const originalId =
    header("message-id")?.match(/<[^<>\s]+>/)?.[0] ??
    (/^[^<>\s"]+$/.test(reply.messageId) ? `<${reply.messageId}>` : undefined);
  const references =
    originalId === undefined
      ? undefined
      : [
          ...new Set([
            ...(header("references")?.match(/<[^<>\s]+>/g) ?? []).slice(-20),
            originalId,
          ]),
        ];
  const matchedAccount = findAercAccount(accounts, reply.account);
  const ownEmail = matchedAccount ? extractEmailAddress(matchedAccount.from) : null;
  const replyToAddresses = parseEmailAddressList(header("reply-to"));
  const fromAddresses = parseEmailAddressList(header("from"));
  const toAddresses = parseEmailAddressList(header("to"));
  const ccAddresses = parseEmailAddressList(header("cc"));
  const isFromSelf =
    ownEmail !== null &&
    fromAddresses.length > 0 &&
    fromAddresses.every((addr) => extractEmailAddress(addr) === ownEmail);
  const nonSelfToAddresses =
    ownEmail === null
      ? toAddresses
      : toAddresses.filter((addr) => extractEmailAddress(addr) !== ownEmail);
  const suggestedTo =
    replyToAddresses.length > 0
      ? replyToAddresses
      : isFromSelf && nonSelfToAddresses.length > 0
        ? nonSelfToAddresses
        : fromAddresses;
  const seenAddresses = new Set<string>(suggestedTo.map(extractEmailAddress));
  if (ownEmail) seenAddresses.add(ownEmail);
  const suggestedCc: Array<string> = [];
  if (replyAll) {
    for (const candidate of [...toAddresses, ...ccAddresses]) {
      const normalized = extractEmailAddress(candidate);
      if (!normalized || seenAddresses.has(normalized)) continue;
      seenAddresses.add(normalized);
      suggestedCc.push(candidate);
    }
  }
  const originalSubject = header("subject")?.trim();
  const suggestedSubject =
    originalSubject === undefined || originalSubject === ""
      ? ""
      : /^re:/i.test(originalSubject)
        ? originalSubject
        : `Re: ${originalSubject}`;
  const replyTo: OrchestrationV2EmailReplyContext = {
    account: reply.account,
    messageId: reply.messageId,
    ...(originalSubject ? { subject: originalSubject } : {}),
    ...(header("from") ? { from: header("from") } : {}),
    ...(header("date") ? { date: header("date") } : {}),
  };
  return {
    reply,
    replyTo,
    inReplyTo: originalId,
    references,
    suggestedAccount: matchedAccount?.name,
    suggestedTo,
    suggestedCc,
    suggestedSubject,
  };
}
