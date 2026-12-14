# P0-1 focus-ring parity — before/after screenshots

Evidence for the desktop `:focus-visible` parity PR (playbook slice P0-1:
2px accent outline + 2px offset, matching the Word pane).

**How these were captured (headless Chrome, real Tab keypresses):**

- The `before-*` / `after-*` shots come from a scratch harness page (not
  shipped) that loads the production-built CSS bundle (`vite build` output)
  and renders controls using the real component class strings: `.btn-primary`,
  `.input`, a sidebar nav row (Layout pattern), and the command-palette search
  input pattern. Each control was focused with an actual `Tab` keypress and
  given 350 ms to settle (controls transition box-shadow over 200 ms).
- `app-after-*` shots are from the real built app (login page, primary
  button Tab-focused), light and dark.

**Measured computed styles (keyboard focus, both themes):**

- Before: `.input` showed only a 1px ring at 30% accent
  (`box-shadow … rgba(accent, 0.3)` at 3px total spread incl. 2px offset);
  other controls used a `box-shadow` ring whose 2px offset gap is painted
  obsidian — invisible on the page background but a halo on leather cards.
- After: every control measured `outline: 2px solid rgb(var(--c-accent))`
  (light `132 108 58`, dark `154 133 96`), `outline-offset: 2px`, in both
  themes — including nav rows after removing their `focus:outline-none`
  suppressor (that utility out-specifies a bare `:focus-visible` rule).

**Axe:** run on the harness page before/after in both themes (axe-core,
scratch install, not a repo dependency): 0 critical, 0 serious in all four
runs; identical moderate findings before and after (harness scaffolding only:
landmark/heading/region).

**Known follow-up:** the palette search input now outlines inside its
bordered container (double-border look). It remains clearly visible; the
P1-1 palette slice can refine this to a container `:focus-within` treatment.
