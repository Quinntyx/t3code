import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ProviderDriverKind,
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderUsageRoute,
} from "@t3tools/contracts";
import type { PiSettings } from "../settings.ts";
import type { HubModelCatalog } from "@t3tools/provider-core/server/ProviderHost";
import { pairFastModelVariants } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import { isPiHubModelProvider, usageOrigin } from "@t3tools/shared/usageLimits";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hubEndpoints } from "./discoverExtensionSource.ts";
import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import {
  makePiRpcConnection,
  PiRpcError,
  PiRpcTimeoutError,
  piRecordField as recordField,
  piRecordString as recordString,
} from "./rpc.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  canPairPiModels,
  EMPTY_PI_MODEL_CAPABILITIES,
  piModelCapabilities,
} from "./modelCapabilities.ts";
import {
  parsePiDiscoveredCommands,
  withPiBuiltinSlashCommands,
  type PiDiscoveredCommands,
} from "./commands.ts";

const PI_PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PI_RPC_DISCOVERY_TIMEOUT_MS = 30_000;
const PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS = 5_000;

const decodePiAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const PI_DEFAULT_MODEL: ServerProviderModel = {
  slug: "default",
  name: "Pi default",
  isCustom: false,
  capabilities: EMPTY_PI_MODEL_CAPABILITIES,
};

interface PiDiscovery extends PiDiscoveredCommands {
  readonly endpoints: ReadonlyMap<string, string>;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly usageRoutes: ReadonlyArray<ServerProviderUsageRoute>;
  readonly authenticated: boolean;
  /** Pi's active model when Pi lists no model of its provider, so it cannot start a turn. */
  readonly unavailableActiveModel: { readonly provider: string; readonly id: string } | undefined;
  /** Pi without extensions can load no model, so text generation fails for every entry. */
  readonly textGenerationUnavailable: boolean;
}

function piModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovery?: PiDiscovery,
): ReadonlyArray<ServerProviderModel> {
  return pairFastModelVariants(
    providerModelsFromSettings(
      [PI_DEFAULT_MODEL, ...(discovery?.models ?? [])],
      customModels ?? [],
      EMPTY_PI_MODEL_CAPABILITIES,
    ),
    (base, sibling) =>
      canPairPiModels(discovery?.endpoints.get(base), discovery?.endpoints.get(sibling)),
  );
}

function piUsageDriver(provider: string, api: string | undefined): ProviderDriverKind | null {
  if (provider === "openai-codex") return ProviderDriverKind.make("codex");
  if (isPiHubModelProvider(provider)) {
    return ProviderDriverKind.make(api === "anthropic-messages" ? "claudeAgent" : "codex");
  }
  return null;
}

function parseDiscoveredModels(
  data: unknown,
  state: unknown,
  hubModels: ReadonlyArray<HubModelCatalog> = [],
): Result.Result<
  {
    readonly models: ReadonlyArray<ServerProviderModel>;
    readonly endpoints: ReadonlyMap<string, string>;
    readonly usageRoutes: ReadonlyArray<ServerProviderUsageRoute>;
  },
  PiRpcError
> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new PiRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const hubs = hubEndpoints(hubModels);
  const endpoints = new Map<string, string>();
  const parsed: Array<ServerProviderModel> = [];
  const usageRoutes: Array<ServerProviderUsageRoute> = [];
  const routeKeys = new Set<string>();
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new PiRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const usageDriver = piUsageDriver(provider, recordString(model, "api"));
    const baseUrl = recordString(model, "baseUrl");
    if (usageDriver && baseUrl) {
      const origin = usageOrigin(baseUrl);
      const key = origin ? `${usageDriver}:${provider}:${origin}` : null;
      if (origin && key && !routeKeys.has(key)) {
        routeKeys.add(key);
        usageRoutes.push({ driver: usageDriver, origin, subProvider: provider });
      }
    }
    const slug = `${provider}/${id}`;
    if (endpoints.has(slug)) continue;
    endpoints.set(slug, baseUrl ?? "");
    parsed.push({
      slug,
      name: recordString(model, "name") ?? slug,
      subProvider: provider,
      isCustom: false,
      capabilities: piModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId
          ? recordString(state, "thinkingLevel")
          : undefined,
        hubs,
      ),
    });
  }
  return Result.succeed({ models: parsed, endpoints, usageRoutes });
}

const makePiDiscoveryConnection = Effect.fnUntraced(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
  textGenerationLaunch = false,
  discoverExtensionPath?: string,
) {
  const launch = buildPiRpcLaunch({
    launchArgs,
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    ...(discoverExtensionPath === undefined ? {} : { discoverExtensionPath }),
    ephemeral: true,
    disableExtensions: textGenerationLaunch,
    disableTools: textGenerationLaunch,
    shortLived: true,
  });
  const connection = yield* makePiRpcConnection({
    command: piSettings.binaryPath || "pi",
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  return connection;
});

// A failed response echoes Pi's own `command` field as the operation, so log only names we sent.
const PI_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "get_state",
  "get_available_models",
  "get_commands",
]);

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

