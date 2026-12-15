"use client";

import { useEffect, useRef, useState } from "react";

// The bar across the top of the window while the app is waiting on the
// server: a page being opened, or a server action (categorise, sync, save…)
// and the fresh page it returns. Without it a slow answer — a page compiling
// in dev, the Aurora cluster waking — looks like a click that did nothing.
//
// Both are fetches Next makes with its own headers — `rsc` for a page,
// `next-action` for an action — so watching fetch covers every link, button
// and router.push at once, instead of each one tracking its own. Left out,
// because nobody is waiting on them: prefetches (`next-router-prefetch`, which
// Next puts on the AUTO prefetches a <Link> makes — the only kind this app
// uses), dev's refetch after a file save (`next-hmr-refresh`), and every other
// fetch (the ⌘K search shows its own "Searching…"; the sync watcher's poll of
// app/api/sync/status is a plain fetch so that it shows nothing).
//
// The header names are Next's, not a public API: they are in
// next/dist/client/components/app-router-headers.js. Check them on a Next
// upgrade — a rename fails silently, as a bar that never shows.

/** Shorter than this and the bar never shows, so quick actions don't flash it. */
const SHOW_AFTER_MS = 120;
/** How long finishing takes: run out to full width, then fade. */
const FINISH_MS = 400;

let inFlight = 0;
const listeners = new Set<(busy: boolean) => void>();
function changed() {
  for (const l of listeners) l(inFlight > 0);
}

function waitedOn(input: RequestInfo | URL, init?: RequestInit): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (headers.has("next-action")) return true;
  return headers.has("rsc") && !headers.has("next-router-prefetch") && !headers.has("next-hmr-refresh");
}

type PatchedWindow = Window & { __fetchBeforeRouteProgress?: typeof fetch };

function install() {
  const w = window as PatchedWindow;
  // Always wrap the browser's own fetch: in dev a Fast Refresh of this file
  // runs this again, and wrapping the last wrapper would stack them.
  const original = (w.__fetchBeforeRouteProgress ??= window.fetch);
  window.fetch = async (input, init) => {
    if (!waitedOn(input, init)) return original.call(window, input, init);
    inFlight++;
    changed();
    let ended = false;
    // Once only: the copy below can fail after it has been set up to end.
    const end = () => {
      if (ended) return;
      ended = true;
      inFlight--;
      changed();
    };
    let res: Response;
    try {
      res = await original.call(window, input, init);
    } catch (e) {
      end();
      throw e;
    }
    // Done when the payload has finished streaming in, not when its headers
    // arrive: a page streams its data after the first byte. A copy of the
    // body is read to the end for that; Next reads the original as before.
    // Nothing here may fail the fetch itself — at worst the bar ends early.
    try {
      const copy = res.clone().body;
      if (copy) copy.pipeTo(new WritableStream()).then(end, end);
      else end();
    } catch {
      end();
    }
    return res;
  };
}

type Phase = "idle" | "running" | "finishing";

export default function RouteProgress() {
  const [phase, setPhase] = useState<Phase>("idle");
  // Bumped to start the creep over from the left.
  const [run, setRun] = useState(0);
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    install();
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let visible = false;
    let finishing = false;

    function onChange(busy: boolean) {
      if (busy) {
        // A request joining a run already going changes nothing. One starting
        // while the last finishes waits out the delay like any other, so a
        // quick follow-up (categorising row after row) doesn't flash the bar
        // back; a slow one takes over from the finish.
        if (showTimer === undefined && (!visible || finishing)) {
          showTimer = setTimeout(() => {
            showTimer = undefined;
            clearTimeout(hideTimer);
            visible = true;
            finishing = false;
            setRun((n) => n + 1);
            setPhase("running");
          }, SHOW_AFTER_MS);
        }
        return;
      }
      if (showTimer !== undefined) {
        // Finished before it was worth showing.
        clearTimeout(showTimer);
        showTimer = undefined;
      }
      if (!visible || finishing) return;
      finishing = true;
      setPhase("finishing");
      hideTimer = setTimeout(() => {
        visible = false;
        finishing = false;
        setPhase("idle");
      }, FINISH_MS);
    }

    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
    };
  }, []);

  // Finishing runs the bar out from wherever the creep got to. In script, not
  // CSS: swapping the creep's animation for a transition in one style change
  // starts no transition, and the bar would snap to full width. A script
  // animation outranks the CSS one, so the creep can stay on underneath.
  useEffect(() => {
    const el = bar.current;
    if (phase !== "finishing" || !el) return;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.animate([{ scale: getComputedStyle(el).scale }, { scale: "1 1" }], {
        duration: 200,
        easing: "ease-out",
        fill: "forwards",
      });
    }
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, delay: 150, fill: "forwards" });
  }, [phase]);

  if (phase === "idle") return null;
  return (
    // Above dialogs (z-50): an action started from one shows here too. Hidden
    // from assistive tech: it has nothing a screen reader can use, and a page
    // that is loading says so itself (app/(app)/loading.tsx).
    <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-[3px]">
      {/* route-progress (globals.css) creeps toward the end and never reaches it. */}
      <div key={run} ref={bar} className="route-progress h-full origin-left bg-primary" />
    </div>
  );
}
