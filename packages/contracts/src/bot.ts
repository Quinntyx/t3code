import * as Schema from "effect/Schema";

import {
  BotCategoryId,
  BotEventId,
  BotId,
  BotMessageId,
  BotRoomId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  StreamEventId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

const BOT_NAME_MAX_CHARS = 80;
const BOT_HANDLE_MAX_CHARS = 32;
const BOT_DESCRIPTION_MAX_CHARS = 400;
const BOT_PERSONA_MAX_CHARS = 12_000;
export const BOT_MEMORY_MARKDOWN_MAX_CHARS = 36_000;
export const BOT_MESSAGE_MAX_CHARS = 32_000;
export const BOT_DEFAULT_CONTEXT_RELEASE_GRACE_MINUTES = 15;
export const BOT_MAX_MENTION_HOPS = 3;

const BOT_HANDLE_PATTERN = /^[a-z0-9][a-z0-9-_]{0,31}$/;
export const BotHandle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BOT_HANDLE_MAX_CHARS),
  Schema.isPattern(BOT_HANDLE_PATTERN),
);
export type BotHandle = typeof BotHandle.Type;

const BOT_ROOM_SLUG_PATTERN = /^[a-z0-9][a-z0-9-_]{0,47}$/;
export const BotRoomSlug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(48),
  Schema.isPattern(BOT_ROOM_SLUG_PATTERN),
);
export type BotRoomSlug = typeof BotRoomSlug.Type;

export const BotAccentColorName = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type BotAccentColorName = typeof BotAccentColorName.Type;

export const BotAccentHexColor = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));
export type BotAccentHexColor = typeof BotAccentHexColor.Type;

export const BotAccentColor = Schema.Union([BotAccentColorName, BotAccentHexColor]);
export type BotAccentColor = typeof BotAccentColor.Type;

export const BotAvatarImage = Schema.String.check(
  Schema.isMaxLength(262_144),
  Schema.isPattern(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/),
);
export type BotAvatarImage = typeof BotAvatarImage.Type;

export const BotPresenceStatus = Schema.Literals([
  "idle",
  "working",
  "reactive",
  "needs_attention",
  "error",
]);
export type BotPresenceStatus = typeof BotPresenceStatus.Type;

export const BotNotificationUrgency = Schema.Literals(["silent", "when_idle", "interrupt"]);
export type BotNotificationUrgency = typeof BotNotificationUrgency.Type;

export const BotEventOrigin = Schema.Literals([
  "timer",
  "webhook",
  "mcp_push",
  "thread_lifecycle",
  "thread_update",
  "room_mention",
  "manual",
]);
export type BotEventOrigin = typeof BotEventOrigin.Type;

export const BotMemory = Schema.Struct({
  markdown: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_MARKDOWN_MAX_CHARS)),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type BotMemory = typeof BotMemory.Type;

export const BotMemoryPatch = Schema.Struct({
  markdown: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_MEMORY_MARKDOWN_MAX_CHARS))),
});
export type BotMemoryPatch = typeof BotMemoryPatch.Type;

export const BotThreadLifetimeMinutes = PositiveInt.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(1_440),
);
export type BotThreadLifetimeMinutes = typeof BotThreadLifetimeMinutes.Type;

export const BotContextReleaseGraceMinutes = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(1_440),
);
export type BotContextReleaseGraceMinutes = typeof BotContextReleaseGraceMinutes.Type;

export const BotThreadLifetime = Schema.Struct({
  threadId: ThreadId,
  botId: BotId,
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  originRoomId: Schema.NullOr(BotRoomId),
  lifetimeMinutes: Schema.NullOr(BotThreadLifetimeMinutes),
  assignedAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  expiredAt: Schema.NullOr(IsoDateTime),
  settledAt: Schema.NullOr(IsoDateTime),
  lifetimeEventId: Schema.NullOr(StreamEventId),
  episodeSummary: Schema.NullOr(Schema.String),
});
export type BotThreadLifetime = typeof BotThreadLifetime.Type;

