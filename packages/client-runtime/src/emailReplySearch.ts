import type { EmailInboxSearchRpcResult, EmailMessageSummary } from "@t3tools/contracts";

export interface EmailReplySearchSnapshot {
  readonly open: boolean;
  readonly query: string;
  readonly selectedAccount: string | undefined;
  readonly accounts: ReadonlyArray<string>;
  readonly loading: boolean;
  readonly available: boolean | null;
  readonly unavailableReason: string | null;
  readonly messages: ReadonlyArray<EmailMessageSummary>;
}

export type EmailReplySearchOutcome =
  | { readonly kind: "success"; readonly value: EmailInboxSearchRpcResult }
  | { readonly kind: "interrupted" }
  | { readonly kind: "error"; readonly message: string };

export type EmailReplySearchExecutor = (input: {
  readonly account?: string | undefined;
  readonly query: string;
  readonly limit: number;
}) => Promise<EmailReplySearchOutcome>;

export interface EmailReplySearchController {
  readonly getSnapshot: () => EmailReplySearchSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setSearch: (search: EmailReplySearchExecutor) => void;
  readonly setOpen: (open: boolean, defaultAccount?: string) => void;
  readonly setQuery: (query: string) => void;
  readonly setSelectedAccount: (account: string | undefined) => void;
  readonly runNow: () => void;
  readonly dispose: () => void;
}

const REPLY_SEARCH_DEBOUNCE_MS = 220;

/**
 * Headless debounced inbox reply-search coordinator shared by web and mobile reply pickers.
 * Owns request sequencing, fallback-account deduplication, and timer lifecycle so UI components
 * only bind inputs and render results.
 */
export function createEmailReplySearchController(options: {
  readonly defaultAccount?: string | undefined;
  readonly search?: EmailReplySearchExecutor | undefined;
}): EmailReplySearchController {
  let searchExecutor: EmailReplySearchExecutor | undefined = options.search;
  let snapshot: EmailReplySearchSnapshot = {
    open: false,
    query: "",
    selectedAccount: options.defaultAccount,
    accounts: [],
    loading: false,
    available: null,
    unavailableReason: null,
    messages: [],
  };
  let syncedDefaultAccount = options.defaultAccount;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const execute = async (queryText: string, accountFilter: string | undefined) => {
    if (disposed || searchExecutor === undefined) return;
    const currentSeq = ++seq;
    snapshot = { ...snapshot, loading: true };
    emit();
    const outcome = await searchExecutor({
      ...(accountFilter ? { account: accountFilter } : {}),
      query: queryText.trim(),
      limit: 15,
    });
    if (disposed || currentSeq !== seq) return;
    if (outcome.kind === "interrupted") {
      snapshot = { ...snapshot, loading: false };
      emit();
      return;
    }
    if (outcome.kind === "error") {
      snapshot = {
        ...snapshot,
        loading: false,
        available: false,
        unavailableReason: outcome.message,
      };
      emit();
      return;
    }
    const { value } = outcome;
    const resolvedAccount = value.account ?? value.accounts[0];
    snapshot = {
      ...snapshot,
      loading: false,
      available: value.available,
      unavailableReason: value.unavailableReason ?? null,
      accounts: value.accounts,
      messages: value.messages,
      selectedAccount:
        resolvedAccount && resolvedAccount !== snapshot.selectedAccount
          ? resolvedAccount
          : snapshot.selectedAccount,
    };
    emit();
  };

  const scheduleSearch = (immediate = false) => {
    cancelTimer();
    if (disposed || !snapshot.open) return;
    const delay = immediate || snapshot.query.length === 0 ? 0 : REPLY_SEARCH_DEBOUNCE_MS;
    const queryText = snapshot.query;
    const accountFilter = snapshot.selectedAccount;
    if (delay === 0) {
      void execute(queryText, accountFilter);
      return;
    }
    // @effect-diagnostics-next-line globalTimers:off -- UI search debounce timer outside Effect
    timer = setTimeout(() => {
      timer = null;
      void execute(queryText, accountFilter);
    }, delay);
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSearch: (search) => {
      const wasUnbound = searchExecutor === undefined;
      searchExecutor = search;
      if (wasUnbound && snapshot.open && !disposed) {
        scheduleSearch(true);
      }
    },
    setOpen: (open, defaultAccount) => {
      let nextSelected = snapshot.selectedAccount;
      if (open && defaultAccount !== undefined && defaultAccount !== syncedDefaultAccount) {
        syncedDefaultAccount = defaultAccount;
        nextSelected = defaultAccount;
      }
      if (snapshot.open === open && snapshot.selectedAccount === nextSelected) return;
      snapshot = { ...snapshot, open, selectedAccount: nextSelected };
      emit();
      if (open) {
        scheduleSearch(true);
      } else {
        cancelTimer();
      }
    },
    setQuery: (query) => {
      if (snapshot.query === query) return;
      snapshot = { ...snapshot, query };
      emit();
      scheduleSearch(false);
    },
    setSelectedAccount: (selectedAccount) => {
      if (snapshot.selectedAccount === selectedAccount) return;
      snapshot = { ...snapshot, selectedAccount };
      emit();
      scheduleSearch(true);
    },
    runNow: () => {
      if (!snapshot.open) return;
      scheduleSearch(true);
    },
    dispose: () => {
      disposed = true;
      seq += 1;
      cancelTimer();
      listeners.clear();
    },
  };
}
