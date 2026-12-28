import { Car, Plus, TriangleAlert } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import Pager from "@/components/Pager";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import YearNav from "@/components/YearNav";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BRAND } from "@/lib/brand";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { OWNER_CONTRIBUTIONS_CODE } from "@/lib/companyProfile";
import { mileageDeduction, mileageYears } from "@/lib/mileage";
import { formatMileageRate, formatMiles, ratesIn } from "@/lib/mileageRates";
import { formatUSD } from "@/lib/money";
import { formatDate, formatMonthYear, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import { BookMileageButton, UndoBookingButton } from "./MileageButtons";
import TripDialog from "./TripDialog";
import TripRowMenu from "./TripRowMenu";

export const dynamic = "force-dynamic";

export const metadata = { title: "Mileage" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const NUM = "text-right font-mono tabular-nums";
/** Trips to a page. The year's figures above them are of every trip, whatever page is shown. */
const PER_PAGE = 100;

export default async function MileagePage({ searchParams }: { searchParams: Promise<{ year?: string; page?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  const params = single(await searchParams);
  const today = await companyToday(db);
  const years = await mileageYears(db, today);
  const asked = Number(params.year);
  const year = years.includes(asked) ? asked : years[0];
  const [m, owners] = await Promise.all([
    mileageDeduction(db, year),
    db.account.findMany({ where: { code: { in: ["2600", OWNER_CONTRIBUTIONS_CODE] } }, select: { code: true, name: true } }),
  ]);
  const deducts = m.kind === "DEDUCTION";
  const ownerAccount = owners.find((a) => a.code === m.ownerCode);
  const account = ownerAccount ? `${ownerAccount.code} ${ownerAccount.name}` : m.ownerCode;
  const bookable = m.notBookedCents - m.closedCents;
  const rates = ratesIn(year);
  const places = [...new Set(m.trips.flatMap((t) => [t.fromPlace, t.toPlace]))].slice(0, 50);
  const day = year === today.getUTCFullYear() ? toInputDate(today) : `${year}-12-31`;
  const pages = Math.max(1, Math.ceil(m.trips.length / PER_PAGE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(params.page)) || 1));
  const shown = m.trips.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  const add = canEdit && (
    <TripDialog workspaceId={workspace.id} places={places} day={day}>
      <Button>
        <Plus />
        Add trip
      </Button>
    </TripDialog>
  );

  return (
    <div>
      <PageHeader
        title="Mileage"
        subtitle={m.trips.length ? `${m.trips.length} ${m.trips.length === 1 ? "trip" : "trips"} in ${year}` : undefined}
        actions={
          <>
            <YearNav years={years.slice(0, 6)} year={year} href={(y) => `/mileage?year=${y}`} />
            {m.trips.length > 0 && (
              <>
                <ExportButton report="mileage" workspaceId={workspace.id} from={new Date(year, 0, 1)} to={new Date(year, 11, 31)} />
                {canEdit && bookable > 0 && <BookMileageButton workspaceId={workspace.id} year={year} amount={formatUSD(bookable)} account={account} />}
                {add}
              </>
            )}
          </>
        }
      />
      <ReportIntro>
        {deducts
          ? "Business trips in your own car, at the IRS's standard rate. The deduction doesn't need any money to have moved: booking it adds the expense, and counts it as money you put in."
          : "Business trips in someone's own car, at the IRS's standard rate. The company deducts what it pays back for them, so booking adds the expense and what it owes; the payment back is then filed to the same account."}{" "}
        {rates.length > 0
          ? `In ${year}: ${rates.map((r, i) => (rates.length === 1 ? `${formatMileageRate(r.tenthCents)} a mile` : `${formatMileageRate(r.tenthCents)} ${i === 0 ? `through ${formatDate(r.to)}` : `from ${formatDate(r.from)}`}`)).join(", ")}.`
          : `The IRS rate for ${year} isn't in ${BRAND.name} yet.`}
      </ReportIntro>

      {m.trips.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Car />
              </EmptyMedia>
              <EmptyTitle>No trips in {year}</EmptyTitle>
              <EmptyDescription>Write each one down around the day you drive it: where, how far and what for. That is the record the IRS asks for.</EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label="Miles" value={<span className="font-mono tabular-nums">{formatMiles(m.milesTenths)}</span>} />
            <StatCard label={deducts ? "Deduction" : "At the IRS rate"} value={<Money cents={m.cents} />} emphasized />
            <StatCard label="Booked" value={<Money cents={m.bookedCents} />} />
            <StatCard label="Not booked" value={<Money cents={m.notBookedCents} />}>
              {m.closedCents > 0 && <>{formatUSD(m.closedCents)} of it is in the closed period</>}
            </StatCard>
          </div>
          {m.withoutRate > 0 && (
            <Alert className="mb-6">
              <TriangleAlert />
              <AlertTitle>
                {m.withoutRate} {m.withoutRate === 1 ? "trip has" : "trips have"} no amount yet
              </AlertTitle>
              <AlertDescription>The IRS rate for {m.withoutRate === 1 ? "its day" : "those days"} isn&apos;t in {BRAND.name} yet.</AlertDescription>
            </Alert>
          )}
          {m.otherVehicleCents > 0 && m.cents > 0 && (
            <Alert className="mb-6">
              <TriangleAlert />
              <AlertTitle>
                The books also have <Money cents={m.otherVehicleCents} /> of vehicle costs in {year}
              </AlertTitle>
              <AlertDescription>
                The standard rate already covers a car&apos;s fuel, servicing, insurance and depreciation, so for the same car you can claim
                the rate or its costs, not both. Parking and tolls can be claimed beside it.
              </AlertDescription>
            </Alert>
          )}
          {m.bookings.length > 0 && (
            <section className="mb-6" aria-labelledby="booked">
              <h2 id="booked" className="mb-2 text-lg font-medium">
                In the books
              </h2>
              <Card className="gap-0 overflow-hidden py-0">
                <Table aria-label="Booked mileage">
                  <TableHeader className="sr-only">
                    <TableRow>
                      <TableHead>Month</TableHead>
                      <TableHead>Trips</TableHead>
                      <TableHead>Amount</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {m.bookings.map((b) => (
                      <TableRow key={b.id}>
                        <TableCell className="pl-4 font-medium">{formatMonthYear(b.date)}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {b.trips} {b.trips === 1 ? "trip" : "trips"}, {formatMiles(b.milesTenths)} miles
                        </TableCell>
                        <TableCell className={NUM}>
                          <Money cents={b.cents} />
                        </TableCell>
                        <TableCell className="w-0 pr-4 text-right">
                          {b.closed ? <Badge variant="outline">Closed</Badge> : canEdit && <UndoBookingButton entryId={b.id} month={formatMonthYear(b.date)} />}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            </section>
          )}
          <h2 className="mb-2 text-lg font-medium">Trips</h2>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Trips">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>Date</TableHead>
                  <TableHead className={HEAD}>Trip</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Miles</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Amount</TableHead>
                  <TableHead className={`${HEAD} w-0 pr-4`}>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((t) => {
                  const label = `to ${t.toPlace} on ${formatDate(t.date)}`;
                  return (
                    <TableRow key={t.id}>
                      <TableCell className="pl-4 align-top whitespace-nowrap text-muted-foreground">{formatDate(t.date)}</TableCell>
                      <TableCell className="min-w-40 whitespace-normal">
                        <div className="font-medium">{t.purpose}</div>
                        <div className="text-xs text-muted-foreground">
                          {t.fromPlace} to {t.toPlace}
                        </div>
                      </TableCell>
                      <TableCell className={NUM}>{formatMiles(t.milesTenths)}</TableCell>
                      <TableCell className={NUM}>{t.cents === null ? <span className="text-muted-foreground">No rate</span> : <Money cents={t.cents} />}</TableCell>
                      <TableCell className="pr-4 text-right whitespace-nowrap">
                        {t.journalEntryId ? (
                          <Badge variant="outline">Booked</Badge>
                        ) : (
                          canEdit && (
                            <div className="flex justify-end">
                              <TripRowMenu
                                workspaceId={workspace.id}
                                places={places}
                                day={day}
                                label={label}
                                trip={{ id: t.id, date: toInputDate(t.date), purpose: t.purpose, fromPlace: t.fromPlace, toPlace: t.toPlace, milesTenths: t.milesTenths }}
                              />
                            </div>
                          )
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Card>
          <Pager page={page} hasMore={page < pages} href={(p) => `/mileage?year=${year}${p > 1 ? `&page=${p}` : ""}`} />
        </>
      )}
    </div>
  );
}
