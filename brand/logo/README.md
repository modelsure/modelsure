# ModelSure logo

**Idea.** One word, two weights: "model" in Geist 400 and "sure" in Geist 600. The name reads as what the product does: it takes a model and returns a verdict you can be sure of. One weight step, one colour, nothing added.

## Primary and secondary
| | File | Use |
|---|---|---|
| Primary | `wordmark.svg` (`currentColor`), `wordmark-ink.svg`, `wordmark-white.svg` | Everywhere by default: site, app, docs, social. `wordmark-compact.svg` is the same drawing, kept so existing imports work. |
| Secondary | `wordmark-caps.svg` (+ `-ink`, `-white`) | Engraved or stamped contexts, next to monospace (terminal headers, CLI output, file headers), or wherever only one weight can be used. |
| Symbol | [`symbol/`](symbol/README.md) | Mulberry: app icon, favicon, avatars. Used alone, never beside the wordmark. |
| Retired | `mark.svg`, `favicon.svg` | The old `ms` mark. Kept only until the app and site point at `symbol/`; don't use it in anything new. |
| Social | `og.svg` | 1200×630 card with the line "Your own benchmark, built from your own traffic." Export it to PNG for platforms that need one. |

`sheet.html` shows the whole system. `archive/` keeps the earlier directions A to G, unused.

## Construction
- Outlined from Geist (SIL OFL). Geist appears only inside these drawings; the UI typefaces stay Inter and JetBrains Mono.
- "model": Geist 400, tracked −0.012em. "sure": Geist 600, tracked −0.008em, scaled by 0.993 so its x-height matches the 400 weight exactly (bold letters otherwise look taller).
- The join from l to s: 72 units (0.072em) from ink to ink. That is a little wider than the font's own spacing, because the tail of the l and the heavier s close the gap optically at small sizes.
- In the SVG the x-height is 30 units, the ascender 40.2 and the overshoot 0.7. The baseline sits 0.68 units above the bottom of the viewBox.
- The mark is `ms` with x-height 34 in a 96 tile, centred on the x-height band. The favicon is a separate 16 px optical cut (m 500, s 700) so the stems hold at that size.
- The secondary is Inter Display 500 capitals, tracked +0.10em, without the centre line.

## Clear space and minimum size
- Clear space: one x-height on every side, measured from the ink.
- Primary: at least 11 px tall (x-height 8 px). In a 48 px nav, use 11 to 12 px.
- Secondary: cap height of at least 9 px.
- Mark: 24 px or larger. Below that, use `favicon.svg`.

## Do
- Use ink on white or white on graphite.
- Size it by height in CSS and let the width follow. Align its baseline with the text beside it, not its box.
- Use the secondary where a second weight would look out of place, such as a monospace header.

## Don't
- Don't retype it in Geist or Inter, or set Geist in UI text.
- Don't swap the weights, add a third weight, or make the contrast bigger than 400 to 600.
- Don't colour "sure" (or any part) in the accent or a verdict colour. No gradient, outline or shadow.
- Don't capitalise the primary. Don't lock up the primary and secondary together.
- Don't place it closer than one x-height to other elements.
