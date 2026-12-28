"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Esc puts a chart's hover tooltip away until the pointer leaves and comes
 * back: it can sit over the figures beneath (WCAG 1.4.13). Only while the
 * pointer is over the chart, so Esc closing ⌘K or a dialog elsewhere doesn't
 * leave the next hover without its tooltip. Spread `hover` on the chart's
 * container, and give the tooltip `active={dismissed ? false : undefined}`.
 */
export function useTooltipDismiss(): { dismissed: boolean; hover: { onMouseEnter: () => void; onMouseLeave: () => void } } {
  const [dismissed, setDismissed] = useState(false);
  const hovering = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && hovering.current) setDismissed(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return {
    dismissed,
    hover: {
      onMouseEnter: () => {
        hovering.current = true;
        setDismissed(false);
      },
      onMouseLeave: () => {
        hovering.current = false;
        setDismissed(false);
      },
    },
  };
}
