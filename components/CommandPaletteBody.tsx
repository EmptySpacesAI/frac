"use client";

import { useEffect, useLayoutEffect, useMemo, useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeftRight, Building2, ListTree, Plus, type LucideIcon } from "lucide-react";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { ACTION_FAILED, runAction } from "@/lib/runAction";
import type { AccountHit, TransactionHit } from "@/lib/search";
import type { AccountType } from "@/lib/types";
import { switchWorkspace } from "@/app/(app)/workspaceActions";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { GENERAL, NAV_FOOTER, navFor, type NavExtras, type NavItem } from "./nav";

// What the ⌘K palette shows once it is open: the search box, the pages, and
// what the books hold. It is a file of its own so that CommandPalette.tsx,
// which every page loads, can leave it and the list library behind until
// somebody opens the palette.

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

// As app/api/search sends it: dates arrive as strings.
type Found = {
  term: string;
  accounts: AccountHit[];
  transactions: Array<Omit<TransactionHit, "date"> & { date: string }>;
  error?: string;
};

export default function CommandPaletteBody({
  workspace,
  workspaces,
  asks,
  typed,
  onReady,
  onDone,
  openGeneral,
}: {
  workspace: Workspace;
  workspaces: Workspace[];
  asks: boolean;
  /** What was typed into the stand-in box while this file was on its way. */
  typed: string;
  /** Called as it appears, before the frame that shows it: the stand-in goes then. */
  onReady: () => void;
  onDone: (then?: () => void) => void;
  openGeneral: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [, startSwitch] = useTransition();

  const [query, setQuery] = useState(typed);
  const [term, setTerm] = useState("");
  useLayoutEffect(() => onReady(), [onReady]);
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
    const fail = (error: string) => setFound({ term, accounts: [], transactions: [], error });
    // A redirect is a session that ended (requireWorkspace sends it to sign
    // in), as in SyncWatcher: followed, it was the sign-in page's HTML, read
    // as JSON, and the person was told to check their connection.
    fetch(`/api/search?${params}`, { signal: ctrl.signal, redirect: "manual" })
      .then(async (res) => {
        if (res.type === "opaqueredirect" || res.status === 401) {
          fail("You’ve been signed out. Sign in again to search.");
          // The page's own render sends a signed-out visitor to sign in.
          router.refresh();
          return;
        }
        const body: unknown = await res.json().catch(() => null);
        const answer = body && typeof body === "object" ? (body as Partial<Found>) : {};
        if (res.ok && Array.isArray(answer.accounts) && Array.isArray(answer.transactions)) {
          setFound({ term, accounts: answer.accounts, transactions: answer.transactions });
        } else {
          fail(typeof answer.error === "string" ? answer.error : ACTION_FAILED);
        }
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        console.error("[search]", e);
        fail(ACTION_FAILED);
      });
    return () => ctrl.abort();
  }, [term, workspace.id, router]);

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
  // The server's half is told apart from the pages matched here: a page that
  // happens to match must not hide that accounts and transactions are still
  // being searched, or couldn't be.
  const searching = pending;
  const failed = !!current?.error;
  const counted = `${resultCount} ${resultCount === 1 ? "result" : "results"}`;

  return (
    // `shouldFilter={false}`: pages are ranked above and the rest is the
    // server's answer to this query; cmdk's own filter would score each row's
    // `value` — an id, which never contains the query — and hide them all.
    <Command shouldFilter={false} label="Search pages, accounts and transactions">
      {/* autoFocus for a body that arrives inside an open dialog, where Radix's
          own focus-on-open has already run: the first time, once this file
          has loaded, and when the palette is reopened while closing. */}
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
            ? resultCount === 0
              ? "Searching…"
              : `${counted} so far. Still searching accounts and transactions…`
            : failed
              ? // The failure itself is an alert below, which says its own words.
                resultCount === 0
                ? ""
                : `${counted} among pages and companies.`
              : resultCount === 0
                ? `No results for “${q}”.`
                : `${counted}.`}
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
          groups. Alone when nothing has matched yet; under the pages that
          did, a line that says the rest is still coming or didn't come. */}
      {searching ? (
        <p className={`text-center text-muted-foreground ${resultCount === 0 ? "py-6 text-sm" : "border-t px-4 py-2 text-xs"}`}>
          {resultCount === 0 ? "Searching…" : "Searching accounts and transactions…"}
        </p>
      ) : failed ? (
        <p role="alert" className={`px-4 text-center text-muted-foreground ${resultCount === 0 ? "py-6 text-sm" : "border-t py-2 text-xs"}`}>
          {resultCount === 0 ? current?.error : `Accounts and transactions weren’t searched. ${current?.error}`}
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

