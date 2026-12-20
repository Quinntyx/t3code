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
  return fields.map((field) => {
    const control = (
      <FieldControl
        field={field}
        value={values[field.key] ?? field.default}
        live={layout === "stacked"}
        onChange={(next) => onChange(field.key, next)}
      />
    );
    if (layout === "rows") {
      const description = field.description ?? field.key;
      return (
        <SettingsRow
          key={field.key}
          serverScoped
          settingKeys={["registeredMcpServers"]}
          title={field.label}
          description={
            field.required ? gt("Required. {description}", { description }) : description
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
  });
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

  const text = typeof value === "string" ? value : "";
  const props = { size: "sm", "aria-label": field.label } as const;
  // Saved values that aren't readable are only replaced or explicitly cleared.
  if (!live && (field.secret || !field.readable)) {
    const saved = isSaved(value);
    const replace = (next: McpConfigValue | undefined) => {
      if (next !== undefined && next !== "") onChange(next);
    };
    const edit = {
      ...props,
      value: "",
      placeholder: saved ? gt("Saved, type to replace") : gt("Not set"),
      spellCheck: false,
      className: "min-w-0 flex-1",
    };
    return (
      <div className="flex w-full max-w-72 items-center gap-2">
        {field.multiple ? (
          <MultiValueTextarea {...edit} rows={2} live={false} onChange={replace} />
        ) : (
          <DraftInput
            {...edit}
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            onCommit={replace}
          />
        )}
        {saved ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={gt("Clear {label}", { label: field.label })}
            onClick={() => onChange(undefined)}
          >
            {gt("Clear")}
          </Button>
        ) : null}
      </div>
    );
  }
  const input = { ...props, className: "w-full max-w-72", spellCheck: false };
  const plain = {
    ...input,
    spellCheck: !field.secret && field.type !== "path",
    placeholder: emptyHint,
    value: text,
  };
  if (field.secret)
    return (
      <Input
        {...plain}
        type="password"
        autoComplete="off"
        onChange={(event) => onChange(event.currentTarget.value || undefined)}
      />
    );
  if (field.type === "boolean")
    return <Switch checked={value === true} onCheckedChange={onChange} aria-label={field.label} />;
  if (field.multiple)
    return (
      <MultiValueTextarea
        {...input}
        rows={3}
        placeholder={field.required ? gt("Required") : gt("One value per line")}
        value={Array.isArray(value) ? value.join("\n") : text}
        live={live}
        onChange={onChange}
      />
    );
  if (field.type === "choice" && field.choices !== undefined) {
    return (
      <Select
        value={text}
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
    const numeric = {
      ...props,
      type: "number",
      className: "w-28",
      min: field.min,
      max: field.max,
      value: typeof value === "number" ? String(value) : "",
    };
    const parse = (text: string, clamp = false) => {
      const value = Number(text);
      if (!text.trim() || Number.isNaN(value)) return undefined;
      return clamp
        ? Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, value))
        : value;
    };
    const commit = (text: string) => onChange(parse(text, true));

    // Bounds apply on blur: a minimum of 1024 must not swallow the 8 of 8080.
    return live ? (
      <Input
        {...numeric}
        onChange={(event) => onChange(parse(event.currentTarget.value))}
        onBlur={(event) => commit(event.currentTarget.value)}
      />
    ) : (
      <DraftInput {...numeric} onCommit={commit} />
    );
  }
  return live ? (
    <Input {...plain} onChange={(event) => onChange(event.currentTarget.value)} />
  ) : (
    <DraftInput {...plain} onCommit={(next) => onChange(next || undefined)} />
  );
}
