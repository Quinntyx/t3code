import { describe, expect, it } from "vite-plus/test";

import {
  isValidMcpToolName,
  parseMcpRegistration,
  isNewerMcpVersion,
  listMcpVariants,
  mcpBundleFileName,
  mcpDocumentOptions,
  mcpRegistrationView,
  remoteMcpDocument,
  resolveMcpConnection,
  visibleMcpConfig,
  type McpConfigValue,
} from "./mcpRegistration.ts";

const serverJson = (packages: ReadonlyArray<unknown>) => ({
  schemaVersion: "2025-09-29",
  name: "io.acme/team-notes",
  description: "Search the team's notes.",
  packages,
});

const stdioPackage = (overrides: Record<string, unknown> = {}) => ({
  registryType: "npm",
  identifier: "@acme/notes-mcp",
  version: "1.4.2",
  transport: { type: "stdio" },
  ...overrides,
});

const npmPackage = stdioPackage({
  identifier: "@acme/team-notes-mcp",
  environmentVariables: [
    {
      name: "TEAM_NOTES_TOKEN",
      description: "Workspace API token.",
      isRequired: true,
      isSecret: true,
    },
    { name: "TEAM_NOTES_REGION", default: "us", choices: ["us", "eu"] },
    { name: "TEAM_NOTES_HOME", format: "filepath" },
  ],
  packageArguments: [{ type: "named", name: "--cache", value: "{TEAM_NOTES_HOME}" }],
});

const argumentsPackage = stdioPackage({
  // Declared optional here and required by `--auth` below: the shared field must be required.
  environmentVariables: [
    { name: "NOTES_KEY", value: "{api_key}", variables: { api_key: { description: "API key." } } },
  ],
  packageArguments: [
    { type: "positional", valueHint: "workspace", isRequired: true },
    // No valueHint, but a format and a default: it takes a value, unlike a bare flag.
    { type: "named", name: "--port", format: "number", default: "8080" },
    { type: "named", name: "--stdio" },
    {
      type: "named",
      name: "--auth",
      value: "Bearer {api_key}",
      // The template's own flags cover the variable it is built from.
      isSecret: true,
      isRequired: true,
      variables: { api_key: { description: "API key." } },
    },
    { type: "named", name: "--debug", valueHint: "debug", format: "boolean", default: "true" },
    { type: "named", name: "--allow", valueHint: "dir", isRepeated: true },
  ],
});

const mcpbManifest = {
  manifest_version: "0.2",
  name: "acme-notes",
  display_name: "Acme Notes",
  description: "Notes as MCP.",
  server: {
    mcp_config: {
      command: "node",
      args: [
        "${__dirname}/dist/index.js",
        "--data",
        "${user_config.data_dir}",
        "${user_config.dirs}",
        "--verbose=${user_config.verbose}",
      ],
      env: { ACME_TOKEN: "${user_config.token}", ACME_HOME: "${HOME}" },
      platform_overrides: {
        linux: { command: "/usr/bin/node", env: { LD_LIBRARY_PATH: "./lib" } },
        win32: { command: "node.exe" },
      },
    },
  },
  user_config: {
    data_dir: {
      type: "directory",
      title: "Data folder",
      description: "Where notes live.",
      required: true,
    },
    token: { type: "string", title: "API token", sensitive: true, required: true },
    retries: { type: "number", title: "Retries", default: 3, min: 0, max: 10 },
    verbose: { type: "boolean", title: "Verbose logging" },
    dirs: { type: "directory", title: "Allowed", multiple: true, default: ["${HOME}/Desktop"] },
  },
};

const fieldsOf = (document: unknown) => {
  const result = parseMcpRegistration(document);
  if (!result.ok) throw new Error(result.message);
  return result.registration.fields;
};

