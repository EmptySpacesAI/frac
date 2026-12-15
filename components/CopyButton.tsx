"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toastError } from "@/lib/runAction";
import { announce } from "@/components/Announcer";
import { Button } from "@/components/ui/button";

export default function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  // One timer: a second click restarts the 2 s rather than the first one's
  // cutting it short, and none is left to fire after unmount.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      announce("Copied.");
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard permission (or not a secure context): the text is on
      // screen to select by hand.
      toastError("Couldn't copy — select the text and copy it by hand.");
    }
  }
  return (
    <Button type="button" variant="outline" size="icon-sm" onClick={copy} aria-label={label}>
      {copied ? <Check /> : <Copy />}
    </Button>
  );
}