export const BotCategory = Schema.Struct({
  id: BotCategoryId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  position: NonNegativeInt,
  collapsed: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotCategory = typeof BotCategory.Type;

export const BotRoom = Schema.Struct({
  id: BotRoomId,
  slug: BotRoomSlug,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_CHARS)),
  categoryId: Schema.NullOr(BotCategoryId),
  position: NonNegativeInt,
  projectId: Schema.NullOr(ProjectId),
  leadBotId: Schema.NullOr(BotId),
  memberBotIds: Schema.Array(BotId),
  /** Maps participating bot IDs to their live provider session thread IDs for Agent Trace inspection. */
  roomSessionThreadIds: Schema.optional(Schema.Record(Schema.String, ThreadId)),
  /** Bot IDs with an explicit pending context reset in this room. */
  resetScheduledBotIds: Schema.optional(Schema.Array(BotId)),
  unreadCount: NonNegativeInt,
  lastMessageAt: Schema.NullOr(IsoDateTime),
  lastReadAt: Schema.NullOr(IsoDateTime),
  archived: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRoom = typeof BotRoom.Type;

export const Bot = Schema.Struct({
  id: BotId,
  handle: BotHandle,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_CHARS)),
  description: Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_CHARS)),
  avatarEmoji: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(16))),
  avatarImage: Schema.optional(Schema.NullOr(BotAvatarImage)),
  accentColor: BotAccentColor,
  categoryId: Schema.NullOr(BotCategoryId),
  position: NonNegativeInt,
  modelSelection: ModelSelection,
  fallbackModelSelections: Schema.Array(ModelSelection),
  foldingModelSelection: Schema.NullOr(ModelSelection),
  personaPrompt: Schema.String.check(Schema.isMaxLength(BOT_PERSONA_MAX_CHARS)),
  runtimeMode: RuntimeMode,
  defaultThreadLifetimeMinutes: Schema.NullOr(BotThreadLifetimeMinutes),
  contextReleaseGraceMinutes: BotContextReleaseGraceMinutes,
  dmThreadId: Schema.NullOr(ThreadId),
  dmContextReleaseAfter: Schema.NullOr(IsoDateTime),
  dmContextResetScheduled: Schema.Boolean,
  memory: BotMemory,
  presence: BotPresenceStatus,
  hasActiveHeartbeat: Schema.Boolean,
  hasActiveDreaming: Schema.Boolean,
  lastUserMessageAt: Schema.NullOr(IsoDateTime),
  lastActivityAt: Schema.NullOr(IsoDateTime),
  lastReadAt: Schema.NullOr(IsoDateTime),
  lastReflectionAt: Schema.NullOr(IsoDateTime),
  unreadCount: NonNegativeInt,
  pendingSilentCount: NonNegativeInt,
  activeThreadCount: NonNegativeInt,
  archived: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Bot = typeof Bot.Type;

export const BotMessageRole = Schema.Literals(["user", "bot", "system"]);
export type BotMessageRole = typeof BotMessageRole.Type;

export const BotMessageVisibility = Schema.Literals(["visible", "monologue"]);
export type BotMessageVisibility = typeof BotMessageVisibility.Type;

export const BotMessageKind = Schema.Literals([
  "user_message",
  "bot_message",
  "inner_monologue",
  "heartbeat_noop",
  "wakeup_silent",
  "thread_dispatch",
  "event_notice",
  "dream_summary",
]);
export type BotMessageKind = typeof BotMessageKind.Type;

export const BotBubbledActionKind = Schema.Literals([
  "secret_request",
  "email_request",
  "approval",
  "question",
]);
export type BotBubbledActionKind = typeof BotBubbledActionKind.Type;

export const BotMessageActionRef = Schema.Struct({
  threadId: ThreadId,
  kind: BotBubbledActionKind,
  itemId: TrimmedNonEmptyString,
});
export type BotMessageActionRef = typeof BotMessageActionRef.Type;