describe("parseMcpRegistration", () => {
  it.each([
    {
      label: "server.json environment variables and a template argument",
      document: serverJson([npmPackage]),
      fields: [
        {
          key: "TEAM_NOTES_TOKEN",
          label: "TEAM_NOTES_TOKEN",
          description: "Workspace API token.",
          type: "string",
          required: true,
          secret: true,
          masked: true,
        },
        {
          key: "TEAM_NOTES_REGION",
          label: "TEAM_NOTES_REGION",
          type: "choice",
          required: false,
          secret: false,
          masked: false,
          default: "us",
          choices: ["us", "eu"],
        },
        // The template names the same variable, which the environment variable already declared.
        {
          key: "TEAM_NOTES_HOME",
          label: "TEAM_NOTES_HOME",
          type: "path",
          required: false,
          secret: false,
          masked: false,
        },
      ],
    },
    {
      label: "server.json arguments, with typed defaults and no field for a bare flag",
      document: serverJson([argumentsPackage]),
      fields: [
        {
          key: "api_key",
          label: "Api Key",
          description: "API key.",
          type: "string",
          required: true,
          secret: true,
          masked: true,
        },
        {
          key: "workspace",
          label: "Workspace",
          type: "string",
          required: true,
          secret: false,
          masked: false,
        },
        {
          key: "port",
          label: "Port",
          type: "number",
          required: false,
          secret: false,
          masked: false,
          default: 8080,
        },
        {
          key: "debug",
          label: "Debug",
          type: "boolean",
          required: false,
          secret: false,
          masked: false,
          default: true,
        },
        {
          key: "dir",
          label: "Dir",
          type: "string",
          required: false,
          secret: false,
          masked: false,
          multiple: true,
        },
      ],
    },
    {
      label: "unhinted runtime and package arguments, kept apart, and a secret flag",
      document: serverJson([
        stdioPackage({
          registryType: "oci",
          identifier: "ghcr.io/acme/notes:1",
          runtimeArguments: [{ type: "positional" }],
          packageArguments: [
            { type: "positional" },
            { type: "named", name: "--key", isSecret: true },
          ],
        }),
      ]),
      fields: [
        {
          key: "runtime_argument_1",
          label: "Runtime Argument 1",
          type: "string",
          required: false,
          secret: false,
          masked: false,
        },
        {
          key: "argument_1",
          label: "Argument 1",
          type: "string",
          required: false,
          secret: false,
          masked: false,
        },
        { key: "key", label: "Key", type: "string", required: false, secret: true, masked: true },
      ],
    },
    {
      label: "MCPB user_config",
      document: mcpbManifest,
      fields: [
        {
          key: "data_dir",
          label: "Data folder",
          description: "Where notes live.",
          type: "path",
          required: true,
          secret: false,
          masked: false,
        },
        {
          key: "token",
          label: "API token",
          type: "string",
          required: true,
          secret: true,
          masked: true,
        },
        {
          key: "retries",
          label: "Retries",
          type: "number",
          required: false,
          secret: false,
          masked: false,
          default: 3,
          min: 0,
          max: 10,
        },
        {
          key: "verbose",
          label: "Verbose logging",
          type: "boolean",
          required: false,
          secret: false,
          masked: false,
        },
        {
          key: "dirs",
          label: "Allowed",
          type: "path",
          required: false,
          secret: false,
          masked: false,
          default: ["${HOME}/Desktop"],
          multiple: true,
        },
      ],
    },
  ])("reads the fields from $label", ({ document, fields }) => {
    expect(fieldsOf(document)).toEqual(fields);
  });

  it("names the server from its document", () => {
    expect(parseMcpRegistration(serverJson([npmPackage]))).toMatchObject({
      ok: true,
      registration: { name: "io.acme/team-notes", sourceKind: "server.json" },
    });
    expect(parseMcpRegistration(mcpbManifest)).toMatchObject({
      ok: true,
      registration: { name: "Acme Notes", description: "Notes as MCP.", sourceKind: "mcpb" },
    });
  });

  it.each([
    { label: "a non-object", document: [], message: "Paste a server.json" },
    {
      label: "a nameless server.json",
      document: { packages: [stdioPackage()] },
      message: "no name",
    },
    {
      label: "a remote whose host is a template",
      document: remoteMcpDocument("https://{tenant}.acme.dev/mcp", "acme/remote"),
      message: "leaves its host to be filled in",
    },
    {
      label: "an SSE remote",
      document: { name: "acme/remote", remotes: [{ type: "sse", url: "https://acme.dev/sse" }] },
      message: "uses sse, not streamable-http",
    },
    {
      label: "a plain http remote on another machine",
      document: remoteMcpDocument("http://acme.dev/mcp", "acme/remote"),
      message: "must use https",
    },
    {
      label: "a non-stdio package",
      document: serverJson([stdioPackage({ transport: { type: "streamable-http" } })]),
      message: "uses streamable-http, not stdio",
    },
    {
      label: "an unknown registry",
      document: serverJson([stdioPackage({ registryType: "nuget" })]),
      message: "Packages from nuget are not supported",
    },
    {
      label: "a package without an identifier",
      document: serverJson([stdioPackage({ identifier: " " })]),
      message: "no identifier",
    },
    {
      label: "an MCPB manifest without a command",
      document: { ...mcpbManifest, server: { mcp_config: { command: " " } } },
      message: "no server.mcp_config command",
    },
  ])("refuses $label", ({ document, message }) => {
    const result = parseMcpRegistration(document);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.message).toContain(message);
  });

  // Judgement on what a directory offers; a document the user pasted runs as written, as on main.
  it.each([
    {
      // npx would read `--read-only` itself, so the server would never see it.
      label: "server flags passed to the runner",
      document: serverJson([
        stdioPackage({ runtimeArguments: [{ type: "named", name: "--read-only" }] }),
      ]),
      message: "npx itself does not accept",
    },
    {
      // The hint becomes the command T3 runs, so it cannot name an arbitrary program.
      label: "a runtime hint other than the registry's runner",
      document: serverJson([stdioPackage({ runtimeHint: "sh" })]),
      message: "runs with sh, not npx",
    },
    {
      label: "a package from another npm registry",
      document: serverJson([stdioPackage({ registryBaseUrl: "https://npm.example.com" })]),
      message: "comes from a registry other than npm's default",
    },
    {
      label: "a package that repeats its own launch command",
      document: serverJson([
        stdioPackage({
          registryType: "pypi",
          identifier: "serena",
          packageArguments: [{ type: "positional", value: "uvx" }],
        }),
      ]),
      message: "repeats its own launch command",
    },
  ])("does not offer a listing with $label", ({ document, message }) => {
    const result = parseMcpRegistration(document, undefined, { listing: true });
    expect(result.ok ? "" : result.message).toContain(message);
    expect(parseMcpRegistration(document).ok).toBe(true);
  });
});

