"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Ban, FileText, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import ConfirmButton from "@/components/ConfirmButton";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { FILE_TYPES, sendFile } from "@/lib/uploadClient";
import { removeBill, removeFile } from "../actions";

export function RemoveBillButton({ id, closed }: { id: string; closed: boolean }) {
  const router = useRouter();
  return closed ? (
    <ConfirmButton
      action={() => removeBill(id)}
      confirm={{
        title: "Void this bill?",
        description: "It is dated in a closed period, so it stays here, and on the accrual reports it comes off today rather than on its own day.",
        yes: "Void bill", destructive: true,
      }}
      variant="outline"
      done="Bill voided."
    >
      <Ban />
      Void
    </ConfirmButton>
  ) : (
    <ConfirmButton
      action={() => removeBill(id)}
      confirm={{
        title: "Delete this bill?",
        description: "Its file goes with it. This can't be undone.",
        yes: "Delete bill", destructive: true,
      }}
      variant="outline"
      done="Bill deleted."
      onDone={() => router.push("/bills")}
    >
      <Trash2 />
      Delete
    </ConfirmButton>
  );
}

/** The bill itself, as a PDF or a photo. */
export function BillFilePanel({ id, file, closed, canEdit }: { id: string; file: { filename: string } | null; closed: boolean; canEdit: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [, start] = useTransition();

  async function upload(f: File | undefined) {
    if (!f || uploading) return;
    setUploading(true);
    try {
      const r = await runAction(() => sendFile(`/api/bills/${id}/file`, f));
      if (r.ok) {
        toast.success("Attached.");
        // A fetch to a route, not an action: the fresh page doesn't come back with it.
        start(() => router.refresh());
      }
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">The bill itself</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {file ? (
          <div className="flex items-center justify-between gap-2">
            <a href={`/api/bills/${id}/file`} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-2 hover:underline">
              <FileText className="size-4 shrink-0 text-muted-foreground" />
              {/* Wrapped, not cut: a long name is told from another by its end. */}
              <span className="break-all">{file.filename}</span>
              <span className="sr-only">(opens in a new tab)</span>
            </a>
            {canEdit && !closed && (
              <ConfirmButton
                action={() => removeFile(id)}
                confirm={{
                  title: "Remove the file?",
                  description: `${file.filename} is deleted from your books. The bill stays.`,
                  yes: "Remove", destructive: true,
                }}
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${file.filename}`}
                done="File removed."
              >
                <Trash2 />
              </ConfirmButton>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground">No file attached.</p>
        )}
        {canEdit && !(file && closed) && (
          <>
            <input
              ref={input}
              type="file"
              accept={FILE_TYPES}
              aria-label="The bill as a PDF or a photo"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => upload(e.target.files?.[0])}
            />
            <Button type="button" variant="outline" className="w-full" aria-disabled={uploading} onClick={() => !uploading && input.current?.click()}>
              {uploading ? <Spinner /> : <Upload />}
              {uploading ? "Attaching…" : file ? "Replace it" : "Attach a PDF or photo"}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
