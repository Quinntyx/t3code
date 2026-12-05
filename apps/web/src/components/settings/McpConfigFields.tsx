import type { McpConfigFieldView as McpConfigField } from "@t3tools/contracts";
import type { McpConfigValue } from "@t3tools/shared/mcpRegistration";
import { useGT } from "gt-react";
import { useState, type ComponentProps } from "react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

const valueOf = (values: Readonly<Record<string, McpConfigValue>>, field: McpConfigField) =>
  values[field.key] ?? field.default;

const parseLines = (text: string): McpConfigValue | undefined => {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length === 0 ? undefined : lines;
};

/**
 * A server's settings, generated from what its document declares. `rows` commits on blur, for the
 * saved-entry page; `stacked` reports every change, for a form that installs.
 */
export function McpConfigFields({
  fields,
  values,
  onChange,
  layout,
}: {
  readonly fields: ReadonlyArray<McpConfigField>;
  readonly values: Readonly<Record<string, McpConfigValue>>;
  readonly onChange: (key: string, value: McpConfigValue | undefined) => void;
  readonly layout: "rows" | "stacked";
}) {
  const gt = useGT();
  const live = layout === "stacked";
  return (
    <>
      {fields.map((field) => {
        const control = (
          <FieldControl
            field={field}
            value={valueOf(values, field)}
            live={live}
            onChange={(next) => onChange(field.key, next)}
          />
        );
        if (layout === "rows") {
          return (
            <SettingsRow
              key={field.key}
              serverScoped
              settingKeys={["registeredMcpServers"]}
              title={field.label}
              description={
                field.required
                  ? gt("Required. {description}", {
                      description: field.description ?? field.key,
                    })
                  : (field.description ?? field.key)
              }
              control={control}
            />
          );
        }
        return (
          <div key={field.key} className="grid gap-1.5">
            <div className="flex items-center gap-1">
              <Label>{field.label}</Label>
              {field.required ? (
                <span className="text-xs text-muted-foreground">{gt("Required")}</span>
              ) : null}
            </div>
            {control}
            {field.description === undefined ? null : (
              <p className="text-xs text-muted-foreground">{field.description}</p>
            )}
          </div>
        );
      })}
    </>
  );
}