describe("resolveMcpConnection", () => {
  const launch = (document: unknown, config: Record<string, McpConfigValue> = {}) =>
    resolveMcpConnection(
      { source: { kind: "server.json", document }, config },
      { home: "/home/me", platform: "linux" },
    );

  it.each([
    {
      label: "an npm package, dropping the flag of an unset optional template",
      document: serverJson([npmPackage]),
      config: { TEAM_NOTES_TOKEN: "s3cret" },
      expected: {
        command: "npx",
        args: ["-y", "@acme/team-notes-mcp@1.4.2"],
        env: { TEAM_NOTES_TOKEN: "s3cret", TEAM_NOTES_REGION: "us" },
      },
    },
    {
      label: "an npm package with its template filled",
      document: serverJson([npmPackage]),
      config: { TEAM_NOTES_TOKEN: "s3cret", TEAM_NOTES_HOME: "/notes" },
      expected: {
        command: "npx",
        args: ["-y", "@acme/team-notes-mcp@1.4.2", "--cache", "/notes"],
        env: { TEAM_NOTES_TOKEN: "s3cret", TEAM_NOTES_REGION: "us", TEAM_NOTES_HOME: "/notes" },
      },
    },
    {
      label: "positional, named, bare, template and repeated arguments",
      document: serverJson([argumentsPackage]),
      config: { workspace: "team", api_key: "k", dir: ["/a", "/b"] },
      expected: {
        command: "npx",
        args: [
          "-y",
          "@acme/notes-mcp@1.4.2",
          "team",
          "--port",
          "8080",
          "--stdio",
          "--auth",
          "Bearer k",
          "--debug",
          "true",
          "--allow",
          "/a",
          "--allow",
          "/b",
        ],
        env: { NOTES_KEY: "k" },
      },
    },
    {
      label: "the first runnable package, on its own runner",
      document: serverJson([
        stdioPackage({ transport: { type: "sse" } }),
        stdioPackage({ registryType: "pypi", identifier: "acme-notes", version: "2.0" }),
      ]),
      config: {},
      expected: { command: "uvx", args: ["acme-notes==2.0"], env: {} },
    },
    {
      label: "an oci image, passing env by name and runtime arguments before the image",
      document: serverJson([
        stdioPackage({
          registryType: "oci",
          identifier: "ghcr.io/acme/notes:1",
          environmentVariables: [{ name: "NOTES_TOKEN", isSecret: true }],
          runtimeArguments: [{ type: "named", name: "--network", value: "host" }],
        }),
      ]),
      config: { NOTES_TOKEN: "t" },
      expected: {
        command: "docker",
        args: [
          "run",
          "-i",
          "--rm",
          "-e",
          "NOTES_TOKEN",
          "--network",
          "host",
          "ghcr.io/acme/notes:1",
        ],
        env: { NOTES_TOKEN: "t" },
      },
    },
    {
      label: "a runner option given as a positional literal",
      document: serverJson([
        stdioPackage({
          runtimeHint: "npx",
          runtimeArguments: [{ type: "positional", value: "-y", valueHint: "noninteractive_mode" }],
        }),
      ]),
      config: {},
      expected: { command: "npx", args: ["-y", "@acme/notes-mcp@1.4.2"], env: {} },
    },
    {
      label: "an unset switch whose name looks like a credential, as declared",
      document: serverJson([
        stdioPackage({ environmentVariables: [{ name: "USE_TOKEN", format: "boolean" }] }),
      ]),
      config: {},
      expected: {
        command: "npx",
        args: ["-y", "@acme/notes-mcp@1.4.2"],
        env: { USE_TOKEN: "false" },
      },
    },
    {
      // As main launched it: a value saved empty stays empty.
      label: "an optional value saved empty, without its default",
      document: serverJson([
        stdioPackage({ environmentVariables: [{ name: "LOG_LEVEL", default: "info" }] }),
      ]),
      config: { LOG_LEVEL: "" },
      expected: { command: "npx", args: ["-y", "@acme/notes-mcp@1.4.2"], env: {} },
    },
    {
      label: "a PyPI package whose version is the latest tag, unpinned",
      document: serverJson([
        stdioPackage({ registryType: "pypi", identifier: "acme-notes", version: "latest" }),
      ]),
      config: {},
      expected: { command: "uvx", args: ["acme-notes"], env: {} },
    },
  ])("launches $label", ({ document, config, expected }) => {
    expect(launch(document, config)).toEqual({
      ok: true,
      connection: { kind: "stdio", launch: expected },
    });
  });

  it("connects to a remote with its URL and header templates filled", () => {
    const document = {
      name: "io.acme/notes",
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/{team}/mcp",
          variables: { team: { isRequired: true } },
          headers: [
            {
              name: "Authorization",
              value: "Bearer {api_key}",
              variables: { api_key: { isSecret: true, isRequired: true } },
            },
            { name: "X-Optional" },
          ],
        },
      ],
    };
    expect(launch(document, { team: "a b", api_key: "k" })).toEqual({
      ok: true,
      connection: {
        kind: "http",
        url: "https://mcp.acme.dev/a%20b/mcp",
        headers: { Authorization: "Bearer k" },
        keyed: true,
      },
    });
    // A declared secret header carries a key whatever it is called; an open endpoint none.
    const subscription = {
      name: "io.acme/notes",
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/mcp",
          headers: [{ name: "Ocp-Apim-Subscription-Key", isSecret: true }],
        },
      ],
    };
    expect(launch(subscription, { "Ocp-Apim-Subscription-Key": "k" })).toMatchObject({
      connection: { keyed: true },
    });
    expect(launch(subscription)).toMatchObject({ connection: { keyed: false } });
  });

  it("launches an MCPB manifest from its bundle directory", () => {
    expect(
      resolveMcpConnection(
        {
          source: { kind: "mcpb", manifest: mcpbManifest, bundleDir: "/bundles/notes" },
          // A secret is passed exactly as typed, even when it looks like a substitution.
          config: { data_dir: "${HOME}/notes", token: "${HOME}-token" },
        },
        { home: "/home/me", platform: "linux" },
      ),
    ).toMatchObject({
      ok: true,
      connection: {
        kind: "stdio",
        launch: {
          command: "/usr/bin/node",
          // The list default expands to one argument per item, with `${HOME}` resolved.
          // An unset switch launches as off, as the form shows it.
          args: [
            "/bundles/notes/dist/index.js",
            "--data",
            "/home/me/notes",
            "/home/me/Desktop",
            "--verbose=false",
          ],
          // The platform's env adds to the base env rather than replacing it.
          env: { ACME_TOKEN: "${HOME}-token", ACME_HOME: "/home/me", LD_LIBRARY_PATH: "./lib" },
          cwd: "/bundles/notes",
        },
      },
    });
  });

  it("expands a default whose name only reads as a credential, as main did", () => {
    const manifest = {
      ...mcpbManifest,
      user_config: {
        token_cache: { type: "string", title: "Token cache", default: "${HOME}/cache" },
      },
      server: {
        mcp_config: { command: "node", args: ["--cache", "${user_config.token_cache}"] },
      },
    };
    const parsed = parseMcpRegistration(manifest);
    // Entered as a secret, since its name reads as one, but launched as declared.
    expect(parsed.ok && parsed.registration.fields[0]).toMatchObject({
      secret: false,
      masked: true,
    });
    expect(
      resolveMcpConnection(
        { source: { kind: "mcpb", manifest, bundleDir: "/b" }, config: {} },
        { home: "/home/me", platform: "linux" },
      ),
    ).toMatchObject({ ok: true, connection: { launch: { args: ["--cache", "/home/me/cache"] } } });
  });

  it("fills the path separator a bundle names its files with", () => {
    const manifest = {
      ...mcpbManifest,
      server: {
        mcp_config: { command: "node", args: ["${__dirname}${/}dist${pathSeparator}index.js"] },
      },
    };
    expect(
      resolveMcpConnection(
        {
          source: { kind: "mcpb", manifest, bundleDir: "C:\\b" },
          config: { data_dir: "d", token: "t" },
        },
        { home: "C:\\Users\\me", platform: "win32" },
      ),
    ).toMatchObject({ ok: true, connection: { launch: { args: ["C:\\b\\dist\\index.js"] } } });
  });

  it("refuses to launch without a required value, and launches a required switch left unset as off", () => {
    expect(launch(serverJson([npmPackage]))).toEqual({
      ok: false,
      message: "Set TEAM_NOTES_TOKEN before this MCP server can start.",
    });
    const withSwitch = stdioPackage({
      environmentVariables: [{ name: "READ_ONLY", format: "boolean", isRequired: true }],
    });
    expect(launch(serverJson([withSwitch]))).toMatchObject({
      ok: true,
      connection: { launch: { env: { READ_ONLY: "false" } } },
    });
    // Declared secret, it is entered as text but still launches as a switch would.
    const secretSwitch = stdioPackage({
      environmentVariables: [
        { name: "TLS_VERIFY", format: "boolean", isRequired: true, isSecret: true },
      ],
    });
    expect(launch(serverJson([secretSwitch]))).toMatchObject({
      ok: true,
      connection: { launch: { env: { TLS_VERIFY: "false" } } },
    });
  });
});

