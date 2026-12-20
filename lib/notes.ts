import type { Actor } from "@/lib/activity";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { lockForEdit } from "@/lib/journal";
import { Refused, fail } from "@/lib/result";
import type { Role } from "@/lib/roles";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";

// Notes on a transaction: what an accountant asks and an owner answers, on the
// row it is about. docs/bookkeeping.md → "Notes". The app's actions and the MCP
// tools both come through here.
//
// A note changes no figure, so a closed period takes them like any other.
// Nothing but Frac's own pages and the notes tools shows one: not a report, an
// export, or the AI (docs/ai.md → "What is sent").

/** A note's longest text. In the database as a check too. */
export const MAX_NOTE = 2000;
const MAX_NOTES_PER_TRANSACTION = 200;

export const NOTE_SELECT = { id: true, body: true, userId: true, who: true, via: true, client: true, createdAt: true } as const;

/** Oldest first, as a conversation reads. */
export const NOTE_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];

export type Note = {
  id: string;
  body: string;
  userId: string | null;
  who: string;
  via: string;
  client: string | null;
  createdAt: Date;
};

/** An author may delete their own note, and an owner anyone's: what a viewer once wrote as a member included. */
export function mayDeleteNote(note: { userId: string | null }, by: { userId: string; role: Role }): boolean {
  if (by.role === "VIEWER") return false;
  return by.role === "OWNER" || note.userId === by.userId;
}

/**
 * The text as it is kept: line breaks and tabs stay, other control characters
 * go, and so do the marks that reorder text, which can make a line read as
 * something nobody typed.
 */
function cleanNote(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
}

export async function addNote(
  db: WorkspaceDb,
  input: { transactionId: string; text: string; by: Actor }
): Promise<{ ok: true; note: Note } | { ok: false; error: string }> {
  const { transactionId, by } = input;
  const body = cleanNote(input.text);
  try {
    if (!body) throw new Refused("Write something first.");
    // As Postgres counts it, by character: an emoji is two in JavaScript.
    if (Array.from(body).length > MAX_NOTE) throw new Refused(`A note can be ${MAX_NOTE.toLocaleString("en-US")} characters at most. Split it in two.`);
    const note = await db.$tx(async (tx) => {
      // The row first, as every edit takes it: a merge moves a row's notes and
      // then deletes it, and one written in between went with it.
      await lockForEdit(tx, { transactionIds: [transactionId] });
      const found = await tx.transaction.findFirst({
        where: { AND: [{ id: transactionId }, VISIBLE_TRANSACTIONS] },
        select: { id: true, _count: { select: { notes: true } } },
      });
      if (!found) throw new Refused("Transaction not found.");
      if (found._count.notes >= MAX_NOTES_PER_TRANSACTION) {
        throw new Refused(`This transaction has ${MAX_NOTES_PER_TRANSACTION} notes, which is the most it can.`);
      }
      return tx.transactionNote.create({
        data: { transactionId, body, userId: by.userId, who: by.who.slice(0, 200), via: by.via, client: by.client?.slice(0, 100) ?? null },
        select: NOTE_SELECT,
      });
    });
    return { ok: true, note };
  } catch (e) {
    return fail(e);
  }
}

/** Deletes a note, for whoever mayDeleteNote lets. Gives back the transaction it was on. */
export async function deleteNote(
  db: WorkspaceDb,
  noteId: string,
  by: { userId: string; role: Role }
): Promise<{ ok: true; transactionId: string } | { ok: false; error: string }> {
  try {
    const note = await db.transactionNote.findUnique({ where: { id: noteId }, select: { userId: true, transactionId: true } });
    if (!note) throw new Refused("That note is already gone.");
    if (!mayDeleteNote(note, by)) throw new Refused("Only the person who wrote a note, or an owner, can delete it.");
    await db.transactionNote.deleteMany({ where: { id: noteId } });
    return { ok: true, transactionId: note.transactionId };
  } catch (e) {
    return fail(e);
  }
}

/** A transaction's whole thread, or null when it isn't one these books list. */
export async function notesOn(db: TenantDb, transactionId: string): Promise<Note[] | null> {
  const t = await db.transaction.findFirst({
    where: { AND: [{ id: transactionId }, VISIBLE_TRANSACTIONS] },
    select: { notes: { select: NOTE_SELECT, orderBy: NOTE_ORDER } },
  });
  return t?.notes ?? null;
}
