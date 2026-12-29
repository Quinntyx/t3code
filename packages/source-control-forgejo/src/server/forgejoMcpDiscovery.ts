import { type SourceControlMcpDiscovery } from "@t3tools/source-control-core/server/driver";
import * as Mcp from "@t3tools/source-control-core/server/mcpDiscovery";
import { downloadMcpArtifact } from "@t3tools/source-control-core/server/mcpDownload";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ForgejoCli from "./ForgejoCli.ts";

const { asArray, asRecord, nonblank } = Mcp;

const failure = (message: string) => (error: ForgejoCli.ForgejoCliError) =>
  error.reason === "not-found" ? Mcp.notFound(message) : Mcp.unavailable(message);

interface HostLogin {
  readonly host: string;
  /** The login's server URL, without a trailing slash and including any URL mount. */
  readonly url: string;
  readonly command: "fj" | "tea";
  readonly name: string;
}

const decodePosition = Schema.decodeUnknownOption(Mcp.Position);

const latestRelease = (text: string | undefined) => {
  for (const entry of asArray(Mcp.json(text))) {
    const release = asRecord(entry);
    if (release === undefined || release.draft === true) continue;
    const tag = nonblank(release.tag_name);
    const assetNames = Mcp.mcpbAssetNames(
      asArray(release.assets).map((asset) => nonblank(asRecord(asset)?.name)),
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
    const useTea = fj._tag === "Success" ? !fj.success.length : fj.failure.reason === "missing-cli";
    const command = useTea ? "tea" : "fj";
    const entries = useTea
      ? yield* listLogins({ cwd: home, command }).pipe(Effect.orElseSucceed(() => []))
      : fj._tag === "Success"
        ? fj.success
        : [];
    const logins = new Map<string, HostLogin>();
    for (const { url, name } of entries) {
      const parsed = URL.parse(url);
      if (!parsed) continue;
      const host = normalizeHost(parsed.host);
      if (!logins.has(host))
        logins.set(host, { host, url: url.replace(/\/+$/, ""), command, name });
    }
    return [...logins.values()];
  });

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

  const inspectRepository = Effect.fn("ForgejoMcpDiscovery.inspectRepository")(function* (
    login: HostLogin,
    repository: Record<string, unknown>,
  ) {
    const fullName = nonblank(repository.full_name);
    if (fullName === undefined) return undefined;
    const base = `repos/${Mcp.encodedPath(fullName)}`;
    const read = (path: string) =>
      api(login, `${base}/${path}`, fullName).pipe(
        Effect.map((result) => result.stdout),
        Effect.orElseSucceed(() => undefined),
      );
    // The files are read at the head commit, so installing that commit installs what was listed.
    const commit = nonblank(asRecord(asArray(Mcp.json(yield* read("commits?limit=1")))[0])?.sha);
    if (commit === undefined) return undefined;
    const ref = encodeURIComponent(commit);
    return yield* Mcp.inspectFiles(
      {
        host: login.host,
        repository: fullName,
        commit,
        description: nonblank(repository.description),
        isPrivate: repository.private === true,
        url: nonblank(repository.html_url) ?? `${login.url}/${fullName}`,
      },
      (file) => read(`raw/${file}?ref=${ref}`),
      read("releases?limit=5").pipe(Effect.map(latestRelease)),
    );
  });
  const unavailableMessage = (error: ForgejoCli.ForgejoCliError) =>
    error.reason === "missing-cli"
      ? "Install the Forgejo CLI (`fj`) or Gitea CLI (`tea`) and log in to browse repositories."
      : "Could not list the account's repositories on this server.";

  const loginFor = Effect.fn("ForgejoMcpDiscovery.loginFor")(function* (host: string) {
    const logins = yield* authenticatedLogins;
    const login = logins.find((entry) => entry.host === normalizeHost(host));
    if (!login) return yield* Mcp.notFound(`No Forgejo login is configured for ${host}.`);
    return login;
  });

  const listRepositories: SourceControlMcpDiscovery["listRepositories"] = Effect.fn(
    "ForgejoMcpDiscovery.listRepositories",
  )(function* (input) {
    const saved =
      input.cursor === undefined ? undefined : (asRecord(Mcp.cursorData(input.cursor)) ?? {});
    const { repositories, scan } = Mcp.repositoryScan(input.query);
    const unavailable: Array<{ host: string; message: string }> = [];
    const next: Record<string, typeof Mcp.firstPage> = {};
    for (const login of yield* authenticatedLogins) {
      const { host } = login;
      const start = saved ? Option.getOrUndefined(decodePosition(saved[host])) : Mcp.firstPage;
      if (!start || start.page < 1 || start.offset < 0) continue;
      const position = yield* scan(
        start,
        (page) =>
          api(login, `user/repos?limit=${Mcp.PAGE_SIZE}&page=${page}`).pipe(
            Effect.map((result) => asArray(Mcp.json(result.stdout))),
            Effect.tapError((error) =>
              Effect.logWarning("could not list Forgejo repositories for MCP servers", {
                host,
                reason: error.reason,
                detail: error.detail,
              }),
            ),
            Effect.catch((error) => {
              unavailable.push({ host, message: unavailableMessage(error) });
              return Effect.succeed([]);
            }),
          ),
        (entry) => inspectRepository(login, entry),
      );
      if (position) next[host] = position;
    }
    return { repositories, nextCursor: Mcp.nextCursor(next, false), unavailable };
  });

  const readRootFile: SourceControlMcpDiscovery["readRootFile"] = Effect.fn(
    "ForgejoMcpDiscovery.readRootFile",
  )(function* (input) {
    const login = yield* loginFor(input.host);
    const base = `repos/${Mcp.encodedPath(input.repository)}`;
    const answer = yield* api(
      login,
      `${base}/raw/${encodeURIComponent(input.path)}?ref=${encodeURIComponent(input.commit)}`,
      input.repository,
    ).pipe(Effect.mapError(failure(`Could not read ${input.path} from ${input.repository}.`)));
    return yield* Effect.fromOption(Mcp.parseJson(answer.stdout), () =>
      Mcp.unavailable(`${input.path} in ${input.repository} is not valid JSON.`),
    );
  });

  const assetUrl = Effect.fn("ForgejoMcpDiscovery.assetUrl")(function* (
    login: HostLogin,
    repository: string,
    tag: string,
    assetName: string,
  ) {
    const base = `repos/${Mcp.encodedPath(repository)}`;
    const answer = yield* api(
      login,
      `${base}/releases/tags/${encodeURIComponent(tag)}`,
      repository,
    ).pipe(Effect.mapError(failure(`Could not read release ${tag} of ${repository}.`)));
    const asset = asArray(asRecord(Mcp.json(answer.stdout))?.assets)
      .map(asRecord)
      .find((entry) => nonblank(entry?.name) === assetName);
    const href = nonblank(asset?.browser_download_url);
    if (href === undefined) {
      return yield* Mcp.notFound(
        `Release ${tag} of ${repository} has no asset named ${assetName}.`,
      );
    }
    const url = URL.parse(href);
    if (url === null) {
      return yield* Mcp.unavailable(
        `Release ${tag} of ${repository} has an unreadable asset address.`,
      );
    }
    return url;
  });

  const download: SourceControlMcpDiscovery["download"] = Effect.fn("ForgejoMcpDiscovery.download")(
    function* (input) {
      if (input.maxBytes <= 0) {
        return yield* Mcp.invalidInput("The download size limit must be positive.");
      }
      const login = yield* loginFor(input.host);
      const base = `repos/${Mcp.encodedPath(input.repository)}`;
      const artifact = input.artifact;
      let url: URL;
      if (artifact.kind === "archive") {
        url = new URL(
          `${login.url}/api/v1/${base}/archive/${encodeURIComponent(artifact.commit)}.zip`,
        );
      } else if (artifact.kind === "url") {
        url = yield* Mcp.downloadUrl("Forgejo", artifact.url);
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
        // Only this repository's own paths get the token, on every hop. A release asset
        // downloads from an attachment address, which names no repository.
        credential:
          token === undefined
            ? undefined
            : {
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
        maxBytes: input.maxBytes,
        label: "Forgejo",
      });
    },
  );

  const readRepository: SourceControlMcpDiscovery["readRepository"] = Effect.fn(
    "ForgejoMcpDiscovery.readRepository",
  )(function* (input) {
    const login = yield* loginFor(input.host).pipe(Effect.orElseSucceed(() => undefined));
    if (login === undefined) return undefined;
    const path = `repos/${Mcp.encodedPath(input.repository)}`;
    const answer = yield* api(login, path, input.repository).pipe(Effect.option);
    const record = Option.isSome(answer) ? asRecord(Mcp.json(answer.value.stdout)) : undefined;
    if (record === undefined) return undefined;
    return yield* inspectRepository(login, record);
  });

  return { listRepositories, readRepository, readRootFile, download };
});
