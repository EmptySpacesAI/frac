import Link from "next/link";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";

export const metadata = { title: "Not found" };

// Inside the app shell, like error.tsx beside it: an account, a statement or
// an invoice that isn't in this company (a link from another one, a row since
// deleted) keeps the sidebar and the way back. Without this file notFound()
// fell through to app/not-found.tsx, a bare page.
export default function AppNotFound() {
  return (
    <div>
      <PageHeader title="There&rsquo;s nothing at this address" subtitle="It may have been deleted, or it belongs to another company." />
      <Button asChild>
        <Link href="/">Go to the overview</Link>
      </Button>
    </div>
  );
}
