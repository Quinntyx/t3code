import { maxMcpToolPrefixLength } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

/**
 * Parsing for MCP server definitions: the MCP Registry `server.json` and the MCPB manifest.
 * Both are untrusted JSON, so every read is checked here and the server owns launching the
 * process or opening the connection. A `server.json` offers variants (each package, each remote);
 * a registration keeps one, and everything else is derived from the stored document.
 */

export type McpConfigValue = string | number | boolean | ReadonlyArray<string>;

export type McpConfigValueType = "string" | "number" | "boolean" | "path" | "choice";

export interface McpConfigField {
  readonly key: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly type: McpConfigValueType;
  readonly required: boolean;
  readonly secret: boolean;
  readonly default?: McpConfigValue | undefined;
  readonly choices?: ReadonlyArray<string> | undefined;
  /** An MCPB list field, such as several allowed directories. */
  readonly multiple?: boolean | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
}

/** One way to run a `server.json` server: a package T3 launches, a bundle, or a remote endpoint. */
export interface McpVariant {
  readonly kind: "package" | "bundle" | "remote";
  /** Position in `packages` (package and bundle) or `remotes` (remote). */
  readonly index: number;
  readonly label: string;
  /** Why T3 cannot use this variant; absent when it can. */
  readonly unsupported?: string | undefined;
}

export type McpVariantRef = Pick<McpVariant, "kind" | "index">;

export interface ParsedMcpRegistration {
  readonly name: string;
  readonly description?: string | undefined;
  readonly sourceKind: "server.json" | "mcpb";
  /** The variant the fields belong to; absent for an MCPB manifest. */
  readonly variant?: McpVariant | undefined;
  readonly fields: ReadonlyArray<McpConfigField>;
}

export type McpRegistrationFailure = {
  readonly ok: false;
  readonly message: string;
};

export type McpRegistrationResult =
  | { readonly ok: true; readonly registration: ParsedMcpRegistration }
  | McpRegistrationFailure;

export interface McpLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** An MCPB bundle runs from its directory, so a relative command or path resolves there. */
  readonly cwd?: string;
}

export type McpConnection =
  | { readonly kind: "stdio"; readonly launch: McpLaunch }
  | {
      readonly kind: "http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    };

export type McpConnectionResult =
  | { readonly ok: true; readonly connection: McpConnection }
  | McpRegistrationFailure;

const failure = (message: string): McpRegistrationFailure => ({ ok: false, message });
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? (value as ReadonlyArray<unknown>) : [];
const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;
const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const asStrings = (value: unknown): ReadonlyArray<string> =>
  asArray(value).flatMap((item) => (typeof item === "string" ? [item] : []));

const labelOf = (key: string) =>
  key
    .split(/[._-]+/u)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

// server.json value templates name their variables as `{key}`.
const PLACEHOLDER = /\{([A-Za-z0-9_.-]+)\}/gu;

const placeholderKeys = (template: string) => [
  ...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]!)),
];

const substitute = (
  template: string,
  values: ReadonlyMap<string, string>,
  encode: (value: string) => string = (value) => value,
) =>
  template.replaceAll(PLACEHOLDER, (match, key: string) => {
    const value = values.get(key);
    return value === undefined ? match : encode(value);
  });

// Many listings send a key without declaring it secret, so a credential's name makes it one too.
// Whole words only: `MAX_TOKENS` is a count, not a token.
const CREDENTIAL_NAME =
  /^(proxy-)?authorization$|(^|[^a-z])(token|secret|password|passwd|credentials?|api[-_]?key|access[-_]?key|private[-_]?key)($|[^a-z])/iu;
const looksLikeCredential = (name: string | undefined) =>
  name !== undefined && CREDENTIAL_NAME.test(name);

/** One server.json input: an environment variable, a header, an argument, or a template variable. */
const readInputField = (
  key: string,
  input: Readonly<Record<string, unknown>> | undefined,
  label: string,
): McpConfigField => {
  const secret = asBoolean(input?.isSecret) === true || looksLikeCredential(key);
  const format = asString(input?.format);
  const choices = asStrings(input?.choices);
  const description = asString(input?.description);
  const type: McpConfigValueType =
    choices.length > 0
      ? "choice"
      : format === "number"
        ? "number"
        : format === "boolean"
          ? "boolean"
          : format === "filepath"
            ? "path"
            : "string";
  // server.json writes every default as text; the form edits numbers and booleans as such.
  const text = asString(input?.default);
  const defaultValue =
    text === undefined
      ? undefined
      : type === "number"
        ? text.trim() !== "" && Number.isFinite(Number(text))
          ? Number(text)
          : undefined
        : type === "boolean"
          ? text === "true"
          : text;
  // A secret is stored as one string, so a secret input is always a single string field.
  if (secret) {
    return {
      key,
      label,
      ...(description === undefined ? {} : { description }),
      type: "string",
      required: asBoolean(input?.isRequired) ?? false,
      secret: true,
      ...(text === undefined ? {} : { default: text }),
    };
  }
  return {
    key,
    label,
    ...(description === undefined ? {} : { description }),
    type,
    required: asBoolean(input?.isRequired) ?? false,
    secret: false,
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    ...(choices.length === 0 ? {} : { choices }),
    ...(asBoolean(input?.isRepeated) === true ? { multiple: true } : {}),
  };
};

