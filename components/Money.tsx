import { formatMoney } from "@/lib/currency";
import { formatUSD } from "@/lib/money";

/**
 * An amount as the ledger shows it — a negative in parentheses — with
 * "minus" said to a screen reader, which at its default punctuation reads
 * "(12,400.00)" as twelve thousand four hundred: a loss heard as a profit
 * (R-M54). Copying it still copies the parentheses.
 *
 * `cents` in minor units; `currency` for a foreign balance (formatMoney),
 * else USD; `signed` as formatUSD's, whose "−" is read as minus already.
 * Server-safe: no hooks.
 */
export default function Money({
  cents,
  currency,
  signed,
}: {
  cents: number;
  currency?: string;
  signed?: boolean | "always";
}) {
  const foreign = currency && currency.toUpperCase() !== "USD" ? currency : null;
  if (cents >= 0 || (signed && !foreign)) return <>{foreign ? formatMoney(cents, foreign) : formatUSD(cents, { signed })}</>;
  const text = foreign ? formatMoney(cents, foreign) : formatUSD(cents);
  return (
    <>
      <span className="sr-only">minus </span>
      <span aria-hidden="true">(</span>
      {text.slice(1, -1)}
      <span aria-hidden="true">)</span>
    </>
  );
}