export const BotChatMessage = Schema.Struct({
  id: BotMessageId,
  botId: Schema.NullOr(BotId),
  roomId: Schema.NullOr(BotRoomId),
  role: BotMessageRole,
  visibility: BotMessageVisibility,
  kind: BotMessageKind,
  text: Schema.String,
  runId: Schema.NullOr(RunId),
  threadId: Schema.NullOr(ThreadId),
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  actionRef: Schema.NullOr(BotMessageActionRef),
  createdAt: IsoDateTime,
});
export type BotChatMessage = typeof BotChatMessage.Type;

export const BotInboxEvent = Schema.Struct({
  id: BotEventId,
  botId: BotId,
  roomId: Schema.NullOr(BotRoomId),
  source: BotEventOrigin,
  urgency: BotNotificationUrgency,
  threadId: Schema.NullOr(ThreadId),
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  projectId: Schema.NullOr(ProjectId),
  title: Schema.String,
  body: Schema.String,
  eventStreamId: Schema.NullOr(StreamEventId),
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
  digestedAt: Schema.NullOr(IsoDateTime),
});
export type BotInboxEvent = typeof BotInboxEvent.Type;

export const BotListInput = Schema.Struct({
  includeArchived: Schema.optional(Schema.Boolean),
});
export type BotListInput = typeof BotListInput.Type;

export const BotActiveThinking = Schema.Struct({
  botId: BotId,
  roomId: Schema.NullOr(BotRoomId),
});
export type BotActiveThinking = typeof BotActiveThinking.Type;

export const BotListResult = Schema.Struct({
  bots: Schema.Array(Bot),
  categories: Schema.Array(BotCategory),
  rooms: Schema.Array(BotRoom),
  threadBotMap: Schema.Record(Schema.String, BotId),
  threadLifetimes: Schema.Record(Schema.String, BotThreadLifetime),
  threadAssignments: Schema.optional(Schema.Array(BotThreadLifetime)),
  activeThinking: Schema.optional(Schema.Array(BotActiveThinking)),
});
export type BotListResult = typeof BotListResult.Type;

export const BotUpsertInput = Schema.Struct({
  id: Schema.optional(BotId),
  handle: Schema.optional(BotHandle),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_NAME_MAX_CHARS)),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_CHARS))),
  avatarEmoji: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(16)))),
  avatarImage: Schema.optional(Schema.NullOr(BotAvatarImage)),
  accentColor: Schema.optional(BotAccentColor),
  categoryId: Schema.optional(Schema.NullOr(BotCategoryId)),
  position: Schema.optional(NonNegativeInt),
  modelSelection: ModelSelection,
  fallbackModelSelections: Schema.optional(Schema.Array(ModelSelection)),
  foldingModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  personaPrompt: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_PERSONA_MAX_CHARS))),
  runtimeMode: Schema.optional(RuntimeMode),
  defaultThreadLifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
  contextReleaseGraceMinutes: Schema.optional(BotContextReleaseGraceMinutes),
  archived: Schema.optional(Schema.Boolean),
});
export type BotUpsertInput = typeof BotUpsertInput.Type;

export const BotMutationResult = Schema.Struct({
  bot: Bot,
});
export type BotMutationResult = typeof BotMutationResult.Type;

export const BotDeleteInput = Schema.Struct({
  botId: BotId,
});
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotDeleteResult = Schema.Struct({
  botId: BotId,
});
export type BotDeleteResult = typeof BotDeleteResult.Type;

