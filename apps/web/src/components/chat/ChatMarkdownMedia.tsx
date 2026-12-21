import { mediaFileReference, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import {
  CHAT_IMAGE_PREVIEW_MAX_WIDTH,
  isSignedAssetUrl,
  withImagePreviewWidth,
} from "@t3tools/client-runtime/state/assets";
import type {
  AssetResource,
  EnvironmentId,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import {
  createContext,
  memo,
  use,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { cacheLoadedAsset, createAssetCacheKey } from "../../assets/assetBytesCache";
import { useAssetUrlRefresh, useAssetUrlState } from "../../assets/assetUrls";
import { useCachedAssetSrc } from "../../assets/useCachedAssetSrc";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { MediaActions, type MediaActionSource } from "../media/MediaActions";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ModelViewer } from "./ModelViewer";
import { markdownImageGallery, markdownImageItems } from "./markdownImageGallery";

const CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME = "max-w-[min(100%,30rem)]";
const CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME = cn(
  "max-h-[30rem]",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
);
const CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME = "inline-block!";
const CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME = "rounded-lg border border-border/40";
const CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME = cn(
  "h-auto w-auto object-contain",
  CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
);

export function markdownImageCopy(alt: string, src: string, title: string | undefined): string {
  const escapedAlt = alt.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const titleSuffix =
    title === undefined ? "" : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `![${escapedAlt}](${markdownDestination(src)}${titleSuffix})`;
}

// Raw HTML sources keep spaces and parentheses that a bare Markdown destination cannot hold.
function markdownDestination(src: string): string {
  if (!/[\s<>()]/.test(src)) return src;
  const escaped = src
    .replaceAll("\\", "\\\\")
    .replaceAll("<", "\\<")
    .replaceAll(">", "\\>")
    .replaceAll("\n", "%0A")
    .replaceAll("\r", "%0D");
  return `<${escaped}>`;
}

function parseImageDimension(value: string | number | undefined): number {
  return Number(typeof value === "string" ? value.trim().replace(/px$/i, "") : value);
}

/**
 * `maxHeightRem` folds a height cap into the width bound: `max-height` alone
 * would not feed back through `aspect-ratio` once `width` is definite, so a
 * tall image would keep a box wider than the picture it draws.
 */
export function authoredImageSizeStyle(
  width: string | number | undefined,
  height: string | number | undefined,
  maxHeightRem = 30,
): CSSProperties | undefined {
  const parsedWidth = parseImageDimension(width);
  const parsedHeight = parseImageDimension(height);
  const hasWidth = Number.isFinite(parsedWidth) && parsedWidth > 0;
  const hasHeight = Number.isFinite(parsedHeight) && parsedHeight > 0;
  if (hasWidth && hasHeight) {
    return {
      width: parsedWidth,
      height: "auto",
      aspectRatio: `${parsedWidth} / ${parsedHeight}`,
      maxWidth: `min(100%, 30rem, ${(maxHeightRem * parsedWidth) / parsedHeight}rem)`,
    };
  }
  if (hasWidth) return { maxWidth: `min(100%, 30rem, ${parsedWidth}px)` };
  if (hasHeight) return { maxHeight: `min(30rem, ${parsedHeight}px)` };
  return undefined;
}

const CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME = cn(
  CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);
export const MarkdownLinkContext = createContext(false);
/** The thread's workspace mutation id, so a host image the agent rewrites gets a fresh URL. */
export const WorkspaceMutationIdContext = createContext<string | null | undefined>(undefined);

function expandableMarkdownImageProps(
  onImageExpand: ((preview: ExpandedImagePreview) => void) | undefined,
  alt: string,
  resolve: MessageResolver,
) {
  if (!onImageExpand) return {};
  const previewName = alt.trim();
  const expand = (event: ReactMouseEvent | ReactKeyboardEvent) => {
    if (event.currentTarget.closest("a")) return;
    event.preventDefault();
    event.stopPropagation();
    const item = markdownImageItems.get(event.currentTarget);
    if (item) onImageExpand(markdownImageGallery(event.currentTarget, item));
  };
  return {
    role: "button" as const,
    tabIndex: 0,
    "aria-label": previewName
      ? resolve(msg("Preview {name}", { name: previewName }))
      : resolve(msg("Preview image")),
    onClick: expand,
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") expand(event);
    },
  };
}

function ChatMarkdownMediaUnavailableLabel(props: {
  readonly alt: string;
  readonly kind?: "image" | "video" | "audio" | "model" | undefined;
  readonly detail?: string | undefined;
}) {
  const gt = useGT();
  const label =
    props.kind === "audio"
      ? gt("Audio unavailable")
      : props.kind === "video"
        ? gt("Video unavailable")
        : props.kind === "model"
          ? gt("3D model unavailable")
          : gt("Image unavailable");
  return (
    <span data-thread-find-ignore className="inline-flex items-center gap-1.5">
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      {[label, props.alt, props.detail].filter(Boolean).join(" · ")}
    </span>
  );
}

export function ChatMarkdownImageFallback(props: {
  readonly alt: string;
  readonly copyMarkdown?: string | undefined;
  readonly kind?: "image" | "video" | "audio" | "model";
  readonly actionsSource?: MediaActionSource | undefined;
  readonly detail?: string | undefined;
}) {
  const content = (
    <span
      data-markdown-copy={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        "rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground",
      )}
    >
      <ChatMarkdownMediaUnavailableLabel alt={props.alt} kind={props.kind} detail={props.detail} />
    </span>
  );
  return props.actionsSource ? (
    <MediaActions source={props.actionsSource}>{content}</MediaActions>
  ) : (
    content
  );
}

const CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME = cn(
  "aspect-video w-full overflow-hidden bg-muted/60",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);

/**
 * Callers key this on the file's identity, not its URL: a re-signed URL for
 * the same file keeps the decoded image on screen while the new bytes arrive,
 * and a different file starts from the slot again.
 */
export function ChatMarkdownImage(props: {
  readonly src: string | null;
  readonly expandedSrc?: string | null | undefined;
  readonly crossOrigin?: ComponentProps<"img">["crossOrigin"];
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly standalone: boolean;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly actionsSource: MediaActionSource;
  readonly originalUrl?: string | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly onSourceLoad?: ((src: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = props.src ?? loadedSrc;
  const failed = props.sourceFailed === true || (src !== null && failedSrc === src);
  const settled = src !== null && !failed && (!props.standalone || loadedSrc !== null);
  // Cached images are complete before `onLoad` can fire.
  const markLoadedIfComplete = (image: HTMLImageElement | null) => {
    if (!image) return;
    if (image.complete && image.naturalWidth > 0) setLoadedSrc(image.currentSrc || image.src);
    markdownImageItems.set(image, {
      src: props.expandedSrc ?? src,
      name: props.alt.trim() || "image",
      actionsSource: props.actionsSource,
      ...(props.originalUrl ? { originalUrl: props.originalUrl } : {}),
    });
  };
  const imageEvents = (loadingSrc: string) => ({
    onLoad: () => {
      setLoadedSrc(loadingSrc);
      setFailedSrc(null);
      props.onSourceLoad?.(loadingSrc);
    },
    onError: () => {
      setFailedSrc(loadingSrc);
      setLoadedSrc(null);
    },
  });

  if (settled) {
    return (
      <MediaActions source={props.actionsSource}>
        <img
          {...props.imageProps}
          ref={markLoadedIfComplete}
          src={src}
          crossOrigin={props.crossOrigin}
          alt={props.alt}
          data-markdown-copy={props.copyMarkdown}
          decoding="async"
          loading="lazy"
          draggable={false}
          className={cn(
            CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME,
            props.className,
            props.onImageExpand && "cursor-zoom-in",
          )}
          style={props.style}
          {...expandableMarkdownImageProps(props.onImageExpand, props.alt, m)}
          {...imageEvents(src)}
        />
      </MediaActions>
    );
  }
  if (!props.standalone) {
    return failed ? (
      <ChatMarkdownImageFallback
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        actionsSource={props.actionsSource}
        detail={props.unavailableDetail}
      />
    ) : (
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        role="status"
        aria-label={gt("Loading image")}
        className={CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME}
      />
    );
  }
  return (
    <MediaActions source={props.actionsSource}>
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        className={cn(
          CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
          CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME,
          "relative",
          !failed && "motion-safe:animate-skeleton",
        )}
        style={props.style}
        {...(failed
          ? { role: "alert" as const }
          : { role: "status" as const, "aria-label": gt("Loading image") })}
      >
        {failed ? (
          <span className="flex size-full items-center justify-center p-2 text-center text-xs text-muted-foreground">
            <ChatMarkdownMediaUnavailableLabel alt={props.alt} detail={props.unavailableDetail} />
          </span>
        ) : src !== null ? (
          <img
            ref={markLoadedIfComplete}
            src={src}
            crossOrigin={props.crossOrigin}
            alt={props.alt}
            decoding="async"
            loading="lazy"
            draggable={false}
            className="invisible absolute inset-0 size-full"
            {...imageEvents(src)}
          />
        ) : null}
      </span>
    </MediaActions>
  );
}

export function ChatMarkdownVideo(props: {
  readonly src: string | null;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly mediaIdentity?: string | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
}) {
  return (
    <MediaVideoPlayer
      key={props.mediaIdentity ?? props.copyMarkdown ?? props.src}
      src={props.src}
      sourceFailed={props.sourceFailed}
      unavailableDetail={props.unavailableDetail}
      label={props.alt}
      originalUrl={props.originalUrl}
      style={props.style}
      copyMarkdown={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
        "w-full",
      )}
      videoClassName={cn(
        CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
      )}
      onRetry={props.onRetry}
      actionsSource={props.actionsSource}
    />
  );
}

export function ChatMarkdownModel(props: {
  readonly src: string | null;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly actionsSource: MediaActionSource;
  readonly cacheKey?: string | undefined;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
}) {
  return (
    <span
      data-markdown-copy={props.copyMarkdown}
      className={CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME}
      style={props.style}
    >
      <MediaActions source={props.actionsSource}>
        {props.src === null || props.sourceFailed === true ? (
          <ChatMarkdownImageFallback
            alt={props.alt}
            kind="model"
            detail={props.unavailableDetail}
          />
        ) : (
          <ModelViewer
            key={props.src}
            src={props.src}
            name={props.alt || "model"}
            cacheKey={props.cacheKey}
            onRetry={props.onRetry}
          />
        )}
      </MediaActions>
    </span>
  );
}

type ChatMarkdownAssetResource = Extract<
  AssetResource,
  {
    readonly _tag:
      | "attachment"
      | "workspace-file"
      | "media-file"
      | typeof SOURCE_CONTROL_MEDIA_ASSET
      | "tool-output-image";
  }
>;

export function assetMediaActionsSource(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: ChatMarkdownAssetResource;
  readonly kind: "image" | "video" | "model";
  readonly name: string;
  readonly src: string | null;
  readonly cacheKey?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly downloadable?: boolean | undefined;
}): MediaActionSource {
  const { environmentId, resource } = input;
  const path =
    resource._tag === "media-file"
      ? resource.path
      : resource._tag === "workspace-file" && input.workspaceRoot
        ? `${input.workspaceRoot.replace(/[\\/]+$/, "")}/${resource.path}`
        : undefined;
  const reference = path
    ? mediaFileReference(path, input.workspaceRoot)
    : input.originalUrl
      ? mediaUrlReference(input.originalUrl)
      : undefined;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;
  return {
    kind: input.kind,
    name: input.name,
    src: input.src,
    ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}),
    ...(input.downloadable === false ? {} : { asset: { environmentId, resource } }),
    ...(reference ? { reference } : {}),
    ...(relativePath && (resource._tag === "media-file" || resource._tag === "workspace-file")
      ? {
          onOpenFile: () =>
            useRightPanelStore
              .getState()
              .openFile({ environmentId, threadId: resource.threadId }, relativePath),
        }
      : {}),
  };
}

