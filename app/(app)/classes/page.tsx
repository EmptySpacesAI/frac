import Link from "next/link";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { requireWorkspace } from "@/lib/auth/workspace";
import { labelCounts, listLabels } from "@/lib/labels";
import { LABEL_KINDS, LABEL_WORDS, type LabelKind, type LabelOption } from "@/lib/labelKinds";
import { mayEdit } from "@/lib/roles";
import { Badge } from "@/components/ui/badge";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import AddLabelForm from "./AddLabelForm";
import LabelActions from "./LabelActions";

export const dynamic = "force-dynamic";

export const metadata = { title: "Classes & tags" };

const ABOUT: Record<LabelKind, string> = {
  CLASS: "A department, a project or a line of business. One per transaction.",
  LOCATION: "A shop, an office or a region. One per transaction.",
  TAG: "Anything else worth finding again. As many per transaction as you like.",
};
const EXAMPLE: Record<LabelKind, string> = { CLASS: "Catering", LOCATION: "Downtown", TAG: "Trade show" };
const PARAM: Record<LabelKind, string> = { CLASS: "class", LOCATION: "location", TAG: "tag" };

export default async function ClassesPage() {
  const { db, role, workspace } = await requireWorkspace();
  // A viewer, the demo's visitor included, reads the lists: nothing to add, rename or archive.
  const canEdit = mayEdit(role);
  const [labels, counts] = await Promise.all([listLabels(db, { archived: true }), labelCounts(db)]);
  const active = (kind: LabelKind) => labels.filter((l) => l.kind === kind && !l.isArchived).length;

  return (
    <div>
      <PageHeader
        title="Classes & tags"
        subtitle={LABEL_KINDS.map((k) => `${active(k)} ${active(k) === 1 ? LABEL_WORDS[k].one : LABEL_WORDS[k].many}`).join(" · ")}
      />
      <ReportIntro>
        Ways to sort transactions besides their account. Set them on a row in{" "}
        <Link href="/transactions" className="underline underline-offset-3">
          Transactions
        </Link>
        , or tick several and set them at once. The{" "}
        <Link href="/reports/pnl?view=class" className="underline underline-offset-3">
          profit &amp; loss
        </Link>{" "}
        has a column for each class or location.
      </ReportIntro>
      <div className="grid items-start gap-4 lg:grid-cols-3">
        {LABEL_KINDS.map((kind) => (
          <Section key={kind} kind={kind} workspaceId={workspace.id} labels={labels.filter((l) => l.kind === kind)} counts={counts} canEdit={canEdit} />
        ))}
      </div>
    </div>
  );
}

function Section({
  kind,
  workspaceId,
  labels,
  counts,
  canEdit,
}: {
  kind: LabelKind;
  workspaceId: string;
  labels: LabelOption[];
  counts: Map<string, number>;
  canEdit: boolean;
}) {
  // The archived ones last: still on their transactions, so still findable.
  const rows = [...labels.filter((l) => !l.isArchived), ...labels.filter((l) => l.isArchived)];
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <CardHeader className="gap-1 border-b px-4 py-3">
        <CardTitle as="h2">{LABEL_WORDS[kind].title}</CardTitle>
        <CardDescription>{ABOUT[kind]}</CardDescription>
      </CardHeader>
      {rows.length > 0 && (
        <ul aria-label={LABEL_WORDS[kind].title}>
          {rows.map((l) => {
            const n = counts.get(l.id) ?? 0;
            return (
              <li key={l.id} className="flex min-h-11 items-center gap-2 border-b px-4 py-1.5 text-sm">
                <span className={l.isArchived ? "min-w-0 truncate text-muted-foreground" : "min-w-0 truncate"} title={l.name}>
                  {l.name}
                </span>
                {l.isArchived && <Badge variant="outline">Archived</Badge>}
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {n > 0 ? (
                    <Link href={`/transactions?${PARAM[kind]}=${l.id}`} className="hover:underline" aria-label={`${l.name}: ${n} ${n === 1 ? "transaction" : "transactions"}`}>
                      <span className="font-mono">{n.toLocaleString("en-US")}</span> {n === 1 ? "transaction" : "transactions"}
                    </Link>
                  ) : (
                    "Not used yet"
                  )}
                </span>
                {canEdit && <LabelActions id={l.id} kind={kind} name={l.name} isArchived={l.isArchived} />}
              </li>
            );
          })}
        </ul>
      )}
      {canEdit ? (
        <AddLabelForm workspaceId={workspaceId} kind={kind} example={EXAMPLE[kind]} />
      ) : (
        rows.length === 0 && <p className="px-4 py-3 text-sm text-muted-foreground">None yet.</p>
      )}
    </Card>
  );
}