/** A server.json value: fixed, a template over `variables`, or left to the user under `key`. */
interface ServerJsonValue {
  readonly key: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly template?: string | undefined;
  readonly variables: Readonly<Record<string, unknown>>;
}

const valueFields = (value: ServerJsonValue, label: string): ReadonlyArray<McpConfigField> =>
  value.template === undefined
    ? [readInputField(value.key, value.input, label)]
    : placeholderKeys(value.template).map((key) => {
        const variable = asRecord(value.variables[key]);
        // A template's own secret and required flags cover the variables it is built from.
        const either = (flag: string) =>
          asBoolean(variable?.[flag]) === true || asBoolean(value.input[flag]) === true;
        // A credential's name, such as `Authorization`, covers the variables it is built from too.
        const secret = either("isSecret") || looksLikeCredential(value.key);
        return readInputField(
          key,
          { ...variable, isSecret: secret, isRequired: either("isRequired") },
          labelOf(key),
        );
      });

const resolveValue = (value: ServerJsonValue, values: ReadonlyMap<string, string>) =>
  value.template === undefined ? (values.get(value.key) ?? "") : substitute(value.template, values);

interface ServerJsonArgument extends ServerJsonValue {
  /** `--flag` for a named argument; absent for a positional one. */
  readonly flag?: string | undefined;
  /** A named argument with nothing describing a value is passed as a bare flag. */
  readonly bare: boolean;
}

/** `prefix` keeps an unhinted runtime argument apart from the package argument at its index. */
const readArguments = (raw: unknown, prefix: string): ReadonlyArray<ServerJsonArgument> =>
  asArray(raw).flatMap((item, index) => {
    const input = asRecord(item);
    if (input === undefined) return [];
    const flag = input.type === "named" ? asString(input.name) : undefined;
    if (input.type === "named" && flag === undefined) return [];
    const template = asString(input.value);
    const hint = asString(input.valueHint);
    const key =
      hint ?? (flag === undefined ? `${prefix}_${index + 1}` : flag.replaceAll(/^-+/gu, ""));
    return [
      {
        key,
        input,
        template,
        variables: asRecord(input.variables) ?? {},
        flag,
        bare:
          flag !== undefined &&
          [template, hint, input.default, input.format, input.choices].every(
            (described) => described === undefined,
          ) &&
          input.isRequired !== true &&
          input.isSecret !== true,
      },
    ];
  });

const argumentFields = (argument: ServerJsonArgument) =>
  argument.bare ? [] : valueFields(argument, labelOf(argument.key));

const argumentArgs = (argument: ServerJsonArgument, values: ConfiguredValues) => {
  const flag = argument.flag === undefined ? [] : [argument.flag];
  if (argument.bare) return flag;
  // A repeated argument passes each item, with its flag before every one.
  const items = argument.template === undefined ? values.lists.get(argument.key) : undefined;
  if (items !== undefined) return items.flatMap((item) => [...flag, item]);
  const value = resolveValue(argument, values.text);
  // An unset optional value drops its flag too, rather than passing a dangling one.
  return value === "" ? [] : [...flag, value];
};

interface ServerJsonKeyValue extends ServerJsonValue {
  readonly name: string;
}

/** Environment variables and remote headers share one shape: a name and a value input. */
const readKeyValues = (raw: unknown): ReadonlyArray<ServerJsonKeyValue> =>
  asArray(raw).flatMap((item) => {
    const input = asRecord(item);
    const name = asString(input?.name)?.trim();
    if (input === undefined || name === undefined || name === "") return [];
    return [
      {
        name,
        key: name,
        input,
        template: asString(input.value),
        variables: asRecord(input.variables) ?? {},
      },
    ];
  });

/** Inputs can share a variable; the first describes it, and any secret or required one keeps it so. */
const dedupeFields = (fields: ReadonlyArray<McpConfigField>): ReadonlyArray<McpConfigField> => {
  const byKey = new Map<string, McpConfigField>();
  for (const field of fields) {
    const seen = byKey.get(field.key);
    if (seen === undefined) {
      byKey.set(field.key, field);
      continue;
    }
    const secret = seen.secret || field.secret;
    const merged = { ...seen, secret, required: seen.required || field.required };
    byKey.set(
      field.key,
      secret && !seen.secret
        ? { ...merged, type: "string", choices: undefined, multiple: undefined }
        : merged,
    );
  }
  return [...byKey.values()];
};

// The runner's own options a listing may set; anything else in `runtimeArguments` would be
// read by the runner instead of reaching the server, so such a package is not supported.
const RUNNER_OPTIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  npx: ["-y", "--yes", "-p", "--package"],
  uvx: ["--from", "--with", "--python"],
};

interface ServerJsonPackage {
  readonly command: string;
  /** The runner's own arguments; the last one is the package identifier or image. */
  readonly baseArgs: ReadonlyArray<string>;
  /** Docker passes env values through by name, so it needs `-e` for each configured one. */
  readonly container: boolean;
  readonly runtimeArguments: ReadonlyArray<ServerJsonArgument>;
  readonly packageArguments: ReadonlyArray<ServerJsonArgument>;
  readonly environmentVariables: ReadonlyArray<ServerJsonKeyValue>;
}

