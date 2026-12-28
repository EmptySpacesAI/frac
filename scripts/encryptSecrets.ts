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
import { SECRET_FIELDS, updateWorkspaceSettings, workspaceSettings, type SecretField } from "../lib/settings";

(async () => {
  if (!dataKey()) {
    console.error("BOOKS_DATA_KEY is not set; nothing to encrypt with.");
    process.exit(2);
  }
  const workspaces = await systemDb.workspace.findMany({ select: { id: true } });
  let rewritten = 0;
  for (const w of workspaces) {
    const db = workspaceDb(w.id);
    const s = await workspaceSettings(db);
    const patch: Partial<Record<SecretField, string>> = {};
    for (const f of SECRET_FIELDS) {
      const value = s[f];
      if (value) patch[f] = value;
    }
    if (Object.keys(patch).length === 0) continue;
    await updateWorkspaceSettings(db, patch);
    rewritten++;
    // By id: a slug is a company's name, and this runs where logs are kept (prisma/seed.ts says the same).
    console.log(`${w.id}: ${Object.keys(patch).join(", ")} re-encrypted`);
  }
  console.log(`${rewritten} workspace(s) rewritten.`);
  await systemDb.$disconnect();
})();
