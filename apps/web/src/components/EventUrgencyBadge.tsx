import type { EventUrgency } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { BellIcon, BellOffIcon, BellRingIcon, ZapIcon, type LucideIcon } from "lucide-react";

import { m, type MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const EVENT_URGENCY_VALUES: ReadonlyArray<EventUrgency> = [1, 2, 3, 4, 5];

const EVENT_URGENCY_LABELS: Readonly<Record<EventUrgency, () => string>> = {
  1: () => msg("Ambient"),
  2: () => msg("Low"),
  3: () => msg("Normal"),
  4: () => msg("High"),
  5: () => msg("Critical"),
};

function eventUrgencyLabel(urgency: EventUrgency, resolve: MessageResolver = m): string {
  return resolve(EVENT_URGENCY_LABELS[urgency]());
}

/** One icon and tone per band: 1-2 stay quiet, 3 is routine, 4-5 need attention. */
function eventUrgencyVisual(urgency: EventUrgency): {
  readonly Icon: LucideIcon;
  readonly className: string;
} {
  if (urgency <= 2) return { Icon: BellOffIcon, className: "text-muted-foreground/70" };
  if (urgency === 3) return { Icon: BellIcon, className: "text-info" };
  if (urgency === 4) return { Icon: BellRingIcon, className: "text-warning" };
  return { Icon: ZapIcon, className: "text-destructive" };
}

export function EventUrgencyBadge(props: {
  readonly urgency: EventUrgency;
  readonly showLabel?: boolean;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = eventUrgencyLabel(props.urgency, m);
  const { Icon, className } = eventUrgencyVisual(props.urgency);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 font-mono text-3xs tabular-nums",
              props.className,
            )}
            tabIndex={0}
          />
        }
      >
        <Icon className={cn("size-3", className)} aria-hidden="true" />
        <span className="text-muted-foreground">{props.urgency}</span>
        {props.showLabel ? <span className="font-sans">{label}</span> : null}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {gt("Urgency {tier} · {label}", {
          tier: props.urgency,
          label,
        })}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Tiers plus an optional "Never" row, for the bot inbox wake thresholds. */
export function EventUrgencySelect(props: {
  readonly value: EventUrgency | null;
  readonly onValueChange: (value: EventUrgency | null) => void;
  readonly ariaLabel: string;
  readonly allowNever?: boolean;
  readonly disabled?: boolean;
  readonly className?: string | undefined;
}) {
  const m = useMessages();
  const options: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
    ...EVENT_URGENCY_VALUES.map((tier) => ({
      value: String(tier),
      label: `${tier} · ${eventUrgencyLabel(tier, m)}`,
    })),
    ...(props.allowNever ? [{ value: "never", label: m(msg("Never")) }] : []),
  ];
  const current = props.value === null ? "never" : String(props.value);
  const currentLabel = options.find((option) => option.value === current)?.label ?? current;
  return (
    <Select
      value={current}
      disabled={props.disabled ?? false}
      onValueChange={(value) => {
        if (value === "never") {
          props.onValueChange(null);
          return;
        }
        const tier = Number(value);
        if (tier === 1 || tier === 2 || tier === 3 || tier === 4 || tier === 5) {
          props.onValueChange(tier);
        }
      }}
    >
      <SelectTrigger
        size="sm"
        className={cn("w-full", props.className)}
        aria-label={props.ariaLabel}
      >
        <SelectValue>{currentLabel}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} hideIndicator value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
