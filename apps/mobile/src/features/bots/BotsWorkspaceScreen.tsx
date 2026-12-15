import {
  AuthOrchestrationOperateScope,
  type Bot,
  type BotCategory,
  type BotId,
  type BotRoom,
  type BotUpsertInput,
  type BotRoomUpsertInput,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { readEnvironmentScope } from "../../state/session";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  BotAvatar,
  BotFormField,
  botTargetLabel,
  formatCommandError,
  roomTargetLabel,
  unreadCountLabel,
} from "./botsUi";
import { m } from "../../i18n/messages";

type BotsNavigation = NativeStackNavigationProp<ReactNavigation.RootParamList>;

type CreateKind = "bot" | "channel";

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function SettingsBotsRouteScreen() {
  return <BotsWorkspaceScreen settingsMode />;
}

export function BotsWorkspaceScreen(props?: { readonly settingsMode?: boolean }) {
  const settingsMode = props?.settingsMode === true;
  const gt = useGT();
  const { environments } = useEnvironments();
  const targets = environments.filter((entry) => entry.connection.phase === "connected");
  const [creating, setCreating] = useState<{
    readonly kind: CreateKind;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const navigation = useNavigation<BotsNavigation>();

  const openRoom = (environmentId: string, botId: string | null, roomId: string | null) => {
    if (settingsMode && botId !== null) {
      navigation.navigate("BotProfile", { environmentId, botId });
      return;
    }
    navigation.navigate("BotChat", {
      environmentId,
      ...(botId ? { botId } : {}),
      ...(roomId ? { roomId } : {}),
    });
  };

  return (
    <SettingsScreen
      title={gt("Bots")}
      workspaceRoot={!settingsMode}
      actions={[
        {
          accessibilityLabel: settingsMode ? gt("New bot") : gt("New bot or channel"),
          icon: "plus",
          disabled: targets.length === 0,
          onPress: () => {
            const first = targets[0];
            if (first) setCreating({ kind: "bot", environmentId: first.environmentId });
          },
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: 40 }}
      >
        {targets.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt("No environments connected")}
            detail={gt("Connect an environment to see its bots and channels.")}
          />
        ) : (
          targets.map((environment) => (
            <EnvironmentBots
              key={environment.environmentId}
              environment={environment}
              settingsMode={settingsMode}
              onOpenRoom={openRoom}
              onCreate={(kind) => setCreating({ kind, environmentId: environment.environmentId })}
            />
          ))
        )}
      </ScrollView>
      {creating === null ? null : (
        <CreateWorkspaceSheet
          environmentId={creating.environmentId}
          initialKind={creating.kind}
          onClose={() => setCreating(null)}
        />
      )}
    </SettingsScreen>
  );
}

function EnvironmentBots(props: {
  readonly environment: EnvironmentPresentation;
  readonly settingsMode?: boolean;
  readonly onOpenRoom: (environmentId: string, botId: string | null, roomId: string | null) => void;
  readonly onCreate: (kind: CreateKind) => void;
}) {
  const gt = useGT();
  const environmentId = props.environment.environmentId;
  const bots = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const data = bots.data;

  if (bots.error) {
    return (
      <SettingsSection title={props.environment.label}>
        <Text className="p-4 text-base text-danger-foreground">{bots.error}</Text>
      </SettingsSection>
    );
  }
  if (!data) {
    return (
      <SettingsSection title={props.environment.label}>
        <Text className="p-4 text-base text-foreground-muted">
          <T>Loading bots…</T>
        </Text>
      </SettingsSection>
    );
  }

  const botsByCategory = new Map<string | null, Bot[]>();
  for (const bot of data.bots) {
    const key = bot.categoryId ?? null;
    const list = botsByCategory.get(key) ?? [];
    list.push(bot);
    botsByCategory.set(key, list);
  }
  const roomsByCategory = new Map<string | null, BotRoom[]>();
  for (const room of data.rooms) {
    const key = room.categoryId ?? null;
    const list = roomsByCategory.get(key) ?? [];
    list.push(room);
    roomsByCategory.set(key, list);
  }

  const sections: ReadonlyArray<{ key: string; title: string; category: BotCategory | null }> = [
    ...data.categories.map((category) => ({
      key: category.id,
      title: category.name,
      category,
    })),
    { key: "uncategorized", title: gt("Uncategorized"), category: null },
  ];

  return (
    <>
      {sections.map((section) => {
        const sectionBots = botsByCategory.get(section.category?.id ?? null) ?? [];
        const sectionRooms = props.settingsMode
          ? []
          : (roomsByCategory.get(section.category?.id ?? null) ?? []);
        if (sectionBots.length === 0 && sectionRooms.length === 0) return null;
        return (
          <SettingsSection key={`${environmentId}:${section.key}`} title={section.title}>
            {sectionBots.map((bot) => (
              <ListRow
                key={bot.id}
                icon={undefined}
                leading={<BotAvatar bot={bot} />}
                label={bot.name}
                description={bot.description ?? botTargetLabel(bot)}
                detail={
                  !props.settingsMode && bot.unreadCount > 0
                    ? unreadCountLabel(bot.unreadCount)
                    : undefined
                }
                onPress={() => props.onOpenRoom(environmentId, bot.id, null)}
              />
            ))}
            {sectionRooms.map((room) => (
              <ListRow
                key={room.id}
                leading={
                  <Text textRole="body" className="text-foreground-muted">
                    #
                  </Text>
                }
                label={room.name}
                description={room.description ?? roomTargetLabel(room)}
                detail={room.unreadCount > 0 ? unreadCountLabel(room.unreadCount) : undefined}
                onPress={() => props.onOpenRoom(environmentId, null, room.id)}
              />
            ))}
          </SettingsSection>
        );
      })}
      <SettingsSection>
        <ListActionRow icon="plus" label={gt("New bot")} onPress={() => props.onCreate("bot")} />
        {!props.settingsMode ? (
          <ListActionRow
            icon="bubble.left.and.bubble.right"
            label={gt("New channel")}
            onPress={() => props.onCreate("channel")}
          />
        ) : null}
      </SettingsSection>
    </>
  );
}