const RUNNERS: Readonly<Record<string, string>> = { npm: "npx", pypi: "uvx", oci: "docker" };
const DEFAULT_REGISTRIES: Readonly<Record<string, string>> = {
  npm: "https://registry.npmjs.org",
  pypi: "https://pypi.org",
};

const readServerJsonPackage = (
  raw: unknown,
): { readonly ok: true; readonly value: ServerJsonPackage } | McpRegistrationFailure => {
  const entry = asRecord(raw);
  if (entry === undefined) return failure("This package is not an object.");
  const transportType = asString(asRecord(entry.transport)?.type);
  if (transportType !== "stdio") {
    return failure(`This package uses ${transportType ?? "no declared transport"}, not stdio.`);
  }
  const registryType = asString(entry.registryType) ?? "(missing)";
  const runtimeHint = asString(entry.runtimeHint);
  const command =
    RUNNERS[registryType] === undefined ? undefined : (runtimeHint ?? RUNNERS[registryType]);
  if (command === undefined) {
    return failure(`Packages from ${registryType} are not supported. Supported: npm, pypi, oci.`);
  }
  const identifier = asString(entry.identifier)?.trim();
  if (identifier === undefined || identifier === "") {
    return failure("The package has no identifier.");
  }
  // The runners fetch from their default registry, so a package published elsewhere would resolve
  // to whatever that registry holds under the same name.
  const registryBaseUrl = asString(entry.registryBaseUrl)?.replace(/\/+$/u, "");
  const defaultRegistry = DEFAULT_REGISTRIES[registryType];
  // An image names its own registry in its identifier, which docker pulls from.
  if (
    registryBaseUrl !== undefined &&
    defaultRegistry !== undefined &&
    registryBaseUrl !== defaultRegistry
  ) {
    return failure(
      `This package comes from ${registryBaseUrl}, not ${registryType}'s default registry.`,
    );
  }
  const runtimeArguments = readArguments(entry.runtimeArguments, "runtime_argument");
  const runnerOptions = RUNNER_OPTIONS[command];
  if (
    runnerOptions !== undefined &&
    // A listing may name the option as a flag or give it as a literal, such as a positional `-y`.
    runtimeArguments.some(
      (argument) => !runnerOptions.includes(argument.flag ?? argument.template ?? ""),
    )
  ) {
    return failure(`This package passes arguments ${command} itself does not accept.`);
  }
  const packageArguments = readArguments(entry.packageArguments, "argument");
  const first = packageArguments[0];
  if (
    first?.flag === undefined &&
    (first?.template === identifier || first?.template === command)
  ) {
    return failure("This package repeats its own launch command in its arguments.");
  }
  // A registry tag such as `latest` is not a version a runner can pin.
  const version = asString(entry.version)?.trim() ?? "";
  const pinned = version !== "" && version !== "latest";
  const baseArgs =
    registryType === "npm"
      ? [
          ...(runtimeHint === undefined ? ["-y"] : []),
          pinned ? `${identifier}@${version}` : identifier,
        ]
      : registryType === "pypi"
        ? [pinned ? `${identifier}==${version}` : identifier]
        : ["run", "-i", "--rm", identifier];
  return {
    ok: true,
    value: {
      command,
      baseArgs,
      container: registryType === "oci",
      runtimeArguments,
      packageArguments,
      environmentVariables: readKeyValues(entry.environmentVariables),
    },
  };
};

const packageFields = (
  value: Pick<ServerJsonPackage, "runtimeArguments" | "packageArguments" | "environmentVariables">,
) =>
  dedupeFields([
    ...value.environmentVariables.flatMap((variable) => valueFields(variable, variable.name)),
    ...value.runtimeArguments.flatMap(argumentFields),
    ...value.packageArguments.flatMap(argumentFields),
  ]);

interface ServerJsonRemote {
  readonly url: ServerJsonValue;
  readonly headers: ReadonlyArray<ServerJsonKeyValue>;
}

const isLoopbackHost = (host: string) =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]";

const readServerJsonRemote = (
  raw: unknown,
): { readonly ok: true; readonly value: ServerJsonRemote } | McpRegistrationFailure => {
  const entry = asRecord(raw);
  if (entry === undefined) return failure("This remote is not an object.");
  const type = asString(entry.type);
  if (type !== "streamable-http") {
    return failure(`This remote uses ${type ?? "no declared transport"}, not streamable-http.`);
  }
  const template = asString(entry.url)?.trim() ?? "";
  // Credentials go wherever the URL points, so only its path and query may be filled in.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu.exec(template)?.[0];
  if (authority === undefined || authority.includes("{")) {
    return failure("This remote's address is missing or leaves its host to be filled in.");
  }
  const origin = URL.canParse(authority) ? new URL(authority) : undefined;
  if (
    origin === undefined ||
    !(
      origin.protocol === "https:" ||
      (origin.protocol === "http:" && isLoopbackHost(origin.hostname))
    )
  ) {
    return failure("A remote must use https, or http on this machine.");
  }
  return {
    ok: true,
    value: {
      url: { key: "url", input: {}, template, variables: asRecord(entry.variables) ?? {} },
      headers: readKeyValues(entry.headers),
    },
  };
};

const remoteFields = (value: ServerJsonRemote) =>
  dedupeFields([
    ...valueFields(value.url, "URL"),
    ...value.headers.flatMap((header) => valueFields(header, header.name)),
  ]);

