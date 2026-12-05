import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpCatalogItem,
  type McpCatalogSource,
  type McpCatalogUnavailable,
} from "@t3tools/contracts";
import { mcpUpdateVersion, sameMcpListing } from "@t3tools/shared/mcpRegistration";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { T, useGT } from "gt-react";
import { SearchIcon, ServerIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { readEnvironmentScope } from "../../state/session";
import { formatEnvironmentQueryError } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DiscoveryList } from "../ui/discovery-list";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { installable, mergeCatalogItems } from "./CapabilitiesSettings.logic";
import { McpInstallDialog } from "./McpInstallDialog";
import { catalogPageAtom, useMcpServerUpdate } from "./mcpServerUpdate";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";

const SEARCH_DEBOUNCE_MS = 300;

const isAuthorizationError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { _tag?: unknown })._tag === "EnvironmentAuthorizationError";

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
  const [environmentIds, query, cursors] = JSON.parse(key) as [
    ReadonlyArray<EnvironmentId>,
    string,
    Readonly<Record<string, ReadonlyArray<string | null>>>,
  ];
  const searched = environmentIds.map((environmentId) => ({
    environmentId,
    pages: (cursors[environmentId] ?? [null]).map((cursor) =>
      catalogPageAtom(JSON.stringify([environmentId, "linked", query, cursor])),
    ),
  }));
  return Atom.make((get) =>
    searched.map(({ environmentId, pages }) => ({
      environmentId,
      results: pages.map((page) => get(page)),
    })),
  ).pipe(Atom.withLabel("web:mcp-linked-catalog"));
});

const EMPTY_LINKED_CATALOG_ATOM = Atom.make<
  ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly results: ReadonlyArray<Atom.Type<ReturnType<typeof catalogPageAtom>>>;
  }>
>([]).pipe(Atom.withLabel("web:mcp-linked-catalog:empty"));

const NO_CURSORS: Readonly<Record<string, ReadonlyArray<string | null>>> = {};

/**
 * Each environment's own forge listings, page by page and de-duplicated by the repository they
 * resolve to.
 */
function useLinkedCatalog(environmentIds: ReadonlyArray<EnvironmentId>, query: string) {
  // Mismatched state is discarded rather than reset from an effect, so a new query pages from the top.
  const [pagination, setPagination] = useState<{
    readonly key: string | null;
    readonly cursors: Readonly<Record<string, ReadonlyArray<string | null>>>;
  }>({ key: null, cursors: NO_CURSORS });
  const key = JSON.stringify([environmentIds, query]);
  const cursors = pagination.key === key ? pagination.cursors : NO_CURSORS;
  const rows = useAtomValue(
    environmentIds.length === 0
      ? EMPTY_LINKED_CATALOG_ATOM
      : linkedCatalogAtom(JSON.stringify([environmentIds, query, cursors])),
  );
  // A row per repository; each environment keeps the copy it read, at the commit it read it.
  const items = new Map<
    string,
    { item: McpCatalogItem; readonly listings: Map<EnvironmentId, McpCatalogItem> }
  >();
  const unavailable: McpCatalogUnavailable[] = [];
  const nextCursors: Record<string, string> = {};
  const errors: string[] = [];
  let loading = false;
  // Hidden only when no environment may list forges; one without the grant hides only its own.
  let deniedEnvironments = 0;
  for (const { environmentId, results } of rows) {
    let nextCursor: string | null = null;
    for (const result of results) {
      if (result.waiting) loading = true;
      if (result._tag === "Failure") {
        const failure = Cause.findErrorOption(result.cause);
        // A connection without the write grant cannot list forges; that is not an error to show.
        if (failure._tag === "Some" && isAuthorizationError(failure.value)) {
          deniedEnvironments += 1;
        } else {
          errors.push(formatEnvironmentQueryError(result.cause));
        }
      }
      const value = AsyncResult.getOrElse(result, () => null);
      if (value === null) continue;
      nextCursor = value.nextCursor;
      // Each environment, and each page, reports the same unreadable forge again; it shows once.
      for (const entry of value.unavailable) {
        if (
          !unavailable.some((seen) => seen.provider === entry.provider && seen.host === entry.host)
        ) {
          unavailable.push(entry);
        }
      }
      for (const item of value.items) {
        const key = listingKey(item);
        const existing = items.get(key);
        if (existing === undefined) {
          items.set(key, { item, listings: new Map([[environmentId, item]]) });
          continue;
        }
        if (!existing.listings.has(environmentId)) existing.listings.set(environmentId, item);
        // The row shows a copy T3 can install whenever any environment found one.
        if (!installable(existing.item) && installable(item)) {
          items.set(key, { item, listings: existing.listings });
        }
      }
    }
    if (nextCursor !== null) nextCursors[environmentId] = nextCursor;
  }
  // Only an environment whose last page offered a cursor this list has not asked for can page on.
  const pending = Object.entries(nextCursors).flatMap(([environmentId, cursor]) =>
    (cursors[environmentId] ?? [null]).includes(cursor) ? [] : [{ environmentId, cursor }],
  );
  return {
    items: [...items.values()],
    unavailable,
    loading,
    // With nowhere to list from, as on a connection that can change no settings, there is no
    // section to show rather than an empty one.
    denied: deniedEnvironments === rows.length,
    error: errors[0] ?? null,
    canLoadMore: pending.length > 0,
    loadMore: () => {
      if (pending.length === 0) return;
      const next: Record<string, ReadonlyArray<string | null>> = { ...cursors };
      for (const { environmentId, cursor } of pending) {
        next[environmentId] = [...(next[environmentId] ?? [null]), cursor];
      }
      setPagination({ key, cursors: next });
    },
  };
}

