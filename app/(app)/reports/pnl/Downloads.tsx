import ExportButton, { PdfButton } from "@/components/ExportButton";
import type { Basis } from "@/lib/accrual";
import type { PresetId } from "@/lib/period";

export const VIEWS = [
  { view: "total", label: "Total" },
  { view: "month", label: "By month" },
  { view: "compare", label: "Compare" },
  { view: "class", label: "By class" },
  { view: "location", label: "By location" },
] as const;
export type View = (typeof VIEWS)[number]["view"];

/**
 * The files the profit & loss page offers for the view it is showing. Both
 * carry the page's basis: a PDF without it is the cash statement, whatever the
 * screen beside it says. Apart from the page so a test can read the links it
 * renders (scripts/verifyReports.ts).
 */
export default function Downloads({
  view,
  basis,
  workspaceId,
  from,
  to,
  presetId,
}: {
  view: View;
  basis: Basis;
  workspaceId: string;
  from: Date;
  to: Date;
  presetId: PresetId | null;
}) {
  // An invoice or a bill has no class, so there is no accrual P&L by one to download.
  const noSuchBasis = (view === "class" || view === "location") && basis === "accrual";
  return (
    <>
      {!noSuchBasis && (
        <ExportButton
          report={view === "total" ? "pnl" : view === "compare" ? "pnl-compared" : `pnl-by-${view}`}
          workspaceId={workspaceId}
          from={from}
          to={to}
          basis={basis}
          presetId={view === "compare" ? presetId : undefined}
        />
      )}
      {/* The period's totals; the other views are spreadsheets' work. */}
      {view === "total" && <PdfButton statement="pnl" workspaceId={workspaceId} from={from} to={to} basis={basis} />}
    </>
  );
}
