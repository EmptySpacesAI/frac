import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/workspace";
import { contentDisposition, documentFile } from "@/lib/documents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Serves one attached document to a member of its workspace — inline, so a
// receipt opens in the browser's own viewer; ?download=1 saves it instead.
// Another workspace's id is a 404: row-level security hides the row.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, workspace } = await requireWorkspace();
  const doc = await documentFile(db, id);
  // The link carries no company, so a file from the other company — switched
  // to in another tab — looks like a missing one; say both (A5-25).
  if (!doc) {
    return new NextResponse(
      `That file isn't in ${workspace.name}'s books. It may have been removed — or you've switched company in another tab; switch back and open it again.`,
      { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }
    );
  }
  const download = new URL(req.url).searchParams.get("download") === "1";
  return new NextResponse(new Uint8Array(doc.bytes), {
    headers: {
      // Set from the file's own bytes at upload (lib/documents.ts → sniffType),
      // and only ever a PDF or an image; nosniff keeps the browser to it.
      "content-type": doc.contentType,
      "content-length": String(doc.bytes.byteLength),
      "content-disposition": contentDisposition(doc.filename, download ? "attachment" : "inline"),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}
