import { McpCatalogError } from "@t3tools/contracts";
import {
  MCP_DISCOVERY_INSPECT_LIMIT,
  MCP_DISCOVERY_PAGE_SIZE,
  MCP_DISCOVERY_SCAN_LIMIT,
  type SourceControlMcpDiscovery,
  type SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { withCredential } from "@t3tools/source-control-core/server/credentialedFetch";
import {
  isMcpbManifest,
  MAX_ROOT_FILE_BYTES,
  matchesMcpQuery,
  mcpbAssetNames,
  parseRootJson,
} from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mcpBundleFileName } from "@t3tools/shared/mcpRegistration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as GitLabCli from "./GitLabCli.ts";

const MAX_API_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_SIZE = 50;

/** Where a call resumes the account's listing: one page, and the index it reached in it. */
interface Position {
  readonly page: number;
  readonly offset: number;
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Int,
    pages: Schema.Record(Schema.String, Schema.Struct({ page: Schema.Int, offset: Schema.Int })),
  }),
);
const decodeCursorJson = Schema.decodeUnknownOption(Cursor);
const decodeCursor = (cursor: string) =>
  decodeCursorJson(Buffer.from(cursor, "base64url").toString());
const encodeCursor = Schema.encodeSync(Cursor);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const json = (text: string | undefined): unknown | undefined =>
  text === undefined ? undefined : parseJson(text).pipe(Option.getOrUndefined);

const notFound = (message: string) => new McpCatalogError({ reason: "not-found", message });

const unavailable = (message: string) => new McpCatalogError({ reason: "unavailable", message });

/**
 * A release link's bundle file: its name, or the file its address names, since a link can be
 * titled for people ("Download for macOS") while it points at `notes-macos.mcpb`.
 */
const linkFile = (link: unknown): string | undefined => {
  const record = asRecord(link);
  return [
    asString(record?.name),
    ...[record?.direct_asset_url, record?.url].map((address) => {
      const text = asString(address);
      return text === undefined ? undefined : mcpBundleFileName(text);
    }),
  ].find((name) => name?.toLowerCase().endsWith(".mcpb"));
};

/** The newest release, keeping only its `.mcpb` links, whose `url` a download must use. */
const readRelease = (
  releases: unknown,
): { readonly tag: string; readonly assetNames: ReadonlyArray<string> } | undefined => {
  const release = asRecord(asArray(releases)[0]);
  const tag = asString(release?.tag_name);
  if (tag === undefined) return undefined;
  const assetNames = mcpbAssetNames(asArray(asRecord(release?.assets)?.links).map(linkFile));
  return assetNames.length === 0 ? undefined : { tag, assetNames };
};

const readGlabToken = (text: string): string | undefined => {
  const token = /(?:Token\s+found|Token):\s*(\S+)/iu.exec(text)?.[1];
  return token === undefined || /^\*+$/u.test(token) ? undefined : token;
};

/** Collects a body up to `maxBytes`, dropping it once it grows past the cap. */
const readBody = Effect.fn("readBody")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
) {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (size > maxBytes) return;
      size += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
    }),
  );
  return size > maxBytes ? undefined : text + decoder.decode();
});

