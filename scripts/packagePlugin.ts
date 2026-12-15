// Builds the ChatGPT plugin package from plugin/ — the manifest, the MCP
// server mapping and the skills, plus the icons copied from public/brand —
// after checking it against OpenAI's submission rules, so their portal's
// validator has nothing left to say. See docs/chatgpt-plugin.md.
//
//   pnpm run plugin:package            → plugin/dist/frac-<version>.zip
//
// Needs `zip` (macOS has it). CI runs it before every deploy, for its checks
// (R-L107); the zip it makes there is thrown away — the package is uploaded
// to OpenAI's portal by hand.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "@/lib/mcp/server";

const ROOT = process.cwd();
// The one server a published plugin can name: its origin can never change
// (docs/chatgpt-plugin.md), so this is a literal, not BRAND.url, which
// follows APP_BASE_URL in whatever shell runs the packager.
const MCP_ENDPOINT = "https://my.usefrac.app/api/mcp";
const PLUGIN = path.join(ROOT, "plugin");
const DIST = path.join(PLUGIN, "dist");

// The listing's images, by the path the manifest uses → the file they are
// copied from. Square, 48 px or more; the portal shows `logo` in the
// directory and `composerIcon` beside the prompt box.
const ASSETS: Record<string, string> = {
  "./assets/logo.png": "public/brand/frac-icon.png",
  "./assets/icon.png": "public/brand/frac-icon-flame.png",
};

// developers.openai.com/plugins/deploy/submission-errors → plugin_category_unknown
const CATEGORIES = [
  "Productivity", "Creativity", "Developer Tools", "Business & Operations", "Data & Analytics", "Communication",
  "Education & Research", "Security", "Finance", "Healthcare", "Travel", "Entertainment", "Other",
];

