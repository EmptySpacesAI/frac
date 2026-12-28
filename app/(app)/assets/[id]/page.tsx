import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import StatCard from "@/components/StatCard";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption, isCashAccount, isReservedCode } from "@/lib/accounts";
import { ASSET_KINDS, assetStandings } from "@/lib/assets";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { formatDate, formatMonthYear, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { BookDepreciationButton, DisposeButton, RemoveAssetButton, UndoDisposalButton } from "../AssetButtons";
import AssetDialog from "../AssetDialog";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const asset = await db.fixedAsset.findUnique({ where: { id: (await params).id }, select: { name: true } });
  return { title: asset?.name ?? "Asset" };
}

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const NUM = "text-right font-mono tabular-nums";

export default async function AssetPage({ params }: { params: Params }) {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  const { id } = await params;
  const today = await companyToday(db);
  const [[standing], accounts] = await Promise.all([
    assetStandings(db, today, id),
    // The form's accounts, for someone who can use it.
    canEdit ? db.account.findMany({ where: { isArchived: false, type: { in: ["ASSET", "EXPENSE"] } }, orderBy: { code: "asc" } }) : [],
  ]);
  if (!standing) notFound();
  const { asset } = standing;
  const gone = asset.disposedOn;
  const gain = standing.gainCents ?? 0;
  const account = (a: { id: string; code: string; name: string }) => (
    <Link href={`/accounts/${a.id}`} className="underline underline-offset-3">
      {a.code} {a.name}
    </Link>
  );

  return (
    <div>
      <PageHeader
        title={asset.name}
        subtitle={`${ASSET_KINDS[asset.kind]}, in use since ${formatDate(asset.inServiceOn)}${gone ? `, gone ${formatDate(gone)}` : ""}`}
        actions={
          !canEdit ? undefined : gone ? (
            <UndoDisposalButton id={asset.id} name={asset.name} />
          ) : (
            <>
              {standing.notBooked > 0 && <BookDepreciationButton workspaceId={workspace.id} months={standing.notBooked} />}
              <DisposeButton id={asset.id} name={asset.name} bookValueCents={standing.bookValueCents} today={toInputDate(today)} />
              <AssetDialog
                workspaceId={workspace.id}
                kinds={ASSET_KINDS}
                accounts={accounts.filter((a) => !isReservedCode(a.code) && !(a.type === "ASSET" && isCashAccount(a))).map(accountOption)}
                today={toInputDate(today)}
                asset={{
                  id: asset.id,
                  name: asset.name,
                  kind: asset.kind,
                  costCents: asset.costCents,
                  salvageCents: asset.salvageCents,
                  method: asset.method,
                  lifeMonths: asset.lifeMonths,
                  inServiceOn: asset.inServiceOn,
                  openingDepreciationCents: asset.openingDepreciationCents,
                  depreciateFrom: asset.depreciateFrom,
                  assetAccountId: asset.assetAccountId,
                  accumulatedAccountId: asset.accumulatedAccountId,
                  expenseAccountId: asset.expenseAccountId,
                }}
              >
                <Button variant="outline">
                  <Pencil />
                  Edit
                </Button>
              </AssetDialog>
              <RemoveAssetButton id={asset.id} name={asset.name} />
            </>
          )
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Cost" value={<Money cents={asset.costCents} />}>
          On {account(asset.assetAccount)}
        </StatCard>
        <StatCard label="Depreciation so far" value={<Money cents={standing.accumulatedCents} />}>
          {asset.accumulatedAccount ? <>On {account(asset.accumulatedAccount)}</> : "Not depreciated"}
        </StatCard>
        {gone ? (
          <>
            <StatCard label="Sold for" value={<Money cents={asset.proceedsCents ?? 0} />}>
              {(asset.proceedsCents ?? 0) > 0 && <>File the deposit to {account(asset.assetAccount)}</>}
            </StatCard>
            <StatCard label={gain < 0 ? "Loss" : "Gain"} value={<Money cents={Math.abs(gain)} />} emphasized />
          </>
        ) : (
          <>
            <StatCard label="Left in the books" value={<Money cents={standing.bookValueCents} />} emphasized>
              {asset.salvageCents > 0 && (
                <>
                  Ends at <Money cents={asset.salvageCents} />
                </>
              )}
            </StatCard>
            <StatCard label="A month" value={<Money cents={standing.monthlyCents} />}>
              {standing.endsOn ? `Until ${formatMonthYear(standing.endsOn)}` : "Not depreciated"}
            </StatCard>
          </>
        )}
      </div>

      {standing.years.length > 0 && (
        <>
          <h2 className="mb-2 font-heading text-lg font-medium">Year by year</h2>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Depreciation by year">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>Year</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Depreciation</TableHead>
                  <TableHead className={`${HEAD} text-right`}>In all</TableHead>
                  <TableHead className={`${HEAD} pr-4 text-right`}>Left at year end</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {standing.years.map((y) => (
                  <TableRow key={y.year}>
                    <TableCell className="pl-4">{y.year}</TableCell>
                    <TableCell className={NUM}>
                      <Money cents={y.depreciationCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={y.accumulatedCents} />
                    </TableCell>
                    <TableCell className={`${NUM} pr-4`}>
                      <Money cents={y.bookValueCents} />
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
