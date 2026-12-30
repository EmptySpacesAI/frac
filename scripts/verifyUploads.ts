// Files sent by way of a bucket (lib/uploadStore.ts), against a stand-in for S3:
// what the browser sends the app no longer holds the file, the app gets the
// same file, and nobody can name a file someone else stored.
//
//   pnpm run verify:uploads
//
// Pure: no database and no AWS. That S3 holds an upload to its key and size is
// S3's own doing, and only the policy asking for it is checked here.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { checker } from "./kit";
import { postForm } from "@/lib/uploadClient";
import { collectUploads, storeUpload, type UploadOwner } from "@/lib/uploadStore";

const { counts, check } = checker();
const stored = new Map<string, Buffer>();

const s3 = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const path = decodeURIComponent(new URL(req.url!, "http://s3").pathname);
  if (req.method === "POST") {
    const form = await new Response(body, { headers: { "content-type": req.headers["content-type"]! } }).formData();
    stored.set(String(form.get("key")), Buffer.from(await (form.get("file") as File).arrayBuffer()));
    return res.writeHead(204).end();
  }
  const key = path.replace(/^\/bucket\//, "");
  if (req.method === "DELETE") {
    stored.delete(key);
    return res.writeHead(204).end();
  }
  const file = stored.get(key);
  if (!file) return res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code><Message>none</Message></Error>");
  res.writeHead(200, { "content-length": file.length }).end(file);
});

// What Amplify's firewall refuses in a request body, in every PDF Adobe's tools write.
const PDF = '%PDF-1.7\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n\u0000\u00ff';
const pdf = (name = "invoice.pdf") => new File([PDF], name, { type: "application/pdf" });
const ME: UploadOwner = { userId: "u_me" };
const MAX = 1024 * 1024;

async function main() {
  await new Promise<void>((up) => s3.listen(0, "127.0.0.1", up));
  const at = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_REGION: "us-east-1", UPLOADS_ENDPOINT: at });

  const real = globalThis.fetch;
  let refuse: Response | null = null;
  let posted: FormData | null = null;
  let asked: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url === "/api/documents/upload") {
      asked.push(String(init.body));
      return refuse ?? Response.json({ ok: true, stored: process.env.UPLOADS_BUCKET_NAME ? await storeUpload(ME) : null });
    }
    if (url.startsWith("/")) {
      posted = init.body as FormData;
      return Response.json({ ok: true });
    }
    return real(url, init);
  }) as typeof fetch;
  const form = (files: Record<string, File>) => {
    const f = new FormData();
    f.set("transactionId", "t1");
    for (const [k, v] of Object.entries(files)) f.set(k, v);
    return f;
  };
  const sent = async (f: FormData) => new Response(f).text();

  console.log("\n— without a bucket —");
  delete process.env.UPLOADS_BUCKET_NAME;
  await postForm("/api/documents", form({ file: pdf() }));
  check("the form carries the file itself", posted!.get("file") instanceof File && (await sent(posted!)).includes("adobe:ns:meta/"));
  check("…and is taken as it is", (await collectUploads(posted!, ME, MAX)) === "ok" && posted!.get("file") instanceof File);
  const claimed = new FormData();
  claimed.set("file.key", "anything");
  check("a form that names a stored file is refused", (await collectUploads(claimed, ME, MAX)) === "missing");

  console.log("\n— with one —");
  process.env.UPLOADS_BUCKET_NAME = "bucket";
  asked = [];
  await postForm("/api/documents", form({ file: pdf("März 2026.pdf") }), "a.link");
  check("the app is sent the file's name and key, and none of the file", !(await sent(posted!)).includes("adobe:ns:meta/") && !posted!.has("file"), await sent(posted!));
  check("…and the form's other fields", posted!.get("transactionId") === "t1");
  check("an upload link says which it is", asked.length === 1 && asked[0] === '{"link":"a.link"}', asked);
  const key = String(posted!.get("file.key"));
  const copy = () => {
    const f = new FormData();
    for (const [k, v] of posted!.entries()) f.set(k, v);
    return f;
  };
  check("someone else can't name it", (await collectUploads(copy(), { userId: "u_other" }, MAX)) === "missing" && stored.has(key));
  check("…nor an upload link", (await collectUploads(copy(), { link: "u_me" }, MAX)) === "missing" && stored.has(key));
  const up = copy();
  up.set("file.key", `${key}/../../other`);
  check("…and a key is only ever one of ours", (await collectUploads(up, ME, MAX)) === "missing");
  check("one over the route's limit is refused", (await collectUploads(copy(), ME, 10)) === "size");
  // An answer left unread keeps its connection, and the client has 50: the next upload would wait for ever.
  // Big, since a small one is over before anyone reads it.
  const small = stored.get(key)!;
  stored.set(key, Buffer.alloc(3 * MAX));
  for (let i = 0; i < 50; i++) await collectUploads(copy(), ME, MAX);
  stored.set(key, small);
  const mine = copy();
  const ok = await Promise.race([collectUploads(mine, ME, MAX), new Promise<string>((done) => setTimeout(() => done("hung"), 10_000))]);
  check("…and refusals don't hold up the uploads after them", ok !== "hung");
  if (ok === "hung") process.exit(1);
  const file = mine.get("file") as File;
  check("its owner gets the same file back, under its name", ok === "ok" && file.name === "März 2026.pdf" && Buffer.from(await file.arrayBuffer()).equals(Buffer.from(PDF)));
  check("…with nothing left of the key", !mine.has("file.key") && !mine.has("file.name"));
  check("…and it is gone from the bucket", !stored.has(key));
  check("so it can't be sent twice", (await collectUploads(copy(), ME, MAX)) === "missing");

  await postForm("/api/quickbooks", form({ journal: pdf("j.xlsx"), accounts: pdf("a.xlsx") }));
  const two = copy();
  check("two files both arrive", (await collectUploads(two, ME, MAX)) === "ok" && (two.get("journal") as File).name === "j.xlsx" && (two.get("accounts") as File).name === "a.xlsx");
  await postForm("/api/quickbooks", form({ journal: pdf(), accounts: pdf() }));
  check("…and are held to the limit together", (await collectUploads(copy(), ME, PDF.length + 20)) === "size");

  posted = null;
  refuse = Response.json({ ok: false, error: "no" }, { status: 401 });
  const r = await postForm("/api/documents", form({ file: pdf() }));
  check("signed out: the answer comes back, and nothing is sent", r.status === 401 && posted === null);

  console.log("\n— what the browser is allowed —");
  const { url, fields } = await storeUpload(ME);
  const policy = JSON.parse(Buffer.from(fields.Policy, "base64").toString()) as { conditions: unknown[] };
  check("one key, and no more than the largest upload", url.startsWith(at) && policy.conditions.some((c) => JSON.stringify(c) === JSON.stringify(["content-length-range", 1, 20 * 1024 * 1024])) && JSON.stringify(policy.conditions).includes(`{"key":"${fields.key}"}`), policy);
  process.env.UPLOADS_BUCKET_REGION = "us-east-1";
  const { default: config } = await import("../next.config");
  const csp = (await config.headers!())[0].headers.find((h) => h.key === "Content-Security-Policy")!.value;
  check("pages may reach that bucket and no other", csp.includes("connect-src 'self' https://bucket.s3.us-east-1.amazonaws.com;"), csp);

  s3.close();
  console.log(`\n${counts.pass} passed, ${counts.fail} failed`);
  process.exit(counts.fail ? 1 : 0);
}
main();
