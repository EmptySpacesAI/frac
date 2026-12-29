import { onAmplify } from "@/lib/amplify";
import { fileBytes, fileMb } from "@/lib/fileLimit";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { lockForEdit } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { Refused, fail, type Result } from "@/lib/result";
import { BRAND } from "@/lib/brand";

// Paperwork: a receipt, invoice or bill attached to the transaction it
// explains — what a tax preparer, an auditor or an acquirer's diligence asks
// for. See docs/bookkeeping.md → "Paperwork". The app's upload route, its remove action and
// the MCP tools all come through here.
//
// The files live in Postgres (DocumentContent), held to a
// workspace as the ledger is, and ride the nightly dump with it. At receipt sizes
// that is cents; if it ever isn't, this file is the one to point at S3.
//
// Every query on Document names its columns: the bytes are in a table of
// their own so that nothing listing documents can load them by accident.

const MAX_DOCUMENT_BYTES = fileBytes(10);
/** An upload's whole body: the file and the form around it. */
export const MAX_UPLOAD_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;
// Files live in Postgres and in every nightly dump, and anyone can sign up:
// a company's attachments stop at this, with a sentence saying who to ask
// (A5-24). Years of receipts for a startup are well under it.
const MAX_COMPANY_DOCUMENT_BYTES = 2 * 1024 * 1024 * 1024;
const AMPLIFY_FILES_STOP_AT = 750 * 1024 * 1024;

type DocumentType = "application/pdf" | "image/png" | "image/jpeg" | "image/webp";

/**
 * What the file is, from its own first bytes — never from the name or the
 * type the upload claimed. Only types a browser shows inertly are accepted, so
 * nothing served back from /api/documents can run script on this origin (an
 * SVG or HTML file could).
 */
function sniffType(bytes: Uint8Array): DocumentType | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf"; // %PDF-
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp"; // RIFF....WEBP
  }
  return null;
}

/** An iPhone's own photo format: an ISO media file of one of the HEIF brands. */
function isHeic(bytes: Uint8Array): boolean {
  const word = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  return word(4) === "ftyp" && /^(hei[cxms]|hev[cxms]|mif1|msf1)$/.test(word(8));
}

// The first is what a name without one of these is given.
const EXTENSIONS: Record<DocumentType, string[]> = {
  "application/pdf": [".pdf"],
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
};

// A trailing ".xyz" that reads as a file type: letters in it, not "2024.03".
const extensionOf = (name: string) => /\.(?=[a-z0-9]{0,7}[a-z])[a-z0-9]{1,8}$/i.exec(name)?.[0].toLowerCase() ?? null;

/**
 * A name fit to show, to send back in Content-Disposition and to put in the
 * year-end ZIP: no path, no control or invisible characters — a right-to-left
 * override shows "receipt<U+202E>fdp.hta" as "receipt.ath.pdf" — and ending in the
 * file's own type, whatever the upload called it: a PDF polyglot named
 * receipt.pdf.hta otherwise saved as an .hta (R-M9).
 */
function cleanFilename(raw: string, type: DocumentType): string {
  const own = EXTENSIONS[type];
  let stem = (raw.split(/[\\/]/).pop() ?? "").replace(/[\p{C}"]/gu, "").replace(/\s+/g, " ").trim();
  let ext = extensionOf(stem);
  // A claimed type that isn't the file's goes: receipt.pdf.hta → receipt.pdf.
  if (ext && !own.includes(ext)) {
    stem = stem.slice(0, -ext.length).trim();
    ext = extensionOf(stem);
  }
  if (ext && own.includes(ext)) stem = stem.slice(0, -ext.length);
  else ext = own[0];
  // Cut by character, not by UTF-16 unit: half an emoji left at the cut is a
  // name encodeURIComponent throws on when the file is served.
  return `${[...stem.trim()].slice(0, 150 - ext.length).join("").trim() || "document"}${ext}`;
}

/**
 * A stored document's name as it is shown, listed and downloaded: names saved
 * before cleanFilename ran at upload are cleaned on the way out (R-M9).
 */
export function shownFilename(doc: { filename: string; contentType: string }): string {
  return cleanFilename(doc.filename, doc.contentType as DocumentType);
}

export type DocumentSummary = {
  id: string;
  transactionId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
};

export const DOCUMENT_SUMMARY = {
  id: true,
  transactionId: true,
  filename: true,
  contentType: true,
  sizeBytes: true,
  createdAt: true,
} as const;

/** What an upload is, or why it can't be kept: empty, over 10 MB, or not a type a browser shows inertly. */
export function readUpload(filename: string, bytes: Uint8Array): { filename: string; contentType: DocumentType } {
  if (bytes.byteLength === 0) throw new Refused("That file is empty.");
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Refused(`That file is over ${fileMb(10)} MB.`);
  const contentType = sniffType(bytes);
  if (!contentType && isHeic(bytes)) {
    // An iPhone turns its own into a JPEG for a page that asks for one, as every upload here does: this came by a computer.
    throw new Refused("That photo is in Apple's HEIC format, which most browsers can't show. Save it as a JPEG, or add it from the iPhone itself.");
  }
  if (!contentType) throw new Refused("Attach a PDF, PNG, JPEG or WebP.");
  return { filename: cleanFilename(filename, contentType), contentType };
}

/**
 * Refuses a file that would take the company over its 2 GB, the bills' files
 * and the receipts still waiting counted with the transactions'. One company's uploads one at a time past
 * this point: two at once each read the total before the other and both got
 * in over the cap.
 */
export async function makeRoom(tx: TenantDb, workspaceId: string, bytes: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`frac-documents:${workspaceId}`}, 0))`;
  const kept = await Promise.all([
    tx.document.aggregate({ _sum: { sizeBytes: true } }),
    tx.billFile.aggregate({ _sum: { sizeBytes: true } }),
    tx.receipt.aggregate({ _sum: { sizeBytes: true } }),
  ]);
  if (kept.reduce((sum, k) => sum + Number(k._sum.sizeBytes ?? 0), bytes) > MAX_COMPANY_DOCUMENT_BYTES) {
    throw new Refused(`This company's files have reached 2 GB. Email ${BRAND.support} and we'll make room.`);
  }
  // Amplify's free database stops, for every company, at 1 GB: files, which
  // are what grows, stop short of it so the books go on (docs/amplify.md).
  if (onAmplify()) {
    const [{ size }] = await tx.$queryRaw<Array<{ size: bigint }>>`SELECT pg_database_size(current_database()) AS size`;
    if (Number(size) + bytes > AMPLIFY_FILES_STOP_AT) {
      console.error(`[documents] the database is at ${size} bytes: files are refused until there is room.`);
      throw new Refused(`${BRAND.name} has no room for more files right now. Email ${BRAND.support} and we'll make some.`);
    }
  }
}

