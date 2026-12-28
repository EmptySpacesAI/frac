// Every export of a "use server" file is a public POST endpoint: Next gives it
// an id, and anyone with a session cookie can call it with any arguments,
// whatever the page that renders its button shows them. So each one must ask
// who is calling before it does anything. The suites try that for a handful
// (verify:auth); this reads the source for all of them, so an action added
// without a guard fails CI instead of shipping.
//
//   pnpm run check:actions
//
// Pure: it parses the files and runs nothing. An action passes when its body
// calls one of the guards in lib/auth/workspace.ts or lib/auth/session.ts (a
// `require…` function imported from there), directly or through a function of
// its own file that does. One that must not use them is named in ALLOWED
// below, with why and what it checks instead.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "..");
const SEARCHED = ["app", "lib", "components"];
const GUARD_MODULES = new Set(["@/lib/auth/workspace", "@/lib/auth/session"]);
const GUARD_NAME = /^require[A-Z]\w*$/;

/** Actions that deliberately call no `require…` guard: file → export → why. */
const ALLOWED: Record<string, Record<string, string>> = {
  "app/oauth/authorize/actions.ts": {
    decide:
      "reads the session with getSession and answers in words when there is none: requireSession's redirect to /login would drop the authorize URL the app sent",
  },
};

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const isDirective = (s: ts.Statement | undefined, text: string) =>
  !!s && ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression) && s.expression.text === text;

type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
const isFn = (n: ts.Node | undefined): n is Fn => !!n && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n));
const exported = (n: ts.Node) => (ts.canHaveModifiers(n) ? ts.getModifiers(n) ?? [] : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** What one "use server" file exports, and which of those reach no guard. */
export function unguardedIn(file: string, source: string): { actions: string[]; unguarded: string[]; unreadable: string[] } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  // The guards this file imported, by the names it uses them under.
  const guards = new Set<string>();
  // Its own top-level functions: an action may reach the guard through one.
  const own = new Map<string, Fn>();
  const actions = new Map<string, Fn>();
  const unreadable: string[] = [];
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && GUARD_MODULES.has(s.moduleSpecifier.text)) {
      const named = s.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) if (GUARD_NAME.test((el.propertyName ?? el.name).text)) guards.add(el.name.text);
      }
    } else if (ts.isFunctionDeclaration(s) && s.name) {
      own.set(s.name.text, s);
      if (exported(s)) actions.set(s.name.text, s);
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        if (isFn(d.initializer)) {
          own.set(d.name.text, d.initializer);
          if (exported(s)) actions.set(d.name.text, d.initializer);
        } else if (exported(s)) unreadable.push(d.name.text);
      }
    } else if (ts.isExportDeclaration(s) && (s.isTypeOnly || (!!s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.every((e) => e.isTypeOnly)))) {
      // Types are erased: nothing to call.
    } else if (ts.isExportDeclaration(s) || ts.isExportAssignment(s)) {
      // `export { x } from …` or `export default`: what it runs can't be read from here.
      unreadable.push(s.getText(sf).split("\n")[0]);
    }
  }
  const reaches = (fn: Fn, seen: Set<Fn>): boolean => {
    if (seen.has(fn)) return false;
    seen.add(fn);
    let found = false;
    const visit = (n: ts.Node) => {
      if (found) return;
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const name = n.expression.text;
        const local = own.get(name);
        if (guards.has(name) || (local && reaches(local, seen))) {
          found = true;
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    if (fn.body) visit(fn.body);
    return found;
  };
  const unguarded = [...actions].filter(([, fn]) => !reaches(fn, new Set())).map(([name]) => name);
  return { actions: [...actions.keys()], unguarded, unreadable };
}

/** A function marked "use server" inside a file that isn't: an action all the same, and not one this check can follow. */
function inlineActions(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (isFn(n) && n.body && ts.isBlock(n.body) && isDirective(n.body.statements[0], "use server")) {
      out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function main() {
  const problems: string[] = [];
  const used = new Set<string>();
  let files = 0;
  let count = 0;
  for (const abs of SEARCHED.flatMap((d) => filesUnder(path.join(ROOT, d)))) {
    const file = path.relative(ROOT, abs).split(path.sep).join("/");
    const source = fs.readFileSync(abs, "utf8");
    if (!source.includes("use server")) continue;
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
    if (!isDirective(sf.statements[0], "use server")) {
      for (const at of inlineActions(file, source)) problems.push(`${at}: an inline "use server" function. Move it to an actions file, where this check reads it.`);
      continue;
    }
    files++;
    const { actions, unguarded, unreadable } = unguardedIn(file, source);
    count += actions.length;
    for (const what of unreadable) problems.push(`${file}: can't tell what \`${what}\` runs. Export each action as a function written in this file.`);
    for (const name of unguarded) {
      if (ALLOWED[file]?.[name]) used.add(`${file} ${name}`);
      else problems.push(`${file}: ${name}() reaches no require… guard from lib/auth. Call one first, or name it in ALLOWED (scripts/checkActionGuards.ts) with the reason.`);
    }
    // An exception outlives its reason quietly: one the action no longer needs is taken out.
    for (const name of Object.keys(ALLOWED[file] ?? {})) {
      if (!actions.includes(name)) problems.push(`${file}: ALLOWED names ${name}, which the file doesn't export. Remove the entry.`);
      else if (!unguarded.includes(name)) problems.push(`${file}: ALLOWED names ${name}, which now reaches a guard. Remove the entry.`);
    }
  }
  for (const file of Object.keys(ALLOWED)) {
    if (!fs.existsSync(path.join(ROOT, file))) problems.push(`ALLOWED names ${file}, which doesn't exist. Remove the entry.`);
  }
  // Finding nothing to read is a broken check, not a clean tree.
  if (files === 0 || count === 0) problems.push(`found ${files} "use server" files and ${count} actions under ${SEARCHED.join(", ")}: the search is broken.`);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error(`\n${problems.length} problem${problems.length === 1 ? "" : "s"} in ${count} server actions`);
    process.exit(1);
  }
  console.log(`${count} server actions in ${files} files each reach a guard (${used.size} allowed by name)`);
}

if (require.main === module) main();
