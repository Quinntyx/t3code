import {
  type Bot,
  BotAccentColor,
  type BotAssignThreadInput,
  type BotAssignThreadResult,
  type BotBubbledActionKind,
  type BotCancelContextResetInput,
  type BotCancelContextResetResult,
  type BotCategory,
  type BotCategoryDeleteInput,
  type BotCategoryDeleteResult,
  BotCategoryId,
  type BotCategoryMutationResult,
  type BotCategoryUpsertInput,
  type BotChatMessage,
  type BotDeleteInput,
  type BotDeleteResult,
  BotError,
  BotEventId,
  BotEventOrigin,
  type BotExtendThreadLifetimeInput,
  type BotExtendThreadLifetimeResult,
  BotId,
  type EventGroup,
  type BotInboxEvent,
  type BotListInboxInput,
  type BotListInboxResult,
  type BotListResult,
  type BotMarkReadInput,
  type BotMarkReadResult,
  BotMessageActionRef,
  BotMessageId,
  BotMessageKind,
  BotMessageRole,
  BotMessageVisibility,
  type BotMessagesResult,
  type BotMessagesSubscribeInput,
  type BotMutationResult,
  BotNotificationUrgency,
  type BotPushEventInput,
  type BotPushEventResult,
  type BotReflectNowInput,
  type BotReflectNowResult,
  type BotReorderSidebarInput,
  type BotReorderSidebarResult,
  type BotResetContextInput,
  type BotResetContextResult,
  type BotRoom,
  type BotRoomDeleteInput,
  type BotRoomDeleteResult,
  BotRoomId,
  type BotRoomMutationResult,
  type BotRoomUpsertInput,
  type BotSendMessageInput,
  type BotSendMessageResult,
  type BotThreadLifetime,
  type BotUpdateMemoryInput,
  type BotUpsertInput,
  EnvironmentId,
  type EventUrgency,
  ModelSelection,
  type OrchestratorMcpFailure,
  ProjectId,
  RunId,
  RuntimeMode,
  StreamEventId,
  ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";

import type * as EmailRequests from "../email/EmailRequests.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import type * as PeerThreadCache from "../peer/PeerThreadCache.ts";
import type * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as SecretRequests from "../secrets/SecretRequests.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { renderWebhookPrompt, type WebhookRequest } from "../webhooks/webhookTemplate.ts";
import type { BotDatabase } from "./BotDatabase.ts";
import { formatElapsedDuration, type BotOwnedThreadDigest } from "./BotPrompts.ts";
import type { EventBusService } from "./EventBusService.ts";

export interface BotRow {
  readonly bot_id: string;
  readonly handle: string;
  readonly name: string;
  readonly description: string;
  readonly avatar_emoji: string | null;
  readonly avatar_image: string | null;
  readonly accent_color: string;
  readonly category_id: string | null;
  readonly position: number;
  readonly model_selection_json: string;
  readonly fallback_model_selections_json: string;
  readonly folding_model_selection_json: string | null;
  readonly persona_prompt: string;
  readonly runtime_mode: string;
  readonly default_thread_lifetime_minutes: number | null;
  readonly context_release_grace_minutes: number;
  readonly dm_thread_id: string | null;
  readonly dm_context_release_after: string | null;
  readonly dm_context_reset_requested: number;
  readonly dm_prev_release_at: string | null;
  readonly dm_last_released_at: string | null;
  readonly memory_markdown: string;
  readonly memory_updated_at: string | null;
  readonly last_user_message_at: string | null;
  readonly last_activity_at: string | null;
  readonly last_read_at: string | null;
  readonly last_reflection_at: string | null;
  readonly archived: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CategoryRow {
  readonly category_id: string;
  readonly name: string;
  readonly position: number;
  readonly collapsed: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RoomRow {
  readonly room_id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly category_id: string | null;
  readonly position: number;
  readonly project_id: string | null;
  readonly lead_bot_id: string | null;
  readonly mention_hop_count: number;
  readonly last_message_at: string | null;
  readonly last_read_at: string | null;
  readonly archived: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RoomSessionRow {
  readonly bot_id: string;
  readonly room_id: string;
  readonly provider_thread_id: string;
  readonly context_release_after: string | null;
  readonly last_released_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface BotMessageRow {
  readonly message_id: string;
  readonly bot_id: string | null;
  readonly room_id: string | null;
  readonly role: string;
  readonly visibility: string;
  readonly kind: string;
  readonly text: string;
  readonly run_id: string | null;
  readonly thread_id: string | null;
  readonly environment_id: string | null;
  readonly action_ref_json: string | null;
  readonly created_at: string;
}

export interface BotInboxRow {
  readonly event_id: string;
  readonly bot_id: string;
  readonly room_id: string | null;
  readonly source: string;
  readonly urgency: string;
  readonly thread_id: string | null;
  readonly environment_id: string | null;
  readonly project_id: string | null;
  readonly title: string;
  readonly body: string;
  readonly event_stream_id: string | null;
  readonly model_override_json: string | null;
  readonly dedupe_key: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly digested_at: string | null;
}

export interface BotAssignmentRow {
  readonly environment_key: string;
  readonly thread_id: string;
  readonly bot_id: string;
  readonly environment_id: string | null;
  readonly last_observed_run_id: string | null;
  readonly last_observed_run_status: string | null;
  readonly origin_room_id: string | null;
  readonly assigned_at: string;
  readonly lifetime_minutes: number | null;
  readonly expires_at: string | null;
  readonly expired_at: string | null;
  readonly lifetime_event_id: string | null;
  readonly settled_at: string | null;
  readonly last_folded_run_ordinal: number;
  readonly last_folded_at: string | null;
  readonly episode_summary: string;
}

export interface ActiveBotRunMeta {
  readonly botId: BotId;
  readonly botThreadId: ThreadId;
  readonly roomId: BotRoomId | null;
  readonly trigger: "user_message" | "room_mention" | "heartbeat" | "urgent_event";
  readonly deliveredEventIds: ReadonlyArray<BotEventId>;
  readonly sentBotMessageCount: number;
  readonly durableSideEffectCount: number;
}

export interface BotSessionIdentity {
  readonly bot: Bot;
  readonly roomId: BotRoomId | null;
  readonly room: BotRoom | null;
}

export interface BotMetrics {
  readonly pendingSilent: Map<string, number>;
  readonly activeThreads: Map<string, number>;
  readonly unreadDms: Map<string, number>;
  readonly attentionBots: Set<string>;
  readonly activeHeartbeatBots: Set<string>;
  readonly activeDreamBots: Set<string>;
  readonly workingBots: Set<string>;
  readonly activeThinking: ReadonlyArray<{
    readonly botId: BotId;
    readonly roomId: BotRoomId | null;
  }>;
}

export interface BotServiceApi {
  readonly list: (options?: {
    readonly includeArchived?: boolean | undefined;
  }) => Effect.Effect<BotListResult, BotError>;
  readonly subscribeList: (options?: {
    readonly includeArchived?: boolean | undefined;
  }) => Stream.Stream<BotListResult, BotError>;
  readonly get: (botId: BotId) => Effect.Effect<Bot | null, BotError>;
  readonly getRoom: (roomId: BotRoomId) => Effect.Effect<BotRoom | null, BotError>;
  readonly getSessionByProviderThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<BotSessionIdentity | null, BotError>;
  readonly getBotForThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId | null,
  ) => Effect.Effect<Bot | null, BotError>;
  readonly getAssignmentForThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId | null,
  ) => Effect.Effect<BotThreadLifetime | null, BotError>;
  readonly upsert: (input: BotUpsertInput) => Effect.Effect<BotMutationResult, BotError>;
  readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
  readonly upsertCategory: (
    input: BotCategoryUpsertInput,
  ) => Effect.Effect<BotCategoryMutationResult, BotError>;
  readonly deleteCategory: (
    input: BotCategoryDeleteInput,
  ) => Effect.Effect<BotCategoryDeleteResult, BotError>;
  readonly upsertRoom: (
    input: BotRoomUpsertInput,
  ) => Effect.Effect<BotRoomMutationResult, BotError>;
  readonly deleteRoom: (input: BotRoomDeleteInput) => Effect.Effect<BotRoomDeleteResult, BotError>;
  readonly updateMemory: (
    input: BotUpdateMemoryInput,
  ) => Effect.Effect<BotMutationResult, BotError>;
  readonly assignThread: (
    input: BotAssignThreadInput & {
      readonly expiresAt?: string | null;
    },
  ) => Effect.Effect<BotAssignThreadResult, BotError>;
  readonly extendThreadLifetime: (
    input: BotExtendThreadLifetimeInput,
  ) => Effect.Effect<BotExtendThreadLifetimeResult, BotError>;
  readonly listOwnedThreads: (
    botId: BotId,
    options?: {
      readonly status?: "all" | "active" | "settled";
      readonly query?: string;
      readonly limit?: number;
    },
  ) => Effect.Effect<ReadonlyArray<BotOwnedThreadDigest>, BotError>;
  readonly listMessages: (
    input: BotMessagesSubscribeInput,
  ) => Effect.Effect<BotMessagesResult, BotError>;
  readonly subscribeMessages: (
    input: BotMessagesSubscribeInput,
  ) => Stream.Stream<BotMessagesResult, BotError>;
  readonly sendMessage: (
    input: BotSendMessageInput,
  ) => Effect.Effect<BotSendMessageResult, BotError>;
  readonly markRead: (input: BotMarkReadInput) => Effect.Effect<BotMarkReadResult, BotError>;
  readonly resetContext: (
    input: BotResetContextInput,
  ) => Effect.Effect<BotResetContextResult, BotError>;
  readonly cancelContextReset: (
    input: BotCancelContextResetInput,
  ) => Effect.Effect<BotCancelContextResetResult, BotError>;
  readonly reorderSidebar: (
    input: BotReorderSidebarInput,
  ) => Effect.Effect<BotReorderSidebarResult, BotError>;
  readonly syncRemoteWorkers: (targetEnvironmentId?: EnvironmentId) => Effect.Effect<void>;
  readonly recordBotMessage: (input: {
    readonly botId: BotId;
    readonly roomId?: BotRoomId | null;
    readonly botThreadId?: ThreadId | null;
    readonly text: string;
    readonly runId?: RunId | null;
    readonly threadId?: ThreadId | null;
    readonly actionRef?: BotMessageActionRef | null;
  }) => Effect.Effect<BotChatMessage, BotError>;
  readonly recordThreadDispatch: (input: {
    readonly botId: BotId;
    readonly roomId?: BotRoomId | null;
    readonly botThreadId?: ThreadId | null;
    readonly threadId: ThreadId;
    readonly environmentId?: EnvironmentId | null;
    readonly title: string;
    readonly releaseContext: boolean;
    readonly lifetimeMinutes?: number | null;
    readonly runId?: RunId | null;
  }) => Effect.Effect<BotChatMessage, BotError>;
  readonly declineOwnedThreadRequest: (input: {
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly kind: Exclude<BotBubbledActionKind, "question">;
    readonly itemId: string;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly declined: true }, BotError>;
  readonly listInbox: (input: BotListInboxInput) => Effect.Effect<BotListInboxResult, BotError>;
  readonly pushEvent: (input: BotPushEventInput) => Effect.Effect<BotPushEventResult, BotError>;
  readonly notifyBotFromThread: (input: {
    readonly threadId: ThreadId;
    readonly urgency: EventUrgency;
    readonly title?: string;
    readonly message: string;
  }) => Effect.Effect<{ readonly delivered: boolean; readonly botId: BotId | null }, BotError>;
  readonly reflectNow: (input: BotReflectNowInput) => Effect.Effect<BotReflectNowResult, BotError>;
  readonly buildWorkerContextForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<string | null, BotError>;
}

export const CONTEXT_RESET_NOTICE_TEXT =
  "Context reset scheduled. Next turn will start with a fresh session.";

export const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ModelSelection),
);
export const encodeModelSelectionJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(ModelSelection),
);
export const decodeModelSelectionArrayJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ModelSelection)),
);
export const encodeModelSelectionArrayJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ModelSelection)),
);
const decodeActionRefJson = Schema.decodeUnknownOption(Schema.fromJsonString(BotMessageActionRef));
export const encodeActionRefJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(BotMessageActionRef),
);
export const decodeAccentColor = Schema.decodeUnknownOption(BotAccentColor);
export const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeEventOrigin = Schema.decodeUnknownOption(BotEventOrigin);
const decodeUrgency = Schema.decodeUnknownOption(BotNotificationUrgency);
const decodeMessageRole = Schema.decodeUnknownOption(BotMessageRole);
const decodeMessageVisibility = Schema.decodeUnknownOption(BotMessageVisibility);
const decodeMessageKind = Schema.decodeUnknownOption(BotMessageKind);

