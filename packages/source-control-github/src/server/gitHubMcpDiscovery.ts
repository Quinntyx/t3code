import { McpCatalogError } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  MCP_DISCOVERY_PAGE_SIZE,
  MCP_DISCOVERY_SCAN_LIMIT,
  type SourceControlMcpDiscovery,
  type SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { withCredential } from "@t3tools/source-control-core/server/credentialedFetch";
import {
  isMcpbManifest,
  MAX_RELEASE_ASSETS,
  MAX_ROOT_FILE_BYTES,
  matchesMcpQuery,
  mcpbAssetNames,
  parseRootJson,
} from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";

import { parseGitHubAuthStatus } from "./gitHubAuthStatus.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const MAX_GRAPHQL_BYTES = 8 * 1024 * 1024;
// Each repository brings two root files inline, so a page of root files at their cap still fits
// in one answer and no oversized page hides the rest.
const MAX_PAGE_SIZE = Math.floor(MAX_GRAPHQL_BYTES / (2 * MAX_ROOT_FILE_BYTES)) - 1;

/** Where a call resumes the account's listing: one page, and the index it reached in it. */
interface Position {
  readonly after: string | null;
  readonly offset: number;
}

/** What both queries read of a repository, so a listing and a single read describe it alike. */
const REPOSITORY_FIELDS = `
  nameWithOwner
  description
  url
  isPrivate
  defaultBranchRef { target { ... on Commit { oid } } }
  serverJson: object(expression: "HEAD:server.json") { ... on Blob { byteSize text } }
  manifestJson: object(expression: "HEAD:manifest.json") { ... on Blob { byteSize text } }
  latestRelease {
    tagName
    releaseAssets(first: ${MAX_RELEASE_ASSETS}) { nodes { name } }
  }`;

const REPOSITORIES_QUERY = `query McpRepositories($cursor: String) {
  viewer {
    repositories(
      first: ${MAX_PAGE_SIZE}
      after: $cursor
      affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes { ${REPOSITORY_FIELDS} }
    }
  }
}`;

const REPOSITORY_QUERY = `query McpRepository($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { ${REPOSITORY_FIELDS} }
}`;

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Int,
    pages: Schema.Record(
      Schema.String,
      Schema.Struct({ after: Schema.NullOr(Schema.String), offset: Schema.Int }),
    ),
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

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const notFound = (message: string) => new McpCatalogError({ reason: "not-found", message });

const unavailable = (message: string) => new McpCatalogError({ reason: "unavailable", message });

/** A root file blob from GraphQL, which also declares its size. */
function rootJson(value: unknown) {
  const blob = asRecord(value);
  const declared = asNumber(blob?.byteSize);
  return declared !== undefined && declared > MAX_ROOT_FILE_BYTES
    ? undefined
    : parseRootJson(asString(blob?.text));
}

function readReleaseAssets(release: Record<string, unknown> | undefined) {
  const tag = asString(release?.tagName);
  const assetNames = mcpbAssetNames(
    asArray(asRecord(release?.releaseAssets)?.nodes).map((node) => asString(asRecord(node)?.name)),
  );
  return tag === undefined || assetNames.length === 0 ? undefined : { tag, assetNames };
}

function toRepository(host: string, node: unknown): SourceControlMcpRepository | undefined {
  const repository = asRecord(node);
  const nameWithOwner = asString(repository?.nameWithOwner);
  // A repository with no default branch has nothing to read the root files at.
  const commit = asString(asRecord(asRecord(repository?.defaultBranchRef)?.target)?.oid);
  if (nameWithOwner === undefined || commit === undefined) return undefined;
  const serverJson = rootJson(repository?.serverJson);
  const manifest = rootJson(repository?.manifestJson);
  const usableManifest = isMcpbManifest(manifest) ? manifest : undefined;
  const release = readReleaseAssets(asRecord(repository?.latestRelease));
  if (serverJson === undefined && usableManifest === undefined && release === undefined) {
    return undefined;
  }
  const description = asString(repository?.description);
  return {
    host,
    repository: nameWithOwner,
    url: asString(repository?.url) ?? `https://${host}/${nameWithOwner}`,
    ...(description === undefined ? {} : { description }),
    isPrivate: repository?.isPrivate === true,
    commit,
    ...(serverJson === undefined ? {} : { serverJson }),
    ...(usableManifest === undefined ? {} : { manifest: usableManifest }),
    ...(release === undefined ? {} : { release }),
  };
}

