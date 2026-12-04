# ModelSure symbol: Mulberry

Fourteen dots grown into one berry. It is used on its own and never next to the wordmark: app icon, favicon, avatars, notifications, stickers, the corner of the app. Where the name has to be read, use the wordmark. The proof sheet is [sheet.html](sheet.html); the exploration that led here is the design canvas "ModelSure symbol" on claude.ai.

## Idea

A mulberry is not one fruit. It is many small drupelets grown together, each whole on its own. A benchmark built from your own traffic is the same: hundreds of real requests, each a case that happened, grown into one thing you can judge a model by.

- **Each dot is a case.** Fourteen, in rows of 2, 3, 4, 3, 2.
- **Together they are the benchmark.** The outline is a hexagon, the shape things take when they pack without waste.
- **Symmetric both ways**, left to right and top to bottom.

The brand colour was already mulberry; the symbol is its namesake. It is the one warm note in an otherwise exact, instrument-like brand.

## Construction

| Part | Rule |
|---|---|
| Grid | Triangular. Every centre is one pitch (16) from its neighbours; rows are √3⁄2 pitch apart |
| Dots | 14 across, so the gap is 2, an eighth of the pitch |
| Master | `viewBox 0 0 62 69.426` |
| Small cut | 7 dots (2, 3, 2) on a 16 px grid, pitch 5, for 20 px and below |
| Clear space | One pitch on every side |

## Files

| File | Use |
|---|---|
| `symbol.svg` | Master, `currentColor`. Size it by height |
| `symbol-ink.svg`, `symbol-white.svg` | Same drawing, colour fixed (`#150F15`, `#FFFFFF`) |
| `symbol-small.svg` | Seven-dot cut, `currentColor`, for 20 px and below |
| `symbol-tile.svg` | App icon and avatar: white on deep mulberry `#4A2649`. Square; platforms apply their mask. Symbol at 65% of the tile height, centred |
| `symbol-tile-small.svg` | Seven-dot tile for icons and avatars under 40 px |
| `symbol-tile-ink.svg`, `symbol-tile-light.svg` | Neutral tiles |
| `symbol-tile-1024.png`, `-512.png`, `-180.png` | App stores, social avatars, `apple-touch-icon` |
| `symbol-favicon.svg` | Browser tab: seven-dot cut, ink, or `#F4F0F4` under `prefers-color-scheme: dark` |

## Rules

- The symbol is ink or white. Its tile may be deep mulberry, ink or light. Never colour the dots in the accent, a supporting hue or a verdict colour, and never one dot differently.
- Fourteen dots, as drawn. Don't add, remove or move one, tighten the gaps, or add a stem or leaf.
- Never beside the wordmark. Never inside a circle or ring; an avatar the platform crops to a circle is fine.
- Never beside a verdict, and never at verdict-mark size; the verdict disc is never drawn in clusters.
