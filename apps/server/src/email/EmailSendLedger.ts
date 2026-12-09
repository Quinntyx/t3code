import {
  EmailRequestError,
  NodeId,
  OrchestrationV2EmailAccount,
  OrchestrationV2EmailDraft,
  OrchestrationV2EmailEditedField,
  RunId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const PendingSentFinalizationSchema = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  accounts: Schema.Array(OrchestrationV2EmailAccount),
  initialDraft: OrchestrationV2EmailDraft,
  draft: OrchestrationV2EmailDraft,
  from: Schema.String,
  edited: Schema.Array(OrchestrationV2EmailEditedField),
  nextRev: Schema.Number,
  seenRev: Schema.Number,
  lastEditedBy: Schema.Literals(["user", "agent"]),
});

export type PendingSentFinalization = typeof PendingSentFinalizationSchema.Type;

export const SendLedgerEntrySchema = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("sending"),
    revision: Schema.Number,
  }),
  Schema.Struct({
    state: Schema.Literal("sent"),
    revision: Schema.Number,
    outcome: PendingSentFinalizationSchema,
  }),
]);

export type SendLedgerEntry = typeof SendLedgerEntrySchema.Type;

const SendLedgerJson = Schema.fromJsonString(SendLedgerEntrySchema);
const decodeSendLedgerJson = Schema.decodeEffect(SendLedgerJson);
const encodeSendLedgerJson = Schema.encodeEffect(SendLedgerJson);

function isFileNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("reason" in error) {
    const reason = (error as { readonly reason?: unknown }).reason;
    if (
      typeof reason === "object" &&
      reason !== null &&
      "_tag" in reason &&
      (reason as { readonly _tag?: unknown })._tag === "NotFound"
    ) {
      return true;
    }
  }
  if ("code" in error && (error as { readonly code?: unknown }).code === "ENOENT") {
    return true;
  }
  return false;
}

export interface EmailSendLedger {
  /**
   * Authoritative read of a draft's send state (memory cache backed by disk).
   * Returns `null` only when no ledger record exists (`ENOENT`). Fails closed on unreadable or
   * corrupt ledger files so a send or edit never silently proceeds when durability state is unknown.
   */
  readonly read: (
    turnItemId: TurnItemId,
  ) => Effect.Effect<SendLedgerEntry | null, EmailRequestError>;
  /**
   * Persists durable `sending` intent before SMTP dispatch. Fails closed if disk persistence fails
   * when storage is configured so SMTP is never invoked without a durable guard.
   */
  readonly markSending: (
    turnItemId: TurnItemId,
    revision: number,
  ) => Effect.Effect<void, EmailRequestError>;
  /**
   * Records a delivered email in memory immediately and persists it durably to disk.
   * Updates memory even if the disk write fails so in-process retries still cannot duplicate delivery.
   */
  readonly markSent: (
    turnItemId: TurnItemId,
    revision: number,
    outcome: PendingSentFinalization,
  ) => Effect.Effect<void, EmailRequestError>;
  /** Clears both memory and disk ledger state once finalized or when delivery was definitely never attempted. */
  readonly clear: (turnItemId: TurnItemId) => Effect.Effect<void>;
}

export function createEmailSendLedger(deps: {
  readonly ledgerDir: string | null;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly pathService: Option.Option<Path.Path>;
  readonly random: SecureRandom.SecureRandom["Service"];
}): EmailSendLedger {
  const { ledgerDir, fileSystem, pathService, random } = deps;
  const cache = new Map<TurnItemId, SendLedgerEntry>();

  const ledgerPath = (turnItemId: TurnItemId): string | null =>
    ledgerDir !== null && Option.isSome(pathService)
      ? pathService.value.join(ledgerDir, `${encodeURIComponent(turnItemId)}.json`)
      : null;

  const writeDisk = Effect.fn("EmailSendLedger.writeDisk")(function* (
    turnItemId: TurnItemId,
    entry: SendLedgerEntry,
  ) {
    const filePath = ledgerPath(turnItemId);
    if (filePath === null || ledgerDir === null || Option.isNone(fileSystem)) return;
    const fs = fileSystem.value;
    const encoded = yield* encodeSendLedgerJson(entry).pipe(Effect.orDie);
    const tmpPath = `${filePath}.${yield* random.uuidV4()}.tmp`;
    yield* fs.makeDirectory(ledgerDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new EmailRequestError({
            reason: "record_failed",
            detail: "Could not create email send ledger directory.",
            cause,
          }),
      ),
    );
    yield* fs.writeFileString(tmpPath, encoded).pipe(
      Effect.flatMap(() => fs.rename(tmpPath, filePath)),
      Effect.tapError(() => fs.remove(tmpPath).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) =>
          new EmailRequestError({
            reason: "record_failed",
            detail: "Could not persist email send ledger safely.",
            cause,
          }),
      ),
    );
  });

  const read: EmailSendLedger["read"] = Effect.fn("EmailSendLedger.read")(function* (
    turnItemId: TurnItemId,
  ) {
    const cached = cache.get(turnItemId);
    if (cached !== undefined) return cached;
    const filePath = ledgerPath(turnItemId);
    if (filePath === null || Option.isNone(fileSystem)) return null;
    const rawResult = yield* fileSystem.value.readFileString(filePath).pipe(
      Effect.map((content) => ({ found: true as const, content })),
      Effect.catch((error) =>
        isFileNotFoundError(error)
          ? Effect.succeed({ found: false as const })
          : Effect.fail(
              new EmailRequestError({
                reason: "send_failed",
                detail:
                  "Could not read the email send ledger for this draft. Check your Sent folder before retrying.",
                cause: error,
              }),
            ),
      ),
    );
    if (!rawResult.found) return null;
    const decoded = yield* decodeSendLedgerJson(rawResult.content).pipe(
      Effect.mapError(
        (cause) =>
          new EmailRequestError({
            reason: "send_failed",
            detail:
              "The email send ledger for this draft is corrupted. Check your Sent folder before retrying or discarding.",
            cause,
          }),
      ),
    );
    cache.set(turnItemId, decoded);
    return decoded;
  });

  const markSending: EmailSendLedger["markSending"] = Effect.fn("EmailSendLedger.markSending")(
    function* (turnItemId: TurnItemId, revision: number) {
      const entry: SendLedgerEntry = { state: "sending", revision };
      yield* writeDisk(turnItemId, entry);
      cache.set(turnItemId, entry);
    },
  );

  const markSent: EmailSendLedger["markSent"] = Effect.fn("EmailSendLedger.markSent")(function* (
    turnItemId: TurnItemId,
    revision: number,
    outcome: PendingSentFinalization,
  ) {
    const entry: SendLedgerEntry = { state: "sent", revision, outcome };
    // Record in memory first so even if disk persistence fails after SMTP succeeded, in-process
    // retries still finalize without calling SMTP again.
    cache.set(turnItemId, entry);
    yield* writeDisk(turnItemId, entry);
  });

  const clear: EmailSendLedger["clear"] = Effect.fn("EmailSendLedger.clear")(function* (
    turnItemId: TurnItemId,
  ) {
    cache.delete(turnItemId);
    const filePath = ledgerPath(turnItemId);
    if (filePath === null || Option.isNone(fileSystem)) return;
    yield* fileSystem.value.remove(filePath).pipe(Effect.ignore);
  });

  return { read, markSending, markSent, clear };
}