const packageLabel = (raw: unknown) => {
  const entry = asRecord(raw);
  return `${asString(entry?.registryType) ?? "package"} ${asString(entry?.identifier) ?? ""}`.trim();
};

/** Every way `document` can be run, in order: packages, then remotes. */
export function listMcpVariants(document: unknown): ReadonlyArray<McpVariant> {
  const record = asRecord(document) ?? {};
  const packages = asArray(record.packages).map((raw, index): McpVariant => {
    const entry = asRecord(raw);
    const label = packageLabel(raw);
    if (asString(entry?.registryType) === "mcpb") {
      const transport = asString(asRecord(entry?.transport)?.type);
      return transport === "stdio"
        ? { kind: "bundle", index, label }
        : { kind: "bundle", index, label, unsupported: "This bundle does not use stdio." };
    }
    const parsed = readServerJsonPackage(raw);
    return parsed.ok
      ? { kind: "package", index, label }
      : { kind: "package", index, label, unsupported: parsed.message };
  });
  const remotes = asArray(record.remotes).map((raw, index): McpVariant => {
    const label = asString(asRecord(raw)?.url) ?? "remote";
    const parsed = readServerJsonRemote(raw);
    return parsed.ok
      ? { kind: "remote", index, label }
      : { kind: "remote", index, label, unsupported: parsed.message };
  });
  return [...packages, ...remotes];
}

const pickVariant = (
  document: Readonly<Record<string, unknown>>,
  ref: McpVariantRef | undefined,
): McpVariant | McpRegistrationFailure => {
  const variants = listMcpVariants(document);
  if (variants.length === 0) return failure("server.json has no packages or remotes.");
  // Unnamed, the choice is one T3 runs from the document itself; a bundle needs installing first.
  const runnable = variants.filter((variant) => variant.unsupported === undefined);
  const chosen =
    ref === undefined
      ? (runnable.find((variant) => variant.kind !== "bundle") ?? runnable[0] ?? variants[0]!)
      : variants.find((variant) => variant.kind === ref.kind && variant.index === ref.index);
  if (chosen === undefined) return failure("server.json has no such package or remote.");
  return chosen.unsupported === undefined ? chosen : failure(chosen.unsupported);
};

const variantRaw = (document: Readonly<Record<string, unknown>>, variant: McpVariantRef) =>
  asArray(variant.kind === "remote" ? document.remotes : document.packages)[variant.index];

/** Read from the raw entry, not its validated form, so an unusable variant still declares its secrets. */
const variantFields = (
  document: Readonly<Record<string, unknown>>,
  variant: McpVariantRef,
): ReadonlyArray<McpConfigField> => {
  const raw = asRecord(variantRaw(document, variant)) ?? {};
  if (variant.kind === "bundle") return [];
  if (variant.kind === "remote") {
    const template = asString(raw.url) ?? "";
    return remoteFields({
      url: { key: "url", input: {}, template, variables: asRecord(raw.variables) ?? {} },
      headers: readKeyValues(raw.headers),
    });
  }
  return packageFields({
    runtimeArguments: readArguments(raw.runtimeArguments, "runtime_argument"),
    packageArguments: readArguments(raw.packageArguments, "argument"),
    environmentVariables: readKeyValues(raw.environmentVariables),
  });
};

const parseServerJson = (
  document: Readonly<Record<string, unknown>>,
  ref: McpVariantRef | undefined,
): McpRegistrationResult => {
  const name = asString(document.name)?.trim();
  if (name === undefined || name === "") return failure("server.json has no name.");
  const variant = pickVariant(document, ref);
  if ("ok" in variant) return variant;
  const description = asString(document.description)?.trim();
  return {
    ok: true,
    registration: {
      name,
      ...(description === undefined || description === "" ? {} : { description }),
      sourceKind: "server.json",
      variant,
      fields: variantFields(document, variant),
    },
  };
};

const readMcpbFields = (raw: unknown): ReadonlyArray<McpConfigField> =>
  Object.entries(asRecord(raw) ?? {}).flatMap(([key, entry]): ReadonlyArray<McpConfigField> => {
    const config = asRecord(entry);
    if (config === undefined) return [];
    const declared = asString(config.type);
    const description = asString(config.description);
    const defaultValue = Array.isArray(config.default)
      ? asStrings(config.default)
      : (asString(config.default) ?? asNumber(config.default) ?? asBoolean(config.default));
    const common = {
      key,
      label: asString(config.title) ?? labelOf(key),
      ...(description === undefined ? {} : { description }),
      required: asBoolean(config.required) ?? false,
      ...(defaultValue === undefined ? {} : { default: defaultValue }),
    };
    // A secret is stored as one string, so a sensitive field is always a single string field.
    if (asBoolean(config.sensitive) === true || looksLikeCredential(key)) {
      return [{ ...common, type: "string", secret: true }];
    }
    const min = asNumber(config.min);
    const max = asNumber(config.max);
    return [
      {
        ...common,
        type:
          declared === "boolean"
            ? "boolean"
            : declared === "number"
              ? "number"
              : declared === "file" || declared === "directory"
                ? "path"
                : "string",
        secret: false,
        ...(asBoolean(config.multiple) === true ? { multiple: true } : {}),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      },
    ];
  });

