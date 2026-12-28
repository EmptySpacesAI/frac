import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

// Focus is a solid outline in the ring's blue, offset from the button
// (R-M48): a border in the button's own colour can't be seen on its fill, a
// half-alpha halo was under 3:1, and a box-shadow ring is dropped entirely in
// Windows' forced colours, where an outline is kept. Destructive buttons take
// the destructive colour.
// `aria-disabled` looks like `disabled` but keeps focus: a focused button
// that's disabled while its action runs drops the keyboard user to the top of
// the page (R-M60). Its handler ignores a press while pending.
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // Ink with white type in light, Flame with Ink type in dark
        // (app/globals.css). Hover keeps the type above 4.5:1 in both: Ink
        // at /80 lightens over a white page (9.1:1), but Flame at /80 would
        // darken over the dark page, so there it moves toward the
        // foreground instead (8.1:1).
        default:
          "bg-primary text-primary-foreground hover:bg-primary/80 dark:hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_15%)]",
        outline:
          "border-border bg-background shadow-xs hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/10 dark:hover:bg-input/25",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        // Red text on its own tint, at 4.5:1 on any surface (the page, a
        // card, the popover a dialog is): a deeper tint alone fell under it on
        // hover, so the text deepens with it, toward the foreground (light
        // 5.0/5.3:1 on white, dark 4.7/4.8:1 on a dialog, at rest/hover).
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 hover:text-[color-mix(in_oklch,var(--destructive),var(--foreground)_20%)] focus-visible:outline-destructive dark:bg-destructive/15 dark:hover:bg-destructive/25",
        // The foreground, underlined: Flame is never text — on white it's
        // 3.3:1 (R-M53).
        link: "text-foreground underline underline-offset-4 hover:decoration-2",
      },
      size: {
        default:
          "h-9 gap-1.5 px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // xs and icon-xs are 21 px tall (size-6 at this theme's --spacing).
        // An invisible margin above and below takes them to 28 px to the
        // touch without more room on the page (D2-24). xs gets none at the
        // sides, where it would take clicks from the button next to it in a
        // row (re-sweep #3); icon-xs, 21 px wide too, gets half a step each
        // side to reach 24 px, which is less than the gap a row leaves
        // between two of them.
        xs: "relative after:absolute after:-inset-y-1 after:inset-x-0 h-6 gap-1 rounded-[min(var(--radius-md),8px)] px-2 text-xs in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1 rounded-[min(var(--radius-md),10px)] px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        lg: "h-10 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-9",
        "icon-xs":
          "relative after:absolute after:-inset-y-1 after:-inset-x-0.5 size-6 rounded-[min(var(--radius-md),8px)] in-data-[slot=button-group]:rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-8 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-md",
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
