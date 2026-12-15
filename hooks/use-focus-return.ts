"use client";

import { useCallback, useMemo, useRef } from "react";

/**
 * Focus for a dialog opened from state rather than by its own Trigger. Radix
 * hands focus back to the Trigger on close; with none it lands on <body>, and
 * the next Tab starts from the top of the page. Call `remember` as the dialog
 * opens — with the element to return to, or nothing for whatever has focus
 * now — and pass `restore` as the dialog's onCloseAutoFocus.
 */
export function useFocusReturn() {
  const target = useRef<HTMLElement | null>(null);
  const remember = useCallback((el?: HTMLElement | null) => {
    target.current = el ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }, []);
  const restore = useCallback((e: Event) => {
    e.preventDefault();
    const el = target.current;
    target.current = null;
    // Gone if the dialog navigated away or the row it came from re-rendered
    // out; then there is nowhere better than where the browser puts it.
    if (el?.isConnected) el.focus();
  }, []);
  return useMemo(() => ({ remember, restore }), [remember, restore]);
}
