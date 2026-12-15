import { type SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import * as Mcp from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as BitbucketApi from "./BitbucketApi.ts";

const { asArray, asRecord, nonblank } = Mcp;

const DEFAULT_API_BASE_URL = "https://api.bitbucket.org/2.0";
const WEB_BASE_URL = "https://bitbucket.org";

const MAX_WORKSPACE_PAGES = 5;
/** Bitbucket Cloud has no releases; `.mcpb` bundles hang off the repository's Downloads. */
const DOWNLOADS_TAG = "downloads";

/** The `values` of a Bitbucket paginated payload. */
const pageValues = (text: string | undefined): ReadonlyArray<unknown> =>
  asArray(asRecord(Mcp.json(text))?.values);

const failure = (message: string) => (error: BitbucketApi.BitbucketApiError) =>
  "status" in error && error.status === 404 ? Mcp.notFound(message) : Mcp.unavailable(message);

const indexOr = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isInteger(value) && value >= fallback ? value : fallback;

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* BitbucketApi.BitbucketApi;
  const httpClient = yield* HttpClient.HttpClient;
  const apiBase = (yield* Config.String("T3CODE_BITBUCKET_API_BASE_URL").pipe(
    Config.withDefault(DEFAULT_API_BASE_URL),
    Effect.orDie,
  )).replace(/\/+$/u, "");

  const get = (path: string, maxBytes?: number) =>
    api.request({
      method: "GET",
      url: `${apiBase}${path}`,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });

  const readText = (path: string) =>
    get(path, Mcp.MAX_ROOT_FILE_BYTES).pipe(
      Effect.map((result) => (result.truncated ? undefined : result.body)),
      Effect.orElseSucceed((): string | undefined => undefined),
    );

  const repositoryPath = (fullName: string) => `/repositories/${Mcp.encodedPath(fullName)}`;

  const inspectRepository = Effect.fn("BitbucketMcpDiscovery.inspectRepository")(function* (
    host: string,
    repository: Record<string, unknown>,
  ) {
    const fullName = nonblank(repository.full_name);
    if (!fullName) return undefined;
    const branch = nonblank(asRecord(repository.mainbranch)?.name);
    if (!branch) return undefined;
    // The files are read at the head commit, so installing that commit installs what was listed.
    const head = asRecord(
      Mcp.json(
        yield* readText(`${repositoryPath(fullName)}/refs/branches/${encodeURIComponent(branch)}`),
      ),
    );
    const commit = nonblank(asRecord(head?.target)?.hash);
    if (!commit) return undefined;
    const base = `${repositoryPath(fullName)}/src/${encodeURIComponent(commit)}`;
    return yield* Mcp.inspectFiles(
      {
        host,
        repository: fullName,
        commit,
        description: nonblank(repository.description),
        isPrivate: repository.is_private === true,
        url:
          nonblank(asRecord(asRecord(repository.links)?.html)?.href) ??
          `${WEB_BASE_URL}/${fullName}`,
      },
      (file) => readText(`${base}/${file}`),
      readText(`${repositoryPath(fullName)}/downloads?pagelen=${Mcp.MAX_RELEASE_ASSETS}`).pipe(
        Effect.map((text) => {
          const assetNames = Mcp.mcpbAssetNames(
            pageValues(text).map((entry) => nonblank(asRecord(entry)?.name)),
          );
          return assetNames.length ? { tag: DOWNLOADS_TAG, assetNames } : undefined;
        }),
      ),
    );
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "BitbucketMcpDiscovery.listRepositories",
  )(function* (input) {
    const auth = yield* api.probeAuth;
    const host = normalizeHost(Option.getOrElse(auth.host, () => "bitbucket.org"));
    if (auth.status !== "authenticated") {
      return {
        repositories: [],
        nextCursor: null,
        unavailable: [{ host, message: "Sign in to Bitbucket to browse its repositories." }],
      };
    }
    const workspaces: Array<string> = [];
    let moreWorkspaces = false;
    let degraded = false;
    for (let page = 1; page <= MAX_WORKSPACE_PAGES; page++) {
      const answer = yield* get(`/user/workspaces?pagelen=${Mcp.PAGE_SIZE}&page=${page}`).pipe(
        Effect.result,
      );
      if (answer._tag === "Failure") {
        degraded = true;
        break;
      }
      const values = pageValues(answer.success.body);
      for (const entry of values) {
        const slug = nonblank(asRecord(asRecord(entry)?.workspace)?.slug);
        if (slug !== undefined) workspaces.push(slug);
      }
      moreWorkspaces = values.length === Mcp.PAGE_SIZE;
      if (!moreWorkspaces) break;
    }
    if (workspaces.length === 0) {
      return {
        repositories: [],
        nextCursor: null,
        unavailable: [{ host, message: "Bitbucket did not list its workspaces." }],
      };
    }

    const cursor = input.cursor ? asRecord(Mcp.cursorData(input.cursor)) : undefined;
    let workspace = indexOr(cursor?.workspace);
    let start = { page: indexOr(cursor?.page, 1), offset: indexOr(cursor?.offset) };
    const { repositories, scan, full } = Mcp.repositoryScan(input.query);
    let retry = false;
    while (workspace < workspaces.length && !full()) {
      const slug = encodeURIComponent(workspaces[workspace]!);
      const position = yield* scan(
        start,
        (page) =>
          get(
            `/repositories/${slug}?role=member&sort=-updated_on&pagelen=${Mcp.PAGE_SIZE}&page=${page}`,
          ).pipe(
            Effect.map((response) => pageValues(response.body)),
            Effect.orElseSucceed(() => {
              retry = true;
              if (page !== start.page) start = { page, offset: 0 };
              return [];
            }),
          ),
        (entry) => inspectRepository(host, entry),
      );
      if (retry) break;
      if (position) {
        start = position;
        break;
      }
      workspace++;
      start = Mcp.firstPage;
    }
    const message =
      degraded || retry
        ? "Bitbucket did not list all of its repositories."
        : "Bitbucket listed only the first of its workspaces.";
    return {
      repositories,
      nextCursor: workspace < workspaces.length ? Mcp.encodeCursor({ workspace, ...start }) : null,
      unavailable: degraded || retry || moreWorkspaces ? [{ host, message }] : [],
    };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "BitbucketMcpDiscovery.readRootFile",
  )(function* (input) {
    const answer = yield* get(
      `${repositoryPath(input.repository)}/src/${encodeURIComponent(input.commit)}/${encodeURIComponent(input.path)}`,
    ).pipe(Effect.mapError(failure(`Could not read ${input.path} from ${input.repository}.`)));
    return yield* Effect.fromOption(Mcp.parseJson(answer.body), () =>
      Mcp.unavailable(`${input.path} in ${input.repository} is not valid JSON.`),
    );
  });

  const authHeaders = Effect.gen(function* () {
    const header = yield* api.httpAuthHeader;
    return header === undefined ? undefined : { authorization: Redacted.value(header) };
  }).pipe(Effect.orElseSucceed(() => undefined));

  /** The `Downloads` entry named `assetName`, which is where a Bitbucket repository keeps `.mcpb`. */
  const assetUrl = Effect.fn("BitbucketMcpDiscovery.assetUrl")(function* (
    repository: string,
    assetName: string,
  ) {
    const answer = yield* get(
      `${repositoryPath(repository)}/downloads?pagelen=${Mcp.PAGE_SIZE}`,
    ).pipe(Effect.mapError(failure(`Could not read the downloads of ${repository}.`)));
    const asset = pageValues(answer.body)
      .map(asRecord)
      .find((entry) => nonblank(entry?.name) === assetName);
    const href = nonblank(asRecord(asRecord(asset?.links)?.self)?.href);
    const url = href === undefined ? null : URL.parse(href);
    if (url === null) {
      return yield* Mcp.notFound(`${repository} has no download named ${assetName}.`);
    }
    return url;
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn(
    "BitbucketMcpDiscovery.download",
  )(function* (input) {
    if (input.maxBytes <= 0) {
      return yield* Mcp.invalidInput("The download size limit must be positive.");
    }
    const artifact = input.artifact;

    let url: URL;
    if (artifact.kind === "archive") {
      url = new URL(
        `${WEB_BASE_URL}/${Mcp.encodedPath(input.repository)}/get/${encodeURIComponent(artifact.commit)}.zip`,
      );
    } else if (artifact.kind === "url") {
      const named = yield* Mcp.downloadUrl("Bitbucket", artifact.url);
      const path = Mcp.downloadPath(named, WEB_BASE_URL, input.repository, "downloads");
      url = path.length === 1 ? yield* assetUrl(input.repository, path[0]!) : named;
    } else {
      url = yield* assetUrl(input.repository, artifact.assetName);
    }
    const credentials = yield* authHeaders;
    return yield* downloadMcpArtifact({
      httpClient,
      url,
      // Only this repository's own paths get the credentials, on every hop: a server.json
      // can name another repository they also read.
      credential:
        credentials === undefined
          ? undefined
          : {
              origin: new URL(artifact.kind === "archive" ? WEB_BASE_URL : apiBase).origin,
              pathPrefixes: [
                new URL(`${apiBase}/repositories/${input.repository}/`).pathname,
                `/${input.repository}/`,
              ],
              headers: credentials,
            },
      maxBytes: input.maxBytes,
      label: "Bitbucket",
    });
  });

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "BitbucketMcpDiscovery.readRepository",
  )(function* (input) {
    const record = asRecord(Mcp.json(yield* readText(repositoryPath(input.repository))));
    if (record === undefined) return undefined;
    return yield* inspectRepository(normalizeHost(input.host), record);
  });

  return { listRepositories, readRepository, readRootFile, download };
});
