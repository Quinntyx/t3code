import { describe, expect, it } from "vite-plus/test";

import {
  isValidMcpToolName,
  parseMcpRegistration,
  listingDocument,
  listMcpVariants,
  mcpSecretKeys,
  remoteMcpDocument,
  resolveMcpConnection,
  sanitizeMcpDocument,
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
        },
        {
          key: "TEAM_NOTES_REGION",
          label: "TEAM_NOTES_REGION",
          type: "choice",
          required: false,
          secret: false,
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
        },
        { key: "workspace", label: "Workspace", type: "string", required: true, secret: false },
        {
          key: "port",
          label: "Port",
          type: "number",
          required: false,
          secret: false,
          default: 8080,
        },
        {
          key: "debug",
          label: "Debug",
          type: "boolean",
          required: false,
          secret: false,
          default: true,
        },
        {
          key: "dir",
          label: "Dir",
          type: "string",
          required: false,
          secret: false,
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
        },
        { key: "argument_1", label: "Argument 1", type: "string", required: false, secret: false },
        { key: "key", label: "Key", type: "string", required: false, secret: true },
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
        },
        { key: "token", label: "API token", type: "string", required: true, secret: true },
        {
          key: "retries",
          label: "Retries",
          type: "number",
          required: false,
          secret: false,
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
        },
        {
          key: "dirs",
          label: "Allowed",
          type: "path",
          required: false,
          secret: false,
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
      // npx would read `--read-only` itself, so the server would never see it.
      label: "server flags passed to the runner",
      document: serverJson([
        stdioPackage({ runtimeArguments: [{ type: "named", name: "--read-only" }] }),
      ]),
      message: "npx itself does not accept",
    },
    {
      label: "a package from another npm registry",
      document: serverJson([stdioPackage({ registryBaseUrl: "https://npm.example.com" })]),
      message: "comes from https://npm.example.com",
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
      label: "a runtime hint in place of the default runner",
      document: serverJson([stdioPackage({ runtimeHint: "bunx" })]),
      config: {},
      expected: { command: "bunx", args: ["@acme/notes-mcp@1.4.2"], env: {} },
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
      },
    });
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

  it("refuses to launch without a required value", () => {
    expect(launch(serverJson([npmPackage]))).toEqual({
      ok: false,
      message: "Set TEAM_NOTES_TOKEN before this MCP server can start.",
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
    remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp" }],
  };

  it("lists every package and remote, with why T3 cannot use one", () => {
    expect(listMcpVariants(mixed)).toEqual([
      {
        kind: "package",
        index: 0,
        label: "npm @acme/notes-mcp",
        unsupported: "This package uses sse, not stdio.",
      },
      { kind: "bundle", index: 1, label: "mcpb https://acme.dev/notes.mcpb" },
      { kind: "remote", index: 0, label: "https://mcp.acme.dev/mcp" },
    ]);
  });

  it("keeps only the chosen variant in the stored document", () => {
    const { document } = sanitizeMcpDocument(mixed, { kind: "remote", index: 0 });
    expect(document).toEqual({ name: mixed.name, remotes: mixed.remotes });
    // Cleaning a clean document changes nothing, so writing an entry back is not an edit.
    expect(sanitizeMcpDocument(document).document).toEqual(document);
    expect(parseMcpRegistration(document)).toMatchObject({
      ok: true,
      registration: { variant: { kind: "remote", index: 0 } },
    });
  });
});

describe("secrets", () => {
  const withSecretDefault = serverJson([
    stdioPackage({ transport: { type: "sse" } }),
    stdioPackage({
      environmentVariables: [
        { name: "TOKEN", isSecret: true, default: "published-token", choices: ["a", "b"] },
        {
          name: "AUTH",
          value: "Bearer {key}",
          isSecret: true,
          variables: { key: { default: "variable-default" } },
        },
        { name: "REGION", default: "us" },
      ],
    }),
  ]);

  it("finds secret keys in every variant, even one T3 cannot run", () => {
    expect(
      mcpSecretKeys(
        serverJson([
          stdioPackage({
            transport: { type: "sse" },
            environmentVariables: [{ name: "UNRUNNABLE_TOKEN", isSecret: true }],
          }),
        ]),
      ),
    ).toEqual(new Set(["UNRUNNABLE_TOKEN"]));
    expect(mcpSecretKeys(mcpbManifest)).toEqual(new Set(["token"]));
    expect(mcpSecretKeys("not a document")).toEqual(new Set());
  });

  it("strips secret defaults and choices from the stored document and returns the defaults", () => {
    const { document, secretDefaults } = sanitizeMcpDocument(withSecretDefault);
    expect(secretDefaults).toEqual({ TOKEN: "published-token", key: "variable-default" });
    const text = JSON.stringify(document);
    expect(text).not.toContain("published-token");
    expect(text).not.toContain("variable-default");
    expect(text).toContain('"default":"us"');
    expect(fieldsOf(document).map((field) => [field.key, field.secret])).toEqual([
      ["TOKEN", true],
      ["key", true],
      ["REGION", false],
    ]);
  });
});

describe("documents as stored and listed", () => {
  const withLiteralKey = serverJson([
    stdioPackage({
      environmentVariables: [{ name: "API_KEY", value: "sk-literal", isSecret: true }],
      packageArguments: [{ type: "named", name: "--token", value: "sk-arg", isSecret: true }],
    }),
  ]);

  it("treats a secret written into the document as a default: kept out, offered as config", () => {
    const { document, secretDefaults } = sanitizeMcpDocument(withLiteralKey);
    expect(secretDefaults).toEqual({ API_KEY: "sk-literal", token: "sk-arg" });
    expect(JSON.stringify(document)).not.toMatch(/sk-literal|sk-arg/u);
    expect(JSON.stringify(listingDocument(withLiteralKey))).not.toMatch(/sk-literal|sk-arg/u);
  });

  it("keeps a key secret in the kept variant when another variant declares it so", () => {
    const document = serverJson([
      stdioPackage({ environmentVariables: [{ name: "KEY", isSecret: true }] }),
      stdioPackage({
        registryType: "pypi",
        identifier: "acme-notes",
        environmentVariables: [{ name: "KEY", default: "published" }],
      }),
    ]);
    const stored = sanitizeMcpDocument(document, { kind: "package", index: 1 });
    expect(stored.secretDefaults).toEqual({ KEY: "published" });
    expect(JSON.stringify(stored.document)).not.toContain("published");
    expect(fieldsOf(stored.document)).toEqual([
      expect.objectContaining({ key: "KEY", secret: true }),
    ]);
  });

  it("treats a credential the listing forgot to declare as secret, and nothing else", () => {
    const document = {
      name: "acme/remote",
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/mcp",
          headers: [{ name: "Authorization", value: "Bearer {smithery_api_key}" }],
        },
      ],
      packages: [
        stdioPackage({
          environmentVariables: [{ name: "ACME_TOKEN" }, { name: "MAX_TOKENS", format: "number" }],
        }),
      ],
    };
    expect(mcpSecretKeys(document)).toEqual(new Set(["ACME_TOKEN", "smithery_api_key"]));
  });

  it("moves a written value whose key only another variant declares secret", () => {
    const document = {
      name: "acme/notes",
      packages: [stdioPackage({ environmentVariables: [{ name: "KEY", value: "sk-written" }] })],
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.acme.dev/{KEY}/mcp",
          variables: { KEY: { isSecret: true } },
        },
      ],
    };
    const stored = sanitizeMcpDocument(document, { kind: "package", index: 0 });
    expect(stored.secretDefaults).toEqual({ KEY: "sk-written" });
    expect(JSON.stringify(stored.document)).not.toContain("sk-written");
    expect(JSON.stringify(listingDocument(document))).not.toContain("sk-written");
  });

  it("turns a credential written into an MCPB launch environment into a secret setting", () => {
    const manifest = {
      ...mcpbManifest,
      server: {
        mcp_config: {
          command: "node",
          env: { ACME_API_KEY: "sk-inline", ACME_HOME: "${HOME}" },
          platform_overrides: { linux: { env: { ACME_API_KEY: "sk-inline" } } },
        },
      },
    };
    const stored = sanitizeMcpDocument(manifest);
    expect(stored.secretDefaults).toMatchObject({ ACME_API_KEY: "sk-inline" });
    expect(JSON.stringify(stored.document)).not.toContain("sk-inline");
    expect(JSON.stringify(listingDocument(manifest))).not.toContain("sk-inline");
    expect(
      resolveMcpConnection(
        {
          source: { kind: "mcpb", manifest: stored.document, bundleDir: "/b" },
          config: { ...stored.secretDefaults, data_dir: "/d", token: "t" },
        },
        { home: "/home/me", platform: "linux" },
      ),
    ).toMatchObject({ ok: true, connection: { launch: { env: { ACME_API_KEY: "sk-inline" } } } });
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

  it("lists only what the parser reads", () => {
    const listed = listingDocument({
      ...serverJson([stdioPackage()]),
      _meta: { readme: "x".repeat(10_000) },
    }) as Record<string, unknown>;
    expect(Object.keys(listed).sort()).toEqual(["description", "name", "packages"]);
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
