"use client";

import { useState } from "react";
import { ChevronRight, Lock } from "lucide-react";
import { formatUSD } from "@/lib/money";
import { formatMoney } from "@/lib/currency";
import { formatDate } from "@/lib/period";
import { sourceLabel, type AccountType, type TxnSource } from "@/lib/types";
import { categorySide, isCategoryType, isBalanceSheetType, pickBankLine, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { CARD_CHARGE_SOURCES, displayCents } from "@/lib/feedSigns";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Suggestion } from "@/lib/ai/suggest";
import CategoryCell from "./CategoryCell";
import SplitButton from "./SplitButton";
import EntryActions from "./EntryActions";
import MatchTransferButton from "./MatchTransferButton";
import UnmatchTransferButton from "./UnmatchTransferButton";
import { LabelsButton } from "./LabelsDialog";
import type { LabelOption } from "@/lib/labelKinds";
import NotesButton, { type NoteItem } from "./NotesButton";
import DocumentsButton, { type DocumentItem } from "./DocumentsButton";
import { useIsSelected, useSelection } from "./Selection";
import MergeTwinButton from "./MergeTwinButton";
import ReclassifyButton from "./ReclassifyButton";

type Line = {
  id: string;
  debitCents: number;
  creditCents: number;
  nativeCurrency: string | null;
  nativeDebitCents: number | null;
  nativeCreditCents: number | null;
  fxRateToUsd: number | null;
  account: { id: string; code: string; name: string; type: string; isCash: boolean };
};

// Exactly what the page selects (H14): the row never sees rawPayload,
// externalId or the other columns it has no use for.
type Txn = {
  id: string;
  description: string;
  date: Date;
  amountCents: number;
  source: string;
  isPending: boolean;
  transferPairId: string | null;
  journalEntry: {
    id: string;
    memo: string | null;
    reversesId: string | null;
    reversedBy: { id: string } | null;
    lines: Line[];
  } | null;
  classId: string | null;
  locationId: string | null;
  tags: Array<{ labelId: string }>;
  // Details only — the files are fetched one at a time from /api/documents.
  documents: DocumentItem[];
  /** Oldest first. */
  notes: NoteItem[];
  /** Added by hand, so "Make it recurring" is offered (lib/recurring.ts). */
  canRecur: boolean;
};

type CategoryOption = { id: string; code: string; name: string; type: AccountType };