export const ChatMarkdownAssetImage = memo(function ChatMarkdownAssetImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: ChatMarkdownAssetResource;
  readonly kind?: "image" | "video" | "model";
  readonly threadId?: ThreadId | null | undefined;
  readonly alt: string;
  readonly copyMarkdown?: string;
  readonly srcFragment?: string;
  readonly standalone?: boolean | undefined;
  readonly maxHeightRem?: number | undefined;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly originalUrl?: string | undefined;
  readonly framed?: boolean | undefined;
  readonly fallbackSrc?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly workspaceMutationId?: string | null | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const gt = useGT();
  const resource = props.resource;
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const workspaceMutationId = props.workspaceMutationId ?? threadWorkspaceMutationId;
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    workspaceMutationId !== undefined &&
      props.kind !== "video" &&
      (resource._tag === "media-file" || resource._tag === "workspace-file")
      ? workspaceMutationId
      : undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const fallbackSrc = assetUrl._tag === "Failure" ? props.fallbackSrc : undefined;
  const missingFileAccess =
    assetUrl._tag === "Failure" &&
    assetUrl.reason === "missing-file-access" &&
    fallbackSrc === undefined;
  const unavailableDetail = missingFileAccess
    ? gt("This connection cannot read host files. Pair again with a new link to view it.")
    : undefined;
  const src =
    assetUrl._tag === "Success"
      ? assetUrl.url + (props.srcFragment ?? "")
      : fallbackSrc === undefined
        ? null
        : fallbackSrc + (props.srcFragment ?? "");
  const knownSize = assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined;
  const modelCacheKey =
    props.kind === "model" && assetUrl._tag === "Success"
      ? createAssetCacheKey({
          environmentId: props.environmentId,
          threadId: props.threadId,
          resource: props.resource,
          revision:
            assetUrl.fileRevision ?? (props.resource._tag === "attachment" ? null : assetUrl.url),
        })
      : undefined;
  // Only thread-owned bytes with a stable revision: settling the thread evicts them.
  const imageThreadId = "threadId" in resource ? resource.threadId : props.threadId;
  const imageRevision =
    resource._tag === "attachment" || resource._tag === "tool-output-image"
      ? null
      : assetUrl._tag === "Success"
        ? assetUrl.fileRevision
        : undefined;
  const fullAssetUrl = assetUrl._tag === "Success" ? assetUrl.url : null;
  const previewAssetUrl =
    (props.kind ?? "image") === "image" && fallbackSrc === undefined && fullAssetUrl !== null
      ? withImagePreviewWidth(fullAssetUrl, CHAT_IMAGE_PREVIEW_MAX_WIDTH)
      : fullAssetUrl;
  const isResizedPreview = previewAssetUrl !== null && previewAssetUrl !== fullAssetUrl;
  const fullImageCacheKey =
    (props.kind ?? "image") === "image" &&
    fallbackSrc === undefined &&
    imageThreadId != null &&
    imageRevision !== undefined
      ? createAssetCacheKey({
          environmentId: props.environmentId,
          threadId: imageThreadId,
          resource,
          revision: imageRevision,
        })
      : undefined;
  const imageCacheKey =
    fullImageCacheKey === undefined
      ? undefined
      : isResizedPreview
        ? createAssetCacheKey({
            environmentId: props.environmentId,
            threadId: imageThreadId,
            resource,
            revision: `${imageRevision ?? ""}@w=${CHAT_IMAGE_PREVIEW_MAX_WIDTH}`,
          })
        : fullImageCacheKey;
  // Bytes are keyed without the fragment; each consumer keeps its own (an SVG view).
  const cachedImageSrc = useCachedAssetSrc(imageCacheKey, previewAssetUrl);
  const imageSrc =
    imageCacheKey === undefined
      ? previewAssetUrl === null
        ? src
        : previewAssetUrl + (props.srcFragment ?? "")
      : cachedImageSrc === null
        ? null
        : cachedImageSrc + (props.srcFragment ?? "");
  const maxHeightRem = props.maxHeightRem ?? 30;
  const style =
    props.style ??
    (knownSize
      ? authoredImageSizeStyle(knownSize.width, knownSize.height, maxHeightRem)
      : maxHeightRem !== 30
        ? { maxHeight: `${maxHeightRem}rem` }
        : undefined);
  const actionsSource = assetMediaActionsSource({
    environmentId: props.environmentId,
    resource,
    kind: props.kind ?? "image",
    name: props.alt || (props.kind ?? "image"),
    src,
    cacheKey: fullImageCacheKey,
    workspaceRoot: props.workspaceRoot,
    originalUrl: props.originalUrl,
    downloadable: fallbackSrc === undefined,
  });

  if (props.kind === "model") {
    return (
      <ChatMarkdownModel
        key={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
        src={src}
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        actionsSource={actionsSource}
        cacheKey={modelCacheKey}
        sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined}
        unavailableDetail={unavailableDetail}
        // Re-signing cannot grant the file access this connection lacks.
        onRetry={missingFileAccess ? undefined : refreshAssetUrl}
      />
    );
  }

  if (props.kind === "video") {
    return (
      <ChatMarkdownVideo
        src={src}
        sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined}
        unavailableDetail={unavailableDetail}
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        originalUrl={props.originalUrl}
        style={props.style}
        mediaIdentity={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
        // Re-signing cannot grant the file access this connection lacks.
        onRetry={missingFileAccess ? undefined : refreshAssetUrl}
        actionsSource={actionsSource}
      />
    );
  }

  return (
    <ChatMarkdownImage
      key={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
      src={imageSrc}
      expandedSrc={src}
      crossOrigin={isSignedAssetUrl(imageSrc) ? "anonymous" : undefined}
      sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined && imageSrc === null}
      unavailableDetail={unavailableDetail}
      alt={props.alt}
      copyMarkdown={props.copyMarkdown}
      standalone={props.standalone ?? true}
      className={cn(
        props.framed === false ? undefined : CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME,
        props.className,
      )}
      style={style}
      imageProps={props.imageProps}
      actionsSource={actionsSource}
      originalUrl={props.originalUrl}
      onImageExpand={props.onImageExpand}
      onSourceLoad={
        imageCacheKey === undefined
          ? undefined
          : (loadedSrc) => cacheLoadedAsset(imageCacheKey, loadedSrc)
      }
    />
  );
});