export const Stage1JsonSchema = Schema.Struct({
  userAndDynamic: Schema.String,
  frictionAndAnnoyances: Schema.String,
  unfinishedBusiness: Schema.String,
  episodeSummary: Schema.String,
});

export const Stage2JsonSchema = Schema.Struct({
  markdown: Schema.String,
});

export const MAX_THREADS_PER_REFLECTION = 12;

export const botError = (
  message: string,
  options?: { readonly botId?: BotId; readonly cause?: unknown },
) =>
  new BotError({
    message,
    ...(options?.botId === undefined ? {} : { botId: options.botId }),
    ...(options?.cause === undefined ? {} : { cause: options.cause }),
  });

const isBotError = Schema.is(BotError);

export const mapBotError = (fallback: string, botId?: BotId) =>
  Effect.mapError((cause: unknown): BotError =>
    isBotError(cause)
      ? cause
      : botError(fallback, { ...(botId === undefined ? {} : { botId }), cause }),
  );

const encodeUnknownJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
function renderEventActionPrompt(
  promptTemplate: string | undefined,
  event: {
    readonly id: string;
    readonly eventType: string;
    readonly title: string;
    readonly payload: Readonly<Record<string, unknown>>;
  },
  tagName: "trigger_event" | "event",
  rawWebhookRequest?: WebhookRequest,
): string {
  if (promptTemplate && rawWebhookRequest !== undefined) {
    const frameId = event.id.replace(/[^a-zA-Z0-9]/g, "").slice(-12) || "webhook";
    return renderWebhookPrompt(promptTemplate, rawWebhookRequest, frameId).prompt;
  }
  const payload = event.payload;
  const resolvedBodyText =
    typeof payload.bodyText === "string"
      ? payload.bodyText
      : payload.body !== undefined
        ? (() => {
            const encoded = encodeUnknownJson(payload.body);
            return encoded._tag === "Some" ? encoded.value : undefined;
          })()
        : undefined;
  if (
    promptTemplate &&
    (promptTemplate.includes("{{") || event.eventType.startsWith("webhook.")) &&
    typeof payload.method === "string" &&
    resolvedBodyText !== undefined
  ) {
    const rawHeaders =
      payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
        ? (payload.headers as Record<string, unknown>)
        : {};
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (typeof v === "string") headers[k.toLowerCase()] = v;
    }
    const webhookReq: WebhookRequest = {
      method: payload.method,
      path: typeof payload.path === "string" ? payload.path : "/",
      query: typeof payload.query === "string" ? payload.query : "",
      headers,
      bodyText: resolvedBodyText,
    };
    const frameId = event.id.replace(/[^a-zA-Z0-9]/g, "").slice(-12) || "webhook";
    return renderWebhookPrompt(promptTemplate, webhookReq, frameId).prompt;
  }
  // Do not hard-truncate single-event payloads at 2 KB before the global ProceduralPromptOverflow
  // guard runs; serialize full JSON (matching multi-event EventGroup batches) so large PR wakes
  // or structured event payloads spill cleanly to durable thread session storage when oversized.
  const encoded = encodeUnknownJson(event.payload);
  const payloadText = encoded._tag === "Some" ? encoded.value : "{}";
  return promptTemplate
    ? `${promptTemplate}\n\n<${tagName} type="${event.eventType}" title="${event.title}">\n${payloadText}\n</${tagName}>`
    : `<${tagName} type="${event.eventType}" title="${event.title}">\n${payloadText}\n</${tagName}>`;
}