/** A row's identity: one repository whatever commit each environment read it at. */
const listingKey = (item: McpCatalogItem) =>
  item.ref.kind === "repository"
    ? JSON.stringify([item.ref.provider, item.ref.host, item.ref.repository])
    : JSON.stringify(item.ref);

// Product names stay as they are in every language.
const FORGE_NAMES: Readonly<Record<string, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  forgejo: "Forgejo",
  bitbucket: "Bitbucket",
};

const sourceLabel = (item: McpCatalogItem, gt: ReturnType<typeof useGT>) =>
  item.ref.kind === "repository"
    ? (FORGE_NAMES[item.ref.provider] ?? item.ref.provider)
    : item.ref.registry === "github"
      ? gt("GitHub registry")
      : gt("MCP Registry");

export function McpDirectory() {
  const gt = useGT();
  const { targets } = useSettingsScope();
  const [query, setQuery] = useState("");
  const [installing, setInstalling] = useState<{
    readonly item: McpCatalogItem;
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
  } | null>(null);
  const debounced = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const writable = targets.filter((target) =>
    readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
  );
  // Public directories are the same everywhere, so one environment asks: one that can install the
  // results if there is one, else any, since browsing needs no write access.
  const publicEnvironmentId = writable[0] ?? targets[0] ?? null;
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
  // Both registries can list one server, so a public row stands for every listing of its name. A
  // repository row stands for each environment's own copy, which is what that environment installs.
  const listingsOf = (item: McpCatalogItem, environmentId: EnvironmentId) => {
    if (item.ref.kind === "registry") {
      return [...github.items, ...official.items].filter((other) => other.name === item.name);
    }
    const own = linked.items
      .find((candidate) => listingKey(candidate.item) === listingKey(item))
      ?.listings.get(environmentId);
    return [own ?? item];
  };
  const writableIds = writable.map((target) => target.environmentId);
  const entriesByEnvironment = new Map(
    targets.map((target) => [target.environmentId, target.settings.registeredMcpServers]),
  );
  const hasListing = (environmentId: EnvironmentId, item: McpCatalogItem) =>
    (entriesByEnvironment.get(environmentId) ?? []).some((entry) =>
      listingsOf(item, environmentId).some((listing) =>
        sameMcpListing(entry.metadata?.origin, listing.ref),
      ),
    );
  const updater = useMcpServerUpdate();
  /** The installs among `environmentIds` that a listing of `item`'s server is a newer version of. */
  const outdated = (item: McpCatalogItem, environmentIds: ReadonlyArray<EnvironmentId>) =>
    targets.flatMap((target) =>
      environmentIds.includes(target.environmentId)
        ? target.settings.registeredMcpServers.flatMap((entry) =>
            listingsOf(item, target.environmentId).flatMap((listing) => {
              const version = mcpUpdateVersion(entry.metadata, listing);
              return version === undefined
                ? []
                : [
                    {
                      environmentId: target.environmentId,
                      id: entry.id,
                      label: target.label,
                      item: listing,
                      version,
                    },
                  ];
            }),
          )
        : [],
    );

  /**
   * Installed only when every environment the listing can reach already has it; a partial install
   * keeps the button and says how far it got. `linked` is empty for a public listing.
   */
  const listingAction = (
    item: McpCatalogItem,
    installOn: ReadonlyArray<EnvironmentId>,
    linked: ReadonlyArray<EnvironmentId> = [],
  ) => {
    // An environment this connection cannot change is browsed, not installed to.
    if (installOn.length === 0) return null;
    const installed = installOn.filter((environmentId) => hasListing(environmentId, item)).length;
    const updates = outdated(item, installOn);
    const everywhere = installed > 0 && installed === installOn.length;
    if (everywhere && updates.length === 0) {
      return (
        <span className="text-sm text-muted-foreground">
          <T>Installed</T>
        </span>
      );
    }
    return (
      <div className="flex flex-col items-end gap-1">
        {updates[0] === undefined ? null : (
          <Button
            size="sm"
            variant="secondary"
            disabled={updater.busy}
            onClick={() => void updater.run(updates)}
          >
            {/* Environments can each have found another version; one label must not claim one. */}
            {updates.every((update) => update.version === updates[0]!.version)
              ? gt("Update to {version}", { version: updates[0].version })
              : gt("Update")}
          </Button>
        )}
        {everywhere ? null : (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setInstalling({ item, environmentIds: linked })}
          >
            <T>Install</T>
          </Button>
        )}
        {installed === 0 || everywhere ? null : (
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

  /** A listing's row: its install action, or why it cannot be installed. */
  const row = (
    item: McpCatalogItem,
    environmentIds: ReadonlyArray<EnvironmentId>,
    linkedEnvironmentIds?: ReadonlyArray<EnvironmentId>,
  ) => {
    const variants = item.variants ?? [];
    const unsupported =
      variants.length > 0 && variants.every((v) => v.unsupported)
        ? (variants.find((variant) => variant.unsupported)?.unsupported ?? null)
        : null;
    return (
      <CatalogRow
        key={JSON.stringify(item.ref)}
        item={item}
        action={
          unsupported === null ? (
            listingAction(item, environmentIds, linkedEnvironmentIds)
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
                <DiscoveryList>{publicItems.map((item) => row(item, writableIds))}</DiscoveryList>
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

      {linked.denied ? null : (
        <SettingsSection id="mcp-directory-repositories" title={gt("Your repositories")}>
          <div className="space-y-3 p-3 sm:p-4">
            {linked.error === null ? null : (
              <p className="text-xs text-destructive-foreground">{linked.error}</p>
            )}
            {linked.items.length > 0 ? (
              <DiscoveryList>
                {linked.items.map(({ item, listings }) => {
                  const environmentIds = [...listings.keys()];
                  return row(item, environmentIds, environmentIds);
                })}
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
            <LoadMore
              label={gt("Load more from your repositories")}
              shown={linked.canLoadMore}
              loading={linked.loading}
              onLoadMore={linked.loadMore}
            />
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
          listingFor={(environmentId) =>
            installing.item.ref.kind === "registry"
              ? installing.item
              : listingsOf(installing.item, environmentId)[0]!
          }
          installedOn={(environmentId) => hasListing(environmentId, installing.item)}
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
  const gt = useGT();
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
