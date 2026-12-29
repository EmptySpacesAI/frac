"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { Search } from "lucide-react";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { toastError } from "@/lib/runAction";
import LazyBoundary from "@/components/LazyBoundary";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group";
import { useSettingsDialog } from "./SettingsDialog";

// ⌘K: one search for the app. It jumps to pages — taken from components/nav.ts, so it never offers one the
// sidebar doesn't have — and finds what is in the books: accounts and
// transactions, from lib/search.ts through app/api/search.
//
// Every page loads this file, and most visits never open the palette, so only
// what must be there from the start is here: the shortcut, the button, whether
// it is open, and the dialog around it. What it shows (CommandPaletteBody.tsx,
// and the list library under it) is fetched the first time it opens. The body
// lives inside DialogContent, which Radix unmounts while closed, so nothing is
// asked of the server until somebody opens it either.
const CommandPaletteBody = dynamic(() => import("./CommandPaletteBody"), { ssr: false });

/**
 * Starts the body on its way, for a control that is about to open the palette.
 * A fetch that fails here is not this control's to report.
 */
const warm = () => void import("./CommandPaletteBody").catch(() => {});

type Workspace = { id: string; name: string };

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

const PaletteContext = createContext<{ open: () => void } | null>(null);

/** Opens the palette — what ⌘K does, for a control that shows it. */
function useCommandPalette(): { open: () => void } {
  const ctx = useContext(PaletteContext);
  if (!ctx) throw new Error("useCommandPalette needs a CommandPaletteProvider above it.");
  return ctx;
}

export function CommandPaletteProvider({
  workspace,
  workspaces,
  asks,
  children,
}: {
  workspace: Workspace;
  workspaces: Workspace[];
  /** Whether Ask is among the pages (components/nav.ts → navFor). */
  asks: boolean;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  // Each opening gets a fresh search. Radix unmounts the body once it has
  // closed, but one reopened while still animating out would keep the last
  // query; keying the body by opening starts it over either way.
  const [opening, setOpening] = useState(0);
  // The first opening has no body yet. Until it arrives a plain box stands in
  // for its search box, in the same place and taking focus as it will, so ⌘K
  // followed straight by typing loses nothing: what was typed is handed over.
  const [ready, setReady] = useState(false);
  const [typed, setTyped] = useState("");
  const onReady = useCallback(() => {
    setReady(true);
    setTyped("");
  }, []);
  const openRef = useRef(false);
  const focus = useFocusReturn();
  // Run once the palette has finished closing — opening General while it is
  // still animating out would have its focus handed back to the page.
  const afterClose = useRef<(() => void) | null>(null);
  const setOpen = useCallback(
    (open: boolean) => {
      if (open && !openRef.current) {
        setOpening((n) => n + 1);
        // One closed before its body arrived leaves nothing typed behind.
        setTyped("");
        focus.remember();
        // Reopened mid-close, the last close never finished; what it was
        // going to do is no longer wanted.
        afterClose.current = null;
      }
      openRef.current = open;
      setIsOpen(open);
    },
    [focus]
  );
  const settings = useSettingsDialog();
  const api = useMemo(() => ({ open: () => setOpen(true) }), [setOpen]);

  // ⌘K on a Mac, Ctrl+K elsewhere — from anywhere, a text field included.
  // Not Ctrl+K on a Mac: in a text field there it deletes to the end of the line.
  useEffect(() => {
    const mac = isMac();
    function onKeyDown(e: KeyboardEvent) {
      // Autofill sends keydowns with no key.
      if (e.key?.toLowerCase() !== "k" || e.shiftKey || e.altKey) return;
      if (!(mac ? e.metaKey : e.ctrlKey)) return;
      e.preventDefault();
      setOpen(!openRef.current);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  function done(then?: () => void) {
    afterClose.current = then ?? null;
    setOpen(false);
  }

  return (
    <PaletteContext.Provider value={api}>
      {children}
      <Dialog open={isOpen} onOpenChange={setOpen}>
        {/* Pinned from the top rather than centred: results arrive a moment
            after the pages do, and a centred dialog would jump each time its
            height changed under the cursor. */}
        <DialogContent
          className="top-[12vh] translate-y-0 overflow-hidden p-0 sm:max-w-xl"
          showCloseButton={false}
          onCloseAutoFocus={(e) => {
            // Back to where focus was before ⌘K — then General, if that was
            // the choice, which returns there in turn when it closes.
            focus.restore(e);
            const then = afterClose.current;
            afterClose.current = null;
            then?.();
          }}
        >
          <DialogTitle className="sr-only">Search</DialogTitle>
          <DialogDescription className="sr-only">
            Go to a page, an account or a transaction.
          </DialogDescription>
          {!ready && <StandIn value={typed} onChange={setTyped} />}
          {/* The body's file may not arrive (offline, or deployed over since
              the page loaded): the palette closes and says so, and the page
              under it stays. Fetched once: a later opening says the same. */}
          <LazyBoundary
            key={opening}
            onError={() => {
              setOpen(false);
              toastError("Search couldn't be loaded. Reload the page and try again.");
            }}
          >
            <CommandPaletteBody
              key={opening}
              workspace={workspace}
              workspaces={workspaces}
              asks={asks}
              typed={typed}
              onReady={onReady}
              onDone={done}
              openGeneral={settings.open}
            />
          </LazyBoundary>
        </DialogContent>
      </Dialog>
    </PaletteContext.Provider>
  );
}

/**
 * The search box as components/ui/command.tsx draws it (Command and
 * CommandInput: keep the classes in step), without the library behind it.
 */
function StandIn({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="flex size-full flex-col overflow-hidden rounded-xl! bg-popover p-1 text-popover-foreground">
      <div className="p-1 pb-0">
        <InputGroup className="h-8! rounded-lg! border-input/30 bg-input/30 shadow-none! *:data-[slot=input-group-addon]:pl-2!">
          <input
            type="text"
            className="w-full text-sm outline-hidden"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Search pages, accounts and transactions…"
            aria-label="Search pages, accounts and transactions"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <InputGroupAddon>
            <Search className="size-4 shrink-0 opacity-50" />
          </InputGroupAddon>
        </InputGroup>
      </div>
    </div>
  );
}

/** The top bar's search field: opens the palette, and shows its shortcut. */
export function SearchButton() {
  const palette = useCommandPalette();
  // Which key to show is only known in the browser; until then, none.
  const [mac, setMac] = useState<boolean | null>(null);
  useEffect(() => setMac(isMac()), []);

  return (
    <button
      type="button"
      onClick={palette.open}
      // A pointer over it or focus on it is likely a press next.
      onPointerEnter={warm}
      onFocus={warm}
      // The platform's own shortcut once known (A6-35).
      aria-keyshortcuts={mac === null ? undefined : mac ? "Meta+K" : "Control+K"}
      className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 text-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <Search className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-left">Search…</span>
      {mac !== null && (
        <kbd className="pointer-events-none hidden h-5 shrink-0 items-center border bg-muted px-1.5 font-mono text-xs font-medium text-muted-foreground sm:inline-flex">
          {mac ? "⌘K" : "Ctrl K"}
        </kbd>
      )}
    </button>
  );
}
