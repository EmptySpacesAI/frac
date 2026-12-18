import type { Metadata, Viewport } from "next";
import { BRAND } from "@/lib/brand";
import { Chakra_Petch, IBM_Plex_Mono } from "next/font/google";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import RouteProgress from "@/components/RouteProgress";
import "./globals.css";

// The theme's two web fonts, self-hosted by next/font: downloaded at build
// time, served from /_next/static with a size-adjusted fallback, so first
// paint doesn't wait on fonts.googleapis.com and no visitor's IP goes to
// Google (M41). globals.css's --font-sans / --font-mono read these variables.
// Applying a tweakcn theme that names other fonts: change the imports here.
// Neither is a variable font, so the weights the UI uses are listed.
const chakraPetch = Chakra_Petch({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-chakra-petch", display: "swap" });
const plexMono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex-mono", display: "swap" });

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
    // Paper and Ink, the page backgrounds (app/globals.css) — A6-34.
    { media: "(prefers-color-scheme: light)", color: "#fafaf6" },
    { media: "(prefers-color-scheme: dark)", color: BRAND.colors.tile },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${chakraPetch.variable} ${plexMono.variable}`}>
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
