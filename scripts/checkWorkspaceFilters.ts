// Fails when raw SQL touches a ledger table without naming the workspace
// (lib/db.ts → "The code's own layer"). Model calls get the filter from the
// client; SQL written by hand has to carry it, once for every table it names:
//
//   FROM "JournalLine" jl … WHERE jl."workspaceId" = current_workspace_id()
//   JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND …
//   UPDATE / DELETE … WHERE "workspaceId" = current_workspace_id()
//   INSERT INTO "AiUsage" ("workspaceId", …)
//
//   pnpm run check:workspace
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const TABLES = new Set(
  [.../TENANT_TABLES = \[([\s\S]*?)\]/.exec(readFileSync("lib/db.ts", "utf8"))![1].matchAll(/"(\w+)"/g)].map((m) => m[1])
);
const FILTER = /"workspaceId"\s*=\s*current_workspace_id\(\)/;
const NOT_ALIAS = /^(where|group|order|join|left|inner|for|on|union|set|and|having|select|values|returning|limit)$/i;

/** What is wrong with one piece of SQL, its `${…}` holes blanked. */
export function unfiltered(sql: string): string[] {
  const text = sql.replace(/--[^\n]*/g, "");
  const problems: string[] = [];
  for (const m of text.matchAll(/\b(FROM|JOIN|UPDATE|INTO)\s+(?:ONLY\s+)?(?:public\.)?"(\w+)"(?:\s+(?:AS\s+)?([a-z]\w*))?|,\s*"(\w+)"\s+[a-z]\w*(?=\s*(?:,|WHERE))/gi)) {
    const table = m[2] ?? m[4];
    if (!TABLES.has(table)) continue;
    const verb = (m[1] ?? "comma join").toUpperCase();
    if (/FOR\s+NO\s+KEY\s+$|DO\s+$|FOR\s+$/i.test(text.slice(0, m.index))) continue;
    // Its own statement or subquery: from here to the bracket that closes it.
    let depth = 0;
    let end = m.index + m[0].length;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth < 0) break;
    }
    const rest = text.slice(m.index, end);
    // The filter counts at the table's own level, not inside a subquery's.
    let level = 0;
    const flat = [...rest].filter((c) => (c === "(" ? level++ === 0 : c === ")" ? --level === 0 : level === 0)).join("");
    if (verb === "INTO") {
      if (!/^INTO\s+"\w+"\s*\([^)]*"workspaceId"/i.test(rest)) problems.push(`INSERT INTO "${table}"`);
      continue;
    }
    const alias = m[3] && !NOT_ALIAS.test(m[3]) ? m[3] : null;
    const own = alias ? new RegExp(`\\b${alias}\\.${FILTER.source}`) : new RegExp(`(?:"${table}"\\.|(?<![.\\w]))${FILTER.source}`);
    // `… OR x` beside the filter undoes it, unless the OR has brackets round it.
    if (own.test(flat) && /\bOR\b/i.test(flat.split(/\b(?:GROUP BY|ORDER BY|UNION|RETURNING)\b/i)[0])) {
      problems.push(`${verb} "${table}": an OR without brackets beside the filter`);
    }
    if (!own.test(flat)) problems.push(`${verb} "${table}"${alias ? ` ${alias}` : ""}`);
  }
  return problems;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []
  );
}

// The check itself first: it must catch what it is for.
const MUST_FAIL = [
  'SELECT 1 FROM "WorkspaceSettings" FOR UPDATE',
  'UPDATE "WorkspaceSettings" SET "syncingSince" = now()',
  'SELECT 1 FROM "JournalLine" jl JOIN "Account" a ON a."id" = jl."accountId" WHERE jl."workspaceId" = current_workspace_id()',
  'SELECT 1 FROM "Item" WHERE "id" IN (SELECT "id" FROM "Account" WHERE "workspaceId" = current_workspace_id())',
  'INSERT INTO "AiUsage" ("day") VALUES (now())',
  'DELETE FROM "Bill"',
  'SELECT 1 FROM "Bill" WHERE "workspaceId" = current_workspace_id() OR "id" = ?',
];
const missed = MUST_FAIL.filter((s) => unfiltered(s).length === 0);
if (missed.length) {
  console.error(`The check no longer catches:\n  ${missed.join("\n  ")}`);
  process.exit(1);
}

let seen = 0;
const bad: string[] = [];
// The scripts that run against real books too; the verify suites write rows on purpose.
const CLI = ["workspace", "rebuild", "recategorize", "encryptSecrets"].map((n) => `scripts/${n}.ts`);
for (const file of [...files("app"), ...files("lib"), ...CLI, "prisma/seed.ts"]) {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      const sql = ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((s) => ` ? ${s.literal.text}`).join("") : node.text;
      if (/\b(FROM|JOIN|UPDATE|INTO)\s+(public\.)?"\w+"/i.test(sql)) {
        seen++;
        const line = src.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        for (const p of unfiltered(sql)) bad.push(`${file}:${line}  ${p}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
}
if (bad.length) {
  console.error(`Raw SQL on a ledger table without "workspaceId" = current_workspace_id():\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
if (seen < 40) {
  console.error(`Only ${seen} pieces of SQL found: the check is not reading the code.`);
  process.exit(1);
}
console.log(`${seen} pieces of raw SQL, every ledger table in them held to its workspace`);
