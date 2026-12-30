import { fileBytes, fileMb } from "@/lib/fileLimit";
import { ACTION_FAILED } from "@/lib/runAction";

// Sending a file from the browser to an upload route (lib/uploadRequest.ts).

// lib/documents.ts → MAX_DOCUMENT_BYTES. The server checks again regardless.
const MAX_BYTES = fileBytes(10);

// No HEIC in either: an iPhone asked only for these hands over its own photos
// as JPEGs.
export const PHOTO_TYPES = "image/jpeg,image/png,image/webp";
export const FILE_TYPES = `application/pdf,${PHOTO_TYPES}`;

const isHeic = (f: File) => /^image\/hei[cf]/.test(f.type) || /\.hei[cf]$/i.test(f.name);

/**
 * A photo the server would refuse, as a JPEG it won't: one over the limit, which
 * some phones take, or an iPhone's HEIC, where the browser can read it (Safari
 * can). Anything else, and one that can't be read, goes as it is.
 */
export async function fit(file: File): Promise<File> {
  if (!isHeic(file) && !(file.type.startsWith("image/") && file.size > MAX_BYTES)) return file;
  try {
    const photo = await createImageBitmap(file);
    // Enough to read the small print on a long receipt.
    const scale = Math.min(1, 3000 / Math.max(photo.width, photo.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(photo.width * scale);
    canvas.height = Math.round(photo.height * scale);
    const c = canvas.getContext("2d")!;
    // A JPEG has no see-through: a screenshot's would come out black.
    c.fillStyle = "#fff";
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.drawImage(photo, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.85));
    return jpeg ? new File([jpeg], `${file.name.replace(/\.[^.]*$/, "")}.jpg`, { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}

type Stored = { ok: true; stored: { url: string; fields: Record<string, string>; key: string } | null } | { ok: false; error: string };

/**
 * Posts a form with files in it to one of the app's upload routes. Where the
 * host's firewall reads what is sent, each file goes to a bucket first and the
 * form names it (lib/uploadStore.ts). `link` is an upload link's token, for
 * its page, which has no session. An answer that isn't a route's own is one
 * that came before it: the caller reads it as it would the route's.
 */
export async function postForm(url: string, form: FormData, link?: string): Promise<Response> {
  const files = [...form.entries()].filter((e): e is [string, File] => e[1] instanceof File && e[1].size > 0);
  for (const [field, file] of files) {
    const asked = await fetch("/api/documents/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ link }),
    });
    if (!asked.ok || asked.redirected) return asked;
    const said = (await asked.json()) as Stored;
    if (!said.ok || !said.stored) break;
    const { url: bucket, fields, key } = said.stored;
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    // Last: S3 ignores what follows the file.
    body.set("file", file);
    const put = await fetch(bucket, { method: "POST", body });
    if (!put.ok) throw new Error(`The bucket answered ${put.status}.`);
    form.delete(field);
    form.set(`${field}.key`, key);
    form.set(`${field}.name`, file.name);
  }
  return fetch(url, { method: "POST", body: form });
}

/**
 * Posts one file, with the fields that say what it is for. For runAction, which toasts what went wrong.
 * `isNew` is false when the route already held this very file (receipts say so).
 */
export async function sendFile(url: string, picked: File, fields: Record<string, string> = {}): Promise<{ ok: true; id?: string; isNew?: boolean } | { ok: false; error: string }> {
  const file = await fit(picked);
  if (file.size > MAX_BYTES) return { ok: false, error: `${file.name} is over ${fileMb(10)} MB.` };
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  body.set("file", file);
  const res = await postForm(url, body);
  // A lapsed session is a 401 (or a redirect to the sign-in page), not a
  // connection problem (A5-33).
  if (res.status === 401 || (res.redirected && new URL(res.url).pathname === "/login")) {
    return { ok: false, error: "You've been signed out. Sign in again, then attach the file." };
  }
  const json = (await res.json().catch(() => null)) as { ok: true; id?: string; isNew?: boolean } | { ok: false; error: string } | null;
  return json && typeof json.ok === "boolean" ? json : { ok: false, error: ACTION_FAILED };
}
