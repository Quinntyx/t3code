import { type SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import { withCredential } from "@t3tools/source-control-core/server/credentialedFetch";
import * as Mcp from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact, readMcpBytes } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mcpBundleFileName } from "@t3tools/shared/mcpRegistration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";

import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as GitLabCli from "./GitLabCli.ts";

const { asArray, asRecord, asString } = Mcp;

const MAX_API_BYTES = 8 * 1024 * 1024;

const decodeCursor = Mcp.hostCursor("GitLab", Mcp.Position);
const json = (text: string | undefined) => Mcp.json(text, MAX_API_BYTES);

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
const readRelease = (releases: unknown) => {
  const release = asRecord(asArray(releases)[0]);
  const tag = asString(release?.tag_name);
  if (tag === undefined) return undefined;
  const assetNames = Mcp.mcpbAssetNames(asArray(asRecord(release?.assets)?.links).map(linkFile));
  return assetNames.length === 0 ? undefined : { tag, assetNames };
};

const readGlabToken = (text: string): string | undefined => {
  const token = /(?:Token\s+found|Token):\s*(\S+)/iu.exec(text)?.[1];
  return token === undefined || /^\*+$/u.test(token) ? undefined : token;
};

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
  });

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

  const credentials = Effect.fn("GitLabMcpDiscovery.credentials")(function* (raw: string) {
    const host = normalizeHost(raw);
    const token = yield* hostToken(host);
    if (!token) return yield* Mcp.unavailable(`No GitLab credential is available for ${host}.`);
    return { host, token };
  });

  const api = Effect.fn("GitLabMcpDiscovery.api")(function* (
    host: string,
    token: string,
    path: string,
    maxBytes = MAX_API_BYTES,
  ) {
    const answered = yield* httpClient
      .execute(HttpClientRequest.get(`https://${host}/api/v4/${path}`))
      .pipe(
        withCredential({ origin: `https://${host}`, headers: bearer(token) }),
        Effect.timeoutOption(30_000),
        Effect.mapError(() => Mcp.unavailable(`Could not reach GitLab at ${host}.`)),
      );
    if (Option.isNone(answered)) return yield* Mcp.unavailable(`GitLab at ${host} did not answer.`);
    const response = answered.value;
    if (response.status === 404) return undefined;
    if (response.status < 200 || response.status >= 300) {
      return yield* Mcp.unavailable(`GitLab at ${host} answered ${response.status}.`);
    }
    if (Number(response.headers["content-length"] ?? 0) > maxBytes) return undefined;
    const bytes = yield* readMcpBytes(response.stream, maxBytes).pipe(
      Effect.mapError(() => Mcp.unavailable(`Reading from GitLab at ${host} broke off.`)),
    );
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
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
      api(host, token, path).pipe(Effect.orElseSucceed(() => undefined));
    // The files are read at the head commit, so installing that commit installs what was listed.
    const commit = asString(
      asRecord(
        asRecord(json(yield* read(`${base}/repository/branches/${encodeURIComponent(branch)}`)))
          ?.commit,
      )?.id,
    );
    if (commit === undefined) return undefined;
    const ref = encodeURIComponent(commit);
    return yield* Mcp.inspectFiles(
      {
        host,
        repository,
        commit,
        description: asString(raw.description),
        isPrivate: asString(raw.visibility) !== "public",
        url: asString(raw.web_url) ?? `https://${host}/${repository}`,
      },
      (file) => read(`${base}/repository/files/${file}/raw?ref=${ref}`),
      read(`${base}/releases?per_page=1`).pipe(Effect.map((text) => readRelease(json(text)))),
    );
  });

  const listPage = Effect.fn("GitLabMcpDiscovery.listPage")(function* (
    host: string,
    token: string,
    page: number,
  ) {
    const text = yield* api(
      host,
      token,
      `projects?membership=true&order_by=last_activity_at&per_page=${Mcp.PAGE_SIZE}&page=${page}`,
    );
    return asArray(json(text)).flatMap((project) => {
      const record = asRecord(project);
      return record === undefined ? [] : [record];
    });
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "GitLabMcpDiscovery.listRepositories",
  )(function* (input) {
    const saved = yield* decodeCursor(input.cursor);
    const { repositories, scan } = Mcp.repositoryScan(input.query);
    const unavailable: Array<{ host: string; message: string }> = [];
    const next: Record<string, typeof Mcp.firstPage> = {};
    for (const host of yield* authenticatedHosts) {
      const start = input.cursor === undefined ? Mcp.firstPage : saved[host];
      if (!start) continue;
      const token = yield* hostToken(host);
      if (!token) {
        unavailable.push({ host, message: `No GitLab credential is available for ${host}.` });
        continue;
      }
      const result = yield* scan(
        start,
        (page) => listPage(host, token, page),
        (entry) => inspect(host, token, entry),
        "path_with_namespace",
      ).pipe(Effect.result);
      if (result._tag === "Failure") unavailable.push({ host, message: result.failure.message });
      else if (result.success) next[host] = result.success;
    }
    return { repositories, nextCursor: Mcp.nextCursor(next), unavailable };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "GitLabMcpDiscovery.readRootFile",
  )(function* (input) {
    const { host, token } = yield* credentials(input.host);
    const text = yield* api(
      host,
      token,
      `projects/${encodeURIComponent(input.repository)}/repository/files/${input.path}/raw?ref=${encodeURIComponent(input.commit)}`,
      Mcp.MAX_ROOT_FILE_BYTES,
    );
    if (text === undefined) {
      return yield* Mcp.notFound(`${input.repository} has no root ${input.path} at that commit.`);
    }
    return yield* Effect.fromOption(Mcp.parseJson(text), () =>
      Mcp.notFound(`${input.repository} has a root ${input.path} that is not JSON.`),
    );
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("GitLabMcpDiscovery.download")(
    function* (input) {
      const { host, token } = yield* credentials(input.host);
      const project = `projects/${encodeURIComponent(input.repository)}`;
      const artifact = input.artifact;
      const forgeOrigin = new URL(`https://${host}`).origin;
      let url: URL;
      if (artifact.kind === "archive") {
        url = new URL(
          `https://${host}/api/v4/${project}/repository/archive.zip?sha=${encodeURIComponent(artifact.commit)}`,
        );
      } else if (artifact.kind === "url") {
        url = yield* Mcp.downloadUrl("GitLab", artifact.url);
      } else {
        const text = yield* api(
          host,
          token,
          `${project}/releases/${encodeURIComponent(artifact.tag)}`,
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
          return yield* Mcp.notFound(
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
    const { host, token } = yield* credentials(input.host);
    const project = `projects/${encodeURIComponent(input.repository)}`;
    const text = yield* api(host, token, project).pipe(Effect.orElseSucceed(() => undefined));
    const raw = asRecord(json(text));
    return raw === undefined ? undefined : yield* inspect(host, token, raw);
  });

  return { listRepositories, readRepository, readRootFile, download };
});
