"use client";

import { useCallback, useId, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { formatDate } from "@/lib/period";
import { initials } from "@/lib/utils";
import { LogOut, MoreHorizontal, RotateCw, UserMinus, UserPlus } from "lucide-react";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { useFocusReturn } from "@/hooks/use-focus-return";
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
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardFooter } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Role } from "@/lib/workspaces";
import { changeRole, inviteTeammate, leaveCompany, removeTeammate } from "./actions";
import { BRAND } from "@/lib/brand";

type Member = {
  userId: string | null;
  email: string;
  name: string;
  role: Role;
  since: Date;
  pending: boolean;
  /** An invitation past its 30 days: it can no longer be accepted, only sent again. */
  expired: boolean;
};

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";

const ROLE_LABEL: Record<Role, string> = { OWNER: "Owner", MEMBER: "Member", VIEWER: "View only" };

export default function TeamCard({
  workspaceId,
  workspaceName,
  members,
  currentEmail,
  isOwner,
  invitationDays,
  emailed,
}: {
  workspaceId: string;
  workspaceName: string;
  invitationDays: number;
  /** Whether the invitation is emailed, or the owner has to tell them. */
  emailed: boolean;
  members: Member[];
  currentEmail: string;
  isOwner: boolean;
}) {
  const id = useId();
  const emailRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("MEMBER");
  const [pending, start] = useTransition();
  const [removing, setRemoving] = useState<string | null>(null);
  // Whose role picker is open: it doesn't open while an action runs, rather
  // than open and then ignore the choice.
  const [picking, setPicking] = useState<string | null>(null);

  // Controls are aria-disabled while an action runs, so the one pressed keeps
  // focus (R-M60); each handler ignores a press meanwhile.
  function invite(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    start(async () => {
      const r = await runAction(() => inviteTeammate(workspaceId, { email, role }));
      if (!r.ok) return;
      toast.success(r.message);
      setEmail("");
    });
  }

  function resend(m: Member) {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => inviteTeammate(workspaceId, { email: m.email, role: m.role }));
      if (r.ok) toast.success(r.message);
    });
  }

  function setRoleOf(m: Member, next: Role) {
    if (pending || !m.userId || next === m.role) return;
    const userId = m.userId;
    start(async () => {
      const r = await runAction(() => changeRole(workspaceId, userId, next));
      if (r.ok) toast.success(`${m.name || m.email}: ${r.message.toLowerCase()}`);
    });
  }

  function leave() {
    if (pending) return;
    start(async () => {
      await runAction(() => leaveCompany(workspaceId));
    });
  }

  function remove(target: string) {
    if (pending) return;
    setRemoving(target);
    start(async () => {
      try {
        const r = await runAction(() => removeTeammate(workspaceId, target));
        if (r.ok) {
          toast.success(r.message);
          // Their row, and the button focus went back to, are gone (R-M60).
          emailRef.current?.focus();
        }
      } finally {
        setRemoving(null);
      }
    });
  }

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <Table aria-label="Team members">
        <TableHeader className="bg-muted/50">
          <TableRow className="hover:bg-transparent">
            <TableHead className={`${HEAD} pl-6`}>Person</TableHead>
            <TableHead className={HEAD}>Role</TableHead>
            {/* Joined, or for an invitation, invited. */}
            <TableHead className={`${HEAD} hidden sm:table-cell`}>Added</TableHead>
            <TableHead className="h-9 pr-4">
              <span className="sr-only">Remove</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {members.map((m) => {
            const isSelf = m.email === currentEmail;
            return (
              <TableRow key={m.email}>
                <TableCell className="w-full max-w-0 py-3 pl-6">
                  <div className="flex items-center gap-3">
                    <Avatar className="size-8 rounded-lg">
                      <AvatarFallback className="rounded-lg text-xs" aria-hidden>
                        {initials(m.name || m.email)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="min-w-0">
                      <div className="truncate">
                        {m.name || m.email}
                        {isSelf && <span className="ml-1 text-muted-foreground">(you)</span>}
                      </div>
                      {m.name && (
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">{m.email}</div>
                      )}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {isOwner && !isSelf && !m.pending ? (
                    <Select
                      value={m.role}
                      open={picking === m.email}
                      onOpenChange={(open) => setPicking(open && !pending ? m.email : null)}
                      onValueChange={(v) => setRoleOf(m, v as Role)}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-28"
                        aria-label={`Role of ${m.name || m.email}`}
                        aria-disabled={pending}
                      >
                        <SelectValue placeholder={ROLE_LABEL[m.role]} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="VIEWER">View only</SelectItem>
                        <SelectItem value="MEMBER">Member</SelectItem>
                        <SelectItem value="OWNER">Owner</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : (
                    <Badge variant={m.pending ? "outline" : "secondary"}>
                      {m.expired
                        ? `Expired · ${ROLE_LABEL[m.role]}`
                        : m.pending
                          ? `Invited · ${ROLE_LABEL[m.role]}`
                          : ROLE_LABEL[m.role]}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-muted-foreground sm:table-cell">
                  {formatDate(new Date(m.since))}
                </TableCell>
                <TableCell className="pr-4 text-right whitespace-nowrap">
                  {isOwner && !isSelf && m.expired ? (
                    <ExpiredInvitationMenu
                      email={m.email}
                      pending={pending}
                      busy={removing === m.email}
                      onResend={() => resend(m)}
                      onWithdraw={() => remove(m.email)}
                    />
                  ) : (
                    isOwner &&
                    !isSelf && (
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Remove ${m.email}`}
                            data-remove={m.email}
                            aria-disabled={pending}
                            onClick={(e) => pending && e.preventDefault()}
                          >
                            {removing === m.email ? <Spinner /> : <UserMinus />}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>
                              {m.pending ? "Withdraw the invitation?" : `Remove ${m.name || m.email}?`}
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                              {m.pending
                                ? `${m.email} won't get access when they sign in.`
                                : "They lose access to these books at once. Nothing they recorded is changed."}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction variant="destructive" onClick={() => remove(m.email)}>
                              {m.pending ? "Withdraw" : "Remove"}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    )
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {isOwner && (
        <CardFooter className="border-t bg-muted/30 py-4">
          <form onSubmit={invite} className="flex w-full flex-wrap items-end gap-2">
            <Field className="min-w-56 flex-1">
              <FieldLabel htmlFor={id}>Add a teammate</FieldLabel>
              <Input
                id={id}
                ref={emailRef}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                autoComplete="off"
                required
              />
            </Field>
            <Select value={role} onValueChange={(v) => setRole(v as Role)}>
              <SelectTrigger className="w-32" aria-label="Role">
                <SelectValue placeholder={ROLE_LABEL[role]} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="VIEWER">View only</SelectItem>
                <SelectItem value="MEMBER">Member</SelectItem>
                <SelectItem value="OWNER">Owner</SelectItem>
              </SelectContent>
            </Select>
            {/* Never disabled for an empty address: the browser says what's
                missing when it's pressed, where a dead button said nothing. */}
            <Button type="submit" aria-disabled={pending}>
              {pending && removing === null ? <Spinner /> : <UserPlus />}
              Add
            </Button>
            <p className="basis-full text-xs text-muted-foreground">
              {emailed
                ? `We email them how to join. They sign in with that address (Google, GitHub, or email and password) and accept it there, within ${invitationDays} days.`
                : `${BRAND.name} doesn't email the invitation — tell them to sign in with that address (Google, GitHub, or email and password) and accept it there, within ${invitationDays} days.`}
            </p>
          </form>
        </CardFooter>
      )}
      <CardFooter className="justify-end border-t py-3">
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" size="sm" aria-disabled={pending} onClick={(e) => pending && e.preventDefault()}>
              <LogOut />
              Leave {workspaceName}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Leave {workspaceName}?</AlertDialogTitle>
              <AlertDialogDescription>
                You lose access to its books at once, and your API keys for it stop working. An owner
                can invite you back. Nothing you recorded is changed.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={leave}>
                Leave
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardFooter>
    </Card>
  );
}

/**
 * An expired invitation's two actions, in one "…" menu as a row with several
 * gets (docs/ui.md → Conventions). Sent again, the row is a live invitation and
 * this menu gives way to its Remove button, which focus goes on to (R-M60);
 * withdrawn, the row goes and remove() puts focus on the invite form.
 */
function ExpiredInvitationMenu({
  email,
  pending,
  busy,
  onResend,
  onWithdraw,
}: {
  email: string;
  pending: boolean;
  busy: boolean;
  onResend: () => void;
  onWithdraw: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  // The menu's items are gone by the time the dialog closes; its trigger isn't.
  const focus = useFocusReturn();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const keep = useFocusFallback(() => document.querySelector<HTMLElement>(`[data-remove="${CSS.escape(email)}"]`));
  const ref = useCallback(
    (node: HTMLButtonElement | null) => {
      trigger.current = node;
      return keep(node);
    },
    [keep]
  );
  return (
    <>
      {/* modal={false}: the menu hands off to a dialog, and a modal menu can
          leave the page unclickable once that dialog closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button ref={ref} variant="ghost" size="icon-sm" aria-label={`Actions for the invitation to ${email}`}>
            {busy ? <Spinner /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem disabled={pending} onSelect={onResend}>
            <RotateCw />
            Send again
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={pending}
            onSelect={() => {
              focus.remember(trigger.current);
              setConfirming(true);
            }}
          >
            <UserMinus />
            Withdraw…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Withdraw the invitation?</AlertDialogTitle>
            <AlertDialogDescription>{email} won&rsquo;t get access when they sign in.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={onWithdraw}>
              Withdraw
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
