import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { accountOption } from "@/lib/accounts";
import { atOnce } from "@/lib/atOnce";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatDate, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { importedTools } from "@/lib/tools/status";
import { toolBank } from "@/lib/tools/deposits";
import BankMatch from "./BankMatch";
import ImportTool from "./ImportTool";
import RemoveImportButton from "./RemoveImportButton";

export const dynamic = "force-dynamic";

export const metadata = { title: "Imports" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

// Sales and payroll from the tools that run them — Square, Stripe, Gusto and the
// rest — from the file each exports (lib/tools). The bank only shows a payout
// with the fees gone and the tax mixed in, or a withdrawal for a whole payroll.
export default async function ImportsPage() {
  const { db, workspace, role, demo } = await requireWorkspace();
  const [accounts, imported] = await Promise.all([
    db.account.findMany({ where: { type: { in: ["INCOME", "EXPENSE"] }, isArchived: false }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true } }),
    importedTools(db),
  ]);
  // Two tools at a time: each asks several questions of the books, and a
  // company that imports from many would hold most of the pool for one page.
  const two = atOnce(2);
  const banks = await Promise.all(imported.map(({ tool }) => two(() => toolBank(db, tool))));
  const ofType = (type: string) => accounts.filter((a) => a.type === type).map(accountOption);
  const canEdit = mayEdit(role) && !demo;

  return (
    <div>
      <PageHeader title="Imports" subtitle="Sales and payroll, from the file another tool exports" />
      <ReportIntro>
        A payout reaches the bank with the fees already taken and the sales tax and tips mixed in, and a payroll leaves it as one
        withdrawal. Import the tool&rsquo;s own export and each part books where it belongs. Nothing is saved until you have seen it.
      </ReportIntro>

      {canEdit && <ImportTool workspaceId={workspace.id} income={ofType("INCOME")} expenses={ofType("EXPENSE")} />}

      {imported.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 font-heading text-lg font-medium">Imported so far</h2>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Imported so far">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>From</TableHead>
                  <TableHead className={HEAD}>Days</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Entries</TableHead>
                  <TableHead className="w-12 pr-4">
                    <span className="sr-only">Remove</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {imported.map(({ tool, entries, from, to }) => (
                  <TableRow key={tool.id}>
                    <TableRowHead className="pl-4 font-medium">{tool.name}</TableRowHead>
                    <TableCell className="text-muted-foreground">
                      {formatDate(from)} to {formatDate(to)}
                    </TableCell>
                    <TableCell className="text-right">{entries.toLocaleString("en-US")}</TableCell>
                    <TableCell className="pr-4 text-right">
                      {canEdit && (
                        <RemoveImportButton workspaceId={workspace.id} tool={tool.id} name={tool.name} from={toInputDate(from)} to={toInputDate(to)} />
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </section>
      )}

      {banks.some(Boolean) && (
        <section className="mt-8">
          <h2 className="mb-3 font-heading text-lg font-medium">Against the bank</h2>
          <div className="space-y-8">
            {imported.map(
              ({ tool }, i) =>
                banks[i] && <BankMatch key={tool.id} workspaceId={workspace.id} tool={tool.id} name={tool.name} kind={tool.kind} bank={banks[i]} canEdit={canEdit} />
            )}
          </div>
        </section>
      )}
    </div>
  );
}
