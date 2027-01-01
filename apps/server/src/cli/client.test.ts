// @effect-diagnostics nodeBuiltinImport:off -- The integration fixture binds the same platform socket or named pipe as the CLI.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  type ClientConnectionSummary,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { describe, expect } from "vite-plus/test";

import { makeCli } from "../binCli.ts";

const runCli = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Command.runWith(makeCli(), { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const captureStdout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* effect;
    return (
      (yield* TestConsole.logLines).findLast((line): line is string => typeof line === "string") ??
      ""
    );
  }).pipe(Effect.provide(TestConsole.layer));

async function startFakeDesktop(input: {
  readonly baseDir: string;
  readonly stateSubdirectory?: "userdata" | "dev";
  readonly platform: NodeJS.Platform;
  readonly userId: number | undefined;
  readonly reply: (request: DesktopAppActivationRequest) => unknown;
}) {
  const target = resolveDesktopAppControlAddress({
    stateDir: NodePath.join(input.baseDir, input.stateSubdirectory ?? "userdata"),
    platform: input.platform,
    tempDir: NodeOS.tmpdir(),
    userId: input.userId,
    joinPath: NodePath.join,
  });
  if (target.directory !== null) {
    await NodeFSP.mkdir(target.directory, { recursive: true, mode: 0o700 });
    await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  const received: DesktopAppActivationRequest[] = [];
  const server = NodeNet.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const request = JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationRequest;
      received.push(request);
      socket.end(`${JSON.stringify(input.reply(request))}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(target.address, resolve);
  });

  return {
    received,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (target.directory !== null) {
        await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
  };
}

const fakeDesktop = Effect.fn(function* (
  input: Omit<Parameters<typeof startFakeDesktop>[0], "platform" | "userId">,
) {
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  return yield* Effect.acquireRelease(
    Effect.promise(() => startFakeDesktop({ ...input, platform, userId })),
    (server) => Effect.promise(() => server.close()),
  );
});

const withTempDirectory = <A, E, R>(
  prefix: string,
  use: (root: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))),
    use,
    (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
  );

const localConnection: ClientConnectionSummary = {
  environmentId: EnvironmentId.make("env-local"),
  label: "This Mac",
  kind: "primary",
  url: "http://127.0.0.1:3773/",
  urls: ["http://127.0.0.1:3773/"],
  routes: [{ kind: "primary", url: "http://127.0.0.1:3773/" }],
  enabled: true,
  removable: false,
  phase: "connected",
};

const remoteConnection: ClientConnectionSummary = {
  environmentId: EnvironmentId.make("env-remote"),
  label: "Build Box",
  kind: "bearer",
  url: "https://build.tail.ts.net/",
  urls: ["https://build.tail.ts.net/"],
  routes: [{ kind: "bearer", url: "https://build.tail.ts.net/" }],
  enabled: true,
  removable: true,
  phase: "connected",
};

describe("t3 client CLI", () => {
  it.effect("lists, pairs, and removes client connections through the desktop control socket", () =>
    withTempDirectory("t3-client-cli-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const catalog = new Map<string, ClientConnectionSummary>([
          [localConnection.environmentId, localConnection],
        ]);
        const desktop = yield* fakeDesktop({
          baseDir,
          reply: (request) => {
            if (request.type === "list-client-connections") {
              return {
                version: 1,
                requestId: request.requestId,
                ok: true,
                type: "list-client-connections",
                connections: [...catalog.values()],
              };
            }
            if (request.type === "pair-client-connection") {
              catalog.set(remoteConnection.environmentId, remoteConnection);
              return {
                version: 1,
                requestId: request.requestId,
                ok: true,
                type: "pair-client-connection",
                connection: remoteConnection,
              };
            }
            if (request.type === "remove-client-connection") {
              if (request.environmentId === localConnection.environmentId) {
                return {
                  version: 1,
                  requestId: request.requestId,
                  ok: false,
                  code: "connection-not-removable",
                  message: `Platform-managed environment ${request.environmentId} cannot be removed.`,
                };
              }
              const removed = catalog.delete(request.environmentId);
              return {
                version: 1,
                requestId: request.requestId,
                ok: true,
                type: "remove-client-connection",
                environmentId: request.environmentId,
                removed,
              };
            }
            return {
              version: 1,
              requestId: request.requestId,
              ok: false,
              code: "invalid-request",
              message: "Unexpected request.",
            };
          },
        });

        // Pair via full pairing URL with --json
        const pairingUrl = "https://build.tail.ts.net/pair#token=ABCD2345EFGH";
        const pairedJson = yield* captureStdout(
          runCli(["client", "pair", pairingUrl, "--base-dir", baseDir, "--json"]),
        );
        expect(JSON.parse(pairedJson)).toEqual(remoteConnection);
        expect(desktop.received.at(-1)).toMatchObject({
          type: "pair-client-connection",
          pairingUrl,
        });

        // Pair via t3code://pair app link
        yield* captureStdout(
          runCli(["client", "pair", buildPairingAppLink(pairingUrl), "--base-dir", baseDir]),
        );
        expect(desktop.received.at(-1)).toMatchObject({
          type: "pair-client-connection",
          pairingUrl,
        });

        // Pair via host + --pairing-code + --environment-id
        yield* captureStdout(
          runCli([
            "client",
            "pair",
            "https://build.tail.ts.net",
            "--pairing-code",
            "WXYZ2345QRST",
            "--environment-id",
            remoteConnection.environmentId,
            "--base-dir",
            baseDir,
          ]),
        );
        expect(desktop.received.at(-1)).toMatchObject({
          type: "pair-client-connection",
          host: "https://build.tail.ts.net",
          pairingCode: "WXYZ2345QRST",
          expectedEnvironmentId: remoteConnection.environmentId,
        });

        // List connections in JSON and text formats
        const listedJson = yield* captureStdout(
          runCli(["client", "list", "--base-dir", baseDir, "--json"]),
        );
        expect(JSON.parse(listedJson)).toEqual([localConnection, remoteConnection]);

        const listedText = yield* captureStdout(runCli(["client", "list", "--base-dir", baseDir]));
        expect(listedText).toContain("This Mac (env-local)");
        expect(listedText).toContain("Build Box (env-remote)");

        // Refuses removing platform-managed local environment
        const localRemoveError = yield* runCli([
          "client",
          "remove",
          localConnection.environmentId,
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        expect(localRemoveError).toMatchObject({
          _tag: "ClientConnectionRequestFailedError",
          code: "connection-not-removable",
        });

        // Removes saved remote environment cleanly
        const removedJson = yield* captureStdout(
          runCli([
            "client",
            "remove",
            remoteConnection.environmentId,
            "--base-dir",
            baseDir,
            "--json",
          ]),
        );
        expect(JSON.parse(removedJson)).toEqual({
          environmentId: remoteConnection.environmentId,
          removed: true,
        });

        // Removing again reports removed: false
        const removedAgain = yield* captureStdout(
          runCli(["client", "remove", remoteConnection.environmentId, "--base-dir", baseDir]),
        );
        expect(removedAgain).toContain(`No client connection ${remoteConnection.environmentId}.`);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("validates pairing arguments and reports unreachable desktop app cleanly", () =>
    withTempDirectory("t3-client-cli-errors-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");

        const missingArgs = yield* runCli(["client", "pair", "--base-dir", baseDir]).pipe(
          Effect.flip,
        );
        expect(missingArgs).toMatchObject({ _tag: "ClientConnectionUsageError" });

        const missingCode = yield* runCli([
          "client",
          "pair",
          "https://build.tail.ts.net",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        expect(missingCode).toMatchObject({ _tag: "ClientConnectionUsageError" });

        const conflicting = yield* runCli([
          "client",
          "pair",
          "https://build.tail.ts.net/pair#token=ABCD2345EFGH",
          "--pairing-code",
          "WXYZ2345QRST",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        expect(conflicting).toMatchObject({ _tag: "ClientConnectionUsageError" });

        const unreachable = yield* runCli(["client", "list", "--base-dir", baseDir]).pipe(
          Effect.flip,
        );
        expect(unreachable).toMatchObject({ _tag: "ClientDesktopAppUnreachableError" });
        expect(unreachable.message).toContain("t3 environment link");
      }),
    ),
  );
});
