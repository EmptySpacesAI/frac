import { cn } from "@/lib/utils"
import { Loader2Icon } from "lucide-react"

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    // Decorative: it sits inside a button or beside words that already say
    // what's happening, and as a live region it added "Loading" to every
    // button's name (D2-26).
    <Loader2Icon data-slot="spinner" aria-hidden className={cn("size-4 animate-spin", className)} {...props} />
  )
}

export { Spinner }
