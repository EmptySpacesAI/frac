"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { postForm } from "@/lib/uploadClient";

/**
 * The upload link's form. Sent by script, so the file can go by way of the
 * bucket where there is one (lib/uploadStore.ts); without script the form posts
 * itself. Either way the route's redirect says how it went.
 */
export default function UploadForm({ token, children }: { token: string; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const action = `/api/documents/upload/${token}`;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    let to = `/upload/${token}?error=attach`;
    try {
      const res = await postForm(action, form, token);
      if (res.redirected) to = res.url;
    } catch {
      // The page says it couldn't be attached, and the link is still good.
    }
    window.location.replace(to);
  }

  return (
    <form action={action} method="post" encType="multipart/form-data" onSubmit={submit}>
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        {children}
      </fieldset>
    </form>
  );
}
