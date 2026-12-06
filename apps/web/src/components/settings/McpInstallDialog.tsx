import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogItem,
  type McpInstallOption,
  type RegisteredMcpServerConfigValue,
} from "@t3tools/contracts";
import { isValidMcpToolName, type McpConfigValue } from "@t3tools/shared/mcpRegistration";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { readEnvironmentScope } from "../../state/session";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import {
  defaultToolName,
  missingSettings,
  newServerId,
  optionId,
  optionProblemOn,
} from "./CapabilitiesSettings.logic";
import { McpConfigFields } from "./McpConfigFields";
import { useMachineOf } from "./mcpServerUpdate";
import { useSettingsScope } from "./SettingsScopeContext";

interface DestinationRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: "pending" | "installed" | "failed";
  readonly missing: ReadonlyArray<string>;
  readonly message: string | null;
}

const optionLabel = (option: McpInstallOption, gt: ReturnType<typeof useGT>) =>
  option.kind === "remote"
    ? gt("Connect to {label}", { label: option.label })
    : option.artifact.kind === "archive"
      ? gt("Install from the repository's files")
      : option.kind === "bundle"
        ? gt("Install its bundle for each machine's platform")
        : gt("Run on this machine ({label})", { label: option.label });

/**
 * Installs one directory listing on the chosen environments. Each destination installs the chosen
 * option as it found it, judged for its own machine. The id is chosen once, so a retry finishes
 * the same registration instead of creating a second one.
 */
