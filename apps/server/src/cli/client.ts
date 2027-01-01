import {
  type ClientConnectionSummary,
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  DesktopAppActivationErrorCode,
  type DesktopAppActivationRequest,
  EnvironmentId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getPairingTokenFromUrl, readPairingAppLink } from "@t3tools/shared/remote";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";
import {
  DEFAULT_DESKTOP_CONTROL_TIMEOUT_MS,
  PAIR_DESKTOP_CONTROL_TIMEOUT_MS,
  isDesktopPlatform,
  resolveDesktopAppControlCandidates,
  sendDesktopAppControlRequest,
} from "./desktopAppControlClient.ts";

export class ClientPlatformUnsupportedError extends Schema.TaggedError<ClientPlatformUnsupportedError>()(
  "ClientPlatformUnsupportedError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `\`t3 client\` is not supported on ${this.platform}.`;
  }
}

export class ClientDesktopAppUnreachableError extends Schema.TaggedError<ClientDesktopAppUnreachableError>()(
  "ClientDesktopAppUnreachableError",
  {
    candidateAddresses: Schema.Array(Schema.String),
    requestId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Could not reach a running T3 Code desktop app on this machine. Start or update the desktop app to manage its client connection catalog. For headless server-to-server linking, use `t3 environment link` instead.";
  }
}

export class ClientConnectionUsageError extends Schema.TaggedError<ClientConnectionUsageError>()(
  "ClientConnectionUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ClientConnectionRequestFailedError extends Schema.TaggedError<ClientConnectionRequestFailedError>()(
  "ClientConnectionRequestFailedError",
  {
    code: DesktopAppActivationErrorCode,
    requestId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const clientEnvironment = Config.all({
  t3Home: Config.String("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
});

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const sendClientCatalogRequest = Effect.fn("cli.client.sendRequest")(function* <
  R extends Exclude<DesktopAppActivationRequest, { readonly type: "open-workspace" }>,
>(input: {
  readonly baseDir: Option.Option<string>;
  readonly makeRequest: (requestId: string) => R;
  readonly timeoutMs?: number;
}) {
  const hostPlatform = yield* HostProcess.Platform;
  if (!isDesktopPlatform(hostPlatform)) {
    return yield* new ClientPlatformUnsupportedError({ platform: hostPlatform });
  }
  const environment = yield* clientEnvironment;
  const path = yield* Path.Path;
  const configuredBaseDir = Option.getOrUndefined(input.baseDir) ?? environment.t3Home;
  const baseDir = yield* resolveBaseDir(configuredBaseDir);
  const allowDevFallback = Option.isNone(input.baseDir) && !environment.t3Home?.trim();
  const userId = yield* HostProcess.UserId;
  const [address, fallbackAddress] = resolveDesktopAppControlCandidates({
    baseDir,
    allowDevFallback,
    platform: hostPlatform,
    userId,
    path,
  });
  const random = yield* SecureRandom.SecureRandom;
  const requestId = yield* random.uuidV4();
  const request = input.makeRequest(requestId);

  const response = yield* Effect.tryPromise({
    try: (signal) =>
      sendDesktopAppControlRequest({
        address: address!,
        userId,
        ...(fallbackAddress === undefined ? {} : { fallbackAddress }),
        request,
        timeoutMs: input.timeoutMs ?? DEFAULT_DESKTOP_CONTROL_TIMEOUT_MS,
        signal,
      }),
    catch: (cause) =>
      new ClientDesktopAppUnreachableError({
        candidateAddresses:
          fallbackAddress === undefined
            ? [address!.address]
            : [address!.address, fallbackAddress.address],
        requestId,
        cause,
      }),
  });
  if (!response.ok) {
    return yield* new ClientConnectionRequestFailedError({
      code: response.code,
      requestId: response.requestId,
      detail: response.message,
    });
  }
  return response;
});

const formatConnectionList = (connections: ReadonlyArray<ClientConnectionSummary>): string => {
  if (connections.length === 0) {
    return "No client connections.\n";
  }
  return `${connections
    .map((connection) => {
      const details = [
        connection.kind,
        ...(connection.phase ? [connection.phase] : []),
        connection.enabled ? "enabled" : "disabled",
        ...(!connection.removable ? ["local"] : []),
      ].join(", ");
      const urlLine =
        connection.urls.length > 0
          ? `\n  ${connection.urls.join(", ")}`
          : connection.url
            ? `\n  ${connection.url}`
            : "";
      return `${connection.label} (${connection.environmentId})\n  ${details}${urlLine}`;
    })
    .join("\n\n")}\n`;
};

const formatJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const formatConnectionPaired = (connection: ClientConnectionSummary): string => {
  const location = connection.url ?? connection.urls[0];
  return `Paired client connection ${connection.label} (${connection.environmentId})${location ? ` at ${location}` : ""}.\n`;
};

const parsePairTargetInput = Effect.fn("cli.client.parsePairTargetInput")(function* (input: {
  readonly target: Option.Option<string>;
  readonly pairingCode: Option.Option<string>;
  readonly expectedEnvironmentId: Option.Option<EnvironmentId>;
}) {
  const rawTarget = Option.getOrUndefined(input.target)?.trim();
  const rawPairingCode = Option.getOrUndefined(input.pairingCode)?.trim();
  const expectedEnvironmentId = Option.getOrUndefined(input.expectedEnvironmentId);

  if (!rawTarget) {
    return yield* new ClientConnectionUsageError({
      detail: "Give a pairing URL, or a server URL with --pairing-code.",
    });
  }

  const unwrappedAppLink = readPairingAppLink(rawTarget);
  if (unwrappedAppLink !== null) {
    if (rawPairingCode) {
      return yield* new ClientConnectionUsageError({
        detail: "Pass either a full pairing URL or a server URL with --pairing-code, not both.",
      });
    }
    return {
      pairingUrl: unwrappedAppLink,
      ...(expectedEnvironmentId !== undefined ? { expectedEnvironmentId } : {}),
    };
  }

  const parsedTargetUrl = URL.parse(rawTarget);
  const embeddedToken = parsedTargetUrl ? getPairingTokenFromUrl(parsedTargetUrl) : null;

  if (rawPairingCode) {
    if (embeddedToken !== null) {
      return yield* new ClientConnectionUsageError({
        detail: "Pass either a full pairing URL or a server URL with --pairing-code, not both.",
      });
    }
    return {
      host: rawTarget,
      pairingCode: rawPairingCode,
      ...(expectedEnvironmentId !== undefined ? { expectedEnvironmentId } : {}),
    };
  }

  if (embeddedToken === null) {
    return yield* new ClientConnectionUsageError({
      detail:
        "That URL does not include a pairing token. Pass a full `/pair#token=...` URL, or pass --pairing-code <code>.",
    });
  }

  return {
    pairingUrl: rawTarget,
    ...(expectedEnvironmentId !== undefined ? { expectedEnvironmentId } : {}),
  };
});

const clientListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List servers in the local desktop client connection catalog."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const response = yield* sendClientCatalogRequest({
        baseDir: flags.baseDir,
        makeRequest: (requestId) => ({
          version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
          requestId,
          type: "list-client-connections",
        }),
      });
      if (!("type" in response) || response.type !== "list-client-connections") {
        return yield* new ClientConnectionRequestFailedError({
          code: "invalid-request",
          requestId: response.requestId,
          detail: "The desktop app returned an unexpected response to list-client-connections.",
        });
      }
      yield* Console.log(
        flags.json ? formatJson(response.connections) : formatConnectionList(response.connections),
      );
    }),
  ),
);

