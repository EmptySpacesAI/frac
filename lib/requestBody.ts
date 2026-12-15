// Request bodies read with a ceiling. A declared Content-Length over it is
// refused before anything is read; without one — a chunked upload — the bytes
// are counted as they stream, and the read stops at the ceiling. Checking the
// header alone let a chunked body of any size be buffered whole by
// `req.formData()` on a 1 GB task (R-M1, after A2-14 for the OAuth routes).

/** The body's bytes, or null when it's over `max`. */
export async function readBodyBytes(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return bytes;
}

/** A multipart form, or null when it's over `max`. Throws when the body isn't a form. */
export async function readFormData(req: Request, max: number): Promise<FormData | null> {
  const bytes = await readBodyBytes(req, max);
  if (!bytes) return null;
  return new Response(bytes, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
}
