"use client";

import { useRef, useState, useTransition } from "react";
import { MessageSquare, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { announce } from "@/components/Announcer";
import { formatDateTime } from "@/lib/period";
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
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { addNote, deleteNote } from "./noteActions";

export type NoteItem = {
  id: string;
  body: string;
  who: string;
  /** The assistant it came through, if one did. */
  through: string | null;
  createdAt: Date;
  /** Theirs, or they own the company (lib/notes.ts → mayDeleteNote). The server checks again. */
  canDelete: boolean;
};

/**
 * The speech bubble on a transaction row: what people have said about it, and
 * the way to say more. Not there at all for someone who can only read, on a
 * row with nothing to read.
 */
export default function NotesButton({
  transactionId,
  description,
  subject,
  notes,
  canWrite,
}: {
  transactionId: string;
  description: string;
  /** What the row is, for the buttons' accessible names. */
  subject: string;
  notes: NoteItem[];
  canWrite: boolean;
}) {
  const [text, setText] = useState("");
  // Set once Add note was pressed on an empty box: the box then says so.
  const [empty, setEmpty] = useState(false);
  const [saving, startSaving] = useTransition();
  const [removing, startRemoving] = useTransition();
  const field = useRef<HTMLTextAreaElement>(null);
  const count = notes.length;
  if (count === 0 && !canWrite) return null;

  // Both actions revalidate; the response carries the fresh thread (M37).
  function add() {
    if (saving) return;
    // Not a button that does nothing and never says why.
    if (!text.trim()) {
      setEmpty(true);
      field.current?.focus();
      return;
    }
    startSaving(async () => {
      const r = await runAction(() => addNote({ transactionId, text }));
      // The thread grows above the box without a word otherwise.
      if (r.ok) announce("Note added.");
      // The field stays open while it saves: what was typed since is the next note.
      if (r.ok) setText((now) => (now === text ? "" : now.startsWith(text) ? now.slice(text.length).trimStart() : now));
      field.current?.focus();
    });
  }

  function remove(id: string) {
    if (removing) return;
    startRemoving(async () => {
      const r = await runAction(() => deleteNote(id));
      if (r.ok) toast.success("Note deleted.");
      // Its button went with it (R-M60).
      if (r.ok) field.current?.focus();
    });
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        {count > 0 ? (
          <Button variant="ghost" size="xs" className="gap-0.5 px-1 text-muted-foreground" aria-label={`Notes on ${subject}: ${count}`}>
            <MessageSquare />
            {count}
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:text-foreground data-[state=open]:text-foreground"
            aria-label={`Add a note to ${subject}`}
          >
            <MessageSquare />
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Notes</DialogTitle>
          <DialogDescription className="truncate" title={description}>
            {description}
          </DialogDescription>
        </DialogHeader>

        {count === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing here yet. Everyone in the company can read what you write.</p>
        ) : (
          <ul className="max-h-[50vh] min-w-0 divide-y overflow-y-auto rounded-md border" tabIndex={0} aria-label="Notes, oldest first">
            {notes.map((n) => (
              <li key={n.id} className="flex items-start gap-2 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{n.who}</span>
                    {n.through && ` through ${n.through}`} · {formatDateTime(new Date(n.createdAt))}
                  </div>
                  <p className="mt-0.5 text-sm wrap-anywhere whitespace-pre-wrap">{n.body}</p>
                </div>
                {n.canDelete && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Delete ${n.who}'s note: ${n.body.slice(0, 40)}`}>
                        <Trash2 />
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Delete this note?</AlertDialogTitle>
                        <AlertDialogDescription>It is gone for everyone. The transaction itself doesn&rsquo;t change.</AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Keep it</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" onClick={() => remove(n.id)}>
                          Delete
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </li>
            ))}
          </ul>
        )}

        {canWrite && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <Textarea
              ref={field}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setEmpty(false);
              }}
              aria-label="New note"
              aria-invalid={empty || undefined}
              aria-describedby={empty ? `note-${transactionId}-error` : undefined}
              placeholder="Ask a question, or say what this was for"
              maxLength={2000}
              rows={3}
            />
            {empty && <FieldError id={`note-${transactionId}-error`}>Write the note first.</FieldError>}
            <div className="flex justify-end">
              <Button type="submit" aria-disabled={saving}>
                {saving && <Spinner />}
                {saving ? "Adding…" : "Add note"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