describe("variants", () => {
  const mixed = {
    name: "io.acme/notes",
    packages: [
      stdioPackage({ transport: { type: "sse" } }),
      {
        registryType: "mcpb",
        identifier: "https://acme.dev/notes.mcpb",
        fileSha256: "ab".repeat(32),
        transport: { type: "stdio" },
      },
    ],
    remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/s/sk-in-path/mcp" }],
  };

  it("lists every package and remote, with why T3 cannot use one", () => {
    expect(listMcpVariants(mixed)).toEqual([
      {
        kind: "package",
        index: 0,
        label: "npm @acme/notes-mcp",
        key: "package npm @acme/notes-mcp",
        unsupported: "This package uses sse, not stdio.",
      },
      { kind: "bundle", index: 1, label: "mcpb notes.mcpb", key: "bundle" },
      // A remote is named by its origin: its path or query can carry a key.
      {
        kind: "remote",
        index: 0,
        label: "https://mcp.acme.dev",
        key: expect.stringMatching(/^remote [0-9a-f]{16}$/u),
      },
    ]);
  });

  it("runs a package rather than a bundle when no variant is named", () => {
    const document = serverJson([
      {
        registryType: "mcpb",
        identifier: "https://acme.dev/notes-linux-x64.mcpb",
        transport: { type: "stdio" },
      },
      stdioPackage(),
    ]);
    expect(parseMcpRegistration(document)).toMatchObject({
      ok: true,
      registration: { variant: { kind: "package", index: 1 } },
    });
  });
});

