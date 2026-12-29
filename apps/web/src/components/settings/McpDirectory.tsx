import {
  type EnvironmentId,
  type McpCatalogItem,
  type McpCatalogSource,
  type McpListingId,
  type McpCatalogUnavailable,
} from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import { T, useGT } from "gt-react";
import { SearchIcon, ServerIcon } from "lucide-react";
import { useContext, useState, type ReactNode } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DiscoveryList } from "../ui/discovery-list";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { installable, mergeCatalogItems, optionProblemOn } from "./CapabilitiesSettings.logic";
import { McpInstallDialog } from "./McpInstallDialog";
import { serverEnvironment } from "../../state/server";
import { useMachineOf, useMcpTargets } from "./mcpServerUpdate";
import { SettingsSection } from "./settingsLayout";

const SEARCH_DEBOUNCE_MS = 300;

type Cursors = Readonly<Record<string, ReadonlyArray<string | null>>>;

const catalogPagesAtom = Atom.family((key: string) => {
  const [ids, source, query, cursors] = JSON.parse(key) as [
    EnvironmentId[],
    McpCatalogSource,
    string,
    Cursors,
  ];
  const rows = ids.map((environmentId) => ({
    environmentId,
    pages: (cursors[environmentId] ?? [null]).map((cursor) =>
      serverEnvironment.searchMcpCatalog({
        environmentId,
        input: { source, query, ...(cursor === null ? {} : { cursor }) },
      }),
    ),
  }));
  return Atom.make((get) =>
    rows.map(({ environmentId, pages }) => ({
      environmentId,
      results: pages.map((page) => ({ page, result: get(page) })),
    })),
  ).pipe(Atom.withLabel("web:mcp-catalog-pages"));
});

// Public registries page on one environment. Linked accounts page independently on each host.
function useCatalogPages(
  ids: ReadonlyArray<EnvironmentId>,
  source: McpCatalogSource,
  query: string,
) {
  const key = JSON.stringify([ids, source, query]);
  const [pagination, setPagination] = useState<{ key: string; cursors: Cursors }>();
  const cursors: Cursors = pagination?.key === key ? pagination.cursors : {};
  const rows = useAtomValue(catalogPagesAtom(JSON.stringify([ids, source, query, cursors])));
  const registry = useContext(RegistryContext);
  const items: McpCatalogItem[] = [];
  const repositories = new Map<string, CatalogListing>();
  const unavailable = new Map<string, McpCatalogUnavailable>();
  const retries: Array<() => void> = [];
  const next = { ...cursors };
  let more = false;
  let loading = false;
  let error: string | null = null;
  const denied = new Set<EnvironmentId>();
  for (const { environmentId, results } of rows) {
    let cursor: string | null = null;
    for (const { page, result } of results) {
      if (result.waiting) loading = true;
      if (result._tag === "Failure") {
        const failure = Cause.findErrorOption(result.cause);
        if (
          source === "linked" &&
          failure._tag === "Some" &&
          Predicate.isTagged(failure.value, "EnvironmentAuthorizationError")
        ) {
          denied.add(environmentId);
        } else {
          if (error === null) error = formatEnvironmentQueryError(result.cause);
          retries.push(() => registry.refresh(page));
        }
      }
      const value = AsyncResult.getOrElse(result, () => null);
      if (!value) continue;
      cursor = value.nextCursor;
      if (source !== "linked") {
        items.push(...value.items);
        continue;
      }
      for (const entry of value.unavailable) {
        const host = JSON.stringify([entry.provider, entry.host]);
        if (!unavailable.has(host)) unavailable.set(host, entry);
      }
      for (const item of value.items) {
        const id = JSON.stringify(item.listing);
        const previous = repositories.get(id);
        const found = previous?.found ?? new Map<EnvironmentId, McpCatalogItem>();
        found.set(environmentId, item);
        // Keep each environment's exact revision but display an installable copy when possible.
        if (!previous || (!installable(previous.item) && installable(item)))
          repositories.set(id, { item, found });
      }
    }
    const loaded = cursors[environmentId] ?? [null];
    if (cursor !== null && !loaded.includes(cursor)) {
      more = true;
      next[environmentId] = [...loaded, cursor];
    }
  }
  return {
    items,
    repositories: [...repositories.values()],
    unavailable: [...unavailable.values()],
    denied: denied.size === rows.length,
    loading,
    error,
    canLoadMore: more || retries.length > 0,
    loadMore: () => {
      for (const retry of retries) retry();
      if (more && (source === "linked" || retries.length === 0))
        setPagination({ key, cursors: next });
    },
  };
}

interface CatalogListing {
  readonly item: McpCatalogItem;
  readonly listings?: ReadonlyArray<McpListingId>;
  readonly found?: Map<EnvironmentId, McpCatalogItem>;
}

// Product names stay as they are in every language.
const FORGE_NAMES: Readonly<Record<string, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  forgejo: "Forgejo",
  bitbucket: "Bitbucket",
};

const sourceLabel = (item: McpCatalogItem, gt: ReturnType<typeof useGT>) =>
  item.listing.kind === "repository"
    ? (FORGE_NAMES[item.listing.provider] ?? item.listing.provider)
    : item.listing.registry === "github"
      ? gt("GitHub registry")
      : gt("MCP Registry");

