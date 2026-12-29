import type { McpServerRuntimeState } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function McpServerStatus({
  phase,
  state,
  environment,
  detail = false,
}: {
  readonly phase: McpServerRuntimeState["phase"] | "waiting" | "off";
  readonly state: McpServerRuntimeState | undefined;
  readonly environment?: string | undefined;
  readonly detail?: boolean;
}) {
  const gt = useGT();
  const error = phase === "off" ? undefined : state?.error;
  const [variant, label] = (
    {
      running: ["success", gt("Running")],
      error: ["error", gt("Error")],
      "needs-sign-in": ["warning", gt("Needs sign-in")],
      starting: ["info", gt("Starting")],
      stopped: ["outline", detail ? gt("Stopped") : gt("Off")],
      waiting: [state?.phase === "stopped" ? "outline" : "warning", gt("Needs settings")],
      off: ["outline", gt("Off")],
    } as const
  )[phase];
  const badge = (
    <Badge size="sm" variant={variant}>
      {environment === undefined ? label : `${environment} · ${label}`}
    </Badge>
  );
  if (detail)
    return (
      <span className="flex flex-wrap items-center gap-2">
        {badge}
        {error === undefined ? null : <span>{error}</span>}
      </span>
    );
  if (error === undefined) return badge;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{badge}</TooltipTrigger>
      <TooltipPopup>{error}</TooltipPopup>
    </Tooltip>
  );
}
