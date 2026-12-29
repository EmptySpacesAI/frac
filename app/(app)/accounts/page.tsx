import Link from "next/link";
import { FolderOpen } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatDate } from "@/lib/period";
import { isCashAccount, isReservedCode } from "@/lib/accounts";
import { mercuryIsLive } from "@/lib/settings";
import type { AccountType } from "@/lib/types";
import NewAccountButton from "./NewAccountButton";
import { mayEdit, mayImportBooks } from "@/lib/roles";
import ImportBooksButton from "./ImportBooksButton";
import EditAccountButton from "./EditAccountButton";
import RestoreAccountButton from "./RestoreAccountButton";
import { single } from "@/lib/searchParams";
import { taxFormOf } from "@/lib/companyProfile";
import { isTaxCategory, taxCategoryLabel } from "@/lib/taxForms";

export const dynamic = "force-dynamic";

export const metadata = { title: "Chart of accounts" };

const TAB_ORDER: AccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];
const TAB_LABELS: Record<AccountType, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  INCOME: "Income",
  EXPENSE: "Expenses",
  EQUITY: "Equity",
};

type SP = Promise<{ type?: string }>;

// MAX() over a Postgres timestamp comes back as a Date.
type LastTxnRow = { accountId: string; lastDate: Date | null };

export default async function AccountsPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace, role } = await requireWorkspace();
  // A viewer, the demo's visitor included, reads the chart and changes nothing on it.
  const canEdit = mayEdit(role);
  const { type: typeParam } = single(await searchParams);
  const activeType: AccountType =
    typeParam && TAB_ORDER.includes(typeParam as AccountType)
      ? (typeParam as AccountType)
      : "ASSET";

  const [accounts, archived, lastTxns, mercuryLive, settings] = await Promise.all([
    db.account.findMany({
      where: { isArchived: false },
      orderBy: { code: "asc" },
    }),
    db.account.findMany({
      where: { isArchived: true },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true },
    }),
    // Last journal-entry date per account. One round-trip via raw SQL so we
    // don't fan out into N queries — Prisma's groupBy can't aggregate across
    // a relation directly. Only the open tab's accounts, which are all it
    // shows: every line in the books was joined to its entry on each view.
    // RLS scopes all three tables to this workspace.
    db.$queryRaw<LastTxnRow[]>`
      SELECT jl."accountId" AS "accountId", MAX(je."date") AS "lastDate"
      FROM "JournalLine" jl
      JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
      JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
      WHERE jl."workspaceId" = current_workspace_id() AND a."type" = ${activeType} AND a."isArchived" = false
      GROUP BY jl."accountId"
    `,
    mercuryIsLive(db),
    db.workspaceSettings.findFirst({ select: { entityType: true } }),
  ]);
  const taxForm = taxFormOf(settings?.entityType);

  const lastDateByAccount = new Map(lastTxns.map((r) => [r.accountId, r.lastDate]));

  const counts = new Map<AccountType, number>();
  for (const a of accounts) {
    const t = a.type as AccountType;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  const activeAccounts = accounts.filter((a) => a.type === activeType);

  return (
    <div>
      <PageHeader title="Chart of accounts" actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {mayImportBooks(role) && <ImportBooksButton workspaceId={workspace.id} />}
            {canEdit && <NewAccountButton workspaceId={workspace.id} taxForm={taxForm} />}
          </div>
        }
      />

      {/* Links styled as tabs, not role="tab": the active type lives in the
          URL (?type=) and each one navigates, so it is a nav with the current
          page marked, not a tablist controlling panels (M45). */}
      <nav aria-label="Account type" className="mb-6 flex gap-1 border-b">
        {TAB_ORDER.map((t) => {
          const isActive = t === activeType;
          const href = t === "ASSET" ? "/accounts" : `/accounts?type=${t}`;
          return (
            <Link
              key={t}
              href={href}
              scroll={false}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              {TAB_LABELS[t]}
              <Badge variant={isActive ? "default" : "secondary"}>{counts.get(t) ?? 0}</Badge>
            </Link>
          );
        })}
      </nav>

      {activeAccounts.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderOpen />
            </EmptyMedia>
            <EmptyTitle>No {TAB_LABELS[activeType].toLowerCase()} accounts yet</EmptyTitle>
            {canEdit && <EmptyDescription>Click “New account” to add one.</EmptyDescription>}
          </EmptyHeader>
        </Empty>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label={`${TAB_LABELS[activeType]} accounts`}>
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-9 w-20 pl-4 text-xs font-medium text-muted-foreground">Code</TableHead>
                <TableHead className="h-9 w-72 text-xs font-medium text-muted-foreground">Account</TableHead>
                <TableHead className="h-9 text-xs font-medium text-muted-foreground">Description</TableHead>
                {canEdit && (
                  <TableHead className="h-9 w-12 pr-4">
                    <span className="sr-only">Edit</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {activeAccounts.map((a) => {
                const lastDate = lastDateByAccount.get(a.id);
                return (
                  <TableRow key={a.id}>
                    <TableCell className="w-20 py-3 pl-4 align-top text-muted-foreground">
                      {/* The name beside it is the same link; one stop for the keyboard (D2-16).
                          Not aria-hidden: the code is how an accountant knows the
                          account, and hidden it was an empty Code cell (R-M55). */}
                      <Link href={`/accounts/${a.id}`} className="hover:text-foreground" tabIndex={-1}>
                        {a.code}
                      </Link>
                    </TableCell>
                    {/* The row's header: moving down Description, a screen
                        reader says which account each one is. */}
                    <TableRowHead className="w-72 py-3 align-top">
                      <Link href={`/accounts/${a.id}`} className="group/name block">
                        <div className="flex items-center gap-2 font-medium">
                          <span className="group-hover/name:underline">{a.name}</span>
                          {a.type === "ASSET" && isCashAccount(a) && <Badge variant="secondary">Bank</Badge>}
                        </div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {lastDate
                            ? `Last transaction on ${formatDate(lastDate)}`
                            : "No transactions for this account"}
                        </div>
                      </Link>
                    </TableRowHead>
                    <TableCell className="py-3 align-top whitespace-normal text-muted-foreground">
                      {a.description ?? ""}
                      {isTaxCategory(a.taxLine) && (
                        <div className="mt-0.5 text-xs">Tax line: {taxCategoryLabel(a.taxLine, taxForm)}</div>
                      )}
                    </TableCell>
                    {canEdit && (
                      <TableCell className="w-12 py-2 pr-4 text-right align-top">
                        <EditAccountButton
                          account={{ id: a.id, code: a.code, name: a.name, description: a.description, isCash: a.isCash, type: a.type, taxLine: a.taxLine }}
                          taxForm={taxForm}
                          reserved={isReservedCode(a.code)}
                          mercuryLive={mercuryLive}
                        />
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Archived accounts: off the chart and the pickers, history intact,
          and restorable — their codes stay taken until then (S56). */}
      {archived.length > 0 && (
        <details className="mt-6 text-sm">
          <summary id="archived-accounts" className="cursor-pointer text-muted-foreground hover:text-foreground">
            Archived ({archived.length})
          </summary>
          <ul className="mt-3 divide-y border">
            {archived.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-3 px-4 py-2">
                <Link href={`/accounts/${a.id}`} className="min-w-0 truncate hover:underline">
                  <span className="text-muted-foreground">{a.code}</span> {a.name}
                </Link>
                {canEdit && <RestoreAccountButton id={a.id} name={`${a.code} ${a.name}`} />}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
