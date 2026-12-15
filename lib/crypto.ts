import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Secrets at rest: the feeds' tokens and keys in WorkspaceSettings
// (lib/settings.ts SECRET_FIELDS; H13). They can
// move money — a Wise personal token has no read-only scope — and the nightly
// pg_dump carries them to S3 and onto every developer's laptop that restores
// it. AES-256-GCM under BOOKS_DATA_KEY, a 32-byte key kept in .env beside
// (not derived from) BETTER_AUTH_SECRET, so rotating one doesn't touch the
// other.
//
// Format: "enc:v2:<iv b64>:<tag b64>:<ciphertext b64>", the ciphertext bound
// to where it lives — "<workspaceId>:<field>" as GCM's additional data — so a
// token copied into another company's row, or another field, doesn't decrypt
// (A1-20). "enc:v1:" values, written before that, are unbound and still read;
// re-saving the token rewrites it as v2. Anything without the prefix is a
// value written before the key existed and is returned as is —
// so the migration is "set the key, re-save the tokens", not a data
// migration, and a missing key never makes the app unreadable. With no key
// set, writes stay plaintext; production logs a warning at startup
// (instrumentation.ts), and lib/settings.ts refuses to save a bank token.
//
//   BOOKS_DATA_KEY="$(openssl rand -base64 32)"

const PREFIX = "enc:";
const V1 = "enc:v1:";
const V2 = "enc:v2:";
// GCM's full tag. Without it Node accepts a truncated tag (DEP0182).
const TAG_BYTES = 16;

let cached: Buffer | null | undefined;

/** The key from the environment, or null when it isn't set. Throws on a malformed one. */
export function dataKey(): Buffer | null {
  if (cached !== undefined) return cached;
  const raw = process.env.BOOKS_DATA_KEY?.trim();
  if (!raw) return (cached = null);
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("BOOKS_DATA_KEY must be 32 bytes, base64-encoded: openssl rand -base64 32");
  }
  return (cached = key);
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

/**
 * Encrypts when a key is set; otherwise returns the plaintext unchanged.
 * `context` binds the ciphertext to where it is stored ("<workspaceId>:<field>");
 * decrypting it anywhere else fails.
 */
export function encryptSecret(plain: string, context?: string): string {
  const key = dataKey();
  if (!key) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  if (context) cipher.setAAD(Buffer.from(context, "utf8"));
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${context ? V2 : V1}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

let plaintextWarned = false;

/**
 * Decrypts an "enc:" value; passes a plaintext one through. An encrypted
 * value with no key set throws — that is a misconfigured box, and a token
 * that reads as ciphertext would only produce a confusing 401 from the bank.
 */
export function decryptSecret(value: string, context?: string): string {
  if (!isEncrypted(value)) {
    // With a key installed, a plaintext token was written around the app
    // (straight into the database): still used, and said once in the log.
    if (dataKey() && !plaintextWarned) {
      plaintextWarned = true;
      console.warn("[crypto] a stored credential is plaintext though BOOKS_DATA_KEY is set — run scripts/encryptSecrets.ts");
    }
    return value;
  }
  const key = dataKey();
  if (!key) {
    throw new Error("A stored credential is encrypted but BOOKS_DATA_KEY is not set. See docs/database.md → \"Secrets at rest\".");
  }
  const bound = value.startsWith(V2);
  if (!bound && !value.startsWith(V1)) throw new Error("Unknown encrypted value format.");
  if (bound && !context) throw new Error("This credential is bound to where it is stored; read it from there.");
  const [iv, tag, ct] = value.slice(V1.length).split(":");
  if (!iv || !tag || !ct) throw new Error("Malformed encrypted value.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"), { authTagLength: TAG_BYTES });
  if (bound) decipher.setAAD(Buffer.from(context!, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}

/** For tests: forget the cached key so a changed env var is read again. */
export function resetDataKeyCache(): void {
  cached = undefined;
}
