import {
  type McpArtifact,
  type McpConfigFieldView,
  type McpInstallOption,
  type RegisteredMcpServerView,
  maxMcpToolPrefixLength,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

/**
 * Parsing for the MCP Registry `server.json` and the MCPB manifest, both untrusted JSON. A
 * registration names one variant and everything else is derived from its stored document.
 * Clients see only the views built here, which carry no value a credential could hide in.
 */

export type McpConfigValue = string | number | boolean | ReadonlyArray<string>;

export type McpConfigValueType = "string" | "number" | "boolean" | "path" | "choice";

export interface McpConfigField {
  readonly key: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly type: McpConfigValueType;
  readonly required: boolean;
  /** Declared secret, so launched exactly as typed, as `main` launched it. */
  readonly secret: boolean;
  /**
   * Entered and shown as a secret: declared so, or single text whose name reads as a credential,
   * as many listings send a key without declaring it. It never changes how a value launches.
   */
  readonly masked: boolean;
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
  /** What it runs, the same across versions; an update runs the variant with the same key. */
  readonly key: string;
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
      /** It sends a key the user set, which a server can refuse without asking for a sign-in. */
      readonly keyed: boolean;
    };

export type McpConnectionResult =
  | { readonly ok: true; readonly connection: McpConnection }
  | McpRegistrationFailure;

const failure = (message: string): McpRegistrationFailure => ({ ok: false, message });
/** A document's word as a reason quotes it: a short name, never arbitrary text a key could be. */
const quoted = (word: string | undefined, fallback: string) =>
  word !== undefined && /^[a-z0-9][a-z0-9.+-]{0,31}$/iu.test(word) ? word : fallback;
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
const looksLikeMcpCredential = (name: string | undefined) =>
  name !== undefined && CREDENTIAL_NAME.test(name);

/**
 * One server.json input: an environment variable, a header, an argument, or a template variable.
 * `credential` says it is built into a value whose name reads as a credential.
 */
const readInputField = (
  key: string,
  input: Readonly<Record<string, unknown>> | undefined,
  label: string,
  credential = false,
): McpConfigField => {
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
  const secret = asBoolean(input?.isSecret) === true;
  const repeated = asBoolean(input?.isRepeated) === true;
  // A credential's name masks single free text only: a switch named USE_TOKEN stays a switch.
  const masked =
    secret || (type === "string" && !repeated && (credential || looksLikeMcpCredential(key)));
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
  // Secret changes how a value is entered and kept, never the type and default it launches with.
  return {
    key,
    label,
    ...(description === undefined ? {} : { description }),
    type,
    required: asBoolean(input?.isRequired) ?? false,
    secret,
    masked,
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    ...(choices.length === 0 ? {} : { choices }),
    ...(repeated ? { multiple: true } : {}),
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
        // A credential's name, such as `Authorization`, masks the variables it is built from too.
        return readInputField(
          key,
          { ...variable, isSecret: either("isSecret"), isRequired: either("isRequired") },
          labelOf(key),
          looksLikeMcpCredential(value.key),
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
    byKey.set(field.key, {
      ...seen,
      secret: seen.secret || field.secret,
      masked: seen.masked || field.masked,
      required: seen.required || field.required,
    });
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
    return failure(`This package uses ${quoted(transportType, "another transport")}, not stdio.`);
  }
  const registryType = asString(entry.registryType) ?? "(missing)";
  const runtimeHint = asString(entry.runtimeHint);
  const runner = RUNNERS[registryType];
  if (runner === undefined) {
    return failure(
      `Packages from ${quoted(registryType, "that registry")} are not supported. Supported: npm, pypi, oci.`,
    );
  }
  const command = runtimeHint ?? runner;
  const identifier = asString(entry.identifier)?.trim();
  if (identifier === undefined || identifier === "") {
    return failure("The package has no identifier.");
  }
  const runtimeArguments = readArguments(entry.runtimeArguments, "runtime_argument");
  const packageArguments = readArguments(entry.packageArguments, "argument");
  // A registry tag such as `latest` is not a version a runner can pin.
  const version = asString(entry.version)?.trim() ?? "";
  const baseArgs =
    registryType === "npm"
      ? [
          ...(runtimeHint === undefined ? ["-y"] : []),
          version === "" ? identifier : `${identifier}@${version}`,
        ]
      : registryType === "pypi"
        ? // `==latest` is no version pip knows, so the latest tag runs unpinned.
          [version === "" || version === "latest" ? identifier : `${identifier}==${version}`]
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

/**
 * Why a directory listing's package is not offered for one-click install, though it parses: what
 * T3 would run is not what the listing means. A document the user pasted runs as written.
 */
const packageProblem = (raw: unknown): string | undefined => {
  const entry = asRecord(raw);
  const registryType = asString(entry?.registryType) ?? "";
  const runner = RUNNERS[registryType];
  if (entry === undefined || runner === undefined) return undefined;
  const runtimeHint = asString(entry.runtimeHint);
  // The hint names the program T3 runs, so a listing may only name its registry's own runner.
  if (runtimeHint !== undefined && runtimeHint !== runner) {
    return `This package runs with ${quoted(runtimeHint, "another program")}, not ${runner}.`;
  }
  // The runners fetch from their default registry, so a package published elsewhere would resolve
  // to whatever that registry holds under the same name. An image names its own registry.
  const registryBaseUrl = asString(entry.registryBaseUrl)?.replace(/\/+$/u, "");
  const defaultRegistry = DEFAULT_REGISTRIES[registryType];
  if (
    registryBaseUrl !== undefined &&
    defaultRegistry !== undefined &&
    registryBaseUrl !== defaultRegistry
  ) {
    return `This package comes from a registry other than ${registryType}'s default.`;
  }
  // Anything else in `runtimeArguments` would be read by the runner, not the server.
  const runnerOptions = RUNNER_OPTIONS[runner];
  const runtimeArguments = readArguments(entry.runtimeArguments, "runtime_argument");
  if (
    runnerOptions !== undefined &&
    // A listing may name the option as a flag or give it as a literal, such as a positional `-y`.
    runtimeArguments.some(
      (argument) => !runnerOptions.includes(argument.flag ?? argument.template ?? ""),
    )
  ) {
    return `This package passes arguments ${runner} itself does not accept.`;
  }
  const first = readArguments(entry.packageArguments, "argument")[0];
  const identifier = asString(entry.identifier)?.trim();
  if (first?.flag === undefined && (first?.template === identifier || first?.template === runner)) {
    return "This package repeats its own launch command in its arguments.";
  }
  return undefined;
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
  /** Scheme, host and port; the URL template can fill in only what follows. */
  readonly origin: string;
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
    return failure(`This remote uses ${quoted(type, "another transport")}, not streamable-http.`);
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
      origin: origin.origin,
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

/** A package's registry and name; a bundle's download address is cut to its file name. */
const packageLabel = (raw: unknown) => {
  const entry = asRecord(raw);
  const identifier = asString(entry?.identifier) ?? "";
  const url = URL.canParse(identifier) ? new URL(identifier) : undefined;
  const name = url === undefined ? identifier : (url.pathname.split("/").pop() ?? "");
  return `${quoted(asString(entry?.registryType), "package")} ${name}`.trim();
};

/** FNV-1a over `text`, as 16 hex digits: a remote's key must not show its path or query. */
const fingerprint = (text: string) => {
  let high = 0x811c9dc5;
  let low = 0x01000193;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    high = Math.imul(high ^ code, 0x01000193) >>> 0;
    low = Math.imul(low ^ code, 0x811c9dc5) >>> 0;
  }
  return `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`;
};

/**
 * An image as it runs whatever its version: without a digest or a version tag, but with a tag
 * that names a flavour, so `:edge` and `:stable`, or `:1.2-readonly` and `:1.2`, stay apart.
 */
const imageKey = (identifier: string) => {
  const match = /^(.*?)(?::([^/:]+))?$/u.exec(identifier.replace(/@sha256:[0-9a-f]+$/iu, ""));
  const image = match?.[1] ?? identifier;
  const tag = match?.[2];
  if (tag === undefined) return image;
  const flavour = /^v?\d+(?:\.\d+)*(?:-(.*))?$/u.exec(tag);
  if (flavour === null) return `${image}:${tag}`;
  const named = flavour[1]?.replace(/[.\d-]+$/u, "");
  return named ? `${image}:${named}` : image;
};

/**
 * What a package runs whatever its version: its registry and identifier, an image as `imageKey`
 * reads it. All bundles share one key, since each machine picks its own file.
 */
const packageKey = (raw: unknown) => {
  const entry = asRecord(raw);
  const registryType = asString(entry?.registryType) ?? "";
  if (registryType === "mcpb") return "bundle";
  const identifier = asString(entry?.identifier)?.trim() ?? "";
  return `package ${registryType} ${registryType === "oci" ? imageKey(identifier) : identifier}`;
};

/**
 * An endpoint as it runs: its address with the defaults its template fills in, and the headers it
 * takes, so a keyed one, or one whose default tenant moved, stands apart.
 */
const remoteKey = (raw: unknown) => {
  const entry = asRecord(raw);
  const headers = asArray(entry?.headers)
    .flatMap((header) => asString(asRecord(header)?.name)?.toLowerCase() ?? [])
    .sort();
  const defaults = Object.entries(asRecord(entry?.variables) ?? {})
    .map(([name, variable]) => `${name}=${asString(asRecord(variable)?.default) ?? ""}`)
    .sort();
  return `remote ${fingerprint(
    [asString(entry?.url)?.trim() ?? "", headers.join(","), defaults.join("&")].join("\n"),
  )}`;
};

/**
 * Every way `document` can be run, in order: packages, then remotes. A directory listing is
 * `judged`, so a package whose launch would not be what the listing means is unsupported.
 */
export function listMcpVariants(document: unknown, judged = false): ReadonlyArray<McpVariant> {
  const record = asRecord(document) ?? {};
  const packages = asArray(record.packages).map((raw, index): McpVariant => {
    const entry = asRecord(raw);
    const base = { index, label: packageLabel(raw), key: packageKey(raw) };
    if (asString(entry?.registryType) === "mcpb") {
      const transport = asString(asRecord(entry?.transport)?.type);
      return transport === "stdio"
        ? { kind: "bundle", ...base }
        : { kind: "bundle", ...base, unsupported: "This bundle does not use stdio." };
    }
    const parsed = readServerJsonPackage(raw);
    const problem = parsed.ok ? (judged ? packageProblem(raw) : undefined) : parsed.message;
    return problem === undefined
      ? { kind: "package", ...base }
      : { kind: "package", ...base, unsupported: problem };
  });
  const remotes = asArray(record.remotes).map((raw, index): McpVariant => {
    const parsed = readServerJsonRemote(raw);
    const key = remoteKey(raw);
    return parsed.ok
      ? { kind: "remote", index, label: parsed.value.origin, key }
      : { kind: "remote", index, label: "remote", key, unsupported: parsed.message };
  });
  return [...packages, ...remotes];
}

const pickVariant = (
  document: Readonly<Record<string, unknown>>,
  ref: McpVariantRef | undefined,
  judged: boolean,
): McpVariant | McpRegistrationFailure => {
  const variants = listMcpVariants(document, judged);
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
      origin: "",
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
  judged: boolean,
): McpRegistrationResult => {
  const name = asString(document.name)?.trim();
  if (name === undefined || name === "") return failure("server.json has no name.");
  const variant = pickVariant(document, ref, judged);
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
    if (asBoolean(config.sensitive) === true) {
      return [{ ...common, type: "string", secret: true, masked: true }];
    }
    const text = declared === undefined || declared === "string";
    const multiple = asBoolean(config.multiple) === true;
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
        masked: text && !multiple && looksLikeMcpCredential(key),
        ...(multiple ? { multiple: true } : {}),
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
 * For a `server.json`, `variant` picks the package or remote; by default the first T3 can use. A
 * directory `listing` is judged as `listMcpVariants` judges one.
 */
export function parseMcpRegistration(
  json: unknown,
  variant?: McpVariantRef,
  options: { readonly listing?: boolean } = {},
): McpRegistrationResult {
  const document = asRecord(json);
  if (document === undefined) {
    return failure("Paste a server.json document, an MCPB manifest.json object, or a URL.");
  }
  return isMcpb(document)
    ? parseMcpb(document)
    : parseServerJson(document, variant, options.listing === true);
}

/** Parses a stored source at the variant it names. */
export const parseSource = (source: ConnectionEntry["source"]): McpRegistrationResult =>
  source.kind === "server.json"
    ? parseMcpRegistration(source.document, source.variant)
    : parseMcpRegistration(source.manifest);

// Only a number, a switch, or one of a listing's own choices cannot carry a credential, so clients
// may see those. Any other text stays on the server, whatever type the listing gives it.
const VISIBLE_TYPES: ReadonlySet<McpConfigValueType> = new Set(["number", "boolean", "choice"]);
// A list is checked item by item only against choices, so only a list of choices is shown.
const isVisible = (field: McpConfigField) =>
  !field.masked &&
  VISIBLE_TYPES.has(field.type) &&
  (field.multiple !== true || field.type === "choice");

/** `field` as clients see it: its default only when its type cannot carry a credential. */
const mcpFieldView = (field: McpConfigField): McpConfigFieldView => ({
  key: field.key,
  label: field.label,
  ...(field.description === undefined ? {} : { description: field.description }),
  type: field.type,
  required: field.required,
  secret: field.masked,
  ...(field.default !== undefined && isVisible(field) && mcpConfigValueFits(field.default, field)
    ? { default: field.default }
    : {}),
  // An empty default fills nothing in, so a required field with one still needs a value.
  hasDefault:
    field.default !== undefined &&
    field.default !== "" &&
    !(Array.isArray(field.default) && field.default.length === 0),
  readable: isVisible(field),
  ...(field.choices === undefined ? {} : { choices: field.choices }),
  ...(field.multiple === undefined ? {} : { multiple: field.multiple }),
  ...(field.min === undefined ? {} : { min: field.min }),
  ...(field.max === undefined ? {} : { max: field.max }),
});

/** The configured values clients may see: those that fit a field whose type cannot carry a credential. */
export const visibleMcpConfig = (
  fields: ReadonlyArray<McpConfigField>,
  config: Readonly<Record<string, McpConfigValue>>,
): Record<string, McpConfigValue> =>
  Object.fromEntries(
    fields.flatMap((field) => {
      const value = config[field.key];
      return value !== undefined && isVisible(field) && mcpConfigValueFits(value, field)
        ? [[field.key, value] as const]
        : [];
    }),
  );

/**
 * What a bundle runs whatever its version: bundles from one place (a `server.json`, a release or a
 * repository's files) are one thing, since each machine picks its own file.
 */
export const mcpBundleKey = (artifact: McpArtifact) =>
  `bundle ${artifact.kind === "release" || artifact.kind === "archive" ? artifact.kind : "listed"}`;

/** A bundle's file name, from its download address's path; never its query, which can hold a `/`. */
export const mcpBundleFileName = (address: string) => {
  const path = URL.parse(address)?.pathname ?? address;
  return path.slice(path.lastIndexOf("/") + 1);
};

// Release assets name platforms the way their build tools do, not as Node reports them. Aliases
// match whole words, so `win` is not found inside `darwin`.
const PLATFORM_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  darwin: ["darwin", "macos", "osx", "mac"],
  win32: ["win32", "windows", "win"],
  linux: ["linux"],
};
const ARCH_NAMES: Readonly<Record<string, ReadonlyArray<string>>> = {
  x64: ["x64", "amd64", "x86_64"],
  arm64: ["arm64", "aarch64"],
  ia32: ["ia32", "x86(?!_64)", "i386", "i686"],
  arm: ["arm", "armv7l?", "armhf"],
};

const tagsOf = (name: string, table: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.keys(table).filter((key) =>
    (table[key] ?? []).some((alias) =>
      new RegExp(`(^|[^a-z0-9])${alias}($|[^a-z0-9])`, "u").test(name.toLowerCase()),
    ),
  );

/**
 * The bundle for this machine. One that names another platform or architecture never is; of the
 * rest, one naming this machine's beats one naming nothing. Undefined when none fits.
 */
export const pickMcpBundle = (names: ReadonlyArray<string>, platform: string, arch: string) => {
  let picked: { readonly name: string; readonly specificity: number } | undefined;
  for (const name of names) {
    const platforms = tagsOf(name, PLATFORM_NAMES);
    const arches = tagsOf(name, ARCH_NAMES);
    if (platforms.length > 0 && !platforms.includes(platform)) continue;
    if (arches.length > 0 && !arches.includes(arch)) continue;
    const specificity = platforms.length + arches.length;
    if (picked === undefined || specificity > picked.specificity) picked = { name, specificity };
  }
  return picked?.name;
};

export const noMcpBundleMessage = (platform: string, arch: string) =>
  `This server publishes no bundle for ${platform} ${arch}.`;

/**
 * Why `option` does not run on a machine, named as Node names its platform and architecture: T3
 * cannot run it at all, or it is a bundle none of whose files is for that machine.
 */
export const mcpOptionProblem = (
  option: McpInstallOption,
  platform: string,
  arch: string,
): string | undefined =>
  option.unsupported ??
  (option.files !== undefined && pickMcpBundle(option.files, platform, arch) === undefined
    ? noMcpBundleMessage(platform, arch)
    : undefined);

/**
 * Every way a listing's document can be installed from `artifact`, with the settings each asks for,
 * judged as a directory listing. Bundles published one per platform are one option, since each
 * environment takes its own from `files`.
 */
export function mcpDocumentOptions(
  json: unknown,
  artifact: McpArtifact,
  version: string | undefined,
): ReadonlyArray<McpInstallOption> {
  const document = asRecord(json) ?? {};
  const base = { artifact, ...(version === undefined ? {} : { version }) };
  if (isMcpb(document)) {
    const parsed = parseMcpb(document);
    return [
      {
        ...base,
        key: mcpBundleKey(artifact),
        kind: "bundle",
        label: "mcpb",
        ...(parsed.ok ? {} : { unsupported: parsed.message }),
        fields: parsed.ok ? parsed.registration.fields.map(mcpFieldView) : [],
      },
    ];
  }
  const variants = listMcpVariants(document, true);
  const packages = Array.isArray(document.packages) ? document.packages : [];
  const bundles = variants.filter(
    (variant) => variant.kind === "bundle" && variant.unsupported === undefined,
  );
  const bundle = bundles[0] ?? variants.find((variant) => variant.kind === "bundle");
  const files = bundles.flatMap((variant) => {
    const identifier = asString(asRecord(packages[variant.index])?.identifier);
    return identifier === undefined ? [] : [mcpBundleFileName(identifier)];
  });
  return variants
    .filter((variant) => variant.kind !== "bundle" || variant === bundle)
    .map(
      (variant) =>
        ({
          ...base,
          key: variant.kind === "bundle" ? mcpBundleKey(artifact) : variant.key,
          variant: { kind: variant.kind, index: variant.index },
          kind: variant.kind,
          label: variant.label,
          ...(variant.unsupported === undefined ? {} : { unsupported: variant.unsupported }),
          // A bundle's settings are in its own manifest, read once it is unpacked.
          ...(variant.kind === "bundle"
            ? files.length === 0
              ? {}
              : { files }
            : { fields: variantFields(document, variant).map(mcpFieldView) }),
        }) satisfies McpInstallOption,
    );
}

/** What clients are shown of a stored source: the settings it asks for, and a remote's origin. */
export function mcpRegistrationView(source: ConnectionEntry["source"]): RegisteredMcpServerView {
  const parsed = parseSource(source);
  if (!parsed.ok) return { fields: [], error: parsed.message };
  const { fields, variant } = parsed.registration;
  const remote =
    source.kind === "server.json" && variant?.kind === "remote"
      ? readServerJsonRemote(variantRaw(asRecord(source.document) ?? {}, variant))
      : undefined;
  return {
    fields: fields.map(mcpFieldView),
    ...(remote?.ok === true ? { remoteOrigin: remote.value.origin } : {}),
  };
}

/** A version as semver reads it, with an optional `v`; undefined for anything else. */
const parseVersion = (version: string) => {
  const match = /^v?(\d+(?:\.\d+)*)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/iu.exec(version.trim());
  if (match === null) return undefined;
  return { core: match[1]!.split(".").map(Number), pre: match[2]?.split(".") ?? [] };
};

/** Semver precedence between two prerelease identifier lists; no list ranks above any list. */
const comparePrerelease = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
  if (left.length === 0 || right.length === 0) return right.length - left.length;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const [a, b] = [left[index]!, right[index]!];
    if (a === b) continue;
    const [numericA, numericB] = [/^\d+$/u.test(a), /^\d+$/u.test(b)];
    if (numericA && numericB) return Number(a) - Number(b);
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
};

/**
 * Whether `candidate` is a later version than `installed`, by semver precedence. A version semver
 * cannot read has no order, so it is never later.
 */
export const isNewerMcpVersion = (candidate: string, installed: string): boolean => {
  const next = parseVersion(candidate);
  const current = parseVersion(installed);
  if (next === undefined || current === undefined) return false;
  for (let index = 0; index < Math.max(next.core.length, current.core.length); index += 1) {
    const difference = (next.core[index] ?? 0) - (current.core[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return comparePrerelease(next.pre, current.pre) > 0;
};

/** The document T3 stores for a server added by its endpoint address alone. */
export function remoteMcpDocument(url: string, name: string) {
  // An optional key, for an endpoint that takes one in place of signing in.
  const authorization = { name: "Authorization", isSecret: true };
  return { name, remotes: [{ type: "streamable-http", url, headers: [authorization] }] };
}

/** Whether `value` is one the field accepts, by type, choices and bounds. */
export const mcpConfigValueFits = (value: unknown, field: McpConfigField): boolean => {
  // The form enters every secret as text and the secret store keeps only strings.
  if (field.masked) return typeof value === "string";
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

/** The required fields `config` leaves without a value or default. An unset switch is off. */
export const missingMcpFields = (
  fields: ReadonlyArray<McpConfigField>,
  config: Readonly<Record<string, McpConfigValue>>,
) =>
  fields.filter((field) => {
    if (!field.required || field.type === "boolean") return false;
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
    | {
        readonly kind: "server.json";
        readonly document: unknown;
        readonly variant?: McpVariantRef | undefined;
      }
    | { readonly kind: "mcpb"; readonly manifest: unknown; readonly bundleDir: string };
  readonly config: Readonly<Record<string, McpConfigValue>>;
}

// MCPB templates: `${__dirname}`, `${HOME}` and its folders, the path separator as
// `${pathSeparator}` or `${/}`, and `${user_config.KEY}`.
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
    ["pathSeparator", platform === "win32" ? "\\" : "/"],
    ["/", platform === "win32" ? "\\" : "/"],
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

/** A header that carries a key: declared secret, built from a secret, or named as a credential. */
const carriesKey = (header: ServerJsonKeyValue) =>
  asBoolean(header.input.isSecret) === true ||
  looksLikeMcpCredential(header.name) ||
  placeholderKeys(header.template ?? "").some(
    (key) => asBoolean(asRecord(header.variables[key])?.isSecret) === true,
  );

const resolveRemote = (value: ServerJsonRemote, values: ConfiguredValues): McpConnection => {
  const headers = value.headers.flatMap((header) => {
    const resolved = resolveValue(header, values.text);
    return resolved === "" ? [] : [{ header, resolved }];
  });
  return {
    kind: "http",
    url: substitute(value.url.template ?? "", values.text, encodeURIComponent),
    headers: Object.fromEntries(headers.map(({ header, resolved }) => [header.name, resolved])),
    keyed: headers.some(({ header }) => carriesKey(header)),
  };
};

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
  const parsed = parseSource(entry.source);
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
