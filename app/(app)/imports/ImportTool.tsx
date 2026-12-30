"use client";

import { fileBytes, fileMb } from "@/lib/fileLimit";
import { useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ChevronsUpDown, CircleAlert, Info } from "lucide-react";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { formatInputDate } from "@/lib/period";
import { ACTION_FAILED, runAction, toastError } from "@/lib/runAction";
import { postForm } from "@/lib/uploadClient";
import { hasPreset, rolesOf, toolOf, TOOLS, TREATMENTS, type Mapping, type Role, type ToolDef, type Treatment } from "@/lib/tools/formats";
import type { Choices } from "@/lib/tools/read";
import type { ToolPreview } from "@/lib/tools/write";

type Answer = ToolPreview | { ok: true; background: true } | { ok: false; error: string; partial?: { entries: number } };
type Picked = Choices & { intoId?: string };

const MAX_BYTES = fileBytes(10);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** Roles a file may keep in several columns: amounts add up (Amazon has three fees), and a name can be in two. */
const ADDS_UP = (r: { role: Role; money: boolean }) => r.money || r.role === "description" || r.role === "employee";
const KINDS = [
  { kind: "sales", label: "Sales and invoicing" },
  { kind: "payroll", label: "Payroll" },
] as const;

/** The columns picked for a tool whose export isn't known, kept in this browser by heading: next month's file reads the same way. */
type Remembered = { headings: Partial<Record<Role, Array<[heading: string, nth: number]>>>; types?: Choices["types"]; statuses?: Choices["statuses"]; includes?: Choices["includes"] };
/** Which of the columns with this heading it is: an export can have two called "Amount". */
const nthOf = (columns: ToolPreview["columns"], at: number) => columns.slice(0, at).filter((c) => c.heading === columns[at].heading).length;
const keyFor = (ws: string, tool: string) => `frac:import:${ws}:${tool}`;
function recall(ws: string, tool: string, columns: ToolPreview["columns"]): Choices | null {
  try {
    const kept = JSON.parse(localStorage.getItem(keyFor(ws, tool)) ?? "null") as Remembered | null;
    if (!kept) return null;
    const mapping: Mapping = {};
    for (const [role, headings] of Object.entries(kept.headings) as Array<[Role, Array<[string, number]>]>) {
      const at = headings.map(([h, nth]) => columns.findIndex((c, i) => c.heading === h && nthOf(columns, i) === nth));
      // A heading that has gone: the file has changed, so it is picked afresh.
      if (at.some((i) => i < 0)) return null;
      mapping[role] = at;
    }
    return { columns: mapping, types: kept.types, statuses: kept.statuses, includes: kept.includes };
  } catch {
    return null;
  }
}
function remember(ws: string, tool: string, p: ToolPreview, picked: Picked) {
  const headings = Object.fromEntries(Object.entries(p.mapping).map(([role, at]) => [role, at.map((i) => [p.columns[i].heading, nthOf(p.columns, i)])]));
  try {
    localStorage.setItem(keyFor(ws, tool), JSON.stringify({ headings, types: picked.types, statuses: picked.statuses, includes: picked.includes } satisfies Remembered));
  } catch {
    // Storage off or full: next month's columns are picked again.
  }
}

