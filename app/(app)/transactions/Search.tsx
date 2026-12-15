"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Search as SearchIcon } from "lucide-react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";

export default function Search({ q, label = "Search description, memo or amount" }: { q: string; label?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [search, setSearch] = useState(q);
  // Read inside the timeout, so the URL built is from the params current
  // then, not the ones captured when the effect last ran.
  const spRef = useRef(sp);
  spRef.current = sp;
  // What this box last put in the URL. A `q` that differs came from outside —
  // Back, the sidebar link — and the box follows it rather than going on
  // showing a search the list no longer applies (S52). The page hands `q` back
  // trimmed, so it's compared trimmed: "google " coming back as "google" is
  // this box's own search, and resetting to it would eat the space just typed
  // and anything typed since (R-H10).
  const pushed = useRef(q);
  useEffect(() => {
    if (q !== pushed.current.trim()) {
      pushed.current = q;
      setSearch(q);
    }
  }, [q]);

  useEffect(() => {
    // Nothing to do when the box already says what the URL says — on mount
    // above all, where navigating to the same URL re-rendered the heaviest
    // page a second time (H15).
    if (search === (spRef.current.get("q") ?? "")) return;
    const t = setTimeout(() => {
      const params = new URLSearchParams(spRef.current.toString());
      if (search) params.set("q", search);
      else params.delete("q");
      params.delete("page");
      pushed.current = search;
      router.replace(`${pathname}?${params.toString()}`);
    }, 250);
    return () => clearTimeout(t);
  }, [search, router, pathname]);

  return (
    <InputGroup className="w-full sm:w-64">
      <InputGroupInput
        type="search"
        placeholder={`${label}…`}
        aria-label={label}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
    </InputGroup>
  );
}
