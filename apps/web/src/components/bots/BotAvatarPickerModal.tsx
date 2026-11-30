import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ImagePlusIcon,
  SmileIcon,
  Trash2Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

const PRESET_AVATARS = ["🤖", "🧠", "🦉", "🦊", "🛰️", "⚡", "🔥", "🌙", "🧭", "🛡️"] as const;

const CROP_VIEW_SIZE = 240;
const CROP_EXPORT_SIZE = 256;

interface LoadedCropImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

function renderCroppedAvatarDataUrl(
  imgEl: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number,
  zoom: number,
  offsetX: number,
  offsetY: number,
): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = CROP_EXPORT_SIZE;
  canvas.height = CROP_EXPORT_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const baseScale = Math.max(CROP_VIEW_SIZE / naturalWidth, CROP_VIEW_SIZE / naturalHeight);
  const drawScale = baseScale * zoom * (CROP_EXPORT_SIZE / CROP_VIEW_SIZE);
  const drawW = naturalWidth * drawScale;
  const drawH = naturalHeight * drawScale;
  const cx = CROP_EXPORT_SIZE / 2 + offsetX * (CROP_EXPORT_SIZE / CROP_VIEW_SIZE);
  const cy = CROP_EXPORT_SIZE / 2 + offsetY * (CROP_EXPORT_SIZE / CROP_VIEW_SIZE);

  ctx.clearRect(0, 0, CROP_EXPORT_SIZE, CROP_EXPORT_SIZE);
  ctx.drawImage(imgEl, cx - drawW / 2, cy - drawH / 2, drawW, drawH);

  const webp = canvas.toDataURL("image/webp", 0.88);
  if (webp.startsWith("data:image/webp;base64,") && webp.length <= 240_000) {
    return webp;
  }
  const jpeg = canvas.toDataURL("image/jpeg", 0.86);
  return jpeg.length <= 240_000 ? jpeg : canvas.toDataURL("image/jpeg", 0.7);
}

export interface BotAvatarPickerModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly currentEmoji: string;
  readonly currentImage: string | null;
  readonly onSelectPreset: (emoji: string) => void;
  readonly onSelectImage: (dataUrl: string) => void;
  readonly onRemoveImage: () => void;
}

