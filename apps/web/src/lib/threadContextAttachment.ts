import {
  type EnvironmentId,
  IsoDateTime,
  type OrchestrationV2ThreadTranscript,
  PEER_THREAD_MESSAGES_JSON_MAX_CHARS,
  PEER_THREAD_SUMMARY_MAX_CHARS,
  type PeerThreadSeedInput,
  type PeerThreadSnapshot,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as DateTime from "effect/DateTime";

export function threadContextAttachment(
  environmentId: EnvironmentId,
  transcript: OrchestrationV2ThreadTranscript,
): File {
  const updatedAt = DateTime.formatIso(transcript.updatedAt);
  const name = toKindScopedComposerContextId(
    "thread",
    `${environmentId}:${transcript.threadId}:${updatedAt}`,
  );
  const title = transcript.title.replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 64) || "Thread";
  return new File(
    [
      threadTranscriptHeader(environmentId, transcript),
      ...transcript.items.map((row) => `${JSON.stringify(row)}\n`),
    ],
    `${title}-${name.slice(-16)}.jsonl`,
    { type: "application/x-ndjson" },
  );
}

/** Rebuilds the transcript attachment from a machine's cached peer-thread snapshot. */
export function peerThreadSnapshotAttachment(snapshot: PeerThreadSnapshot): File {
  const rows = parseSnapshotRows(snapshot.messagesJson);
  const title = snapshot.title ?? "Thread";
  if (rows !== null) {
    return new File(
      [
        threadTranscriptHeader(snapshot.environmentId, {
          title,
          threadId: snapshot.threadId,
          updatedAt: DateTime.makeUnsafe(snapshot.updatedAt ?? snapshot.cachedAt),
        }),
        ...rows.map((row) => `${JSON.stringify(row)}\n`),
      ],
      snapshotAttachmentName(snapshot, "jsonl"),
      { type: "application/x-ndjson" },
    );
  }
  const lines = [`# ${title}`];
  if (snapshot.stale) {
    lines.push(
      "",
      "> Cached from another machine that is offline; this thread may be out of date.",
    );
  }
  lines.push("", snapshot.summaryMarkdown);
  return new File([`${lines.join("\n")}\n`], snapshotAttachmentName(snapshot, "md"), {
    type: "text/markdown",
  });
}

function parseSnapshotRows(messagesJson: string): ReadonlyArray<unknown> | null {
  try {
    const parsed: unknown = JSON.parse(messagesJson);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function snapshotAttachmentName(snapshot: PeerThreadSnapshot, extension: "jsonl" | "md"): string {
  const title =
    (snapshot.title ?? "Thread").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 64) || "Thread";
  const stamp = snapshot.updatedAt ?? snapshot.cachedAt;
  const id = toKindScopedComposerContextId(
    "thread",
    `${snapshot.environmentId}:${snapshot.threadId}:${stamp}`,
  );
  return `${title}-${id.slice(-16)}.${extension}`;
}

export function buildPeerThreadSeedInput(
  environmentId: EnvironmentId,
  transcript: OrchestrationV2ThreadTranscript,
): PeerThreadSeedInput {
  const updatedAt = IsoDateTime.make(DateTime.formatIso(transcript.updatedAt));
  const summaryLines: Array<string> = [`# ${transcript.title}`];
  for (const row of transcript.items.slice(-24)) {
    const item = row.item;
    const text =
      "text" in item && typeof item.text === "string"
        ? item.text
        : "content" in item && typeof item.content === "string"
          ? item.content
          : JSON.stringify(item);
    const line = `- ${item.type}: ${text.replace(/\s+/g, " ").trim().slice(0, 600)}`;
    if (summaryLines.join("\n").length + line.length + 1 > PEER_THREAD_SUMMARY_MAX_CHARS) {
      break;
    }
    summaryLines.push(line);
  }
  const serializedItems: Array<string> = [];
  let totalBytes = 2; // []
  for (let i = transcript.items.length - 1; i >= 0; i -= 1) {
    const encoded = JSON.stringify(transcript.items[i]);
    const extra = serializedItems.length === 0 ? encoded.length : encoded.length + 1;
    if (totalBytes + extra > PEER_THREAD_MESSAGES_JSON_MAX_CHARS) break;
    serializedItems.unshift(encoded);
    totalBytes += extra;
  }
  return {
    environmentId,
    threadId: transcript.threadId,
    title: transcript.title,
    updatedAt,
    summaryMarkdown: summaryLines.join("\n").slice(0, PEER_THREAD_SUMMARY_MAX_CHARS),
    messagesJson: `[${serializedItems.join(",")}]`,
  };
}
