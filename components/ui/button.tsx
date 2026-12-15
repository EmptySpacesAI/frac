import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { Slot } from "radix-ui"

// Focus is a solid outline, offset from the button (R-M48): a Flame border on
// a Flame fill can't be seen, the half-alpha halo was under 3:1, and a
// box-shadow ring is dropped entirely in Windows' forced colours, where an
// outline is kept. Destructive buttons take the destructive colour.
// `aria-disabled` looks like `disabled` but keeps focus: a focused button
// that's disabled while its action runs drops the keyboard user to the top of
// the page (R-M60). Its handler ignores a press while pending.
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // Hover keeps Ink text at 4.5:1: Flame at /80 lightens over a light
        // page (6.6:1) but darkens over Ink (3.9:1), so in dark mode it moves
        // toward Paper instead (6.7:1).
        default:
          "bg-primary text-primary-foreground hover:bg-primary/80 dark:hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_15%)]",
        outline:
          "border-border bg-background shadow-xs hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        // Red text on its own tint, at 4.5:1 on any surface (Paper, card, the
        // popover a dialog is): a deeper tint alone fell to 4.0:1 on hover, so
        // the text deepens with it, toward the foreground (light 4.8/5.4:1,
        // dark 4.7/4.8:1 at rest/hover).
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 hover:text-[color-mix(in_oklch,var(--destructive),var(--foreground)_20%)] focus-visible:outline-destructive dark:bg-destructive/15 dark:hover:bg-destructive/25",
        // Ink, underlined: Flame is never text — as text it's 3.3:1 (R-M53).
        link: "text-foreground underline underline-offset-4 hover:decoration-2",
      },
      size: {
        default:
          "h-9 gap-1.5 px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // xs and icon-xs reach 24 px to the touch through an invisible margin
        // above and below, without taking more room on the page (D2-24) — not
        // at the sides, where it would take clicks from the button next to
        // them in a row (re-sweep #3).
        xs: "relative after:absolute after:-inset-y-1 after:inset-x-0 h-6 gap-1 rounded-[min(var(--radius-md),8px)] px-2 text-xs in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1 rounded-[min(var(--radius-md),10px)] px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        lg: "h-10 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-9",
        "icon-xs":
          "relative after:absolute after:-inset-y-1 after:inset-x-0 size-6 rounded-[min(var(--radius-md),8px)] in-data-[slot=button-group]:rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-8 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-md",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
