"use client";

import { useEffect, useState } from "react";

// One polite live region for the app, so a result that only changes on screen
// is also said (sweep S82, D2-12): a category set, a value copied. Mounted
// once in the app shell; `announce` from anywhere on the client.

let setMessage: ((text: string) => void) | null = null;

export function announce(text: string): void {
  setMessage?.(text);
}

export default function Announcer() {
  const [text, setText] = useState("");
  useEffect(() => {
    setMessage = (t: string) => {
      // Cleared first, so the same words twice are read twice.
      setText("");
      requestAnimationFrame(() => setText(t));
    };
    return () => {
      setMessage = null;
    };
  }, []);
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {text}
    </div>
  );
}

/**
 * A polite status that mounts empty and gets its words a moment later, for a
 * screen that appears saying "Loading…": a status that appears with its text
 * already in is often not read (R-M61). Nothing is said if it's gone first.
 */
export function LiveStatus({ text, className }: { text: string; className?: string }) {
  const [shown, setShown] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setShown(text), 100);
    return () => clearTimeout(t);
  }, [text]);
  return (
    <div role="status" className={className}>
      {shown}
    </div>
  );
}
