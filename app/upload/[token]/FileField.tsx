"use client";

import type { ChangeEvent, ComponentProps } from "react";
import { fileBytes, fileMb } from "@/lib/fileLimit";
import { fit } from "@/lib/uploadClient";

/**
 * The upload form's file input. The form posts by itself, so what a page with
 * sendFile does before sending is done as the file is picked: a photo over the
 * limit is shrunk, and anything still over it is refused here, because a host
 * with a limit of its own (lib/fileLimit.ts) answers with a bare error page.
 */
export default function FileField(props: Omit<ComponentProps<"input">, "type" | "onChange">) {
  async function picked(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.setCustomValidity("");
    if (!file || file.size <= fileBytes(10)) return;
    // Holds the form until the smaller photo is in.
    input.setCustomValidity("Making that photo smaller. Try again in a moment.");
    const smaller = await fit(file);
    if (input.files?.[0] !== file) return; // Another was picked meanwhile.
    if (smaller.size > fileBytes(10)) {
      input.setCustomValidity(`That file is over ${fileMb(10)} MB.`);
      input.reportValidity();
      return;
    }
    const files = new DataTransfer();
    files.items.add(smaller);
    input.files = files.files;
    input.setCustomValidity("");
  }
  return <input {...props} type="file" onChange={picked} />;
}
