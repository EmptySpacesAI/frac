import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import Money from "@/components/Money";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { formatDate, toInputDate } from "@/lib/period";
import type { ChangedItem, StatementAccount } from "@/lib/statements";

const SHOWN = 10;

/** What finished statements ticked that the books now say differently: the opening balance no longer follows from them. */
export default function ChangedItems({ account, changed }: { account: StatementAccount; changed: ChangedItem[] }) {
  if (changed.length === 0) return null;
  const money = (cents: number) => <Money cents={cents} currency={account.currency} />;
  return (
    <Alert variant="warning" className="mb-4">
      <TriangleAlert />
      <AlertTitle>
        {changed.length === 1 ? "Something" : `${changed.length} things`} already reconciled on {account.name} changed since
      </AlertTitle>
      <AlertDescription>
        <p>
          The bank&rsquo;s statement said one thing and the books now say another. Put {changed.length === 1 ? "it" : "them"} back, or undo the
          statement and reconcile it again.
        </p>
        <ul className="mt-2 grid gap-1">
          {changed.slice(0, SHOWN).map((c) => (
            <li key={c.key} className="break-words">
              {formatDate(c.date)} {c.description}, {money(c.amountCents)}, on the statement of {formatDate(c.statement)}:{" "}
              {c.now === null ? (
                "removed from this account."
              ) : (
                <Link href={`/accounts/${account.id}?from=${toInputDate(c.now.date)}&to=${toInputDate(c.now.date)}`} className="underline underline-offset-3">
                  {c.now.amountCents !== c.amountCents ? <>now {money(c.now.amountCents)}</> : <>now dated {formatDate(c.now.date)}</>}
                </Link>
              )}
            </li>
          ))}
          {changed.length > SHOWN && <li>And {changed.length - SHOWN} more.</li>}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
