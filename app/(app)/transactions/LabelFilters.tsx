"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LABEL_WORDS, NO_LABEL, type LabelKind, type LabelOption } from "@/lib/labelKinds";

const ALL = "all";
const KINDS: Array<{ kind: LabelKind; param: "class" | "location" | "tag" }> = [
  { kind: "CLASS", param: "class" },
  { kind: "LOCATION", param: "location" },
  { kind: "TAG", param: "tag" },
];

/**
 * One picker per list the company keeps; none for a list it doesn't. The rest
 * of the filters carry over, as in AccountFilter.
 */
export default function LabelFilters({ labels, active }: { labels: LabelOption[]; active: { class?: string; location?: string; tag?: string } }) {
  const router = useRouter();
  const sp = useSearchParams();
  return KINDS.map(({ kind, param }) => {
    // An archived one is offered only while it is the filter.
    const options = labels.filter((l) => l.kind === kind && (!l.isArchived || l.id === active[param]));
    if (options.length === 0) return null;
    const { one, many } = LABEL_WORDS[kind];
    return (
      <Select
        key={param}
        value={active[param] ?? ALL}
        onValueChange={(v) => {
          const params = new URLSearchParams(sp.toString());
          params.delete("page");
          if (v === ALL) params.delete(param);
          else params.set(param, v);
          router.replace(`/transactions?${params.toString()}`);
        }}
      >
        <SelectTrigger className="max-w-full sm:max-w-44" aria-label={`Filter by ${one}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper">
          <SelectItem value={ALL}>All {many}</SelectItem>
          {kind !== "TAG" && <SelectItem value={NO_LABEL}>No {one}</SelectItem>}
          {options.map((l) => (
            <SelectItem key={l.id} value={l.id}>
              {l.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  });
}
