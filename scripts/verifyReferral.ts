// The referral a sign-up carries (lib/auth/referral.ts): the middleware sets
// the cookie only for a consented visit from the marketing site to a page it
// knows, and a finished sign-up logs that page and nothing else.
//
//   pnpm run verify:referral
//
// Pure: no database, no server. Runs in CI's `check`.
import { NextRequest } from "next/server";
import { middleware } from "../middleware";
import { REFERRAL_COOKIE, recordSignup } from "../lib/auth/referral";
import { checker } from "./kit";

const { counts, check } = checker();

async function verify() {
  process.env.APP_BASE_URL = "https://my.usefrac.app";
  const url = new URL("/login?mode=sign-up&utm_source=emptyspaces.ai&utm_medium=referral&utm_campaign=frac&utm_content=%2Ffrac%2Fai%2Fconnect", process.env.APP_BASE_URL);
  const visit = async (referer = "https://emptyspaces.ai/") => {
    const response = await middleware(new NextRequest(url, { headers: { referer } }));
    return response.cookies.get(REFERRAL_COOKIE);
  };

  console.log("\n— the cookie —");
  check("a visit that didn't agree to be measured sets nothing", (await visit()) === undefined);
  url.searchParams.set("measure", "1");
  check("nor does one from a site that only starts with the marketing site's name", (await visit("https://emptyspaces.ai.invalid/")) === undefined);
  const cookie = await visit();
  check("a consented visit from the marketing site carries the page it came from", cookie?.value === "/frac/ai/connect", cookie);
  check("…for an hour, out of scripts' reach, over TLS only", cookie?.httpOnly === true && cookie.secure === true && cookie.maxAge === 3600, cookie);
  url.searchParams.set("utm_content", "/frac?email=private");
  check("a page the list doesn't know, with a query of its own, sets nothing", (await visit()) === undefined);

  console.log("\n— the sign-up event —");
  const output: string[] = [];
  const original = console.info;
  try {
    console.info = (value: string) => output.push(value);
    recordSignup(null);
    recordSignup({ getCookie: () => "private" });
    recordSignup({ getCookie: () => { throw new Error("blocked"); } });
    recordSignup({ getCookie: (key) => (key === REFERRAL_COOKIE ? cookie?.value : undefined) });
  } finally {
    console.info = original;
  }
  check(
    "only a known page is logged: not a missing cookie, an unknown value or a cookie that can't be read",
    JSON.stringify(output.map((line) => JSON.parse(line))) === JSON.stringify([{ event: "frac_signup_completed", source: "emptyspaces.ai", page: "/frac/ai/connect" }]),
    output
  );
}

verify()
  .then(() => {
    console.log(`\n${counts.pass} passed, ${counts.fail} failed\n`);
    process.exit(counts.fail ? 1 : 0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
