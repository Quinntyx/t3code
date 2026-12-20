import type {
  EmailMessageSummary,
  OrchestrationV2EmailAccount,
  OrchestrationV2EmailReplyContext,
} from "@t3tools/contracts";
import { extractEmailAddress, parseEmailAddressList } from "@t3tools/shared/emailText";

import { findAercAccount } from "./aercAccounts.ts";

export { extractEmailAddress };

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
  const existingReferences = header("references")?.match(/<[^<>\s]+>/g) ?? [];
  const inheritedAncestors =
    existingReferences.length > 0
      ? existingReferences
      : (header("in-reply-to")?.match(/<[^<>\s]+>/g) ?? []);
  const references =
    originalId === undefined
      ? undefined
      : [...new Set([...inheritedAncestors.slice(-20), originalId])];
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
  const nonSelfCcAddresses =
    ownEmail === null
      ? ccAddresses
      : ccAddresses.filter((addr) => extractEmailAddress(addr) !== ownEmail);
  const suggestedTo =
    replyToAddresses.length > 0
      ? replyToAddresses
      : isFromSelf && nonSelfToAddresses.length > 0
        ? nonSelfToAddresses
        : isFromSelf && nonSelfCcAddresses.length > 0
          ? nonSelfCcAddresses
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