const clientPairCommand = Command.make("pair", {
  baseDir: baseDirFlag,
  target: Argument.String("url").pipe(
    Argument.withDescription(
      "A pairing URL (`https://.../pair#token=...` or `t3code://pair?...`), or a server URL when used with --pairing-code.",
    ),
    Argument.optional,
  ),
  pairingCode: Flag.String("pairing-code").pipe(
    Flag.withDescription("A pairing token from the remote server (`t3 pair` there)."),
    Flag.optional,
  ),
  expectedEnvironmentId: Flag.String("environment-id").pipe(
    Flag.withSchema(EnvironmentId),
    Flag.withDescription(
      "Optional environment id when adding another route to an existing saved server.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Pair and add a remote T3 Code server to the local desktop client connection catalog.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const target = yield* parsePairTargetInput({
        target: flags.target,
        pairingCode: flags.pairingCode,
        expectedEnvironmentId: flags.expectedEnvironmentId,
      });
      const response = yield* sendClientCatalogRequest({
        baseDir: flags.baseDir,
        timeoutMs: PAIR_DESKTOP_CONTROL_TIMEOUT_MS,
        makeRequest: (requestId) => ({
          version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
          requestId,
          type: "pair-client-connection",
          ...target,
        }),
      });
      if (!("type" in response) || response.type !== "pair-client-connection") {
        return yield* new ClientConnectionRequestFailedError({
          code: "invalid-request",
          requestId: response.requestId,
          detail: "The desktop app returned an unexpected response to pair-client-connection.",
        });
      }
      yield* Console.log(
        flags.json ? formatJson(response.connection) : formatConnectionPaired(response.connection),
      );
    }),
  ),
);

const clientRemoveCommand = Command.make("remove", {
  baseDir: baseDirFlag,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withSchema(EnvironmentId),
    Argument.withDescription("The saved environment's id, from `t3 client list`."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Remove a saved remote server from the local desktop client connection catalog.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const response = yield* sendClientCatalogRequest({
        baseDir: flags.baseDir,
        makeRequest: (requestId) => ({
          version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
          requestId,
          type: "remove-client-connection",
          environmentId: flags.environmentId,
        }),
      });
      if (!("type" in response) || response.type !== "remove-client-connection") {
        return yield* new ClientConnectionRequestFailedError({
          code: "invalid-request",
          requestId: response.requestId,
          detail: "The desktop app returned an unexpected response to remove-client-connection.",
        });
      }
      yield* Console.log(
        flags.json
          ? formatJson({ environmentId: response.environmentId, removed: response.removed })
          : response.removed
            ? `Removed client connection ${response.environmentId}.\n`
            : `No client connection ${response.environmentId}.\n`,
      );
    }),
  ),
);

export const clientCommand = Command.make("client").pipe(
  Command.withDescription(
    "Manage remote T3 Code servers saved in the local desktop client connection catalog.",
  ),
  Command.withSubcommands([clientListCommand, clientPairCommand, clientRemoveCommand]),
);
