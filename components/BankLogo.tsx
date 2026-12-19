import type { SyncTarget } from "@/lib/syncWorkspace";
import { cn } from "@/lib/utils";

export const BANK_LABEL: Record<SyncTarget, string> = { brex: "Brex", ramp: "Ramp", mercury: "Mercury", meow: "Meow", wise: "Wise", simplefin: "SimpleFIN" };

// The vendors' own marks as app-icon tiles (public/logos/). Brex's is the one
// the Empty Spaces website uses; Meow's cat and Wise's flag are from their own
// sites; Ramp's mark is redrawn from that website's trace of it, on Ramp's yellow;
// Mercury's is the mark from its site's icon.svg, in its own ink on its own grey.
const LOGO: Record<SyncTarget, string> = {
  brex: "/logos/brex.svg",
  ramp: "/logos/ramp.svg",
  mercury: "/logos/mercury.svg",
  meow: "/logos/meow.svg",
  wise: "/logos/wise.svg",
  // Not SimpleFIN's mark: a plain bank, since it stands for whichever banks sit behind it.
  simplefin: "/logos/simplefin.svg",
};

// The tiles' corners are drawn at 20%; the outline keeps Meow's white one
// visible on a white card. Decorative: the bank's name is always beside it.
// max-w-none: preflight's img max-width of 100% collapses it to nothing in a
// table cell whose neighbour takes the width (the Overview's recent activity).
export default function BankLogo({ target, className }: { target: SyncTarget; className?: string }) {
  return (
    <img
      src={LOGO[target]}
      alt=""
      className={cn("max-w-none shrink-0 rounded-[20%] outline outline-foreground/10 -outline-offset-1", className)}
    />
  );
}