export function McpInstallDialog({
  item,
  found,
  installedOn,
  linkedEnvironmentIds,
  onClose,
}: {
  readonly item: McpCatalogItem;
  /** A linked listing as each environment found it; a public one is the same everywhere. */
  readonly found?: ReadonlyMap<EnvironmentId, McpCatalogItem> | undefined;
  /** Whether an environment already has a server from this listing. */
  readonly installedOn: (environmentId: EnvironmentId) => boolean;
  /** Empty for a public listing, which every writable environment can install. */
  readonly linkedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { scope, targets } = useSettingsScope();
  const machine = useMachineOf();
  const install = useAtomCommand(serverEnvironment.installMcpServer, { reportFailure: false });
  const writable = targets.filter((target) =>
    readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
  );
  const listingAt = (environmentId: EnvironmentId) =>
    found === undefined ? item : found.get(environmentId);
  /** `candidate` exactly, if `environmentId` found it too; one that read another revision did not. */
  const ownOption = (candidate: McpInstallOption, environmentId: EnvironmentId) =>
    listingAt(environmentId)?.options.find((own) => optionId(own) === optionId(candidate));
  const problemAt = (candidate: McpInstallOption, environmentId: EnvironmentId) => {
    if (listingAt(environmentId) === undefined) return gt("This environment did not find it.");
    const own = ownOption(candidate, environmentId);
    return own === undefined
      ? gt("Found another version here.")
      : optionProblemOn(own, machine(environmentId));
  };
  // Every option some destination found, so each can install what it found.
  const options = (found === undefined ? [item] : [...found.values()])
    .flatMap((listing) => listing.options)
    .filter(
      (candidate, index, all) =>
        candidate.unsupported === undefined &&
        all.findIndex((other) => optionId(other) === optionId(candidate)) === index,
    );
  const [option, setOption] = useState<McpInstallOption | null>(
    () =>
      options.find((candidate) =>
        writable.some((target) => problemAt(candidate, target.environmentId) === undefined),
      ) ??
      options[0] ??
      null,
  );
  const blocked = (environmentId: EnvironmentId) =>
    option === null ? undefined : problemAt(option, environmentId);
  const defaults = writable.filter(
    (target) =>
      !installedOn(target.environmentId) &&
      (scope.kind === "environment" ||
        linkedEnvironmentIds.length === 0 ||
        linkedEnvironmentIds.includes(target.environmentId)),
  );
  const [chosen, setChosen] = useState<ReadonlyArray<EnvironmentId>>(
    defaults.map((target) => target.environmentId),
  );
  const [toolName, setToolName] = useState(() => defaultToolName(item.name));
  const [values, setValues] = useState<Readonly<Record<string, McpConfigValue>>>({});
  const [id] = useState(() => newServerId(item.name));
  const [rows, setRows] = useState<ReadonlyArray<DestinationRow> | null>(null);
  const [busy, setBusy] = useState(false);

  // After the first attempt, a retry must run what the others installed. The tool prefix may
  // differ per environment, so a retry can change it where one was taken.
  const locked = rows !== null;
  const fields = option?.fields ?? [];
  const missing = missingSettings(fields, values);
  const destinations = writable.filter(
    (target) =>
      chosen.includes(target.environmentId) && blocked(target.environmentId) === undefined,
  );
  // Checked only where it is not installed yet: those that are hold this very prefix.
  const notInstalled = destinations.filter(
    (target) =>
      !rows?.some(
        (row) => row.environmentId === target.environmentId && row.status === "installed",
      ),
  );
  const toolNameProblem = !isValidMcpToolName(toolName)
    ? gt("Start with a lowercase letter and use only a-z, 0-9, _ and -.")
    : notInstalled.some((target) =>
          target.settings.registeredMcpServers.some((entry) => entry.toolName === toolName),
        )
      ? gt("Another registered server already uses that tool name.")
      : null;

  const run = async (destinationIds: ReadonlyArray<EnvironmentId>) => {
    if (option === null) return;
    const byId = new Map(writable.map((target) => [target.environmentId, target.label]));
    const rowFor = (environmentId: EnvironmentId): DestinationRow => ({
      environmentId,
      label: byId.get(environmentId) ?? environmentId,
      status: "pending",
      missing: [],
      message: null,
    });
    setBusy(true);
    setRows((current) => [
      ...(current ?? []).filter((row) => !destinationIds.includes(row.environmentId)),
      ...destinationIds.map(rowFor),
    ]);
    const config: Record<string, RegisteredMcpServerConfigValue> = {};
    const secret = new Set(fields.flatMap((field) => (field.secret ? [field.key] : [])));
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      // A pasted key often carries a stray space or newline; one typed with spaces keeps them inside.
      config[key] = secret.has(key) && typeof value === "string" ? value.trim() : value;
    }
    const results = await Promise.all(
      destinationIds.map(async (environmentId): Promise<DestinationRow> => {
        const label = byId.get(environmentId) ?? environmentId;
        const result = await install({
          environmentId,
          input: {
            id,
            toolName,
            source: {
              kind: "listing",
              listing: item.listing,
              artifact: option.artifact,
              ...(option.variant === undefined ? {} : { variant: option.variant }),
            },
            config,
          },
        });
        if (result._tag === "Failure") {
          return {
            environmentId,
            label,
            status: "failed",
            missing: [],
            message: formatEnvironmentQueryError(result.cause),
          };
        }
        return {
          environmentId,
          label,
          status: "installed",
          missing: result.value.missing,
          message: null,
        };
      }),
    );
    setBusy(false);
    const settled = [
      ...(rows ?? []).filter((row) => !destinationIds.includes(row.environmentId)),
      ...results,
    ];
    setRows(settled);
    // Closes only when every environment is done, not just the ones this attempt retried.
    if (settled.every((row) => row.status === "installed" && row.missing.length === 0)) onClose();
  };

  const failed = (rows ?? []).filter((row) => row.status === "failed");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{item.displayName}</DialogTitle>
          {item.description === undefined ? null : (
            <DialogDescription>{item.description}</DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {item.repositoryUrl === undefined && item.websiteUrl === undefined ? null : (
              <div className="flex flex-wrap gap-3 text-xs">
                {item.repositoryUrl === undefined ? null : (
                  <a
                    className="text-muted-foreground hover:text-foreground"
                    href={item.repositoryUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <T>Source</T>
                  </a>
                )}
                {item.websiteUrl === undefined ? null : (
                  <a
                    className="text-muted-foreground hover:text-foreground"
                    href={item.websiteUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <T>Website</T>
                  </a>
                )}
              </div>
            )}

            {options.length > 1 ? (
              <div className="grid gap-2">
                <span className="text-sm font-medium">{gt("How it runs")}</span>
                <RadioGroup
                  disabled={locked}
                  value={option === null ? "" : optionId(option)}
                  onValueChange={(next) => {
                    const picked = options.find((candidate) => optionId(candidate) === next);
                    setOption(picked ?? null);
                    setValues({});
                  }}
                >
                  {options.map((candidate) => (
                    <label key={optionId(candidate)} className="flex items-start gap-2 text-sm">
                      <RadioGroupItem value={optionId(candidate)} className="mt-0.5" />
                      <span>
                        {optionLabel(candidate, gt)}
                        {candidate.version !== undefined &&
                        options.some(
                          (other) =>
                            other !== candidate &&
                            optionLabel(other, gt) === optionLabel(candidate, gt),
                        )
                          ? ` · ${candidate.version}`
                          : null}
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
            ) : null}

            <div className="grid gap-1.5">
              <span className="text-sm font-medium">{gt("Tool name prefix")}</span>
              <Input
                size="sm"
                spellCheck={false}
                aria-label={gt("Tool name prefix")}
                aria-invalid={toolNameProblem !== null}
                value={toolName}
                onChange={(event) => setToolName(event.currentTarget.value.trim())}
              />
              <p className="text-xs text-muted-foreground">
                {toolNameProblem ??
                  gt("Agents call its tools as {pattern}.", { pattern: `${toolName}_<tool>` })}
              </p>
            </div>

            {option !== null && option.fields === undefined ? (
              <p className="text-sm text-muted-foreground">
                <T>This bundle's settings appear after it is installed.</T>
              </p>
            ) : fields.length === 0 ? null : (
              <fieldset disabled={locked} className="grid gap-3">
                <McpConfigFields
                  fields={fields}
                  values={values}
                  layout="stacked"
                  onChange={(key, value) =>
                    setValues((current) => {
                      const next = { ...current };
                      if (value === undefined) delete next[key];
                      else next[key] = value;
                      return next;
                    })
                  }
                />
                {missing.length === 0 ? null : (
                  <p className="text-xs text-muted-foreground">
                    <T>It starts once these are set.</T>
                  </p>
                )}
              </fieldset>
            )}

            {writable.length > 1 ? (
              <div className="grid gap-2">
                <span className="text-sm font-medium">{gt("Install on")}</span>
                {writable.map((target) => {
                  const installed = installedOn(target.environmentId);
                  const problem = blocked(target.environmentId);
                  return (
                    <label
                      key={target.environmentId}
                      className="flex items-center gap-2 text-sm text-muted-foreground"
                    >
                      <Checkbox
                        checked={
                          !installed &&
                          problem === undefined &&
                          chosen.includes(target.environmentId)
                        }
                        disabled={installed || problem !== undefined || locked}
                        onCheckedChange={(checked) =>
                          setChosen((current) =>
                            checked
                              ? [...current, target.environmentId]
                              : current.filter((id) => id !== target.environmentId),
                          )
                        }
                      />
                      {target.label}
                      {installed ? (
                        <span className="text-xs">
                          <T>already installed</T>
                        </span>
                      ) : problem === undefined ? null : (
                        <span className="text-xs">{problem}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            ) : writable[0] === undefined ||
              blocked(writable[0].environmentId) === undefined ? null : (
              <p className="text-sm text-muted-foreground">{blocked(writable[0].environmentId)}</p>
            )}

            {rows === null ? null : (
              <ul className="grid gap-1 text-sm">
                {rows.map((row) => (
                  <li key={row.environmentId}>
                    {row.status === "pending" ? (
                      <span className="text-muted-foreground">
                        {gt("Installing on {environment}…", { environment: row.label })}
                      </span>
                    ) : row.status === "failed" ? (
                      <span className="text-destructive-foreground">
                        {gt("{environment} failed: {message}", {
                          environment: row.label,
                          message: row.message ?? "",
                        })}
                      </span>
                    ) : row.missing.length > 0 ? (
                      <span className="text-warning-foreground">
                        {gt("{environment} installed, starts once set: {keys}", {
                          environment: row.label,
                          keys: row.missing.join(", "),
                        })}
                      </span>
                    ) : (
                      <span className="text-success-foreground">
                        {gt("Installed on {environment}", { environment: row.label })}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            {rows === null ? <T>Cancel</T> : <T>Close</T>}
          </Button>
          {rows !== null && failed.length === 0 ? null : failed.length === 0 ? (
            <Button
              disabled={busy || toolNameProblem !== null || destinations.length === 0}
              onClick={() => void run(destinations.map((target) => target.environmentId))}
            >
              <T>Install</T>
            </Button>
          ) : (
            <Button
              disabled={busy || toolNameProblem !== null}
              onClick={() => void run(failed.map((row) => row.environmentId))}
            >
              <T>Retry failed</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
