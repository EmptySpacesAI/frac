// Writes prisma/migrations out as migrations/<time>_<name>.sql, the one place
// Amplify's deploy looks (docs/amplify.md). Prisma's folder stays the source;
// what this writes is never committed.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const FROM = "prisma/migrations";
const TO = "migrations";

rmSync(TO, { recursive: true, force: true });
mkdirSync(TO);
const names = readdirSync(FROM, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
// The first was named before the rest had times: it goes in under one earlier than them all.
const timed = (name: string) => (name === "0_init" ? "20260101000000_init" : name);
for (const name of names) {
  if (!/^\d{14}_\w+$/.test(timed(name))) throw new Error(`${name}: a migration is named <14 digits>_<name>.`);
  // Amplify runs each file inside a transaction, where Postgres refuses
  // CONCURRENTLY. The plain form locks the table while it builds, which at the
  // size the free database can reach is a moment.
  const sql = readFileSync(`${FROM}/${name}/migration.sql`, "utf8").replace(/\b(CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\s+CONCURRENTLY\b/gi, "$1");
  writeFileSync(`${TO}/${timed(name)}.sql`, sql);
}
if (new Set(names.map((n) => timed(n).slice(0, 14))).size !== names.length) throw new Error("Two migrations share a time: Amplify orders them by it.");
console.log(`${names.length} migrations written to ${TO}/`);
