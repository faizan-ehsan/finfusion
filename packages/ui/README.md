# @finfusion/ui

The design tokens: one `tokens.json` that both apps take their colours, gradients,
fonts, spacing, radii, elevation, motion and breakpoints from (roadmap doc 09). How
the tokens are used — the rules every screen follows — is in `docs/design-system.md`.

| File | What it is |
|---|---|
| `tokens.json` | The source. Colour sets `light`, `dark` and `trading`, plus `gradient`, `font`, `space`, `radius`, `elevation`, `motion`, `breakpoint` |
| `src/tokens.ts` | Typed access for TypeScript: `designTokens`, `lightColors`, `darkColors`, `motion`, `breakpoints` |
| `src/styles/tokens.css` | CSS variables generated from `tokens.json` |
| `packages/ui/scripts/tokens-to-css.mjs` | The generator |

## Changing a token

1. Edit `tokens.json`.
2. `pnpm --filter @finfusion/ui gen:css` regenerates `src/styles/tokens.css`. Never
   edit that file by hand; it says so in its first line.
3. Copy the changed variables into `apps/web/src/app/globals.css`, which inlines them
   so the web app is self-contained.
4. Mirror the change in `apps/mobile/lib/theme/app_theme.dart`. The Flutter theme
   copies the values by hand, so a token changed only here changes neither app.
5. Check both themes: the web tests and Playwright screens, and the Flutter goldens
   (`flutter test test/golden`). Text must keep WCAG AA contrast (4.5:1).

Steps 3 and 4 are manual, which is a known gap: nothing fails if the copies drift.

## What is not here

Shared React components and a Storybook catalog. Components live in the apps
(`apps/web/src/components`, `apps/mobile/lib/widgets`) because no second app shares
them yet; ADR-024 records the choice and when to revisit it.