function formatEventGroupGapNotice(group: EventGroup): string | null {
  if (!group.gap) return null;
  if (group.gap.kind === "log_reset") {
    return `[Gap notice: source environment ${group.gap.sourceEnvironmentId} reset its event log (${group.gap.previousLogId ?? "unknown"} -> ${group.gap.currentLogId}); earlier events before seq ${group.gap.missedBeforeSeq} may have been lost.]`;
  }
  return `[Gap notice: retention gap on source environment ${group.gap.sourceEnvironmentId}; events before seq ${group.gap.missedBeforeSeq} were pruned before catch-up.]`;
}

export function formatEventGroupBody(group: EventGroup): string {
  const gapNotice = formatEventGroupGapNotice(group);
  const lines = group.events.map((item, idx) => {
    const heading = item.title.trim() || item.eventType;
    const body =
      typeof item.payload.body === "string"
        ? item.payload.body
        : (() => {
            const encoded = encodeUnknownJson(item.payload);
            return encoded._tag === "Some" ? encoded.value : "{}";
          })();
    return `${idx + 1}. [${item.createdAt}] (${item.eventType}) ${heading}${body && body !== "{}" ? `\n${body}` : ""}`;
  });
  return [
    `Event batch (${group.totalCount} events, reason: ${group.reason}, window: [${group.windowStart} .. ${group.windowEnd}])`,
    ...(gapNotice ? [gapNotice] : []),
    ...lines,
  ].join("\n\n");
}

