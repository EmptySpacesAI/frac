"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Focus for a control whose own action takes it off the page — Restore on an
 * archived account, Forget on a rule, Match on a transaction that becomes a
 * transfer. Removed while it has focus, it leaves focus on <body>, and the
 * next Tab starts from the top of the page (R-M60).
 *
 * Put the returned ref on the control, and on its dialog's content if the
 * same update closes the dialog: if focus is inside either as the component
 * unmounts, it moves to `fallback()` — by default the page's main column,
 * which the layout keeps.
 */
export function useFocusFallback(fallback?: () => HTMLElement | null | undefined) {
  const nodes = useRef(new Set<HTMLElement>());
  const to = useRef(fallback);
  useLayoutEffect(() => {
    to.current = fallback;
  });
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    nodes.current.add(node);
    return () => {
      nodes.current.delete(node);
    };
  }, []);
  useLayoutEffect(() => {
    const owned = nodes.current;
    // A component's layout cleanup runs before React detaches its children's
    // refs or takes their nodes out, so focus is still where the user left it.
    return () => {
      const active = document.activeElement;
      if (![...owned].some((n) => n.contains(active))) return;
      // After the commit, when the fallback may have gone in the same update
      // (the last archived account takes its list with it).
      queueMicrotask(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const next = to.current?.();
        (next?.isConnected ? next : document.getElementById("main"))?.focus();
      });
    };
  }, []);
  return ref;
}
