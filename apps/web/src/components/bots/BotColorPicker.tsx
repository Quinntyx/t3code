import type { BotAccentColor } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PipetteIcon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { hexToHsv, hsvToHex, type HsvColor } from "../../lib/color";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { resolveBotAccentHex } from "./bots.logic";

const WHEEL_SIZE = 168;
const WHEEL_RADIUS = WHEEL_SIZE / 2;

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

function drawColorWheel(canvas: HTMLCanvasElement, value: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(WHEEL_SIZE, WHEEL_SIZE);
  const data = img.data;
  for (let y = 0; y < WHEEL_SIZE; y += 1) {
    for (let x = 0; x < WHEEL_SIZE; x += 1) {
      const dx = x - WHEEL_RADIUS;
      const dy = y - WHEEL_RADIUS;
      const dist = Math.hypot(dx, dy);
      const idx = (y * WHEEL_SIZE + x) * 4;
      if (dist > WHEEL_RADIUS) {
        data[idx + 3] = 0;
        continue;
      }
      const sat = Math.min(1, dist / WHEEL_RADIUS);
      const angleDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
      const chroma = value * sat;
      const second = chroma * (1 - Math.abs(((angleDeg / 60) % 2) - 1));
      const match = value - chroma;
      let r = 0;
      let g = 0;
      let b = 0;
      if (angleDeg < 60) [r, g, b] = [chroma, second, 0];
      else if (angleDeg < 120) [r, g, b] = [second, chroma, 0];
      else if (angleDeg < 180) [r, g, b] = [0, chroma, second];
      else if (angleDeg < 240) [r, g, b] = [0, second, chroma];
      else if (angleDeg < 300) [r, g, b] = [second, 0, chroma];
      else [r, g, b] = [chroma, 0, second];
      data[idx] = Math.round((r + match) * 255);
      data[idx + 1] = Math.round((g + match) * 255);
      data[idx + 2] = Math.round((b + match) * 255);
      data[idx + 3] = dist > WHEEL_RADIUS - 1 ? Math.round((WHEEL_RADIUS - dist) * 255) : 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function BotColorWheelPanel({
  hexValue,
  onChange,
}: {
  readonly hexValue: string;
  readonly onChange: (hex: string) => void;
}) {
  const gt = useGT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(hexValue));
  const [hexDraft, setHexDraft] = useState(hexValue);
  const [syncedHex, setSyncedHex] = useState(hexValue);
  const currentHex = hsvToHex(hsv.h, hsv.s, hsv.v);

  if (syncedHex !== hexValue) {
    setSyncedHex(hexValue);
    if (currentHex !== hexValue.toLowerCase()) {
      setHsv(hexToHsv(hexValue));
      setHexDraft(hexValue);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws HSV color wheel pixels into canvas whenever brightness value changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawColorWheel(canvas, hsv.v);
  }, [hsv.v]);

  const commitHsv = (next: HsvColor) => {
    setHsv(next);
    const nextHex = hsvToHex(next.h, next.s, next.v);
    setHexDraft(nextHex);
    onChange(nextHex);
  };

  const pickFromWheelEvent = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    const radius = rect.width / 2;
    const dist = Math.min(radius, Math.hypot(dx, dy));
    const sat = dist / radius;
    const hue = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    commitHsv({ h: hue, s: sat, v: hsv.v });
  };

  const rad = (hsv.h * Math.PI) / 180;
  const thumbX = WHEEL_RADIUS + Math.cos(rad) * hsv.s * (WHEEL_RADIUS - 2);
  const thumbY = WHEEL_RADIUS + Math.sin(rad) * hsv.s * (WHEEL_RADIUS - 2);
  const fullBrightnessHex = hsvToHex(hsv.h, hsv.s, 1);

  return (
    <div className="w-56 space-y-3 p-3">
      <div className="flex flex-col items-center gap-2.5">
        <div
          role="slider"
          aria-label={gt("Color wheel")}
          aria-valuetext={currentHex}
          tabIndex={0}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            pickFromWheelEvent(event);
          }}
          onPointerMove={(event) => {
            if ((event.buttons & 1) === 0) return;
            pickFromWheelEvent(event);
          }}
          style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
          className="relative cursor-crosshair touch-none select-none rounded-full shadow-inner"
        >
          <canvas
            ref={canvasRef}
            width={WHEEL_SIZE}
            height={WHEEL_SIZE}
            className="block size-full rounded-full"
          />
          <span
            aria-hidden="true"
            style={{
              left: thumbX,
              top: thumbY,
              backgroundColor: currentHex,
            }}
            className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-foreground shadow-md"
          />
        </div>

        {/* Brightness slider */}
        <label className="flex w-full items-center gap-2">
          <span className="text-3xs font-medium text-muted-foreground">
            <T>Light</T>
          </span>
          <input
            type="range"
            min={0.12}
            max={1}
            step={0.01}
            aria-label={gt("Brightness")}
            value={hsv.v}
            onChange={(event) => commitHsv({ ...hsv, v: Number(event.currentTarget.value) })}
            style={{
              background: `linear-gradient(90deg, #18181b 0%, ${fullBrightnessHex} 100%)`,
            }}
            className="h-2.5 flex-1 cursor-pointer appearance-none rounded-full accent-foreground"
          />
        </label>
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
 * Compact single-swatch color button that opens an interactive circular HSV color wheel popover.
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
        <BotColorWheelPanel hexValue={hex} onChange={onChange} />
      </PopoverPopup>
    </Popover>
  );
}