const errors: string[] = [];
const bad = (msg: string) => errors.push(msg);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function readJson(file: string): Json {
  try {
    return obj(JSON.parse(readFileSync(path.join(PLUGIN, file), "utf8")));
  } catch (e) {
    bad(`${file}: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

function text(field: string, v: unknown, max: number, opts: { oneLine?: boolean; required?: boolean } = {}) {
  const s = str(v);
  if (!s.trim()) {
    if (opts.required !== false) bad(`${field} is required`);
    return;
  }
  if (s.length > max) bad(`${field} is ${s.length} characters; at most ${max}`);
  if (opts.oneLine && /[\r\n]/.test(s)) bad(`${field} must be one line`);
  if (/[\t\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)) bad(`${field} has a control character`);
}

function https(field: string, v: unknown, max = 1024, required = true) {
  const s = str(v);
  if (!s) {
    if (required) bad(`${field} is required`);
    return;
  }
  let u: URL | null = null;
  try { u = new URL(s); } catch { /* reported below */ }
  if (!u || u.protocol !== "https:") bad(`${field} must be an https URL: ${s}`);
  else if (u.username || u.password) bad(`${field} must not carry credentials`);
  if (s.length > max) bad(`${field} is longer than ${max}`);
}

// WCAG relative luminance and contrast ratio, as the portal checks them.
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function colour(field: string, v: unknown, against: string) {
  const s = str(v);
  if (!s) return;
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) return bad(`${field} must be #RRGGBB: ${s}`);
  const ratio = contrast(s, against);
  if (ratio < 2) bad(`${field} ${s} has ${ratio.toFixed(2)}:1 contrast against ${against}; at least 2:1`);
}

function pngSize(file: string): { w: number; h: number } | null {
  const b = readFileSync(file);
  if (b.length < 24 || b.toString("ascii", 1, 4) !== "PNG") return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function icon(field: string, v: unknown) {
  const p = str(v);
  if (!p) return bad(`${field} is required`);
  if (!p.startsWith("./")) bad(`${field} must be a ./-relative path: ${p}`);
  const source = ASSETS[p];
  if (!source) return bad(`${field} names ${p}, which scripts/packagePlugin.ts has no source for`);
  const file = path.join(ROOT, source);
  if (!existsSync(file)) return bad(`${field}: ${source} does not exist`);
  if (statSync(file).size > 5 * 1024 * 1024) bad(`${field}: ${source} is over 5 MiB`);
  const size = pngSize(file);
  if (!size) return bad(`${field}: ${source} is not a PNG`);
  if (size.w !== size.h) bad(`${field}: ${source} is ${size.w}×${size.h}, not square`);
  if (size.w < 48) bad(`${field}: ${source} is under 48 px`);
  if (size.w > 4096) bad(`${field}: ${source} is over 4096 px`);
}

/**
 * The tools the server registers, listed the way a client sees them: the
 * server built for a pretend owner with write access, over an in-memory
 * transport. Registering touches no database; only a call would. Checked
 * against what Claude's directory flags too, since this runs on every deploy:
 * a title in the annotations, and no `$ref` (an untyped parameter there —
 * lib/mcp/shared.ts → Day()). Also every argument name the tools take, at any
 * depth, for the skills' check below.
 */
async function serverTools(): Promise<{ names: Set<string>; args: Set<string> }> {
  const server = buildMcpServer({
    userId: "packager",
    email: "packager@example.invalid",
    userName: "Packager",
    workspace: { id: "packager", name: "Packager", slug: "packager" },
    role: "OWNER",
    access: "WRITE",
    db: undefined as never,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "package-plugin", version: "1.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  const args = new Set<string>();
  for (const t of tools) {
    if (!t.annotations?.title) bad(`tool ${t.name}: no annotations.title`);
    const schemas = JSON.stringify([t.inputSchema, t.outputSchema ?? null]);
    if (schemas.includes('"$ref"')) bad(`tool ${t.name}: a $ref in its schema — a zod schema object used twice in one tool`);
    propertyNames(t.inputSchema, args);
  }
  const names = new Set(tools.map((t) => t.name));
  await client.close();
  await server.close();
  return { names, args };
}

/** Every key of a `properties` object anywhere in a JSON Schema: a tool's arguments, nested ones too. */
function propertyNames(schema: unknown, into: Set<string>): void {
  if (Array.isArray(schema)) return schema.forEach((s) => propertyNames(s, into));
  if (!schema || typeof schema !== "object") return;
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && v && typeof v === "object") for (const name of Object.keys(v)) into.add(name);
    propertyNames(v, into);
  }
}

// What a skill may name in backticks besides a tool and its arguments: the
// fields and values of a tool's answer it tells the model to read. Most tools
// publish no output schema to take these from, so they are listed here.
const OUTPUT_WORDS = new Set(["next_offset", "needs_attention", "books_vs_bank", "not_enough_history"]);

type Skill = { dir: string; name: string; description: string; body: string; files: string[] };

function readSkills(pluginName: string): Skill[] {
  const root = path.join(PLUGIN, "skills");
  if (!existsSync(root)) {
    bad("plugin/skills/ is missing: a public submission needs at least one skill");
    return [];
  }
  const skills: Skill[] = [];
  for (const dir of readdirSync(root).filter((d) => !d.startsWith(".")).sort()) {
    const skillDir = path.join(root, dir);
    if (!statSync(skillDir).isDirectory()) continue;
    const file = path.join(skillDir, "SKILL.md");
    if (!existsSync(file)) {
      bad(`skills/${dir}/SKILL.md is missing`);
      continue;
    }
    if (statSync(file).size > 256 * 1024) bad(`skills/${dir}/SKILL.md is over 256 KiB`);
    const md = readFileSync(file, "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(md);
    if (!fm) {
      bad(`skills/${dir}/SKILL.md has no front matter`);
      continue;
    }
    // Plain `key: value` lines only. Anything YAML would read as more than
    // text — a leading quote or symbol, a ": " or " #" inside — is refused
    // here rather than parsed, since the portal parses it as YAML and we don't.
    const fields: Record<string, string> = {};
    for (const line of fm[1].split("\n")) {
      const m = /^([a-z][a-z0-9_-]*):[ \t]*(.*)$/.exec(line);
      if (!m) {
        bad(`skills/${dir}: front matter line isn't "key: value": ${line}`);
        continue;
      }
      const v = m[2].trim();
      if (/^["'#@\`*&!|>%{[]/.test(v) || /: | #/.test(v)) bad(`skills/${dir}: front matter ${m[1]} must be plain text (no leading quote or symbol, no ": " or " #" inside): ${v}`);
      fields[m[1]] = v;
    }
    const name = fields.name ?? "";
    const description = fields.description ?? "";
    if (name !== dir) bad(`skills/${dir}: front matter name "${name}" must match the folder`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) bad(`skills/${dir}: name must be lowercase letters, digits and single hyphens`);
    if (`${pluginName}:${name}`.length > 64) bad(`skills/${dir}: "${pluginName}:${name}" is over 64 characters`);
    if (!description) bad(`skills/${dir}: front matter needs a description`);
    if (description.length > 1024) bad(`skills/${dir}: description is ${description.length} characters; at most 1024`);
    if (/\bclaude\b/i.test(md)) bad(`skills/${dir}: names Claude — write for "the model" (OpenAI's import rule)`);
    const files = readdirSync(skillDir, { recursive: true }).map(String).filter((f) => !path.basename(f).startsWith("."));
    if (files.length > 100) bad(`skills/${dir} has ${files.length} files; at most 100`);
    for (const f of files) {
      const full = path.join(skillDir, f);
      if (statSync(full).isFile() && f !== "SKILL.md" && statSync(full).size > 1024 * 1024) bad(`skills/${dir}/${f} is over 1 MiB`);
    }
    skills.push({ dir, name, description, body: fm[2], files });
  }
  return skills;
}

async function main() {
  const manifest = readJson("plugin.json");
  const mcp = readJson("mcp.json");
  const { names: tools, args: toolArgs } = await serverTools();

  // ── plugin.json ───────────────────────────────────────────────────────────
  if (manifest.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") bad("plugin.json: $schema must be the Agent Plugins 1.0.0 plugin schema");
  const name = str(manifest.name);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) bad(`plugin.json: name "${name}" must be lowercase letters, digits and single hyphens, at most 64`);
  const version = str(manifest.version);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) bad(`plugin.json: version "${version}" must be semantic (1.0.0)`);
  text("plugin.json: description", manifest.description, 1024);
  const author = obj(manifest.author);
  text("plugin.json: author.name", author.name, 120);
  text("plugin.json: author.email", author.email, 320, { required: false });
  https("plugin.json: author.url", author.url, 2048, false);
  https("plugin.json: homepage", manifest.homepage, 2048, false);
  for (const k of Object.keys(author)) if (!["name", "email", "url"].includes(k)) bad(`plugin.json: author.${k} is not in the schema`);

  const openai = obj(obj(manifest.extensions)["com.openai"]);
  if (openai.apps || openai.hooks) bad("plugin.json: `apps` and `hooks` can't be submitted to the directory");
  const ui = obj(openai.interface);
  text("interface.displayName", ui.displayName, 30, { oneLine: true });
  if (/\b(MCP|plugin)\b/i.test(str(ui.displayName))) bad('interface.displayName must not append "MCP" or "Plugin" to the product name');
  text("interface.shortDescription", ui.shortDescription, 30, { oneLine: true });
  text("interface.longDescription", ui.longDescription, 4000);
  text("interface.developerName", ui.developerName, 80, { oneLine: true });
  if (!CATEGORIES.includes(str(ui.category))) bad(`interface.category "${str(ui.category)}" must be one of: ${CATEGORIES.join(", ")}`);
  const caps = Array.isArray(ui.capabilities) ? ui.capabilities : [];
  if (caps.length > 20) bad("interface.capabilities: at most 20");
  caps.forEach((c, i) => text(`interface.capabilities[${i}]`, c, 120, { oneLine: true }));
  for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) https(`interface.${k}`, ui[k]);
  const prompts = Array.isArray(ui.defaultPrompt) ? ui.defaultPrompt : ui.defaultPrompt ? [ui.defaultPrompt] : [];
  if (prompts.length > 3) bad("interface.defaultPrompt: at most three");
  if (new Set(prompts).size !== prompts.length) bad("interface.defaultPrompt: prompts must be unique");
  prompts.forEach((p, i) => {
    text(`interface.defaultPrompt[${i}]`, p, 128, { oneLine: true });
    if (/@/.test(str(p))) bad(`interface.defaultPrompt[${i}] must not @-mention the plugin`);
  });
  colour("interface.brandColor", ui.brandColor, "#FFFFFF");
  colour("interface.brandColorDark", ui.brandColorDark, "#212121");
  icon("interface.logo", ui.logo);
  icon("interface.composerIcon", ui.composerIcon);
  for (const k of ["logoDark", "composerIconDark"]) if (ui[k]) icon(`interface.${k}`, ui[k]);
  if (Array.isArray(ui.screenshots) && ui.screenshots.length) bad("interface.screenshots: the directory shows none, and a plugin without UI must not send any");
  // Pricing and comparisons are rejected in listing text.
  for (const [k, v] of Object.entries({ shortDescription: ui.shortDescription, longDescription: ui.longDescription })) {
    if (/\b(free|pricing|subscriptions?|discounts?|free trial|better than|unlike)\b/i.test(str(v))) bad(`interface.${k} mentions pricing or compares with others, which the guidelines refuse`);
  }

  const onboarding = str(openai.onboardingSkill);
  if (onboarding && !existsSync(path.join(PLUGIN, onboarding))) bad(`onboardingSkill ${onboarding} does not exist`);

  const review = obj(openai.review);
  if ("test_credentials" in review || "reviewer_instructions" in review) bad("review: credentials and reviewer instructions go in the portal's form, never the package");
  const cases = obj(review.test_cases);
  const positive = Array.isArray(cases.positive) ? cases.positive.map(obj) : [];
  const negative = Array.isArray(cases.negative) ? cases.negative.map(obj) : [];
  if (positive.length !== 5) bad(`review.test_cases.positive: exactly five, found ${positive.length}`);
  if (negative.length !== 3) bad(`review.test_cases.negative: exactly three, found ${negative.length}`);
  positive.forEach((c, i) => {
    text(`positive[${i}].description`, c.description, 4000);
    text(`positive[${i}].prompt`, c.prompt, 4000);
    text(`positive[${i}].expected_behavior`, c.expected_behavior, 4000);
    const triggered = str(c.tools_triggered);
    if (!triggered) bad(`positive[${i}].tools_triggered is required`);
    for (const t of triggered.split(",").map((s) => s.trim()).filter(Boolean)) if (!tools.has(t)) bad(`positive[${i}] names a tool the server has no "${t}"`);
  });
  negative.forEach((c, i) => {
    text(`negative[${i}].description`, c.description, 4000);
    text(`negative[${i}].prompt`, c.prompt, 4000);
  });
  https("review.demo_recording_url", review.demo_recording_url, 2048, false);
  if (typeof review.commerce !== "boolean") bad("review.commerce must be true or false");

  const publication = obj(openai.publication);
  const countries = Array.isArray(publication.countries) ? publication.countries : [];
  for (const c of countries) if (!/^[A-Z]{2}$/.test(str(c))) bad(`publication.countries: "${String(c)}" is not an uppercase country code`);
  text("publication.release_notes", publication.release_notes, 4000, { required: false });

  // ── mcp.json ──────────────────────────────────────────────────────────────
  if (mcp.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json") bad("mcp.json: $schema must be the Agent Plugins 1.0.0 MCP schema");
  const servers = Object.entries(obj(mcp.mcpServers));
  if (servers.length !== 1) bad(`mcp.json: exactly one server (the portal connects one per plugin), found ${servers.length}`);
  for (const [serverName, s] of servers) {
    const server = obj(s);
    if (!serverName.trim()) bad("mcp.json: a server needs a name");
    if (server.type !== "streamable-http") bad(`mcp.json: ${serverName}.type must be streamable-http`);
    const url = str(server.url);
    if (url !== MCP_ENDPOINT) bad(`mcp.json: ${serverName}.url is ${url}; the endpoint is ${MCP_ENDPOINT}`);
    if (Object.keys(obj(server.headers)).length) bad(`mcp.json: ${serverName}.headers must be empty — a public submission refuses them`);
    const auth = obj(obj(obj(server.extensions)["com.openai"]).auth);
    if (auth.type !== "oauth") bad(`mcp.json: ${serverName} must declare OAuth; the endpoint takes no other credential`);
    const client = obj(auth.client);
    if (client.mode !== "dcr") bad(`mcp.json: ${serverName} registers by DCR (lib/oauth.ts has no CIMD); client.mode must be dcr`);
    if ("clientId" in client || "clientSecret" in auth || "clientSecret" in client) bad(`mcp.json: ${serverName} must carry no client id or secret with DCR`);
  }
  if (/secret/i.test(readFileSync(path.join(PLUGIN, "mcp.json"), "utf8"))) bad("mcp.json mentions a secret");

  // ── skills ────────────────────────────────────────────────────────────────
  const skills = readSkills(name);
  if (!skills.length) bad("at least one skill is required");
  const seen = new Set<string>();
  for (const s of skills) {
    if (seen.has(s.name)) bad(`two skills named ${s.name}`);
    seen.add(s.name);
    // A tool or argument named in backticks must be one the server has: a
    // typo here sends the model looking for something that doesn't exist.
    for (const m of s.body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
      if (tools.has(m[1]) || toolArgs.has(m[1]) || OUTPUT_WORDS.has(m[1])) continue;
      bad(`skills/${s.dir} names \`${m[1]}\`, which is neither a tool, an argument of one, nor a field of an answer`);
    }
    if (/\b(prefer (this|frac) over|instead of other (plugins|tools)|do not use other)\b/i.test(s.body)) bad(`skills/${s.dir} steers tool choice away from other plugins, which the guidelines refuse`);
  }

  if (errors.length) {
    console.error(`\nplugin/ is not ready to upload — ${errors.length} problem${errors.length === 1 ? "" : "s"}:\n`);
    for (const e of errors) console.error(`  • ${e}`);
    console.error();
    process.exit(1);
  }

  // ── stage and zip ─────────────────────────────────────────────────────────
  const stage = path.join(DIST, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(path.join(stage, "assets"), { recursive: true });
  for (const f of ["plugin.json", "mcp.json"]) cpSync(path.join(PLUGIN, f), path.join(stage, f));
  cpSync(path.join(PLUGIN, "skills"), path.join(stage, "skills"), {
    recursive: true,
    filter: (src) => !path.basename(src).startsWith("."),
  });
  for (const [target, source] of Object.entries(ASSETS)) cpSync(path.join(ROOT, source), path.join(stage, target));
  const zip = path.join(DIST, `${name}-${version}.zip`);
  rmSync(zip, { force: true });
  // -X: no macOS extended attributes; the manifest sits at the archive root.
  execFileSync("zip", ["-r", "-X", "-q", zip, "."], { cwd: stage, stdio: "inherit" });
  rmSync(stage, { recursive: true, force: true });

  const listing = execFileSync("unzip", ["-l", zip], { encoding: "utf8" });
  console.log(`\n${path.relative(ROOT, zip)} — ${(statSync(zip).size / 1024).toFixed(0)} KB, ${skills.length} skill${skills.length === 1 ? "" : "s"}, ${tools.size} tools on the server\n`);
  console.log(listing.split("\n").filter((l) => /\d\s+\S/.test(l) && !/^Archive|files$/.test(l)).join("\n"));
  console.log(`\nUpload it at https://platform.openai.com/plugins (docs/chatgpt-plugin.md). Bump plugin.json's version before the next upload.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
