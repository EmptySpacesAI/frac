"use client";

import { useId, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { KeyRound, Trash2 } from "lucide-react";
import { runAction } from "@/lib/runAction";
import CopyButton from "@/components/CopyButton";
import { formatDate } from "@/lib/period";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ApiTokenAccess } from "@/lib/apiTokens";
import { createToken, revokeToken } from "./actions";

type TokenRow = {
  id: string;
  name: string;
  access: ApiTokenAccess;
  lastFour: string;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  expired: boolean;
  /** An app that connected by OAuth, rather than a token made here. */
  viaOAuth: boolean;
  /** Whose it is, when it isn't the viewer's — an owner sees everyone's. */
  ownerLabel: string | null;
};

const ACCESS_LABEL: Record<ApiTokenAccess, string> = { READ: "Read only", WRITE: "Read & write" };

const EXPIRY: Array<{ value: string; label: string; days: 30 | 90 | 365 | null }> = [
  { value: "never", label: "No expiry", days: null },
  { value: "30", label: "30 days", days: 30 },
  { value: "90", label: "90 days", days: 90 },
  { value: "365", label: "1 year", days: 365 },
];

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

/**
 * The MCP page: the endpoint's address, the apps connected to it and the
 * tokens that open it. An app given the address connects by OAuth
 * (lib/oauth.ts) and shows up here once allowed; a token is for a client that
 * can't do that, shown once, in the dialog that follows creating it, with the
 * line to paste into an assistant.
 */
