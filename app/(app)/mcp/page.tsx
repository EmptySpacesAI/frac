import { headers } from "next/headers";
import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { connectionEndsAt, isLiveConnection, listApiTokens } from "@/lib/apiTokens";
import { systemDb } from "@/lib/db";
import { mcpEndpoint } from "@/lib/mcp/endpoint";
import AiAccess from "./AiAccess";

export const dynamic = "force-dynamic";

export const metadata = { title: "MCP" };

export default async function McpPage() {
  const { workspace, role, userId } = await requireWorkspace();
  const [apiTokens, h, viewers] = await Promise.all([
    listApiTokens(workspace.id, { userId, role }),
    headers(),
    // A viewer's token only reads, whatever it was made with, and the role is
    // re-read on every request (lib/apiTokens.ts → authenticateApiToken): a
    // member demoted to viewer keeps a "Read & write" row that no longer is.
    systemDb.membership.findMany({ where: { workspaceId: workspace.id, role: "VIEWER" }, select: { userId: true } }),
  ]);
  const viewerIds = new Set(viewers.map((v) => v.userId));

  const now = new Date();
  const tokens = apiTokens.map((t) => ({
    id: t.id,
    name: t.name,
    access: viewerIds.has(t.owner.userId) ? ("READ" as const) : t.access,
    lastFour: t.lastFour,
    lastUsedAt: t.lastUsedAt,
    expiresAt: connectionEndsAt(t),
    expired: !isLiveConnection(t, now),
    viaOAuth: t.oauth !== null,
    ownerLabel: t.owner.userId === userId ? null : t.owner.name || t.owner.email,
  }));

  return (
    <div>
      <PageHeader
        title="MCP"
        subtitle={`Let Claude, ChatGPT, Cursor or any assistant that speaks MCP read and keep ${workspace.name}'s books.`}
      />
      <AiAccess
        workspaceId={workspace.id}
        companyName={workspace.name}
        mcpUrl={mcpEndpoint(h)}
        tokens={tokens}
        viewOnly={role === "VIEWER"}
      />
    </div>
  );
}