// glab holds either a personal access token or an OAuth token from a web login; GitLab reads the
// second only from `Authorization`, which takes the first too.
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** @public */
export const make = Effect.gen(function* () {
  const cli = yield* GitLabCli.GitLabCli;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const httpClient = yield* HttpClient.HttpClient;
  const home = yield* HostProcess.HomeDirectory;

  const authenticatedHosts = Effect.gen(function* () {
    const status = yield* sourceControlHost.process
      .run({
        operation: "GitLabMcpDiscovery.authStatus",
        command: "glab",
        args: ["auth", "status"],
        cwd: home,
        allowNonZeroExit: true,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(status)) return [];
    const entries = parseGitLabAuthStatusHosts(`${status.value.stdout}\n${status.value.stderr}`);
    return [
      ...new Set(
        entries.filter((entry) => entry.account !== null).map((entry) => normalizeHost(entry.host)),
      ),
    ];
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

  const hostToken = Effect.fn("GitLabMcpDiscovery.hostToken")(function* (host: string) {
    // `callerNamedHost` strips ambient environment tokens for hosts other than the default one.
    const status = yield* cli
      .execute({
        cwd: home,
        callerNamedHost: host,
        args: ["auth", "status", `--hostname=${host}`, "--show-token"],
      })
      .pipe(Effect.option);
    if (Option.isNone(status)) return undefined;
    const text = `${status.value.stdout}\n${status.value.stderr}`;
    const authenticated = parseGitLabAuthStatusHosts(text).some(
      (entry) => entry.account !== null && normalizeHost(entry.host) === host,
    );
    return authenticated ? readGlabToken(text) : undefined;
  });

  /** The body of `path` on `host`'s API, or `undefined` for a missing or oversized one. */
  const api = Effect.fn("GitLabMcpDiscovery.api")(function* (
    host: string,
    token: string,
    path: string,
    maxBytes: number,
  ) {
    const answered = yield* httpClient
      .execute(HttpClientRequest.get(`https://${host}/api/v4/${path}`))
      .pipe(
        withCredential({ origin: `https://${host}`, headers: bearer(token) }),
        Effect.timeoutOption(30_000),
        Effect.mapError(() => unavailable(`Could not reach GitLab at ${host}.`)),
      );
    if (Option.isNone(answered)) return yield* unavailable(`GitLab at ${host} did not answer.`);
    const response = answered.value;
    if (response.status === 404) return undefined;
    if (response.status < 200 || response.status >= 300) {
      return yield* unavailable(`GitLab at ${host} answered ${response.status}.`);
    }
    if (Number(response.headers["content-length"] ?? 0) > maxBytes) return undefined;
    return yield* readBody(response.stream, maxBytes).pipe(
      Effect.mapError(() => unavailable(`Reading from GitLab at ${host} broke off.`)),
    );
  });

  const inspect = Effect.fn("GitLabMcpDiscovery.inspect")(function* (
    host: string,
    token: string,
    raw: Record<string, unknown>,
  ) {
    const repository = asString(raw.path_with_namespace);
    const branch = asString(raw.default_branch);
    if (repository === undefined || branch === undefined) return undefined;
    const base = `projects/${encodeURIComponent(repository)}`;
    const read = (path: string) =>
      api(host, token, path, MAX_API_BYTES).pipe(Effect.orElseSucceed(() => undefined));
    // The files are read at the head commit, so installing that commit installs what was listed.
    const commit = asString(
      asRecord(
        asRecord(json(yield* read(`${base}/repository/branches/${encodeURIComponent(branch)}`)))
          ?.commit,
      )?.id,
    );
    if (commit === undefined) return undefined;
    const ref = encodeURIComponent(commit);
    const [serverText, manifestText, releasesText] = yield* Effect.all(
      [
        read(`${base}/repository/files/server.json/raw?ref=${ref}`),
        read(`${base}/repository/files/manifest.json/raw?ref=${ref}`),
        read(`${base}/releases?per_page=1`),
      ],
      { concurrency: 3 },
    );
    const serverJson = parseRootJson(serverText);
    const manifest = parseRootJson(manifestText);
    const usableManifest = isMcpbManifest(manifest) ? manifest : undefined;
    const release = readRelease(json(releasesText));
    if (serverJson === undefined && usableManifest === undefined && release === undefined) {
      return undefined;
    }
    const description = asString(raw.description);
    const repositoryRecord: SourceControlMcpRepository = {
      host,
      repository,
      url: asString(raw.web_url) ?? `https://${host}/${repository}`,
      ...(description === undefined ? {} : { description }),
      isPrivate: (asString(raw.visibility) ?? "private") !== "public",
      commit,
      ...(serverJson === undefined ? {} : { serverJson }),
      ...(usableManifest === undefined ? {} : { manifest: usableManifest }),
      ...(release === undefined ? {} : { release }),
    };
    return repositoryRecord;
  });

  const listPage = Effect.fn("GitLabMcpDiscovery.listPage")(function* (
    host: string,
    token: string,
    page: number,
  ) {
    const text = yield* api(
      host,
      token,
      `projects?membership=true&order_by=last_activity_at&per_page=${MAX_PAGE_SIZE}&page=${page}`,
      MAX_API_BYTES,
    );
    return asArray(json(text)).flatMap((project) => {
      const record = asRecord(project);
      return record === undefined ? [] : [record];
    });
  });

  /** Walks `position`'s page and the ones after it until the call's budget decides where to stop. */
  const scanHost = Effect.fn("GitLabMcpDiscovery.listHost")(function* (input: {
    readonly host: string;
    readonly token: string;
    readonly query: string;
    readonly position: Position;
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
      const projects = yield* listPage(input.host, input.token, position.page);
      let index = position.offset;
      for (; index < projects.length; index += 1) {
        if (
          input.found + repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
          examined >= MCP_DISCOVERY_SCAN_LIMIT ||
          inspected >= MCP_DISCOVERY_INSPECT_LIMIT
        ) {
          break;
        }
        examined += 1;
        const project = projects[index]!;
        // Checked on the listing entry, before the project's files or releases are read.
        const name = asString(project.path_with_namespace);
        if (!matchesMcpQuery(name, asString(project.description), input.query)) continue;
        inspected += 1;
        const repository = yield* inspect(input.host, input.token, project).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (repository !== undefined) repositories.push(repository);
      }
      if (index < projects.length) {
        position = { page: position.page, offset: index };
        break;
      }
      if (projects.length < MAX_PAGE_SIZE) {
        return { repositories, examined, inspected, position, finished: true };
      }
      position = { page: position.page + 1, offset: 0 };
    }
    return { repositories, examined, inspected, position, finished: false };
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "GitLabMcpDiscovery.listRepositories",
  )(function* (input) {
    const decoding = input.cursor === undefined ? Option.none() : decodeCursor(input.cursor);
    if (input.cursor !== undefined && (Option.isNone(decoding) || decoding.value.v !== 2)) {
      return yield* new McpCatalogError({
        reason: "invalid-input",
        message: "That GitLab directory cursor is not one this server issued.",
      });
    }
    const saved: Readonly<Record<string, Position>> = Option.isSome(decoding)
      ? decoding.value.pages
      : {};
    const continuing = input.cursor !== undefined;
    const targets = (yield* authenticatedHosts).filter(
      (host) => !continuing || saved[host] !== undefined,
    );
    const query = input.query.trim().toLowerCase();
    const repositories: Array<SourceControlMcpRepository> = [];
    const unavailable: Array<{ readonly host: string; readonly message: string }> = [];
    const next: Record<string, Position> = {};
    const finished = new Set<string>();
    let examined = 0;
    let inspected = 0;
    for (const host of targets) {
      const position = saved[host] ?? { page: 1, offset: 0 };
      const token = yield* hostToken(host);
      if (token === undefined) {
        unavailable.push({ host, message: `No GitLab credential is available for ${host}.` });
        finished.add(host);
        continue;
      }
      const scanned = yield* Effect.result(
        scanHost({ host, token, query, position, examined, inspected, found: repositories.length }),
      );
      if (Result.isFailure(scanned)) {
        unavailable.push({ host, message: scanned.failure.message });
        finished.add(host);
        continue;
      }
      repositories.push(...scanned.success.repositories);
      examined = scanned.success.examined;
      inspected = scanned.success.inspected;
      if (scanned.success.finished) finished.add(host);
      else next[host] = scanned.success.position;
    }
    for (const host of targets) {
      if (!finished.has(host) && next[host] === undefined) {
        next[host] = saved[host] ?? { page: 1, offset: 0 };
      }
    }
    return {
      repositories,
      nextCursor:
        Object.keys(next).length === 0
          ? null
          : Buffer.from(encodeCursor({ v: 2, pages: next })).toString("base64url"),
      unavailable,
    };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "GitLabMcpDiscovery.readRootFile",
  )(function* (input) {
    const host = normalizeHost(input.host);
    const token = yield* hostToken(host);
    if (token === undefined) {
      return yield* unavailable(`No GitLab credential is available for ${host}.`);
    }
    const text = yield* api(
      host,
      token,
      `projects/${encodeURIComponent(input.repository)}/repository/files/${input.path}/raw?ref=${encodeURIComponent(input.commit)}`,
      MAX_ROOT_FILE_BYTES,
    );
    if (text === undefined) {
      return yield* notFound(`${input.repository} has no root ${input.path} at that commit.`);
    }
    return yield* Effect.fromOption(parseJson(text), () =>
      notFound(`${input.repository} has a root ${input.path} that is not JSON.`),
    );
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("GitLabMcpDiscovery.download")(
    function* (input) {
      const host = normalizeHost(input.host);
      const token = yield* hostToken(host);
      if (token === undefined) {
        return yield* unavailable(`No GitLab credential is available for ${host}.`);
      }
      const project = `projects/${encodeURIComponent(input.repository)}`;
      const artifact = input.artifact;
      const forgeOrigin = new URL(`https://${host}`).origin;
      let url: URL;
      if (artifact.kind === "archive") {
        url = new URL(
          `https://${host}/api/v4/${project}/repository/archive.zip?sha=${encodeURIComponent(artifact.commit)}`,
        );
      } else if (artifact.kind === "url") {
        const named = URL.parse(artifact.url);
        if (named === null) {
          return yield* new McpCatalogError({
            reason: "invalid-input",
            message: `GitLab cannot download ${artifact.url}.`,
          });
        }
        url = named;
      } else {
        const text = yield* api(
          host,
          token,
          `${project}/releases/${encodeURIComponent(artifact.tag)}`,
          MAX_API_BYTES,
        );
        const links = asArray(asRecord(asRecord(json(text))?.assets)?.links);
        const link = links.find((candidate) => linkFile(candidate) === artifact.assetName);
        // A link's own address can be a browser route, such as a project upload, that answers a
        // token with a sign-in page; its release path downloads through the API with the token.
        const direct = URL.parse(asString(asRecord(link)?.direct_asset_url) ?? "");
        const releasePath = `/${input.repository}/-/releases/`.toLowerCase();
        const assetPath =
          direct?.origin === forgeOrigin && direct.pathname.toLowerCase().startsWith(releasePath)
            ? direct.pathname.split("/downloads/").slice(1).join("/downloads/")
            : undefined;
        const href = asString(asRecord(link)?.url);
        if (assetPath !== undefined && assetPath !== "") {
          url = new URL(
            `https://${host}/api/v4/${project}/releases/${encodeURIComponent(artifact.tag)}/downloads/${assetPath}`,
          );
        } else if (href !== undefined) {
          url = new URL(href);
        } else {
          return yield* notFound(
            `GitLab has no release asset ${artifact.assetName} under ${artifact.tag}.`,
          );
        }
      }
      return yield* downloadMcpArtifact({
        httpClient,
        url,
        // Only this project's own paths get the token, on every hop: a link or a server.json can
        // name another project the token also reads.
        credential: {
          origin: forgeOrigin,
          pathPrefixes: [`/api/v4/${project}/`, `/${input.repository}/`],
          headers: bearer(token),
        },
        maxBytes: input.maxBytes,
        label: "GitLab",
      });
    },
  );

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "GitLabMcpDiscovery.readRepository",
  )(function* (input) {
    const host = normalizeHost(input.host);
    const token = yield* hostToken(host);
    if (token === undefined) {
      return yield* unavailable(`No GitLab credential is available for ${host}.`);
    }
    const raw = asRecord(
      json(
        yield* api(
          host,
          token,
          `projects/${encodeURIComponent(input.repository)}`,
          MAX_API_BYTES,
        ).pipe(Effect.orElseSucceed(() => undefined)),
      ),
    );
    return raw === undefined ? undefined : yield* inspect(host, token, raw);
  });

  return {
    listRepositories,
    readRepository,
    readRootFile,
    download,
  } satisfies SourceControlMcpDiscovery;
});
