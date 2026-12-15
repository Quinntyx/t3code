import {
  AuthOrchestrationOperateScope,
  BotId,
  BotRoomId,
  EnvironmentId,
  type Bot,
  type BotChatMessage,
  type BotRoom,
} from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  StackActions,
  useFocusEffect,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { T, useGT, useLocale } from "gt-react-native";
import { useCallback, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { m } from "../../i18n/messages";
import { BotAvatar, botTargetLabel, formatCommandError } from "./botsUi";

export type BotChatParams = {
  readonly environmentId: string;
  readonly botId?: string;
  readonly roomId?: string;
};

function dayLabel(value: string, locale: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
}

export function BotChatRouteScreen({ route }: StaticScreenProps<BotChatParams>) {
  const gt = useGT();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const botId = route.params.botId ? BotId.make(route.params.botId) : undefined;
  const roomId = route.params.roomId ? BotRoomId.make(route.params.roomId) : undefined;

  const bots = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const transcript = useEnvironmentQuery(
    serverEnvironment.botMessagesLive({
      environmentId,
      input: {
        ...(botId ? { botId } : {}),
        ...(roomId ? { roomId } : {}),
        limit: 200,
      },
    }),
  );
  const send = useAtomCommand(serverEnvironment.sendBotMessage, {
    label: "bot message send",
    reportFailure: false,
  });
  const markRead = useAtomCommand(serverEnvironment.markBotRead, {
    label: "bot mark read",
    reportFailure: false,
  });
  const resetContext = useAtomCommand(serverEnvironment.resetBotContext, {
    label: "bot context reset",
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  useFocusEffect(
    useCallback(() => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
      void markRead({
        environmentId,
        input: { ...(botId ? { botId } : {}), ...(roomId ? { roomId } : {}) },
      });
    }, [botId, environmentId, markRead, roomId]),
  );

  const bot = botId ? bots.data?.bots.find((entry) => entry.id === botId) : undefined;
  const room = roomId ? bots.data?.rooms.find((entry) => entry.id === roomId) : undefined;
  const title = bot?.name ?? room?.name ?? gt("Chat");
  const members = room
    ? (bots.data?.bots ?? []).filter((entry) => room.memberBotIds.includes(entry.id))
    : bot
      ? [bot]
      : [];

  const sentMessages = (transcript.data?.messages ?? []).filter(
    (message) => message.visibility === "visible",
  );
  const workerThreads: ReadonlyArray<{
    readonly threadId: NonNullable<(typeof sentMessages)[number]["threadId"]>;
    readonly environmentId: EnvironmentId;
  }> = (() => {
    const seen = new Map<string, EnvironmentId>();
    for (const message of sentMessages) {
      if (!message.threadId) continue;
      const targetEnv = message.environmentId ?? environmentId;
      if (!seen.has(`${targetEnv}:${message.threadId}`)) {
        seen.set(`${targetEnv}:${message.threadId}`, targetEnv);
      }
    }
    return [...seen.entries()].map(([key, targetEnv]) => ({
      threadId: key.slice(targetEnv.length + 1) as NonNullable<
        (typeof sentMessages)[number]["threadId"]
      >,
      environmentId: targetEnv,
    }));
  })();

  const submit = () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setSending(true);
    void send({
      environmentId,
      input: { text, ...(botId ? { botId } : {}), ...(roomId ? { roomId } : {}) },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt("Could not send"),
            formatCommandError(result, m, gt("An error occurred.")),
          );
          return;
        }
        setDraft("");
      })
      .finally(() => setSending(false));
  };

  const reset = () => {
    if (!botId) return;
    Dialog.confirm({
      title: gt("Reset context"),
      message: gt("Clear this bot's conversation context? Its memory is kept."),
      confirmText: gt("Reset"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void resetContext({
          environmentId,
          input: { botId, ...(roomId ? { roomId } : {}) },
        }).then((result) => {
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt("Could not reset"),
              formatCommandError(result, m, gt("An error occurred.")),
            );
          }
        });
      },
    });
  };

  const actions = botId
    ? [
        {
          accessibilityLabel: gt("Reset context"),
          icon: "arrow.uturn.backward" as const,
          onPress: reset,
        },
        {
          accessibilityLabel: gt("Bot profile"),
          icon: "person.crop.circle" as const,
          onPress: () => navigation.navigate("BotProfile", { environmentId, botId }),
        },
      ]
    : [];

  return (
    <SettingsScreen title={title} actions={actions}>
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-4 px-5 pb-6 pt-4"
        >
          {bot ? (
            <View className="flex-row items-center gap-3 rounded-2xl bg-grouped-card px-4 py-3">
              <BotAvatar bot={bot} />
              <View className="min-w-0 flex-1">
                <Text textRole="body" className="text-foreground">
                  {bot.name}
                </Text>
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {bot.description ?? botTargetLabel(bot)}
                </Text>
              </View>
            </View>
          ) : null}

          {workerThreads.length > 0 ? (
            <SettingsSection title={gt("Worker threads")}>
              {workerThreads.map((worker) => (
                <ListRow
                  key={`${worker.environmentId}:${worker.threadId}`}
                  icon="arrow.up.right"
                  label={gt("Open worker thread")}
                  description={worker.threadId.slice(0, 8)}
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("Thread", {
                        environmentId: worker.environmentId,
                        threadId: worker.threadId,
                      }),
                    )
                  }
                />
              ))}
            </SettingsSection>
          ) : null}

          {transcript.error ? (
            <Text className="text-base text-danger-foreground">{transcript.error}</Text>
          ) : transcript.data === null ? (
            <Text className="text-base text-foreground-muted">
              <T>Loading messages…</T>
            </Text>
          ) : sentMessages.length === 0 ? (
            <EmptyState
              variant="plain"
              title={gt("No messages yet")}
              detail={gt("Say hello to start the conversation.")}
            />
          ) : (
            <Transcript
              messages={sentMessages}
              bots={bots.data?.bots ?? []}
              room={room}
              locale={locale}
            />
          )}
        </ScrollView>

        <View
          className="gap-2 border-t border-border-subtle bg-screen px-4 pt-2"
          style={{ paddingBottom: Math.max(insets.bottom, 12) }}
        >
          {members.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View className="flex-row gap-2">
                {members.slice(0, 10).map((member) => (
                  <Chip
                    key={member.id}
                    label={botTargetLabel(member)}
                    size="small"
                    onPress={() =>
                      setDraft((current) =>
                        current.includes(botTargetLabel(member))
                          ? current
                          : `${current}${botTargetLabel(member)} `,
                      )
                    }
                  />
                ))}
              </View>
            </ScrollView>
          ) : null}
          <View className="flex-row items-end gap-2">
            <AppTextInput
              value={draft}
              onChangeText={setDraft}
              accessibilityLabel={gt("Message")}
              placeholder={gt("Message {target}", { target: title })}
              multiline
              className="min-h-11 flex-1 rounded-[14px] px-4 py-3"
            />
            <Button
              label={gt("Send")}
              tone="primary"
              disabled={draft.trim().length === 0}
              loading={sending}
              onPress={() => void submit()}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
    </SettingsScreen>
  );
}

