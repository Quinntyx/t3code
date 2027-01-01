import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../components/ui/Dialog";
import type { MediaActionsSource } from "../lib/mediaActionsSource";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT } from "gt-react-native";
import { m } from "../i18n/messages";
import {
  formatFilePathForClipboard,
  type MediaActionId,
} from "@t3tools/client-runtime/media-actions";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";

import { useRefreshAssetUrl } from "./assets";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
  downloadAttachmentToDevice,
  shareLocalAttachment,
} from "../lib/attachmentDownload";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { loadLocalAttachmentPreview } from "../lib/localAttachmentPreview";
import {
  canSaveFileToDownloads,
  canSaveImageToLibrary,
  saveImageToLibrary,
} from "../lib/saveToDevice";

function allowsHostMedia(session: SessionGrantInput | null) {
  return session === null || sessionGrantsScope(session, AuthFilesystemReadScope);
}

function canReadHostMedia(environmentId: EnvironmentId | null): boolean {
  if (environmentId === null) return true;
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return result._tag !== "Failure" && allowsHostMedia(AsyncResult.getOrElse(result, () => null));
}

type MediaTask = "share" | "save-image" | "download";

const MEDIA_TASK_FAILURE_TITLES = {
  share: msg("Could not share file"),
  "save-image": msg("Could not save image"),
  download: msg("Could not download file"),
} satisfies Record<MediaTask, ReturnType<typeof msg>>;

