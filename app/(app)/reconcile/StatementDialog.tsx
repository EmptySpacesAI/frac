"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import FormDialog, { DateField, TextField } from "@/components/FormDialog";
import { plainMoney, toMinorUnits } from "@/lib/currency";
import { parseMoneyInput } from "@/lib/money";
import { editStatement, startStatement } from "./actions";

/** A typed balance in the account's own minor units: yen have no cents to type. */
function parseBalance(raw: string, currency: string): number | null {
  const cents = parseMoneyInput(raw, { allowNegative: true });
  if (cents === null) return null;
  const units = toMinorUnits(cents / 100, currency);
  return Number(plainMoney(units, currency)) === cents / 100 ? units : null;
}

/** Start a statement, or fix the date or the balance of the one under way. */
export default function StatementDialog({
  workspaceId,
  account,
  endDate,
  statement,
  children,
}: {
  workspaceId: string;
  account: { id: string; name: string; currency: string; isCard: boolean };
  /** What the date starts at: the end of the next month, or the statement's own. */
  endDate: string;
  statement?: { id: string; endingCents: number };
  children: React.ReactNode;
}) {
  const router = useRouter();
  const seed = () => ({ date: endDate, balance: statement ? plainMoney(statement.endingCents, account.currency) : "" });
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  const cents = parseBalance(f.balance, account.currency);
  return (
    <FormDialog
      trigger={children}
      title={statement ? "Edit the statement" : `Reconcile ${account.name}`}
      description={statement ? "Your ticks stay." : "Have the statement open. Both are printed on it."}
      submitLabel={statement ? "Save" : "Start"}
      onOpen={() => {
        setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (cents === null) return null;
        return async () => {
          const input = { endDate: f.date, endingCents: cents };
          if (statement) return editStatement(statement.id, input);
          const r = await startStatement(workspaceId, account.id, input);
          if (r.ok) router.push(`/reconcile/${r.id}`);
          return r;
        };
      }}
    >
      <DateField required label="Statement ends on" value={f.date} onChange={(date) => setF((s) => ({ ...s, date }))} />
      <TextField
        required
        label={account.isCard ? "Balance owed on the statement" : "Ending balance on the statement"}
        value={f.balance}
        onChange={(balance) => setF((s) => ({ ...s, balance }))}
        numeric
        placeholder="1,234.50"
        error={tried && cents === null ? "Type an amount, like 1,234.50." : null}
        hint={`${account.currency === "USD" ? "" : `In ${account.currency}. `}${account.isCard ? "Put a minus before it if the card owes you." : "Put a minus before it if the account is overdrawn."}`}
      />
    </FormDialog>
  );
}
