import { InfoIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function BotInfoTooltip({
  text,
  ariaLabel,
}: {
  readonly text: string;
  readonly ariaLabel?: string | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel ?? text}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            <InfoIcon className="size-3" />
          </button>
        }
      />
      <TooltipPopup side="top" className="max-w-64">
        {text}
      </TooltipPopup>
    </Tooltip>
  );
}
