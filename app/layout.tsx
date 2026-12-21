import type { Metadata, Viewport } from "next";
import { BRAND } from "@/lib/brand";
import { Geist, Geist_Mono } from "next/font/google";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import RouteProgress from "@/components/RouteProgress";
import "./globals.css";

// The theme's two web fonts, the Frac website's: self-hosted by next/font,
// downloaded at build time, served from /_next/static with a size-adjusted
// fallback, so first paint doesn't wait on fonts.googleapis.com and no
// visitor's IP goes to Google (M41). globals.css's --font-sans / --font-mono
// read these variables. Both are variable fonts, so every weight comes along.
const geist = Geist({ subsets: ["latin"], variable: "--font-geist", display: "swap" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });

// Search and social, from lib/brand.ts. The icons (app/icon.svg, favicon.ico,
// apple-icon.png) and the social card (app/opengraph-image.png,
// twitter-image.png) are Next's file conventions: it writes their tags.
// Everything here describes /login, the one page a stranger or a crawler can
// reach — the rest redirects there.
export const metadata: Metadata = {
  metadataBase: new URL(BRAND.url),
  title: { default: `${BRAND.name} — ${BRAND.tagline}`, template: `%s · ${BRAND.name}` },
  description: BRAND.description,
  applicationName: BRAND.name,
  creator: BRAND.maker.name,
  publisher: BRAND.maker.name,
  category: "finance",
  keywords: [...BRAND.keywords],
  openGraph: {
    type: "website",
    siteName: BRAND.name,
    title: `${BRAND.name} — ${BRAND.tagline}`,
    description: BRAND.description,
    url: "/login",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: `${BRAND.name} — ${BRAND.tagline}`,
    description: BRAND.description,
  },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: [
    // The page backgrounds (app/globals.css --background) — A6-34.
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#15171b" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${geist.variable} ${geistMono.variable}`}>
      <body className="min-h-svh">
        <ThemeProvider>
          <TooltipProvider>
            <RouteProgress />
            {children}
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
