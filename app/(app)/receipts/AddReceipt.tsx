"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Camera, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { FILE_TYPES, PHOTO_TYPES, sendFile } from "@/lib/uploadClient";

/** Takes a photo, or picks files; one alone opens, to say what it is. */
export default function AddReceipt({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const camera = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState(false);
  const [opening, start] = useTransition();
  const busy = sending || opening;

  async function add(input: HTMLInputElement) {
    const picked = Array.from(input.files ?? []);
    // The same photo picked again is a change to hear about.
    input.value = "";
    if (!picked.length || busy) return;
    setSending(true);
    const ids: string[] = [];
    try {
      for (const f of picked) {
        const r = await runAction(() => sendFile("/api/receipts", f, { workspaceId }));
        if (r.ok && "id" in r && r.id) ids.push(r.id);
      }
    } finally {
      setSending(false);
    }
    if (picked.length === 1 && ids.length === 1) return start(() => router.push(`/receipts/${ids[0]}`));
    if (ids.length) {
      toast.success(ids.length === 1 ? "1 receipt added." : `${ids.length} receipts added.`);
      // A fetch to a route, not an action: the fresh list doesn't come back with it.
      start(() => router.refresh());
    }
  }

  return (
    <>
      <input ref={camera} type="file" accept={PHOTO_TYPES} capture="environment" className="hidden" onChange={(e) => void add(e.currentTarget)} />
      <input ref={files} type="file" accept={FILE_TYPES} multiple className="hidden" onChange={(e) => void add(e.currentTarget)} />
      {/* Where there is a camera to open: a touch screen. */}
      <Button className="hidden pointer-coarse:inline-flex" aria-disabled={busy} onClick={() => !busy && camera.current?.click()}>
        {busy ? <Spinner /> : <Camera />}
        Take a photo
      </Button>
      <Button className="pointer-coarse:hidden" aria-disabled={busy} onClick={() => !busy && files.current?.click()}>
        {busy ? <Spinner /> : <Upload />}
        Add receipts
      </Button>
      <Button variant="outline" className="hidden pointer-coarse:inline-flex" aria-disabled={busy} onClick={() => !busy && files.current?.click()}>
        <Upload />
        Choose files
      </Button>
    </>
  );
}
