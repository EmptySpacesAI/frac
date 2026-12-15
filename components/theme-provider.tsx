"use client";

import { useEffect } from "react";
import { ThemeProvider as NextThemesProvider, useTheme } from "next-themes";

// Light / dark / system, as a `.dark` class on <html> — what the `dark:`
// variant and the token overrides in globals.css key off. next-themes injects
// the no-flash script itself. storageKey "theme" is the key the old hand-rolled
// toggle used, so a saved choice carries over.
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      storageKey="theme"
      disableTransitionOnChange
    >
      <ThemeColor />
      {children}
    </NextThemesProvider>
  );
}

// The browser's bar follows the theme picked in the app, not only the
// device's: the layout's theme-color tags key off prefers-color-scheme, so
// Dark on a light phone kept a Paper bar over an Ink page (R-L87). Each tag's
// colour is the one its media query names; the picked theme's is set on all.
function ThemeColor() {
  const { resolvedTheme } = useTheme();
  useEffect(() => {
    if (resolvedTheme !== "light" && resolvedTheme !== "dark") return;
    const tags = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
    // Each tag's own colour, kept before the first overwrite.
    for (const m of tags) m.dataset.color ??= m.content;
    const want = tags.find((m) => m.media.includes(resolvedTheme))?.dataset.color;
    if (!want) return;
    for (const m of tags) m.content = want;
  }, [resolvedTheme]);
  return null;
}