function readPage(document: unknown) {
  const root = asRecord(document);
  const errors = asArray(root?.errors).flatMap((error) => {
    const message = asString(asRecord(error)?.message);
    return message === undefined ? [] : [message];
  });
  const repositories = asRecord(asRecord(asRecord(root?.data)?.viewer)?.repositories);
  const pageInfo = asRecord(repositories?.pageInfo);
  return {
    nodes: asArray(repositories?.nodes),
    cursor: pageInfo?.hasNextPage === true ? (asString(pageInfo?.endCursor) ?? null) : null,
    errors,
  };
}

/** The API path of an `owner/name` repository, or `undefined` when the value is not one. */
const repositoryPath = (repository: string): string | undefined => {
  const segments = repository.split("/");
  return segments.length === 2 && segments.every((segment) => segment !== "")
    ? `repos/${encodeURIComponent(segments[0]!)}/${encodeURIComponent(segments[1]!)}`
    : undefined;
};

const configured = (value: unknown): boolean =>
  typeof value === "string" ? value.trim() !== "" : value !== undefined;

const decodeSegment = (segment: string): string | undefined => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

/**
 * The tag and asset of `<web host>/<owner>/<repo>/releases/download/<tag>/<asset>` when the address
 * names `repository`. Any other address is downloaded where it points.
 */