export function renderEventGroupPrompt(
  promptTemplate: string | undefined,
  group: EventGroup,
  tagName: "trigger_event" | "event",
  rawWebhookRequest?: WebhookRequest,
  rawWebhookRequests?: ReadonlyMap<StreamEventId, WebhookRequest>,
): string {
  const gapNotice = formatEventGroupGapNotice(group);
  if (group.events.length <= 1 && !gapNotice) {
    const single = group.events[0];
    if (!single) return promptTemplate ?? "";
    return renderEventActionPrompt(
      promptTemplate,
      single,
      tagName,
      rawWebhookRequests?.get(single.id) ?? rawWebhookRequest,
    );
  }
  const hasWebhookTemplateData = (item: EventGroup["events"][number]): boolean => {
    if (!promptTemplate) return false;
    if (rawWebhookRequests?.has(item.id)) return true;
    const resolvedBodyText =
      typeof item.payload.bodyText === "string"
        ? item.payload.bodyText
        : typeof item.payload.rawBody === "string"
          ? item.payload.rawBody
          : undefined;
    return (
      (promptTemplate.includes("{{") || item.eventType.startsWith("webhook.")) &&
      typeof item.payload.method === "string" &&
      resolvedBodyText !== undefined
    );
  };
  const expandPerEventWebhook =
    promptTemplate !== undefined && group.events.some(hasWebhookTemplateData);
  const itemsXml = group.events
    .map((item) => {
      if (expandPerEventWebhook) {
        const rendered = renderEventActionPrompt(
          promptTemplate,
          item,
          tagName,
          rawWebhookRequests?.get(item.id) ??
            (group.events.length === 1 ? rawWebhookRequest : undefined),
        );
        return `<item at="${item.createdAt}" type="${item.eventType}" title="${item.title}">\n${rendered}\n</item>`;
      }
      const encoded = encodeUnknownJson(item.payload);
      const payloadJson = encoded._tag === "Some" ? encoded.value : "{}";
      return `<item at="${item.createdAt}" type="${item.eventType}" title="${item.title}">\n${payloadJson}\n</item>`;
    })
    .join("\n");
  const gapBlock = gapNotice ? `\n<gap>${gapNotice}</gap>` : "";
  const batchBlock = `<${tagName}_group count="${group.totalCount}" reason="${group.reason}" windowStart="${group.windowStart}" windowEnd="${group.windowEnd}">${gapBlock}${itemsXml ? `\n${itemsXml}` : ""}\n</${tagName}_group>`;
  return promptTemplate && !expandPerEventWebhook
    ? `${promptTemplate}\n\n${batchBlock}`
    : batchBlock;
}

