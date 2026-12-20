import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/workspace";
import { contentDisposition } from "@/lib/documents";
import { receiptFile } from "@/lib/receipts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A waiting receipt's file, inline, as app/api/documents/[id] serves an attached one: only ever a PDF or an image, by its own bytes. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace } = await requireWorkspace();
  const file = await receiptFile(db, id);
  if (!file) {
    return new NextResponse(`That receipt isn't waiting in ${workspace.name}'s books. It may have been attached or deleted, or you've switched company in another tab.`, {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new NextResponse(new Uint8Array(file.bytes), {
    headers: {
      "content-type": file.contentType,
      "content-length": String(file.bytes.byteLength),
      "content-disposition": contentDisposition(file.filename),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}
