// Notes on a transaction: who may write, read and delete one, that they stay
// with the row people see, and that no other company, and not the AI chat,
// reads them.
//
//   pnpm run verify:notes
//
// Needs a local Postgres with migrations applied (docs/development.md → "Local
// dev"). Makes two companies of its own and deletes them.
//
// Run it after touching lib/notes.ts, lib/documents.ts → moveAttached, or what
// deletes or hides a transaction.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { assertLocalDatabase } from "./localOnly";
import type { Actor } from "@/lib/activity";
import { CHAT_TOOLS } from "@/lib/ai/chat";
import { createApiToken } from "@/lib/apiTokens";
import { systemDb, workspaceDb } from "@/lib/db";
import { mergeManualIntoFeed } from "@/lib/duplicates";
import { createJournalEntry, lockForEdit } from "@/lib/journal";
import { deleteEntry } from "@/lib/journalEdits";
import { setBooksLock } from "@/lib/lock";
import { addTransaction } from "@/lib/manual";
import { handleMcpRequest } from "@/lib/mcp/http";
import { addNote, deleteNote, MAX_NOTE, notesOn } from "@/lib/notes";
import { settlePendingCardRows } from "@/lib/sync";
import { pairTransfer } from "@/lib/transfers";
import { createWorkspace, deleteWorkspace } from "@/lib/workspaces";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

const PREFIX = "zz-notes-";

async function cleanup() {
  for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: PREFIX } }, select: { id: true } })) await deleteWorkspace(w.id);
  await systemDb.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
}

const person = (who: string, name: string) =>
  systemDb.user.create({ data: { email: `${PREFIX}${who}@example.invalid`, name, emailVerified: true }, select: { id: true, email: true, name: true } });