export const safeJsonPreview = (value: unknown, maxChars: number): string => {
  const encoded = encodeUnknownJson(value);
  return (encoded._tag === "Some" ? encoded.value : "{}").slice(0, maxChars);
};

export function toIsoDateString(iso: string): string {
  return iso.slice(0, 10);
}

export function formatThreadTimingSummary(assignment: BotAssignmentRow): string | undefined {
  if (assignment.lifetime_minutes === null) return undefined;
  const assignedMs = Date.parse(assignment.assigned_at);
  if (!Number.isFinite(assignedMs)) return undefined;
  if (assignment.settled_at !== null) {
    const settledMs = Date.parse(assignment.settled_at);
    if (Number.isFinite(settledMs)) {
      const elapsed = formatElapsedDuration(Math.max(0, settledMs - assignedMs));
      const budgetMs = assignment.lifetime_minutes * 60_000;
      const remaining = budgetMs - Math.max(0, settledMs - assignedMs);
      return remaining > 0
        ? `settled in ${elapsed} (${formatElapsedDuration(remaining)} left of ${assignment.lifetime_minutes}m budget)`
        : `settled in ${elapsed} (budget ${assignment.lifetime_minutes}m)`;
    }
  }
  if (assignment.expired_at !== null) {
    return `hit ${assignment.lifetime_minutes}m lifetime limit while unsettled`;
  }
  return `${assignment.lifetime_minutes}m budget`;
}