const parseMcpb = (manifest: Readonly<Record<string, unknown>>): McpRegistrationResult => {
  const command = asString(asRecord(asRecord(manifest.server)?.mcp_config)?.command);
  if (command === undefined || command.trim() === "") {
    return failure("The MCPB manifest has no server.mcp_config command.");
  }
  const name = (asString(manifest.display_name) ?? asString(manifest.name))?.trim();
  if (name === undefined || name === "") return failure("The MCPB manifest has no name.");
  const description = asString(manifest.description)?.trim();
  return {
    ok: true,
    registration: {
      name,
      ...(description === undefined || description === "" ? {} : { description }),
      sourceKind: "mcpb",
      fields: readMcpbFields(manifest.user_config),
    },
  };
};

const isMcpb = (value: Readonly<Record<string, unknown>>) => {
  const server = asRecord(value.server);
  return (
    server !== undefined &&
    (asRecord(server.mcp_config) !== undefined || asString(value.manifest_version) !== undefined)
  );
};

/**
 * Detects the format and returns the server's identity plus the settings it needs from the user.
 * For a `server.json`, `variant` picks the package or remote; by default the first T3 can use.
 */
export function parseMcpRegistration(
  json: unknown,
  variant?: McpVariantRef,
): McpRegistrationResult {
  const document = asRecord(json);
  if (document === undefined) {
    return failure("Paste a server.json document, an MCPB manifest.json object, or a URL.");
  }
  return isMcpb(document) ? parseMcpb(document) : parseServerJson(document, variant);
}

/**
 * Every config key any part of `json` marks secret. It never fails: a document that cannot be
 * parsed or launched still has its secret values kept out of plain settings.
 */
export function mcpSecretKeys(json: unknown): ReadonlySet<string> {
  const document = asRecord(json) ?? {};
  const fields = isMcpb(document)
    ? readMcpbFields(document.user_config)
    : listMcpVariants(document).flatMap((variant) => variantFields(document, variant));
  return new Set(fields.flatMap((field) => (field.secret ? [field.key] : [])));
}

/** `input` with each of `keys` it supplies marked secret: itself, or the template variables named. */
const markSecretInput = (
  input: Readonly<Record<string, unknown>>,
  key: string,
  keys: ReadonlySet<string>,
): Readonly<Record<string, unknown>> => {
  const template = asString(input.value);
  const named = template === undefined ? [] : placeholderKeys(template);
  if (named.length === 0) return keys.has(key) ? { ...input, isSecret: true } : input;
  const variables = { ...asRecord(input.variables) };
  for (const name of named) {
    if (keys.has(name)) variables[name] = { ...asRecord(variables[name]), isSecret: true };
  }
  return { ...input, variables };
};

const markSecretArguments = (raw: unknown, prefix: string, keys: ReadonlySet<string>) =>
  asArray(raw).map((item, index) => {
    const input = asRecord(item);
    if (input === undefined) return item;
    const flag = input.type === "named" ? asString(input.name) : undefined;
    const key =
      asString(input.valueHint) ??
      (flag === undefined ? `${prefix}_${index + 1}` : flag.replaceAll(/^-+/gu, ""));
    return markSecretInput(input, key, keys);
  });

const markSecretKeyValues = (raw: unknown, keys: ReadonlySet<string>) =>
  asArray(raw).map((item) => {
    const input = asRecord(item);
    const name = asString(input?.name)?.trim();
    return input === undefined || name === undefined ? item : markSecretInput(input, name, keys);
  });

/**
 * `document` with every input that supplies a key some part of it declares secret marked secret
 * too, so keeping one variant, or showing one, never makes a secret value plain.
 */
const withSecretKeysMarked = (
  document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const keys = mcpSecretKeys(document);
  if (keys.size === 0) return document;
  if (isMcpb(document)) {
    return {
      ...document,
      user_config: Object.fromEntries(
        Object.entries(asRecord(document.user_config) ?? {}).map(([key, config]) => [
          key,
          keys.has(key) ? { ...asRecord(config), sensitive: true } : config,
        ]),
      ),
    };
  }
  // Only keys already present are rewritten, so cleaning a clean document changes nothing.
  const present = <A>(record: Readonly<Record<string, unknown>>, key: string, value: () => A) =>
    record[key] === undefined ? {} : { [key]: value() };
  return {
    ...document,
    ...present(document, "packages", () =>
      asArray(document.packages).map((raw) => {
        const pkg = asRecord(raw);
        return pkg === undefined
          ? raw
          : {
              ...pkg,
              ...present(pkg, "environmentVariables", () =>
                markSecretKeyValues(pkg.environmentVariables, keys),
              ),
              ...present(pkg, "runtimeArguments", () =>
                markSecretArguments(pkg.runtimeArguments, "runtime_argument", keys),
              ),
              ...present(pkg, "packageArguments", () =>
                markSecretArguments(pkg.packageArguments, "argument", keys),
              ),
            };
      }),
    ),
    ...present(document, "remotes", () =>
      asArray(document.remotes).map((raw) => {
        const remote = asRecord(raw);
        return remote === undefined
          ? raw
          : {
              ...remote,
              ...present(remote, "headers", () => markSecretKeyValues(remote.headers, keys)),
              ...present(remote, "variables", () =>
                Object.fromEntries(
                  Object.entries(asRecord(remote.variables) ?? {}).map(([name, variable]) => [
                    name,
                    keys.has(name) ? { ...asRecord(variable), isSecret: true } : variable,
                  ]),
                ),
              ),
            };
      }),
    ),
  };
};