const readPiInventory = Effect.fn("PiProviderStatus.readPiInventory")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd?: string,
  discoverExtensionPath?: string,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    false,
    discoverExtensionPath,
  );
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  const commandsData = yield* connection
    .request({ type: "get_commands" }, timeoutMs)
    .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

// Text generation runs Pi with --no-extensions, so it cannot load models that an
// extension or package registers. Listing models with that launch tells them apart.
const discoverPiTextGenerationModelSlugs = Effect.fn(
  "PiProviderStatus.discoverPiTextGenerationModelSlugs",
)(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    true,
  );
  const modelsData = yield* connection.request({ type: "get_available_models" });
  const discovered = yield* Effect.fromResult(parseDiscoveredModels(modelsData, undefined));
  return new Set(discovered.models.map((model) => model.slug));
}, Effect.scoped);

const discoverPiViaRpc = Effect.fn("PiProviderStatus.discoverPiViaRpc")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  hubModels: ReadonlyArray<HubModelCatalog>,
  cwd?: string,
  discoverExtensionPath?: string,
) {
  const timeoutMs = resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
  // This optional probe must finish before the normal discovery deadline so
  // it cannot discard an otherwise usable catalog and authentication state.
  const textGenerationModelSlugsFiber = yield* discoverPiTextGenerationModelSlugs(
    piSettings,
    environment,
    launchArgs,
    cwd,
  ).pipe(
    // Pi exits before answering when launch args name a provider only an extension registers.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" && (error.operation === "read" || error.operation === "exit"),
      () => Effect.succeed(new Set<string>()),
    ),
    Effect.orElseSucceed(() => undefined),
    Effect.timeoutOrElse({
      duration: PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS,
      orElse: () => Effect.void,
    }),
    Effect.forkScoped,
  );
  const { stateData, modelsData, commandsData } = yield* readPiInventory(
    piSettings,
    environment,
    launchArgs,
    timeoutMs,
    cwd,
    discoverExtensionPath,
  ).pipe(
    // Pi's RPC mode reads stdin only after session_start, so a startup dialog (an MCP adapter asking
    // to approve a project server) can never be answered and Pi exits. Retry declining project trust
    // unless the user chose a trust mode, so trusted projects keep their project-local models.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" &&
        (error.operation === "read" || error.operation === "exit") &&
        !launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg)),
      () =>
        readPiInventory(
          piSettings,
          environment,
          [...launchArgs, "--no-approve"],
          timeoutMs,
          cwd,
          discoverExtensionPath,
        ),
    ),
  );
  const discovered = yield* Effect.fromResult(
    parseDiscoveredModels(modelsData, stateData, hubModels),
  );
  const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
  const textGenerationModelSlugs = yield* Fiber.join(textGenerationModelSlugsFiber);
  // Pi lists only models of providers it holds credentials for, including extension, virtual and
  // --api-key ones. Turns need only the provider's credentials, so uncatalogued model ids still run.
  const activeModel = recordField(stateData, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  return {
    models:
      textGenerationModelSlugs === undefined
        ? discovered.models
        : discovered.models.map((model) =>
            textGenerationModelSlugs.has(model.slug)
              ? model
              : { ...model, supportsTextGeneration: false },
          ),
    endpoints: discovered.endpoints,
    usageRoutes: discovered.usageRoutes,
    slashCommands: withPiBuiltinSlashCommands(slashCommands),
    skills,
    authenticated: discovered.models.length > 0,
    unavailableActiveModel:
      activeProvider !== undefined &&
      activeModelId !== undefined &&
      !discovered.models.some((model) => model.subProvider === activeProvider)
        ? { provider: activeProvider, id: activeModelId }
        : undefined,
    textGenerationUnavailable: textGenerationModelSlugs?.size === 0,
  } satisfies PiDiscovery;
}, Effect.scoped);