export const isPermanentRemoteSpawnFailure = (failure: OrchestratorMcpFailure) =>
  failure.code === "capability_denied" ||
  failure.code === "invalid_request" ||
  failure.code === "runtime_mode_escalation_denied" ||
  failure.code === "interaction_mode_escalation_denied";

export const decodeAssignment = (row: BotAssignmentRow): BotThreadLifetime => ({
  threadId: ThreadId.make(row.thread_id),
  botId: BotId.make(row.bot_id),
  environmentId: row.environment_id ? EnvironmentId.make(row.environment_id) : null,
  originRoomId: row.origin_room_id ? BotRoomId.make(row.origin_room_id) : null,
  lifetimeMinutes: row.lifetime_minutes,
  assignedAt: row.assigned_at,
  expiresAt: row.expires_at,
  expiredAt: row.expired_at,
  settledAt: row.settled_at,
  lifetimeEventId: row.lifetime_event_id ? StreamEventId.make(row.lifetime_event_id) : null,
  episodeSummary: row.episode_summary.trim() || null,
});

export const decodeMessageRow = (row: BotMessageRow): BotChatMessage => {
  const role = decodeMessageRole(row.role);
  const visibility = decodeMessageVisibility(row.visibility);
  const kind = decodeMessageKind(row.kind);
  const actionRef = row.action_ref_json !== null ? decodeActionRefJson(row.action_ref_json) : null;
  return {
    id: BotMessageId.make(row.message_id),
    botId: row.bot_id ? BotId.make(row.bot_id) : null,
    roomId: row.room_id ? BotRoomId.make(row.room_id) : null,
    role: role._tag === "Some" ? role.value : "bot",
    visibility: visibility._tag === "Some" ? visibility.value : "visible",
    kind: kind._tag === "Some" ? kind.value : "bot_message",
    text: row.text,
    runId: row.run_id ? RunId.make(row.run_id) : null,
    threadId: row.thread_id ? ThreadId.make(row.thread_id) : null,
    environmentId: row.environment_id ? EnvironmentId.make(row.environment_id) : null,
    actionRef: actionRef && actionRef._tag === "Some" ? actionRef.value : null,
    createdAt: row.created_at,
  };
};

