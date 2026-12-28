import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { middleware } from "../middleware";
import { REFERRAL_COOKIE, recordSignup } from "../lib/auth/referral";

async function verify() {
  process.env.APP_BASE_URL = "https://my.usefrac.app";
  const url = new URL("/login?mode=sign-up&utm_source=usefrac.app&utm_medium=referral&utm_campaign=frac&utm_content=%2Fai%2Fconnect", process.env.APP_BASE_URL);
  const visit = async (referer = "https://usefrac.app/") => {
    const response = await middleware(new NextRequest(url, { headers: { referer } }));
    return response.cookies.get(REFERRAL_COOKIE);
  };
  assert.equal(await visit(), undefined);
  url.searchParams.set("measure", "1");
  assert.equal(await visit("https://usefrac.app.invalid/"), undefined);
  const cookie = await visit();
  assert.equal(cookie?.value, "/ai/connect");
  assert.ok(cookie.httpOnly && cookie.secure && cookie.maxAge === 3600);
  url.searchParams.set("utm_content", "/?email=private");
  assert.equal(await visit(), undefined);
  const output: string[] = [];
  const original = console.info;
  try {
    console.info = (value: string) => output.push(value);
    recordSignup(null);
    recordSignup({ getCookie: () => "private" });
    recordSignup({ getCookie: () => { throw new Error("blocked"); } });
    recordSignup({ getCookie: key => key === REFERRAL_COOKIE ? cookie.value : undefined });
  } finally {
    console.info = original;
  }
  assert.deepEqual(output.map(line => JSON.parse(line)), [
    { event: "frac_signup_completed", source: "usefrac.app", page: "/ai/connect" },
  ]);
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
