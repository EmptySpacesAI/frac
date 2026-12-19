// Re-writes every workspace's bank tokens through lib/settings.ts, so the ones
// stored before BOOKS_DATA_KEY existed become ciphertext. Idempotent: an
// already-encrypted token is decrypted and re-encrypted under the current key.
// Not a key-rotation tool: lib/crypto.ts reads one key, so under a new key the
// old ciphertext can't be read and this stops at the first token. To rotate,
// set the new key and re-save each bank's token in Integrations (A7-18).
//
//   BOOKS_DATA_KEY=… pnpm tsx scripts/encryptSecrets.ts
import { systemDb, workspaceDb } from "../lib/db";
import { dataKey } from "../lib/crypto";
import { updateWorkspaceSettings, workspaceSettings } from "../lib/settings";

(async () => {
  if (!dataKey()) {
    console.error("BOOKS_DATA_KEY is not set; nothing to encrypt with.");
    process.exit(2);
  }
  const workspaces = await systemDb.workspace.findMany({ select: { id: true, slug: true } });
  let rewritten = 0;
  for (const w of workspaces) {
    const db = workspaceDb(w.id);
    const s = await workspaceSettings(db);
    const patch = {
      ...(s.brexUserToken ? { brexUserToken: s.brexUserToken } : {}),
      ...(s.meowApiKey ? { meowApiKey: s.meowApiKey } : {}),
      ...(s.wiseApiToken ? { wiseApiToken: s.wiseApiToken } : {}),
      ...(s.rampClientSecret ? { rampClientSecret: s.rampClientSecret } : {}),
      ...(s.mercuryApiToken ? { mercuryApiToken: s.mercuryApiToken } : {}),
      ...(s.simplefinAccessUrl ? { simplefinAccessUrl: s.simplefinAccessUrl } : {}),
    };
    if (Object.keys(patch).length === 0) continue;
    await updateWorkspaceSettings(db, patch);
    rewritten++;
    console.log(`${w.slug}: ${Object.keys(patch).join(", ")} re-encrypted`);
  }
  console.log(`${rewritten} workspace(s) rewritten.`);
  await systemDb.$disconnect();
})();