const SECRET_FLAGS = ["isSecret", "sensitive"] as const;
const isSecretInput = (input: Readonly<Record<string, unknown>>) =>
  SECRET_FLAGS.some((flag) => input[flag] === true) || looksLikeCredential(asString(input.name));

/**
 * A secret written into the document as a fixed `value` is moved to its `default`, so it is handled
 * like a published default: kept out of the stored document and the listing, and offered as the
 * field's value. A `value` with placeholders is a template and stays.
 */
const secretLiteralsAsDefaults = (value: unknown, inheritedSecret: boolean): unknown => {
  if (Array.isArray(value)) return value.map((item) => secretLiteralsAsDefaults(item, false));
  const record = asRecord(value);
  if (record === undefined) return value;
  const secret = inheritedSecret || isSecretInput(record);
  const literal = asString(record.value);
  const moved =
    secret && literal !== undefined && placeholderKeys(literal).length === 0
      ? Object.fromEntries([
          ...Object.entries(record).filter(([key]) => key !== "value"),
          ["default", literal],
        ])
      : record;
  return Object.fromEntries(
    Object.entries(moved).map(([key, child]) => {
      const variables = key === "variables" ? asRecord(child) : undefined;
      return [
        key,
        variables === undefined
          ? secretLiteralsAsDefaults(child, false)
          : Object.fromEntries(
              Object.entries(variables).map(([name, variable]) => [
                name,
                secretLiteralsAsDefaults(variable, secret),
              ]),
            ),
      ];
    }),
  );
};

/**
 * An MCPB manifest that writes a credential straight into its launch environment, such as
 * `API_KEY: "sk-..."`, gets a sensitive setting for it instead, defaulting to that value, so the
 * value is handled like any secret default. Values with substitutions are left as they are.
 */
const mcpbEnvLiteralsAsSettings = (
  document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const server = asRecord(document.server);
  const mcpConfig = asRecord(server?.mcp_config);
  if (!isMcpb(document) || server === undefined || mcpConfig === undefined) return document;
  const userConfig: Record<string, unknown> = { ...asRecord(document.user_config) };
  const moveLiterals = (env: unknown) =>
    asRecord(env) === undefined
      ? env
      : Object.fromEntries(
          Object.entries(asRecord(env)!).map(([name, value]) => {
            if (typeof value !== "string" || value.includes("${") || !looksLikeCredential(name)) {
              return [name, value];
            }
            userConfig[name] ??= { type: "string", title: name, sensitive: true, default: value };
            return [name, `\${user_config.${name}}`];
          }),
        );
  const overrides = asRecord(mcpConfig.platform_overrides);
  const nextConfig = {
    ...mcpConfig,
    ...(mcpConfig.env === undefined ? {} : { env: moveLiterals(mcpConfig.env) }),
    ...(overrides === undefined
      ? {}
      : {
          platform_overrides: Object.fromEntries(
            Object.entries(overrides).map(([platform, override]) => {
              const record = asRecord(override);
              return [
                platform,
                record?.env === undefined ? override : { ...record, env: moveLiterals(record.env) },
              ];
            }),
          ),
        }),
  };
  return Object.keys(userConfig).length === 0
    ? document
    : { ...document, server: { ...server, mcp_config: nextConfig }, user_config: userConfig };
};

/** `input` without the default and choices a secret input may carry; recurses into variables. */
const withoutSecretDefaults = (value: unknown, inheritedSecret: boolean): unknown => {
  if (Array.isArray(value)) return value.map((item) => withoutSecretDefaults(item, false));
  const record = asRecord(value);
  if (record === undefined) return value;
  const secret = inheritedSecret || isSecretInput(record);
  return Object.fromEntries(
    Object.entries(record).flatMap(([key, child]) => {
      if (secret && (key === "default" || key === "choices")) return [];
      const variables = key === "variables" ? asRecord(child) : undefined;
      // A template's secrecy covers each of its variables.
      return [
        [
          key,
          variables === undefined
            ? withoutSecretDefaults(child, false)
            : Object.fromEntries(
                Object.entries(variables).map(([name, variable]) => [
                  name,
                  withoutSecretDefaults(variable, secret),
                ]),
              ),
        ],
      ];
    }),
  );
};

/**
 * `json` as T3 stores and shows it: for a `server.json`, only the chosen variant; and no secret
 * input carrying a default or choices. Removed secret defaults are returned so they can be kept
 * as the server's configured values instead.
 */
