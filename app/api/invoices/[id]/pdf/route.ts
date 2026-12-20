import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/workspace";
import { invoicePdfResponse } from "@/lib/invoicePdf";
import { invoiceView } from "@/lib/invoices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One of the company's own invoices as a PDF, drafts included. Another company's id is a 404: row-level security hides it. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace } = await requireWorkspace();
  const view = await invoiceView(db, id, workspace.name);
  if (!view) return new NextResponse(`That invoice isn't in ${workspace.name}'s books.`, { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  return invoicePdfResponse(view);
}
