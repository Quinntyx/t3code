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
  MAX_RELEASE_ASSETS,
  MAX_ROOT_FILE_BYTES,
  matchesMcpQuery,
  mcpbAssetNames,
  parseRootJson,
} from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as BitbucketApi from "./BitbucketApi.ts";

const DEFAULT_API_BASE_URL = "https://api.bitbucket.org/2.0";
const WEB_BASE_URL = "https://bitbucket.org";
const PAGE_SIZE = 50;
const MAX_WORKSPACE_PAGES = 5;
/** Bitbucket Cloud has no releases; `.mcpb` bundles hang off the repository's Downloads. */
const DOWNLOADS_TAG = "downloads";

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** The `values` of a Bitbucket paginated payload. */
const pageValues = (text: string | undefined): ReadonlyArray<unknown> =>
  asArray(asRecord(asJson(text))?.values);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asJson = (text: string | undefined): unknown | undefined => {
  if (text === undefined || Buffer.byteLength(text) > MAX_ROOT_FILE_BYTES) return undefined;
  const parsed = parseJson(text);
  return Option.isSome(parsed) ? parsed.value : undefined;
};

const statusOf = (error: unknown): number | undefined => {
  const status = asRecord(error)?.status;
  return typeof status === "number" ? status : undefined;
};

const failure = (error: unknown, message: string, notFoundStatus?: number) =>
  new McpCatalogError({
    reason:
      notFoundStatus !== undefined && statusOf(error) === notFoundStatus
        ? "not-found"
        : "unavailable",
    message,
  });

/** Where a call resumes the account's listing: a workspace, its page, and the index reached. */
interface Position {
  readonly workspace: number;
  readonly page: number;
  readonly offset: number;
}

const decodeCursor = (raw: string | undefined): Position => {
  if (raw === undefined) return { workspace: 0, page: 1, offset: 0 };
  const decoded = asRecord(
    parseJson(Buffer.from(raw, "base64url").toString("utf8")).pipe(Option.getOrUndefined),
  );
  const workspace = decoded?.workspace;
  const page = decoded?.page;
  const offset = decoded?.offset;
  return {
    workspace:
      typeof workspace === "number" && Number.isInteger(workspace) && workspace >= 0
        ? workspace
        : 0,
    page: typeof page === "number" && Number.isInteger(page) && page >= 1 ? page : 1,
    offset: typeof offset === "number" && Number.isInteger(offset) && offset >= 0 ? offset : 0,
  };
};

const encodeCursor = (state: Position) => Buffer.from(JSON.stringify(state)).toString("base64url");

const decodeSegment = (segment: string): string | undefined => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

