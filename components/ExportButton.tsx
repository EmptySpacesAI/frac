import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toInputDate, type PresetId } from "@/lib/period";
import type { ExportReport } from "@/lib/exports";

/**
 * "Export CSV" for a report page: a plain link to /api/export, carrying the
 * period the page is showing. A server component — nothing to hydrate.
 */
export default function ExportButton(
  props: { report: ExportReport; workspaceId: string } & ({ from: Date; to: Date; presetId?: PresetId | null } | { asOf: Date })
) {
  const q = new URLSearchParams();
  if ("asOf" in props) q.set("asOf", toInputDate(props.asOf));
  else {
    q.set("from", toInputDate(props.from));
    q.set("to", toInputDate(props.to));
    // Which preset the dates are, for a comparison (lib/compare.ts → comparedAs).
    if (props.presetId) q.set("as", props.presetId);
  }
  // The route refuses a download for a different workspace than this page
  // was rendered for — see app/api/export/[report]/route.ts.
  q.set("ws", props.workspaceId);
  // No `download` attribute: the route's Content-Disposition saves the file
  // all the same, and a refusal opens as its sentence instead of the
  // browser's "Failed – Server problem" in the downloads bar (A5-33).
  return (
    <Button variant="outline" size="sm" asChild>
      <a href={`/api/export/${props.report}?${q}`}>
        <Download />
        Export CSV
      </a>
    </Button>
  );
}
