import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

export const metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <Empty className="max-w-md border">
        <EmptyHeader>
          <EmptyTitle as="h1">There&rsquo;s nothing at this address</EmptyTitle>
          <EmptyDescription>The page may have moved, or the link was mistyped.</EmptyDescription>
        </EmptyHeader>
        <Button asChild>
          <Link href="/">Go to the overview</Link>
        </Button>
      </Empty>
    </main>
  );
}