/** A list field edits as plain lines, so a value never has to be typed as JSON. */
function MultiValueTextarea({
  value,
  live,
  onChange,
  ...rest
}: Omit<ComponentProps<typeof Textarea>, "value" | "defaultValue" | "onChange"> & {
  readonly value: string;
  readonly live: boolean;
  readonly onChange: (next: McpConfigValue | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Textarea
      {...rest}
      value={draft ?? value}
      onChange={(event) => {
        const next = event.currentTarget.value;
        setDraft(next);
        if (live) onChange(parseLines(next));
      }}
      onBlur={(event) => {
        const next = event.currentTarget.value;
        setDraft(null);
        if (!live) onChange(parseLines(next));
      }}
    />
  );
}

/** Saved text arrives as the redaction marker, never the value, so any text means "set". */
const isSaved = (value: McpConfigValue | undefined) =>
  typeof value === "string" ? value.length > 0 : Array.isArray(value) && value.length > 0;

function FieldControl({
  field,
  value,
  live,
  onChange,
}: {
  readonly field: McpConfigField;
  readonly value: McpConfigValue | undefined;
  readonly live: boolean;
  readonly onChange: (value: McpConfigValue | undefined) => void;
}) {
  const gt = useGT();
  const emptyHint = field.required
    ? gt("Required")
    : field.hasDefault
      ? gt("Uses its default when empty")
      : gt("Optional");

  // The server keeps every saved text value to itself, so a saved one can be replaced or cleared,
  // never shown. Secrets are also typed masked.
  if (field.secret || (!live && !field.readable)) {
    const type = field.secret ? "password" : "text";
    if (live) {
      return (
        <Input
          size="sm"
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="w-full max-w-72"
          aria-label={field.label}
          placeholder={emptyHint}
          value={typeof value === "string" ? value : ""}
          onChange={(event) =>
            onChange(event.currentTarget.value === "" ? undefined : event.currentTarget.value)
          }
        />
      );
    }
    // Typing replaces the stored value, and clearing removes it.
    return (
      <div className="flex w-full max-w-72 items-center gap-2">
        {field.multiple === true ? (
          <MultiValueTextarea
            size="sm"
            rows={2}
            spellCheck={false}
            className="min-w-0 flex-1"
            aria-label={field.label}
            placeholder={isSaved(value) ? gt("Saved, type to replace") : gt("Not set")}
            value=""
            live={false}
            onChange={(next) => {
              if (next !== undefined) onChange(next);
            }}
          />
        ) : (
          <DraftInput
            size="sm"
            type={type}
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1"
            aria-label={field.label}
            value=""
            placeholder={isSaved(value) ? gt("Saved, type to replace") : gt("Not set")}
            onCommit={(next) => {
              if (next === "") return;
              onChange(next);
            }}
          />
        )}
        {isSaved(value) ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={gt("Clear {label}", { label: field.label })}
            // Cleared, the field falls back to the document's default and the stored value goes.
            onClick={() => onChange(undefined)}
          >
            {gt("Clear")}
          </Button>
        ) : null}
      </div>
    );
  }

  if (field.type === "boolean") {
    return (
      <Switch
        checked={value === true}
        onCheckedChange={(next) => onChange(Boolean(next))}
        aria-label={field.label}
      />
    );
  }

  if (field.multiple === true) {
    return (
      <MultiValueTextarea
        size="sm"
        rows={3}
        spellCheck={false}
        className="w-full max-w-72"
        aria-label={field.label}
        placeholder={field.required ? gt("Required") : gt("One value per line")}
        value={Array.isArray(value) ? value.join("\n") : typeof value === "string" ? value : ""}
        live={live}
        onChange={onChange}
      />
    );
  }

  if (field.type === "choice" && field.choices !== undefined) {
    return (
      <Select
        value={typeof value === "string" ? value : ""}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
        aria-label={field.label}
      >
        <SelectTrigger size="sm" className="w-56">
          <SelectValue placeholder={gt("Choose…")} />
        </SelectTrigger>
        <SelectContent>
          {field.choices.map((choice) => (
            <SelectItem key={choice} value={choice}>
              {choice}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  if (field.type === "number") {
    const parse = (next: string) => {
      const parsed = Number(next);
      return next.trim() === "" || Number.isNaN(parsed) ? undefined : parsed;
    };
    const commit = (next: string) => {
      const parsed = parse(next);
      onChange(
        parsed === undefined
          ? undefined
          : Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, parsed)),
      );
    };
    const text = typeof value === "number" ? String(value) : "";
    if (live) {
      // Bounds apply on leaving the field: a minimum of 1024 must not swallow the 8 of 8080.
      return (
        <Input
          size="sm"
          type="number"
          className="w-28"
          aria-label={field.label}
          min={field.min}
          max={field.max}
          value={text}
          onChange={(event) => onChange(parse(event.currentTarget.value))}
          onBlur={(event) => commit(event.currentTarget.value)}
        />
      );
    }
    return (
      <DraftInput
        size="sm"
        type="number"
        className="w-28"
        aria-label={field.label}
        min={field.min}
        max={field.max}
        value={text}
        onCommit={commit}
      />
    );
  }

  const text = typeof value === "string" ? value : "";
  if (live) {
    return (
      <Input
        size="sm"
        className="w-full max-w-72"
        spellCheck={field.type !== "path"}
        aria-label={field.label}
        placeholder={emptyHint}
        value={text}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    );
  }
  return (
    <DraftInput
      size="sm"
      className="w-full max-w-72"
      spellCheck={field.type !== "path"}
      aria-label={field.label}
      placeholder={emptyHint}
      value={text}
      onCommit={(next) => onChange(next === "" ? undefined : next)}
    />
  );
}