export default function ImportTool({ workspaceId, income, expenses }: { workspaceId: string; income: AccountOption[]; expenses: AccountOption[] }) {
  const id = useId();
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [tool, setTool] = useState<ToolDef | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [picked, setPicked] = useState<Picked>({});
  const [preview, setPreview] = useState<ToolPreview | null>(null);
  // The figures on screen are for these picks. Not while a check runs, nor after one that failed.
  const [current, setCurrent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"check" | "write" | null>(null);
  const [openColumns, setOpenColumns] = useState(false);
  // Only the latest check's answer is shown: a column changed twice asks twice.
  const asked = useRef(0);

  function reset() {
    asked.current++;
    setPreview(null);
    setPicked({});
    setError(null);
    setBusy(null);
    setOpenColumns(false);
  }

  async function send(f: File, t: ToolDef, choices: Picked, write: boolean): Promise<Answer | null> {
    const turn = ++asked.current;
    setBusy(write ? "write" : "check");
    setError(null);
    const body = new FormData();
    body.set("ws", workspaceId);
    body.set("tool", t.id);
    body.set("file", f);
    body.set("choices", JSON.stringify(choices));
    if (write) body.set("write", "1");
    const r = await runAction<Answer>(
      async () => {
        const res = await postForm("/api/imports", body);
        const json = (await res.json().catch(() => null)) as Answer | null;
        return json && typeof json.ok === "boolean" ? json : { ok: false, error: ACTION_FAILED };
      },
      { quiet: true }
    );
    if (turn !== asked.current) return null;
    setBusy(null);
    return r;
  }

  async function check(f: File, t: ToolDef, choices: Picked, first = false) {
    setCurrent(false);
    const r = await send(f, t, choices, false);
    if (!r) return;
    if (!r.ok) return setError(r.error);
    if ("background" in r) return setError("That file is taking a while to read. Try again in a minute, or export a shorter period.");
    if (first) setOpenColumns(!r.known);
    if (first && !r.known) {
      const kept = recall(workspaceId, t.id, r.columns);
      if (kept) {
        setPicked(kept);
        return check(f, t, kept);
      }
    }
    setPreview(r);
    setCurrent(true);
  }

  // What is picked now: the answer for it may still be on its way.
  const mapping = picked.columns ?? preview?.mapping ?? {};
  const includes = { ...preview?.includes, ...picked.includes };
  const ready = current && busy === null && !!preview && preview.entries > 0 && preview.problems.length === 0;

  const into =
    tool?.kind === "payroll"
      ? ({ label: "Wages go to", accounts: expenses, code: "5200", type: "EXPENSE" } as const)
      : ({ label: "Sales go to", accounts: income, code: "4000", type: "INCOME" } as const);

  // The account the import will use: the one the last import did, or the one by that name, before the usual code.
  const intoCode = preview?.accounts.find((a) => a.slot === (tool?.kind === "payroll" ? "wages" : "sales") && !a.isNew)?.code ?? into.code;

  function change(next: Partial<Picked>) {
    if (!file || !tool || !preview || busy === "write") return;
    const merged = { ...picked, ...next };
    setPicked(merged);
    void check(file, tool, merged);
  }

  async function write() {
    if (!file || !tool || !preview || busy === "write") return;
    // Pressable before it can work, so a press says what is in the way.
    if (!ready) {
      return toastError(
        busy === "check"
          ? "Still reading the file. Try again in a moment."
          : !current
            ? "The file couldn't be read with these choices. See the message above it."
            : preview.problems.length > 0
              ? "This can't be imported yet. Fix what is listed above the figures first."
              : "Nothing new to import: every row of this file is already in the books."
      );
    }
    const r = await send(file, tool, picked, true);
    if (!r) return;
    if (!r.ok) {
      if (r.partial) router.refresh();
      return setError(r.error);
    }
    if (!preview.known) remember(workspaceId, tool.id, preview, picked);
    toast[("background" in r ? "message" : "success") as "success"](
      "background" in r ? `Still importing from ${tool.name}. The entries appear in the Journal as they land.` : `Imported ${count(r.entries, "entry", "entries")} from ${tool.name}.`
    );
    reset();
    setFile(null);
    if (input.current) input.current.value = "";
    router.refresh();
  }

  return (
    <Card className="gap-6 p-4 sm:p-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${id}-tool`}>Tool</FieldLabel>
          <Select
            value={tool?.id ?? ""}
            onValueChange={(v) => {
              if (busy === "write") return;
              const t = toolOf(v);
              setTool(t);
              reset();
              if (t && file) void check(file, t, {}, true);
            }}
          >
            <SelectTrigger id={`${id}-tool`} className="w-full" aria-describedby={tool ? `${id}-tool-hint` : undefined}>
              <SelectValue placeholder="Pick a tool" />
            </SelectTrigger>
            <SelectContent>
              {KINDS.map(({ kind, label }) => (
                <SelectGroup key={kind}>
                  <SelectLabel>{label}</SelectLabel>
                  {TOOLS.filter((t) => t.kind === kind).map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
          {tool && (
            <FieldDescription id={`${id}-tool-hint`}>
              {tool.where} {hasPreset(tool.id) ? "" : "You pick which column is which."}
            </FieldDescription>
          )}
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-file`}>Its export, CSV or Excel</FieldLabel>
          <Input
            id={`${id}-file`}
            ref={input}
            type="file"
            accept=".csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            disabled={busy === "write"}
            aria-describedby={[error ? `${id}-error` : "", file && !tool ? `${id}-file-hint` : ""].filter(Boolean).join(" ") || undefined}
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              setFile(f);
              reset();
              if (f && f.size > MAX_BYTES) return setError(`That file is over ${fileMb(10)} MB. Export a shorter period at a time and import each.`);
              if (f && tool) void check(f, tool, {}, true);
            }}
          />
          {file && !tool && <FieldDescription id={`${id}-file-hint`}>Pick the tool it came from.</FieldDescription>}
        </Field>
      </div>

      {busy === "check" && !preview && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner /> Reading the file
        </p>
      )}
      {error && (
        <Alert variant="destructive" id={`${id}-error`}>
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {preview && tool && (
        <>
          <section aria-label="Columns">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm">
                {preview.known ? `This is ${tool.name}’s own export, so its columns are known.` : "Check which column is which."}
              </p>
              {/* Always here: taken away once pressed, it took the focus with it. */}
              <Button variant="outline" size="sm" aria-expanded={openColumns} onClick={() => setOpenColumns(!openColumns)}>
                {openColumns ? "Hide columns" : "Change columns"}
              </Button>
            </div>
            {openColumns && (
              <div className="mt-4 grid gap-x-4 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
                {rolesOf(tool.kind).map((r) => (
                  <ColumnPicker
                    key={r.role}
                    id={`${id}-${r.role}`}
                    label={r.label}
                    hint={r.hint}
                    several={ADDS_UP(r)}
                    columns={preview.columns}
                    picked={mapping[r.role] ?? []}
                    onChange={(at) => {
                      const columns: Mapping = { ...mapping, [r.role]: at };
                      // A new type or status column has new words in it.
                      change({ columns, ...(r.role === "type" ? { types: {} } : {}), ...(r.role === "status" ? { statuses: {} } : {}) });
                    }}
                  />
                ))}
              </div>
            )}
            {preview.asksPayDay && (
              <Field className="mt-5 w-full sm:w-72">
                <FieldLabel htmlFor={`${id}-payday`}>Pay date</FieldLabel>
                <DatePicker id={`${id}-payday`} value={picked.payDay ?? ""} onChange={(payDay) => change({ payDay })} aria-label="Pay date" aria-describedby={`${id}-payday-hint`} />
                <FieldDescription id={`${id}-payday-hint`} className="text-xs">The file has no column with it, so every row is this one payroll.</FieldDescription>
              </Field>
            )}
            {preview.asksIncludes && (
              <fieldset className="mt-5">
                <legend className="text-sm font-medium">Already inside the Sales column</legend>
                <p className="mt-1 text-sm text-muted-foreground">The file has no net to check against, so say what its sales figure includes.</p>
                <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                  {(["tax", "tips", "shipping"] as const)
                    .filter((k) => mapping[k])
                    .map((k) => (
                      <label key={k} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 accent-foreground"
                          checked={!!includes[k]}
                          onChange={(e) => change({ includes: { ...includes, [k]: e.target.checked } })}
                        />
                        {{ tax: "Sales tax", tips: "Tips", shipping: "Shipping" }[k]}
                      </label>
                    ))}
                </div>
              </fieldset>
            )}
          </section>

          {preview.types.length > 0 && (openColumns || preview.types.some((t) => t.is === null)) && (
            <Words
              title="What each type of row is"
              words={preview.types}
              options={TREATMENTS}
              onChange={(value, is) => change({ types: { ...picked.types, [value]: is as Treatment } })}
            />
          )}
          {preview.statuses.length > 0 && (openColumns || preview.statuses.some((t) => t.is === null)) && (
            <Words
              title="Which statuses are money received"
              words={preview.statuses}
              options={{ in: "Received", out: "Leave out" }}
              onChange={(value, is) => change({ statuses: { ...picked.statuses, [value]: is as "in" | "out" } })}
            />
          )}

          {preview.problems.length > 0 && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>
                {preview.problems.length === 1 ? (
                  preview.problems[0]
                ) : (
                  <ul className="list-disc space-y-1 pl-4">
                    {preview.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </AlertDescription>
            </Alert>
          )}

          {preview.entries + preview.alreadyThere > 0 && (
            <section aria-label="What would be imported" aria-busy={busy === "check"}>
              <div className="mb-3 flex flex-wrap items-center gap-2" role="status">
                <span className="font-medium">
                  {preview.entries === 0
                    ? "Nothing new: every row of this file is already in the books."
                    : `${count(preview.entries, "entry", "entries")}, ${formatInputDate(preview.from ?? "") ?? ""} to ${formatInputDate(preview.to ?? "") ?? ""}`}
                </span>
                {preview.entries > 0 && preview.alreadyThere > 0 && <Badge variant="secondary">{preview.alreadyThere.toLocaleString("en-US")} already imported</Badge>}
                {busy === "check" && <Spinner />}
              </div>
              {preview.accounts.length > 0 && (
                <div className="border">
                  <Table aria-label="What each account gets">
                    <TableHeader className="bg-muted/50">
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="pl-4">Account</TableHead>
                        <TableHead className="text-right">Debit</TableHead>
                        <TableHead className="pr-4 text-right">Credit</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {preview.accounts.map((a) => (
                        <TableRow key={a.slot}>
                          <TableRowHead className="pl-4 whitespace-normal">
                            <span className="mr-2 text-muted-foreground">{a.code}</span>
                            {a.name}
                            {a.isNew && (
                              <Badge variant="outline" className="ml-2">
                                New account
                              </Badge>
                            )}
                          </TableRowHead>
                          <TableCell className="text-right">{a.cents > 0 && <Money cents={a.cents} />}</TableCell>
                          <TableCell className="pr-4 text-right">{a.cents < 0 && <Money cents={-a.cents} />}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </section>
          )}

          {(preview.leftOut.length > 0 || preview.notes.length > 0) && (
            <Alert>
              <Info />
              <AlertDescription>
                <ul className="space-y-1">
                  {preview.leftOut.map((l) => (
                    <li key={l.why}>
                      Left out: {l.why}, {count(l.rows, "row")}, <Money cents={l.cents} />
                    </li>
                  ))}
                  {preview.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-end justify-between gap-4">
            <Field className="w-full sm:w-72">
              <FieldLabel htmlFor={`${id}-into`}>{into.label}</FieldLabel>
              <AccountCombobox
                id={`${id}-into`}
                accounts={into.accounts}
                value={picked.intoId ?? into.accounts.find((a) => a.code === intoCode)?.id ?? ""}
                onChange={(intoId) => change({ intoId })}
                groups={[{ type: into.type }]}
                aria-label={into.label}
              />
            </Field>
            <WriteButton pending={busy === "write"} fallback={() => input.current} onPress={() => void write()}>
              Import {preview.entries > 0 ? count(preview.entries, "entry", "entries") : ""}
            </WriteButton>
          </div>
        </>
      )}
    </Card>
  );
}

/**
 * The Import button. A component of its own because a finished import clears
 * the screen and takes it away: focus then goes to the file field, for the
 * next file, where it would have dropped to the top of the page.
 */
function WriteButton({ pending, fallback, onPress, children }: { pending: boolean; fallback: () => HTMLElement | null; onPress: () => void; children: ReactNode }) {
  const ref = useFocusFallback(fallback);
  return (
    <Button ref={ref} className="ml-auto" onClick={onPress} aria-disabled={pending}>
      {pending && <Spinner />}
      {pending ? "Importing…" : children}
    </Button>
  );
}

/** One role's column, or columns when they add up. A menu, so several can be ticked. */
function ColumnPicker({
  id,
  label,
  hint,
  several,
  columns,
  picked,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  several: boolean;
  columns: ToolPreview["columns"];
  picked: number[];
  onChange: (at: number[]) => void;
}) {
  const shown = picked.map((i) => columns[i]?.heading).filter(Boolean).join(" + ");
  return (
    <Field className="min-w-0">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            id={id}
            variant="outline"
            className={`w-full justify-between font-normal ${shown ? "" : "text-muted-foreground"}`}
            aria-label={`${label}: ${shown || "not in the file"}`}
            aria-describedby={hint ? `${id}-hint` : undefined}
            title={shown || undefined}
          >
            <span className="truncate">{shown || "Not in the file"}</span>
            <ChevronsUpDown className="opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 w-(--radix-dropdown-menu-trigger-width) min-w-64 overflow-y-auto">
          <DropdownMenuCheckboxItem checked={picked.length === 0} onCheckedChange={() => onChange([])}>
            Not in the file
          </DropdownMenuCheckboxItem>
          {columns.map((c, i) => (
            <DropdownMenuCheckboxItem
              key={i}
              checked={picked.includes(i)}
              onSelect={(e) => several && e.preventDefault()}
              onCheckedChange={(on) => onChange(on ? (several ? [...picked, i].sort((a, b) => a - b) : [i]) : picked.filter((p) => p !== i))}
            >
              {/* Wrapped, not cut short: two long headings that start alike are told apart by their ends. */}
              <span className="min-w-0 whitespace-normal">
                <span className="block break-words">{c.heading}</span>
                {c.sample && <span className="block break-words text-xs text-muted-foreground">{c.sample}</span>}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {hint && (
        <FieldDescription id={`${id}-hint`} className="text-xs">
          {hint}
        </FieldDescription>
      )}
    </Field>
  );
}

/** The words of a type or status column, and what each means. */
function Words({
  title,
  words,
  options,
  onChange,
}: {
  title: string;
  words: Array<{ value: string; rows: number; is: string | null }>;
  options: Record<string, string>;
  onChange: (value: string, is: string) => void;
}) {
  const id = useId();
  return (
    <section>
      <h2 className="mb-2 text-sm font-medium">{title}</h2>
      <ul className="divide-y border">
        {words.map((w, i) => (
          <li key={w.value} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
            <span className="min-w-0 break-words">
              {w.value || "Blank"} <span className="text-muted-foreground">({count(w.rows, "row")})</span>
            </span>
            <div className="w-full sm:w-72">
              <Select value={w.is ?? ""} onValueChange={(v) => onChange(w.value, v)}>
                <SelectTrigger
                  size="sm"
                  className="w-full"
                  aria-label={`${w.value || "Blank"} is`}
                  aria-invalid={w.is === null || undefined}
                  aria-describedby={w.is === null ? `${id}-${i}-why` : undefined}
                >
                  <SelectValue placeholder="Pick one" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(options).map(([k, label]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {w.is === null && (
                <p id={`${id}-${i}-why`} className="mt-1 text-xs text-destructive">
                  Pick what these rows are before importing.
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