export function BotAvatarPickerModal({
  open,
  onOpenChange,
  currentEmoji,
  currentImage,
  onSelectPreset,
  onSelectImage,
  onRemoveImage,
}: BotAvatarPickerModalProps) {
  const gt = useGT();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cropImgRef = useRef<HTMLImageElement>(null);
  const dragOriginRef = useRef<{
    readonly pointerX: number;
    readonly pointerY: number;
    readonly startX: number;
    readonly startY: number;
  } | null>(null);

  const [mode, setMode] = useState<"choose" | "emoji" | "crop">("choose");
  const [customEmojiDraft, setCustomEmojiDraft] = useState(currentEmoji);
  const [loadedImage, setLoadedImage] = useState<LoadedCropImage | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const [cropError, setCropError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes temporary object URL on image change or unmount
  useEffect(() => {
    const src = loadedImage?.src;
    if (!src || !src.startsWith("blob:")) return;
    return () => URL.revokeObjectURL(src);
  }, [loadedImage?.src]);

  const resetAndClose = () => {
    setMode("choose");
    setLoadedImage(null);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setCropError(null);
    onOpenChange(false);
  };

  const clampOffset = (x: number, y: number, nextZoom: number, img: LoadedCropImage) => {
    const baseScale = Math.max(CROP_VIEW_SIZE / img.width, CROP_VIEW_SIZE / img.height);
    const drawnW = img.width * baseScale * nextZoom;
    const drawnH = img.height * baseScale * nextZoom;
    const maxX = Math.max(0, (drawnW - CROP_VIEW_SIZE) / 2);
    const maxY = Math.max(0, (drawnH - CROP_VIEW_SIZE) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  };

  const handleFile = (file: File | null | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setCropError(gt("Choose a PNG, JPEG, or WebP image."));
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const probe = new Image();
    probe.onload = () => {
      setLoadedImage({
        src: objectUrl,
        width: probe.naturalWidth || 256,
        height: probe.naturalHeight || 256,
      });
      setZoom(1);
      setOffset({ x: 0, y: 0 });
      setCropError(null);
      setMode("crop");
    };
    probe.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      setCropError(gt("Could not read that image."));
    };
    probe.src = objectUrl;
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: offset.x,
      startY: offset.y,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || !loadedImage) return;
    const nextX = origin.startX + (event.clientX - origin.pointerX);
    const nextY = origin.startY + (event.clientY - origin.pointerY);
    setOffset(clampOffset(nextX, nextY, zoom, loadedImage));
  };

  const handleApplyCrop = () => {
    if (!loadedImage || !cropImgRef.current) return;
    const dataUrl = renderCroppedAvatarDataUrl(
      cropImgRef.current,
      loadedImage.width,
      loadedImage.height,
      zoom,
      offset.x,
      offset.y,
    );
    if (!dataUrl) {
      setCropError(gt("Could not export cropped image."));
      return;
    }
    onSelectImage(dataUrl);
    resetAndClose();
  };

  const previewScale = loadedImage
    ? Math.max(CROP_VIEW_SIZE / loadedImage.width, CROP_VIEW_SIZE / loadedImage.height) * zoom
    : 1;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) resetAndClose();
        else onOpenChange(true);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {mode === "crop" ? (
              <T>Edit Image</T>
            ) : mode === "emoji" ? (
              <T>Choose Emoji</T>
            ) : (
              <T>Select an Image</T>
            )}
          </DialogTitle>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(event) => {
                handleFile(event.currentTarget.files?.[0]);
                event.currentTarget.value = "";
              }}
            />

            {mode === "crop" && loadedImage ? (
              <div className="flex flex-col items-center gap-4">
                <div
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={() => {
                    dragOriginRef.current = null;
                  }}
                  style={{ width: CROP_VIEW_SIZE, height: CROP_VIEW_SIZE }}
                  className="relative cursor-grab touch-none overflow-hidden rounded-xl border border-border bg-background/95 active:cursor-grabbing"
                >
                  <img
                    ref={cropImgRef}
                    src={loadedImage.src}
                    alt=""
                    draggable={false}
                    style={{
                      width: loadedImage.width * previewScale,
                      height: loadedImage.height * previewScale,
                      left: CROP_VIEW_SIZE / 2 + offset.x,
                      top: CROP_VIEW_SIZE / 2 + offset.y,
                    }}
                    className="pointer-events-none absolute max-w-none -translate-x-1/2 -translate-y-1/2 select-none"
                  />
                  {/* Circular avatar crop guide */}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-foreground/85"
                    style={{ boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.55)" }}
                  />
                </div>

                <div className="flex w-full max-w-xs items-center gap-2">
                  <ZoomOutIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type="range"
                    min={1}
                    max={3}
                    step={0.02}
                    aria-label={gt("Zoom")}
                    value={zoom}
                    onChange={(event) => {
                      const nextZoom = Number(event.currentTarget.value);
                      setZoom(nextZoom);
                      setOffset((prev) => clampOffset(prev.x, prev.y, nextZoom, loadedImage));
                    }}
                    className="flex-1 cursor-pointer accent-primary"
                  />
                  <ZoomInIcon className="size-3.5 shrink-0 text-muted-foreground" />
                </div>

                {cropError ? <p className="text-xs text-destructive">{cropError}</p> : null}
              </div>
            ) : mode === "emoji" ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Input
                    value={customEmojiDraft}
                    onChange={(event) => setCustomEmojiDraft(event.currentTarget.value)}
                    placeholder="🤖"
                    maxLength={16}
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const trimmed = customEmojiDraft.trim();
                      if (!trimmed) return;
                      onSelectPreset(trimmed);
                      resetAndClose();
                    }}
                  >
                    <T>Apply</T>
                  </Button>
                </div>
                <div className="grid grid-cols-5 gap-2">
                  {PRESET_AVATARS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={gt("Avatar {emoji}", { emoji })}
                      onClick={() => {
                        onSelectPreset(emoji);
                        resetAndClose();
                      }}
                      className="flex h-12 items-center justify-center rounded-xl border border-border/70 bg-muted/40 text-2xl transition-colors hover:bg-accent"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {/* Discord-style two action tiles */}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      handleFile(event.dataTransfer.files?.[0]);
                    }}
                    className="flex h-32 flex-col items-center justify-center gap-2 rounded-xl border border-border/80 bg-muted/40 p-4 text-center transition-colors hover:border-foreground/30 hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                  >
                    <ImagePlusIcon className="size-7 text-foreground/85" />
                    <span className="text-xs font-semibold text-foreground">
                      <T>Upload Image</T>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomEmojiDraft(currentEmoji);
                      setMode("emoji");
                    }}
                    className="flex h-32 flex-col items-center justify-center gap-2 rounded-xl border border-border/80 bg-muted/40 p-4 text-center transition-colors hover:border-foreground/30 hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                  >
                    <SmileIcon className="size-7 text-foreground/85" />
                    <span className="text-xs font-semibold text-foreground">
                      <T>Choose Emoji</T>
                    </span>
                  </button>
                </div>

                {cropError ? <p className="text-xs text-destructive">{cropError}</p> : null}

                {/* Presets collection (replacing Discord's "Recent Avatars" row) */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-foreground">
                      <T>Presets</T>
                    </p>
                    {currentImage ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        onClick={() => {
                          onRemoveImage();
                          resetAndClose();
                        }}
                      >
                        <Trash2Icon className="mr-1 size-3" />
                        <T>Remove image</T>
                      </Button>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-5 gap-2.5">
                    {PRESET_AVATARS.map((emoji) => {
                      const active = !currentImage && currentEmoji === emoji;
                      return (
                        <button
                          key={emoji}
                          type="button"
                          aria-label={gt("Avatar {emoji}", { emoji })}
                          onClick={() => {
                            onSelectPreset(emoji);
                            resetAndClose();
                          }}
                          className={cn(
                            "flex size-12 items-center justify-center justify-self-center rounded-full border-2 text-xl transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                            active ? "border-primary bg-accent" : "border-border/60 bg-muted/50",
                          )}
                        >
                          {emoji}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        </DialogPanel>

        {mode === "crop" ? (
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setMode("choose");
                setLoadedImage(null);
              }}
            >
              <ArrowLeftIcon className="mr-1 size-3.5" />
              <T>Back</T>
            </Button>
            <Button type="button" size="sm" onClick={handleApplyCrop}>
              <T>Apply</T>
            </Button>
          </DialogFooter>
        ) : mode === "emoji" ? (
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" onClick={() => setMode("choose")}>
              <ArrowLeftIcon className="mr-1 size-3.5" />
              <T>Back</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
