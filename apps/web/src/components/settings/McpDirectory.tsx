import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogItem,
  type McpCatalogSource,
  type McpCatalogUnavailable,
} from "@t3tools/contracts";
import { listMcpVariants } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { T, useGT } from "gt-react";
import { SearchIcon, ServerIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { readEnvironmentScope } from "../../state/session";
import { formatEnvironmentQueryError } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DiscoveryList } from "../ui/discovery-list";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { mergeCatalogItems } from "./CapabilitiesSettings.logic";
import { McpInstallDialog } from "./McpInstallDialog";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";

const SEARCH_DEBOUNCE_MS = 300;

const isAuthorizationError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { _tag?: unknown })._tag === "EnvironmentAuthorizationError";

const catalogPageAtom = (key: string) => {
  const [environmentId, source, query, cursor] = JSON.parse(key) as [
    EnvironmentId,
    McpCatalogSource,
    string,
    string | null,
  ];
  return serverEnvironment.searchMcpCatalog({
    environmentId,
    input: { source, query, ...(cursor === null ? {} : { cursor }) },
  });
};

const EMPTY_CATALOG_PAGES_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof catalogPageAtom>>>
>([]).pipe(Atom.withLabel("web:mcp-catalog-pages:empty"));

const catalogPagesAtom = Atom.family((key: string) => {
  const [environmentId, source, query, cursors] = JSON.parse(key) as [
    EnvironmentId,
    McpCatalogSource,
    string,
    ReadonlyArray<string | null>,
  ];
  const pages = cursors.map((cursor) =>
    catalogPageAtom(JSON.stringify([environmentId, source, query, cursor])),
  );
  return Atom.make((get) => pages.map((page) => get(page))).pipe(
    Atom.withLabel("web:mcp-catalog-pages"),
  );
});

/** One registry's results, page by page, so a later page never replaces an earlier one. */
function useCatalogPages(
  environmentId: EnvironmentId | null,
  source: McpCatalogSource,
  query: string,
) {
  // Mismatched state is discarded rather than reset from an effect, so a new query searches at once.
  const [pagination, setPagination] = useState<{
    readonly key: string | null;
    readonly cursors: ReadonlyArray<string | null>;
  }>({ key: null, cursors: [null] });
  const key = environmentId === null ? null : JSON.stringify([environmentId, source, query]);
  const cursors = pagination.key === key ? pagination.cursors : [null];
  const results = useAtomValue(
    key === null
      ? EMPTY_CATALOG_PAGES_ATOM
      : catalogPagesAtom(JSON.stringify([environmentId, source, query, cursors])),
  );
  const settled = results.flatMap((result) => {
    const value = AsyncResult.getOrElse(result, () => null);
    return value === null ? [] : [value];
  });
  const failed = results.find((result) => result._tag === "Failure");
  const last = settled.at(-1) ?? null;
  return {
    items: settled.flatMap((page) => page.items),
    unavailable: settled.flatMap((page) => page.unavailable),
    nextCursor: last?.nextCursor ?? null,
    loading: results.some((result) => result.waiting),
    error: failed?._tag === "Failure" ? formatEnvironmentQueryError(failed.cause) : null,
    loadMore: () => {
      const cursor = last?.nextCursor ?? null;
      if (key === null || cursor === null || cursors.includes(cursor)) return;
      setPagination({ key, cursors: [...cursors, cursor] });
    },
  };
}

const linkedCatalogAtom = Atom.family((key: string) => {
  const [environmentIds, query] = JSON.parse(key) as [ReadonlyArray<EnvironmentId>, string];
  const searched = environmentIds.map((environmentId) => ({
    environmentId,
    page: serverEnvironment.searchMcpCatalog({
      environmentId,
      input: { source: "linked", query },
    }),
  }));
  return Atom.make((get) =>
    searched.map(({ environmentId, page }) => ({ environmentId, result: get(page) })),
  ).pipe(Atom.withLabel("web:mcp-linked-catalog"));
});

const EMPTY_LINKED_CATALOG_ATOM = Atom.make<
  ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: Atom.Type<ReturnType<typeof catalogPageAtom>>;
  }>
>([]).pipe(Atom.withLabel("web:mcp-linked-catalog:empty"));