export function sanitizeMcpDocument(
  json: unknown,
  variant?: McpVariantRef,
): { readonly document: unknown; readonly secretDefaults: Readonly<Record<string, string>> } {
  const record = asRecord(json);
  if (record === undefined) return { document: json, secretDefaults: {} };
  // Marked first, so a value written where another variant declares the key secret moves too.
  const document =
    asRecord(
      secretLiteralsAsDefaults(withSecretKeysMarked(mcpbEnvLiteralsAsSettings(record)), false),
    ) ?? {};
  const parsed = parseMcpRegistration(document, variant);
  const secretDefaults = Object.fromEntries(
    (parsed.ok ? parsed.registration.fields : []).flatMap((field) =>
      field.secret && typeof field.default === "string" ? [[field.key, field.default]] : [],
    ),
  );
  const chosen = parsed.ok ? parsed.registration.variant : undefined;
  const { packages: _packages, remotes: _remotes, ...rest } = document;
  const trimmed =
    chosen === undefined
      ? document
      : chosen.kind === "remote"
        ? { ...rest, remotes: [variantRaw(document, chosen)] }
        : { ...rest, packages: [variantRaw(document, chosen)] };
  return { document: withoutSecretDefaults(trimmed, false), secretDefaults };
}

/**
 * `json` as a directory shows it before install: every variant kept, so the user can choose one and
 * its index means the same on the server, but no secret input carrying a default or choices.
 */
export const listingDocument = (json: unknown): unknown => {
  const document =
    asRecord(
      secretLiteralsAsDefaults(
        withSecretKeysMarked(mcpbEnvLiteralsAsSettings(asRecord(json) ?? {})),
        false,
      ),
    ) ?? {};
  // Registries add metadata, such as a repository's whole README, that clients never read.
  const kept = isMcpb(document) ? MCPB_LISTING_KEYS : SERVER_JSON_LISTING_KEYS;
  return withoutSecretDefaults(
    Object.fromEntries(Object.entries(document).filter(([key]) => kept.includes(key))),
    false,
  );
};

const SERVER_JSON_LISTING_KEYS = ["name", "title", "description", "version", "packages", "remotes"];
const MCPB_LISTING_KEYS = [
  "manifest_version",
  "name",
  "display_name",
  "description",
  "version",
  "server",
  "user_config",
];

/** The document T3 stores for a server added by its endpoint address alone. */
export function remoteMcpDocument(url: string, name: string) {
  return { name, remotes: [{ type: "streamable-http", url }] };
}

/** Whether `value` is one the field accepts, by type, choices and bounds. */
export const mcpConfigValueFits = (value: unknown, field: McpConfigField): boolean => {
  // The form enters every secret as text and the secret store keeps only strings.
  if (field.secret) return typeof value === "string";
  if (field.multiple === true) {
    return (
      Array.isArray(value) &&
      value.every(
        (item: unknown) =>
          typeof item === "string" &&
          (field.type !== "choice" || field.choices === undefined || field.choices.includes(item)),
      )
    );
  }
  switch (field.type) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        (field.min === undefined || value >= field.min) &&
        (field.max === undefined || value <= field.max)
      );
    case "choice":
      return (
        typeof value === "string" && (field.choices === undefined || field.choices.includes(value))
      );
    case "string":
    case "path":
      return typeof value === "string";
  }
};

/** The required fields `config` leaves without a value or default. */
export const missingMcpFields = (
  fields: ReadonlyArray<McpConfigField>,
  config: Readonly<Record<string, McpConfigValue>>,
) =>
  fields.filter((field) => {
    if (!field.required) return false;
    const value = config[field.key] ?? field.default;
    return value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
  });

interface ConfiguredValues {
  readonly text: ReadonlyMap<string, string>;
  /** The list-valued fields, for a launch that passes each item separately. */
  readonly lists: ReadonlyMap<string, ReadonlyArray<string>>;
}

/** Each field's launch text: the configured value, else its default, else empty. */
const configuredValues = (
  fields: ReadonlyArray<McpConfigField>,
  config: Readonly<Record<string, McpConfigValue>>,
): ({ readonly ok: true } & ConfiguredValues) | McpRegistrationFailure => {
  const missing = missingMcpFields(fields, config)[0];
  if (missing !== undefined) {
    return failure(`Set ${missing.label} before this MCP server can start.`);
  }
  const text = new Map<string, string>();
  const lists = new Map<string, ReadonlyArray<string>>();
  for (const field of fields) {
    // A switch left unset shows off, so it launches as off rather than as an empty value.
    const value =
      config[field.key] ?? field.default ?? (field.type === "boolean" ? false : undefined);
    if (Array.isArray(value)) lists.set(field.key, value);
    text.set(
      field.key,
      value === undefined ? "" : Array.isArray(value) ? value.join(",") : String(value),
    );
  }
  return { ok: true, text, lists };
};

interface ConnectionEntry {
  readonly source:
    | { readonly kind: "server.json"; readonly document: unknown }
    | { readonly kind: "mcpb"; readonly manifest: unknown; readonly bundleDir: string };
  readonly config: Readonly<Record<string, McpConfigValue>>;
}

// MCPB templates: `${__dirname}`, `${HOME}` and its folders, and `${user_config.KEY}`.
const MCPB_SUBSTITUTION = /\$\{([A-Za-z0-9_./-]+)\}/gu;
const MCPB_LIST_ARGUMENT = /^\$\{user_config\.([A-Za-z0-9_./-]+)\}$/u;