/**
 * Locks the transaction a file is going onto, and refuses one nobody can see
 * a file on: not this workspace's, removed, or a transfer's hidden half.
 */
export async function lockToAttach(tx: TenantDb, transactionId: string): Promise<void> {
  // The row first, as every edit takes it: a delete of a hand-added
  // transaction counts its files and then deletes it, and a file attached
  // in between went with it by the cascade (R-L46). Now one waits for
  // the other.
  await lockForEdit(tx, { transactionIds: [transactionId] });
  const txn = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: { isIgnored: true, transferPairId: true, journalEntryId: true },
  });
  if (!txn || txn.isIgnored) throw new Refused("Transaction not found.");
  if (txn.transferPairId && !txn.journalEntryId) {
    throw new Refused("That's the hidden half of a matched transfer — attach it to the transfer you can see.");
  }
}

/**
 * Attaches a file to a transaction. Refused when the file is empty, over
 * 10 MB, or not a PDF/PNG/JPEG/WebP; when the transaction isn't this
 * workspace's (lib/db.ts finds none); and for a transfer's hidden
 * mirror half. Allowed in a closed period: adding the support for a filed
 * number changes no number.
 */
export async function attachDocument(
  db: WorkspaceDb,
  input: { transactionId: string; filename: string; bytes: Uint8Array; uploadedByUserId: string | null }
): Promise<{ ok: true; document: DocumentSummary } | { ok: false; error: string }> {
  const { bytes } = input;
  try {
    const { filename, contentType } = readUpload(input.filename, bytes);
    const document = await db.$tx(async (tx) => {
      const { transactionId } = input;
      await lockToAttach(tx, transactionId);
      // The same file on the same transaction is the one already there: a
      // retried upload, or an assistant's retried attach_document (S70).
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const same = await tx.document.findFirst({ where: { transactionId, sha256 }, select: DOCUMENT_SUMMARY });
      if (same) return same;
      await makeRoom(tx, db.workspaceId, bytes.byteLength);
      const doc = await tx.document.create({
        data: {
          transactionId,
          filename,
          contentType,
          sizeBytes: bytes.byteLength,
          sha256,
          uploadedByUserId: input.uploadedByUserId,
        },
        select: DOCUMENT_SUMMARY,
      });
      await tx.documentContent.create({
        // The upload's own memory, not a copy of 10 MB (D3-21).
        data: { documentId: doc.id, bytes: bytes as Uint8Array<ArrayBuffer> },
        select: { documentId: true },
      });
      return doc;
    }, { timeout: 30_000 });
    return { ok: true, document };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Moves what people put on one transaction, its files and its notes
 * (lib/notes.ts), onto another, inside the caller's transaction. For when the
 * row they were put on stops being the one on screen: a pending charge that
 * settled under a new id, or the half of a transfer that pairing hides.
 */
export async function moveAttached(tx: TenantDb, fromTransactionId: string, toTransactionId: string): Promise<void> {
  const move = { where: { transactionId: fromTransactionId }, data: { transactionId: toTransactionId } };
  await tx.document.updateMany(move);
  await tx.transactionNote.updateMany(move);
}

/** Transactions someone put a file or a note on. */
export const HAS_ATTACHED = { OR: [{ documents: { some: {} } }, { notes: { some: {} } }] } satisfies Prisma.TransactionWhereInput;

/**
 * One document with its file, for serving it. Null when it isn't this
 * workspace's. The name is shownFilename's: one stored before cleanFilename
 * forced the extension still downloads as its own type (R-M9).
 */
export async function documentFile(
  db: WorkspaceDb,
  id: string
): Promise<(DocumentSummary & { bytes: Uint8Array }) | null> {
  const doc = await db.document.findUnique({
    where: { id },
    select: { ...DOCUMENT_SUMMARY, content: { select: { bytes: true } } },
  });
  if (!doc?.content) return null;
  const { content, ...summary } = doc;
  return { ...summary, filename: shownFilename(summary), bytes: content.bytes };
}

/**
 * Removes a document. Refused in the closed period: the books that were
 * filed keep the paperwork they were filed with.
 */
export async function removeDocument(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const doc = await tx.document.findUnique({
        where: { id },
        select: { id: true, transaction: { select: { date: true } } },
      });
      if (!doc) throw new Refused("Document not found — it may have been removed already.");
      const locked = await lockError(tx, doc.transaction.date);
      if (locked) throw new Refused(locked);
      // DocumentContent goes with it (ON DELETE CASCADE).
      await tx.document.delete({ where: { id: doc.id }, select: { id: true } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** `filename` as a Content-Disposition header, safe for any characters in it. */
export function contentDisposition(filename: string, disposition: "inline" | "attachment" = "inline"): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
