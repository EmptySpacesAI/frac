"use client"

import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      // A close button on every toast; errors are raised through toastError
      // (lib/runAction.ts) and stay until dismissed — for nine components the
      // toast is the only failure surface, and four seconds is not a chance
      // to read it (M48, WCAG 2.2.1).
      closeButton
      duration={6000}
      // A modal dialog sets pointer-events: none on <body>, and the toasts
      // inherit it: one raised over an open dialog couldn't be dismissed.
      // The dialog and the sheet in turn don't take a press on a toast for a
      // press outside them (components/ui/dialog.tsx, sheet.tsx).
      toastOptions={{
        classNames: {
          toast: "pointer-events-auto",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
