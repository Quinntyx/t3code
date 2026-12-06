import { emailRequestDisplay } from "@t3tools/client-runtime/email-request";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

const MAIL_SYMBOL: AppSymbolName = { ios: "envelope", android: "mail" };

/**
 * Renders answered and inherited email draft status rows in the thread feed.
 * Local pending drafts mount in `PendingEmailDraftPanel` above the composer.
 */
export function EmailRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "email_request") return null;
  const display = emailRequestDisplay(item, visibility, m);
  if (display.kind === "pending") return null;
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? MAIL_SYMBOL
      : display.outcome === "sent"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {display.label}
      </Text>
    </View>
  );
}
