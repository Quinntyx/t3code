import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The most a root `server.json` or `manifest.json` may weigh before it is ignored. */
export const MAX_ROOT_FILE_BYTES = 256 * 1024;
/** The most `.mcpb` assets one release lists. */
export const MAX_RELEASE_ASSETS = 25;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A root file's JSON object; undefined when it is absent, too large, not JSON, or not an object. */
export const parseRootJson = (
  text: string | undefined,
): Readonly<Record<string, unknown>> | undefined => {
  if (text === undefined || Buffer.byteLength(text, "utf8") > MAX_ROOT_FILE_BYTES) return undefined;
  const parsed = Option.getOrUndefined(decodeJson(text));
  return isPlainObject(parsed) ? parsed : undefined;
};

/** Whether a root `manifest.json` names an MCP server; Chrome extension and PWA manifests do not. */
export const isMcpbManifest = (value: unknown): boolean =>
  isPlainObject(value) && isPlainObject(value.server) && isPlainObject(value.server.mcp_config);

/** The `.mcpb` names among `names`, at most `MAX_RELEASE_ASSETS`. */
export const mcpbAssetNames = (names: ReadonlyArray<string | undefined>): ReadonlyArray<string> =>
  names
    .filter((name): name is string => name !== undefined && name.toLowerCase().endsWith(".mcpb"))
    .slice(0, MAX_RELEASE_ASSETS);

/** Whether a listing entry with this full name and description matches a lowercased query. */
export const matchesMcpQuery = (
  fullName: string | undefined,
  description: string | undefined,
  query: string,
): boolean =>
  query === "" || `${fullName ?? ""} ${description ?? ""}`.toLowerCase().includes(query);

/**
 * Whether `url` is one of `repository`'s own addresses on its forge: its web pages, downloads and
 * API routes. A token goes only there, since another repository's address could be one it reads.
 */
export const isRepositoryAddress = (url: URL, forgeOrigin: string, repository: string): boolean => {
  if (url.origin !== forgeOrigin) return false;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return false;
  }
  const own = repository.toLowerCase();
  return [`/${own}/`, `/api/v1/repos/${own}/`, `/api/v4/projects/${own}/`].some((prefix) =>
    path.startsWith(prefix),
  );
};
