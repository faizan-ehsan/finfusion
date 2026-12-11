# Design system — how to use it (M00 §12)

One set of tokens feeds the web app, the merchant portal, the console and the
phone app. This page is for the person adding a screen: what to reach for, and
the rules every screen in the repository already follows. The full visual
specification is `roadmap/09-design-system.md`; this is the practical half.

## 1. Tokens — `packages/ui/tokens.json`

| Group | Keys | Use |
|---|---|---|
| `color.light` / `color.dark` | `bg`, `surface`, `surface2`, `border`, `text`, `textMuted`, `primary`, `primaryFg`, `accent`, `accentFg`, `violet`, `success`, `danger`, `warning`, `info`, `demo` | Every colour on every screen. Never a hex literal in a component. |
| `gradient` | `brand`, `gold`, `hero` | The balance card, the logo tile, the landing hero |
| `font` | `family` (Inter, Plus Jakarta Sans display, Noto Nastaliq Urdu), `size` | Type scale |
| `space`, `radius` | 4-px grid; `sm`…`xl`, `full` | Layout and corners |
| `elevation` | `e0`…`e3`, `glow` | Cards and dialogs (`shadow-e1` is the default card) |
| `motion` | `duration`, `easing` | Animations, which respect `prefers-reduced-motion` |
| `breakpoint` | `sm`…`2xl` | Responsive layouts |

`pnpm --filter @finfusion/ui gen:css` regenerates `src/styles/tokens.css` (CSS
custom properties) from the JSON. The web Tailwind config maps them to classes
— `bg-surface`, `text-muted`, `border-border`, `bg-primary text-primary-fg`,
`shadow-e1` — and the Flutter theme (`apps/mobile/lib/theme/app_theme.dart`,
`FF.*`) carries the same values for the phone.

## 2. Components

**Web** (`apps/web/src/components/ui/`): `Button` (variants `primary`, `outline`,
`ghost`, `destructive`; sizes; `loading`; `block`), `Field`, `OtpInput`,
`ConfirmDialog`, `Stepper`, `PageLoading`, `VirtualList`, `DemoBanner`,
`LanguageToggle`, `ThemeToggle`, `Logo`. Domain pieces live beside their
screens (`components/pay`, `components/money`, `components/merchant`, …) and are
built from these.

**Mobile** (`apps/mobile/lib/widgets/`): `GlassCard`, `GlassField`,
`GradientButton`, `GradientTitle`, `AuroraBackground`, `FadeInColumn`
(`ui_kit.dart`); `ErrorBanner`, `DemoBanner`, `ThemeToggle` (`common.dart`); the
step-up sheet (`step_up_sheet.dart`). `LanguageToggle` lives with the locale
provider in `core/locale_provider.dart`.

## 3. The rules every screen keeps

1. **Both languages from the first line.** Web: `const t = useT()` and keys in
   `apps/web/src/lib/i18n/*-en.ts` / `*-ur.ts`. Phone: `ref.watch(tProvider)`
   and `core/i18n/*_en.dart` / `*_ur.dart`. The parity tests refuse a key in one
   language only, a blank, a copied English value, or a mismatched placeholder;
   `scripts/scan-untranslated.mjs` refuses inline English anywhere in either app.
2. **Right to left is a layout, not a translation.** Use logical properties
   (`ms-`, `me-`, `ps-`, `start-`, `end-`, `text-start`), `rtl:rotate-180` on
   directional icons, and `dir="ltr"` / `Directionality(ltr)` on identifiers —
   amounts, IBANs, @tags, codes — so they never mirror.
3. **Western digits in Urdu.** Dates and numbers use `ur-PK-u-nu-latn` (web
   `useFmt()`); money keeps `en-US` grouping in both languages.
4. **Light and dark from tokens only.** A component that looks right in one
   theme and wrong in the other is using a literal colour.
5. **Accessible by default** (WCAG 2.1 AA): every icon-only button has an
   `aria-label` / `tooltip`; decorative icons are `aria-hidden`; colour is never
   the only signal (amounts carry a sign, statuses a word); focus rings stay
   visible; touch targets are at least 44 px.
6. **Every list has its four states**: loading skeleton, empty (with what to do
   next), error (with retry), and data.
7. **Sandbox is always visible.** `DemoBanner` on every signed-in shell.

## 4. Checking a new screen

- `pnpm --filter @finfusion/web test` — i18n parity, client contracts
- `node scripts/scan-untranslated.mjs` — no inline English
- `node scripts/verify-screen-inventory.mjs` — the screen is counted against the
  screens docs
- `apps/web/e2e/sweep.spec.ts` opens every static route twice — English, light,
  1280 px and Urdu, dark, 375 px — and fails on a bounce to sign-in, a wrong `dir`
  or theme, a page or console error, a 5xx, or a page that scrolls sideways. It
  saves a screenshot of every visit to `apps/web/e2e-report/sweep/`. The flow specs
  beside it cover the screens that need data (`[id]` routes).
- Flutter goldens cover the phone (`apps/mobile/test/golden`).

Storybook (doc 14 §5) is not installed; ADR-024 records why the screens are
checked on themselves instead.