export const decodeInboxRow = (row: BotInboxRow): BotInboxEvent => {
  const origin = decodeEventOrigin(row.source);
  const urgency = decodeUrgency(row.urgency);
  return {
    id: BotEventId.make(row.event_id),
    botId: BotId.make(row.bot_id),
    roomId: row.room_id ? BotRoomId.make(row.room_id) : null,
    source: origin._tag === "Some" ? origin.value : "manual",
    urgency: urgency._tag === "Some" ? urgency.value : "silent",
    threadId: row.thread_id ? ThreadId.make(row.thread_id) : null,
    environmentId: row.environment_id ? EnvironmentId.make(row.environment_id) : null,
    projectId: row.project_id ? ProjectId.make(row.project_id) : null,
    title: row.title,
    body: row.body,
    eventStreamId: row.event_stream_id ? StreamEventId.make(row.event_stream_id) : null,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    digestedAt: row.digested_at,
  };
};

export const decodeCategoryRow = (row: CategoryRow): BotCategory => ({
  id: BotCategoryId.make(row.category_id),
  name: row.name,
  position: row.position,
  collapsed: row.collapsed === 1,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface BotRuntime {
  readonly sql: BotDatabase["Service"];
  readonly eventBus: EventBusService["Service"];
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly threadLaunchOption: Option.Option<ThreadLaunchService.ThreadLaunchService["Service"]>;
  readonly managedFolders: ManagedProjectFolders.ManagedProjectFolders["Service"];
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly textGenerators: Option.Option<TextGenerators.TextGenerators["Service"]>;
  readonly secretRequests: Option.Option<SecretRequests.SecretRequests["Service"]>;
  readonly emailRequests: Option.Option<EmailRequests.EmailRequests["Service"]>;
  readonly peerThreadCacheOption: Option.Option<PeerThreadCache.PeerThreadCache["Service"]>;
  readonly peerLinksOption: Option.Option<PeerLinks.PeerLinks["Service"]>;
  readonly peerMcpOption: Option.Option<PeerMcpClient.PeerMcpClient["Service"]>;
  readonly serverSettingsOption: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly serviceScope: Scope.Scope;
  readonly getLocalEnvironmentId: Effect.Effect<EnvironmentId | null>;
  readonly mutationPermit: Semaphore.Semaphore;
  readonly dispatchTurnPermit: Semaphore.Semaphore;
  readonly remoteSyncPermit: Semaphore.Semaphore;
  readonly inFlightRemoteExpiries: Set<string>;
  readonly inFlightLocalExpiries: Set<string>;
  readonly messageChanges: PubSub.PubSub<{
    readonly botId: BotId | null;
    readonly roomId: BotRoomId | null;
  }>;
  readonly activeRuns: Ref.Ref<ReadonlyMap<RunId, ActiveBotRunMeta>>;
  readonly pendingSessionDispatches: Ref.Ref<ReadonlyMap<ThreadId, ActiveBotRunMeta>>;
  readonly activeReflections: Ref.Ref<ReadonlySet<string>>;
  readonly nowDateTime: Effect.Effect<DateTime.Utc>;
  readonly nowIso: Effect.Effect<string>;
  readonly makeId: (prefix: string) => Effect.Effect<string>;
  readonly notifyListChanged: Effect.Effect<void>;
  readonly notifyMessagesChanged: (target: {
    readonly botId: BotId | null;
    readonly roomId: BotRoomId | null;
  }) => Effect.Effect<void>;
  readonly getBotRow: (botId: BotId) => Effect.Effect<BotRow | null, BotError>;
  readonly getRoomRow: (roomId: BotRoomId) => Effect.Effect<RoomRow | null, BotError>;
  readonly getAssignmentRow: (
    threadId: ThreadId,
    environmentId?: EnvironmentId | null,
  ) => Effect.Effect<BotAssignmentRow | null, BotError>;
  readonly loadRooms: (includeArchived: boolean) => Effect.Effect<ReadonlyArray<BotRoom>, BotError>;
  readonly get: BotServiceApi["get"];
  readonly getRoom: BotServiceApi["getRoom"];
  readonly seedBotOwnedThreadListenerOnce: (botId: BotId) => Effect.Effect<void>;
}