describe("what clients are shown", () => {
  const document = {
    name: "acme/notes",
    packages: [
      stdioPackage({
        environmentVariables: [
          { name: "API_KEY", value: "sk-literal" },
          { name: "REGION", default: "eu-west-1" },
          { name: "PORT", format: "number", default: "8080" },
          { name: "ROOT", format: "filepath", default: "/srv/notes" },
          { name: "MODE", choices: ["fast", "safe"], default: "safe" },
          { name: "PORTS", format: "number", isRepeated: true },
        ],
      }),
    ],
    remotes: [
      {
        type: "streamable-http",
        url: "https://mcp.acme.dev/s/sk-in-path/mcp",
        headers: [{ name: "X-Team", value: "sk-header" }],
      },
    ],
  };

  it("lists variants and their settings without any text value from the listing", () => {
    const options = mcpDocumentOptions(document, { kind: "registry", version: "1.0.0" }, "1.0.0");
    const text = JSON.stringify(options);
    for (const value of ["sk-literal", "eu-west-1", "sk-in-path", "sk-header"]) {
      expect(text).not.toContain(value);
    }
    expect(
      options[0]?.fields?.map((field) => [field.key, field.default, field.hasDefault]),
    ).toEqual(
      // A fixed value is part of the document, not a setting.
      [
        ["REGION", undefined, true],
        ["PORT", 8080, true],
        ["ROOT", undefined, true],
        ["MODE", "safe", true],
        ["PORTS", undefined, false],
      ],
    );
  });

  it("shows only configured values whose type cannot carry a credential", () => {
    const parsed = parseMcpRegistration(document, { kind: "package", index: 0 });
    expect(
      parsed.ok &&
        visibleMcpConfig(parsed.registration.fields, {
          REGION: "eu-west-2",
          PORT: 9090,
          ROOT: "/data",
          MODE: "fast",
          // A list is not checked item by item, so a list of numbers could hold any text.
          PORTS: ["sk-not-a-number"],
        }),
    ).toEqual({ PORT: 9090, MODE: "fast" });
    // A value that is not one of the choices is not a choice, so it stays hidden.
    expect(
      parsed.ok && visibleMcpConfig(parsed.registration.fields, { MODE: "sk-not-a-choice" }),
    ).toEqual({});
  });

  it("names a registered remote by its origin and keeps the variant it runs", () => {
    const view = mcpRegistrationView({
      kind: "server.json",
      document,
      variant: { kind: "remote", index: 0 },
    });
    expect(view.remoteOrigin).toBe("https://mcp.acme.dev");
    expect(JSON.stringify(view)).not.toMatch(/sk-/u);
    expect(mcpRegistrationView({ kind: "server.json", document: "••••••" }).error).toBeDefined();
  });
});

