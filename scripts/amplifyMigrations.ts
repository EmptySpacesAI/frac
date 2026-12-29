// Writes prisma/migrations out as migrations/<time>_<name>.sql, the one place
// Amplify's deploy looks (docs/amplify.md). Prisma's folder stays the source;
// what this writes is never committed.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const FROM = "prisma/migrations";
const TO = "migrations";

rmSync(TO, { recursive: true, force: true });
mkdirSync(TO);
const names = readdirSync(FROM, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
// Amplify orders migrations by their time and wants each one's to be its own.
// Two of ours share one, and the first was named before the rest had any: a
// time not after the last one's becomes the second after it. A migration's
// name here depends only on those before it, so adding one renames none.
let last = 20260101000000;
for (const name of names) {
  const [, time, rest] = /^(\d+)_(\w+)$/.exec(name) ?? [];
  if (!time) throw new Error(`${name}: a migration is named <time>_<name>.`);
  last = Number(time) > last ? Number(time) : last + 1;
  if (last % 100 > 59) throw new Error(`${name}: too many migrations share its time.`);
  // Amplify runs each file inside a transaction, where Postgres refuses
  // CONCURRENTLY. The plain form locks the table while it builds, which at the
  // size the free database can reach is a moment.
  const sql = readFileSync(`${FROM}/${name}/migration.sql`, "utf8").replace(/\b(CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\s+CONCURRENTLY\b/gi, "$1");
  writeFileSync(`${TO}/${last}_${rest}.sql`, sql);
}
console.log(`${names.length} migrations written to ${TO}/`);
