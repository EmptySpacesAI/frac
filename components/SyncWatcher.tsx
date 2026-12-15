"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { announce } from "@/components/Announcer";

/**
 * How long the watcher waits without a sign of a live sync: the sync lease's
 * 15 minutes (lib/syncWorkspace.ts → LEASE_MINUTES, which a client component
 * can't import). A running sync renews its lease, so a "still running" answer
 * restarts the wait; nothing else keeps the watcher asking.
 */
const GIVE_UP_MS = 15 * 60_000;

type Answer = "running" | "done" | "signed-out" | "stop" | "unknown";

/** One question to app/api/sync/status, as the watcher acts on the answer. */
async function ask(workspaceId: string, signal: AbortSignal): Promise<Answer> {
  let res: Response;
  try {
    // A redirect is a session that ended (requireWorkspace sends it to sign in):
    // not followed to the sign-in page's HTML, which nothing here could read.
    res = await fetch(`/api/sync/status?${new URLSearchParams({ ws: workspaceId })}`, { signal, redirect: "manual", cache: "no-store" });
  } catch {
    return "unknown"; // offline, or the page is going: ask again later
  }
  if (res.type === "opaqueredirect" || res.status === 401) return "signed-out";
  // Another company in this tab's place (a switch in another tab, or access
  // taken away): nothing more to watch here.
  if (res.status === 409) return "stop";
  if (!res.ok) return "unknown";
  const body = (await res.json().catch(() => null)) as { running?: unknown } | null;
  return body?.running === true ? "running" : body?.running === false ? "done" : "unknown";
}

/**
 * While a sync runs in the background — a first import, or one that outlasted
 * the request (lib/syncWorkspace.ts → withinBudget) — asks whether it still
 * is and refreshes the page once it has finished, so its figures and the
 * bank's row land when the sync does, and says so to a screen reader. It used
 * to re-render the whole page every 5 s for as long as the lease lasted — 15
 * minutes of Aurora kept awake after a sync that died (R-M64). Slower the
 * longer it runs, and not while the tab is hidden. `running`: the page itself
 * saw the sync's lease, so its end is worth saying even if no answer here
 * caught it running.
 */
export default function SyncWatcher({
  active,
  workspaceId,
  running = active,
}: {
  active: boolean;
  workspaceId: string;
  running?: boolean;
}) {
  const router = useRouter();
  const pageSawRunning = useRef(running);
  useEffect(() => {
    pageSawRunning.current = running;
  }, [running]);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();
    const started = Date.now();
    let lastSignOfLife = started;
    let sawRunning = false;
    let announced = false;
    const next = () => {
      const age = Date.now() - started;
      timer = setTimeout(check, age < 60_000 ? 5_000 : age < 5 * 60_000 ? 15_000 : 30_000);
    };
    const check = async () => {
      if (stopped || Date.now() - lastSignOfLife > GIVE_UP_MS) return;
      if (document.visibilityState !== "hidden") {
        const answer = await ask(workspaceId, ctrl.signal);
        if (stopped || answer === "stop") return;
        if (answer === "signed-out") {
          // The page's own render sends a signed-out visitor to sign in.
          router.refresh();
          return;
        }
        if (answer === "running") {
          sawRunning = true;
          lastSignOfLife = Date.now();
        }
        if (answer === "done") {
          if (!announced && (sawRunning || pageSawRunning.current)) {
            announced = true;
            announce("Sync finished.");
          }
          router.refresh();
        }
      }
      next();
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [active, workspaceId, router]);
  return null;
}
