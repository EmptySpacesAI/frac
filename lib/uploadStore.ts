import { createHash, randomUUID } from "node:crypto";
import type { S3Client } from "@aws-sdk/client-s3";
import { fileBytes } from "@/lib/fileLimit";

// Where a file waits between the browser and the app, on a host whose firewall
// reads request bodies. Amplify's takes the metadata in an ordinary PDF
// (xmlns:x="adobe:ns:meta/") for cross-site scripting and answers 403 before
// the app is reached, and has no setting for it (docs/amplify.md). So the
// browser posts the file to a private bucket, and the form that follows names it.
//
// Only a way in: the file is read once, deleted, and held to every rule a
// posted one is. Without a bucket (UPLOADS_BUCKET_NAME) files are posted to
// the app, as on any other host.

/** The largest file any upload takes (lib/quickbooksImport.ts). */
const MAX_STORED_BYTES = fileBytes(20);
const MINUTES = 10;

export type StoredUpload = { url: string; fields: Record<string, string>; key: string };

/** Who may read back what they stored: a signed-in person, or an upload link. */
export type UploadOwner = { userId: string } | { link: string };

// A hash: the key is seen by the browser and in the bucket's listing, and a link is a credential.
const folder = (owner: UploadOwner) =>
  createHash("sha256").update("userId" in owner ? `user:${owner.userId}` : `link:${owner.link}`).digest("hex").slice(0, 40);

const bucket = () => process.env.UPLOADS_BUCKET_NAME || null;

export const storesUploads = (): boolean => bucket() !== null;

let made: S3Client | undefined;
async function client(): Promise<S3Client> {
  if (made) return made;
  const { S3Client } = await import("@aws-sdk/client-s3");
  made = new S3Client({
    region: process.env.UPLOADS_BUCKET_REGION || process.env.AWS_REGION,
    // Local only: a stand-in for S3 (scripts/verifyUploads.ts).
    ...(process.env.NODE_ENV !== "production" && process.env.UPLOADS_ENDPOINT && { endpoint: process.env.UPLOADS_ENDPOINT, forcePathStyle: true }),
  });
  return made;
}

/** Leave to put one file in the bucket, at a key of the server's choosing, for ten minutes. */
export async function storeUpload(owner: UploadOwner): Promise<StoredUpload> {
  const { createPresignedPost } = await import("@aws-sdk/s3-presigned-post");
  const key = `${folder(owner)}/${randomUUID()}`;
  const { url, fields } = await createPresignedPost(await client(), {
    Bucket: bucket()!,
    Key: key,
    Conditions: [["content-length-range", 1, MAX_STORED_BYTES]],
    Expires: MINUTES * 60,
  });
  return { url, fields, key };
}

/** `file` is stored as `file.key` and `file.name`: what lib/uploadClient.ts puts in the form instead. */
const KEY = ".key";

/**
 * Puts the files a form names in the bucket back in it, as if they had been
 * posted. False when one isn't there, is over `max` with the rest, or isn't
 * this owner's to name.
 */
export async function collectUploads(form: FormData, owner: UploadOwner, max: number): Promise<"ok" | "missing" | "size"> {
  const named = [...form.keys()].filter((k) => k.endsWith(KEY));
  if (named.length === 0) return "ok";
  if (!storesUploads() || named.length > 2) return "missing";
  const { GetObjectCommand, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
  const s3 = await client();
  const mine = new RegExp(`^${folder(owner)}/[0-9a-f-]{36}$`);
  let total = 0;
  for (const k of named) {
    const key = form.get(k);
    if (typeof key !== "string" || !mine.test(key)) return "missing";
    const at = { Bucket: bucket()!, Key: key };
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const got = await s3.send(new GetObjectCommand(at));
      // Read even when it is too big: an answer left unread keeps one of the client's 50
      // connections, and with none left every upload hangs. The policy caps what is stored.
      bytes = new Uint8Array(await got.Body!.transformToByteArray());
      total += bytes.byteLength;
      if (total > max) return "size";
    } catch (e) {
      if ((e as { name?: string }).name === "NoSuchKey") return "missing";
      throw e;
    }
    // The bucket empties itself after a day: one left behind costs nothing.
    await s3.send(new DeleteObjectCommand(at)).catch((e: unknown) => console.error("[uploads] not deleted:", e));
    const field = k.slice(0, -KEY.length);
    const name = form.get(`${field}.name`);
    form.delete(k);
    form.delete(`${field}.name`);
    form.set(field, new File([bytes], typeof name === "string" && name ? name : "document"));
  }
  return "ok";
}
