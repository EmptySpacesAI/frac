"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeftRight, Building2, ListTree, Plus, Search, type LucideIcon } from "lucide-react";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { ACTION_FAILED, runAction } from "@/lib/runAction";
import type { AccountHit, TransactionHit } from "@/lib/search";
import type { AccountType } from "@/lib/types";
import { switchWorkspace } from "@/app/(app)/workspaceActions";
import { useFocusReturn } from "@/hooks/use-focus-return";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { GENERAL, NAV_FOOTER, navFor, type NavExtras, type NavItem } from "./nav";
import { useSettingsDialog } from "./SettingsDialog";

// ⌘K: one search for the app. It jumps to pages — taken from components/nav.ts, so it never offers one the
// sidebar doesn't have — and finds what is in the books: accounts and
// transactions, from lib/search.ts through app/api/search. The body lives inside DialogContent,
// which Radix unmounts while closed, so nothing is asked of the server until
// somebody opens it.

/** Typing settles before anything is asked of the server. */
const SEARCH_DEBOUNCE_MS = 250;

type Workspace = { id: string; name: string };

type PageEntry = {
  id: string;
  title: string;
  /** The sidebar section, shown beside a page when results are ranked together. */
  heading: string;
  icon: LucideIcon;
  keywords: readonly string[];
  /** Null for General, which is a dialog rather than a page. */
  href: string | null;
};

function toEntry(item: NavItem, heading: string): PageEntry {
  const { href, label, icon, keywords = [] } = item;
  return { id: href, title: label, heading, icon, keywords, href };
}

// The sidebar's sections, in its order; its first has no label.
const pageGroups = (extras: NavExtras): Array<{ heading: string; items: PageEntry[] }> => [
  ...navFor(extras).map((group) => {
    // The sidebar's first section has no label; "Books" here read as the old
    // product's name (D5-27).
    const heading = group.label ?? "Pages";
    return { heading, items: group.items.map((it) => toEntry(it, heading)) };
  }),
  {
    heading: "Settings",
    items: [
      ...NAV_FOOTER.map((it) => toEntry(it, "Settings")),
      {
        id: "general",
        title: GENERAL.label,
        heading: "Settings",
        icon: GENERAL.icon,
        keywords: GENERAL.keywords,
        href: null,
      },
    ],
  },
];

const NEW_COMPANY: PageEntry = {
  id: "/companies/new",
  title: "New company",
  heading: "Companies",
  icon: Plus,
  keywords: ["add company", "create company", "workspace"],
  href: "/companies/new",
};

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

/**
 * Ranks a title against the query; 0 hides it. A match on the title always
 * outranks a match on a keyword, so "bal" puts Balance sheet and Trial
 * balance above a page that merely lists "balances" among its keywords.
 */
function score(query: string, title: string, keywords: readonly string[]): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = title.toLowerCase();
  if (t.startsWith(q)) return 1;
  if (t.includes(q)) return 0.9;
  if (isSubsequence(q, t)) return 0.7;
  let best = 0;
  for (const k of keywords) {
    const kl = k.toLowerCase();
    if (kl.startsWith(q)) best = Math.max(best, 0.5);
    else if (kl.includes(q)) best = Math.max(best, 0.4);
    else if (isSubsequence(q, kl)) best = Math.max(best, 0.2);
  }
  return best;
}

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

const PaletteContext = createContext<{ open: () => void } | null>(null);

/** Opens the palette — what ⌘K does, for a control that shows it. */
function useCommandPalette(): { open: () => void } {
  const ctx = useContext(PaletteContext);
  if (!ctx) throw new Error("useCommandPalette needs a CommandPaletteProvider above it.");
  return ctx;
}

