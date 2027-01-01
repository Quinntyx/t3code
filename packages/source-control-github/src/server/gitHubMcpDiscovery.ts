import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  MCP_DISCOVERY_PAGE_SIZE,
  MCP_DISCOVERY_SCAN_LIMIT,
  type SourceControlMcpDiscovery,
  type SourceControlMcpRepository,
} from "@t3tools/source-control-core/server/driver";
import { withCredential } from "@t3tools/source-control-core/server/credentialedFetch";
import * as Mcp from "@t3tools/source-control-core/server/mcpDiscovery";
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

const { asArray, asRecord, asString } = Mcp;

const MAX_GRAPHQL_BYTES = 8 * 1024 * 1024;
// Each repository brings two root files inline, so a page of root files at their cap still fits
// in one answer and no oversized page hides the rest.
const MAX_PAGE_SIZE = Math.floor(MAX_GRAPHQL_BYTES / (2 * Mcp.MAX_ROOT_FILE_BYTES)) - 1;

const Position = Schema.Struct({ after: Schema.NullOr(Schema.String), offset: Schema.Int });
type Position = typeof Position.Type;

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
    releaseAssets(first: ${Mcp.MAX_RELEASE_ASSETS}) { nodes { name } }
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

const decodeCursor = Mcp.hostCursor("GitHub", Position);

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** A root file blob from GraphQL, which also declares its size. */
function rootJson(value: unknown) {
  const blob = asRecord(value);
  const declared = asNumber(blob?.byteSize);
  return declared !== undefined && declared > Mcp.MAX_ROOT_FILE_BYTES
    ? undefined
    : Mcp.parseRootJson(asString(blob?.text));
}

function readReleaseAssets(release: Record<string, unknown> | undefined) {
  const tag = asString(release?.tagName);
  const assetNames = Mcp.mcpbAssetNames(
    asArray(asRecord(release?.releaseAssets)?.nodes).map((node) => asString(asRecord(node)?.name)),
  );
  return tag === undefined || assetNames.length === 0 ? undefined : { tag, assetNames };
}

function toRepository(host: string, node: unknown): ReturnType<typeof Mcp.listedRepository> {
  const repository = asRecord(node);
  const nameWithOwner = asString(repository?.nameWithOwner);
  // A repository with no default branch has nothing to read the root files at.
  const commit = asString(asRecord(asRecord(repository?.defaultBranchRef)?.target)?.oid);
  if (nameWithOwner === undefined || commit === undefined) return undefined;
  return Mcp.listedRepository(
    {
      host,
      repository: nameWithOwner,
      commit,
      description: asString(repository?.description),
      isPrivate: repository?.isPrivate === true,
      url: asString(repository?.url) ?? `https://${host}/${nameWithOwner}`,
    },
    rootJson(repository?.serverJson),
    rootJson(repository?.manifestJson),
    readReleaseAssets(asRecord(repository?.latestRelease)),
  );
}

function readPage(document: unknown) {
  const root = asRecord(document);
  const errors = asArray(root?.errors).flatMap((error) => asString(asRecord(error)?.message) ?? []);
  const repositories = asRecord(asRecord(asRecord(root?.data)?.viewer)?.repositories);
  const pageInfo = asRecord(repositories?.pageInfo);
  return {
    nodes: asArray(repositories?.nodes),
    cursor: pageInfo?.hasNextPage === true ? (asString(pageInfo?.endCursor) ?? null) : null,
    errors,
  };
}

const validRepository = (name: string) => /^[^/]+\/[^/]+$/u.test(name);
const repositoryPath = (name: string) =>
  validRepository(name)
    ? Effect.succeed(`repos/${Mcp.encodedPath(name)}`)
    : Effect.fail(Mcp.notFound(`GitHub needs an owner/name repository for ${name}.`));