function Transcript(props: {
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly bots: ReadonlyArray<Bot>;
  readonly room: BotRoom | undefined;
  readonly locale: string;
}) {
  const gt = useGT();
  const sorted = [...props.messages].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  const rows: ReactNode[] = [];
  let lastDay = "";
  for (const message of sorted) {
    const day = dayLabel(message.createdAt, props.locale);
    if (day !== lastDay) {
      lastDay = day;
      rows.push(
        <Text key={`day:${day}`} className="py-1 text-center text-sm text-foreground-muted">
          {day}
        </Text>,
      );
    }
    if (message.role === "system") {
      rows.push(
        <Text key={message.id} className="self-center text-sm text-foreground-muted">
          {message.text}
        </Text>,
      );
      continue;
    }
    const mine = message.role === "user";
    const author = mine
      ? gt("You")
      : (props.bots.find((bot) => bot.id === message.botId)?.name ?? gt("Bot"));
    rows.push(
      <View
        key={message.id}
        className={
          mine
            ? "max-w-[85%] self-end rounded-2xl bg-primary px-4 py-2"
            : "max-w-[85%] self-start rounded-2xl bg-grouped-card px-4 py-2"
        }
      >
        <Text
          className={
            mine ? "text-2xs text-primary-foreground/80" : "text-2xs text-foreground-muted"
          }
        >
          {author}
          {message.threadId ? ` · ${gt("Thread")}` : ""}
        </Text>
        <Text className={mine ? "text-base text-primary-foreground" : "text-base text-foreground"}>
          {message.text}
        </Text>
      </View>,
    );
  }
  return <View className="gap-2">{rows}</View>;
}
