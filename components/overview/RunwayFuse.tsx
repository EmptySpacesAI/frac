import { formatRunway, type Runway } from "@/lib/runway";
import { cn } from "@/lib/utils";

// The next two years, one cell a month, lit for as long as the cash lasts:
// runway read at a glance, against the horizon a round is planned on. Under
// six months it turns negative, under twelve a warning, and with no burn at
// all it is positive, like the ∞ above it; the figure says the same in words,
// so the colour is never the only signal.
const SPAN = 24;

export default function RunwayFuse({ runway }: { runway: Runway }) {
  const months = runway.kind === "months" ? runway.months : runway.kind === "infinite" ? Infinity : 0;
  const tone =
    runway.kind === "infinite" ? "bg-positive" : months < 6 ? "bg-negative" : months < 12 ? "bg-warning" : "bg-foreground";
  const label =
    runway.kind === "infinite"
      ? "Runway: no burn last month"
      : runway.kind === "out"
        ? "Runway: out of cash"
        : runway.kind === "unknown"
          ? runway.noBank
            ? "Runway: no bank in the books yet"
            : "Runway: not enough history yet"
          : // Past the longest runway there is a figure for, the figure's own words ("120+ mo").
            runway.outDate === null
            ? `Runway: ${formatRunway(runway)}, past the next ${SPAN} months`
            : `Runway: ${months.toFixed(1)} of the next ${SPAN} months${months > SPAN ? " and beyond" : ""}`;

  return (
    <div role="img" aria-label={label}>
      <div className="flex gap-0.5">
        {Array.from({ length: SPAN }, (_, i) => {
          const fill = Math.max(0, Math.min(1, months - i));
          return (
            <div key={i} className={cn("h-5 flex-1 bg-muted", i % 12 === 11 && i < SPAN - 1 && "mr-1")}>
              {fill > 0 && <div className={cn("h-full", tone)} style={{ width: `${fill * 100}%` }} />}
            </div>
          );
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-muted-foreground" aria-hidden>
        <span>Now</span>
        <span>12 mo</span>
        <span>{months > SPAN ? "24 mo +" : "24 mo"}</span>
      </div>
    </div>
  );
}