const configured = (value: unknown): boolean =>
  typeof value === "string" ? value.trim() !== "" : value !== undefined;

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

  const graphql = (host: string, query: string, variables: Readonly<Record<string, unknown>>) =>
    policy.request(
      { host, operation: "mcpRepositories", resource: "graphql", allowReserve: false },
      (headers) =>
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
                HttpClientRequest.bodyJsonUnsafe({ query, variables }),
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
          const rateLimit = GitHubRequestPolicy.rateLimitTag({
            status,
            headers: answered,
            body: body.text,
          });
          if (rateLimit !== undefined) {
            return { _tag: rateLimit, ...meta };
          }
          if (status === 401) return { _tag: "Unauthorized" as const, ...meta };
          if (status === 404) return { _tag: "NotFound" as const, ...meta };
          const parsed = status >= 200 && status < 300 ? Mcp.parseJson(body.text) : Option.none();
          return Option.isSome(parsed)
            ? { _tag: "Ok" as const, value: parsed.value, ...meta }
            : {
                _tag: "Failed" as const,
                messages: [`GitHub answered the repository search with HTTP ${status}.`],
                ...meta,
              };
        }),
    );

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "GitHubMcpDiscovery.listRepositories",
  )(function* (input) {
    const saved = yield* decodeCursor(input.cursor);
    const query = input.query.trim().toLowerCase();
    const repositories: Array<SourceControlMcpRepository> = [];
    const unavailable: Array<{ readonly host: string; readonly message: string }> = [];
    const next: Record<string, Position> = {};

    let examined = 0;
    // GitHub includes root files in the page, so the separate inspection budget doesn't apply.
    const canScan = () =>
      repositories.length < MCP_DISCOVERY_PAGE_SIZE && examined < MCP_DISCOVERY_SCAN_LIMIT;
    for (const host of yield* candidateHosts) {
      let position: Position | undefined =
        input.cursor === undefined ? { after: null, offset: 0 } : saved[host];
      while (position && canScan()) {
        const answered = yield* graphql(host, REPOSITORIES_QUERY, { cursor: position.after }).pipe(
          Effect.result,
        );
        if (answered._tag === "Failure") {
          unavailable.push({ host, message: answered.failure.message });
          position = undefined;
          break;
        }
        const page = readPage(answered.success);
        if (page.errors.length > 0) {
          unavailable.push({ host, message: page.errors.slice(0, 2).join(" ") });
        }
        let index = position.offset;
        while (index < page.nodes.length && canScan()) {
          examined++;
          const repository = toRepository(host, page.nodes[index++]);
          if (!repository) continue;
          // The server's own names count too, since the directory may show one of them.
          const names = [repository.serverJson, repository.manifest].flatMap((document) => {
            const record = asRecord(document);
            return [record?.title, record?.display_name, record?.name].flatMap(
              (name) => asString(name) ?? [],
            );
          });
          const named = [repository.repository, ...names].join(" ");
          if (Mcp.matchesMcpQuery(named, repository.description, query))
            repositories.push(repository);
        }
        if (index < page.nodes.length) {
          position = { after: position.after, offset: index };
          break;
        }
        position = page.cursor === null ? undefined : { after: page.cursor, offset: 0 };
      }
      if (position) next[host] = position;
    }
    return { repositories, nextCursor: Mcp.nextCursor(next), unavailable };
  });

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "GitHubMcpDiscovery.readRepository",
  )(function* (input) {
    const [owner, name] = input.repository.split("/");
    if (!validRepository(input.repository)) return undefined;
    const host = normalizeHost(input.host);
    const answer = yield* graphql(host, REPOSITORY_QUERY, { owner, name }).pipe(
      Effect.mapError((error: GitHubRequestPolicy.GitHubApiError) =>
        Mcp.unavailable(`GitHub could not read ${input.repository}: ${error.message}`),
      ),
    );
    return toRepository(host, asRecord(asRecord(answer)?.data)?.repository);
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "GitHubMcpDiscovery.readRootFile",
  )(function* (input) {
    const project = yield* repositoryPath(input.repository);
    const response = yield* rest
      .rest({
        host: normalizeHost(input.host),
        operation: "mcpRootFile",
        path: `${project}/contents/${input.path}?ref=${encodeURIComponent(input.commit)}`,
        accept: "application/vnd.github.raw",
        maxResponseBytes: Mcp.MAX_ROOT_FILE_BYTES,
        allowReserve: false,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "GitHubApiNotFoundError"
            ? Mcp.notFound(`${input.repository} has no root ${input.path} at that commit.`)
            : Mcp.unavailable(`GitHub could not read ${input.path}: ${error.message}`),
        ),
      );
    return yield* Effect.fromOption(Mcp.parseJson(response.body), () =>
      Mcp.notFound(`${input.repository} has a root ${input.path} that is not JSON.`),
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
            ? Mcp.notFound(`GitHub has no release ${tag} on that repository.`)
            : Mcp.unavailable(`GitHub could not read that release: ${error.message}`),
        ),
      );
    const asset = asArray(asRecord(Mcp.parseJson(release.body).pipe(Option.getOrUndefined))?.assets)
      .map((candidate) => asRecord(candidate))
      .find((candidate) => asString(candidate?.name) === assetName);
    const id = asNumber(asset?.id);
    if (id === undefined) {
      return yield* Mcp.notFound(`GitHub has no release asset ${assetName} under ${tag}.`);
    }
    return new URL(
      `${GitHubRequestPolicy.gitHubApiUrls(host).rest}/${project}/releases/assets/${id}`,
    );
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("GitHubMcpDiscovery.download")(
    function* (input) {
      const host = normalizeHost(input.host);
      const project = yield* repositoryPath(input.repository);
      const credential = yield* rest
        .credential(host)
        .pipe(
          Effect.mapError(() => Mcp.unavailable(`No GitHub credential is available for ${host}.`)),
        );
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
      const url = yield* Mcp.downloadUrl("GitHub", artifact.url);
      const path = Mcp.downloadPath(url, `https://${host}`, input.repository, "releases/download");
      const asset = path.pop();
      if (asset && path.length) {
        return yield* fetchBytes(yield* releaseAssetUrl(host, project, path.join("/"), asset));
      }
      return yield* fetchBytes(url);
    },
  );

  return { listRepositories, readRepository, readRootFile, download };
});