function CreateWorkspaceSheet(props: {
  readonly environmentId: EnvironmentId | null;
  readonly initialKind: CreateKind;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const environmentId = props.environmentId;
  const [kind, setKind] = useState<CreateKind>(props.initialKind);
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [description, setDescription] = useState("");
  const [personaPrompt, setPersonaPrompt] = useState("");
  const [selectedModel, setSelectedModel] = useState<ModelSelection | null>(null);
  const [memberIds, setMemberIds] = useState<ReadonlyArray<BotId>>([]);
  const [saving, setSaving] = useState(false);

  const config = useEnvironmentServerConfig(environmentId);
  const bots = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  );
  const modelOptions = buildModelOptions(config, null, undefined, null);
  const effectiveModel = selectedModel ?? modelOptions[0]?.selection ?? null;
  const upsertBot = useAtomCommand(serverEnvironment.upsertBot, {
    label: "bot upsert",
    reportFailure: false,
  });
  const upsertRoom = useAtomCommand(serverEnvironment.upsertBotRoom, {
    label: "bot room upsert",
    reportFailure: false,
  });

  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(title, formatCommandError(result, m, gt("An error occurred.")));
    }
  };

  const save = () => {
    if (environmentId === null || saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      Dialog.alert(gt("Add a name"), gt("A name is required."));
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (kind === "bot") {
      if (!effectiveModel) {
        Dialog.alert(gt("No model available"), gt("Choose a provider model in Settings first."));
        return;
      }
      const input: BotUpsertInput = {
        name: trimmed,
        handle: slugify(handle || trimmed) || "bot",
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(personaPrompt.trim() ? { personaPrompt: personaPrompt.trim() } : {}),
        modelSelection: effectiveModel,
      };
      setSaving(true);
      void upsertBot({ environmentId, input })
        .then((result) => {
          failure(gt("Could not create bot"), result);
          if (result._tag === "Success") props.onClose();
        })
        .finally(() => setSaving(false));
      return;
    }
    const input: BotRoomUpsertInput = {
      name: trimmed,
      slug: slugify(handle || trimmed) || "channel",
      ...(description.trim() ? { description: description.trim() } : {}),
      memberBotIds: memberIds,
    };
    setSaving(true);
    void upsertRoom({ environmentId, input })
      .then((result) => {
        failure(gt("Could not create channel"), result);
        if (result._tag === "Success") props.onClose();
      })
      .finally(() => setSaving(false));
  };

  return (
    <Sheet title={kind === "bot" ? gt("New bot") : gt("New channel")} onClose={props.onClose}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pb-8 pt-4"
        className="flex-1"
      >
        <SegmentedControl
          options={[
            { value: "bot", label: gt("Bot") },
            { value: "channel", label: gt("Channel") },
          ]}
          selected={kind}
          onSelect={(value) => setKind(value)}
        />
        <BotFormField
          label={gt("Name")}
          value={name}
          onChangeText={setName}
          autoFocus
          placeholder={kind === "bot" ? gt("Ada") : gt("general")}
        />
        <BotFormField
          label={kind === "bot" ? gt("Handle") : gt("Slug")}
          value={handle}
          onChangeText={setHandle}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={kind === "bot" ? "ada" : "general"}
        />
        <BotFormField
          label={gt("Description")}
          value={description}
          onChangeText={setDescription}
          multiline
        />
        {kind === "bot" ? (
          <>
            <BotFormField
              label={gt("System prompt")}
              value={personaPrompt}
              onChangeText={setPersonaPrompt}
              multiline
              numberOfLines={4}
            />
            <View className="gap-2">
              <Text className="text-2xs font-t3-bold uppercase tracking-[0.8px] text-foreground-muted">
                {gt("Model")}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {modelOptions.slice(0, 12).map((option) => (
                  <Chip
                    key={option.key}
                    label={option.label}
                    selected={effectiveModel?.model === option.selection.model}
                    size="small"
                    onPress={() => setSelectedModel(option.selection)}
                  />
                ))}
              </View>
            </View>
          </>
        ) : (
          <View className="gap-2">
            <Text className="text-2xs font-t3-bold uppercase tracking-[0.8px] text-foreground-muted">
              {gt("Members")}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              {(bots.data?.bots ?? []).map((bot) => {
                const selected = memberIds.includes(bot.id);
                return (
                  <Chip
                    key={bot.id}
                    label={botTargetLabel(bot)}
                    selected={selected}
                    size="small"
                    onPress={() =>
                      setMemberIds((current) =>
                        current.includes(bot.id)
                          ? current.filter((id) => id !== bot.id)
                          : [...current, bot.id],
                      )
                    }
                  />
                );
              })}
            </View>
            {bots.data && bots.data.bots.length === 0 ? (
              <Text className="text-sm text-foreground-muted">
                {gt("Create a bot first to add members.")}
              </Text>
            ) : null}
          </View>
        )}
        <Button
          label={gt("Create")}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={environmentId === null}
          onPress={() => void save()}
        />
      </ScrollView>
    </Sheet>
  );
}
