import { revalidatePath } from "next/cache";

// After any mutation to the books. Every page under the app shell is dynamic
// and reads the ledger, so one layout-wide revalidation is the honest scope —
// and one call instead of twelve (M37). A server action that calls this
// returns the fresh tree with its response; clients must not also
// router.refresh(), which would render the page a second time.
export function revalidateBooks(): void {
  revalidatePath("/", "layout");
}
