"use client";

import { fileMb } from "@/lib/fileLimit";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Camera, ExternalLink, FileText, ImageIcon, Paperclip, Trash2, Upload } from "lucide-react";
import { runAction } from "@/lib/runAction";
import { FILE_TYPES, PHOTO_TYPES, sendFile } from "@/lib/uploadClient";
import { formatDate } from "@/lib/period";
import { cn } from "@/lib/utils";
import FilePreview from "@/components/FilePreview";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { removeDocument } from "./documentActions";

export type DocumentItem = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The paperclip on a transaction row: its receipts, invoices and bills, and
 * the way to attach more. A paperclip with a count when something is
 * attached; otherwise a quiet one, always there (R-L75).
 */
export default function DocumentsButton({
  transactionId,
  description,
  documents,
  locked,
  canEdit = true,
  subject = description,
}: {
  transactionId: string;
  description: string;
  /** What the row is, for the buttons' accessible names: one row's are told from another's. */
  subject?: string;
  documents: DocumentItem[];
  /** Closed period: attaching is fine, removing is refused (lib/documents.ts). */
  locked: boolean;
  /** False for someone who only reads: the files open, and nothing is attached or removed. */
  canEdit?: boolean;
}) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // The file being read: one picked, or null for one put away. Until either,
  // a transaction's only file, which is what the paperclip was pressed for.
  const [picked, setPicked] = useState<string | null>();
  const [, start] = useTransition();
  const attachRef = useRef<HTMLButtonElement>(null);
  const count = documents.length;
  const shown = picked === undefined && count === 1 ? documents[0] : documents.find((d) => d.id === picked);
  // Nothing to read and nothing they could attach: no button, as with notes.
  if (count === 0 && !canEdit) return null;

  async function upload(files: FileList | null) {
    if (!canEdit || !files?.length || uploading) return;
    setUploading(true);
    let attached = 0;
    try {
      for (const file of Array.from(files)) {
        const r = await runAction(() => sendFile("/api/documents", file, { transactionId }));
        if (r.ok) attached++;
      }
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
      if (camera.current) camera.current.value = "";
    }
    if (attached > 0) {
      // The only file, open by default, stays open once it isn't the only one.
      if (shown) setPicked((p) => (p === undefined ? shown.id : p));
      toast.success(attached === 1 ? "Attached." : `${attached} files attached.`);
      // An upload is a fetch to a route, not a server action, so the fresh
      // list doesn't come back with the response the way an action's does.
      start(() => router.refresh());
    }
  }

  function remove(id: string) {
    setRemoving(id);
    start(async () => {
      try {
        // The action revalidates; its response carries the fresh page (M37).
        const r = await runAction(() => removeDocument({ documentId: id }));
        if (r.ok) toast.success("Removed.");
        // Its row, and the button focus went back to, are on their way out
        // (R-M60).
        if (r.ok) attachRef.current?.focus();
      } finally {
        setRemoving(null);
      }
    });
  }

  return (
    <Dialog onOpenChange={() => setPicked(undefined)}>
      <DialogTrigger asChild>
        {count > 0 ? (
          <Button variant="ghost" size="xs" className="gap-0.5 px-1 text-muted-foreground" aria-label={`Paperwork for ${subject}: ${count} attached`}>
            <Paperclip />
            {count}
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-xs"
            // Always there, quietly: a phone has no hover to reveal it, and a
            // phone is where a receipt gets photographed (M46 again, S54).
            // Muted, not faded: at half strength it was 2.14:1 (R-M56).
            className="text-muted-foreground hover:text-foreground data-[state=open]:text-foreground"
            aria-label={`Attach a receipt or invoice to ${subject}`}
          >
            <Paperclip />
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className={shown ? "sm:max-w-3xl" : "sm:max-w-lg"}>
        <DialogHeader>
          <DialogTitle>Paperwork</DialogTitle>
          <DialogDescription className="truncate" title={description}>
            {description}
          </DialogDescription>
        </DialogHeader>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (canEdit) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void upload(e.dataTransfer.files);
          }}
          className={cn(
            "min-w-0 rounded-lg border border-dashed p-1 transition-colors",
            dragging && "border-primary bg-muted/50"
          )}
        >
          {count === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              Nothing attached yet. Drop a receipt, invoice or bill here — PDF or image, up to {fileMb(10)} MB.
            </p>
          ) : (
            <ul className="divide-y">
              {documents.map((d) => (
                <li key={d.id} className="flex min-w-0 items-center gap-3 px-2 py-2">
                  {d.contentType === "application/pdf" ? (
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <ImageIcon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      aria-expanded={shown?.id === d.id}
                      onClick={() => setPicked(shown?.id === d.id ? null : d.id)}
                      className="block max-w-full truncate text-left text-sm hover:underline"
                      title={d.filename}
                    >
                      {d.filename}
                    </button>
                    <div className="text-xs text-muted-foreground">
                      {formatBytes(d.sizeBytes)} · {formatDate(new Date(d.createdAt))}
                    </div>
                  </div>
                  <Button variant="ghost" size="icon-sm" className="text-muted-foreground" asChild>
                    <a href={`/api/documents/${d.id}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${d.filename} in a new tab`}>
                      <ExternalLink />
                    </a>
                  </Button>
                  {canEdit && !locked && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="text-muted-foreground"
                          aria-label={`Remove ${d.filename}`}
                          // Not disabled: the confirm hands focus back here (R-M60).
                          aria-disabled={removing !== null}
                          onClick={(e) => removing !== null && e.preventDefault()}
                        >
                          {removing === d.id ? <Spinner /> : <Trash2 />}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Remove {d.filename}?</AlertDialogTitle>
                          <AlertDialogDescription>
                            The file is deleted from the books. The transaction itself doesn&rsquo;t change.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep it</AlertDialogCancel>
                          <AlertDialogAction variant="destructive" onClick={() => remove(d.id)}>
                            Remove
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {shown && (
          <FilePreview
            key={shown.id}
            src={`/api/documents/${shown.id}`}
            filename={shown.filename}
            contentType={shown.contentType}
            className="h-[60dvh] rounded-lg"
          />
        )}

        {canEdit && (
        <DialogFooter>
          <input
            ref={input}
            type="file"
            accept={FILE_TYPES}
            multiple
            className="hidden"
            onChange={(e) => void upload(e.target.files)}
          />
          <input ref={camera} type="file" accept={PHOTO_TYPES} capture="environment" className="hidden" onChange={(e) => void upload(e.target.files)} />
          {/* Where there is a camera to open: a touch screen. */}
          <Button variant="outline" className="hidden pointer-coarse:inline-flex" onClick={() => !uploading && camera.current?.click()} aria-disabled={uploading}>
            <Camera />
            Take a photo
          </Button>
          <Button ref={attachRef} onClick={() => !uploading && input.current?.click()} aria-disabled={uploading}>
            {uploading ? <Spinner /> : <Upload />}
            {uploading ? "Attaching…" : "Attach file"}
          </Button>
        </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
