# Design system

The practical contract for the OpenLex desktop client (and the Word pane where
it shares tokens): what the colours, type, spacing and components are, which
states every component must ship, and how the UI gate proves it. This is the
implemented system, not a brand manifesto — when code and this page disagree,
fix one of them in the same PR.

Authority: `projects/openlex/product-direction.md` §3 (owner directive,
2026-12-13). One-line version: **ink and paper, one deep accent, calm
density, keyboard first, evidence before eloquence.** No purple gradients, no
glow, no sparkles, no emoji in product UI, no fake typing.

## Where things live

| Piece | File |
|---|---|
| Colour tokens (light `:root`, dark `.dark`) | `desktop/client/src/index.css` |
| Tailwind mapping (colours, fonts, shadows, radius) | `desktop/client/tailwind.config.js` |
| Component classes (`.btn-primary`, `.card`, `.input`, …) | `desktop/client/src/index.css` |
| Theme init (no-flash) | `desktop/client/public/theme-init.js`, `src/lib/theme.ts` |
| UI gate | `desktop/client/e2e/ui-audit.mjs` (+ `audit-lib.mjs`, `stack.mjs`) |
| Visual regression | `desktop/client/e2e/visual-check.mjs` + `e2e/baselines/` |
| Manual packaged-build checks | `docs/UI-CHECKLIST.md`, `docs/UI-PLATFORM-CHECKLIST.md` |
| PR checklist | `CONTRIBUTING.md` → "Design checklist for UI changes" |

**Rule: no raw hex/rgb colours in components.** Every colour in `src/` comes
from a token class (`bg-obsidian`, `text-antique`, `border-tobacco`, …).
Verified 2026-12-14: zero hex literals outside `index.css`. If a colour is
missing, add a token (both themes) — never a one-off value in JSX.

## Colour tokens

Warm paper surfaces, near-black ink, one deep accent (bronze). Values are
RGB triplets so Tailwind opacity modifiers (`bg-accent/10`, `text-antique/80`)
keep working.

| Token | Light (RGB / hex) | Dark (RGB / hex) | Role |
|---|---|---|---|
| `obsidian` | 247 245 241 `#f7f5f1` | 15 12 10 `#0f0c0a` | Page background |
| `ink` | 255 255 255 `#ffffff` | 10 8 6 `#0a0806` | Highest surface in dark / overlays |
| `leather` | 255 255 255 `#ffffff` | 45 36 29 `#2d241d` | Card surface |
| `deep-brown` | 238 234 228 `#eeeae4` | 26 21 18 `#1a1512` | Sunken surface, inputs, dialogs |
| `warm-brown` | 228 224 217 `#e4e0d9` | 35 28 23 `#231c17` | Hover surface |
| `tobacco` | 210 204 194 `#d2ccc4` | 61 48 39 `#3d3027` | Borders |
| `parchment` | 30 25 20 `#1e1914` | 232 220 200 `#e8dcc8` | Primary text |
| `cream` | 55 45 35 `#372d23` | 212 200 180 `#d4c8b4` | Strong secondary text |
| `cream-dark` | 85 74 62 `#554a3e` | 196 184 164 `#c4b8a4` | Body/prose text |
| `antique` | 96 86 74 `#60564a` | 176 164 147 `#b0a493` | Muted text, labels, icons |
| `accent` | 110 88 44 `#6e582c` | 172 152 114 `#ac9872` | **The** accent: links, primary buttons, focus ring, active states |
| `accent-hover` | 124 100 50 `#7c6432` | 186 166 128 `#baa680` | Accent hover |
| `accent-subtle` | 96 76 36 `#604c24` | 156 136 100 `#9c8864` | Darker accent for text on accent tints |
| `gold` | = accent | = accent | Legacy alias of accent |
| `forest` | 38 120 88 `#267858` | 110 170 140 `#6eaa8c` | OK / privileged / verified |
| `burgundy` | 178 82 82 `#b25252` | 107 58 58 `#6b3a3a` | Error surfaces (tints); error **text** uses themed `red-300/400` |
| `navy` | 48 64 112 `#304070` | 58 74 90 `#3a4a5a` | Informational (rare) |
| `amber`/`ochre` | 158 120 52 `#9e7834` | 138 106 58 `#8a6a3a` | Warning surfaces; warning **text** uses themed `amber-300/400/500` |

