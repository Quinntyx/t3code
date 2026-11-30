import type { BotAccentColor } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PipetteIcon } from "lucide-react";
import { useState, type PointerEvent } from "react";

import { hexToHsv, hsvToHex, type HsvColor } from "../../lib/color";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { resolveBotAccentHex } from "./bots.logic";

const QUICK_SWATCHES = [
  "#0ea5e9",
  "#3b82f6",
  "#6366f1",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#10b981",
  "#14b8a6",
] as const;

const HUE_GRADIENT =
  "linear-gradient(to right, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%)";

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function BotHsvPickerPanel({
  hexValue,
  onChange,
}: {
  readonly hexValue: string;
  readonly onChange: (hex: string) => void;
}) {
  const gt = useGT();
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(hexValue));
  const [hexDraft, setHexDraft] = useState(hexValue);
  const [syncedHex, setSyncedHex] = useState(hexValue);
  const [focusedAxis, setFocusedAxis] = useState<"h" | "s" | "v" | null>(null);
  const currentHex = hsvToHex(hsv.h, hsv.s, hsv.v);

  if (syncedHex !== hexValue) {
    setSyncedHex(hexValue);
    if (currentHex !== hexValue.toLowerCase()) {
      setHsv(hexToHsv(hexValue));
      setHexDraft(hexValue);
    }
  }

  const commitHsv = (next: HsvColor) => {
    setHsv(next);
    const nextHex = hsvToHex(next.h, next.s, next.v);
    setHexDraft(nextHex);
    onChange(nextHex);
  };

  const pickSvFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const s = clamp01((event.clientX - rect.left) / rect.width);
    const v = clamp01(1 - (event.clientY - rect.top) / rect.height);
    commitHsv({ h: hsv.h, s, v });
  };

  const pureHueHex = hsvToHex(hsv.h, 1, 1);

  return (
    <div className="w-60 space-y-2.5 p-3">
      {/* 2D Saturation x Value plane for pointer use, paired with separate accessible sliders */}
      <div className="group/sv relative">
        <div
          aria-hidden="true"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            pickSvFromPointer(event);
          }}
          onPointerMove={(event) => {
            if ((event.buttons & 1) === 0) return;
            pickSvFromPointer(event);
          }}
          style={{ backgroundColor: pureHueHex }}
          className="relative h-36 w-full cursor-crosshair touch-none select-none overflow-hidden rounded-lg border border-border/60 shadow-inner group-focus-within/sv:ring-2 group-focus-within/sv:ring-ring group-focus-within/sv:ring-inset"
        >
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: "linear-gradient(to right, #ffffff, transparent)" }}
          />
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: "linear-gradient(to top, #000000, transparent)" }}
          />
          <span
            style={{
              left: `${hsv.s * 100}%`,
              top: `${(1 - hsv.v) * 100}%`,
              backgroundColor: currentHex,
            }}
            className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-foreground shadow-md ring-1 ring-background"
          />
        </div>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          aria-label={gt("Saturation")}
          value={Math.round(hsv.s * 100)}
          onFocus={() => setFocusedAxis("s")}
          onBlur={() => setFocusedAxis((prev) => (prev === "s" ? null : prev))}
          onChange={(event) =>
            commitHsv({ ...hsv, s: clamp01(Number(event.currentTarget.value) / 100) })
          }
          className="sr-only"
        />
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          aria-label={gt("Brightness")}
          value={Math.round(hsv.v * 100)}
          onFocus={() => setFocusedAxis("v")}
          onBlur={() => setFocusedAxis((prev) => (prev === "v" ? null : prev))}
          onChange={(event) =>
            commitHsv({ ...hsv, v: clamp01(Number(event.currentTarget.value) / 100) })
          }
          className="sr-only"
        />
      </div>

      {/* Horizontal Hue slider */}
      <div className="space-y-1">
        <input
          type="range"
          min={0}
          max={359}
          step={1}
          aria-label={gt("Hue")}
          value={Math.round(hsv.h)}
          onFocus={() => setFocusedAxis("h")}
          onBlur={() => setFocusedAxis((prev) => (prev === "h" ? null : prev))}
          onChange={(event) => commitHsv({ ...hsv, h: Number(event.currentTarget.value) })}
          style={{ background: HUE_GRADIENT }}
          className="h-3 w-full cursor-pointer appearance-none rounded-full border border-border/50 accent-white"
        />
        <div className="flex items-center justify-between font-mono text-3xs text-muted-foreground tabular-nums">
          <span
            className={cn(
              "rounded px-1 transition-colors",
              focusedAxis === "h" &&
                "bg-primary/15 font-semibold text-foreground ring-1 ring-ring ring-inset",
            )}
          >
            H {Math.round(hsv.h)}°
          </span>
          <span
            className={cn(
              "rounded px-1 transition-colors",
              focusedAxis === "s" &&
                "bg-primary/15 font-semibold text-foreground ring-1 ring-ring ring-inset",
            )}
          >
            S {Math.round(hsv.s * 100)}%
          </span>
          <span
            className={cn(
              "rounded px-1 transition-colors",
              focusedAxis === "v" &&
                "bg-primary/15 font-semibold text-foreground ring-1 ring-ring ring-inset",
            )}
          >
            V {Math.round(hsv.v * 100)}%
          </span>
        </div>
      </div>

      {/* HEX input */}
      <div className="flex items-center gap-2 rounded-lg border border-input bg-background px-2">
        <span
          aria-hidden="true"
          className="size-3.5 shrink-0 rounded-full border border-border/60"
          style={{ backgroundColor: currentHex }}
        />
        <input
          aria-label={gt("Hex color")}
          value={hexDraft}
          spellCheck={false}
          onChange={(event) => {
            const raw = event.currentTarget.value;
            setHexDraft(raw);
            if (/^#[0-9a-f]{6}$/i.test(raw)) {
              const lower = raw.toLowerCase();
              setHsv(hexToHsv(lower));
              onChange(lower);
            }
          }}
          onBlur={() => setHexDraft(currentHex)}
          className="h-7 min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none"
        />
      </div>

      {/* Compact quick swatches */}
      <div className="grid grid-cols-10 gap-1">
        {QUICK_SWATCHES.map((swatch) => (
          <button
            key={swatch}
            type="button"
            aria-label={swatch}
            onClick={() => {
              setHsv(hexToHsv(swatch));
              setHexDraft(swatch);
              onChange(swatch);
            }}
            className={cn(
              "size-4 rounded-full border transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
              currentHex === swatch
                ? "border-foreground ring-1 ring-foreground"
                : "border-border/50",
            )}
            style={{ backgroundColor: swatch }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * Compact single-swatch color button that opens an interactive HSV (Saturation/Value + Hue) popover.
 */
export function BotColorPicker({
  value,
  onChange,
  disabled,
}: {
  readonly value: BotAccentColor;
  readonly onChange: (value: BotAccentColor) => void;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const hex = resolveBotAccentHex(value);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={gt("Theme color {color}", { color: hex })}
            className="inline-flex h-8 items-center gap-2 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:opacity-50"
          >
            <span
              aria-hidden="true"
              className="size-4 shrink-0 rounded-full border border-border/60 shadow-2xs"
              style={{ backgroundColor: hex }}
            />
            <span className="font-mono text-2xs uppercase text-muted-foreground">{hex}</span>
            <PipetteIcon className="size-3 text-muted-foreground/75" />
          </button>
        }
      />
      <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
        <BotHsvPickerPanel hexValue={hex} onChange={onChange} />
      </PopoverPopup>
    </Popover>
  );
}
