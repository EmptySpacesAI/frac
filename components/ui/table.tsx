import * as React from "react"
import { cn } from "@/lib/utils"

// With an `aria-label`, the scroll container is a named, focusable region, so
// a keyboard user can scroll the Amount/Balance columns into view at a narrow
// width (M45). Without one it's a plain wrapper: a region takes its name only
// from the author, so an unlabelled one was a tab stop announced as nothing
// (R-M49) — label the tables that can be wider than their card. No "use
// client": nothing here needs the browser, and as a client component every
// row and cell of a 20,000-line ledger was hydrated (sweep S20). The table
// takes the same name, so a screen reader's list of tables doesn't show it as
// unnamed.
function Table({ className, "aria-label": ariaLabel, ...props }: React.ComponentProps<"table">) {
  return (
    <div
      data-slot="table-container"
      role={ariaLabel ? "region" : undefined}
      aria-label={ariaLabel}
      tabIndex={ariaLabel ? 0 : undefined}
      // Inset: the Card around a table clips anything drawn outside it (D2-6).
      className="relative w-full overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <table
        data-slot="table"
        aria-label={ariaLabel}
        className={cn("w-full caption-bottom text-sm", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-10 px-2 text-left align-middle font-medium whitespace-nowrap text-foreground [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

// The cell that names its row (an account, a customer, a month), so moving
// down a column of figures says which row each one belongs to. It looks like
// any other cell: a th is bold and centred unless told otherwise.
function TableRowHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      scope="row"
      data-slot="table-row-head"
      className={cn(
        "p-2 text-left align-middle font-normal whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableRowHead,
}