Status text shades (`amber-300/400/500`, `red-300/400`) are redefined per
theme in `index.css` so warning/error text stays ≥ 4.5:1 on light surfaces
(the light values are deliberately darker than Tailwind's).

### Contrast contract (WCAG AA, measured)

Every text/background pairing must reach **4.5:1** (3:1 only for large text
≥ 24px / 19px bold and non-text UI boundaries). The 2026-12-14 axe pass
(`e2e/axe-probe` runs inside `ui-audit.mjs`) found and fixed:

- Light `antique` 112 102 91 → **96 86 74**: full-strength now 6.6:1 on
  `obsidian`, 6.0:1 on `deep-brown` (was 5.2 / 4.7 — and only 3.2:1 at the
  `text-[11px] …/80` label pattern used in the sidebar).
- Light `accent` 132 108 58 → **110 88 44**: `obsidian`-on-accent (the
  `.btn-primary` pairing) 6.2:1, white-on-accent 6.8:1; accent text on an
  `accent/10` tint 3.7 → ≥ 5.4:1.
- Dark `antique` 154 141 125 → **176 164 147** (7.4:1 on `deep-brown` full,
  5.1:1 at 80%); dark `accent` → **172 152 114** (5.4:1 on `leather`, was
  4.3:1); dark `forest` 58 90 74 → **110 170 140** (was 1.98:1 as badge text
  on `leather` — the "privileged" badge was effectively unreadable in dark).

**Small-text opacity rule.** Text at ≤ 12px (`text-[10px]`, `text-[11px]`,
`text-xs`) uses the **full-strength** token — verified by grep across
`src/` on 2026-12-14 (zero `text-antique/NN` on ≤12px text remains; the
2026-12-14 pass raised the last ones in Research, ChatCommands,
CommandPalette, ModelPicker, Panel, Investigate, DocumentView, Workshop
and the `ma/` components). Opacity-reduced muted text (`text-antique/60`,
`/70`, `/80`) is only for ≥ 14px secondary text, and never below the
measured 4.5:1 pairing (light antique/80 = 4.1:1, so even /80 is **not**
AA on light surfaces — the token change alone does not license it).

Status is never colour alone: badges/error boxes always carry text or an
icon (privileged = lock + word, errors = message text).

## Type

| Role | Stack | Use |
|---|---|---|
| UI sans | `Inter, system-ui, sans-serif` | Everything by default |
| Document serif | `Crimson Text, Georgia, serif` | Document headings, page titles (`font-serif`), prose headings |
| Mono | Tailwind default (`ui-monospace…`) | Code, keyboard hints, verbatim quotes/log text |

Scale (Tailwind defaults as used): `text-[11px]` micro-labels (uppercase,
tracking-wide; full-strength token only), `text-xs` 12px hints/table heads,
`text-sm` 14px **default body floor**, `text-base` 16px composer/palette
input (also prevents iOS zoom), `text-lg/xl` headings, `text-2xl/3xl` page
titles in serif. Prose (answers) is `.prose-custom` (14px `cream-dark`,
serif headings) with a `.prose-custom-xs` compact variant for cards.

German compounds: prose wraps anywhere (`overflow-wrap: anywhere` on prose
and names); controls must not clip — the audit's clipped-text check runs in
DE at 800px for exactly this.

## Spacing, radius, elevation, motion

- **Spacing:** Tailwind 4px grid. Cards pad 6 (24px), controls px-4/py-3,
  dense rows px-2/py-2. No arbitrary values for spacing except measured
  layout needs (pane widths, `max-h`).
- **Radius:** `rounded-button` 8px (buttons, inputs), `rounded-card` 12px
  (cards, dialogs), `rounded` 4px (tiny chips), full rounds for avatars/spinners.
- **Elevation (shadows):** `shadow-card` resting cards, `shadow-card-hover`
  hover lift, `shadow-2xl` dialogs/overlays. Dark theme removes card shadows
  (border carries the separation). **No glow shadows** — `shadow-glow-gold`
  was removed 2026-12-14 (directive anti-pattern).
- **Motion:** 200ms ease for controls/cards, 300ms fade/slide entrances,
  `verify-pulse` only while a verification is pending. All of it collapses
  under `@media (prefers-reduced-motion: reduce)` in `index.css`
  (near-instant durations, no smooth scrolling) — asserted in
  `ui-audit.mjs` by emulating the media feature and reading the computed
  `transition-duration`, not by screenshot.

## Focus and keyboard

- Global `:focus-visible` ring: 2px `accent` outline + 2px `obsidian` offset
  (`index.css`). **Never** `focus:outline-none` without a replacement ring —
  the audit tabs to a sidebar link and a suggestion chip and reads the
  computed indicator on both.
- Dialogs: Esc closes (redaction, `/data`, `/law`, matter picker, palette —
  all asserted in `ui-audit.mjs`). Two dialogs trap Tab/Shift-Tab and are
  gate-tested: the palette (since 2026-12-14; the audit counts its
  focusables dynamically, asserts the wrap, and asserts focus returns to
  the invoking element on Esc) and `SmallDialog` (matter picker / new
  matter, 2026-12-14). Known debt, listed honestly: `RedactionCheck`,
  `ChatCommands` menu, `ModelPicker` panel and the permission dialog have
  Esc + autofocus but no Tab trap yet — they are the next trap rollout,
  not a shipped contract. Inputs autofocus on open.
- Composer: Enter sends, Shift+Enter newline. Palette: ↑/↓ + Enter,
  Cmd-K (macOS) / Ctrl-K (elsewhere) toggles; matter search: ↑/↓ + Enter.
- Every interactive element is reachable and operable by keyboard alone;
  hover-only affordances (e.g. the redaction "hide all" button) keep a
  focus-visible equivalent or a non-hover path.

## Accessibility rules

1. **Targets ≥ 24×24px** for primary controls (`.dialog-close` 28px,
   `.icon-hit` 24px helpers exist for this). Dense inline text links inside
   prose are the documented exception — the audit reports them as `inline`
   instead of failing, so they stay a conscious choice, not creep.
2. **Labels everywhere:** every `select`/`input` has a visible label or an
   `aria-label` (Hub's four selects gained labels in the 2026-12-14 pass —
   axe `select-name` was critical). Icon-only buttons carry `aria-label` or
   `title` text.
3. **Landmarks:** exactly one `<main>` in the app shell (Layout's; pages
   must not add their own — Grid's and Plans' nested `<main>`s became
   `<div>`s in the 2026-12-14 pass). The shell's `<nav>`/`<aside>` carry
   names (`layout.primaryNav`, `layout.sidebar`, EN/DE). Page-level
   `<aside>`s inside `<main>` are plain grouping, not landmarks — an
   `aria-label` there creates no landmark role, so they carry none.
4. **Honest semantics:** a plain list of buttons is a plain list — the
   matter picker dropped its fake `listbox/option` roles (axe critical) for
   `<ul>` + buttons with `aria-current` on the active matter. Don't dress
   divs up as widgets you don't fully implement (arrow-key contracts and all).
5. **Live/confirmed states:** loading = visible stage/progress text (never
   spinner-only); success/error banners carry text; disabled controls use
   the `disabled:` styles + the `disabled` attribute, not just greying.
6. **Axe gate:** `ui-audit.mjs` runs axe-core (dev-only `@axe-core/playwright`)
   at 1366×768 on chat empty, chat answer, the palette, `/settings`,
   `/hub`, `/matters` and `/grid` — in EN-light, DE-light and EN-dark
   (quick + full; the full run adds the remaining sizes/langs/themes for
   layout, the axe scans stay at 1366). Layout (not axe) covers `/more`
   and `/help`. **Critical and serious violations fail the run**;
   moderate/minor are written to the JSON report as non-blocking debt.
   Zero critical/serious as of 2026-12-14 (21 scans in quick mode).

## Component inventory (states ship together)

Every component below must render sensibly in: default, hover, focus-visible,
disabled (where applicable), empty, loading, error, success, and dark —
that matrix is what the audit screenshots/checks sample.

| Component | Where | Notes |
|---|---|---|
| `.btn-primary` / `.btn-secondary` | `index.css` | px-6 py-3, 8px radius, disabled at 50% + not-allowed; primary = accent bg with `obsidian` text (6.2:1 light) |
| `.card` / `.card-hover` | `index.css` | leather surface, tobacco border, 24px padding |
| `.input`, `select.input`, `.select-custom` | `index.css` | deep-brown field, accent focus ring; chevron via token-safe SVG |
| Checkbox (custom) | `index.css` | 20px box, check stroke token flips per theme |
| `.dialog-close`, `.icon-hit` | `index.css` | ≥24px hit areas around small icons |
| Dialogs | palette + `SmallDialog` (matter): Esc + Tab trap + autofocus + restore, gate-tested; redaction/data/law/model/permission: Esc + autofocus + labelled, Tab trap = known debt (see Focus and keyboard) | `CommandPalette`, `MatterPicker` (`SmallDialog`), `RedactionCheck`, `DataRule`, `LawSources`, `ModelPicker` | All `role=dialog aria-modal` + labelled |
| `prose-custom` / `-xs` | `index.css` | Answers and analysis text; tables scroll inside `.table-wrap`, never the page |
| Sidebar (expanded 256px / collapsed 64px / narrow overlay) | `Layout.tsx` | Collapsed = icon buttons with aria-labels; narrow = overlay drawer |
| Suggestion/answer cards, `AnalysisCard`, `DraftCard`, `InvestigationCard`, `BatchCard`, `ToolCard` | `components/` | Citations and source cards before prose; unverified states are explicit (verify pulse → complete) |
| Review `Grid` | `pages/Grid.tsx` | Empty state = presets/new-grid form; selected-cell aside labelled |
| Command menu / palette rows | `ChatCommands`, `CommandPalette` | ↑↓/Enter/Tab contracts, group labels full-strength |
| Tables (record, settings) | pages + `prose-custom table` | `text-xs` heads uppercase `antique`, row borders `tobacco/50` |
| Banners (`PackBanner`, `UpdateBanner`, error boxes) | `components/` | Text + action always; burgundy/red tints with themed text shades |
| Empty/loading/error placeholders | pages | Chat empty state = example chips + composer; loading = stage text; errors = actionable sentence (product-direction §3: every error actionable) |

## The five screens

| Screen | Route / surface | States the gate drives |
|---|---|---|
| Research / chat | `/research` | Empty (chips+composer), answer with citations table, redaction dialog, `/data` + `/law` dialogs, palette |
| Document analysis | `/analyse` flow in chat (`AnalysisCard`) | Attach → analyse → card (driven end-to-end by `e2e/redaction-check.mjs`) |
| Review / diff | `/grid` (`Grid.tsx`) + suggestions in chat | Empty (no grids), new-grid form, selected-cell panel |
| Matter home | `/hub`, `/matters`, matter picker | Hub sections + selects, matters list, picker dialog + new-matter form |
| Settings / data policy | `/settings`, `/data` dialog, `ModelPicker` | Settings tabs, AI/model panel (spend table), language, data-rule dialog with scroll-to-end check |

## Platform conventions

- **macOS:** ⌘K hints, `hiddenInset` title bar (Electron-side; manual
  checklist `docs/UI-PLATFORM-CHECKLIST.md`), native file dialogs from the
  packaged app.
- **Windows:** Ctrl+K hints, 32px `-webkit-app-region: drag` strip in
  `Layout.tsx`. Both branches are emulated in the audit
  (`e2e/audit-lib.mjs` pins `navigator.platform`): the CI `client-ui` job
  runs the gated audit on real `macos-latest` **and** `windows-latest`.
- **Linux:** the `client-layout` job (build + layout-check + visual
  regression baselines) — baselines are rendered on the pinned
  `ubuntu-24.04` runner image (no webfonts; system font fallbacks are
  part of the image), see below.
- Minimum window 800px: no horizontal page scroll at 800/1024/1366/1920 in
  EN and DE (German compounds are the stress case at 800px).

## The UI gate (how it is proven)

| Check | Command | Where it runs |
|---|---|---|
| Layout + keyboard + axe | `node e2e/ui-audit.mjs --quick --shots <dir>` (full without `--quick`) | CI `client-ui` (macOS + Windows) |
| Layout at all sizes | `node e2e/layout-check.mjs` | CI `client-layout` (Linux) |
| End-to-end flows (redaction, analyse) | `node e2e/redaction-check.mjs` | CI `client-layout` (Linux) |
| Visual regression (5 screens, pixel-diff vs committed Linux baselines) | `node e2e/visual-check.mjs` (`--update` rewrites baselines) | CI `client-layout` (Linux); macOS/Windows upload screenshots without diffing (font rendering differs — diffing there would flake) |
| Client unit tests (Markdown safety, CSP) | `npm test` | CI `client-layout` |
| Shell + engine tests | `node --test desktop/electron/test/*.test.js`, sidecar suite | CI `test` matrix |

Screenshots upload as artifacts on every CI run (`ui-audit-<os>`), pass or
fail. A visual-baseline change is a deliberate act: run with `--update`,
view the diff in the PR, and say why the pixels moved. Threshold
(`visual-check.mjs`): > 0.1% differing pixels (anti-aliasing allowance)
fails; pure re-renders of the same build measure 0.

## Anti-patterns (banned by directive — don't reintroduce)

Centered chat-only home · gradient/glow “AI” branding · sparkle icons ·
emoji in product UI · fake streaming/typing · model names in primary UI ·
raw JSON/tool output on screen · endless card grids · skeleton loaders as a
motif · hidden provenance · invented “confidence” · forced onboarding tours ·
tiny icon-only buttons · horizontal scroll at 800px · glow shadows.
