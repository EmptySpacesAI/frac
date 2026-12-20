import Link from "next/link";
import { Button } from "@/components/ui/button";
import { fiscalYearLabel } from "@/lib/fiscalYear";

/** The fiscal years a report can be opened for, as links: `href` takes the year's name. */
export default function YearNav({
  years,
  year,
  current,
  fiscalStart,
  href,
}: {
  years: number[];
  year: number;
  /** The year in progress, marked "to date". Leave it out where that says nothing. */
  current?: number;
  fiscalStart: number;
  href: (year: number) => string;
}) {
  return (
    <nav aria-label="Year" className="inline-flex flex-wrap rounded-md border">
      {years.map((y) => (
        <Button
          key={y}
          variant="ghost"
          size="sm"
          asChild
          // Underlined as well as filled: the fill alone was 1.10:1 on the page (R-L88).
          className={
            y === year
              ? "rounded-none bg-muted font-medium underline decoration-2 underline-offset-4 first:rounded-l-md last:rounded-r-md"
              : "rounded-none first:rounded-l-md last:rounded-r-md"
          }
        >
          <Link href={href(y)} aria-current={y === year ? "page" : undefined}>
            {fiscalYearLabel(y, fiscalStart)}
            {y === current ? " to date" : ""}
          </Link>
        </Button>
      ))}
    </nav>
  );
}
