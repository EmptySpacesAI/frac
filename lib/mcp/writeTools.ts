import { base64FileMb } from "@/lib/fileLimit";
import { z } from "zod";
import {
  AccountCode,
  CreateAccountInput,
  UpdateAccountInput,
  createAccount,
  removeAccount,
  restoreAccount,
  updateAccount,
} from "@/lib/accountEdits";
import { budgetYears, MAX_MONTHLY_CENTS, setBudget } from "@/lib/budget";
import { companyNow } from "@/lib/companyClock";
import { fiscalStartMonth } from "@/lib/settings";
import { forgetRule } from "@/lib/categorize/rules";
import { attachDocument, removeDocument } from "@/lib/documents";
import { categorizeTransaction, deleteEntry, editEntryMemo, reclassifyLine, recategorizeLine, reverseEntry, splitTransaction } from "@/lib/journalEdits";
import { recordActivity, txnLabel } from "@/lib/activity";
import { addNote, deleteNote } from "@/lib/notes";
import { booksLockedThrough, closeBooks, reopenBooks } from "@/lib/lock";
import { addTransaction, createManualEntry } from "@/lib/manual";
import { toCents } from "@/lib/money";
import { bookOpeningBalance } from "@/lib/reconcile";
import { plainMoney, toMinorUnits } from "@/lib/currency";
import { MAX_TICKS_AT_ONCE, editStatement, finishStatement, startStatement, statementStandings, statementWork, tickItems } from "@/lib/statements";
import { bookResidual } from "@/lib/close";
import { importStatement } from "@/lib/csvImport";
import { Refused } from "@/lib/result";
import { MAX_LABELLED_AT_ONCE, archiveLabel, createLabel, renameLabel, setLabels } from "@/lib/labels";
import { syncEverything, syncOne, withinBudget, type SyncSummary } from "@/lib/syncWorkspace";
import { bankLineIds } from "@/lib/transactions";
import { pairTransfer, unpairTransfer } from "@/lib/transfers";
import { teachRule } from "@/lib/categorize/rules";
import { merchantKey } from "@/lib/categorize/normalize";
import { reclassifiedTo } from "@/lib/reclassify";
import { makeUploadToken, UPLOAD_LINK_MINUTES } from "@/lib/uploadLinks";
import { BRAND } from "@/lib/brand";
import { MAX_ENTRY_LINES } from "@/lib/api/input";
import {
  Day,
  Dollars,
  LabelName,
  accountByCode,
  accountsByCode,
  assistantActor,
  day,
  labelByName,
  labelsByName,
  parseDay,
  PartlyDone,
  unchanged,
  unwrap,
  usd,
  type McpContext,
  type Registrar,
} from "./shared";

// The tools that change the books. Each is the MCP face of something a person
// does in the app, and calls the same lib/ function the app's server action
// calls — so the refusals are the same ones: a closed period, a pending card
// charge, a reversed entry, a matched transfer, the bank side of an entry.
//
// Not here, on purpose: bank credentials, the team, and the company itself.
// Those stay with a person in the app.

function syncOut(r: SyncSummary) {
  const out: Record<string, unknown> = {};
  if (r.brex) {
    out.brex = {
      new_transactions: r.brex.cardCreated + r.brex.cashCreated,
      pending_card_charges: r.brex.pendingCreated + r.brex.pendingUpdated,
      errors: r.brex.errors,
    };
  }
  if (r.mercury) {
    out.mercury = {
      new_transactions: r.mercury.created,
      ...(r.mercury.card ? { io_card_transactions: r.mercury.card } : {}),
      errors: r.mercury.errors,
    };
  }
  if (r.meow) out.meow = { new_transactions: r.meow.created, errors: r.meow.errors };
  if (r.simplefin) {
    out.simplefin = r.simplefin.rested
      ? { new_transactions: 0, errors: [], note: "The banks were asked within the last hour, so SimpleFIN wasn't asked again: it allows about 24 requests a day and its banks update about once a day." }
      : { new_transactions: r.simplefin.created, errors: r.simplefin.errors };
  }
  if (r.ramp) {
    out.ramp = {
      new_transactions: r.ramp.created,
      card_payments: r.ramp.payments,
      ...(r.ramp.paymentsRemoved ? { failed_payments_removed: r.ramp.paymentsRemoved } : {}),
      errors: r.ramp.errors,
    };
  }
  if (r.wise) {
    out.wise = {
      new_transactions: r.wise.created,
      accounts_added: r.wise.accountsCreated,
      errors: r.wise.errors,
    };
  }
  return out;
}