describe("isValidMcpToolName", () => {
  it.each([
    { name: "notes", valid: true },
    { name: "team_notes-2", valid: true },
    { name: "Notes", valid: false },
    { name: "2notes", valid: false },
    { name: "notes.v2", valid: false },
    { name: "n".repeat(21), valid: false },
  ])("$name is valid: $valid", ({ name, valid }) => {
    expect(isValidMcpToolName(name)).toBe(valid);
  });
});

describe("isNewerMcpVersion", () => {
  it.each([
    { candidate: "1.1.0", installed: "1.0.0", newer: true },
    { candidate: "1.0.0", installed: "1.0.0", newer: false },
    // A registry that withdraws a release lists an older one as latest; that is not an update.
    { candidate: "0.9.0", installed: "1.0.0", newer: false },
    { candidate: "1.10.0", installed: "1.9.0", newer: true },
    { candidate: "v2.0.0", installed: "1.9.0", newer: true },
    { candidate: "1.1.0", installed: "1.1.0-rc.1", newer: true },
    { candidate: "1.1.0-beta.10", installed: "1.1.0-beta.2", newer: true },
    { candidate: "1.0.0-rc.1", installed: "1.0.0", newer: false },
    // A tag semver cannot read has no order, so neither way is an update.
    { candidate: "nightly-2", installed: "nightly-1", newer: false },
    { candidate: "release-1.2", installed: "release-1.3", newer: false },
  ])("calls $candidate over $installed newer: $newer", ({ candidate, installed, newer }) => {
    expect(isNewerMcpVersion(candidate, installed)).toBe(newer);
  });
});