/** Each environment's own forge listings, de-duplicated by the repository they resolve to. */
function useLinkedCatalog(environmentIds: ReadonlyArray<EnvironmentId>, query: string) {
  const rows = useAtomValue(
    environmentIds.length === 0
      ? EMPTY_LINKED_CATALOG_ATOM
      : linkedCatalogAtom(JSON.stringify([environmentIds, query])),
  );
  const items = new Map<
    string,
    { readonly item: McpCatalogItem; readonly environmentIds: EnvironmentId[] }
  >();
  const unavailable: McpCatalogUnavailable[] = [];
  const errors: string[] = [];
  let loading = false;
  let denied = false;
  for (const { environmentId, result } of rows) {
    if (result.waiting) loading = true;
    if (result._tag === "Failure") {
      const failure = Cause.findErrorOption(result.cause);
      // A connection without the write grant cannot list forges; that is not an error to show.
      if (failure._tag === "Some" && isAuthorizationError(failure.value)) {
        denied = true;
      } else {
        errors.push(formatEnvironmentQueryError(result.cause));
      }
    }
    const value = AsyncResult.getOrElse(result, () => null);
    if (value === null) continue;
    unavailable.push(...value.unavailable);
    for (const item of value.items) {
      const ref = JSON.stringify(item.ref);
      const existing = items.get(ref);
      if (existing === undefined) {
        items.set(ref, { item, environmentIds: [environmentId] });
      } else if (!existing.environmentIds.includes(environmentId)) {
        existing.environmentIds.push(environmentId);
      }
    }
  }
  return {
    items: [...items.values()],
    unavailable,
    loading,
    denied,
    error: errors[0] ?? null,
  };
}

const sourceLabel = (item: McpCatalogItem) =>
  item.ref.kind === "repository"
    ? item.ref.provider
    : item.ref.registry === "github"
      ? "GitHub"
      : "Official";