export function CommandPaletteProvider({
  workspace,
  workspaces,
  asks,
  children,
}: {
  workspace: Workspace;
  workspaces: Workspace[];
  /** Whether Ask is among the pages (components/nav.ts → navFor). */
  asks: boolean;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  // Each opening gets a fresh search. Radix unmounts the body once it has
  // closed, but one reopened while still animating out would keep the last
  // query; keying the body by opening starts it over either way.
  const [opening, setOpening] = useState(0);
  const openRef = useRef(false);
  const focus = useFocusReturn();
  // Run once the palette has finished closing — opening General while it is
  // still animating out would have its focus handed back to the page.
  const afterClose = useRef<(() => void) | null>(null);
  const setOpen = useCallback(
    (open: boolean) => {
      if (open && !openRef.current) {
        setOpening((n) => n + 1);
        focus.remember();
        // Reopened mid-close, the last close never finished; what it was
        // going to do is no longer wanted.
        afterClose.current = null;
      }
      openRef.current = open;
      setIsOpen(open);
    },
    [focus]
  );
  const settings = useSettingsDialog();
  const api = useMemo(() => ({ open: () => setOpen(true) }), [setOpen]);

  // ⌘K on a Mac, Ctrl+K elsewhere — from anywhere, a text field included.
  // Not Ctrl+K on a Mac: in a text field there it deletes to the end of the line.
  useEffect(() => {
    const mac = isMac();
    function onKeyDown(e: KeyboardEvent) {
      // Autofill sends keydowns with no key.
      if (e.key?.toLowerCase() !== "k" || e.shiftKey || e.altKey) return;
      if (!(mac ? e.metaKey : e.ctrlKey)) return;
      e.preventDefault();
      setOpen(!openRef.current);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  function done(then?: () => void) {
    afterClose.current = then ?? null;
    setOpen(false);
  }

  return (
    <PaletteContext.Provider value={api}>
      {children}
      <Dialog open={isOpen} onOpenChange={setOpen}>
        {/* Pinned from the top rather than centred: results arrive a moment
            after the pages do, and a centred dialog would jump each time its
            height changed under the cursor. */}
        <DialogContent
          className="top-[12vh] translate-y-0 overflow-hidden p-0 sm:max-w-xl"
          showCloseButton={false}
          onCloseAutoFocus={(e) => {
            // Back to where focus was before ⌘K — then General, if that was
            // the choice, which returns there in turn when it closes.
            focus.restore(e);
            const then = afterClose.current;
            afterClose.current = null;
            then?.();
          }}
        >
          <DialogTitle className="sr-only">Search</DialogTitle>
          <DialogDescription className="sr-only">
            Go to a page, an account or a transaction.
          </DialogDescription>
          <SearchPalette
            key={opening}
            workspace={workspace}
            workspaces={workspaces}
            asks={asks}
            onDone={done}
            openGeneral={settings.open}
          />
        </DialogContent>
      </Dialog>
    </PaletteContext.Provider>
  );
}

// As app/api/search sends it: dates arrive as strings.
type Found = {
  term: string;
  accounts: AccountHit[];
  transactions: Array<Omit<TransactionHit, "date"> & { date: string }>;
  error?: string;
};

function SearchPalette({
  workspace,
  workspaces,
  asks,
  onDone,
  openGeneral,
}: {
  workspace: Workspace;
  workspaces: Workspace[];
  asks: boolean;
  onDone: (then?: () => void) => void;
  openGeneral: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [, startSwitch] = useTransition();

  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const q = query.trim();

  useEffect(() => {
    const t = setTimeout(() => setTerm(q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    if (!term) return;
    // The next term aborts this one, so a slower answer to an earlier term
    // can't land over a newer one, and nothing queues behind it.
    const ctrl = new AbortController();
    const params = new URLSearchParams({ q: term, ws: workspace.id });
    fetch(`/api/search?${params}`, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json();
        setFound(
          res.ok
            ? { term, accounts: body.accounts, transactions: body.transactions }
            : { term, accounts: [], transactions: [], error: body.error ?? ACTION_FAILED }
        );
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        console.error("[search]", e);
        setFound({ term, accounts: [], transactions: [], error: ACTION_FAILED });
      });
    return () => ctrl.abort();
  }, [term, workspace.id]);

  // Only the answer to what is typed now; an older one is not shown under it.
  const current = found && term === q && found.term === term ? found : null;
  const pending = q !== "" && !current;

  const groups = useMemo(() => pageGroups({ asks, clients: workspaces.length > 1 }), [asks, workspaces.length]);
  // Pages are ranked on the live query: they cost no request.
  const matchedPages = useMemo(
    () =>
      [...groups.flatMap((g) => g.items), NEW_COMPANY].map((p) => ({ p, s: score(q, p.title, p.keywords) }))
        .filter(({ s }) => s > 0)
        .sort((a, b) => b.s - a.s)
        .map(({ p }) => p),
    [q, groups]
  );
  const others = workspaces.filter((w) => w.id !== workspace.id);
  const matchedCompanies = others.filter((w) => score(q, w.name, []) > 0);

  function go(href: string) {
    onDone();
    router.push(href);
  }

  function openPage(page: PageEntry) {
    if (page.href) go(page.href);
    else onDone(openGeneral);
  }

  // As the sidebar's switcher does: the action sets the cookie and redirects
  // back to this page, filters included.
  function switchTo(id: string) {
    onDone();
    const form = new FormData();
    form.set("workspaceId", id);
    form.set("next", search ? `${pathname}?${search}` : pathname);
    // runAction lets the redirect through and turns a dropped request into a
    // toast rather than the error page (A1-22).
    startSwitch(async () => {
      await runAction(() => switchWorkspace(form));
    });
  }

  const accounts = current?.accounts ?? [];
  const transactions = current?.transactions ?? [];
  const resultCount = matchedPages.length + matchedCompanies.length + accounts.length + transactions.length;
  const searching = pending && resultCount === 0;
  const failed = !!current?.error && resultCount === 0;

  return (
    // `shouldFilter={false}`: pages are ranked above and the rest is the
    // server's answer to this query; cmdk's own filter would score each row's
    // `value` — an id, which never contains the query — and hide them all.
    <Command shouldFilter={false} label="Search pages, accounts and transactions">
      {/* autoFocus for a body remounted inside an open dialog, where Radix's
          own focus-on-open has already run. */}
      <CommandInput
        autoFocus
        value={query}
        onValueChange={setQuery}
        placeholder="Search pages, accounts and transactions…"
      />
      {/* Mounted for as long as the palette is, its text changing: a status
          that appears with its words already in is often not read, so
          "Searching…", "No results" and how many came back went unsaid
          (R-M61). The visible versions below are for the eye. */}
      <p role="status" className="sr-only">
        {q === ""
          ? ""
          : searching
            ? "Searching…"
            : failed
              ? ""
              : resultCount === 0
                ? `No results for “${q}”.`
                : `${resultCount} ${resultCount === 1 ? "result" : "results"}.`}
      </p>
      <CommandList className="max-h-[min(440px,60vh)]">
        {q === "" ? (
          <>
            {groups.map((group) => (
              <CommandGroup key={group.heading} heading={group.heading}>
                {group.items.map((page) => (
                  <PageItem key={page.id} page={page} onSelect={() => openPage(page)} />
                ))}
              </CommandGroup>
            ))}
            <CommandGroup heading="Companies">
              {others.map((w) => (
                <CompanyItem key={w.id} workspace={w} onSelect={() => switchTo(w.id)} />
              ))}
              <PageItem page={NEW_COMPANY} onSelect={() => openPage(NEW_COMPANY)} />
            </CommandGroup>
          </>
        ) : (
          <>
            {matchedPages.length > 0 && (
              <CommandGroup heading="Pages">
                {matchedPages.map((page) => (
                  <PageItem key={page.id} page={page} withHeading onSelect={() => openPage(page)} />
                ))}
              </CommandGroup>
            )}
            {matchedCompanies.length > 0 && (
              <CommandGroup heading="Companies">
                {matchedCompanies.map((w) => (
                  <CompanyItem key={w.id} workspace={w} onSelect={() => switchTo(w.id)} />
                ))}
              </CommandGroup>
            )}
            {accounts.length > 0 && (
              <CommandGroup heading="Accounts">
                {accounts.map((a) => (
                  <CommandItem
                    key={a.id}
                    value={`account:${a.id}`}
                    onSelect={() => go(`/accounts/${a.id}`)}
                    className="cursor-pointer"
                  >
                    <ListTree />
                    <span className="w-10 shrink-0 text-muted-foreground">{a.code}</span>
                    <span className="min-w-0 flex-1 truncate" title={a.name}>
                      {a.name}
                    </span>
                    <Meta>{ACCOUNT_TYPE_LABEL[a.type as AccountType] ?? a.type}</Meta>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {transactions.length > 0 && (
              <CommandGroup heading="Transactions">
                {transactions.map((t) => (
                  <CommandItem
                    key={t.id}
                    value={`transaction:${t.id}`}
                    // Transactions has no page per row, so it is found the way
                    // a person would: the list, searched for its description.
                    onSelect={() => go(`/transactions?q=${encodeURIComponent(t.description)}`)}
                    className="cursor-pointer"
                  >
                    <ArrowLeftRight />
                    <span className="min-w-0 flex-1 truncate" title={t.description}>
                      {t.description}
                    </span>
                    <Meta>
                      {formatDate(new Date(t.date))} · {formatUSD(t.cents, { signed: true })}
                    </Meta>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {/* "No results" only once the search has answered: until then an
                empty list means "not yet", not "nothing". */}
            {!searching && !failed && <CommandEmpty>No results for &ldquo;{q}&rdquo;.</CommandEmpty>}
          </>
        )}
      </CommandList>
      {/* Below the list, not in it: a listbox may hold only options and
          groups. The list is empty whenever these show. */}
      {searching ? (
        <p className="py-6 text-center text-sm text-muted-foreground">Searching…</p>
      ) : failed ? (
        <p role="alert" className="px-4 py-6 text-center text-sm text-muted-foreground">
          {current?.error}
        </p>
      ) : null}
    </Command>
  );
}

function PageItem({
  page,
  withHeading = false,
  onSelect,
}: {
  page: PageEntry;
  /** Name the section beside the title, when the sections are not the groups. */
  withHeading?: boolean;
  onSelect: () => void;
}) {
  return (
    <CommandItem value={`page:${page.id}`} onSelect={onSelect} className="cursor-pointer">
      <page.icon />
      <span className="min-w-0 flex-1 truncate">{page.title}</span>
      {withHeading && <Meta>{page.heading}</Meta>}
    </CommandItem>
  );
}

function CompanyItem({ workspace, onSelect }: { workspace: Workspace; onSelect: () => void }) {
  return (
    <CommandItem value={`company:${workspace.id}`} onSelect={onSelect} className="cursor-pointer">
      <Building2 />
      <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
      <Meta>Switch</Meta>
    </CommandItem>
  );
}

function Meta({ children }: { children: ReactNode }) {
  return <span className="shrink-0 text-xs text-muted-foreground">{children}</span>;
}

/** The top bar's search field: opens the palette, and shows its shortcut. */
export function SearchButton() {
  const palette = useCommandPalette();
  // Which key to show is only known in the browser; until then, none.
  const [mac, setMac] = useState<boolean | null>(null);
  useEffect(() => setMac(isMac()), []);

  return (
    <button
      type="button"
      onClick={palette.open}
      // The platform's own shortcut once known (A6-35).
      aria-keyshortcuts={mac === null ? undefined : mac ? "Meta+K" : "Control+K"}
      className="flex h-8 w-full min-w-0 items-center gap-2 border border-input bg-transparent px-2.5 text-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring dark:bg-input/30 dark:hover:bg-input/50"
    >
      <Search className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-left">Search…</span>
      {mac !== null && (
        <kbd className="pointer-events-none hidden h-5 shrink-0 items-center border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground sm:inline-flex">
          {mac ? "⌘K" : "Ctrl K"}
        </kbd>
      )}
    </button>
  );
}
