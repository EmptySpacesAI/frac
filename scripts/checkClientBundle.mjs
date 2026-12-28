// After `next build`: fails when server-only code reached the browser (R-H1).
// A client component importing a value from a lib/ module that imports lib/db
// ships the Prisma client to the browser, whose stub throws on load — the
// runway page was down that way for two weeks with every check green. Plain
// `import "server-only"` can't guard lib/db: the verify scripts import it
// outside Next, where that package throws. So the built chunks are read
// instead, for things only the server should hold.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = ".next/static";
// Not secret names in general: Better Auth's client names BETTER_AUTH_SECRET in
// an env getter that holds no value.
const MARKERS = ["PrismaClient", "set_config('app.workspace_id'", "BOOKS_DATA_KEY", "ANTHROPIC_API_KEY", "api.anthropic.com"];

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (name.endsWith(".js")) yield path;
  }
}

let bad = 0;
let read = 0;
for (const file of files(ROOT)) {
  read++;
  const text = readFileSync(file, "utf8");
  for (const marker of MARKERS) {
    if (text.includes(marker)) {
      console.error(`${file}: contains ${marker} — a client component imports server code.`);
      bad++;
    }
  }
}
if (bad > 0) process.exit(1);
// A build that put its chunks somewhere else would otherwise pass by reading nothing.
if (read === 0) {
  console.error(`${ROOT}: no .js files found. Run this after \`next build\`, from the repository root.`);
  process.exit(1);
}
console.log(`client bundles: no server code in ${read} files`);