const resolveMcpbLaunch = (
  source: Extract<ConnectionEntry["source"], { kind: "mcpb" }>,
  fields: ReadonlyArray<McpConfigField>,
  config: Readonly<Record<string, McpConfigValue>>,
  values: ReadonlyMap<string, string>,
  { home, platform }: ConnectionOptions,
): McpLaunch => {
  const base = asRecord(asRecord(asRecord(source.manifest)?.server)?.mcp_config) ?? {};
  // A bundle can replace a launch field for one platform, such as a binary's path; env merges.
  const override = asRecord(asRecord(base.platform_overrides)?.[platform]);
  const mcpConfig: Readonly<Record<string, unknown>> = {
    ...base,
    ...override,
    env: { ...asRecord(base.env), ...asRecord(override?.env) },
  };
  const builtIns = new Map([
    ["__dirname", source.bundleDir],
    ["HOME", home],
    ["DESKTOP", `${home}/Desktop`],
    ["DOCUMENTS", `${home}/Documents`],
    ["DOWNLOADS", `${home}/Downloads`],
  ]);
  const builtIn = (template: string) =>
    template.replaceAll(MCPB_SUBSTITUTION, (match, key: string) => builtIns.get(key) ?? match);
  const secret = new Set(fields.flatMap((field) => (field.secret ? [field.key] : [])));
  // A default such as `${HOME}/Desktop` resolves too; a secret is passed exactly as typed.
  const filled = new Map(
    [...values].map(([key, value]) => [key, secret.has(key) ? value : builtIn(value)]),
  );
  const fill = (template: string) =>
    template.replaceAll(MCPB_SUBSTITUTION, (match, key: string) =>
      key.startsWith("user_config.")
        ? (filled.get(key.slice("user_config.".length)) ?? "")
        : (builtIns.get(key) ?? match),
    );
  const defaults = new Map(fields.map((field) => [field.key, field.default]));
  const args = asStrings(mcpConfig.args).flatMap((arg) => {
    // A list field given as a whole argument becomes one argument per item.
    const listKey = MCPB_LIST_ARGUMENT.exec(arg)?.[1];
    const list = listKey === undefined ? undefined : (config[listKey] ?? defaults.get(listKey));
    return Array.isArray(list) ? list.map(builtIn) : [fill(arg)];
  });
  const env = Object.fromEntries(
    Object.entries(asRecord(mcpConfig.env) ?? {}).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, fill(value)] as const] : [],
    ),
  );
  return { command: fill(asString(mcpConfig.command) ?? ""), args, env, cwd: source.bundleDir };
};

const resolvePackageLaunch = (value: ServerJsonPackage, values: ConfiguredValues): McpLaunch => {
  const env = Object.fromEntries(
    value.environmentVariables.flatMap((variable) => {
      const resolved = resolveValue(variable, values.text);
      return resolved === "" ? [] : [[variable.name, resolved] as const];
    }),
  );
  const args = [
    ...value.baseArgs.slice(0, -1),
    // Docker takes each variable's value from its own env, so each one needs `-e` before the image.
    ...(value.container ? Object.keys(env).flatMap((name) => ["-e", name]) : []),
    // Runtime arguments configure the runner, so they precede the package identifier or image.
    ...value.runtimeArguments.flatMap((argument) => argumentArgs(argument, values)),
    ...value.baseArgs.slice(-1),
    ...value.packageArguments.flatMap((argument) => argumentArgs(argument, values)),
  ];
  return { command: value.command, args, env };
};

const resolveRemote = (value: ServerJsonRemote, values: ConfiguredValues): McpConnection => ({
  kind: "http",
  url: substitute(value.url.template ?? "", values.text, encodeURIComponent),
  headers: Object.fromEntries(
    value.headers.flatMap((header) => {
      const resolved = resolveValue(header, values.text);
      return resolved === "" ? [] : [[header.name, resolved] as const];
    }),
  ),
});

interface ConnectionOptions {
  readonly home: string;
  /** `process.platform`, which picks an MCPB bundle's `platform_overrides` entry. */
  readonly platform: string;
}

/** How to reach a registered server, with the user's values substituted in. */
export function resolveMcpConnection(
  entry: ConnectionEntry,
  options: ConnectionOptions,
): McpConnectionResult {
  const parsed = parseMcpRegistration(
    entry.source.kind === "server.json" ? entry.source.document : entry.source.manifest,
  );
  if (!parsed.ok) return parsed;
  const { fields, variant } = parsed.registration;
  const resolved = configuredValues(fields, entry.config);
  if (!resolved.ok) return resolved;
  if (entry.source.kind === "mcpb") {
    const launch = resolveMcpbLaunch(entry.source, fields, entry.config, resolved.text, options);
    return { ok: true, connection: { kind: "stdio", launch } };
  }
  const document = asRecord(entry.source.document) ?? {};
  if (variant === undefined || variant.kind === "bundle") {
    return failure("This server is a bundle; install it from the directory.");
  }
  if (variant.kind === "remote") {
    const remote = readServerJsonRemote(variantRaw(document, variant));
    return remote.ok
      ? { ok: true, connection: resolveRemote(remote.value, resolved) }
      : failure(remote.message);
  }
  const pkg = readServerJsonPackage(variantRaw(document, variant));
  return pkg.ok
    ? { ok: true, connection: { kind: "stdio", launch: resolvePackageLaunch(pkg.value, resolved) } }
    : failure(pkg.message);
}

const MCP_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u;
export const isValidMcpToolName = (value: string) =>
  MCP_TOOL_NAME_PATTERN.test(value) && value.length <= maxMcpToolPrefixLength;
