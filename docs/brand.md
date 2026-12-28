# Brand

What Frac says about itself (titles, search snippet, social card, manifest, /login) is in
`lib/brand.ts`.

The logo kit is a mark of two slanted strokes in Flame (`#FA520F`) beside the wordmark
"frac", lowercase. `public/brand/` holds it, served at `/brand/…`:

| File | For |
| -- | -- |
| `frac-logo.svg` / `.png` | Light backgrounds: Flame mark, Ink wordmark |
| `frac-logo-on-dark.svg` / `.png` | Dark backgrounds: Flame mark, Paper wordmark |
| `frac-logo-ink.svg`, `frac-logo-paper.svg` | One colour, Ink or Paper |
| `frac-logo-stacked.svg`, `frac-logo-stacked-on-dark.svg` | Mark above the wordmark |
| `frac-mark.svg` / `.png`, `frac-mark-ink.svg`, `frac-mark-paper.svg` | The mark alone |
| `frac-icon.svg` / `.png` | App icon: Flame mark on the Ink tile (also `icon-192/512.png`, `app/apple-icon.png`) |
| `frac-icon-flame.svg` / `.png` | Avatar: Ink mark on a Flame tile |

The mark is drawn as exact arcs and tangents, the wordmark traced. The app itself shows
the wordmark alone (`components/Brand.tsx` → `Logo`, on /login, /welcome and the OAuth
consent page): the Frac website's lowercase "frac", drawn inline in `currentColor`, so it
is Ink in light and white in dark. It is not the kit's wordmark, and the mark is not
beside it; the mark appears in the app as the icon. `app/icon.svg` (the tab,
`favicon.ico`, the sidebar's tile) is a small-size cut of the mark with
the gap between the strokes opened up; it says how the PNGs are rendered. The Empty
Spaces logo appears only in the "by Empty Spaces" credit
(`components/EmptySpacesLogo.tsx`) and the README (`docs/images/empty-spaces-logo*.svg`). The social card is rendered by `pnpm render:og`
(`scripts/renderOg.tsx`), which sets its headline in ALT Mistral, loaded from
`scripts/assets/alt-mistral-regular.otf`. That font is third-party and not
redistributable, so it is not in the repo: supply it there before rendering. The
rendered PNGs (`app/opengraph-image.png`, `app/twitter-image.png`) are committed, so
nobody else needs it.

The README's screenshots (`docs/images/`) are the app itself in both themes, at 1440 px
wide, showing a made-up company. Never take one of real books. Its example conversation
quotes the Overview's figures, so change the two together.
