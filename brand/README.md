# Brand Guidelines Configuration

Altair automatically validates uploaded artwork against the brand guidelines configured in this directory.

## Setup

1. Copy `brand-guideline.example.json` to `brand-guideline.json` (git-ignored).
2. Populate your brand rules:
   - `colors` — Official brand color names and `hex` values (plus optional `cmyk` arrays).
   - `fonts` — Licensed brand fonts and intended usage.
   - `forbiddenFonts` — Disallowed font families flagged during reviews.
   - `assets` — Official logos or reference assets placed in `brand/assets/` with paths relative to `brand-guideline.json` (and optional `aliases`).
3. Changes are hot-reloaded automatically—no bot restart required.

## Color Matching Behavior

`tolerance` (default `6`) defines the CIEDE2000 ΔE threshold for a valid brand color match. Colors slightly above tolerance (up to 3×) are flagged as near-miss brand violations, while unrelated photographic colors are ignored.

If `brand-guideline.json` does not exist, brand validation is silently skipped.
