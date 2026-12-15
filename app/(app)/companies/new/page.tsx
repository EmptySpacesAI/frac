import PageHeader from "@/components/PageHeader";
import CreateCompanyForm from "@/components/CreateCompanyForm";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireWorkspace } from "@/lib/auth/workspace";

export const dynamic = "force-dynamic";

export const metadata = { title: "New company" };

// A second (or third) company for someone who already has one. Separate books,
// separate bank connections, same sign-in; the sidebar switches between them.
export default async function NewCompanyPage() {
  await requireWorkspace();
  return (
    <div>
      <PageHeader title="New company" subtitle="Separate books, separate banks, same sign-in." />
      <Card className="max-w-md">
        <CardHeader>
          <CardTitle as="h2">Set up another company</CardTitle>
          <CardDescription>
            You&rsquo;ll be its owner. Switch between companies from the top of the sidebar.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CreateCompanyForm />
        </CardContent>
      </Card>
    </div>
  );
}
