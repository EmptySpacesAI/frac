// The small pure pieces under every request: the cap on how many scoped
// queries one request runs at a time, the key per-address limits count by,
// the cross-origin check every cookie-authenticated POST makes, and who may
// edit. No database: nothing here opens a connection.
//
//   TZ=UTC pnpm exec tsx scripts/verifyDb.ts
//
// Run it after touching lib/atOnce.ts, the cap in lib/db.ts, lib/oauthHttp.ts
// or lib/roles.ts.
import { atOnce } from "@/lib/atOnce";
import { askerOf, mayAskForReset, mayEmail } from "@/lib/auth/email";
import { addressBucket, crossOrigin, limitRefusals } from "@/lib/oauthHttp";
import { mayEdit, ROLES } from "@/lib/roles";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

/** A job that finishes when told to. */
function gate() {
  let open: () => void = () => {};
  let refuse: (e: Error) => void = () => {};
  const done = new Promise<void>((res, rej) => {
    open = res;
    refuse = rej;
  });
  return { done, open, refuse };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

async function queue() {
  console.log("\n— so many at a time, the rest in order —");
  const run = atOnce(2);
  const started: number[] = [];
  const gates = [gate(), gate(), gate(), gate(), gate()];
  const results = gates.map((g, i) =>
    run(async () => {
      started.push(i);
      await g.done;
      return i;
    }).then(
      (v) => `done ${v}`,
      (e: Error) => `threw ${e.message}`
    )
  );
  await settle();
  check("two start, three wait", started.join() === "0,1", started);
  gates[1].open();
  await settle();
  check("one finishing lets in the one that has waited longest", started.join() === "0,1,2", started);
  gates[0].refuse(new Error("boom"));
  await settle();
  check("one that throws gives its place back too", started.join() === "0,1,2,3", started);
  gates[3].open();
  await settle();
  check("…and the order holds", started.join() === "0,1,2,3,4", started);
  gates[2].open();
  gates[4].open();
  check("each caller gets its own job's answer, or its error", (await Promise.all(results)).join() === "threw boom,done 1,done 2,done 3,done 4", await Promise.all(results));

  const late = gate();
  let running = 0;
  let most = 0;
  const burst = Array.from({ length: 17 }, () =>
    run(async () => {
      most = Math.max(most, ++running);
      await late.done;
      running--;
    })
  );
  await settle();
  late.open();
  await Promise.all(burst);
  check("a page's seventeen reads at once are never more than the cap", most === 2, most);
  let sync = false;
  await run(async () => {
    sync = true;
  });
  check("with room, a job starts without waiting", sync);
  let threw = false;
  try {
    atOnce(0);
  } catch {
    threw = true;
  }
  check("a cap of none is refused", threw);

  const one = atOnce(1);
  const inner = gate();
  const outer = one(async () => {
    await inner.done;
    return "outer";
  });
  inner.open();
  check("a place is held for as long as its job runs, and no longer", (await outer) === "outer" && (await one(async () => "next")) === "next");
}

function addresses() {
  console.log("\n— the address a limit counts by —");
  check("an IPv4 address is itself", addressBucket("203.0.113.7") === "203.0.113.7");
  check("an IPv6 address is its /64", addressBucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd") === "2001:db8:1:2::/64");
  check("…so another address of the same host's block is the same key", addressBucket("2001:db8:1:2::1") === addressBucket("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
  check("…and the next /64 is another", addressBucket("2001:db8:1:3::1") !== addressBucket("2001:db8:1:2::1"));
  check("a mapped IPv4 address is the IPv4 one", addressBucket("::ffff:203.0.113.7") === "203.0.113.7");
  check("brackets and a zone are dropped", addressBucket("[fe80::1%eth0]") === "fe80:0:0:0::/64");
  const from = (ip: string) => askerOf({ headers: new Headers({ "x-forwarded-for": `198.51.100.1, ${ip}` }) });
  check("who asked for an email is counted by it: the load balancer's hop, as its /64", from("2001:db8:1:2::9") === "2001:db8:1:2::/64" && from("203.0.113.7") === "203.0.113.7");
  check("…and nobody when nothing says", askerOf(undefined) === null && askerOf({ headers: new Headers() }) === null);
  // Asking for a set-password link is counted whether or not the address has an account.
  const asks = Array.from({ length: 11 }, () => mayAskForReset("2001:db8:7:7::/64"));
  check("ten set-password links an hour may be asked for from one address, and no more", asks.filter(Boolean).length === 10 && asks[10] === false, asks);
  check("…which spends that asker's create-account links too, account or no account", !mayEmail("someone@example.test", "2001:db8:7:7::/64") && mayAskForReset(null));
}

function origins() {
  console.log("\n— a POST from another site —");
  const req = (origin?: string) => new Request("http://books.test/api/x", { method: "POST", headers: origin === undefined ? {} : { origin } });
  const before = process.env.APP_BASE_URL;
  delete process.env.APP_BASE_URL;
  check("the app's own origin is not cross-origin", !crossOrigin(req("http://books.test")));
  check("another site's is", crossOrigin(req("https://evil.example")) && crossOrigin(req("http://books.test:8080")) && crossOrigin(req("null")));
  check("no Origin at all is let through: a client that sends none has no cookie to ride", !crossOrigin(req()));
  process.env.APP_BASE_URL = "https://app.example/";
  check("behind a proxy, the public origin is the one that counts", !crossOrigin(req("https://app.example")) && crossOrigin(req("http://books.test")));
  if (before === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = before;
}

async function refusals() {
  console.log("\n— refused token requests from one address —");
  const from = (ip: string) => ({ headers: new Headers({ "x-forwarded-for": ip }) });
  const answer = (status: number) => async () => new Response(null, { status });
  let ran = 0;
  const counted = async () => {
    ran++;
    return new Response(null, { status: 400 });
  };
  for (let i = 0; i < 200; i++) await limitRefusals(from("203.0.113.50"), answer(200));
  check("requests that are answered are never counted", (await limitRefusals(from("203.0.113.50"), answer(200))).status === 200);
  for (let i = 0; i < 120; i++) await limitRefusals(from("2001:db8:9:9::" + i.toString(16)), counted);
  const next = await limitRefusals(from("2001:db8:9:9::ffff"), counted);
  check("120 refusals in a minute from one /64, and the next is 429 without being run", next.status === 429 && next.headers.get("retry-after") === "60" && ran === 120, { status: next.status, ran });
  check("…while another address is answered", (await limitRefusals(from("203.0.113.51"), answer(200))).status === 200);
  check("…and one with no address is never held", (await limitRefusals({ headers: new Headers() }, answer(400))).status === 400);
}

function roles() {
  console.log("\n— who may edit —");
  check("everyone but a viewer", ROLES.filter(mayEdit).join() === "OWNER,ACCOUNTANT,MEMBER");
}

async function main() {
  await queue();
  addresses();
  origins();
  await refusals();
  roles();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
