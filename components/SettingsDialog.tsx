"use client";

import { createContext, useContext, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { toastError } from "@/lib/runAction";
import LazyBoundary from "@/components/LazyBoundary";
import type { GeneralSettings } from "./SettingsDialogBody";

// The dialog and its settings, fetched the first time it is opened: most
// visits never open it, and this file is in every page.
const SettingsDialogBody = dynamic(() => import("./SettingsDialogBody"), { ssr: false });

type SettingsDialogApi = {
  /** `returnTo` takes focus when the dialog closes; without it, whatever has focus now does. */
  open: (returnTo?: HTMLElement | null) => void;
};

const SettingsDialogContext = createContext<SettingsDialogApi | null>(null);

/** Opens Settings → General: the sidebar's item and the ⌘K palette both do. */
export function useSettingsDialog(): SettingsDialogApi {
  const ctx = useContext(SettingsDialogContext);
  if (!ctx) throw new Error("useSettingsDialog needs a SettingsDialogProvider above it.");
  return ctx;
}

/**
 * Settings → General, opened in place: the company's name and this browser's
 * theme. Everything with a page of its own — banks, the team, AI access,
 * rules — is in the sidebar instead. The dialog lives here, above the sidebar,
 * which on a phone is a sheet that unmounts when it closes.
 *
 * Whether it is open is kept here, so the first press counts whether or not
 * the dialog has been fetched yet: it opens as soon as it has, and focus goes
 * back to where that press was made.
 */
export function SettingsDialogProvider({ children, ...settings }: GeneralSettings & { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  // Once asked for, it stays: closing must not take it away mid-animation.
  const [asked, setAsked] = useState(false);
  const focus = useFocusReturn();
  const api = useMemo(
    () => ({
      open: (returnTo?: HTMLElement | null) => {
        focus.remember(returnTo);
        setAsked(true);
        setIsOpen(true);
      },
    }),
    [focus]
  );

  return (
    <SettingsDialogContext.Provider value={api}>
      {children}
      {/* Its file may not arrive (offline, or deployed over since the page
          loaded): said, with the page left as it is. Fetched once: a later
          press says the same. */}
      {asked && (
        <LazyBoundary
          onError={() => {
            setIsOpen(false);
            setAsked(false);
            toastError("Settings couldn't be loaded. Reload the page and try again.");
          }}
        >
          <SettingsDialogBody {...settings} open={isOpen} onOpenChange={setIsOpen} onCloseAutoFocus={focus.restore} />
        </LazyBoundary>
      )}
    </SettingsDialogContext.Provider>
  );
}