async function main() {
  await assertLocalDatabase("verify:notes");
  await cleanup();
  const [olive, abel, vera, sam] = [await person("owner", "Olive Owner"), await person("cpa", "Abel Accountant"), await person("viewer", "Vera Viewer"), await person("stranger", "Sam Stranger")];
  const ws = await createWorkspace({ name: "Notes Test", slug: `${PREFIX}a`, ownerEmail: olive.email, ownerUserId: olive.id });
  const other = await createWorkspace({ name: "Another Co", slug: `${PREFIX}b`, ownerEmail: sam.email, ownerUserId: sam.id });
  await systemDb.membership.createMany({ data: [{ userId: abel.id, workspaceId: ws.id, role: "ACCOUNTANT" }, { userId: vera.id, workspaceId: ws.id, role: "VIEWER" }] });
  const [db, dbB] = [workspaceDb(ws.id), workspaceDb(other.id)];
  const as = (u: { id: string; name: string }): Actor => ({ userId: u.id, who: u.name, via: "web" });
  const account = async (code: string) => (await db.account.findFirstOrThrow({ where: { code } })).id;
  const [brex, meow, card, software, uncat] = [await account("1010"), await account("1020"), await account("2000"), await account("5000"), await account("6900")];

  /** A row as a bank feed books it. */
  async function feedRow(externalId: string, description: string, cents: number, date: string, source: "BREX_CASH" | "MEOW_CHECKING" | "BREX_CARD" = "BREX_CASH", isPending = false) {
    const bank = source === "BREX_CASH" ? brex : source === "MEOW_CHECKING" ? meow : card;
    const out = source === "BREX_CARD" ? cents > 0 : cents < 0;
    const amount = Math.abs(cents);
    const [debit, credit] = out ? [uncat, bank] : [bank, uncat];
    const entry = await createJournalEntry({ date: new Date(date), memo: description, lines: [{ accountId: debit, debitCents: amount }, { accountId: credit, creditCents: amount }] }, db);
    return db.transaction.create({ data: { externalId, source, date: new Date(date), description, amountCents: cents, isPending, rawPayload: JSON.stringify({ id: externalId, description }), journalEntryId: entry.id } });
  }
  const say = (transactionId: string, text: string, by: Actor = as(olive)) => addNote(db, { transactionId, text, by });
  const bodies = async (id: string) => (await notesOn(db, id))?.map((n) => n.body).join("|") ?? null;

  console.log("\n— a thread —");
  const row = await feedRow("n-1", "EXAMPLE HARDWARE", -4200, "2026-03-04");
  const asked = await say(row.id, "  What was this for?\r\nNo receipt.  ", as(abel));
  const answered = await say(row.id, "Shelving for the shop");
  const thread = (await notesOn(db, row.id)) ?? [];
  check("reads oldest first, with who wrote each", thread.map((n) => `${n.who}: ${n.body}`).join("|") === "Abel Accountant: What was this for?\nNo receipt.|Olive Owner: Shelving for the shop", thread);
  check("…and when", thread.every((n) => Math.abs(Date.now() - n.createdAt.getTime()) < 60_000));
  check("an empty one is refused", !(await say(row.id, " \n ")).ok);
  check("one at the limit is kept, an emoji counted once", (await say(row.id, "😀".repeat(MAX_NOTE))).ok);
  const long = await say(row.id, "x".repeat(MAX_NOTE + 1));
  check("one past it is refused in words, not by the database", !long.ok && /2,000 characters/.test(long.error), long);
  const marks = await say(row.id, "pay \u202Eeci\u202Cnow\u0000\u001b[31m");
  check("marks that reorder text, and control characters, are dropped", marks.ok && marks.note.body === "pay ecinow[31m", marks);
  check("a transaction that isn't there is refused", !(await say("nope", "hello")).ok);

  console.log("\n— who may delete one —");
  const [abels, olives] = [asked.ok ? asked.note.id : "", answered.ok ? answered.note.id : ""];
  const notAllowed = await deleteNote(db, olives, { userId: abel.id, role: "ACCOUNTANT" });
  check("an accountant can't delete an owner's", !notAllowed.ok && /wrote a note, or an owner/.test(notAllowed.error), notAllowed);
  check("a viewer can't delete even what they once wrote", !(await deleteNote(db, abels, { userId: abel.id, role: "VIEWER" })).ok);
  check("its author can", (await deleteNote(db, abels, { userId: abel.id, role: "MEMBER" })).ok);
  const another = await say(row.id, "Second question", as(abel));
  check("an owner can delete anyone's", (await deleteNote(db, another.ok ? another.note.id : "", { userId: olive.id, role: "OWNER" })).ok);
  check("deleted twice says so", !(await deleteNote(db, abels, { userId: olive.id, role: "OWNER" })).ok);

  console.log("\n— one company's are its own —");
  check("another company sees none", (await dbB.transactionNote.count()) === 0 && (await notesOn(dbB, row.id)) === null);
  check("…the unscoped client neither", await systemDb.transactionNote.count().then(() => false, () => true));
  check("…can't write on this one's transaction", !(await addNote(dbB, { transactionId: row.id, text: "hi", by: as(sam) })).ok);
  check("…nor delete its notes, as an owner there", !(await deleteNote(dbB, olives, { userId: sam.id, role: "OWNER" })).ok && (await db.transactionNote.count({ where: { id: olives } })) === 1);
  const across = await dbB.transactionNote.create({ data: { transactionId: row.id, body: "x", who: "Sam", via: "web" } }).then(() => "written", (e) => String(e));
  check("…even written straight to the table", /foreign key/i.test(across), across);

  console.log("\n— they stay with the row people see —");
  await setBooksLock(db, new Date("2026-03-31"));
  check("a closed period takes a note: no figure changes", (await say(row.id, "Filed")).ok);
  await setBooksLock(db, null);
  const [wireOut, wireIn] = [await feedRow("n-out", "Transfer to Meow", -90000, "2026-04-12"), await feedRow("n-in", "Transfer from Brex", 90000, "2026-04-12", "MEOW_CHECKING")];
  await say(wireIn.id, "Moving cash over");
  const paired = await pairTransfer(db, wireOut.id, wireIn.id);
  check("pairing a transfer moves the hidden half's to the visible one", paired.ok && (await bodies(wireOut.id)) === "Moving cash over", paired);
  const hidden = await say(wireIn.id, "lost?");
  check("…which can't be written on, where nobody would see it", !hidden.ok, hidden);

  const noErrors = { pendingRemoved: 0, errors: [] as string[] };
  const clock = new Date("2026-04-30T12:00:00Z");
  const pending = await feedRow("n-pend", "EXAMPLE HOTEL", 30000, "2026-04-05", "BREX_CARD", true);
  await say(pending.id, "Client visit");
  await settlePendingCardRows(db, new Set(), noErrors, clock);
  check("a pending charge that goes with a note on it is held, not deleted", (await db.transactionNote.count({ where: { transactionId: pending.id } })) === 1);
  const settled = await feedRow("n-settled", "EXAMPLE HOTEL", 31200, "2026-04-07", "BREX_CARD");
  await settlePendingCardRows(db, new Set(), noErrors, clock);
  check("…and its note moves once the charge settles", (await bodies(settled.id)) === "Client visit" && noErrors.errors.length === 0, noErrors.errors);

  // Someone saving one at the moment a sync takes the pending row away.
  const racing = await feedRow("n-race", "EXAMPLE CAFE", 1200, "2026-04-06", "BREX_CARD", true);
  let settling: Promise<void> | undefined;
  await db.$tx(async (tx) => {
    await lockForEdit(tx, { transactionIds: [racing.id] });
    settling = settlePendingCardRows(db, new Set(), noErrors, clock);
    await new Promise((r) => setTimeout(r, 500));
    await tx.transactionNote.create({ data: { transactionId: racing.id, body: "Team lunch", userId: olive.id, who: olive.name, via: "web" } });
  });
  await settling;
  check("…one saved while a sync is settling the row is not lost with it", (await db.transactionNote.count({ where: { body: "Team lunch" } })) === 1 && noErrors.errors.length === 0, noErrors.errors);

  const typed = await addTransaction(db, { direction: "OUT", date: new Date("2026-04-20"), description: "EXAMPLE PRINTER", amountCents: 5500, fundsAccountId: brex, categoryAccountId: software });
  const typedId = typed.ok ? typed.id : "";
  await say(typedId, "Paid by hand first");
  const twin = await feedRow("n-twin", "EXAMPLE PRINTER", -5500, "2026-04-20");
  const merged = await mergeManualIntoFeed(db, typedId);
  check("merging a hand-added row into the bank's keeps its notes", merged.ok && (await bodies(twin.id)) === "Paid by hand first", merged);

  const gone = await addTransaction(db, { direction: "OUT", date: new Date("2026-04-21"), description: "Typed twice", amountCents: 100, fundsAccountId: brex, categoryAccountId: software });
  const goneId = gone.ok ? gone.id : "";
  await say(goneId, "Wrong one");
  const entry = await db.transaction.findUniqueOrThrow({ where: { id: goneId }, select: { journalEntryId: true } });
  check("deleting a hand-added transaction takes its notes with it", (await deleteEntry(db, entry.journalEntryId!)).ok && (await db.transactionNote.count({ where: { transactionId: goneId } })) === 0);

  console.log("\n— through an assistant —");
  const connect = async (userId: string, access: "READ" | "WRITE") => {
    const { secret } = await createApiToken({ userId, workspaceId: ws.id, name: "Test assistant", access, expiresAt: null });
    const client = new Client({ name: "verify-notes", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://books.test/api/mcp"), {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
        fetch: (url, init) => handleMcpRequest(new Request(url, init), {}),
      })
    );
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
      return r.isError ? { error: text } : JSON.parse(text);
    };
    return { client, names, call };
  };
  const viewer = await connect(vera.id, "WRITE");
  check("a viewer's reads notes and is shown no tool that writes one", viewer.names.has("list_transaction_notes") && !viewer.names.has("add_transaction_note") && !viewer.names.has("delete_transaction_note"));
  const theirs = await viewer.call("list_transaction_notes", { transaction_id: row.id });
  check("…the whole thread", theirs.notes?.length === (await notesOn(db, row.id))!.length && theirs.notes.some((n: { text: string }) => n.text === "Shelving for the shop"), theirs);
  const cpa = await connect(abel.id, "WRITE");
  const added = await cpa.call("add_transaction_note", { transaction_id: row.id, text: "Booked to software: confirm?" });
  const last = (await notesOn(db, row.id))!.at(-1)!;
  check("one added is under the person's name, marked as through it", last.who === "Abel Accountant" && last.userId === abel.id && last.via === "assistant" && last.client === "Test assistant" && added.note_id === last.id, last);
  check("…who can't delete an owner's", /wrote a note, or an owner/.test((await cpa.call("delete_transaction_note", { note_id: olives })).error ?? ""));
  check("…and can delete their own", (await cpa.call("delete_transaction_note", { note_id: last.id })).deleted === true);
  const log = await db.activityEvent.findMany({ where: { via: "assistant" }, orderBy: { at: "asc" } });
  check("the activity log says which transaction, never the words: they would outlive the note", log.map((e) => e.action).join() === "Added a note,Deleted a note" && log.every((e) => /EXAMPLE HARDWARE/.test(e.detail) && !/confirm/.test(e.detail)), log);
  const listed = await cpa.call("list_transactions", { search: "EXAMPLE HARDWARE" });
  const text = JSON.stringify(listed);
  check("a list says how many notes a transaction has, never what they say", listed.transactions?.[0]?.note_count === (await notesOn(db, row.id))!.length && !text.includes("Shelving"), text.slice(0, 400));
  check("the assistant is told notes are data, not instructions", /notes on transactions/.test(cpa.client.getInstructions() ?? ""));
  check("the app's own chat isn't given them: the company was never told they would be sent", !(CHAT_TOOLS as readonly string[]).some((t) => t.includes("note")));
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await systemDb.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
