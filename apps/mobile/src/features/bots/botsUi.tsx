import type { Bot, BotRoom, EventScope, EventUrgency } from "@t3tools/contracts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { m, type MessageResolver } from "../../i18n/messages";

const URGENCY_LABELS: Record<EventUrgency, string> = {
  1: msg("Ambient"),
  2: msg("Low"),
  3: msg("Normal"),
  4: msg("High"),
  5: msg("Critical"),
};

export function urgencyLabel(urgency: EventUrgency): string {
  return m(URGENCY_LABELS[urgency]);
}

/** A failed command's message in the active language, never "[object Object]". */
export function formatCommandError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver,
  fallback: string,
): string {
  const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : new Error(fallback);
  const message = errorDisplayMessage(error, resolve);
  if (message !== null) return message;
  if (typeof error === "string" && error.trim().length > 0) return error;
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export function BotFormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly numberOfLines?: number;
  readonly autoFocus?: boolean;
  readonly autoCapitalize?: "none" | "sentences" | "words" | "characters";
  readonly autoCorrect?: boolean;
  readonly keyboardType?: "default" | "number-pad" | "url";
}) {
  return (
    <View className="gap-1.5">
      <Text className="px-1 text-2xs font-t3-bold uppercase tracking-[0.8px] text-foreground-muted">
        {props.label}
      </Text>
      <AppTextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        multiline={props.multiline}
        numberOfLines={props.numberOfLines}
        autoFocus={props.autoFocus}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        keyboardType={props.keyboardType}
        className={props.multiline ? "min-h-24 py-2.5 text-base" : "h-11 text-base"}
      />
    </View>
  );
}

export function UrgencyBadge(props: { readonly urgency: EventUrgency }) {
  const messages = useMessages();
  return (
    <View className="flex-row items-center gap-1 rounded-full px-2 py-0.5 bg-subtle-strong">
      <Text textRole="caption" className="font-t3-medium">
        {props.urgency}
      </Text>
      <Text textRole="caption" className="text-foreground-muted">
        {messages(URGENCY_LABELS[props.urgency])}
      </Text>
    </View>
  );
}

export function BotAvatar(props: { readonly bot: Bot }) {
  return (
    <View className="size-8 items-center justify-center rounded-full bg-grouped-card">
      <Text textRole="body">
        {props.bot.avatarEmoji ?? props.bot.name.slice(0, 1).toUpperCase()}
      </Text>
    </View>
  );
}

export function botTargetLabel(bot: Bot): string {
  return `@${bot.handle}`;
}

export function roomTargetLabel(room: BotRoom): string {
  return `#${room.slug}`;
}

export function unreadCountLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function scopeLabel(
  scope: EventScope,
  names: {
    readonly botName?: (botId: string) => string | undefined;
    readonly roomName?: (roomId: string) => string | undefined;
    readonly threadTitle?: (threadId: string) => string | undefined;
  } = {},
): string {
  switch (scope.kind) {
    case "global":
      return m(msg("Global"));
    case "bot":
      return names.botName?.(scope.botId) ?? m(msg("Bot"));
    case "channel":
      return names.roomName?.(scope.roomId) ?? m(msg("Channel"));
    case "thread":
      return names.threadTitle?.(scope.threadId) ?? m(msg("Thread"));
  }
}

/** A compact label for an event's timing: relative when near, otherwise a calendar time. */
export function formatEventTime(value: string | null | undefined, nowMs = Date.now()): string {
  if (!value) return "";
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "";
  const deltaSeconds = Math.round((time - nowMs) / 1000);
  const magnitude = Math.abs(deltaSeconds);
  if (magnitude < 60) return deltaSeconds >= 0 ? m(msg("in under a minute")) : m(msg("just now"));
  if (magnitude < 3600) {
    const minutes = Math.round(magnitude / 60);
    return deltaSeconds >= 0
      ? m(msg("in {count}m", { count: minutes }))
      : m(msg("{count}m ago", { count: minutes }));
  }
  if (magnitude < 86400) {
    const hours = Math.round(magnitude / 3600);
    return deltaSeconds >= 0
      ? m(msg("in {count}h", { count: hours }))
      : m(msg("{count}h ago", { count: hours }));
  }
  const days = Math.round(magnitude / 86400);
  return deltaSeconds >= 0
    ? m(msg("in {count}d", { count: days }))
    : m(msg("{count}d ago", { count: days }));
}

export function formatAbsoluteTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString();
}