export function useMediaActions(
  source: MediaActionsSource | undefined,
  onOpenFile?: () => void,
  options?: {
    /** Lets a started save finish after the viewer closes; only its result UI stops with unmount. */
    readonly keepSavingAfterClose?: boolean;
  },
) {
  const navigation = useNavigation();
  const gt = useGT();
  const hostEnvironmentId =
    source &&
    "resource" in source &&
    (source.resource._tag === "workspace-file" ||
      source.resource._tag === "media-file" ||
      source.resource._tag === "draft-workspace-file")
      ? source.environmentId
      : null;
  const fileSession = useEnvironmentQuery(
    hostEnvironmentId === null ? null : environmentSession.sessionStateAtom(hostEnvironmentId),
  );
  const canReadMedia =
    hostEnvironmentId === null ||
    (fileSession.error === null && fileSession.data !== null && allowsHostMedia(fileSession.data));
  const refresh = useRefreshAssetUrl(
    source && "environmentId" in source ? source.environmentId : null,
    source && "resource" in source ? source.resource : null,
  );
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<MediaTask | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels page-owned work and stops updating busy state on unmount
  useEffect(() => () => controller.current?.abort(), []);

  const run = (
    kind: MediaTask,
    task: (source: MediaActionsSource, signal: AbortSignal, mounted: AbortSignal) => Promise<void>,
  ) => {
    if (!source || controller.current || !canReadHostMedia(hostEnvironmentId)) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(kind);
    const signal =
      kind === "save-image" && options?.keepSavingAfterClose
        ? new AbortController().signal
        : request.signal;
    return task(source, signal, request.signal)
      .catch((error: unknown) => {
        if (!signal.aborted) {
          Dialog.alert(
            m(MEDIA_TASK_FAILURE_TITLES[kind]),
            errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          );
        }
      })
      .finally(() => {
        if (controller.current === request) {
          controller.current = null;
          if (!request.signal.aborted) setBusy(null);
        }
      });
  };

  const hostUri = async (source: MediaActionsSource, signal: AbortSignal) => {
    const uri = "uri" in source ? normalizeNativeMarkdownUrl(source.uri) : await refresh();
    if (signal.aborted || !canReadHostMedia(hostEnvironmentId)) return null;
    if (uri === null) {
      throw new Error(m(msg("The file could not be loaded. Reconnect and try again.")));
    }
    return uri;
  };

  const share = () =>
    run("share", async (source, signal) => {
      if ("attachment" in source) {
        const preview = await loadLocalAttachmentPreview(source.attachment, signal);
        if (!preview) return;
        const shared = await settlePromise(() => preview.share(signal, source.sourceIdentifier));
        preview.dispose();
        if (AsyncResult.isFailure(shared)) throw squashAtomCommandFailure(shared);
        return;
      }
      const uri = await hostUri(source, signal);
      if (uri === null) return;
      const input = {
        attachment: { name: source.name, mimeType: source.mimeType },
        signal,
        sourceIdentifier: source.sourceIdentifier,
      };
      if (/^(file|content):/i.test(uri)) await shareLocalAttachment({ ...input, uri });
      else await downloadAndShareAttachment({ ...input, url: uri });
    });

  const localImageFile = async (source: MediaActionsSource, signal: AbortSignal) => {
    if ("attachment" in source) return loadLocalAttachmentPreview(source.attachment, signal);
    const uri = await hostUri(source, signal);
    if (uri === null) return null;
    if (/^(file|content):/i.test(uri)) return { uri, dispose: () => {} };
    return downloadAttachmentForPreview({
      url: uri,
      attachment: { name: source.name, mimeType: source.mimeType },
      signal,
    });
  };

  const saveImage = () =>
    run("save-image", async (source, signal) => {
      const file = await localImageFile(source, signal);
      if (!file) return;
      const saved = signal.aborted
        ? null
        : await settlePromise(() => saveImageToLibrary(file.uri, source.mimeType, source.name));
      file.dispose();
      if (saved === null) return;
      if (AsyncResult.isFailure(saved)) throw squashAtomCommandFailure(saved);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    });

  const download = () =>
    run("download", async (source, signal) => {
      const attachment = { name: source.name, mimeType: source.mimeType };
      if ("attachment" in source) {
        const preview = await loadLocalAttachmentPreview(source.attachment, signal);
        if (!preview) return;
        const saved = await settlePromise(() =>
          downloadAttachmentToDevice({ uri: preview.uri, attachment, signal }),
        );
        preview.dispose();
        if (AsyncResult.isFailure(saved)) throw squashAtomCommandFailure(saved);
        return;
      }
      const uri = await hostUri(source, signal);
      if (uri !== null) await downloadAttachmentToDevice({ uri, attachment, signal });
    });

  const reference = source?.reference;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;
  const threadId = source && "threadId" in source ? source.threadId : undefined;
  // Images already save to Pictures, the gallery's equivalent of Downloads.
  const canDownload =
    source !== undefined && canSaveFileToDownloads() && !canSaveImageToLibrary(source.mimeType);
  const actions: { id: MediaActionId; title: string; run: () => void; disabled?: boolean }[] =
    source
      ? [
          ...(reference?.kind === "file"
            ? [
                {
                  id: "copy-full-path" as const,
                  title: gt("Copy full path"),
                  run: () => copyTextWithHaptic(formatFilePathForClipboard(reference.path)),
                },
              ]
            : []),
          ...(relativePath && reference?.kind === "file"
            ? [
                {
                  id: "copy-relative-path" as const,
                  title: gt("Copy relative path"),
                  run: () =>
                    copyTextWithHaptic(formatFilePathForClipboard(relativePath, reference.path)),
                },
              ]
            : []),
          ...(reference?.kind === "url"
            ? [
                {
                  id: "copy-url" as const,
                  title: gt("Copy URL"),
                  run: () => copyTextWithHaptic(reference.url),
                },
              ]
            : []),
          ...(relativePath && "environmentId" in source && threadId !== undefined
            ? [
                {
                  id: "open-file" as const,
                  title: gt("Open in file viewer"),
                  disabled: !canReadMedia,
                  run: () => {
                    if (!canReadHostMedia(hostEnvironmentId)) return;
                    onOpenFile?.();
                    navigation.navigate("ThreadFile", {
                      environmentId: String(source.environmentId),
                      threadId: String(threadId),
                      path: relativePath.split("/"),
                    });
                  },
                },
              ]
            : []),
          ...(canSaveImageToLibrary(source.mimeType)
            ? [
                {
                  id: "save-image" as const,
                  title: busy === "save-image" ? gt("Saving image…") : gt("Save image"),
                  run: saveImage,
                  disabled: busy !== null || !canReadMedia,
                },
              ]
            : []),
          ...(canDownload
            ? [
                {
                  id: "download" as const,
                  title: busy === "download" ? gt("Downloading…") : gt("Download"),
                  run: download,
                  disabled: busy !== null || !canReadMedia,
                },
              ]
            : []),
          {
            id: "save" as const,
            title:
              busy === "share"
                ? gt("Opening share sheet…")
                : canDownload || canSaveImageToLibrary(source.mimeType)
                  ? gt("Share", { $context: "verb, opens the system share sheet" })
                  : gt("Save or share"),
            run: share,
            disabled: busy !== null || !canReadMedia,
          },
        ]
      : [];
  return {
    title: reference?.kind === "file" ? reference.path : reference?.url,
    actions,
    sharing: busy === "share",
    downloading: busy === "download",
    share,
  };
}
