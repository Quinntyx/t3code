import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PEER_THREAD_SUMMARY_MAX_CHARS = 32_000;
export const PEER_THREAD_MESSAGES_JSON_MAX_CHARS = 256_000;

export const PeerThreadWarmReason = Schema.Literals([
  "mention",
  "drag",
  "worker_callback",
  "reconnect",
  "manual",
]);
export type PeerThreadWarmReason = typeof PeerThreadWarmReason.Type;

export const PeerThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  projectName: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PeerThreadRef = typeof PeerThreadRef.Type;

export const PeerThreadSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  projectName: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(IsoDateTime),
  revision: NonNegativeInt,
  summaryMarkdown: Schema.String.check(Schema.isMaxLength(PEER_THREAD_SUMMARY_MAX_CHARS)),
  messagesJson: Schema.String.check(Schema.isMaxLength(PEER_THREAD_MESSAGES_JSON_MAX_CHARS)),
  cachedAt: IsoDateTime,
  stale: Schema.Boolean,
});
export type PeerThreadSnapshot = typeof PeerThreadSnapshot.Type;

export const PeerThreadWarmInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  reason: Schema.optional(PeerThreadWarmReason),
});
export type PeerThreadWarmInput = typeof PeerThreadWarmInput.Type;

export const PeerThreadWarmStatus = Schema.Literals([
  "cached",
  "stale_cached",
  "pending_sync",
  "unavailable",
  "local",
]);
export type PeerThreadWarmStatus = typeof PeerThreadWarmStatus.Type;

export const PeerThreadWarmResult = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: PeerThreadWarmStatus,
  cachedAt: Schema.NullOr(IsoDateTime),
  stale: Schema.Boolean,
});
export type PeerThreadWarmResult = typeof PeerThreadWarmResult.Type;

export const PeerThreadSeedInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  projectName: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  summaryMarkdown: Schema.String.check(Schema.isMaxLength(PEER_THREAD_SUMMARY_MAX_CHARS)),
  messagesJson: Schema.optional(
    Schema.String.check(Schema.isMaxLength(PEER_THREAD_MESSAGES_JSON_MAX_CHARS)),
  ),
});
export type PeerThreadSeedInput = typeof PeerThreadSeedInput.Type;

export const PeerThreadSeedResult = Schema.Struct({
  snapshot: PeerThreadSnapshot,
});
export type PeerThreadSeedResult = typeof PeerThreadSeedResult.Type;

export const PeerThreadReadInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  forceRefresh: Schema.optional(Schema.Boolean),
});
export type PeerThreadReadInput = typeof PeerThreadReadInput.Type;

export const PeerThreadReadStatus = Schema.Literals([
  "fresh",
  "stale",
  "pending_sync",
  "unavailable",
  "local",
]);
export type PeerThreadReadStatus = typeof PeerThreadReadStatus.Type;

export const PeerThreadReadResult = Schema.Struct({
  status: PeerThreadReadStatus,
  snapshot: Schema.NullOr(PeerThreadSnapshot),
});
export type PeerThreadReadResult = typeof PeerThreadReadResult.Type;

export class PeerThreadCacheError extends Schema.TaggedError<PeerThreadCacheError>()(
  "PeerThreadCacheError",
  {
    message: TrimmedNonEmptyString,
    environmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
