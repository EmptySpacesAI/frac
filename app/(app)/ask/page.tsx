import { notFound } from "next/navigation";
import PageHeader from "@/components/PageHeader";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { MessageCircleQuestion } from "lucide-react";
import { requireWorkspace } from "@/lib/auth/workspace";
import { aiConfigured, aiOn } from "@/lib/ai/config";
import Chat from "./Chat";

export const dynamic = "force-dynamic";

export const metadata = { title: "Ask" };

// A chat that answers from the books (lib/ai/chat.ts). In the sidebar only
// where AI is on; this address is still reachable where it isn't.
export default async function AskPage() {
  // Nothing in the app mentions AI on a server without a key.
  if (!aiConfigured()) notFound();
  const { db, workspace, demo } = await requireWorkspace();
  const off = demo
    ? "The demo company can't be asked questions. Your own books can."
    : (await aiOn(db))
      ? null
      : "AI is off for this company. An owner can turn it on in Settings, under General.";

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Ask" subtitle="Answers from your books. It can look things up, and change nothing." />
      {off ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MessageCircleQuestion />
              </EmptyMedia>
              <EmptyTitle>Nothing to ask here yet</EmptyTitle>
              <EmptyDescription>{off}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        // Keyed: another company's conversation never carries over.
        <Chat key={workspace.id} workspaceId={workspace.id} />
      )}
    </div>
  );
}
