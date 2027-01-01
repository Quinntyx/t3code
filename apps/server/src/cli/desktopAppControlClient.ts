// @effect-diagnostics globalTimers:off -- The Node socket client owns its response deadline and clears it on every completion path.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect stat follows symlinks; IPC ownership validation requires lstat.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  DesktopAppActivationResponse,
  type DesktopAppActivationPlatform,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts";
import {
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const DEFAULT_DESKTOP_CONTROL_TIMEOUT_MS = 17_000;
export const PAIR_DESKTOP_CONTROL_TIMEOUT_MS = 27_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const isDesktopAppActivationResponse = Schema.is(DesktopAppActivationResponse);

export function isDesktopPlatform(
  platform: NodeJS.Platform,
): platform is DesktopAppActivationPlatform {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

export function resolveDesktopAppControlCandidates(input: {
  readonly baseDir: string;
  readonly allowDevFallback: boolean;
  readonly platform: DesktopAppActivationPlatform;
  readonly userId: number | undefined;
  readonly path: Path.Path;
}): ReadonlyArray<DesktopAppControlAddress> {
  const resolveAddress = (stateSubdirectory: "userdata" | "dev") =>
    resolveDesktopAppControlAddress({
      stateDir: input.path.join(input.baseDir, stateSubdirectory),
      platform: input.platform,
      tempDir: NodeOS.tmpdir(),
      userId: input.userId,
      joinPath: input.path.join,
    });
  const primary = resolveAddress("userdata");
  return input.allowDevFallback ? [primary, resolveAddress("dev")] : [primary];
}

export async function sendDesktopAppControlRequest(input: {
  readonly address: DesktopAppControlAddress;
  readonly fallbackAddress?: DesktopAppControlAddress;
  readonly userId: number | undefined;
  readonly request: DesktopAppActivationRequest;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<DesktopAppActivationResponse> {
  if (input.signal?.aborted) {
    throw new Error("The desktop app request was aborted.");
  }

  const candidates =
    input.fallbackAddress === undefined ? [input.address] : [input.address, input.fallbackAddress];

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket: NodeNet.Socket | null = null;

    const onAbort = () => {
      finish({
        type: "failure",
        error: new Error("The desktop app request was aborted."),
      });
    };

    const finish = (
      result:
        | { readonly type: "success"; readonly response: DesktopAppActivationResponse }
        | { readonly type: "failure"; readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onAbort);
      const socket = activeSocket;
      activeSocket = null;
      socket?.destroy();
      if (result.type === "success") resolve(result.response);
      else reject(result.error);
    };

    const timeout = setTimeout(() => {
      finish({
        type: "failure",
        error: new Error("The desktop app did not respond in time."),
      });
    }, input.timeoutMs ?? DEFAULT_DESKTOP_CONTROL_TIMEOUT_MS);

    input.signal?.addEventListener("abort", onAbort, { once: true });

    const tryCandidate = async (index: number): Promise<void> => {
      if (settled) return;
      const candidate = candidates[index]!;
      const hasFallback = index + 1 < candidates.length;

      if (candidate.directory !== null) {
        let stat: Awaited<ReturnType<typeof NodeFSP.lstat>>;
        try {
          stat = await NodeFSP.lstat(candidate.directory);
        } catch (error) {
          if (settled) return;
          if (
            hasFallback &&
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ENOENT"
          ) {
            void tryCandidate(index + 1);
            return;
          }
          finish({
            type: "failure",
            error: error instanceof Error ? error : new Error(String(error)),
          });
          return;
        }
        if (settled) return;
        if (
          !stat.isDirectory() ||
          input.userId === undefined ||
          stat.uid !== input.userId ||
          (stat.mode & 0o077) !== 0
        ) {
          finish({
            type: "failure",
            error: new Error(
              "The desktop app socket directory is not private or owned by this user.",
            ),
          });
          return;
        }
      }

      if (settled) return;
      const socket = NodeNet.createConnection(candidate.address);
      activeSocket = socket;
      socket.setEncoding("utf8");
      let buffer = "";
      let connected = false;
      let handedOff = false;

      socket.once("connect", () => {
        if (settled || handedOff) return;
        connected = true;
        socket.write(`${JSON.stringify(input.request)}\n`);
      });
      socket.on("data", (chunk) => {
        if (settled || handedOff) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer, "utf8") > MAX_RESPONSE_BYTES) {
          finish({ type: "failure", error: new Error("The desktop app response is too large.") });
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;

        let parsed: unknown;
        try {
          parsed = JSON.parse(buffer.slice(0, newline));
        } catch {
          finish({
            type: "failure",
            error: new Error("The desktop app response is not valid JSON."),
          });
          return;
        }
        if (!isDesktopAppActivationResponse(parsed)) {
          finish({ type: "failure", error: new Error("The desktop app response is invalid.") });
          return;
        }
        if (parsed.requestId !== input.request.requestId) {
          finish({
            type: "failure",
            error: new Error("The desktop app response did not match this request."),
          });
          return;
        }
        finish({ type: "success", response: parsed });
      });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (settled || handedOff) return;
        if (
          !connected &&
          hasFallback &&
          (error.code === "ENOENT" || error.code === "ECONNREFUSED")
        ) {
          handedOff = true;
          if (activeSocket === socket) activeSocket = null;
          socket.destroy();
          void tryCandidate(index + 1);
          return;
        }
        finish({ type: "failure", error });
      });
      socket.once("end", () => {
        if (settled || handedOff) return;
        finish({ type: "failure", error: new Error("The desktop app closed the connection.") });
      });
      socket.once("close", () => {
        if (settled || handedOff) return;
        finish({ type: "failure", error: new Error("The desktop app closed the connection.") });
      });
    };

    void tryCandidate(0);
  });
}