export function McpDirectory() {
  const gt = useGT();
  const { scope, targets } = useSettingsScope();
  const [query, setQuery] = useState("");
  const [installing, setInstalling] = useState<{
    readonly item: McpCatalogItem;
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
  } | null>(null);
  const debounced = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const writable = targets.filter((target) =>
    readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
  );
  // Public directories are the same everywhere, so the first environment that can search asks.
  const publicEnvironmentId = (scope.kind === "environment" ? targets : writable)[0] ?? null;
  const github = useCatalogPages(publicEnvironmentId?.environmentId ?? null, "github", debounced);
  const official = useCatalogPages(
    publicEnvironmentId?.environmentId ?? null,
    "official",
    debounced,
  );
  const linked = useLinkedCatalog(
    writable.map((target) => target.environmentId),
    debounced,
  );
  const publicItems = mergeCatalogItems([github.items, official.items]);
  const installedNames = new Set(
    targets.flatMap((target) => target.settings.registeredMcpServers.map((entry) => entry.name)),
  );
  const installedRefs = new Set(
    targets.flatMap((target) =>
      target.settings.registeredMcpServers.flatMap((entry) =>
        entry.metadata?.origin === undefined ? [] : [JSON.stringify(entry.metadata.origin)],
      ),
    ),
  );
  const isInstalled = (item: McpCatalogItem) =>
    installedNames.has(item.name) || installedRefs.has(JSON.stringify(item.ref));

  const row = (item: McpCatalogItem) => {
    const variants = listMcpVariants(item.document);
    const unsupported =
      item.document !== undefined && variants.length > 0 && variants.every((v) => v.unsupported)
        ? (variants.find((variant) => variant.unsupported)?.unsupported ?? null)
        : null;
    return (
      <CatalogRow
        key={JSON.stringify(item.ref)}
        item={item}
        action={
          unsupported !== null ? (
            <p className="max-w-40 text-right text-xs text-muted-foreground">{unsupported}</p>
          ) : isInstalled(item) ? (
            <span className="text-sm text-muted-foreground">
              <T>Installed</T>
            </span>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setInstalling({ item, environmentIds: [] })}
            >
              <T>Install</T>
            </Button>
          )
        }
      />
    );
  };

  const publicLoading =
    publicEnvironmentId !== null &&
    (github.loading || official.loading) &&
    publicItems.length === 0;
  const publicErrors = [official.error, github.error].filter((error) => error !== null);

  return (
    <>
      <SettingsSection id="mcp-directory" title={gt("Browse")}>
        <div className="space-y-3 p-3 sm:p-4">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={gt("Search MCP servers")}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={gt("Search connectors…")}
              size="sm"
              type="search"
              value={query}
            />
          </InputGroup>

          {publicEnvironmentId === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Choose an environment to browse the MCP directories.</T>
            </p>
          ) : (
            <>
              {publicLoading ? (
                <p className="py-4 text-sm text-muted-foreground">
                  <T>Loading servers…</T>
                </p>
              ) : null}
              {publicItems.length > 0 ? (
                <DiscoveryList>{publicItems.map(row)}</DiscoveryList>
              ) : publicLoading ? null : (
                <p className="py-4 text-sm text-muted-foreground">
                  <T>No servers match that search.</T>
                </p>
              )}
              {publicErrors.map((error) => (
                <p key={error} className="text-xs text-destructive-foreground">
                  {error}
                </p>
              ))}
              <div className="flex flex-wrap gap-2">
                <LoadMore
                  label={gt("Load more from GitHub")}
                  shown={github.nextCursor !== null}
                  loading={github.loading}
                  onLoadMore={github.loadMore}
                />
                <LoadMore
                  label={gt("Load more from the official registry")}
                  shown={official.nextCursor !== null}
                  loading={official.loading}
                  onLoadMore={official.loadMore}
                />
              </div>
            </>
          )}
        </div>
      </SettingsSection>

      {linked.denied ||
      (linked.items.length === 0 &&
        linked.unavailable.length === 0 &&
        linked.error === null) ? null : (
        <SettingsSection id="mcp-directory-repositories" title={gt("Your repositories")}>
          <div className="space-y-3 p-3 sm:p-4">
            {linked.error === null ? null : (
              <p className="text-xs text-destructive-foreground">{linked.error}</p>
            )}
            {linked.items.length > 0 ? (
              <DiscoveryList>
                {linked.items.map(({ item, environmentIds }) => (
                  <CatalogRow
                    key={JSON.stringify(item.ref)}
                    item={item}
                    action={
                      isInstalled(item) ? (
                        <span className="text-sm text-muted-foreground">
                          <T>Installed</T>
                        </span>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setInstalling({ item, environmentIds })}
                        >
                          <T>Install</T>
                        </Button>
                      )
                    }
                  />
                ))}
              </DiscoveryList>
            ) : linked.loading ? (
              <p className="py-2 text-sm text-muted-foreground">
                <T>Loading repositories…</T>
              </p>
            ) : (
              <p className="py-2 text-sm text-muted-foreground">
                <T>No MCP servers found in your repositories.</T>
              </p>
            )}
            {linked.unavailable.map((entry) => (
              <p key={`${entry.provider}:${entry.host}`} className="text-xs text-muted-foreground">
                {gt("{host} is unavailable: {message}", {
                  host: entry.host,
                  message: entry.message,
                })}
              </p>
            ))}
          </div>
        </SettingsSection>
      )}

      {installing === null ? null : (
        <McpInstallDialog
          item={installing.item}
          linkedEnvironmentIds={installing.environmentIds}
          onClose={() => setInstalling(null)}
        />
      )}
    </>
  );
}

function LoadMore({
  label,
  shown,
  loading,
  onLoadMore,
}: {
  readonly label: string;
  readonly shown: boolean;
  readonly loading: boolean;
  readonly onLoadMore: () => void;
}) {
  if (!shown) return null;
  return (
    <Button variant="outline" size="sm" disabled={loading} onClick={onLoadMore}>
      {label}
    </Button>
  );
}

function CatalogRow({
  item,
  action,
}: {
  readonly item: McpCatalogItem;
  readonly action: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 px-3 py-3">
      <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-muted/30">
        {item.iconUrl === undefined ? (
          <ServerIcon className="size-4 text-muted-foreground" aria-hidden />
        ) : (
          <img src={item.iconUrl} alt="" className="size-full object-cover" />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{item.displayName}</span>
          <Badge size="sm" variant="secondary">
            {sourceLabel(item)}
          </Badge>
        </div>
        {item.description === undefined ? null : (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {item.description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center">{action}</div>
    </div>
  );
}