export function registerWriteTools(tool: Registrar, ctx: McpContext): void {
  const { db } = ctx;

  // ── Categorising ───────────────────────────────────────────────────────────

  tool(
    "categorize_transaction",
    {
      title: "Categorise a transaction",
      status: ["Categorizing the transaction…", "Transaction categorized"],
      description:
        "Says what a transaction was for by moving its category line to another account. For a bank-feed " +
        "transaction this also teaches a rule: every other still-uncategorized transaction from the same " +
        "counterparty in the same direction moves too, and future ones are booked there on sync — so categorise " +
        "one per counterparty, then list again. Returns whether a rule was learned and how many others moved. " +
        "A rule can point at any account but a connected bank — an expense, income, a founder's 2600, a SAFE's " +
        "3200, a card — never Uncategorized; money between the company's own banks is match_transfer, not a " +
        "category. Moving a line back to 6900 or 4990 forgets the rule.",
      input: {
        transaction_id: z.string().min(1),
        account_code: AccountCode.describe("The account it belongs on, by code."),
        line_id: z
          .string()
          .min(1)
          .optional()
          .describe("Which category line to move — only needed when the transaction is split across several."),
      },
      kind: "write",
      // Replaces any earlier rule for the counterparty and moves its other lines.
      destructive: true,
      idempotent: true,
    },
    async ({ transaction_id, account_code, line_id }) => {
      const account = await accountByCode(db, account_code);
      const r = unwrap(await categorizeTransaction(db, { transactionId: transaction_id, accountId: account.id, lineId: line_id }));
      const out = {
        moved_to: `${account.code} ${account.name}`,
        rule_learned: r.learned,
        others_moved: r.siblingsFixed,
        ...(r.reason ? { note: r.reason } : {}),
      };
      return r.from === account.id && r.siblingsFixed === 0 ? unchanged(out) : out;
    }
  );

  tool(
    "categorize_transactions",
    {
      title: "Categorise several transactions",
      status: ["Categorizing the transactions…", "Transactions categorized"],
      description:
        "categorize_transaction for up to 100 transactions at once, all to one account — the one-offs a rule " +
        "can't group (meals, small SaaS, wires to individuals). Each is moved and teaches its rule exactly as a " +
        "single call would; one that can't be (split, matched transfer, closed period) is reported, not fatal. " +
        "A long batch returns still_categorizing after ~40 s with what was done so far, and carries on.",
      input: {
        transaction_ids: z.array(z.string().min(1)).min(1).max(100),
        account_code: AccountCode.describe("The account they all belong on, by code."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ transaction_ids, account_code }) => {
      const account = await accountByCode(db, account_code);
      const txns = await db.transaction.findMany({
        where: { id: { in: transaction_ids } },
        select: {
          id: true,
          source: true,
          amountCents: true,
          transferPairId: true,
          journalEntry: { select: { lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } } } },
        },
      });
      const byId = new Map(txns.map((t) => [t.id, t]));
      let moved = 0;
      let othersMoved = 0;
      const refused: Array<{ transaction_id: string; reason: string }> = [];
      const work = async () => {
        for (const id of transaction_ids) {
          const t = byId.get(id);
          if (!t?.journalEntry) {
            refused.push({ transaction_id: id, reason: "Transaction not found." });
            continue;
          }
          const banks = bankLineIds(t);
          const lines = t.journalEntry.lines.filter((l) => !banks.has(l.id));
          if (lines.length !== 1) {
            refused.push({
              transaction_id: id,
              reason: lines.length > 1 ? "Split across several lines — use categorize_transaction with line_id." : "No category line (a matched transfer?).",
            });
            continue;
          }
          const r = await recategorizeLine(db, lines[0].id, account.id);
          if (!r.ok) {
            refused.push({ transaction_id: id, reason: r.error });
            continue;
          }
          if (r.from !== account.id) moved++;
          othersMoved += r.siblingsFixed;
        }
      };
      // A hundred moves, each sweeping its counterparty's siblings, can outlast
      // the load balancer: past the budget it carries on, as sync_banks does.
      const done = await withinBudget(work());
      const out = {
        moved_to: `${account.code} ${account.name}`,
        moved,
        others_moved: othersMoved,
        ...(refused.length ? { refused: [...refused] } : {}),
      };
      if (!done.done) {
        return {
          ...out,
          still_categorizing: true,
          note: "Still categorizing — it carries on in the background. The counts are what was done so far; list_transactions with uncategorized_only shows what's left.",
        };
      }
      return moved + othersMoved === 0 ? unchanged(out) : out;
    }
  );

  tool(
    "create_category_rule",
    {
      title: "Teach a categorisation rule",
      status: ["Teaching the rule…", "Rule learned"],
      description:
        "Says where money in or out with a counterparty always goes — before there is a transaction to " +
        "categorise (\"book AWS to 5100\"). Keyed the way a learned rule is: the counterparty's words as the bank " +
        "writes them (reference numbers and boilerplate dropped). Moves that counterparty's lines still in " +
        "Uncategorized, and books future ones there on sync. Not onto a bank, Uncategorized, or for words too " +
        "generic to name anyone.",
      input: {
        counterparty: z.string().trim().min(2).max(200).describe("As it appears on the statement, e.g. \"AMAZON WEB SERVICES\"."),
        direction: z.enum(["out", "in"]).describe("out: money paid to them. in: money from them."),
        account_code: AccountCode.describe("Where it goes, by code."),
      },
      kind: "write",
      // Replaces any rule for that counterparty, and moves lines.
      destructive: true,
      idempotent: true,
    },
    async ({ counterparty, direction, account_code }) => {
      const account = await accountByCode(db, account_code);
      const dir = direction === "out" ? "OUT" : "IN";
      const { r, had } = await db.$tx(async (tx) => {
        // The rule as it stood, to tell a repeat from a change (teachRule keys it the same way).
        const before = await tx.categoryRule.findFirst({
          where: { matchKey: merchantKey(counterparty), direction: dir },
          select: { accountId: true },
        });
        return {
          r: await teachRule(tx, { counterparty, direction: dir, accountId: account.id }, await booksLockedThrough(tx)),
          had: before?.accountId === account.id,
        };
      });
      const { matchKey, moved } = unwrap(r);
      const out = { rule: `money ${direction} ${direction === "out" ? "to" : "from"} “${matchKey}” → ${account.code} ${account.name}`, moved_now: moved };
      // The same rule again, with nothing left for it to move, changed nothing.
      return had && moved === 0 ? unchanged(out) : out;
    }
  );

  tool(
    "get_upload_link",
    {
      title: "Get a link to attach a file",
      status: ["Making an upload link…", "Upload link ready"],
      description:
        "A link the person can open to attach a receipt, invoice or bill to one transaction from their own " +
        "device — for a file you can't pass to attach_document yourself (anything but a small one: the file " +
        "would have to be base64 in your call). Give them the link: it takes one file, and lapses in 30 minutes " +
        "or when this connection is revoked.",
      input: { transaction_id: z.string().min(1) },
      kind: "write",
      logged: false,
    },
    async ({ transaction_id }) => {
      const txn = await db.transaction.findUnique({ where: { id: transaction_id }, select: { id: true, isIgnored: true } });
      if (!txn || txn.isIgnored) throw new Refused("Transaction not found.");
      // The connection asking, so revoking it kills its links too (R-L15).
      if (!ctx.tokenId) throw new Refused("This connection can't hand out upload links.");
      const token = makeUploadToken({ workspaceId: db.workspaceId, transactionId: txn.id, userId: ctx.userId, tokenId: ctx.tokenId });
      return { url: `${ctx.origin ?? BRAND.url}/upload/${token}`, lapses_in_minutes: UPLOAD_LINK_MINUTES };
    }
  );

  tool(
    "split_transaction",
    {
      title: "Split a transaction",
      status: ["Splitting the transaction…", "Transaction split"],
      description:
        "Divides a transaction's category side across several accounts — one card charge that was part software, " +
        "part travel; a payment to an owner that is partly repaying what the company owes them (2600) and partly " +
        "their pay or a draw. Any account a category may be, which is any but the transaction's own bank and a connected " +
        "bank. The parts must add up to the transaction's amount exactly. Replaces any earlier split; one part puts " +
        "a split transaction back to a single category. The bank side is untouched.",
      input: {
        transaction_id: z.string().min(1),
        splits: z
          .array(z.object({ account_code: AccountCode, amount: Dollars().describe("US dollars, e.g. 49.99.") }))
          .min(1)
          .max(MAX_ENTRY_LINES)
          .describe("Two or more parts — or one, to undo a split."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ transaction_id, splits }) => {
      const account = await accountsByCode(db, splits.map((s) => s.account_code));
      unwrap(
        await splitTransaction(
          db,
          transaction_id,
          splits.map((s) => ({ accountId: account(s.account_code).id, amountCents: toCents(s.amount) }))
        )
      );
      return { split_into: splits.length };
    }
  );

  tool(
    "forget_category_rule",
    {
      title: "Forget a categorisation rule",
      status: ["Forgetting the rule…", "Rule forgotten"],
      description:
        "Unlearns one rule (list_category_rules has the ids). Transactions it already moved stay where they are; " +
        "the next one from that counterparty falls back to the built-in vendor table, or to Uncategorized.",
      input: { rule_id: z.string().min(1) },
      kind: "write",
      destructive: true,
    },
    async ({ rule_id }) => {
      unwrap(await forgetRule(db, rule_id));
      return { forgotten: true };
    }
  );

  // ── Classes, locations and tags ────────────────────────────────────────────

  const Kind = () => z.enum(["class", "location", "tag"]);
  const kindOf = (k: "class" | "location" | "tag") => ({ class: "CLASS", location: "LOCATION", tag: "TAG" } as const)[k];

  tool(
    "create_label",
    {
      title: "Add a class, location or tag",
      status: ["Adding it to the list…", "Added"],
      description:
        "Adds one name to the company's classes, locations or tags (list_labels has them). Ask the person before making up " +
        "a new one: these lists are how they want their reports split.",
      input: { kind: Kind(), name: LabelName() },
      kind: "write",
    },
    async ({ kind, name }) => {
      const r = unwrap(await createLabel(db, { kind: kindOf(kind), name }));
      return { kind, name: r.name };
    }
  );

  tool(
    "update_label",
    {
      title: "Rename, archive or restore a class, location or tag",
      status: ["Updating the list…", "List updated"],
      description:
        "Renames one, or archives it: an archived one can't be picked any more, and stays on the transactions and reports " +
        "that have it. `archived: false` brings it back. There is no delete.",
      input: {
        kind: Kind(),
        name: LabelName().describe("What it is called now."),
        new_name: LabelName().optional(),
        archived: z.boolean().optional(),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ kind, name, new_name, archived }) => {
      if (new_name === undefined && archived === undefined) throw new Refused("Pass new_name, archived, or both.");
      const id = await labelByName(db, kindOf(kind), name);
      // Both or neither: a refusal thrown in the transaction takes the rename back with it.
      await db.$tx(async (tx) => {
        if (new_name !== undefined) unwrap(await renameLabel(tx, id, new_name));
        if (archived !== undefined) unwrap(await archiveLabel(tx, id, archived));
      });
      return { kind, name: new_name ?? name, ...(archived !== undefined ? { archived } : {}) };
    }
  );

  tool(
    "label_transactions",
    {
      title: "Set the class, location and tags of transactions",
      status: ["Labelling the transactions…", "Transactions labelled"],
      description:
        "Sets the class, the location, or the tags of one or more transactions, by name (list_labels). Changes no amounts " +
        "and no accounts; the profit & loss by class and by location reads them. What you leave out stays. In the closed " +
        "period the class and the location can't change, and tags can.",
      input: {
        transaction_ids: z.array(z.string().min(1)).min(1).max(MAX_LABELLED_AT_ONCE),
        class: LabelName().optional().describe("The class to set, replacing any other."),
        location: LabelName().optional().describe("The location to set, replacing any other."),
        add_tags: z.array(LabelName()).max(50).optional(),
        remove_tags: z.array(LabelName()).max(50).optional(),
        clear: z.array(z.enum(["class", "location"])).max(2).optional().describe("Take the class or the location off."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async (args) => {
      const set = async (kind: "class" | "location") => {
        if (args[kind] && args.clear?.includes(kind)) throw new Refused(`Set the ${kind} or clear it, not both.`);
        return args[kind] ? labelByName(db, kindOf(kind), args[kind]) : args.clear?.includes(kind) ? null : undefined;
      };
      const [classId, locationId, addTagIds, removeTagIds] = await Promise.all([
        set("class"),
        set("location"),
        labelsByName(db, "TAG", args.add_tags ?? []),
        labelsByName(db, "TAG", args.remove_tags ?? []),
      ]);
      const r = unwrap(await setLabels(db, { transactionIds: args.transaction_ids, classId, locationId, addTagIds, removeTagIds }));
      const out = {
        changed: r.changed,
        ...(r.lockedRows > 0 ? { kept_in_closed_period: r.lockedRows, note: "Those are in the closed period, so their class and location stayed." } : {}),
      };
      return r.changed === 0 ? unchanged(out) : out;
    }
  );

  // ── Paperwork ──────────────────────────────────────────────────────────────

  tool(
    "attach_document",
    {
      title: "Attach a receipt, invoice or bill",
      status: ["Attaching the document…", "Document attached"],
      description:
        "Attaches a file to a transaction as its paperwork — the receipt for a card charge, the invoice behind a " +
        `payment. PDF, PNG, JPEG or WebP, up to ${base64FileMb(10)} MB, sent as base64 — practical only for a small file you ` +
        "actually hold the bytes of; otherwise get_upload_link gives the person a link to attach it themselves. " +
        "It changes no amounts and is allowed in a closed period.",
      input: {
        transaction_id: z.string().min(1),
        // Longer names are cut to 150 by lib/documents.ts, as in the app (D5-23).
        filename: z.string().trim().min(1).max(500).describe("What to call it, e.g. \"Invoice MUB-2026-09.pdf\"."),
        content_base64: z
          .string()
          .max(14_500_000)
          .regex(/^[A-Za-z0-9+/=\s]+$/, "Send the file as base64.")
          .describe("The file's bytes, base64-encoded."),
      },
      kind: "write",
    },
    async ({ transaction_id, filename, content_base64 }) => {
      const r = unwrap(
        await attachDocument(db, {
          transactionId: transaction_id,
          filename,
          // A Buffer is a Uint8Array already: no second 10 MB copy (L114).
          bytes: Buffer.from(content_base64, "base64"),
          uploadedByUserId: ctx.userId,
        })
      );
      return {
        document_id: r.document.id,
        filename: r.document.filename,
        content_type: r.document.contentType,
        size_bytes: r.document.sizeBytes,
      };
    }
  );

  tool(
    "remove_document",
    {
      title: "Remove an attached document",
      status: ["Removing the document…", "Document removed"],
      description: "Deletes an attached file. Refused in a closed period: the filed books keep their paperwork.",
      input: { document_id: z.string().min(1) },
      kind: "write",
      destructive: true,
    },
    async ({ document_id }) => {
      unwrap(await removeDocument(db, document_id));
      return { removed: true };
    }
  );

  // ── Notes ──────────────────────────────────────────────────────────────────

  tool(
    "add_transaction_note",
    {
      title: "Add a note to a transaction",
      status: ["Adding the note…", "Note added"],
      description:
        "Leaves a note on a transaction for the team to read, under the name of the person you act for and marked as " +
        "coming through you: a question for the owner, or why something was booked as it was. Up to 2,000 characters. " +
        "Changes no figure, so a closed period takes one. Add one only when the person asks for it.",
      input: { transaction_id: z.string().min(1), text: z.string().min(1).max(4000) },
      kind: "write",
      // Recorded below by what it is on. The arguments hold its words, which
      // would stay in Activity after the note was deleted.
      logged: false,
    },
    async ({ transaction_id, text }) => {
      const by = assistantActor(ctx);
      const { note } = unwrap(await addNote(db, { transactionId: transaction_id, text, by }));
      await recordActivity(db, by, "Added a note", `on ${await txnLabel(db, transaction_id)}`);
      return { note_id: note.id, who: note.who, at: note.createdAt.toISOString(), text: note.body };
    }
  );

  tool(
    "delete_transaction_note",
    {
      title: "Delete a note",
      status: ["Deleting the note…", "Note deleted"],
      description:
        "Deletes a note from a transaction, for good. Only the person who wrote it, or an owner of the company, can. " +
        "list_transaction_notes has the ids.",
      input: { note_id: z.string().min(1) },
      kind: "write",
      destructive: true,
      logged: false,
    },
    async ({ note_id }) => {
      const { transactionId } = unwrap(await deleteNote(db, note_id, ctx));
      await recordActivity(db, assistantActor(ctx), "Deleted a note", `from ${await txnLabel(db, transactionId)}`);
      return { deleted: true };
    }
  );

  // ── Transfers between the company's own banks ──────────────────────────────

  tool(
    "match_transfer",
    {
      title: "Match a transfer",
      status: ["Matching the transfer…", "Transfer matched"],
      description:
        "Records two transactions as the two halves of one transfer between the company's own banks, so it stops " +
        "counting as an expense and a deposit. One must be money out and the other money in, on different banks. " +
        "If the amounts differ (a wire fee, a currency conversion) the difference is booked to 5900 Bank & Card " +
        "Fees or 4950 Realized FX. find_transfer_matches lists the candidates. Card charges are never transfers.",
      input: {
        transaction_id: z.string().min(1).describe("One half."),
        other_transaction_id: z.string().min(1).describe("The other half."),
      },
      kind: "write",
      // Rewrites one half's entry and deletes the other's.
      destructive: true,
    },
    async ({ transaction_id, other_transaction_id }) => {
      unwrap(await pairTransfer(db, transaction_id, other_transaction_id));
      return { matched: true };
    }
  );

  tool(
    "unmatch_transfer",
    {
      title: "Unmatch a transfer",
      status: ["Unmatching the transfer…", "Transfer unmatched"],
      description:
        "Undoes match_transfer: both halves come back as ordinary transactions, re-booked the way the bank feed " +
        "first booked them.",
      input: { transaction_id: z.string().min(1).describe("Either half of the matched transfer.") },
      kind: "write",
      destructive: true,
    },
    async ({ transaction_id }) => {
      unwrap(await unpairTransfer(db, transaction_id));
      return { unmatched: true };
    }
  );

  // ── What the bank feeds cannot carry ───────────────────────────────────────

  tool(
    "add_transaction",
    {
      title: "Add a transaction by hand",
      status: ["Adding the transaction…", "Transaction added"],
      description:
        "Records money out or in that no connected bank shows: something an owner paid personally " +
        "(a filing fee, supplies, a domain — use bank_account_code 2600, which holds what the company owes its " +
        "owners back), or a bank that isn't connected. Do not add what a connected bank will import — " +
        "it would be counted twice. Books the double entry for you: money out debits the category and credits " +
        "the bank; money in the reverse.",
      input: {
        direction: z.enum(["out", "in"]).describe("out: the company paid. in: the company received."),
        date: Day(),
        description: z.string().trim().min(1).max(200),
        amount: Dollars().describe("US dollars, positive, e.g. 1250.00."),
        bank_account_code: AccountCode.describe("Where the money moved through: a bank or card account, or 2600 when a founder paid."),
        category_account_code: AccountCode.describe("What it was for: usually an expense (out) or income (in) account."),
        client_reference: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Your own id for this entry, unique to it. If the call fails and you retry with the same one, the " +
              "first booking comes back instead of a second being made."
          ),
      },
      kind: "write",
    },
    async (args) => {
      const account = await accountsByCode(db, [args.bank_account_code, args.category_account_code]);
      const r = unwrap(
        await addTransaction(db, {
          direction: args.direction === "out" ? "OUT" : "IN",
          date: parseDay(args.date),
          description: args.description,
          amountCents: toCents(args.amount),
          fundsAccountId: account(args.bank_account_code).id,
          categoryAccountId: account(args.category_account_code).id,
          clientReference: args.client_reference,
        })
      );
      return r.repeated ? unchanged({ transaction_id: r.id, already_added: true }) : { transaction_id: r.id };
    }
  );

  tool(
    "create_journal_entry",
    {
      title: "Write a journal entry",
      status: ["Writing the journal entry…", "Journal entry written"],
      description:
        "A manual double entry, for what add_transaction cannot express: opening balances, a SAFE converting to " +
        "stock, an accrual, a correction. Each line is a debit or a credit on one account, and total debits must " +
        "equal total credits. Assets and expenses grow with debits; liabilities, equity and income with credits.",
      input: {
        date: Day(),
        memo: z.string().trim().min(1).max(200).describe("What this entry is, for whoever reads the journal later."),
        lines: z
          .array(
            z.object({
              account_code: AccountCode,
              debit: Dollars().optional().describe("US dollars. Give a debit or a credit, not both."),
              credit: Dollars().optional().describe("US dollars. Give a debit or a credit, not both."),
              memo: z.string().trim().max(200).optional(),
            })
          )
          .min(2)
          .max(MAX_ENTRY_LINES),
        client_reference: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Your own id for this entry, unique to it. If the call fails and you retry with the same one, the " +
              "first booking comes back instead of a second being made."
          ),
      },
      kind: "write",
    },
    async ({ date, memo, lines, client_reference }) => {
      for (const l of lines) {
        if ((l.debit === undefined) === (l.credit === undefined)) {
          throw new Refused(`The line on ${l.account_code} needs either a debit or a credit — not both, not neither.`);
        }
      }
      const account = await accountsByCode(db, lines.map((l) => l.account_code));
      const r = unwrap(
        await createManualEntry(db, {
          date: parseDay(date),
          memo,
          clientReference: client_reference,
          lines: lines.map((l) => ({
            accountId: account(l.account_code).id,
            debitCents: l.debit === undefined ? 0 : toCents(l.debit),
            creditCents: l.credit === undefined ? 0 : toCents(l.credit),
            memo: l.memo || null,
          })),
        })
      );
      return r.repeated ? unchanged({ entry_id: r.id, already_added: true }) : { entry_id: r.id };
    }
  );

  // ── Correcting an entry ────────────────────────────────────────────────────

  tool(
    "reverse_journal_entry",
    {
      title: "Reverse a journal entry",
      status: ["Reversing the entry…", "Entry reversed"],
      description:
        "Cancels an entry with a mirror-image entry dated today, leaving both on the record — every line, the " +
        "bank's too, so it undoes the money's movement as well. For a transaction that happened but was " +
        "categorised wrong in a closed period, use reclassify_transaction instead. An entry can be reversed " +
        "once; a reversal can't itself be reversed (delete it instead).",
      input: { entry_id: z.string().min(1) },
      kind: "write",
      // Nothing is deleted, but the entry's effect is cancelled: a client
      // should confirm first, like a delete.
      destructive: true,
    },
    async ({ entry_id }) => {
      const r = unwrap(await reverseEntry(db, entry_id));
      return { reversal_entry_id: r.reversedId };
    }
  );

  tool(
    "reclassify_transaction",
    {
      title: "Reclassify a transaction",
      status: ["Reclassifying the transaction…", "Transaction reclassified"],
      description:
        "Moves what a transaction was for to another account with a correcting entry dated today — the bank side " +
        "and the original entry stay as they are. The way to fix a category inside a closed period (where " +
        "categorize_transaction is refused; in the open period use that instead); learns no rule. Safe to repeat: " +
        "a second call moves it from where it sits now, rewriting a correction that is still open, and a pick of " +
        "where it already is books nothing.",
      input: {
        transaction_id: z.string().min(1),
        account_code: AccountCode.describe("The account it belongs on, by code."),
      },
      kind: "write",
      // A later pick rewrites or drops a correction that is still open.
      destructive: true,
      idempotent: true,
    },
    async ({ transaction_id, account_code }) => {
      const [txn, account] = await Promise.all([
        db.transaction.findUnique({
          where: { id: transaction_id },
          select: {
            source: true,
            amountCents: true,
            transferPairId: true,
            journalEntry: { select: { lines: { select: { id: true, accountId: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } } } },
          },
        }),
        accountByCode(db, account_code),
      ]);
      if (!txn?.journalEntry) throw new Refused("Transaction not found.");
      const banks = bankLineIds(txn);
      const categories = txn.journalEntry.lines.filter((l) => !banks.has(l.id));
      if (categories.length !== 1) throw new Refused("Reclassify a transaction with one category line; this one is split or a transfer.");
      const line = categories[0];
      // Where it sits now: the latest correction's account, or its own.
      const sitsOn = (await reclassifiedTo(db, [line.id])).get(line.id)?.id ?? line.accountId;
      const r = unwrap(await reclassifyLine(db, line.id, account.id));
      // entryId is null when the pick put it back where it was, dropping the open correction.
      const out = { moved_to: `${account.code} ${account.name}`, correcting_entry_id: r.entryId };
      // A pick of where it already is hands back the correction that put it there, and books nothing.
      return sitsOn === account.id ? unchanged(out) : out;
    }
  );

  tool(
    "delete_journal_entry",
    {
      title: "Delete a journal entry",
      status: ["Deleting the entry…", "Entry deleted"],
      description:
        "Removes an entry from the books outright. A bank-feed transaction's entry stays out on later syncs (the " +
        "transaction is kept as a hidden tombstone); a hand-added transaction goes with it, and so do its notes. Cannot be undone — " +
        "for a wrong category use categorize_transaction (or reclassify_transaction in a closed period); " +
        "reverse_journal_entry undoes the bank's side too. Refused for a pending card charge, a matched " +
        "transfer (unmatch first), an entry with a reversal against it, and anything in a closed period.",
      input: { entry_id: z.string().min(1) },
      kind: "write",
      destructive: true,
    },
    async ({ entry_id }) => {
      unwrap(await deleteEntry(db, entry_id));
      return { deleted: true };
    }
  );

  tool(
    "update_entry_memo",
    {
      title: "Change an entry's memo",
      status: ["Changing the memo…", "Memo changed"],
      description: "Rewrites the memo on a journal entry. Amounts and accounts are not touched.",
      input: { entry_id: z.string().min(1), memo: z.string().trim().min(1).max(200) },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ entry_id, memo }) => {
      const before = await db.journalEntry.findUnique({ where: { id: entry_id }, select: { memo: true } });
      unwrap(await editEntryMemo(db, entry_id, memo));
      // The memo it already had: nothing for Activity to list.
      return before?.memo === memo ? unchanged({ updated: true }) : { updated: true };
    }
  );

  // ── Books against the bank ─────────────────────────────────────────────────

  tool(
    "import_bank_statement",
    {
      title: "Import a bank statement (CSV, OFX, QFX, QBO)",
      status: ["Importing the statement…", "Statement imported"],
      description:
        `Books a statement file's rows onto a bank account ${BRAND.name} has no feed for (SVB, Chase — an asset ` +
        "marked as a bank account; create_account with bank_account makes one). Each row is categorised like a " +
        "feed row, by the company's rules and the vendor table, and paired with the other half of any transfer " +
        "— which re-books that half's entry already in the books. " +
        "The file is a CSV with a header row naming a date, a description, and an amount (or debit and credit) " +
        "column, or the bank's own OFX, QFX or QBO (QuickBooks Web Connect) download, as it is. Rows " +
        "already imported are skipped, so overlapping statements are safe; failed, cancelled and pending rows are " +
        "left out, and so are rows on days the history moved in from the company's old books already covers " +
        "(left_to_moved_in_history). unreadable_row_reasons names the first rows that couldn't be read, and why.",
      input: {
        account_code: AccountCode.describe("The bank account, by code."),
        csv: z.string().min(1).max(5 * 1024 * 1024).describe("The statement file's text: a CSV, header row first, or a whole OFX, QFX or QBO file."),
      },
      kind: "write",
      // Pairing a row with a transfer re-books the entry already there on the
      // other bank, so it changes what exists, not only adds (R-M38).
      destructive: true,
      idempotent: true,
    },
    async (args) => {
      const account = await accountByCode(db, args.account_code);
      // Past the load balancer's budget it carries on, as sync_banks does (R-M33).
      const done = await withinBudget(importStatement(db, { accountId: account.id, text: args.csv }));
      if (!done.done) {
        return {
          still_importing: true,
          note: "Still importing — it carries on in the background. list_transactions on the account shows the rows as they land.",
        };
      }
      const r = unwrap(done.value);
      const out = {
        imported: r.created,
        already_there: r.alreadyThere,
        ...(r.leftToFeed ? { left_to_simplefin_feed: r.leftToFeed } : {}),
        ...(r.movedIn ? { left_to_moved_in_history: r.movedIn } : {}),
        transfers_paired: r.transfersPaired,
        ...(r.closed ? { left_out_closed_period: r.closed } : {}),
        ...(r.skipped ? { skipped_failed_or_pending: r.skipped } : {}),
        ...(r.unreadable ? { unreadable_rows: r.unreadable, unreadable_row_reasons: r.unreadableRows } : {}),
        ...(r.errors.length ? { errors: r.errors.slice(0, 10) } : {}),
      };
      return r.created + r.transfersPaired === 0 ? unchanged(out) : out;
    }
  );

  tool(
    "book_fx_residual",
    {
      title: "Book a Wise residual to FX gain/loss",
      status: ["Booking the FX residual…", "FX residual booked"],
      description:
        "Moves what get_close_checklist found left over to 4950 Realized FX Gain / (Loss), dated the close date: " +
        "the USD balance of 1090 Wise Transfers Clearing (usually a conversion's spread), or of a foreign Wise " +
        "balance that holds none of its currency (the gain or loss of the rates it moved at). Refused for any " +
        "other account and in the closed period.",
      input: {
        account_code: AccountCode.describe("1090, or a foreign Wise balance (1031–1069)."),
        date: Day().describe("The close date, YYYY-MM-DD: today or earlier — for this year, today, not Dec 31."),
      },
      kind: "write",
    },
    async (args) => {
      const account = await accountByCode(db, args.account_code);
      const r = unwrap(await bookResidual(db, account.id, parseDay(args.date)));
      return { booked: usd(Math.abs(r.cents)), as: r.cents > 0 ? "loss" : "gain", entry_id: r.entryId };
    }
  );

  tool(
    "set_opening_balance",
    {
      title: "Match a bank account to a statement",
      status: ["Booking the opening balance…", "Opening balance booked"],
      description:
        "Books the difference between what a bank statement says an account held at the end of a day and what " +
        `the books say, as an opening balance that day against 3950 Opening Balance Equity — for a bank ${BRAND.name} ` +
        "has no balance feed for (Meow, SVB) or a history that starts after the account did. " +
        "get_company_overview's books_vs_bank shows where the books and the banks disagree. USD accounts only. " +
        "Returns the difference booked, positive, and whether it raised or lowered the account's balance.",
      input: {
        account_code: AccountCode.describe("The bank account, by code."),
        date: Day().describe("The statement's date, YYYY-MM-DD."),
        statement_balance: z
          .number()
          .max(1e10)
          .min(-1e10)
          .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most two decimal places.")
          .describe("The statement's closing balance that day, in US dollars; negative if overdrawn."),
      },
      kind: "write",
    },
    async (args) => {
      const account = await accountByCode(db, args.account_code);
      const r = unwrap(
        await bookOpeningBalance(db, {
          accountId: account.id,
          date: parseDay(args.date),
          statementCents: toCents(args.statement_balance),
        })
      );
      // Positive, with the direction in words, like every amount here.
      return {
        booked: usd(Math.abs(r.differenceCents)),
        balance: r.differenceCents > 0 ? "raised" : "lowered",
        entry_id: r.entryId,
      };
    }
  );

  tool(
    "reconcile_statement",
    {
      title: "Reconcile a bank or card statement",
      status: ["Reconciling the statement…", "Statement reconciled"],
      description:
        "Ticks off what is on a bank or card statement against the books, as on the Reconcile page, and finishes when the " +
        "balance it carries on from plus what is ticked comes to the statement's balance. Changes no booked amount. Call it " +
        "with the statement's end date and balance and, from get_reconciliation, either `on_statement` (the items that are on " +
        "it) or `not_on_statement` (tick everything else through the end date). Each call replaces the ticks. While the " +
        "difference isn't zero it stays under way, and the result says how far off it is: find the cause, a missing or " +
        "doubled transaction, and tell the person. Never leave an item off just to make the difference zero.",
      input: {
        account_code: AccountCode.describe("The bank or card account, by code."),
        end_date: Day().describe("The statement's last day."),
        statement_balance: z
          .number()
          .max(1e10)
          .min(-1e10)
          .describe("The statement's closing balance in the account's own currency. On a card, what is owed, as a positive number."),
        on_statement: z.array(z.string().min(3).max(60)).max(MAX_TICKS_AT_ONCE).optional().describe("Item ids that are on the statement."),
        not_on_statement: z.array(z.string().min(3).max(60)).max(MAX_TICKS_AT_ONCE).optional().describe("Item ids that are not: everything else is ticked. [] ticks everything."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async (args) => {
      if ((args.on_statement === undefined) === (args.not_on_statement === undefined)) throw new Refused("Pass on_statement or not_on_statement, one of them.");
      const { id: accountId } = await accountByCode(db, args.account_code);
      const standing = (await statementStandings(db)).find((s) => s.account.id === accountId);
      if (!standing) throw new Refused("That isn't a bank or card account with anything booked on it. get_reconciliation lists them.");
      const { account, open } = standing;
      const endDate = parseDay(args.end_date);
      const endingCents = toMinorUnits(args.statement_balance, account.currency);
      if (Math.abs(Number(plainMoney(endingCents, account.currency)) - args.statement_balance) > 1e-6) throw new Refused("The balance has more decimal places than its currency.");
      let id: string;
      if (open) {
        if (day(open.endDate) !== args.end_date) throw new Refused(`The statement of ${day(open.endDate)} is under way on ${account.name}. Finish that one first, or the person can discard it on the Reconcile page.`);
        id = open.id;
        unwrap(await editStatement(db, id, { endDate, endingCents }));
      } else {
        id = unwrap(await startStatement(db, { accountId, endDate, endingCents })).id;
      }
      // Starting, ticking and finishing are three writes (lib/statements.ts),
      // so from here a step that fails says what the ones before it left.
      const begun = `The statement of ${args.end_date} on ${account.name} was ${open ? "updated" : "started"}`;
      const ticked = await tickItems(db, id, { only: true, ...(args.on_statement ? { on: args.on_statement } : { through: endDate, except: args.not_on_statement }) });
      if (!ticked.ok) throw new PartlyDone(`${begun}; what is ticked on it is as it was.`, new Refused(ticked.error));
      let work: Awaited<ReturnType<typeof statementWork>>;
      try {
        work = await statementWork(db, id);
      } catch (e) {
        throw new PartlyDone(`${begun} and its items ticked; it is not finished.`, e);
      }
      if (!work) throw new PartlyDone(`${begun} and its items ticked.`, new Refused("It has since been discarded."));
      const money = (cents: number) => Number(plainMoney(cents, account.currency));
      const found = work.items;
      const missing = (args.on_statement ?? []).filter((k) => !found.some((i) => i.key === k));
      const done = work.differenceCents === 0 && missing.length === 0;
      if (done) {
        const finished = await finishStatement(db, id);
        if (!finished.ok) throw new PartlyDone(`${begun} and its items ticked; it is not finished.`, new Refused(finished.error));
      }
      return {
        finished: done,
        opening_balance: money(work.openingCents),
        ticked: work.items.filter((i) => i.ticked).length,
        ticked_total: money(work.tickedCents),
        statement_balance: money(work.endingCents),
        difference: money(work.differenceCents),
        ...(missing.length ? { not_found: missing, note: "Those ids aren't on this account through the end date, or are on a finished statement. get_reconciliation has the current ones." } : {}),
      };
    }
  );

  // ── The chart of accounts ──────────────────────────────────────────────────

  tool(
    "create_account",
    {
      title: "Add an account",
      status: ["Adding the account…", "Account added"],
      description:
        "Adds an account to the chart. Codes are four digits and follow the chart's ranges: 1000s assets, 2000s " +
        "liabilities, 3000s equity, 4000s income, 5000s–6000s expenses (7000s–9000s are free). 1030–1069 is " +
        `reserved for Wise balances. A bank ${BRAND.name} has no feed for (SVB, Chase…) is an asset with bank_account: ` +
        "true, so its balance counts as cash; a card is a liability.",
      // The Accounts page's own schema, so the two can't drift.
      input: CreateAccountInput.shape,
      kind: "write",
    },
    async (args) => {
      unwrap(await createAccount(db, args));
      return { created: `${args.code} ${args.name}` };
    }
  );

  tool(
    "update_account",
    {
      title: "Rename or re-code an account",
      status: ["Updating the account…", "Account updated"],
      description:
        "Changes an account's name, description or code, or marks an asset as a bank account (its balance then " +
        "counts as cash). Its type can't change (that would flip the sign of its history) — archive it and create " +
        "another instead. Reserved accounts keep their code.",
      input: {
        code: AccountCode.describe("The account to change, by its current code."),
        new_code: UpdateAccountInput.shape.code.optional(),
        name: UpdateAccountInput.shape.name.optional(),
        description: z.string().trim().max(200).optional().describe("Pass an empty string to clear it."),
        bank_account: UpdateAccountInput.shape.bank_account,
        tax_line: UpdateAccountInput.shape.tax_line,
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async (args) => {
      const existing = await db.account.findFirst({
        where: { code: args.code },
        select: { id: true, code: true, name: true, description: true, type: true, isCash: true, taxLine: true },
      });
      if (!existing) throw new Refused(`No account with code ${args.code}.`);
      // Unchanged fields are filled from the row, then the whole is checked by
      // the Accounts page's own schema, so the two can't drift.
      const parsed = UpdateAccountInput.safeParse({
        id: existing.id,
        code: args.new_code ?? existing.code,
        name: args.name ?? existing.name,
        description: args.description ?? existing.description,
        bank_account: args.bank_account,
        tax_line: args.tax_line,
      });
      if (!parsed.success) throw new Refused(parsed.error.issues[0]?.message ?? "Check your inputs.");
      unwrap(await updateAccount(db, parsed.data));
      const out = { account: `${parsed.data.code} ${parsed.data.name}` };
      // What updateAccount writes, compared with what was there: a repeat changes nothing.
      const same =
        parsed.data.code === existing.code &&
        parsed.data.name === existing.name &&
        (parsed.data.description || null) === existing.description &&
        (parsed.data.bank_account === undefined || existing.type !== "ASSET" || parsed.data.bank_account === existing.isCash) &&
        (parsed.data.tax_line === undefined || parsed.data.tax_line === existing.taxLine);
      return same ? unchanged(out) : out;
    }
  );

  tool(
    "set_budget",
    {
      title: "Set the budget",
      status: ["Writing the budget…", "Budget saved"],
      description:
        "Sets what income and expense accounts should come to each month of a fiscal year: one amount per account, the " +
        "same every month (a yearly bill is its amount divided by twelve). Only the accounts you list change; 0 takes an " +
        "account's budget away. No transaction is touched. Look at get_budget and last year's get_profit_and_loss first, " +
        "and have the person agree the figures.",
      input: {
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("The fiscal year, named for the calendar year it ends in. Last year, this one (the default) or the next."),
        lines: z
          .array(
            z.object({
              account_code: AccountCode,
              monthly_amount: z
                .number()
                .min(0)
                .max(MAX_MONTHLY_CENTS / 100)
                .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most two decimal places.")
                .describe("US dollars a month. 0 removes the budget."),
            })
          )
          .min(1)
          .max(200),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ year, lines }) => {
      const years = budgetYears(await companyNow(db), await fiscalStartMonth(db));
      const y = year ?? years[1];
      if (!years.includes(y)) throw new Refused(`A budget can be written for ${years[2]}, ${years[1]} or ${years[0]}.`);
      const accounts = await accountsByCode(db, lines.map((l) => l.account_code));
      const changed = await setBudget(
        db,
        y,
        lines.map((l) => ({ accountId: accounts(l.account_code).id, monthlyCents: toCents(l.monthly_amount) }))
      );
      const out = { fiscal_year: y, accounts_changed: changed };
      return changed === 0 ? unchanged(out) : out;
    }
  );

  tool(
    "remove_account",
    {
      title: "Remove an account",
      status: ["Removing the account…", "Account removed"],
      description:
        "Deletes an account that has never been used. One with history is archived instead: it stays on reports " +
        "with its balance, leaves the pickers, and any rule pointing at it is dropped; restore_account brings it " +
        "back. Reserved accounts can't be removed.",
      input: { code: AccountCode },
      kind: "write",
      destructive: true,
    },
    async ({ code }) => {
      const account = await accountByCode(db, code);
      const r = unwrap(await removeAccount(db, account.id));
      return { result: r.mode };
    }
  );

  tool(
    "restore_account",
    {
      title: "Restore an archived account",
      status: ["Restoring the account…", "Account restored"],
      description:
        "Puts an archived account back on the chart and the pickers, under its old code. The rules it had were " +
        "dropped when it was archived; categorising to it again teaches new ones.",
      input: { code: AccountCode },
      kind: "write",
      idempotent: true,
    },
    async ({ code }) => {
      const account = await accountByCode(db, code);
      unwrap(await restoreAccount(db, account.id));
      return { restored: `${account.code} ${account.name}` };
    }
  );

  // ── Bank feeds ─────────────────────────────────────────────────────────────

  tool(
    "sync_banks",
    {
      title: "Sync the bank feeds",
      status: ["Syncing the bank feeds…", "Bank feeds synced"],
      description:
        "Pulls new transactions from the connected banks and cards (Brex, Ramp, Mercury, Meow, Wise, and any bank linked through SimpleFIN), then pairs the obvious transfers " +
        "between them and re-runs the categoriser over anything still uncategorized. Read-only at the banks; safe " +
        "to repeat. It runs on its own every 12 hours — call it when the books need to be current right now. " +
        "A big pull returns still_syncing after ~40 s and carries on. Connecting a bank is done by an owner on " +
        `${BRAND.name}'s Integrations page, not here.`,
      input: {
        bank: z.enum(["brex", "ramp", "mercury", "meow", "wise", "simplefin"]).optional().describe("One bank only. Omit to sync every connected one."),
      },
      kind: "write",
      logged: false,
      // Pairing transfers and re-running the categoriser re-book entries
      // already there (A2-17).
      destructive: true,
      idempotent: true,
      openWorld: true,
    },
    async ({ bank }) => {
      // An assistant's request goes through the same 60 s load balancer as a
      // page's: past the budget the sync carries on and the tool says so
      // (lib/syncWorkspace.ts → withinBudget, S21).
      const still = {
        still_syncing: true,
        note: "Still pulling — it carries on in the background. get_company_overview shows when it's done (banks.syncing_now).",
      };
      if (bank) {
        const done = await withinBudget(syncOne(db, bank));
        if (!done.done) return still;
        const { result } = unwrap(done.value);
        return {
          ...syncOut(result),
          transfers_paired: result.transfersPaired ?? 0,
          categorized: result.recategorized ?? 0,
          ...(result.finishError ? { after_sync_error: result.finishError } : {}),
        };
      }
      const done = await withinBudget(syncEverything(db));
      if (!done.done) return still;
      const { result } = unwrap(done.value);
      return {
        ...Object.assign({}, ...result.ran.map((r) => syncOut(r.result))),
        ...(result.failed.length ? { failed: result.failed } : {}),
        ...(result.skipped.length ? { not_connected: result.skipped } : {}),
        transfers_paired: result.transfersPaired,
        categorized: result.recategorized,
        ...(result.finishError ? { after_sync_error: result.finishError } : {}),
      };
    }
  );

  // ── Closing the books (owners, accountants) ─────────────────────────────────────────────

  tool(
    "close_books",
    {
      title: "Close the books",
      status: ["Closing the books…", "Books closed"],
      description:
        "Locks everything dated on or before a day — done once a year's return is filed, so the filed numbers " +
        "can't drift. After that, nothing in the closed period can be categorised, split, matched, added or " +
        "deleted; a wrong category there is fixed by reclassify_transaction, an entry dated today, and " +
        "reverse_journal_entry undoes what didn't happen. Yesterday at the latest. Replaces any earlier close date.",
      input: { through: Day().describe("Last closed day, YYYY-MM-DD — usually a fiscal year end, e.g. 2025-12-31.") },
      kind: "close",
      destructive: true,
      idempotent: true,
    },
    async ({ through }) => {
      unwrap(await closeBooks(db, parseDay(through)));
      return { closed_through: through };
    }
  );

  tool(
    "reopen_books",
    {
      title: "Reopen the books",
      status: ["Reopening the books…", "Books reopened"],
      description: "Removes the close date entirely, so every period can be edited again. Undoes a decision made after filing — ask first.",
      input: {},
      kind: "close",
      destructive: true,
      idempotent: true,
    },
    async () => {
      // Books that aren't closed are open already: nothing for Activity to list.
      if (!(await booksLockedThrough(db, { view: true }))) return unchanged({ reopened: true, were_closed: false });
      unwrap(await reopenBooks(db));
      return { reopened: true };
    }
  );
}
