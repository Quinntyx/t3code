import {
  type EnvironmentId,
  type McpCatalogItem,
  type McpInstallOption,
  type RegisteredMcpServerConfigValue,
} from "@t3tools/contracts";
import { missingMcpFields, type McpConfigValue } from "@t3tools/shared/mcpRegistration";
import { T, useGT } from "gt-react";
import { useState } from "react";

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
  validateEntry,
  newServerId,
  optionId,
  optionProblemOn,
} from "./CapabilitiesSettings.logic";
import { McpConfigFields } from "./McpConfigFields";
import { useMachineOf, useMcpTargets } from "./mcpServerUpdate";

type DestinationRow = { readonly environmentId: EnvironmentId; readonly label: string } & (
  | { readonly status: "pending" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "installed"; readonly missing: ReadonlyArray<string> }
);

const optionLabel = (option: McpInstallOption, gt: ReturnType<typeof useGT>) =>
  option.kind === "remote"
    ? gt("Connect to {label}", { label: option.label })
    : option.artifact.kind === "archive"
      ? gt("Install from the repository's files")
      : option.kind === "bundle"
        ? gt("Install its bundle for each machine's platform")
        : gt("Run on this machine ({label})", { label: option.label });
// Each destination must have found the exact revision selected. Retries share the install id.
export function McpInstallDialog({
  item,
  found,
  installedOn,
  onClose,
}: {
  readonly item: McpCatalogItem;
  /** A linked listing as each environment found it; a public one is the same everywhere. */
  readonly found?: ReadonlyMap<EnvironmentId, McpCatalogItem> | undefined;
  /** Whether an environment already has a server from this listing. */
  readonly installedOn: (environmentId: EnvironmentId) => boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { scope, writable } = useMcpTargets();
  const machine = useMachineOf();
  const install = useAtomCommand(serverEnvironment.installMcpServer, { reportFailure: false });
  const problemAt = (candidate: McpInstallOption, environmentId: EnvironmentId) => {
    const listing = found === undefined ? item : found.get(environmentId);
    if (!listing) return gt("This environment did not find it.");
    const key = optionId(candidate);
    const own = listing.options.find((option) => optionId(option) === key);
    return own === undefined
      ? gt("Found another version here.")
      : optionProblemOn(own, machine(environmentId));
  };
  // Every option some destination found, so each can install what it found.
  const byId = new Map<string, McpInstallOption>();
  for (const listing of found?.values() ?? [item]) {
    for (const candidate of listing.options) {
      const key = optionId(candidate);
      if (!byId.has(key)) byId.set(key, candidate);
    }
  }
  const options = [...byId.values()].filter((candidate) => candidate.unsupported === undefined);
  const labels = options.map((candidate) => optionLabel(candidate, gt));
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
  const [chosen, setChosen] = useState(() =>
    writable.flatMap(({ environmentId }) =>
      !installedOn(environmentId) &&
      (scope.kind === "environment" || !found || found.has(environmentId))
        ? [environmentId]
        : [],
    ),
  );
  const [toolName, setToolName] = useState(() => defaultToolName(item.name));
  const [values, setValues] = useState<Readonly<Record<string, McpConfigValue>>>({});
  const [id] = useState(() => newServerId(item.name));
  const [rows, setRows] = useState<ReadonlyArray<DestinationRow> | null>(null);
  const busy = rows?.some((row) => row.status === "pending");

  // After the first attempt, a retry must run what the others installed. The tool prefix may
  // differ per environment, so a retry can change it where one was taken.
  const locked = rows !== null;
  const fields = option?.fields ?? [];
  const missing = missingMcpFields(fields, values);
  const destinations = writable.filter(
    (target) =>
      chosen.includes(target.environmentId) && blocked(target.environmentId) === undefined,
  );
  const installed = new Set(
    rows?.filter((row) => row.status === "installed").map((row) => row.environmentId),
  );
  const notInstalled = destinations.filter(({ environmentId }) => !installed.has(environmentId));
  const toolNameProblem = validateEntry(
    { toolName },
    notInstalled.flatMap((target) => target.settings.registeredMcpServers),
  );

  const attempts = rows?.filter((row) => row.status === "failed") ?? destinations;
  const run = async () => {
    if (option === null) return;
    const previous = rows?.filter((row) => row.status === "installed") ?? [];
    const pending = attempts.map(({ environmentId, label }): DestinationRow => ({
      environmentId,
      label,
      status: "pending",
    }));
    setRows([...previous, ...pending]);
    const config: Record<string, RegisteredMcpServerConfigValue> = {};
    const secret = new Set(fields.flatMap((field) => (field.secret ? [field.key] : [])));
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      // A pasted key often carries a stray space or newline; one typed with spaces keeps them inside.
      config[key] = secret.has(key) && typeof value === "string" ? value.trim() : value;
    }
    const results = await Promise.all(
      pending.map(async (row): Promise<DestinationRow> => {
        const result = await install({
          environmentId: row.environmentId,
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
        return result._tag === "Failure"
          ? { ...row, status: "failed", message: formatEnvironmentQueryError(result.cause) }
          : { ...row, status: "installed", missing: result.value.missing };
      }),
    );
    const settled = [...previous, ...results];
    setRows(settled);
    // Closes only when every environment is done, not just the ones this attempt retried.
    if (settled.every((row) => row.status === "installed" && row.missing.length === 0)) onClose();
  };

  const singleProblem =
    writable.length === 1 && writable[0] ? blocked(writable[0].environmentId) : undefined;
  const link = (href: string | undefined, label: React.ReactNode) =>
    href === undefined ? null : (
      <a
        className="text-muted-foreground hover:text-foreground"
        href={href}
        rel="noreferrer"
        target="_blank"
      >
        {label}
      </a>
    );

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
                {link(item.repositoryUrl, <T>Source</T>)}
                {link(item.websiteUrl, <T>Website</T>)}
              </div>
            )}

            {options.length > 1 ? (
              <div className="grid gap-2">
                <span className="text-sm font-medium">{gt("How it runs")}</span>
                <RadioGroup
                  disabled={locked}
                  value={option === null ? "" : optionId(option)}
                  onValueChange={(next) => {
                    setOption(byId.get(next) ?? null);
                    setValues({});
                  }}
                >
                  {options.map((candidate, index) => (
                    <label key={optionId(candidate)} className="flex items-start gap-2 text-sm">
                      <RadioGroupItem value={optionId(candidate)} className="mt-0.5" />
                      <span>
                        {labels[index]}
                        {candidate.version !== undefined &&
                        labels.some((label, i) => i !== index && label === labels[index])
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
                {writable.map(({ environmentId, label }) => {
                  const reason = installedOn(environmentId) ? (
                    <T>already installed</T>
                  ) : (
                    blocked(environmentId)
                  );
                  return (
                    <label
                      key={environmentId}
                      className="flex items-center gap-2 text-sm text-muted-foreground"
                    >
                      <Checkbox
                        checked={reason === undefined && chosen.includes(environmentId)}
                        disabled={reason !== undefined || locked}
                        onCheckedChange={(checked) =>
                          setChosen((current) =>
                            checked
                              ? [...current, environmentId]
                              : current.filter((id) => id !== environmentId),
                          )
                        }
                      />
                      {label}
                      {reason === undefined ? null : <span className="text-xs">{reason}</span>}
                    </label>
                  );
                })}
              </div>
            ) : singleProblem === undefined ? null : (
              <p className="text-sm text-muted-foreground">{singleProblem}</p>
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
                          message: row.message,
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
          {locked && attempts.length === 0 ? null : (
            <Button
              disabled={busy || toolNameProblem !== null || attempts.length === 0}
              onClick={() => void run()}
            >
              {locked ? <T>Retry failed</T> : <T>Install</T>}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
