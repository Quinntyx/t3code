import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

export function BotModelBadge({
  providerEntry,
  modelName,
}: {
  readonly providerEntry: ProviderInstanceEntry | null | undefined;
  readonly modelName: string;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-foreground/85">
      {providerEntry ? (
        <ProviderInstanceIcon
          driverKind={providerEntry.driverKind}
          displayName={providerEntry.displayName}
          accentColor={providerEntry.accentColor}
          acpRegistryAgentId={providerEntry.acpRegistryAgentId}
          acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
          showBadge={false}
          size="compact"
          iconClassName="opacity-80"
        />
      ) : null}
      <span className="min-w-0 truncate">{modelName}</span>
    </span>
  );
}
