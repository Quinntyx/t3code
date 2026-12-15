import { McpCatalogError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  MCP_DISCOVERY_INSPECT_LIMIT,
  MCP_DISCOVERY_PAGE_SIZE,
  MCP_DISCOVERY_SCAN_LIMIT,
  type SourceControlMcpRepository,
} from "./driver.ts";

export const MAX_ROOT_FILE_BYTES = 256 * 1024;
export const MAX_RELEASE_ASSETS = 25;
export const PAGE_SIZE = 50;
export const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
export const asRecord = (value: unknown) => (Predicate.isObject(value) ? value : undefined);
export const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
export const nonblank = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : undefined;
export const asString = (value: unknown) => nonblank(value)?.trim();
export const json = (text: string | undefined, limit = MAX_ROOT_FILE_BYTES) =>
  text === undefined || Buffer.byteLength(text) > limit
    ? undefined
    : Option.getOrUndefined(parseJson(text));
export const parseRootJson = (text: string | undefined) => asRecord(json(text));
export const isMcpbManifest = (value: unknown) =>
  Predicate.isObject(asRecord(asRecord(value)?.server)?.mcp_config);
export const mcpbAssetNames = (names: readonly (string | undefined)[]) =>
  names
    .filter((name): name is string => name !== undefined && name.toLowerCase().endsWith(".mcpb"))
    .slice(0, MAX_RELEASE_ASSETS);
export const matchesMcpQuery = (
  fullName: string | undefined,
  description: string | undefined,
  query: string,
) => query === "" || `${fullName ?? ""} ${description ?? ""}`.toLowerCase().includes(query);

export const notFound = (message: string) => new McpCatalogError({ reason: "not-found", message });
export const unavailable = (message: string) =>
  new McpCatalogError({ reason: "unavailable", message });
export const invalidInput = (message: string) =>
  new McpCatalogError({ reason: "invalid-input", message });
export const encodedPath = (name: string) => name.split("/").map(encodeURIComponent).join("/");

export const downloadUrl = (label: string, raw: string) => {
  const url = URL.parse(raw);
  return url ? Effect.succeed(url) : Effect.fail(invalidInput(`${label} cannot download ${raw}.`));
};

// Only a download under this repository may be translated to an authenticated asset lookup.
export function downloadPath(
  url: URL,
  origin: string,
  repository: string,
  route: string,
): string[] {
  if (url.origin !== origin || repository.split("/").length !== 2) return [];
  const [owner, name, ...path] = url.pathname.split("/").filter(Boolean);
  if (!owner || !name || `${owner}/${name}`.toLowerCase() !== repository.toLowerCase()) return [];
  for (const segment of route.split("/")) if (path.shift() !== segment) return [];
  try {
    return path.map((part) => decodeURIComponent(part));
  } catch {
    return [];
  }
}

export function listedRepository(
  metadata: SourceControlMcpRepository,
  serverJson: unknown,
  manifest: unknown,
  release: SourceControlMcpRepository["release"],
): SourceControlMcpRepository | undefined {
  const usable = isMcpbManifest(manifest);
  if (!serverJson && !usable && !release) return undefined;
  return {
    ...metadata,
    ...(serverJson ? { serverJson } : {}),
    ...(usable ? { manifest } : {}),
    ...(release ? { release } : {}),
  };
}

// Read both files at the same commit, never at a moving branch tip.
export const inspectFiles = Effect.fn("McpDiscovery.inspectFiles")(function* (
  metadata: SourceControlMcpRepository,
  read: (file: string) => Effect.Effect<string | undefined>,
  release: Effect.Effect<SourceControlMcpRepository["release"]>,
) {
  const [server, manifest, assets] = yield* Effect.all(
    [read("server.json"), read("manifest.json"), release],
    { concurrency: 3 },
  );
  return listedRepository(metadata, parseRootJson(server), parseRootJson(manifest), assets);
});

export const encodeCursor = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
export const cursorData = (raw: string) => json(Buffer.from(raw, "base64url").toString(), Infinity);
export const Position = Schema.Struct({ page: Schema.Int, offset: Schema.Int });
export const firstPage = { page: 1, offset: 0 };
export const nextCursor = (pages: Record<string, unknown>, versioned = true) =>
  Object.keys(pages).length === 0 ? null : encodeCursor(versioned ? { v: 2, pages } : pages);

export function hostCursor<P>(label: string, position: Schema.Codec<P>) {
  const decode = Schema.decodeUnknownOption(
    Schema.Struct({ v: Schema.Literal(2), pages: Schema.Record(Schema.String, position) }),
  );
  return (raw: string | undefined): Effect.Effect<Readonly<Record<string, P>>, McpCatalogError> => {
    if (raw === undefined) return Effect.succeed({});
    const decoded = decode(cursorData(raw));
    return Option.isSome(decoded)
      ? Effect.succeed(decoded.value.pages)
      : Effect.fail(invalidInput(`That ${label} directory cursor is not one this server issued.`));
  };
}

// Numbered REST pages share a scan budget across every host or workspace in the request.
export function repositoryScan(search: string) {
  const query = search.trim().toLowerCase();
  const repositories: SourceControlMcpRepository[] = [];
  let examined = 0;
  let inspected = 0;
  const full = () =>
    repositories.length >= MCP_DISCOVERY_PAGE_SIZE ||
    examined >= MCP_DISCOVERY_SCAN_LIMIT ||
    inspected >= MCP_DISCOVERY_INSPECT_LIMIT;

  const scan = Effect.fn("McpDiscovery.scan")(function* <E>(
    start: typeof firstPage,
    load: (page: number) => Effect.Effect<readonly unknown[], E>,
    inspect: (
      entry: Record<string, unknown>,
    ) => Effect.Effect<SourceControlMcpRepository | undefined>,
    nameKey: "full_name" | "path_with_namespace" = "full_name",
  ) {
    const text = nameKey === "full_name" ? nonblank : asString;
    const before = { examined, inspected, count: repositories.length };
    let { page, offset } = start;
    while (!full()) {
      const result = yield* Effect.result(load(page));
      if (result._tag === "Failure") {
        // A failed host contributes neither partial results nor spent budget.
        repositories.length = before.count;
        examined = before.examined;
        inspected = before.inspected;
        return yield* Effect.fail(result.failure);
      }
      const entries = result.success;
      while (offset < entries.length && !full()) {
        const entry = asRecord(entries[offset++]);
        examined++;
        if (!entry || !matchesMcpQuery(text(entry[nameKey]), text(entry.description), query))
          continue;
        inspected++;
        const found = yield* inspect(entry);
        if (found) repositories.push(found);
      }
      if (offset < entries.length) break;
      if (entries.length < PAGE_SIZE) return undefined;
      page++;
      offset = 0;
    }
    return { page, offset };
  });
  return { repositories, scan, full };
}
