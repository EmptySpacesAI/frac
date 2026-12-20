import Link from "next/link";
import { Button } from "@/components/ui/button";

/** The years a page can show, side by side in its header. */
export default function YearPicker({ years, year, path, label = String }: { years: number[]; year: number; path: string; label?: (year: number) => string }) {
  return (
    <nav aria-label="Year" className="inline-flex rounded-md border">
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
          <Link href={`${path}?year=${y}`} aria-current={y === year ? "page" : undefined}>
            {label(y)}
          </Link>
        </Button>
      ))}
    </nav>
  );
}
