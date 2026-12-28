import Link from "next/link";
import { Plus, TriangleAlert, Truck } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption, isCashAccount, isReservedCode } from "@/lib/accounts";
import { accountsApart, ASSET_KINDS, assetStandings } from "@/lib/assets";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { FAR_PAST, formatDate, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { BookDepreciationButton } from "./AssetButtons";
import AssetDialog from "./AssetDialog";

export const dynamic = "force-dynamic";

export const metadata = { title: "Assets" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const NUM = "text-right font-mono tabular-nums";

export default async function AssetsPage() {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  const today = await companyToday(db);
  const [standings, accounts] = await Promise.all([
    assetStandings(db, today),
    // The form's accounts, for someone who can use it.
    canEdit ? db.account.findMany({ where: { isArchived: false, type: { in: ["ASSET", "EXPENSE"] } }, orderBy: { code: "asc" } }) : [],
  ]);
  const apart = await accountsApart(db, standings, today);
  const owned = standings.filter((s) => !s.asset.disposedOn);
  const due = owned.reduce((n, s) => n + s.notBooked, 0);
  const sum = (f: (s: (typeof owned)[number]) => number) => owned.reduce((n, s) => n + f(s), 0);
  const add = canEdit && (
    <AssetDialog
      workspaceId={workspace.id}
      kinds={ASSET_KINDS}
      accounts={accounts.filter((a) => !isReservedCode(a.code) && !(a.type === "ASSET" && isCashAccount(a))).map(accountOption)}
      today={toInputDate(today)}
    >
      <Button>
        <Plus />
        Add asset
      </Button>
    </AssetDialog>
  );

  return (
    <div>
      <PageHeader
        title="Assets"
        subtitle={standings.length ? `${owned.length} in use` : undefined}
        actions={
          standings.length ? (
            <>
              <ExportButton report="assets" workspaceId={workspace.id} from={FAR_PAST} to={today} />
              {canEdit && due > 0 && <BookDepreciationButton workspaceId={workspace.id} months={due} />}
              {add}
            </>
          ) : undefined
        }
      />
      <ReportIntro>
        Equipment, vehicles and other things the business will use for years. File the purchase to the asset&apos;s account
        rather than to an expense, and its cost is booked as depreciation a month at a time. These are the books&apos; figures: tax
        depreciation (MACRS or Section 179) is worked out on Form 4562 from the same costs and dates, which the CSV has.
      </ReportIntro>

      {standings.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Truck />
              </EmptyMedia>
              <EmptyTitle>Nothing on the register</EmptyTitle>
              <EmptyDescription>Add a van, a machine or a set of computers with what it cost and the day it came into use.</EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-3">
            <StatCard label="Cost" value={<Money cents={sum((s) => s.asset.costCents)} />} />
            <StatCard label="Depreciation so far" value={<Money cents={sum((s) => s.accumulatedCents)} />} />
            <StatCard label="Left in the books" value={<Money cents={sum((s) => s.bookValueCents)} />} emphasized className="col-span-2 lg:col-span-1" />
          </div>
          {apart.map((c) => (
            <Alert key={c.account.id} className="mb-6">
              <TriangleAlert />
              <AlertTitle>
                {c.account.code} {c.account.name} holds <Money cents={c.ledgerCents} />, and what is listed here cost <Money cents={c.registerCents} />
              </AlertTitle>
              <AlertDescription>
                <p>
                  {c.ledgerCents < c.registerCents
                    ? "Usually the purchase is filed to another category: change it on "
                    : "Usually something filed there isn't listed here yet, or the money from a sale isn't filed there: look on "}
                  <Link href={c.ledgerCents < c.registerCents ? "/transactions" : `/accounts/${c.account.id}`} className="underline underline-offset-3">
                    {c.ledgerCents < c.registerCents ? "Transactions" : `${c.account.code} ${c.account.name}`}
                  </Link>
                  .{c.ledgerCents < c.registerCents && " One bought with a loan, or before these books, takes a journal entry."}
                </p>
              </AlertDescription>
            </Alert>
          ))}
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Assets">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>Asset</TableHead>
                  <TableHead className={HEAD}>In use since</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Cost</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Depreciation</TableHead>
                  <TableHead className={`${HEAD} pr-4 text-right`}>Left</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {standings.map(({ asset, ...s }) => (
                  <TableRow key={asset.id}>
                    <TableCell className="pl-4">
                      <Link href={`/assets/${asset.id}`} className="font-medium hover:underline">
                        {asset.name}
                      </Link>
                      <div className="text-xs text-muted-foreground">{ASSET_KINDS[asset.kind]}</div>
                      {asset.disposedOn && (
                        <Badge variant="outline" className="mt-1">
                          Gone {formatDate(asset.disposedOn)}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{formatDate(asset.inServiceOn)}</TableCell>
                    <TableCell className={NUM}>
                      <Money cents={asset.costCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={s.accumulatedCents} />
                    </TableCell>
                    <TableCell className={`${NUM} pr-4`}>
                      <Money cents={s.bookValueCents} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}