/** The file name in `<web>/<workspace>/<repo>/downloads/<name>` when it names `repository`. */
function ownDownloadName(repository: string, raw: string): string | undefined {
  const url = URL.parse(raw);
  const requested = repository.split("/");
  if (url === null || url.origin !== WEB_BASE_URL || requested.length !== 2) return undefined;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  if (segments.length !== 4 || segments[2] !== "downloads") return undefined;
  const [workspace, name, , fileName] = segments;
  if (fileName === undefined) return undefined;
  const decoded = decodeSegment(fileName);
  return workspace?.toLowerCase() === requested[0]?.toLowerCase() &&
    name?.toLowerCase() === requested[1]?.toLowerCase() &&
    decoded !== undefined &&
    decoded !== ""
    ? decoded
    : undefined;
}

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
    get(path, MAX_ROOT_FILE_BYTES).pipe(
      Effect.map((result) => (result.truncated ? undefined : result.body)),
      Effect.orElseSucceed((): string | undefined => undefined),
    );

  const repositoryPath = (fullName: string) =>
    `/repositories/${fullName.split("/").map(encodeURIComponent).join("/")}`;

  const inspectRepository: (
    host: string,
    repository: Record<string, unknown>,
  ) => Effect.Effect<SourceControlMcpRepository | null> = Effect.fn(
    "BitbucketMcpDiscovery.inspectRepository",
  )(function* (host: string, repository: Record<string, unknown>) {
    const fullName = asString(repository.full_name);
    if (fullName === undefined) return null;
    const branch = asString(asRecord(repository.mainbranch)?.name);
    if (branch === undefined) return null;
    // The files are read at the head commit, so installing that commit installs what was listed.
    const head = asRecord(
      asJson(
        yield* readText(`${repositoryPath(fullName)}/refs/branches/${encodeURIComponent(branch)}`),
      ),
    );
    const commit = asString(asRecord(head?.target)?.hash);
    if (commit === undefined) return null;
    const base = `${repositoryPath(fullName)}/src/${encodeURIComponent(commit)}`;
    const [serverText, manifestText, downloadsText] = yield* Effect.all(
      [
        readText(`${base}/server.json`),
        readText(`${base}/manifest.json`),
        readText(`${repositoryPath(fullName)}/downloads?pagelen=${MAX_RELEASE_ASSETS}`),
      ],
      { concurrency: 3 },
    );
    const serverJson = parseRootJson(serverText);
    const parsedManifest = parseRootJson(manifestText);
    const manifest = isMcpbManifest(parsedManifest) ? parsedManifest : undefined;
    const assetNames = mcpbAssetNames(downloadNames(downloadsText));
    if (serverJson === undefined && manifest === undefined && assetNames.length === 0) return null;
    const links = asRecord(repository.links);
    const description = asString(repository.description);
    return {
      host,
      repository: fullName,
      url: asString(asRecord(links?.html)?.href) ?? `${WEB_BASE_URL}/${fullName}`,
      ...(description === undefined ? {} : { description }),
      isPrivate: asBoolean(repository.is_private) ?? false,
      commit,
      ...(serverJson === undefined ? {} : { serverJson }),
      ...(manifest === undefined ? {} : { manifest }),
      ...(assetNames.length === 0 ? {} : { release: { tag: DOWNLOADS_TAG, assetNames } }),
    } satisfies SourceControlMcpRepository;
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
    let workspacesPage = 1;
    let moreWorkspaces = false;
    let partialWorkspaces = false;
    for (; workspacesPage <= MAX_WORKSPACE_PAGES; workspacesPage += 1) {
      const answer = yield* get(
        `/user/workspaces?pagelen=${PAGE_SIZE}&page=${workspacesPage}`,
      ).pipe(Effect.result);
      if (answer._tag === "Failure") {
        partialWorkspaces = true;
        break;
      }
      const values = pageValues(answer.success.body);
      for (const entry of values) {
        const slug = asString(asRecord(asRecord(entry)?.workspace)?.slug);
        if (slug !== undefined) workspaces.push(slug);
      }
      moreWorkspaces = values.length === PAGE_SIZE;
      if (!moreWorkspaces) break;
    }
    if (workspaces.length === 0) {
      return {
        repositories: [],
        nextCursor: null,
        unavailable: [{ host, message: "Bitbucket did not list its workspaces." }],
      };
    }

    const cursor = decodeCursor(input.cursor);
    const query = input.query.trim().toLowerCase();
    let workspace = cursor.workspace;
    let page = cursor.page;
    let offset = cursor.offset;
    let examined = 0;
    let inspected = 0;
    let degraded = false;
    const repositories: Array<SourceControlMcpRepository> = [];
    while (
      workspace < workspaces.length &&
      repositories.length < MCP_DISCOVERY_PAGE_SIZE &&
      examined < MCP_DISCOVERY_SCAN_LIMIT &&
      inspected < MCP_DISCOVERY_INSPECT_LIMIT
    ) {
      const answer = yield* get(
        `/repositories/${encodeURIComponent(workspaces[workspace]!)}?role=member&sort=-updated_on&pagelen=${PAGE_SIZE}&page=${page}`,
      ).pipe(Effect.result);
      if (answer._tag === "Failure") {
        degraded = true;
        break;
      }
      const values = pageValues(answer.success.body);
      let index = offset;
      for (; index < values.length; index += 1) {
        if (
          repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
          examined >= MCP_DISCOVERY_SCAN_LIMIT ||
          inspected >= MCP_DISCOVERY_INSPECT_LIMIT
        ) {
          break;
        }
        examined += 1;
        const repository = asRecord(values[index]);
        if (
          repository === undefined ||
          !matchesMcpQuery(asString(repository.full_name), asString(repository.description), query)
        ) {
          continue;
        }
        inspected += 1;
        const inspectedRepository = yield* inspectRepository(host, repository).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (inspectedRepository !== null) repositories.push(inspectedRepository);
      }
      if (index < values.length) {
        offset = index;
        break;
      }
      offset = 0;
      if (values.length < PAGE_SIZE) {
        workspace += 1;
        page = 1;
      } else {
        page += 1;
      }
    }
    return {
      repositories,
      nextCursor: workspace < workspaces.length ? encodeCursor({ workspace, page, offset }) : null,
      unavailable:
        degraded || moreWorkspaces || partialWorkspaces
          ? [
              {
                host,
                message:
                  degraded || partialWorkspaces
                    ? "Bitbucket did not list all of its repositories."
                    : "Bitbucket listed only the first of its workspaces.",
              },
            ]
          : [],
    };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "BitbucketMcpDiscovery.readRootFile",
  )(function* (input) {
    const answer = yield* get(
      `${repositoryPath(input.repository)}/src/${encodeURIComponent(input.commit)}/${encodeURIComponent(input.path)}`,
    ).pipe(Effect.result);
    if (answer._tag === "Failure") {
      return yield* failure(
        answer.failure,
        `Could not read ${input.path} from ${input.repository}.`,
        404,
      );
    }
    const parsed = parseJson(answer.success.body);
    if (Option.isNone(parsed)) {
      return yield* new McpCatalogError({
        reason: "unavailable",
        message: `${input.path} in ${input.repository} is not valid JSON.`,
      });
    }
    return parsed.value;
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
    const answer = yield* get(`${repositoryPath(repository)}/downloads?pagelen=${PAGE_SIZE}`).pipe(
      Effect.result,
    );
    if (answer._tag === "Failure") {
      return yield* failure(answer.failure, `Could not read the downloads of ${repository}.`, 404);
    }
    const asset = pageValues(answer.success.body)
      .map(asRecord)
      .find((entry) => asString(entry?.name) === assetName);
    const href = asString(asRecord(asRecord(asset?.links)?.self)?.href);
    const url = href === undefined ? null : URL.parse(href);
    if (url === null) {
      return yield* new McpCatalogError({
        reason: "not-found",
        message: `${repository} has no download named ${assetName}.`,
      });
    }
    return url;
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn(
    "BitbucketMcpDiscovery.download",
  )(function* (input) {
    if (input.maxBytes <= 0) {
      return yield* new McpCatalogError({
        reason: "invalid-input",
        message: "The download size limit must be positive.",
      });
    }
    const artifact = input.artifact;
    const fromWeb = artifact.kind === "archive";
    let url: URL;
    if (artifact.kind === "archive") {
      url = new URL(
        `${WEB_BASE_URL}/${input.repository.split("/").map(encodeURIComponent).join("/")}/get/${encodeURIComponent(artifact.commit)}.zip`,
      );
    } else if (artifact.kind === "url") {
      const name = ownDownloadName(input.repository, artifact.url);
      if (name !== undefined) {
        url = yield* assetUrl(input.repository, name);
      } else {
        const named = URL.parse(artifact.url);
        if (named === null) {
          return yield* new McpCatalogError({
            reason: "invalid-input",
            message: `Bitbucket cannot download ${artifact.url}.`,
          });
        }
        url = named;
      }
    } else {
      url = yield* assetUrl(input.repository, artifact.assetName);
    }
    const credentials = yield* authHeaders;
    return yield* downloadMcpArtifact({
      httpClient,
      url,
      ...(credentials === undefined
        ? {}
        : {
            // Only this repository's own paths get the credentials, on every hop: a server.json
            // can name another repository they also read.
            credential: {
              origin: new URL(fromWeb ? WEB_BASE_URL : apiBase).origin,
              pathPrefixes: [
                new URL(`${apiBase}/repositories/${input.repository}/`).pathname,
                `/${input.repository}/`,
              ],
              headers: credentials,
            },
          }),
      maxBytes: input.maxBytes,
      label: "Bitbucket",
    });
  });

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "BitbucketMcpDiscovery.readRepository",
  )(function* (input) {
    const record = asRecord(asJson(yield* readText(repositoryPath(input.repository))));
    if (record === undefined) return undefined;
    return (yield* inspectRepository(normalizeHost(input.host), record)) ?? undefined;
  });

  return {
    listRepositories,
    readRepository,
    readRootFile,
    download,
  } satisfies SourceControlMcpDiscovery;
});

/** The file names in a repository's Downloads payload. */
const downloadNames = (text: string | undefined): ReadonlyArray<string> =>
  pageValues(text).flatMap((entry) => {
    const name = asString(asRecord(entry)?.name);
    return name === undefined ? [] : [name];
  });
