import { redirect } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import YearNav from "@/components/YearNav";
import { requireWorkspace } from "@/lib/auth/workspace";
import { budgetAccounts, budgetYears } from "@/lib/budget";
import { companyNow } from "@/lib/companyClock";
import { fiscalYearDays, fiscalYearLabel } from "@/lib/fiscalYear";
import { formatDate, monthKey } from "@/lib/period";
import { single } from "@/lib/searchParams";
import { fiscalStartMonth } from "@/lib/settings";
import BudgetForm from "./BudgetForm";

export const dynamic = "force-dynamic";

export const metadata = { title: "Edit the budget" };

type SP = Promise<{ year?: string }>;

export default async function EditBudgetPage({ searchParams }: { searchParams: SP }) {
  const { db, workspace, role } = await requireWorkspace();
  // A viewer sees the budget, not its form.
  if (role === "VIEWER") redirect("/reports/budget");
  const sp = single(await searchParams);
  const [now, fiscalStart] = await Promise.all([companyNow(db), fiscalStartMonth(db)]);
  const years = budgetYears(now, fiscalStart);
  const year = years.find((y) => String(y) === sp.year) ?? years[1];
  const accounts = await budgetAccounts(db, year, fiscalStart, now);
  const days = fiscalYearDays(year, fiscalStart);
  const yearName = fiscalYearLabel(year, fiscalStart);

  return (
    <div>
      <PageHeader
        title={`${yearName} budget`}
        subtitle={`${formatDate(days.first)} – ${formatDate(days.last)}`}
        actions={<YearNav years={years} year={year} fiscalStart={fiscalStart} href={(y) => `/reports/budget/edit?year=${y}`} />}
      />
      <ReportIntro>
        One amount a month for each account, the same every month of the year. Leave an account empty to give it no
        budget. A yearly bill is its amount divided by twelve.
      </ReportIntro>
      <BudgetForm
        // Another year is another form, not the same one with this year's typing in it.
        key={`${workspace.id}:${year}`}
        workspaceId={workspace.id}
        year={year}
        yearName={yearName}
        lastYearName={fiscalYearLabel(year - 1, fiscalStart)}
        accounts={accounts}
        // This year's opens on the current month, any other on its own last or first one.
        back={year === years[1] ? "/reports/budget" : `/reports/budget?month=${monthKey(year < years[1] ? days.last : days.first)}`}
      />
    </div>
  );
}