export default function AiAccess({
  workspaceId,
  companyName,
  mcpUrl,
  tokens,
  viewOnly,
}: {
  workspaceId: string;
  companyName: string;
  mcpUrl: string;
  tokens: TokenRow[];
  /** A viewer's tokens can only read (S88): write isn't offered (R-L20). */
  viewOnly: boolean;
}) {
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [access, setAccess] = useState<ApiTokenAccess>("READ");
  const [expiry, setExpiry] = useState("never");
  const [pending, start] = useTransition();
  const [revoking, setRevoking] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);

  // The actions revalidate; their response carries the fresh list (M37).
  // Buttons are aria-disabled while one runs, so a pressed one keeps focus
  // (R-M60); the handlers ignore a press meanwhile.
  function create(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    // The button stays pressable, so the reason is said rather than a
    // disabled button left to explain itself.
    if (!name.trim()) {
      setNameError("Name the token first — where it will be used, like “Claude on my laptop”.");
      nameRef.current?.focus();
      return;
    }
    start(async () => {
      const r = await runAction(() =>
        createToken(workspaceId, {
          name,
          access,
          expiresInDays: EXPIRY.find((x) => x.value === expiry)?.days ?? null,
        })
      );
      if (!r.ok) return;
      setCreated({ name: name.trim(), secret: r.secret });
      setName("");
    });
  }

  function revoke(tokenId: string) {
    if (pending) return;
    setRevoking(tokenId);
    start(async () => {
      try {
        const r = await runAction(() => revokeToken(workspaceId, tokenId));
        if (r.ok) {
          toast.success("Token revoked. Anything using it has lost access.");
          // Its row, and the button focus went back to, are gone (R-M60).
          nameRef.current?.focus();
        }
      } finally {
        setRevoking(null);
      }
    });
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle as="h2">Connect an assistant</CardTitle>
          <CardDescription>
            Give it this address. It sends you here to sign in and choose the company and the access
            — there is nothing to copy back.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex max-w-xl items-center gap-2">
            <Input readOnly value={mcpUrl} aria-label="MCP server URL" className="font-mono text-xs" />
            <CopyButton text={mcpUrl} label="Copy URL" />
          </div>
          <Tabs defaultValue="claude" className="max-w-2xl">
            <TabsList>
              <TabsTrigger value="claude">Claude</TabsTrigger>
              <TabsTrigger value="claude-code">Claude Code</TabsTrigger>
              <TabsTrigger value="cursor">Cursor</TabsTrigger>
              <TabsTrigger value="other">Others</TabsTrigger>
            </TabsList>
            <TabsContent value="claude" className="pt-1 text-sm text-muted-foreground">
              In claude.ai or the Claude app, open{" "}
              <span className="text-foreground">Settings → Connectors → Add custom connector</span>,
              paste the address and press Connect.
            </TabsContent>
            <TabsContent value="claude-code" className="pt-1">
              <Snippet
                label="Run in a terminal"
                copyLabel="Copy the Claude Code command"
                text={`claude mcp add --transport http frac ${mcpUrl}`}
              />
            </TabsContent>
            <TabsContent value="cursor" className="pt-1">
              <Snippet
                label="Add to ~/.cursor/mcp.json"
                copyLabel="Copy the Cursor config"
                text={JSON.stringify({ mcpServers: { frac: { url: mcpUrl } } }, null, 2)}
              />
            </TabsContent>
            <TabsContent value="other" className="pt-1 text-sm text-muted-foreground">
              ChatGPT, and any other client that speaks MCP over HTTP: add the address as a custom
              connector or remote server. One that can&rsquo;t sign you in takes a token instead —
              make one below.
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <Card className="gap-0 overflow-hidden py-0">
        <CardHeader className="pt-6 pb-4">
          <CardTitle as="h2">Connected apps and tokens</CardTitle>
          <CardDescription>
            An owner sees and can revoke everyone&rsquo;s; a member, their own.
          </CardDescription>
        </CardHeader>

        {tokens.length === 0 ? (
          <p className="border-t px-6 py-8 text-center text-sm text-muted-foreground">
            Nothing connected yet.
          </p>
        ) : (
          <Table aria-label="Connected apps and API tokens">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-6`}>App or token</TableHead>
                <TableHead className={HEAD}>Access</TableHead>
                <TableHead className={HEAD}>Last used</TableHead>
                <TableHead className={HEAD}>Expires</TableHead>
                <TableHead className="h-9 pr-4">
                  <span className="sr-only">Revoke</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tokens.map((t) => (
                <TableRow key={t.id}>
                  {/* Wrapped, not cut short: two tokens can differ only at the end of a long name, and whose each is comes after it. */}
                  <TableRowHead className="w-full max-w-0 pl-6 whitespace-normal">
                    <div className="break-words">{t.name}</div>
                    <div className="mt-0.5 text-xs break-words text-muted-foreground">
                      {t.viaOAuth ? "Connected app" : <span className="font-mono">rbk_…{t.lastFour}</span>}
                      {t.ownerLabel && ` · ${t.ownerLabel}`}
                    </div>
                  </TableRowHead>
                  <TableCell className="whitespace-nowrap">
                    <Badge variant={t.access === "WRITE" ? "warning" : "secondary"}>
                      {ACCESS_LABEL[t.access]}
                    </Badge>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {t.lastUsedAt ? formatDate(new Date(t.lastUsedAt)) : "Never"}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {t.expired ? (
                      <Badge variant="destructive">Expired</Badge>
                    ) : t.expiresAt ? (
                      formatDate(new Date(t.expiresAt))
                    ) : (
                      "Never"
                    )}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="text-muted-foreground"
                          aria-label={`Revoke ${t.name}`}
                          aria-disabled={pending}
                          // aria-disabled doesn't stop Enter or Space opening the confirm.
                          onClick={(e) => pending && e.preventDefault()}
                        >
                          {revoking === t.id ? <Spinner /> : <Trash2 />}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Revoke {t.name}?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Whatever is using it loses access to these books at once. Nothing it
                            recorded is changed.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep it</AlertDialogCancel>
                          <AlertDialogAction variant="destructive" onClick={() => revoke(t.id)}>
                            Revoke
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <CardFooter className="border-t bg-muted/30 py-4">
          <form onSubmit={create} noValidate className="flex w-full flex-wrap items-end gap-2">
            <Field className="min-w-56 flex-1">
              <FieldLabel htmlFor={id}>New token</FieldLabel>
              <Input
                id={id}
                ref={nameRef}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameError(null);
                }}
                placeholder="Claude on my laptop"
                maxLength={60}
                autoComplete="off"
                required
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${id}-error` : undefined}
              />
              {nameError && <FieldError id={`${id}-error`}>{nameError}</FieldError>}
            </Field>
            <Select value={access} onValueChange={(v) => setAccess(v as ApiTokenAccess)}>
              <SelectTrigger className="w-36" aria-label="Access">
                <SelectValue placeholder={ACCESS_LABEL[access]} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="READ">{ACCESS_LABEL.READ}</SelectItem>
                {!viewOnly && <SelectItem value="WRITE">{ACCESS_LABEL.WRITE}</SelectItem>}
              </SelectContent>
            </Select>
            <Select value={expiry} onValueChange={setExpiry}>
              <SelectTrigger className="w-32" aria-label="Expires">
                <SelectValue placeholder="No expiry" />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY.map((x) => (
                  <SelectItem key={x.value} value={x.value}>
                    {x.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="submit" aria-disabled={pending}>
              {pending && revoking === null ? <Spinner /> : <KeyRound />}
              Create
            </Button>
            <p className="basis-full text-xs text-muted-foreground">
              For a client that can&rsquo;t sign you in with OAuth, or a program of your own that uses the{" "}
              <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer" className="underline underline-offset-3">
                REST API
              </a>
              . The token is shown once.
            </p>
          </form>
        </CardFooter>
      </Card>

      <dl className="grid max-w-3xl gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="font-medium">{ACCESS_LABEL.READ}</dt>
          <dd className="mt-1 text-muted-foreground">
            Sees everything in {companyName}&rsquo;s books and changes nothing.
          </dd>
        </div>
        <div>
          <dt className="font-medium">{ACCESS_LABEL.WRITE}</dt>
          <dd className="mt-1 text-muted-foreground">
            Can also categorise, add and correct. Either way it acts as you, for this company only;
            bank connections and the team stay here, with people.
          </dd>
        </div>
      </dl>

        <Dialog open={created !== null} onOpenChange={(open) => !open && setCreated(null)}>
          {/* A stray click outside or a reflexive Esc must not lose a token that
              is shown only once; Done and the close button still close it. */}
          {/* Opened by the action, not a trigger: closing it puts focus back
              in the form rather than at the top of the page (R-M60). */}
          <DialogContent
            className="sm:max-w-xl"
            onInteractOutside={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              nameRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>{created?.name} is ready</DialogTitle>
              <DialogDescription>
                Copy the token now — it is shown this once and can&rsquo;t be looked up again. If it
                is lost, revoke it and make another.
              </DialogDescription>
            </DialogHeader>
            {created && (
              <div className="min-w-0 space-y-4">
                <Snippet label="Token" text={created.secret} />
                <Snippet
                  label="Claude Code — run in a terminal"
                  text={`claude mcp add --transport http frac ${mcpUrl} --header "Authorization: Bearer ${created.secret}"`}
                />
                <Snippet
                  label="Cursor and other MCP clients — add to the MCP config"
                  text={JSON.stringify(
                    { mcpServers: { frac: { url: mcpUrl, headers: { Authorization: `Bearer ${created.secret}` } } } },
                    null,
                    2
                  )}
                />
              </div>
            )}
            <DialogFooter>
              <Button onClick={() => setCreated(null)}>Done</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
    </div>
  );
}

// `copyLabel` names what is copied when `label` is an instruction instead.
function Snippet({ label, copyLabel, text }: { label: string; copyLabel?: string; text: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <CopyButton text={text} label={copyLabel ?? `Copy ${label}`} />
      </div>
      <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 font-mono text-xs whitespace-pre-wrap break-all">
        {text}
      </pre>
    </div>
  );
}
