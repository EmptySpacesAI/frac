"use client";

import { useEffect, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import type { AccountType } from "@/lib/types";

const PICKER_ID = "account-filter";

// Set as a ledger switch navigates: the new account's page mounts its own
// picker, and focus follows to it there rather than falling to the top of the
// page with the old one.
let refocus = false;

/**
 * The account picker above Transactions and an account's ledger. On
 * Transactions it narrows the list to what touched that account (?account=);
 * on a ledger it switches to the chosen account's ledger. Either way the
 * period and search carry over.
 */
export default function AccountFilter({
  accounts,
  active,
  target,
}: {
  accounts: AccountOption[];
  active: string;
  target: "transactions" | "ledger";
}) {
  const router = useRouter();
  const sp = useSearchParams();

  const options = useMemo(
    () =>
      accounts.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        type: a.type as AccountType,
      })),
    [accounts]
  );

  useEffect(() => {
    if (!refocus) return;
    refocus = false;
    document.getElementById(PICKER_ID)?.focus();
  }, [active]);

  function setAccount(value: string) {
    const params = new URLSearchParams(sp.toString());
    params.delete("page");
    if (target === "ledger") {
      refocus = true;
      router.push(`/accounts/${value}?${params.toString()}`);
      return;
    }
    if (value) params.set("account", value);
    else params.delete("account");
    router.replace(`/transactions?${params.toString()}`);
  }

  return (
    <AccountCombobox
      id={PICKER_ID}
      accounts={options}
      value={active}
      onChange={setAccount}
      emptyOption={target === "transactions" ? "All accounts" : undefined}
      aria-label={target === "transactions" ? "Filter by account" : "Switch account"}
      className="w-full sm:w-72"
    />
  );
}
