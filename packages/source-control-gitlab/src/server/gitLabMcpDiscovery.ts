import { McpCatalogError } from "@t3tools/contracts";
import type {
  SourceControlMcpDiscovery,
  SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as GitLabCli from "./GitLabCli.ts";

const MAX_ROOT_FILE_BYTES = 256 * 1024;
const MAX_API_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_SIZE = 50;
const MAX_PAGES = 2;
const MAX_RELEASE_ASSETS = 25;
const CONCURRENCY = 5;

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const Cursor = Schema.fromJsonString(
  Schema.Struct({ v: Schema.Int, pages: Schema.Record(Schema.String, Schema.Int) }),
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

/** A root `server.json` or `manifest.json` file, ignored above the size cap or when not an object. */
const rootJson = (text: string | undefined): unknown | undefined => {
  if (text === undefined || text.length > MAX_ROOT_FILE_BYTES) return undefined;
  const parsed = json(text);
  return asRecord(parsed) === undefined ? undefined : parsed;
};

/** Chrome extension and PWA manifests are not MCP bundles, so only one naming an MCP server counts. */
const isMcpbManifest = (value: unknown): boolean => {
  const server = asRecord(asRecord(value)?.server);
  return server !== undefined && asRecord(server.mcp_config) !== undefined;
};

/** The newest release, keeping only its `.mcpb` links, whose `url` a download must use. */
const readRelease = (
  releases: unknown,
): { readonly tag: string; readonly assetNames: ReadonlyArray<string> } | undefined => {
  const release = asRecord(asArray(releases)[0]);
  const tag = asString(release?.tag_name);
  if (tag === undefined) return undefined;
  const assetNames = asArray(asRecord(release?.assets)?.links).flatMap((link) => {
    const name = asString(asRecord(link)?.name);
    return name !== undefined && name.toLowerCase().endsWith(".mcpb") ? [name] : [];
  });
  return assetNames.length === 0
    ? undefined
    : { tag, assetNames: assetNames.slice(0, MAX_RELEASE_ASSETS) };
};

const matchesQuery = (repository: SourceControlMcpRepository, query: string): boolean =>
  query === "" ||
  `${repository.repository} ${repository.description ?? ""}`.toLowerCase().includes(query);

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
      .execute(
        HttpClientRequest.get(`https://${host}/api/v4/${path}`).pipe(
          HttpClientRequest.setHeader("private-token", token),
        ),
      )
      .pipe(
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
    const ref = encodeURIComponent(branch);
    const read = (path: string) =>
      api(host, token, path, MAX_API_BYTES).pipe(Effect.orElseSucceed(() => undefined));
    const [serverText, manifestText, releasesText] = yield* Effect.all(
      [
        read(`${base}/repository/files/server.json/raw?ref=${ref}`),
        read(`${base}/repository/files/manifest.json/raw?ref=${ref}`),
        read(`${base}/releases?per_page=1`),
      ],
      { concurrency: 3 },
    );
    const serverJson = rootJson(serverText);
    const manifest = rootJson(manifestText);
    const usableManifest = isMcpbManifest(manifest) ? manifest : undefined;
    const release = readRelease(json(releasesText));
    if (serverJson === undefined && usableManifest === undefined && release === undefined) {
      return undefined;
    }
    // The interface's archive download names a commit, so the branch head is read only for a
    // repository that qualified.
    const commit = asString(
      asRecord(asRecord(json(yield* read(`${base}/repository/branches/${ref}`)))?.commit)?.id,
    );
    if (commit === undefined) return undefined;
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

  const listHost = Effect.fn("GitLabMcpDiscovery.listHost")(function* (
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
    const projects = asArray(json(text)).flatMap((project) => {
      const record = asRecord(project);
      return record === undefined ? [] : [record];
    });
    const inspected = yield* Effect.forEach(projects, (project) => inspect(host, token, project), {
      concurrency: CONCURRENCY,
    });
    return {
      repositories: inspected.filter(
        (repository): repository is SourceControlMcpRepository => repository !== undefined,
      ),
      hasNextPage: projects.length === MAX_PAGE_SIZE && page < MAX_PAGES,
    };
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "GitLabMcpDiscovery.listRepositories",
  )(function* (input) {
    const decoding = input.cursor === undefined ? Option.none() : decodeCursor(input.cursor);
    if (input.cursor !== undefined && (Option.isNone(decoding) || decoding.value.v !== 1)) {
      return yield* new McpCatalogError({
        reason: "invalid-input",
        message: "That GitLab directory cursor is not one this server issued.",
      });
    }
    const saved = Option.isSome(decoding) ? decoding.value.pages : {};
    const continuing = input.cursor !== undefined;
    const hosts = (yield* authenticatedHosts).filter(
      (host) => !continuing || saved[host] !== undefined,
    );
    const query = input.query.trim().toLowerCase();
    const results = yield* Effect.forEach(
      hosts,
      (host) =>
        Effect.gen(function* () {
          const token = yield* hostToken(host);
          if (token === undefined) {
            return {
              _tag: "unavailable",
              host,
              message: `No GitLab credential is available for ${host}.`,
            } as const;
          }
          return {
            _tag: "page",
            host,
            ...(yield* listHost(host, token, saved[host] ?? 1)),
          } as const;
        }).pipe(
          Effect.catch((error: McpCatalogError) =>
            Effect.succeed({ _tag: "unavailable", host, message: error.message } as const),
          ),
        ),
      { concurrency: CONCURRENCY },
    );
    const repositories: Array<SourceControlMcpRepository> = [];
    const unavailable: Array<{ readonly host: string; readonly message: string }> = [];
    const next: Record<string, number> = {};
    for (const result of results) {
      if (result._tag === "unavailable") {
        unavailable.push(result);
        continue;
      }
      for (const repository of result.repositories) {
        if (matchesQuery(repository, query)) repositories.push(repository);
      }
      if (result.hasNextPage) next[result.host] = (saved[result.host] ?? 1) + 1;
    }
    return {
      repositories,
      nextCursor:
        Object.keys(next).length === 0
          ? null
          : Buffer.from(encodeCursor({ v: 1, pages: next })).toString("base64url"),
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
      let url: URL;
      let credentials: Record<string, string> | undefined = { "private-token": token };
      if (artifact.kind === "archive") {
        url = new URL(
          `https://${host}/api/v4/${project}/repository/archive.zip?sha=${encodeURIComponent(artifact.commit)}`,
        );
      } else {
        const text = yield* api(
          host,
          token,
          `${project}/releases/${encodeURIComponent(artifact.tag)}`,
          MAX_API_BYTES,
        );
        const links = asArray(asRecord(asRecord(json(text))?.assets)?.links);
        const link = links.find(
          (candidate) => asString(asRecord(candidate)?.name) === artifact.assetName,
        );
        const href = asString(asRecord(link)?.url) ?? asString(asRecord(link)?.direct_asset_url);
        if (href === undefined) {
          return yield* notFound(
            `GitLab has no release asset ${artifact.assetName} under ${artifact.tag}.`,
          );
        }
        url = new URL(href);
        if (normalizeHost(url.host) !== host) credentials = undefined;
      }
      return yield* downloadMcpArtifact({
        httpClient,
        url,
        ...(credentials === undefined ? {} : { credentials }),
        maxBytes: input.maxBytes,
        label: "GitLab",
      });
    },
  );

  return { listRepositories, readRootFile, download } satisfies SourceControlMcpDiscovery;
});