export const BotCategoryUpsertInput = Schema.Struct({
  id: Schema.optional(BotCategoryId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  position: Schema.optional(NonNegativeInt),
  collapsed: Schema.optional(Schema.Boolean),
});
export type BotCategoryUpsertInput = typeof BotCategoryUpsertInput.Type;

export const BotCategoryMutationResult = Schema.Struct({
  category: BotCategory,
});
export type BotCategoryMutationResult = typeof BotCategoryMutationResult.Type;

export const BotCategoryDeleteInput = Schema.Struct({
  categoryId: BotCategoryId,
});
export type BotCategoryDeleteInput = typeof BotCategoryDeleteInput.Type;

export const BotCategoryDeleteResult = Schema.Struct({
  categoryId: BotCategoryId,
});
export type BotCategoryDeleteResult = typeof BotCategoryDeleteResult.Type;

export const BotRoomUpsertInput = Schema.Struct({
  id: Schema.optional(BotRoomId),
  slug: Schema.optional(BotRoomSlug),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_DESCRIPTION_MAX_CHARS))),
  categoryId: Schema.optional(Schema.NullOr(BotCategoryId)),
  position: Schema.optional(NonNegativeInt),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  leadBotId: Schema.optional(Schema.NullOr(BotId)),
  memberBotIds: Schema.optional(Schema.Array(BotId)),
  archived: Schema.optional(Schema.Boolean),
});
export type BotRoomUpsertInput = typeof BotRoomUpsertInput.Type;

export const BotRoomMutationResult = Schema.Struct({
  room: BotRoom,
});
export type BotRoomMutationResult = typeof BotRoomMutationResult.Type;

export const BotRoomDeleteInput = Schema.Struct({
  roomId: BotRoomId,
});
export type BotRoomDeleteInput = typeof BotRoomDeleteInput.Type;

export const BotRoomDeleteResult = Schema.Struct({
  roomId: BotRoomId,
});
export type BotRoomDeleteResult = typeof BotRoomDeleteResult.Type;

export const BotMessagesSubscribeInput = Schema.Struct({
  botId: Schema.optional(BotId),
  roomId: Schema.optional(BotRoomId),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(500))),
  includeMessageIds: Schema.optional(Schema.Array(BotMessageId).check(Schema.isMaxLength(200))),
});
export type BotMessagesSubscribeInput = typeof BotMessagesSubscribeInput.Type;

export const BotMessagesResult = Schema.Struct({
  botId: Schema.NullOr(BotId),
  roomId: Schema.NullOr(BotRoomId),
  messages: Schema.Array(BotChatMessage),
});
export type BotMessagesResult = typeof BotMessagesResult.Type;

export const BotSendMessageInput = Schema.Struct({
  botId: Schema.optional(BotId),
  roomId: Schema.optional(BotRoomId),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MESSAGE_MAX_CHARS)),
});
export type BotSendMessageInput = typeof BotSendMessageInput.Type;

export const BotSendMessageResult = Schema.Struct({
  message: BotChatMessage,
  wokeBotIds: Schema.Array(BotId),
});
export type BotSendMessageResult = typeof BotSendMessageResult.Type;

export const BotMarkReadInput = Schema.Struct({
  botId: Schema.optional(BotId),
  roomId: Schema.optional(BotRoomId),
});
export type BotMarkReadInput = typeof BotMarkReadInput.Type;

export const BotMarkReadResult = Schema.Struct({
  ok: Schema.Literal(true),
});
export type BotMarkReadResult = typeof BotMarkReadResult.Type;

export const BotResetContextInput = Schema.Struct({
  botId: BotId,
  roomId: Schema.optional(Schema.NullOr(BotRoomId)),
});
export type BotResetContextInput = typeof BotResetContextInput.Type;

export const BotResetContextResult = Schema.Struct({
  botId: BotId,
  roomId: Schema.NullOr(BotRoomId),
  resetScheduled: Schema.Literal(true),
});
export type BotResetContextResult = typeof BotResetContextResult.Type;

export const BotCancelContextResetInput = Schema.Struct({
  botId: BotId,
  roomId: Schema.optional(Schema.NullOr(BotRoomId)),
});
export type BotCancelContextResetInput = typeof BotCancelContextResetInput.Type;