export function McpDirectory() {
  const gt = useGT();
  const { targets, writable } = useMcpTargets();
  const [query, setQuery] = useState("");
  const [installing, setInstalling] = useState<CatalogListing | null>(null);
  const machine = useMachineOf();
  const debounced = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  // Public directories are the same everywhere, so one environment asks: one that can install the
  // results if there is one, else any, since browsing needs no write access.
  const publicEnvironmentId = writable[0] ?? targets[0] ?? null;
  const ids = publicEnvironmentId ? [publicEnvironmentId.environmentId] : [];
  const writableIds = writable.map((target) => target.environmentId);
  const github = useCatalogPages(ids, "github", debounced);
  const official = useCatalogPages(ids, "official", debounced);
  const linked = useCatalogPages(writableIds, "linked", debounced);
  const publicItems = mergeCatalogItems([github.items, official.items]);
  const entriesByEnvironment = new Map(
    targets.map((target) => [target.environmentId, target.settings.registeredMcpServers]),
  );
  const hasListing = (environmentId: EnvironmentId, row: CatalogListing) => {
    const listings = (row.listings ?? [row.item.listing]).map((listing) => JSON.stringify(listing));
    return (entriesByEnvironment.get(environmentId) ?? []).some((entry) =>
      listings.includes(JSON.stringify(entry.metadata?.listing)),
    );
  };

  const listingAction = (row: CatalogListing, installOn: ReadonlyArray<EnvironmentId>) => {
    // An environment this connection cannot change is browsed, not installed to.
    if (installOn.length === 0) return null;
    const installed = installOn.filter((environmentId) => hasListing(environmentId, row)).length;
    const everywhere = installed > 0 && installed === installOn.length;
    // Updates show on each installed server, where its environment reports them.
    if (everywhere) {
      return (
        <span className="text-sm text-muted-foreground">
          <T>Installed</T>
        </span>
      );
    }
    return (
      <div className="flex flex-col items-end gap-1">
        <Button size="sm" variant="secondary" onClick={() => setInstalling(row)}>
          <T>Install</T>
        </Button>
        {installed === 0 ? null : (
          <span className="text-xs text-muted-foreground">
            {gt("Installed on {count} of {total}", {
              count: String(installed),
              total: String(installOn.length),
            })}
          </span>
        )}
      </div>
    );
  };

  const row = (listing: CatalogListing) => {
    const { item, found } = listing;
    const environmentIds = found ? [...found.keys()] : writableIds;
    const problems =
      environmentIds.length === 0
        ? item.options.map((option) => option.unsupported)
        : environmentIds.flatMap((environmentId) =>
            (found?.get(environmentId) ?? item).options.map((option) =>
              optionProblemOn(option, machine(environmentId)),
            ),
          );
    const unsupported = problems.includes(undefined)
      ? null
      : (problems.find((problem) => problem !== undefined) ?? null);
    return (
      <CatalogRow
        key={JSON.stringify(item.listing)}
        item={item}
        action={
          unsupported === null ? (
            listingAction(listing, environmentIds)
          ) : (
            <p className="max-w-40 text-right text-xs text-muted-foreground">
              {gt("Can't install: {reason}", { reason: unsupported })}
            </p>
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
                <LoadMore label={gt("Load more from GitHub")} pages={github} />
                <LoadMore label={gt("Load more from the official registry")} pages={official} />
              </div>
            </>
          )}
        </div>
      </SettingsSection>

      {linked.denied ? null : (
        <SettingsSection id="mcp-directory-repositories" title={gt("Your repositories")}>
          <div className="space-y-3 p-3 sm:p-4">
            {linked.error === null ? null : (
              <p className="text-xs text-destructive-foreground">{linked.error}</p>
            )}
            {linked.repositories.length > 0 ? (
              <DiscoveryList>{linked.repositories.map(row)}</DiscoveryList>
            ) : linked.loading ? (
              <p className="py-2 text-sm text-muted-foreground">
                <T>Loading repositories…</T>
              </p>
            ) : (
              <p className="py-2 text-sm text-muted-foreground">
                <T>No MCP servers found in your repositories.</T>
              </p>
            )}
            <LoadMore label={gt("Load more from your repositories")} pages={linked} />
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
          installedOn={(environmentId) => hasListing(environmentId, installing)}
          found={installing.found}
          onClose={() => setInstalling(null)}
        />
      )}
    </>
  );
}

function LoadMore({ label, pages }: { label: string; pages: ReturnType<typeof useCatalogPages> }) {
  const { canLoadMore, loading, loadMore: onLoadMore } = pages;
  if (!canLoadMore) return null;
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
  const gt = useGT();
  return (
    <div className="flex items-start gap-3 px-3 py-3">
      <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-muted/30">
        {item.iconUrl === undefined ? (
          <ServerIcon className="size-4 text-muted-foreground" aria-hidden />
        ) : (
          <img
            src={item.iconUrl}
            alt=""
            referrerPolicy="no-referrer"
            className="size-full object-cover"
          />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{item.displayName}</span>
          <Badge size="sm" variant="secondary">
            {sourceLabel(item, gt)}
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
