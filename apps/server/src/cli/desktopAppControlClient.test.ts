// @effect-diagnostics nodeBuiltinImport:off -- The client speaks directly over Unix sockets or named pipes.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
} from "@t3tools/contracts";
import type { DesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { sendDesktopAppControlRequest } from "./desktopAppControlClient.ts";

const makeRequest = (requestId: string): DesktopAppActivationRequest => ({
  version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  requestId,
  type: "list-client-connections",
});

const makeResponse = (requestId: string, label = "Host"): DesktopAppActivationResponse => ({
  version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  requestId,
  ok: true,
  type: "list-client-connections",
  connections: [
    {
      environmentId: "env-1" as never,
      label,
      kind: "bearer",
      url: "https://remote.example/",
      urls: ["https://remote.example/"],
      routes: [{ kind: "bearer", url: "https://remote.example/" }],
      enabled: true,
      removable: true,
    },
  ],
});

async function createSocketServer(
  onConnection: (socket: NodeNet.Socket, requestLine: string) => void,
) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ctl-client-"));
  const directory = NodePath.join(root, "sockdir");
  await NodeFSP.mkdir(directory, { mode: 0o700 });
  const address = NodePath.join(directory, "control.sock");
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      onConnection(socket, buffer.slice(0, newline));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  return {
    root,
    controlAddress: { address, directory } satisfies DesktopAppControlAddress,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
}

describe("sendDesktopAppControlRequest", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reassembles chunked multi-byte UTF-8 frames and ignores trailing concatenated frames", async () => {
    const userId = process.getuid?.();
    const request = makeRequest("req-utf8");
    const response = makeResponse("req-utf8", "日本語 🚀 Box");
    const payload = Buffer.from(
      `${JSON.stringify(response)}\n${JSON.stringify({ garbage: true })}\n`,
      "utf8",
    );

    const fixture = await createSocketServer((socket) => {
      // Write 1 byte at a time so multi-byte UTF-8 sequences are split across chunks.
      for (let i = 0; i < payload.length; i += 1) {
        socket.write(payload.subarray(i, i + 1));
      }
      socket.end();
    });
    try {
      const actual = await sendDesktopAppControlRequest({
        address: fixture.controlAddress,
        userId,
        request,
      });
      expect(actual).toEqual(response);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    {
      name: "malformed JSON",
      send: (socket: NodeNet.Socket) => socket.end("{not-json\n"),
      expected: "not valid JSON",
    },
    {
      name: "schema-invalid JSON",
      send: (socket: NodeNet.Socket) => socket.end('{"ok":"yes"}\n'),
      expected: "response is invalid",
    },
    {
      name: "mismatched requestId",
      send: (socket: NodeNet.Socket) => socket.end(`${JSON.stringify(makeResponse("wrong-id"))}\n`),
      expected: "did not match this request",
    },
    {
      name: "EOF before newline",
      send: (socket: NodeNet.Socket) => socket.end(JSON.stringify(makeResponse("req-err"))),
      expected: "closed the connection",
    },
    {
      name: "abrupt disconnect without end",
      send: (socket: NodeNet.Socket) => socket.destroy(),
      expected: "closed the connection",
    },
    {
      name: "oversized response frame",
      send: (socket: NodeNet.Socket) => socket.end(`${"x".repeat(512 * 1024 + 16)}\n`),
      expected: "too large",
    },
  ])("rejects cleanly on $name", async ({ send, expected }) => {
    const userId = process.getuid?.();
    const fixture = await createSocketServer((socket) => send(socket));
    try {
      await expect(
        sendDesktopAppControlRequest({
          address: fixture.controlAddress,
          userId,
          request: makeRequest("req-err"),
        }),
      ).rejects.toThrow(expected);
    } finally {
      await fixture.close();
    }
  });

  it("falls back to fallbackAddress when the primary socket directory does not exist", async () => {
    const userId = process.getuid?.();
    const fixture = await createSocketServer((socket, line) => {
      const req = JSON.parse(line) as DesktopAppActivationRequest;
      socket.end(`${JSON.stringify(makeResponse(req.requestId, "Fallback"))}\n`);
    });
    try {
      const missingPrimary: DesktopAppControlAddress = {
        directory: NodePath.join(fixture.root, "does-not-exist"),
        address: NodePath.join(fixture.root, "does-not-exist", "primary.sock"),
      };
      const response = await sendDesktopAppControlRequest({
        address: missingPrimary,
        fallbackAddress: fixture.controlAddress,
        userId,
        request: makeRequest("req-fallback-enoent"),
      });
      expect(response).toEqual(makeResponse("req-fallback-enoent", "Fallback"));
    } finally {
      await fixture.close();
    }
  });

  it("never falls back when the primary socket directory fails ownership/mode checks", async () => {
    const userId = process.getuid?.();
    if (userId === undefined) return;
    const fixture = await createSocketServer((socket, line) => {
      const req = JSON.parse(line) as DesktopAppActivationRequest;
      socket.end(`${JSON.stringify(makeResponse(req.requestId))}\n`);
    });
    const unsafeDir = NodePath.join(fixture.root, "unsafe");
    await NodeFSP.mkdir(unsafeDir, { mode: 0o755 });
    await NodeFSP.chmod(unsafeDir, 0o755);
    try {
      await expect(
        sendDesktopAppControlRequest({
          address: { directory: unsafeDir, address: NodePath.join(unsafeDir, "primary.sock") },
          fallbackAddress: fixture.controlAddress,
          userId,
          request: makeRequest("req-unsafe"),
        }),
      ).rejects.toThrow("not private or owned by this user");
    } finally {
      await fixture.close();
    }
  });

  it("aborts cleanly via AbortSignal while awaiting response and notifies server disconnect", async () => {
    const userId = process.getuid?.();
    const received = Promise.withResolvers<void>();
    const serverClosed = Promise.withResolvers<void>();
    const fixture = await createSocketServer((socket) => {
      received.resolve();
      socket.once("close", () => serverClosed.resolve());
    });
    try {
      const controller = new AbortController();
      const pending = sendDesktopAppControlRequest({
        address: fixture.controlAddress,
        userId,
        request: makeRequest("req-abort"),
        signal: controller.signal,
      });
      await received.promise;
      controller.abort();
      await expect(pending).rejects.toThrow("aborted");
      await serverClosed.promise;
    } finally {
      await fixture.close();
    }
  });

  it("handles 16 concurrent CLI requests without requestId cross-talk", async () => {
    const userId = process.getuid?.();
    const fixture = await createSocketServer((socket, line) => {
      const req = JSON.parse(line) as DesktopAppActivationRequest;
      socket.end(`${JSON.stringify(makeResponse(req.requestId, `Label-${req.requestId}`))}\n`);
    });
    try {
      const ids = Array.from({ length: 16 }, (_, i) => `concurrent-${i}`);
      const responses = await Promise.all(
        ids.map((id) =>
          sendDesktopAppControlRequest({
            address: fixture.controlAddress,
            userId,
            request: makeRequest(id),
          }),
        ),
      );
      for (const [index, response] of responses.entries()) {
        expect(response).toEqual(makeResponse(ids[index]!, `Label-${ids[index]!}`));
      }
    } finally {
      await fixture.close();
    }
  });

  it("enforces timeout cleanly when the server stalls and ignores a late response", async () => {
    const userId = process.getuid?.();
    const received = Promise.withResolvers<NodeNet.Socket>();
    const fixture = await createSocketServer((socket) => {
      received.resolve(socket);
    });
    vi.useFakeTimers();
    try {
      const pending = sendDesktopAppControlRequest({
        address: fixture.controlAddress,
        userId,
        request: makeRequest("req-timeout"),
        timeoutMs: 1_000,
      });
      const expectation = expect(pending).rejects.toThrow("did not respond in time");
      const serverSocket = await received.promise;

      await vi.advanceTimersByTimeAsync(1_000);
      await expectation;

      // A late server write/end after timeout must not crash or double-settle.
      if (!serverSocket.destroyed) {
        serverSocket.end(`${JSON.stringify(makeResponse("req-timeout"))}\n`);
      }
    } finally {
      vi.useRealTimers();
      await fixture.close();
    }
  });
});