describe("mcpDocumentOptions", () => {
  it("keys a variant by what it runs, not by how it is labelled or versioned", () => {
    const keys = (document: unknown) => listMcpVariants(document).map((variant) => variant.key);
    const image = (identifier: string) => ({
      name: "io.acme/notes",
      packages: [{ registryType: "oci", identifier, transport: { type: "stdio" } }],
    });
    expect(keys(image("ghcr.io/acme/notes:1.2.0"))).toEqual(
      keys(image("ghcr.io/acme/notes:1.3.0")),
    );
    expect(keys(image("localhost:5000/acme/notes@sha256:ab12"))).toEqual(
      keys(image("localhost:5000/acme/notes")),
    );
    // A tag that names a flavour stays in the key, so flavours are never one another's update.
    expect(keys(image("ghcr.io/acme/notes:1.2.0-readonly"))).toEqual(
      keys(image("ghcr.io/acme/notes:1.3.0-readonly")),
    );
    expect(
      new Set(
        ["1.2.0", "1.2.0-readonly", "edge", "stable"].map(
          (tag) => keys(image(`ghcr.io/acme/notes:${tag}`))[0],
        ),
      ).size,
    ).toBe(4);
    // Two endpoints on one host share a label, never a key, and the key shows neither path; one
    // that takes a key is another way to run than the same address without one.
    const team = keys({
      name: "io.acme/notes",
      remotes: [
        { type: "streamable-http", url: "https://mcp.acme.dev/team/mcp" },
        { type: "streamable-http", url: "https://mcp.acme.dev/personal/mcp" },
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/team/mcp",
          headers: [{ name: "Authorization", isSecret: true }],
        },
      ],
    });
    expect(new Set(team).size).toBe(3);
    expect(team.join(" ")).not.toContain("team");
  });

  it("offers bundles published one per platform as one option, pinned to the artifact", () => {
    const document = {
      name: "io.acme/native",
      packages: ["linux-x64", "darwin-arm64"].map((platform) => ({
        registryType: "mcpb",
        identifier: `https://downloads.acme.dev/native-${platform}.mcpb`,
        transport: { type: "stdio" },
      })),
      remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp" }],
    };
    const artifact = { kind: "registry", version: "1.0.0" } as const;
    expect(
      mcpDocumentOptions(document, artifact, "1.0.0").map((option) => [
        option.kind,
        option.key,
        option.variant,
        option.artifact,
        option.version,
      ]),
    ).toEqual([
      ["bundle", "bundle listed", { kind: "bundle", index: 0 }, artifact, "1.0.0"],
      [
        "remote",
        listMcpVariants(document)[2]?.key,
        { kind: "remote", index: 0 },
        artifact,
        "1.0.0",
      ],
    ]);
    // Every platform's file is listed, for each environment to pick its own.
    expect(mcpDocumentOptions(document, artifact, "1.0.0")[0]?.files).toEqual([
      "native-linux-x64.mcpb",
      "native-darwin-arm64.mcpb",
    ]);
    // A file is named by its address's path, not by a query that holds a `/`.
    expect(mcpBundleFileName("https://dl.acme.dev/svc-win32-x64.mcpb?return=/ready")).toBe(
      "svc-win32-x64.mcpb",
    );
  });
});
