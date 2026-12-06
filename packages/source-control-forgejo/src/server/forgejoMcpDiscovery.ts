import { McpCatalogError } from "@t3tools/contracts";
import {
  MCP_DISCOVERY_INSPECT_LIMIT,
  MCP_DISCOVERY_PAGE_SIZE,
  MCP_DISCOVERY_SCAN_LIMIT,
  type SourceControlMcpDiscovery,
  type SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import {
  isMcpbManifest,
  MAX_ROOT_FILE_BYTES,
  matchesMcpQuery,
  mcpbAssetNames,
  parseRootJson,
} from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ForgejoCli from "./ForgejoCli.ts";

const PAGE_SIZE = 50;

/** Where a call resumes the account's listing: one page, and the index it reached in it. */
interface Position {
  readonly page: number;
  readonly offset: number;
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asJson = (text: string | undefined): unknown | undefined => {
  if (text === undefined || Buffer.byteLength(text) > MAX_ROOT_FILE_BYTES) return undefined;
  const parsed = parseJson(text);
  return Option.isSome(parsed) ? parsed.value : undefined;
};

const errorReason = (error: unknown): string | undefined => {
  const reason = asRecord(error)?.reason;
  return typeof reason === "string" ? reason : undefined;
};

const failure = (error: unknown, message: string) =>
  new McpCatalogError({
    reason: errorReason(error) === "not-found" ? "not-found" : "unavailable",
    message,
  });

interface HostLogin {
  readonly host: string;
  /** The login's server URL, without a trailing slash and including any URL mount. */
  readonly url: string;
  readonly command: "fj" | "tea";
  readonly name: string;
}

const decodeCursor = (raw: string | undefined): Readonly<Record<string, Position>> => {
  if (raw === undefined) return {};
  const decoded = asRecord(
    parseJson(Buffer.from(raw, "base64url").toString("utf8")).pipe(Option.getOrUndefined),
  );
  const positions: Record<string, Position> = {};
  for (const [host, entry] of Object.entries(decoded ?? {})) {
    const position = asRecord(entry);
    const page = position?.page;
    const offset = position?.offset;
    if (
      typeof page === "number" &&
      Number.isInteger(page) &&
      page >= 1 &&
      typeof offset === "number" &&
      Number.isInteger(offset) &&
      offset >= 0
    ) {
      positions[host] = { page, offset };
    }
  }
  return positions;
};

const encodeCursor = (pages: Readonly<Record<string, Position>>): string | null =>
  Object.keys(pages).length === 0 ? null : Buffer.from(JSON.stringify(pages)).toString("base64url");

const latestRelease = (text: string | undefined): SourceControlMcpRepository["release"] => {
  for (const entry of asArray(asJson(text))) {
    const release = asRecord(entry);
    if (release === undefined || release.draft === true) continue;
    const tag = asString(release.tag_name);
    const assetNames = mcpbAssetNames(
      asArray(release.assets).map((asset) => asString(asRecord(asset)?.name)),
    );
    if (tag !== undefined && assetNames.length > 0) return { tag, assetNames };
  }
  return undefined;
};

/** @public */
export const make = Effect.gen(function* () {
  const cli = yield* ForgejoCli.ForgejoCli;
  const listLogins: NonNullable<ForgejoCli.ForgejoCli["Service"]["listLogins"]> =
    cli.listLogins ?? (() => Effect.succeed([]));
  const home = yield* HostProcess.HomeDirectory;
  const httpClient = yield* HttpClient.HttpClient;

  const authenticatedLogins = Effect.gen(function* () {
    const fj = yield* listLogins({ cwd: home, command: "fj" }).pipe(Effect.result);
    const fjLogins = fj._tag === "Success" ? fj.success : [];
    const useTea =
      fjLogins.length === 0 && (fj._tag === "Success" || fj.failure.reason === "missing-cli");
    const teaLogins = useTea
      ? yield* listLogins({ cwd: home, command: "tea" }).pipe(Effect.orElseSucceed(() => []))
      : [];
    const logins: Array<HostLogin> = [];
    const seen = new Set<string>();
    for (const [command, entries] of [
      ["fj", fjLogins],
      ["tea", teaLogins],
    ] as const) {
      for (const login of entries) {
        const parsed = URL.parse(login.url);
        if (parsed === null) continue;
        const host = normalizeHost(parsed.host);
        if (seen.has(host)) continue;
        seen.add(host);
        logins.push({
          host,
          url: login.url.replace(/\/+$/, ""),
          command,
          name: login.name,
        });
      }
    }
    return logins;
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<HostLogin> => []));

  const api = (login: HostLogin, path: string, repository?: string) =>
    cli.api({
      cwd: home,
      host: login.host,
      ...(repository === undefined
        ? // Naming the server itself keeps repository resolution from reading a checkout's remote.
          { hostOnly: true, reference: login.url }
        : { repository, reference: `${login.url}/${repository}` }),
      path,
    });

  const inspectRepository: (
    login: HostLogin,
    repository: Record<string, unknown>,
  ) => Effect.Effect<SourceControlMcpRepository | null> = Effect.fn(
    "ForgejoMcpDiscovery.inspectRepository",
  )(function* (login: HostLogin, repository: Record<string, unknown>) {
    const fullName = asString(repository.full_name);
    if (fullName === undefined) return null;
    const base = `repos/${fullName.split("/").map(encodeURIComponent).join("/")}`;
    const read = (path: string) =>
      api(login, `${base}/${path}`, fullName).pipe(
        Effect.option,
        Effect.map((result) => (Option.isSome(result) ? result.value.stdout : undefined)),
      );
    // The files are read at the head commit, so installing that commit installs what was listed.
    const commit = asString(asRecord(asArray(asJson(yield* read("commits?limit=1")))[0])?.sha);
    if (commit === undefined) return null;
    const ref = encodeURIComponent(commit);
    const [serverText, manifestText, releasesText] = yield* Effect.all(
      [
        read(`raw/server.json?ref=${ref}`),
        read(`raw/manifest.json?ref=${ref}`),
        read("releases?limit=5"),
      ],
      { concurrency: 3 },
    );
    const serverJson = parseRootJson(serverText);
    const parsedManifest = parseRootJson(manifestText);
    const manifest = isMcpbManifest(parsedManifest) ? parsedManifest : undefined;
    const release = latestRelease(releasesText);
    if (serverJson === undefined && manifest === undefined && release === undefined) return null;
    const description = asString(repository.description);
    return {
      host: login.host,
      repository: fullName,
      url: asString(repository.html_url) ?? `${login.url}/${fullName}`,
      ...(description === undefined ? {} : { description }),
      isPrivate: asBoolean(repository.private) ?? false,
      commit,
      ...(serverJson === undefined ? {} : { serverJson }),
      ...(manifest === undefined ? {} : { manifest }),
      ...(release === undefined ? {} : { release }),
    } satisfies SourceControlMcpRepository;
  });
  const unavailableMessage = (error: unknown): string =>
    errorReason(error) === "missing-cli"
      ? "Install the Forgejo CLI (`fj`) or Gitea CLI (`tea`) and log in to browse repositories."
      : "Could not list the account's repositories on this server.";

  /** Walks `position`'s page and the ones after it until the call's budget decides where to stop. */
  const scanHost = Effect.fn("ForgejoMcpDiscovery.listHost")(function* (input: {
    readonly login: HostLogin;
    readonly position: Position;
    readonly query: string;
    readonly examined: number;
    readonly inspected: number;
    readonly found: number;
  }) {
    const repositories: Array<SourceControlMcpRepository> = [];
    let position = input.position;
    let examined = input.examined;
    let inspected = input.inspected;
    for (;;) {
      if (
        input.found + repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
        examined >= MCP_DISCOVERY_SCAN_LIMIT ||
        inspected >= MCP_DISCOVERY_INSPECT_LIMIT
      ) {
        break;
      }
      const listing = yield* api(
        input.login,
        `user/repos?limit=${PAGE_SIZE}&page=${position.page}`,
      ).pipe(Effect.result);
      if (listing._tag === "Failure") {
        yield* Effect.logWarning("could not list Forgejo repositories for MCP servers", {
          host: input.login.host,
          reason: errorReason(listing.failure),
          detail: String(asRecord(listing.failure)?.detail ?? ""),
        });
        return {
          repositories,
          examined,
          inspected,
          position,
          finished: true,
          message: unavailableMessage(listing.failure),
        };
      }
      const entries = asArray(asJson(listing.success.stdout));
      let index = position.offset;
      for (; index < entries.length; index += 1) {
        if (
          input.found + repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
          examined >= MCP_DISCOVERY_SCAN_LIMIT ||
          inspected >= MCP_DISCOVERY_INSPECT_LIMIT
        ) {
          break;
        }
        examined += 1;
        const repository = asRecord(entries[index]);
        if (
          repository === undefined ||
          !matchesMcpQuery(
            asString(repository.full_name),
            asString(repository.description),
            input.query,
          )
        ) {
          continue;
        }
        inspected += 1;
        const inspectedRepository = yield* inspectRepository(input.login, repository).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (inspectedRepository !== null) repositories.push(inspectedRepository);
      }
      if (index < entries.length) {
        position = { page: position.page, offset: index };
        break;
      }
      if (entries.length < PAGE_SIZE) {
        return { repositories, examined, inspected, position, finished: true, message: undefined };
      }
      position = { page: position.page + 1, offset: 0 };
    }
    return { repositories, examined, inspected, position, finished: false, message: undefined };
  });

  const loginFor = Effect.fn("ForgejoMcpDiscovery.loginFor")(function* (host: string) {
    const logins = yield* authenticatedLogins;
    return logins.find((login) => login.host === normalizeHost(host));
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "ForgejoMcpDiscovery.listRepositories",
  )(function* (input) {
    const logins = yield* authenticatedLogins;
    const saved = decodeCursor(input.cursor);
    const continuing = input.cursor !== undefined;
    const targets = logins.filter((login) => !continuing || saved[login.host] !== undefined);
    const query = input.query.trim().toLowerCase();
    const repositories: Array<SourceControlMcpRepository> = [];
    const unavailable: Array<{ readonly host: string; readonly message: string }> = [];
    const next: Record<string, Position> = {};
    const finished = new Set<string>();
    let examined = 0;
    let inspected = 0;
    for (const login of targets) {
      const scanned = yield* scanHost({
        login,
        position: saved[login.host] ?? { page: 1, offset: 0 },
        query,
        examined,
        inspected,
        found: repositories.length,
      });
      if (scanned.message !== undefined) {
        unavailable.push({ host: login.host, message: scanned.message });
      }
      repositories.push(...scanned.repositories);
      examined = scanned.examined;
      inspected = scanned.inspected;
      if (scanned.finished) finished.add(login.host);
      else next[login.host] = scanned.position;
    }
    for (const login of targets) {
      if (!finished.has(login.host) && next[login.host] === undefined) {
        next[login.host] = saved[login.host] ?? { page: 1, offset: 0 };
      }
    }
    return {
      repositories,
      nextCursor: encodeCursor(next),
      unavailable,
    };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "ForgejoMcpDiscovery.readRootFile",
  )(function* (input) {
    const login = yield* loginFor(input.host);
    if (login === undefined) {
      return yield* new McpCatalogError({
        reason: "not-found",
        message: `No Forgejo login is configured for ${input.host}.`,
      });
    }
    const base = `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
    const answer = yield* api(
      login,
      `${base}/raw/${encodeURIComponent(input.path)}?ref=${encodeURIComponent(input.commit)}`,
      input.repository,
    ).pipe(Effect.result);
    if (answer._tag === "Failure") {
      return yield* failure(
        answer.failure,
        `Could not read ${input.path} from ${input.repository}.`,
      );
    }
    const parsed = parseJson(answer.success.stdout);
    if (Option.isNone(parsed)) {
      return yield* new McpCatalogError({
        reason: "unavailable",
        message: `${input.path} in ${input.repository} is not valid JSON.`,
      });
    }
    return parsed.value;
  });

  const assetUrl = Effect.fn("ForgejoMcpDiscovery.assetUrl")(function* (
    login: HostLogin,
    repository: string,
    tag: string,
    assetName: string,
  ) {
    const base = `repos/${repository.split("/").map(encodeURIComponent).join("/")}`;
    const answer = yield* api(
      login,
      `${base}/releases/tags/${encodeURIComponent(tag)}`,
      repository,
    ).pipe(Effect.result);
    if (answer._tag === "Failure") {
      return yield* failure(answer.failure, `Could not read release ${tag} of ${repository}.`);
    }
    const asset = asArray(asRecord(asJson(answer.success.stdout))?.assets)
      .map(asRecord)
      .find((entry) => asString(entry?.name) === assetName);
    const href = asString(asset?.browser_download_url);
    if (href === undefined) {
      return yield* new McpCatalogError({
        reason: "not-found",
        message: `Release ${tag} of ${repository} has no asset named ${assetName}.`,
      });
    }
    const url = URL.parse(href);
    if (url === null) {
      return yield* new McpCatalogError({
        reason: "unavailable",
        message: `Release ${tag} of ${repository} has an unreadable asset address.`,
      });
    }
    return url;
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("ForgejoMcpDiscovery.download")(
    function* (input) {
      if (input.maxBytes <= 0) {
        return yield* new McpCatalogError({
          reason: "invalid-input",
          message: "The download size limit must be positive.",
        });
      }
      const login = yield* loginFor(input.host);
      if (login === undefined) {
        return yield* new McpCatalogError({
          reason: "not-found",
          message: `No Forgejo login is configured for ${input.host}.`,
        });
      }
      const base = `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
      const artifact = input.artifact;
      let url: URL;
      if (artifact.kind === "archive") {
        url = new URL(
          `${login.url}/api/v1/${base}/archive/${encodeURIComponent(artifact.commit)}.zip`,
        );
      } else if (artifact.kind === "url") {
        const named = URL.parse(artifact.url);
        if (named === null) {
          return yield* new McpCatalogError({
            reason: "invalid-input",
            message: `Forgejo cannot download ${artifact.url}.`,
          });
        }
        url = named;
      } else {
        url = yield* assetUrl(login, input.repository, artifact.tag, artifact.assetName);
      }
      const token = cli.token
        ? yield* cli
            .token({
              cwd: home,
              command: login.command,
              login: { name: login.name, url: login.url },
            })
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      return yield* downloadMcpArtifact({
        httpClient,
        url,
        ...(token === undefined
          ? {}
          : {
              // Only this repository's own paths get the token, on every hop. A release asset
              // downloads from an attachment address, which names no repository.
              credential: {
                origin: new URL(login.url).origin,
                pathPrefixes: [
                  new URL(`${login.url}/api/v1/${base}/`).pathname,
                  new URL(`${login.url}/${input.repository}/`).pathname,
                  ...(artifact.kind === "release-asset"
                    ? [new URL(`${login.url}/attachments/`).pathname]
                    : []),
                ],
                headers: { authorization: `token ${token}` },
              },
            }),
        maxBytes: input.maxBytes,
        label: "Forgejo",
      });
    },
  );

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "ForgejoMcpDiscovery.readRepository",
  )(function* (input) {
    const login = yield* loginFor(input.host);
    if (login === undefined) return undefined;
    const path = `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
    const answer = yield* api(login, path, input.repository).pipe(Effect.option);
    const record = Option.isSome(answer) ? asRecord(asJson(answer.value.stdout)) : undefined;
    if (record === undefined) return undefined;
    return (yield* inspectRepository(login, record)) ?? undefined;
  });

  return {
    listRepositories,
    readRepository,
    readRootFile,
    download,
  } satisfies SourceControlMcpDiscovery;
});