export default function TransactionRow({
  txn,
  isLast,
  categoryOptions,
  locked = false,
  viewAccountId,
  why = null,
  hasBankTwin = false,
  reclassifiedTo = null,
  labels,
  suggestion = null,
  canEdit,
}: {
  txn: Txn;
  isLast: boolean;
  categoryOptions: CategoryOption[];
  // Dated in a closed period (lib/lock.ts): readable, with the controls that
  // would change a booked amount hidden. The server refuses them regardless.
  locked?: boolean;
  // The account the list is filtered to. A matched transfer is one row for
  // both banks, read by default from the bank whose feed carried the entry.
  viewAccountId?: string;
  /** Why the category is what it is (lib/categorize/why.ts, S27). */
  why?: string | null;
  /** A hand-added row the bank feed has since imported too (lib/duplicates.ts, S95). */
  hasBankTwin?: boolean;
  /** Where a closed-period row's amount sits after "Reclassify…" (lib/reclassify.ts). */
  reclassifiedTo?: CategoryOption | null;
  /** The company's classes, locations and tags, archived ones too; none, and the row says nothing of them. */
  labels: LabelOption[];
  /** The model's guess for a row still in Uncategorized (lib/ai/suggest.ts). */
  suggestion?: Suggestion | null;
  /**
   * False for a viewer and for the demo's visitor (lib/roles.ts → mayEdit):
   * the row is read, with its notes, its files and its journal entry, and none
   * of the controls that the server would only refuse.
   */
  canEdit: boolean;
}) {
  const [open, setOpen] = useState(false);

  const lines = txn.journalEntry?.lines ?? [];
  const isTransfer = txn.transferPairId !== null;
  // A matched transfer on a list filtered to one of its banks reads from that
  // bank's line: its name, its sign, and the other bank as the other side.
  const viewLine =
    isTransfer && viewAccountId
      ? lines.find((l) => l.account.id === viewAccountId && isBalanceSheetType(l.account.type))
      : undefined;
  const bankLine = viewLine ?? pickBankLine(txn.source, lines, txn.amountCents);
  // What the row was for, by the server's rule: any account type (R-H6).
  const catLines = categorySide(lines, bankLine);
  // The editable side when there is none of those: the other bank (or Ramp's
  // clearing) a pick put it on, so a wrong click can be undone from the same
  // cell (H8).
  const otherLines = lines.filter((l) => isBalanceSheetType(l.account.type) && l.id !== bankLine?.id);
  const catLine = catLines[0] ?? otherLines[0];
  // What the row says it was for: the closed entry's account, or where a
  // correcting entry has since moved it.
  const shown = reclassifiedTo ?? (catLine ? { ...catLine.account, type: catLine.account.type as AccountType } : null);
  const isSplit = catLines.length > 1;
  const catTotal = catLines.reduce((s, l) => s + Math.max(l.debitCents, l.creditCents), 0);
  const accountText = bankLine?.account.name ?? sourceLabel(txn.source as TxnSource);
  // Money in reads positive whatever the feed's own sign: the Brex card feed
  // stores a purchase as positive (lib/feedBooking.ts, sign convention), and
  // showing that raw put every card charge in green as "+$19.50". On a bank
  // or card line, a debit is money into it.
  const shownCents = viewLine
    ? viewLine.debitCents - viewLine.creditCents
    : displayCents(txn.source, txn.amountCents);
  const amountPositive = shownCents > 0;
  // What every control in the row is named by: one payee's rows were a
  // column of the same name (R-L76).
  const rowLabel = `${txn.description}, ${formatDate(new Date(txn.date))}, ${formatUSD(shownCents, { signed: true })}`;
  const hasLines = lines.length > 0;
  const lastNote = txn.notes.at(-1);
  // A pending charge is replaced when it settles, so anything but its
  // category would be lost or, worse, doubled (H5). Re-categorising is fine:
  // the learned rule outlives the provisional entry.
  const editable = canEdit && !locked && !txn.isPending;
  // A transfer's lines are both banks, and a reversed entry must keep netting
  // against its reversal — neither is re-categorised (the server refuses too).
  const isReversed = txn.journalEntry?.reversedBy != null;
  const categoryEditable = canEdit && !locked && !isTransfer && !isReversed;
  // Bulk mode: in To review, a row with one category line it can change (S55);
  // elsewhere any row, for its class, location and tags.
  const selection = useSelection();
  // The same rule as the page's list of what can be ticked.
  const selectable = selection && (!selection.review || (categoryEditable && catLines.length === 1)) ? txn.id : null;
  const labelIds = [txn.classId, txn.locationId, ...txn.tags.map((t) => t.labelId)];
  const ownLabels = labels.filter((l) => labelIds.includes(l.id));
  const ticked = useIsSelected(selectable);

  return (
    <>
      <TableRow className={cn((isLast || open) && "border-b-0")}>
        <TableCell className="pl-4 text-muted-foreground">
          <span className="flex items-center gap-1.5">
            {selection && (
              <input
                type="checkbox"
                aria-label={`Select ${rowLabel}`}
                className="mr-0.5 size-4 accent-foreground"
                disabled={!selectable}
                checked={ticked}
                onChange={() => selectable && selection.toggle(selectable)}
                // Space ticks; Enter goes to the bar that files what's ticked (R-M47).
                onKeyDown={(e) => {
                  if (e.key === "Enter" && selection.selected().size > 0) {
                    e.preventDefault();
                    selection.focusBar();
                  }
                }}
              />
            )}
            {formatDate(new Date(txn.date))}
            {locked && (
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* The explanation is in each trigger's name too, not only
                      in a tooltip that opens on hover or focus (R-L91). */}
                  <button type="button" className="inline-flex rounded-sm" aria-label="Closed period: the books are closed through this date">
                    <Lock className="size-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>The books are closed through this date.</TooltipContent>
              </Tooltip>
            )}
          </span>
        </TableCell>
        <TableCell>
          <div className="flex items-center gap-1.5">
            {/* Wrapped, not cut short: a title is only there for a mouse. */}
            <span className="max-w-90 wrap-break-word whitespace-normal">{txn.description}</span>
            {txn.isPending && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex rounded-sm"
                    aria-label="Pending: authorized on the card but not yet settled"
                  >
                    <Badge variant="warning">Pending</Badge>
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  Authorized on the card but not yet settled. Updates automatically when it posts.
                </TooltipContent>
              </Tooltip>
            )}
            {isTransfer && <Badge variant="secondary">Transfer</Badge>}
            {hasBankTwin && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex rounded-sm"
                    aria-label="The bank has this too: added by hand and imported by the feed, so counted twice"
                  >
                    <Badge variant="warning">The bank has this too</Badge>
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  Added by hand, and the bank feed has since imported the same payment — it&rsquo;s counted twice.
                  Open the row to merge them.
                </TooltipContent>
              </Tooltip>
            )}
            {txn.journalEntry?.reversedBy && <Badge variant="outline">Reversed</Badge>}
          </div>
          {ownLabels.length > 0 && (
            <div className="mt-0.5 max-w-90 text-xs wrap-break-word whitespace-normal text-muted-foreground">
              {ownLabels.map((l) => (l.kind === "TAG" ? `#${l.name}` : l.name)).join(" · ")}
            </div>
          )}
          {/* The start of the latest note; the thread behind the row's notes
              button has it whole. */}
          {lastNote && (
            <div className="max-w-90 truncate text-xs text-muted-foreground">
              {lastNote.who}: {lastNote.body}
            </div>
          )}
        </TableCell>
        <TableCell className="py-1.5">
          <div className="flex items-center gap-1">
            {isTransfer ? (
              // Money between the company's own banks has no category: the
              // other bank is what it was "for", and a fee or FX difference
              // rides along beneath — not a $10,000 transfer labelled
              // "Bank & Card Fees" (A5-20).
              <div className="min-w-0 pl-2">
                {/* Wrapped in the column, so the name is there whole without a
                    mouse to hover with. */}
                <div className="max-w-56 wrap-break-word whitespace-normal">
                  {amountPositive ? "From" : "To"} {otherLines[0]?.account.name ?? "another bank"}
                </div>
                {lines.filter((l) => isCategoryType(l.account.type)).map((l) => (
                  <div key={l.id} className="max-w-56 text-xs wrap-break-word whitespace-normal text-muted-foreground">
                    incl. <span className="font-mono">{formatUSD(Math.max(l.debitCents, l.creditCents))}</span> {l.account.name}
                  </div>
                ))}
              </div>
            ) : isSplit ? (
              <div>
                <Badge variant="secondary">Split · {catLines.length}</Badge>
                <div className="mt-0.5 max-w-56 text-xs wrap-break-word whitespace-normal text-muted-foreground">
                  {catLines.map((l) => l.account.name).join(", ")}
                </div>
              </div>
            ) : catLine && shown ? (
              <div className="min-w-0">
                <CategoryCell
                  lineId={catLine.id}
                  current={shown}
                  isUncategorized={UNCATEGORIZED_CODES.has(shown.code)}
                  // Never the bank the money moved through: DR bank / CR bank
                  // would erase the transaction (the server refuses it too).
                  options={bankLine ? categoryOptions.filter((o) => o.id !== bankLine.account.id) : categoryOptions}
                  disabled={!categoryEditable}
                  label={`Category for ${rowLabel}`}
                  suggestion={suggestion}
                />
                {reclassifiedTo ? (
                  <div className="max-w-56 pl-2 text-xs wrap-break-word whitespace-normal text-muted-foreground">
                    Reclassified from {catLine.account.name} by a correcting entry
                  </div>
                ) : (
                  why &&
                  !UNCATEGORIZED_CODES.has(catLine.account.code) && (
                    <div className="max-w-56 pl-2 text-xs wrap-break-word whitespace-normal text-muted-foreground">{why}</div>
                  )
                )}
              </div>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
            {catLines.length > 0 && editable && !isTransfer && !isReversed && (
              <SplitButton
                transactionId={txn.id}
                totalCents={catTotal}
                initialSplits={catLines.map((l) => ({
                  accountId: l.account.id,
                  amountCents: Math.max(l.debitCents, l.creditCents),
                }))}
                options={bankLine ? categoryOptions.filter((o) => o.id !== bankLine.account.id) : categoryOptions}
                label={isSplit ? "Edit split" : "Split"}
                subject={rowLabel}
              />
            )}
          </div>
        </TableCell>
        <TableCell className="text-xs text-muted-foreground">{accountText}</TableCell>
        <TableCell className={cn("text-right font-mono", amountPositive && "text-positive")}>
          {formatUSD(shownCents, { signed: "always" })}
          {/* A foreign-currency bank line: what the bank itself moved (A5-30). */}
          {bankLine?.nativeCurrency && (bankLine.nativeDebitCents || bankLine.nativeCreditCents) ? (
            <div className="text-xs text-muted-foreground">
              {formatMoney(bankLine.nativeDebitCents || bankLine.nativeCreditCents || 0, bankLine.nativeCurrency)}
              {bankLine.fxRateToUsd ? ` @ ${bankLine.fxRateToUsd.toFixed(4)}` : ""}
            </div>
          ) : null}
        </TableCell>
        <TableCell className="pr-4 text-right whitespace-nowrap">
          {canEdit && labels.length > 0 && (
            <LabelsButton
              txnId={txn.id}
              labels={labels}
              current={{ classId: txn.classId, locationId: txn.locationId, tagIds: txn.tags.map((t) => t.labelId) }}
              locked={locked}
              subject={rowLabel}
            />
          )}
          <NotesButton
            transactionId={txn.id}
            description={txn.description}
            subject={rowLabel}
            notes={txn.notes}
            canWrite={canEdit}
          />
          <DocumentsButton
            transactionId={txn.id}
            description={txn.description}
            subject={rowLabel}
            documents={txn.documents}
            locked={locked}
            canEdit={canEdit}
          />
          {hasLines ? (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              aria-controls={open ? `entry-${txn.id}` : undefined}
              aria-label={`${open ? "Hide" : "Show"} the journal entry for ${rowLabel}`}
              className="text-muted-foreground"
            >
              <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
            </Button>
          ) : null}
        </TableCell>
      </TableRow>
      {open && hasLines && txn.journalEntry && (
        <TableRow id={`entry-${txn.id}`} className={cn("bg-muted/50 hover:bg-muted/50", isLast && "border-b-0")}>
          <TableCell colSpan={6} className="px-4 py-3 whitespace-normal">
            <div className="mb-2 flex items-center justify-between gap-4">
              <div className="text-xs font-medium text-muted-foreground">
                Journal entry
                {txn.journalEntry.memo ? (
                  <span className="ml-2 font-normal tracking-normal normal-case">
                    · {txn.journalEntry.memo}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {/* Closed period: the category moves by a correcting entry dated today (S34). */}
                {canEdit && locked && !isTransfer && !isReversed && catLine && shown && !isSplit && (
                  <ReclassifyButton
                    lineId={catLine.id}
                    current={shown}
                    options={bankLine ? categoryOptions.filter((o) => o.id !== bankLine.account.id) : categoryOptions}
                    description={txn.description}
                    subject={rowLabel}
                  />
                )}
                {editable && hasBankTwin && <MergeTwinButton transactionId={txn.id} label={txn.description} subject={rowLabel} />}
                {/* Not on a reversed entry or a reversal: neither can be one
                    half of a transfer (lib/transfers.ts → halfProblem). */}
                {editable && !isTransfer && !isReversed && !txn.journalEntry.reversesId && !CARD_CHARGE_SOURCES.includes(txn.source) && (
                  <MatchTransferButton txnId={txn.id} description={rowLabel} />
                )}
                {editable && isTransfer && (
                  <UnmatchTransferButton txnId={txn.id} description={rowLabel} />
                )}
                {/* In a closed period too: Reverse, dated today, is how an entry
                    there is cancelled. A pending charge is replaced when it
                    settles, so it has none of these. */}
                {canEdit && !txn.isPending && (
                  <EntryActions
                    entryId={txn.journalEntry.id}
                    memo={txn.journalEntry.memo}
                    alreadyReversed={txn.journalEntry.reversedBy !== null}
                    isReversal={txn.journalEntry.reversesId !== null}
                    isTransfer={isTransfer}
                    notes={txn.notes.length}
                    canRecur={txn.canRecur}
                    locked={locked}
                    label={rowLabel}
                  />
                )}
              </div>
            </div>
            <Table className="max-w-2xl" aria-label={`Journal entry for ${rowLabel}`}>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="h-7 pl-0 text-xs font-medium text-muted-foreground">
                    Account
                  </TableHead>
                  <TableHead className="h-7 w-28 text-right text-xs font-medium text-muted-foreground">
                    Debit
                  </TableHead>
                  <TableHead className="h-7 w-28 pr-0 text-right text-xs font-medium text-muted-foreground">
                    Credit
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((l) => (
                  <TableRow key={l.id} className="border-b-0 hover:bg-transparent">
                    <TableCell className="py-1 pl-0">
                      <span className="mr-2 text-muted-foreground">{l.account.code}</span>
                      <span className={l.debitCents > 0 ? undefined : "pl-3"}>{l.account.name}</span>
                    </TableCell>
                    <TableCell className="py-1 text-right font-mono">
                      {l.debitCents > 0 ? formatUSD(l.debitCents) : ""}
                    </TableCell>
                    <TableCell className="py-1 pr-0 text-right font-mono">
                      {l.creditCents > 0 ? formatUSD(l.creditCents) : ""}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}
