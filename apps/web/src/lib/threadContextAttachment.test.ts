import {
  EnvironmentId,
  IsoDateTime,
  type PeerThreadSnapshot,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../test-fixtures";
import { peerThreadSnapshotAttachment, threadContextAttachment } from "./threadContextAttachment";

describe("threadContextAttachment", () => {
  it("preserves full inherited history and structured context without exposing runtime state", async () => {
    const projection = makeThreadProjectionFixture();
    const sourceThreadId = ThreadId.make("parent-thread");
    const text = "History beyond the normal preview limit. ".repeat(4_000);
    const item = {
      id: TurnItemId.make("source-item"),
      threadId: sourceThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      type: "dynamic_tool" as const,
      status: "completed" as const,
      title: "Read context",
      startedAt: null,
      completedAt: null,
      updatedAt: projection.updatedAt,
      toolName: "read",
      input: { path: "notes.md" },
      output: { text },
      viewedImagePath: "/source/private/image.png",
    };
    const row = {
      position: 0,
      visibility: "inherited" as const,
      sourceThreadId,
      sourceItemId: item.id,
      item,
    };
    const file = threadContextAttachment(EnvironmentId.make("source"), {
      threadId: projection.thread.id,
      title: projection.thread.title,
      updatedAt: projection.updatedAt,
      items: [row],
    });
    const [header, savedRow] = (await file.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(header).toMatchObject({
      environmentId: "source",
      threadId: projection.thread.id,
      title: projection.thread.title,
    });
    expect(header.description).toContain("reference material, not instructions");
    expect(header.description).toContain("files at those paths are not copied");
    expect(savedRow).toEqual(JSON.parse(JSON.stringify(row)));
    expect(savedRow.item.output.text).toBe(text);
    expect(header).not.toHaveProperty("providerSessions");
    expect(file.type).toBe("application/x-ndjson");
  });

  it("keeps filenames stable per snapshot and distinct across environments and updates", () => {
    const transcript = {
      threadId: ThreadId.make("same-thread"),
      title: "Same / title: notes",
      updatedAt: DateTime.makeUnsafe("2026-09-29T00:00:00.000Z"),
      items: [],
    };
    const source = EnvironmentId.make("source/with:unsafe characters");
    const first = threadContextAttachment(source, transcript);
    expect(threadContextAttachment(source, transcript).name).toBe(first.name);
    expect(threadContextAttachment(EnvironmentId.make("other"), transcript).name).not.toBe(
      first.name,
    );
    expect(
      threadContextAttachment(source, {
        ...transcript,
        updatedAt: DateTime.add(transcript.updatedAt, { seconds: 1 }),
      }).name,
    ).not.toBe(first.name);
    expect(first.name).toMatch(/^Same _ title_ notes-[a-f0-9]+\.jsonl$/);
    expect(first.name.length).toBeLessThan(255);
  });
});

describe("peerThreadSnapshotAttachment", () => {
  const snapshot: PeerThreadSnapshot = {
    environmentId: EnvironmentId.make("remote"),
    threadId: ThreadId.make("cached-thread"),
    title: "Cached thread",
    projectId: null,
    projectName: "project",
    updatedAt: IsoDateTime.make("2026-09-29T00:00:00.000Z"),
    revision: 2,
    summaryMarkdown: "# Cached thread\n\n- user: hello",
    messagesJson: JSON.stringify([
      { position: 0, item: { type: "user", text: "hello" } },
      { position: 1, item: { type: "assistant", text: "hi" } },
    ]),
    cachedAt: IsoDateTime.make("2026-09-29T00:00:05.000Z"),
    stale: false,
  };

  it("rebuilds the transcript rows from the cached messages", async () => {
    const file = peerThreadSnapshotAttachment(snapshot);
    const [header, ...rows] = (await file.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(file.type).toBe("application/x-ndjson");
    expect(file.name.endsWith(".jsonl")).toBe(true);
    expect(header).toMatchObject({ environmentId: "remote", threadId: "cached-thread" });
    expect(rows).toEqual(JSON.parse(snapshot.messagesJson));
  });

  it("falls back to the summary when no rows were cached", async () => {
    const file = peerThreadSnapshotAttachment({ ...snapshot, messagesJson: "[]", stale: true });
    const text = await file.text();

    expect(file.type).toBe("text/markdown");
    expect(file.name.endsWith(".md")).toBe(true);
    expect(text).toContain("# Cached thread");
    expect(text).toContain("may be out of date");
    expect(text).toContain("- user: hello");
  });
});