function releaseDownloadUrl(
  webOrigin: string,
  repository: string,
  raw: string,
): { readonly tag: string; readonly assetName: string } | undefined {
  const url = URL.parse(raw);
  const requested = repository.split("/");
  if (url === null || url.origin !== webOrigin || requested.length !== 2) return undefined;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  if (segments.length < 5 || segments[2] !== "releases" || segments[3] !== "download") {
    return undefined;
  }
  const [owner, name] = segments;
  if (owner?.toLowerCase() !== requested[0]?.toLowerCase()) return undefined;
  if (name?.toLowerCase() !== requested[1]?.toLowerCase()) return undefined;
  const decoded: Array<string> = [];
  for (const segment of segments.slice(4)) {
    const value = decodeSegment(segment);
    if (value === undefined || value === "") return undefined;
    decoded.push(value);
  }
  const assetName = decoded.pop();
  return assetName === undefined || decoded.length === 0
    ? undefined
    : { tag: decoded.join("/"), assetName };
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const rest = yield* GitHubRest.GitHubRest;
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;

  // Each new search term lists anew, so the hosts, which ask `gh`, are read once per half minute.
  const candidateHosts = yield* Effect.gen(function* () {
    const settings = yield* sourceControlHost.settings.get;
    const hostSettings = readSourceControlHostSettings(
      definition.settings,
      settings.sourceControlHosts[definition.kind],
    );
    const hosts = new Set(
      [...Object.entries(hostSettings.tokens), ...Object.entries(hostSettings.signIns)]
        .filter(([, value]) => configured(value))
        .map(([host]) => normalizeHost(host)),
    );
    if (configured(environment.GH_TOKEN) || configured(environment.GITHUB_TOKEN)) {
      hosts.add("github.com");
    }
    const status = yield* sourceControlHost.process
      .run({
        operation: "GitHubMcpDiscovery.authStatus",
        command: "gh",
        args: ["auth", "status", "--json", "hosts"],
        cwd: home,
        allowNonZeroExit: true,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isSome(status)) {
      for (const account of parseGitHubAuthStatus(status.value.stdout).accounts) {
        if (account.authenticated) hosts.add(normalizeHost(account.host));
      }
    }
    return [...hosts].filter((host) => hostSettings.hosts[host]?.enabled !== false);
  }).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
    Effect.cachedWithTTL(Duration.seconds(30)),
  );

  const graphql =
    (
      host: string,
      request: { readonly query: string; readonly variables: Readonly<Record<string, unknown>> },
    ) =>
    (headers: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const fail = (cause: unknown) =>
          new GitHubRequestPolicy.GitHubApiRequestError({
            host,
            operation: "mcpRepositories",
            cause,
          });
        const endpoint = GitHubRequestPolicy.gitHubApiUrls(host).graphql;
        const response = yield* httpClient
          .execute(
            HttpClientRequest.post(endpoint).pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyJsonUnsafe(request),
            ),
          )
          .pipe(
            withCredential({ origin: new URL(endpoint).origin, headers }),
            Effect.mapError(fail),
          );
        const body = yield* collectUint8StreamText({
          stream: response.stream,
          maxBytes: MAX_GRAPHQL_BYTES,
        }).pipe(Effect.mapError(fail));
        const { status, headers: answered } = response;
        const meta = { status, headers: answered };
        if (GitHubRequestPolicy.isRateLimited({ status, headers: answered, body: body.text })) {
          return { _tag: "RateLimited" as const, ...meta };
        }
        if (status === 401) return { _tag: "Unauthorized" as const, ...meta };
        if (status === 404) return { _tag: "NotFound" as const, ...meta };
        const parsed = status >= 200 && status < 300 ? parseJson(body.text) : Option.none();
        return Option.isSome(parsed)
          ? { _tag: "Ok" as const, value: parsed.value, ...meta }
          : {
              _tag: "Failed" as const,
              messages: [`GitHub answered the repository search with HTTP ${status}.`],
              ...meta,
            };
      });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "GitHubMcpDiscovery.listRepositories",
  )(function* (input) {
    const decoding = input.cursor === undefined ? Option.none() : decodeCursor(input.cursor);
    if (input.cursor !== undefined && (Option.isNone(decoding) || decoding.value.v !== 2)) {
      return yield* new McpCatalogError({
        reason: "invalid-input",
        message: "That GitHub directory cursor is not one this server issued.",
      });
    }
    const saved: Readonly<Record<string, Position>> = Option.isSome(decoding)
      ? decoding.value.pages
      : {};
    const continuing = input.cursor !== undefined;
    const targets = (yield* candidateHosts).filter(
      (host) => !continuing || saved[host] !== undefined,
    );
    const query = input.query.trim().toLowerCase();
    const repositories: Array<SourceControlMcpRepository> = [];
    const unavailable: Array<{ readonly host: string; readonly message: string }> = [];
    const next: Record<string, Position> = {};
    const finished = new Set<string>();
    let examined = 0;
    for (const host of targets) {
      let position = saved[host] ?? { after: null, offset: 0 };
      // The listing query returns each repository's root files too, so inspecting costs nothing
      // and only the page and scan limits apply.
      while (repositories.length < MCP_DISCOVERY_PAGE_SIZE && examined < MCP_DISCOVERY_SCAN_LIMIT) {
        const answered = yield* policy
          .request(
            { host, operation: "mcpRepositories", resource: "graphql", allowReserve: false },
            graphql(host, { query: REPOSITORIES_QUERY, variables: { cursor: position.after } }),
          )
          .pipe(
            Effect.map((page) => ({ _tag: "page", page }) as const),
            Effect.catch((error: GitHubRequestPolicy.GitHubApiError) =>
              Effect.succeed({ _tag: "unavailable", message: error.message } as const),
            ),
          );
        if (answered._tag === "unavailable") {
          unavailable.push({ host, message: answered.message });
          finished.add(host);
          break;
        }
        const page = readPage(answered.page);
        if (page.errors.length > 0) {
          unavailable.push({ host, message: page.errors.slice(0, 2).join(" ") });
        }
        let index = position.offset;
        for (; index < page.nodes.length; index += 1) {
          if (
            repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
            examined >= MCP_DISCOVERY_SCAN_LIMIT
          ) {
            break;
          }
          examined += 1;
          const node = asRecord(page.nodes[index]);
          const repository = toRepository(host, node);
          // The server's own names count too, since the directory may show one of them.
          const names = [repository?.serverJson, repository?.manifest].flatMap((document) => {
            const record = asRecord(document);
            return [record?.title, record?.display_name, record?.name].flatMap(
              (name) => asString(name) ?? [],
            );
          });
          const named = [asString(node?.nameWithOwner), ...names].join(" ");
          if (
            repository !== undefined &&
            matchesMcpQuery(named, asString(node?.description), query)
          ) {
            repositories.push(repository);
          }
        }
        if (index < page.nodes.length) {
          position = { after: position.after, offset: index };
          break;
        }
        if (page.cursor === null) {
          finished.add(host);
          break;
        }
        position = { after: page.cursor, offset: 0 };
      }
      if (!finished.has(host)) next[host] = position;
    }
    for (const host of targets) {
      if (!finished.has(host) && next[host] === undefined) {
        next[host] = saved[host] ?? { after: null, offset: 0 };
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

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "GitHubMcpDiscovery.readRepository",
  )(function* (input) {
    const [owner, name] = input.repository.split("/");
    if (repositoryPath(input.repository) === undefined) return undefined;
    const host = normalizeHost(input.host);
    const answer = yield* policy
      .request(
        { host, operation: "mcpRepositories", resource: "graphql", allowReserve: false },
        graphql(host, { query: REPOSITORY_QUERY, variables: { owner, name } }),
      )
      .pipe(
        Effect.mapError((error: GitHubRequestPolicy.GitHubApiError) =>
          unavailable(`GitHub could not read ${input.repository}: ${error.message}`),
        ),
      );
    return toRepository(host, asRecord(asRecord(answer)?.data)?.repository);
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "GitHubMcpDiscovery.readRootFile",
  )(function* (input) {
    const project = repositoryPath(input.repository);
    if (project === undefined) {
      return yield* notFound(`GitHub needs an owner/name repository for ${input.repository}.`);
    }
    const response = yield* rest
      .rest({
        host: normalizeHost(input.host),
        operation: "mcpRootFile",
        path: `${project}/contents/${input.path}?ref=${encodeURIComponent(input.commit)}`,
        accept: "application/vnd.github.raw",
        maxResponseBytes: MAX_ROOT_FILE_BYTES,
        allowReserve: false,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "GitHubApiNotFoundError"
            ? notFound(`${input.repository} has no root ${input.path} at that commit.`)
            : unavailable(`GitHub could not read ${input.path}: ${error.message}`),
        ),
      );
    return yield* Effect.fromOption(parseJson(response.body), () =>
      notFound(`${input.repository} has a root ${input.path} that is not JSON.`),
    );
  });

  /** The REST address of `assetName` on release `tag`, which accepts the credential as a header. */
  const releaseAssetUrl = Effect.fn("GitHubMcpDiscovery.releaseAssetUrl")(function* (
    host: string,
    project: string,
    tag: string,
    assetName: string,
  ) {
    const release = yield* rest
      .rest({
        host,
        operation: "mcpReleaseAsset",
        path: `${project}/releases/tags/${encodeURIComponent(tag)}`,
        allowReserve: false,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "GitHubApiNotFoundError"
            ? notFound(`GitHub has no release ${tag} on that repository.`)
            : unavailable(`GitHub could not read that release: ${error.message}`),
        ),
      );
    const asset = asArray(asRecord(parseJson(release.body).pipe(Option.getOrUndefined))?.assets)
      .map((candidate) => asRecord(candidate))
      .find((candidate) => asString(candidate?.name) === assetName);
    const id = asNumber(asset?.id);
    if (id === undefined) {
      return yield* notFound(`GitHub has no release asset ${assetName} under ${tag}.`);
    }
    return new URL(
      `${GitHubRequestPolicy.gitHubApiUrls(host).rest}/${project}/releases/assets/${id}`,
    );
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("GitHubMcpDiscovery.download")(
    function* (input) {
      const host = normalizeHost(input.host);
      const project = repositoryPath(input.repository);
      if (project === undefined) {
        return yield* notFound(`GitHub needs an owner/name repository for ${input.repository}.`);
      }
      const credential = yield* rest
        .credential(host)
        .pipe(Effect.mapError(() => unavailable(`No GitHub credential is available for ${host}.`)));
      const api = GitHubRequestPolicy.gitHubApiUrls(host).rest;
      const base = `${api}/${project}`;
      const fetchBytes = (url: URL) =>
        downloadMcpArtifact({
          httpClient,
          url,
          // Only this repository's API paths get the token, on every hop: a server.json can name
          // another repository the token also reads.
          credential: {
            origin: new URL(api).origin,
            pathPrefixes: [new URL(`${base}/`).pathname],
            headers: {
              authorization: `Bearer ${Redacted.value(credential.token)}`,
              accept: "application/octet-stream",
              "x-github-api-version": "2022-11-28",
            },
          },
          maxBytes: input.maxBytes,
          label: "GitHub",
        });
      const artifact = input.artifact;
      if (artifact.kind === "archive") {
        return yield* fetchBytes(new URL(`${base}/zipball/${encodeURIComponent(artifact.commit)}`));
      }
      if (artifact.kind === "release-asset") {
        return yield* fetchBytes(
          yield* releaseAssetUrl(host, project, artifact.tag, artifact.assetName),
        );
      }
      // A release download address names the tag and asset the REST lookup resolves, because the
      // browser download URL itself does not accept a token for a private repository.
      const named = releaseDownloadUrl(`https://${host}`, input.repository, artifact.url);
      if (named !== undefined) {
        return yield* fetchBytes(yield* releaseAssetUrl(host, project, named.tag, named.assetName));
      }
      const url = URL.parse(artifact.url);
      if (url === null) {
        return yield* new McpCatalogError({
          reason: "invalid-input",
          message: `GitHub cannot download ${artifact.url}.`,
        });
      }
      return yield* fetchBytes(url);
    },
  );

  return {
    listRepositories,
    readRepository,
    readRootFile,
    download,
  } satisfies SourceControlMcpDiscovery;
});
