// Receipts waiting for their transaction: what is kept, which transactions
// are suggested, and that attaching one makes it an ordinary attached file.
// docs/receipts.md.
//
//   pnpm run verify:receipts
//
// The ranking is pure and runs in CI's `check`. The rest needs a local
// database (CI's db-check has one); companies are deleted afterwards.
import { local } from "./kit";
import { readUpload } from "@/lib/documents";
import { rankMatches } from "@/lib/receipts";
import { account, ago, bankRow, checker, on } from "./documentsKit";

const { counts, check, refused } = checker();
const bytes = (...parts: Array<string | number[]>) => Buffer.concat(parts.map((p) => Buffer.from(p as string)));
/** A JPEG as far as anything here looks: its first bytes, then something of its own. */
const photo = (says: string) => new Uint8Array(bytes([0xff, 0xd8, 0xff, 0xe0], says));
const why = (f: () => unknown) => {
  try {
    f();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

function pure() {
  console.log("\n— what is taken —");
  const heic = (brand: string) => new Uint8Array(bytes([0, 0, 0, 24], `ftyp${brand}`, [0, 0, 0, 0]));
  check("an iPhone's HEIC is refused in words that say what to do", ["heic", "heix", "mif1"].every((b) => /HEIC format.*Save it as a JPEG/.test(why(() => readUpload("IMG_1.HEIC", heic(b))))));
  check("…whatever it is called", /HEIC/.test(why(() => readUpload("receipt.jpg", heic("heic")))));
  check("a video is not a photo", /Attach a PDF, PNG, JPEG or WebP/.test(why(() => readUpload("clip.jpg", heic("isom")))));
  check("a JPEG is", readUpload("image.jpeg", photo("x")).contentType === "image/jpeg");

  console.log("\n— which transaction —");
  const day = (d: number) => on(2026, 3, d);
  const row = (id: string, d: number, amountCents: number, files = 0, source = "CSV") => ({ id, date: day(d), description: id, source, amountCents, files });
  const order = (rows: ReturnType<typeof row>[], says: { amountCents: number | null; date: Date | null }) => rankMatches(rows, says).map((m) => `${m.id}${m.why ? `:${m.why}` : ""}`).join(" ");
  const says = { amountCents: 42_10, date: day(10) };
  check(
    "the same amount nearest the day, then one with a tip on it, then the rest",
    order([row("later", 25, -42_10), row("tipped", 10, -50_00), row("near", 12, -42_10), row("nearer", 11, -42_10), row("other", 10, -9_00)], says) === "nearer:same near:same tipped:tip other later",
    order([row("later", 25, -42_10), row("tipped", 10, -50_00), row("near", 12, -42_10), row("nearer", 11, -42_10), row("other", 10, -9_00)], says)
  );
  check("one with a file already comes after one without", order([row("has", 10, -42_10, 1), row("free", 14, -42_10)], says) === "free:same has:same");
  check("three days before to ten days after, and no more", order([row("a", 7, -42_10), row("b", 20, -42_10), row("c", 6, -42_10), row("d", 21, -42_10)], says) === "a:same b:same c d");
  check("a tip is up to 30% more, and never less", order([row("30", 10, -54_73), row("more", 10, -54_74), row("less", 10, -42_09)], says) === "30:tip more less");
  check("money in has no tip on it, and a refund's receipt matches a refund", order([row("in", 10, 50_00), row("refund", 10, 42_10)], says) === "refund:same in");
  const card = rankMatches([row("brex", 10, 50_00, 0, "BREX_CARD")], says)[0];
  check("a Brex card's purchase is money out, though it is stored above zero", card.why === "tip" && card.cents === -50_00, card);
  check("with no date, the same amount on any day", order([row("old", 1, -42_10), row("no", 2, -1_00)], { amountCents: 42_10, date: null }) === "old:same no");
  check("with no amount, the nearest day first", order([row("far", 14, -5_00), row("near", 9, -7_00)], { amountCents: null, date: day(10) }) === "near far");
}

const SLUGS = ["zz-receipts-a", "zz-receipts-b"];
const OWNER = "zz-receipts-verify@example.invalid";

async function withDatabase() {
  if (!local()) return console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:receipts");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const R = await import("@/lib/receipts");
  const { documentFile, attachDocument } = await import("@/lib/documents");
  const { closeBooks } = await import("@/lib/lock");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await clean();
  try {
    const [a, b] = [await createWorkspace({ slug: SLUGS[0], name: "Alder & Co", ownerEmail: OWNER }), await createWorkspace({ slug: SLUGS[1], name: "Birch Ltd", ownerEmail: OWNER })];
    const [db, other] = [workspaceDb(a.id), workspaceDb(b.id)];
    const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const meals = await account(db, "6900");
    const spent = (daysAgo: number, cents: number, what: string) => bankRow(db, bank.id, ago(daysAgo), -cents, [[meals.id, cents]], what);
    const keep = (says: string, to = db) => R.keepReceipt(to, { filename: "image.jpg", bytes: photo(says), uploadedByUserId: "u_phone" });
    const kept = async (says: string) => {
      const r = await keep(says);
      if (!r.ok) throw new Error(r.error);
      return r.id;
    };
    const found = async (says: { amountCents: number | null; date: Date | null }, search?: string) => (await R.matchesFor(db, says, search)).map((m) => `${m.description}${m.why ? `:${m.why}` : ""}`).join(", ");

    console.log("\n— kept —");
    const sent = await Promise.all([keep("lunch"), keep("lunch")]);
    check("a photo sent twice at once is one receipt", sent.every((r) => r.ok) && new Set(sent.map((r) => r.ok && r.id)).size === 1 && sent.filter((r) => r.ok && r.isNew).length === 1 && (await db.receipt.count()) === 1, sent);
    const lunch = await kept("lunch");
    refused("not a photo or a PDF", await R.keepReceipt(db, { filename: "x.jpg", bytes: Buffer.from("<svg>"), uploadedByUserId: null }), /Attach a PDF/);
    refused("nor one over 10 MB", await R.keepReceipt(db, { filename: "x.jpg", bytes: new Uint8Array(10 * 1024 * 1024 + 1), uploadedByUserId: null }), /over 10 MB/);
    check("its file is as it was sent", Buffer.from((await R.receiptFile(db, lunch))!.bytes).equals(Buffer.from(photo("lunch"))));
    check("it waits with nothing said about it", (await R.listReceipts(db, { skip: 0, take: 50 })).rows.map((r) => `${r.amountCents} ${r.date} ${r.likely}`).join() === "null null false");
    refused("an amount of nothing", await R.describeReceipt(db, lunch, { amountCents: 0, date: null }), /above zero/);
    check("what it says is typed in", (await R.describeReceipt(db, lunch, { amountCents: 42_10, date: ago(5) })).ok);
    check("nothing from the bank yet", !(await R.listReceipts(db, { skip: 0, take: 50 })).rows[0].likely && (await found({ amountCents: 42_10, date: ago(5) })) === "");

    console.log("\n— the charge arrives —");
    const charge = await spent(3, 42_10, "CORNER DELI");
    await spent(4, 50_00, "CORNER DELI TIPPED");
    const longAgo = await spent(200, 42_10, "SAME PRICE LONG AGO");
    await spent(3, 900_00, "RENT");
    check("the list says there is a likely one", (await R.listReceipts(db, { skip: 0, take: 50 })).rows[0].likely);
    check("it is first, then the tipped one, then the same amount long ago", (await found({ amountCents: 42_10, date: ago(5) })) === "CORNER DELI:same, CORNER DELI TIPPED:tip, SAME PRICE LONG AGO", await found({ amountCents: 42_10, date: ago(5) }));
    check("by the date alone: what was near it", (await found({ amountCents: null, date: ago(5) })) === "CORNER DELI TIPPED, RENT, CORNER DELI", await found({ amountCents: null, date: ago(5) }));
    check("found by name, or by amount", (await found({ amountCents: 42_10, date: ago(5) }, "rent")) === "RENT" && (await found({ amountCents: null, date: null }, "900")) === "RENT");
    check("a % is a percent sign, not anything", (await found({ amountCents: null, date: null }, "%")) === "");

    console.log("\n— another company —");
    check(
      "can't see it, describe it, delete it, or find its transactions",
      (await R.readReceipt(other, lunch)) === null && (await R.receiptFile(other, lunch)) === null && !(await R.describeReceipt(other, lunch, { amountCents: 1, date: null })).ok &&
        !(await R.removeReceipt(other, lunch)).ok && (await R.matchesFor(other, { amountCents: 42_10, date: ago(5) })).length === 0 && (await R.listReceipts(other, { skip: 0, take: 50 })).total === 0
    );
    const theirs = await keep("lunch", other);
    check("the same photo there is its own", theirs.ok && theirs.id !== lunch && theirs.isNew);
    refused("their receipt on our transaction", await R.attachReceipt(db, { receiptId: theirs.ok ? theirs.id : "", transactionId: charge }), /isn't waiting/);
    refused("our receipt on a transaction they can't see", await R.attachReceipt(other, { receiptId: lunch, transactionId: charge }), /Transaction not found/);

    console.log("\n— attached —");
    const both = await Promise.all([R.attachReceipt(db, { receiptId: lunch, transactionId: charge }), R.attachReceipt(db, { receiptId: lunch, transactionId: longAgo })]);
    check("pressed on two transactions at once, it goes on one", both.filter((r) => r.ok).length === 1 && both.some((r) => !r.ok && /isn't waiting/.test(r.error)), both);
    const doc = both.find((r) => r.ok);
    const file = doc?.ok ? await documentFile(db, doc.document.id) : null;
    check("it is a file like any other, the same bytes, by who took it", !!file && Buffer.from(file.bytes).equals(Buffer.from(photo("lunch"))) && file.contentType === "image/jpeg" && (await db.document.findFirstOrThrow({ select: { uploadedByUserId: true } })).uploadedByUserId === "u_phone");
    check("and waits no more", (await R.readReceipt(db, lunch)) === null && (await db.receipt.count()) === 0);
    const on1 = doc?.ok ? doc.document.transactionId : "";
    const again = await R.attachReceipt(db, { receiptId: await kept("lunch"), transactionId: on1 });
    check("the same photo again on the same transaction is the file already there", again.ok && doc?.ok === true && again.document.id === doc.document.id && (await db.document.count()) === 1 && (await db.receipt.count()) === 0, again);

    console.log("\n— the rules of any attached file —");
    const spare = await kept("spare");
    const t = async (data: object) => (await db.transaction.create({ data: { source: "CSV", externalId: `zz-${Math.random()}`, date: ago(1), description: "HIDDEN", amountCents: -1_00, rawPayload: "{}", ...data }, select: { id: true } })).id;
    refused("not on a removed row", await R.attachReceipt(db, { receiptId: spare, transactionId: await t({ isIgnored: true }) }), /Transaction not found/);
    refused("nor a transfer's hidden half", await R.attachReceipt(db, { receiptId: spare, transactionId: await t({ transferPairId: "pair" }) }), /hidden half/);
    check("neither is ever suggested", !/HIDDEN/.test(await found({ amountCents: 1_00, date: ago(1) })) && !/HIDDEN/.test(await found({ amountCents: null, date: null }, "hidden")));
    const locked = await closeBooks(db, ago(2));
    check("and a closed month takes its paperwork", locked.ok && (await R.attachReceipt(db, { receiptId: spare, transactionId: charge })).ok, locked);
    const unwanted = await kept("a mistake");
    check("one can be deleted", (await R.removeReceipt(db, unwanted)).ok && (await db.receipt.count()) === 0);
    refused("once", await R.removeReceipt(db, unwanted), /isn't waiting/);

    console.log("\n— the company's 2 GB —");
    const big = await kept("big");
    // No one file is over 10 MB (the table's own check), so the 2 GB is made of many: 204 at the limit and this one a byte short of it.
    const { id: _id, sha256, ...row } = await db.receipt.findUniqueOrThrow({ where: { id: big } });
    const TEN_MB = 10 * 1024 * 1024;
    await db.receipt.update({ where: { id: big }, data: { sizeBytes: TEN_MB - 1 }, select: { id: true } });
    await db.receipt.createMany({ data: Array.from({ length: 204 }, (_, n) => ({ ...row, sizeBytes: TEN_MB, sha256: `${sha256.slice(0, 56)}${String(n).padStart(8, "0")}` })) });
    refused("counts what is waiting, for another receipt", await keep("one more"), /2 GB/);
    refused("…and for a file on a transaction", await attachDocument(db, { transactionId: charge, filename: "a.jpg", bytes: photo("one more"), uploadedByUserId: null }), /2 GB/);

    await deleteWorkspace(a.id);
    check("deleting the company takes its receipts, and no other's", (await db.receipt.count()) === 0 && (await other.receipt.count()) === 1);
  } finally {
    await clean();
    await systemDb.$disconnect();
  }
}

pure();
withDatabase()
  .catch((e) => {
    counts.fail++;
    console.error(e);
  })
  .finally(() => {
    console.log(`\n${counts.pass} passed, ${counts.fail} failed\n`);
    process.exit(counts.fail ? 1 : 0);
  });