export const discoverPiCommandsForCwd = Effect.fn("discoverPiCommandsForCwd")(
  function* (piSettings: PiSettings, environment: NodeJS.ProcessEnv, cwd: string) {
    const launchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
    if (!launchArgs.ok) {
      return yield* new PiRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const connection = yield* makePiDiscoveryConnection(
      piSettings,
      providerProbeEnvironment(environment),
      launchArgs.args,
      cwd,
    );
    // A failed read must not replace a previously usable workspace catalog with an empty one.
    const commandsData = yield* connection.request(
      { type: "get_commands" },
      resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    );
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return { slashCommands: withPiBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  (effect, _settings, environment) => {
    const timeoutMs = resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new PiRpcTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
  },
);

export const runPiVersionCommand = Effect.fn("PiProviderStatus.runPiVersionCommand")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = piSettings.binaryPath || "pi";
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

/**
 * Explains why Pi's active model cannot start a turn. Asks `pi auth check` whether credentials
 * are missing, without refreshing or printing them. That command cannot see
 * extension providers or a runtime --api-key, so it only refines Pi's own unavailable verdict,
 * and is skipped when launch args supply the key.
 */
const describeUnavailablePiModel = Effect.fn("PiProviderStatus.describeUnavailablePiModel")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    launchArgs: ReadonlyArray<string>,
    model: { readonly provider: string; readonly id: string },
  ) {
    const label = `Pi default (${model.provider}/${model.id})`;
    const unavailable = `${label} uses ${model.provider}, which has no available models in Pi. Choose another model, or check that provider's setup and the Pi launch arguments.`;
    if (launchArgs.includes("--api-key")) {
      return unavailable;
    }
    const command = piSettings.binaryPath || "pi";
    const output = yield* resolveSpawnCommand(
      command,
      ["auth", "check", "--provider", model.provider, "--json", "--no-refresh"],
      { env: environment },
    ).pipe(
      Effect.flatMap((spawnCommand) =>
        spawnAndCollect(
          command,
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env: environment,
            shell: spawnCommand.shell,
          }),
        ),
      ),
      Effect.timeout(resolveProviderProbeTimeoutMs("pi", DEFAULT_TIMEOUT_MS, environment)),
      Effect.option,
    );
    const missingCredentials = Option.exists(
      Option.flatMap(output, (result) => decodePiAuthCheck(result.stdout)),
      (check) => check.reason === "credentials_not_configured",
    );
    return missingCredentials
      ? `${label} has no credentials configured for ${model.provider}. Choose another model, or run \`pi\` in a terminal and use /login or configure its API key.`
      : unavailable;
  },
);

export const buildInitialPiProviderSnapshot = Effect.fn(
  "PiProviderStatus.buildInitialPiProviderSnapshot",
)(function* (piSettings: PiSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = piModelsFromSettings(piSettings.customModels);
  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in T3 Code settings.",
      },
    });
  }
  return buildServerProvider({
    presentation: PI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Pi CLI availability...",
    },
  });
});

export const checkPiProviderStatus = Effect.fn("checkPiProviderStatus")(function* (
  piSettings: PiSettings,
  {
    environment: environmentOverride,
    cwd,
    compatibility = noCompatibilityPolicy,
    discoverExtensionPath,
    hubModels = [],
  }: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly compatibility?: ProviderCompatibilityLookup;
    /** Registers discovered services so their models reach the picker, not just a live session. */
    readonly discoverExtensionPath?: string;
    readonly hubModels?: ReadonlyArray<HubModelCatalog>;
  } = {},
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const environment = environmentOverride ?? (yield* HostProcess.Environment);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = piModelsFromSettings(piSettings.customModels);

  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Pi is disabled in T3 Code settings.",
      },
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runPiVersionCommand(piSettings, probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("pi", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Pi CLI health check failed.", { errorTag: error._tag });
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Pi CLI (`pi`) is not installed or not on PATH. Install with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`."
          : "Failed to execute Pi CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but timed out while running `pi --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Pi CLI is installed but failed to run.",
      },
    });
  }

  if (version === null) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "T3 Code could not determine the Pi version. Update Pi, then refresh its status.",
      },
    });
  }

  // Stop before discovery: releases the policy rates broken persist background
  // set_thinking_level requests as the user's global default.
  const broken = brokenVersionDetail({
    name: "Pi",
    version,
    advisory: yield* compatibility(ProviderDriverKind.make("pi"), version),
  });
  if (broken !== undefined) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      },
    });
  }

  const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const discoveryExit = yield* discoverPiViaRpc(
    piSettings,
    probeEnvironment,
    resolvedLaunchArgs.args,
    hubModels,
    cwd,
    discoverExtensionPath,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("pi", PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    ),
    Effect.exit,
  );
  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("Pi RPC discovery failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && PI_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but T3 Code could not refresh its models and commands. The live session will retry startup.",
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message:
          "Pi is available, but model and command discovery needs interactive input. The live session will handle it.",
      },
    });
  }

  const discovery = discoveryExit.value.value;
  const models = piModelsFromSettings(piSettings.customModels, discovery);
  const message = !discovery.authenticated
    ? "Pi has no usable models. Run `pi` in a terminal and use /login, or configure an API key in ~/.pi/agent."
    : discovery.unavailableActiveModel === undefined
      ? undefined
      : yield* describeUnavailablePiModel(
          piSettings,
          probeEnvironment,
          resolvedLaunchArgs.args,
          discovery.unavailableActiveModel,
        );
  return {
    ...buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: piSettings.enabled,
      checkedAt,
      models,
      usageRoutes: discovery.usageRoutes,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        // Other Pi models still work when only the default is unavailable, so keep the picker usable.
        status: discovery.authenticated ? "ready" : "warning",
        auth: { status: discovery.authenticated ? "authenticated" : "unauthenticated", type: "pi" },
        ...(message === undefined ? {} : { message }),
      },
    }),
    ...(discovery.textGenerationUnavailable ? { supportsTextGeneration: false } : {}),
  };
});

export const enrichPiSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Pi version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