export const BotCancelContextResetResult = Schema.Struct({
  botId: BotId,
  roomId: Schema.NullOr(BotRoomId),
  cancelled: Schema.Boolean,
});
export type BotCancelContextResetResult = typeof BotCancelContextResetResult.Type;

export const BotReorderSidebarInput = Schema.Struct({
  categoryOrders: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: BotCategoryId,
        position: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(500)),
  ),
  botOrders: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: BotId,
        categoryId: Schema.NullOr(BotCategoryId),
        position: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(500)),
  ),
  roomOrders: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: BotRoomId,
        categoryId: Schema.NullOr(BotCategoryId),
        position: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(500)),
  ),
});
export type BotReorderSidebarInput = typeof BotReorderSidebarInput.Type;

export const BotReorderSidebarResult = Schema.Struct({
  ok: Schema.Literal(true),
});
export type BotReorderSidebarResult = typeof BotReorderSidebarResult.Type;

export const BotUpdateMemoryInput = Schema.Struct({
  botId: BotId,
  patch: BotMemoryPatch,
});
export type BotUpdateMemoryInput = typeof BotUpdateMemoryInput.Type;

export const BotReflectNowInput = Schema.Struct({
  botId: BotId,
});
export type BotReflectNowInput = typeof BotReflectNowInput.Type;

export const BotReflectNowResult = Schema.Struct({
  botId: BotId,
  foldedThreadCount: NonNegativeInt,
  bot: Bot,
});
export type BotReflectNowResult = typeof BotReflectNowResult.Type;

export const BotAssignThreadInput = Schema.Struct({
  threadId: ThreadId,
  botId: Schema.NullOr(BotId),
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  originRoomId: Schema.optional(Schema.NullOr(BotRoomId)),
  lifetimeMinutes: Schema.optional(Schema.NullOr(BotThreadLifetimeMinutes)),
});
export type BotAssignThreadInput = typeof BotAssignThreadInput.Type;

export const BotAssignThreadResult = Schema.Struct({
  threadId: ThreadId,
  botId: Schema.NullOr(BotId),
  lifetime: Schema.NullOr(BotThreadLifetime),
});
export type BotAssignThreadResult = typeof BotAssignThreadResult.Type;

export const BotExtendThreadLifetimeInput = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  additionalMinutes: BotThreadLifetimeMinutes,
});
export type BotExtendThreadLifetimeInput = typeof BotExtendThreadLifetimeInput.Type;

export const BotExtendThreadLifetimeResult = Schema.Struct({
  threadId: ThreadId,
  lifetime: BotThreadLifetime,
});
export type BotExtendThreadLifetimeResult = typeof BotExtendThreadLifetimeResult.Type;

export const BotListInboxInput = Schema.Struct({
  botId: BotId,
  roomId: Schema.optional(Schema.NullOr(BotRoomId)),
  includeDigested: Schema.optional(Schema.Boolean),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type BotListInboxInput = typeof BotListInboxInput.Type;

export const BotListInboxResult = Schema.Struct({
  botId: BotId,
  events: Schema.Array(BotInboxEvent),
});
export type BotListInboxResult = typeof BotListInboxResult.Type;

export const BotPushEventInput = Schema.Struct({
  botId: BotId,
  roomId: Schema.optional(Schema.NullOr(BotRoomId)),
  source: Schema.optional(BotEventOrigin),
  urgency: Schema.optional(BotNotificationUrgency),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  body: Schema.String.check(Schema.isMaxLength(8_000)),
  eventStreamId: Schema.optional(Schema.NullOr(StreamEventId)),
  modelOverride: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type BotPushEventInput = typeof BotPushEventInput.Type;

export const BotPushEventResult = Schema.Struct({
  event: BotInboxEvent,
  wokeBot: Schema.Boolean,
});
export type BotPushEventResult = typeof BotPushEventResult.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  message: Schema.String,
  botId: Schema.optional(BotId),
  cause: Schema.optional(Schema.Defect()),
}) {}
