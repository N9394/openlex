# P0-3 empty-state pattern — before/after screenshots

Evidence for the playbook slice P0-3 PR: no-data, no-result and denied
blocks use one consistent pattern (icon + title + body + primary action
where appropriate) on the surfaces named in the playbook P0-3 row
(Matters, Saved, Record/Audit, More). Census basis (PrismNoir task
`e5b3e1e59532`, upstream main `8d68e43`): 12 empty/denied blocks
E1–E12 classified; loading states were already separated from empties
everywhere checked and are unchanged by this PR.

**How these were captured (headless Chrome):** a scratch harness page
(not shipped) loads the production-built CSS bundle (`vite build`
output) and renders each block twice — `before-*` with the pre-change
markup/classes, `after-*` with the new `EmptyState` component's verbatim
class strings (lucide icons inlined as SVG in the harness only; the app
renders the same icons via lucide-react), light and dark (`dark` class
on `<html>`, the app's own theme mechanism).

**Measured (real Tab keypresses):** before — the empties contain no
tab stops. After — exactly two new tab stops, the "Clear search"
actions in E2 (Matters no-match) and E5 (Saved nothing-found), each
reachable in reading order after its search input and focused with a
visible 2px outline under the built CSS.

**Axe** (axe-core via scratch install, harness page, before/after ×
light/dark): findings identical before and after in all four runs —
`document-title` and `html-has-lang` (serious, harness page has no
title/lang), `label` ×1 (critical, the harness replica of the Saved
search input, which carries only a placeholder in the real app too).
No new critical/serious findings from the pattern change.

## Pattern map (E1–E12)

New shared component `desktop/client/src/components/EmptyState.tsx`
(existing classes only; page variant classes lifted verbatim from the
Audit trail's previous inline block, compact variant for list rows and
detail subsections). Denied blocks get icon+title with no action —
no action is appropriate outside the desktop app. Existing copy
strings are reused unchanged except one new key `common.clearSearch`
(en + de); loading branches untouched.

- **E1** MatterList no matters → compact, FolderOpen, hint body (page header keeps the New matter action).
- **E2** MatterList no match → compact, SearchX, "Clear search" action (clears the list search).
- **E3** Matters outside app → page, Folder, denied title only.
- **E4** Saved nothing saved → page, Bookmark, existing how-to body (header action exists).
- **E5** Saved nothing found → page, Bookmark, "Clear search" action (clears search + kind filter).
- **E6** RecordList empty → compact (shared with chat dialog), ClipboardList, existing body.
- **E7** Record outside app → page, ClipboardList, denied title only.
- **E8** Audit trail empty → the previous inline icon+title+hint block, now the shared page variant (rendering unchanged).
- **E13** Saved denied guard (`saved.needsApp`, found in review — the one bare denied block the first census missed) → page, Bookmark, denied title only.
- **E9–E12** Audit subsection empties (claim verifications, sources, search, LLM calls) → compact title-only rows (no icon inside a populated entry's detail).

`More.tsx` has no empty state to pattern (static tool grid; measured
follow-up to the first census: it fails open — cards always show when
`/api/features` cannot be loaded, `More.tsx:14-18`). Also converted in
review: **E13** Saved denied guard (`saved.needsApp`, bare block the
first census missed) → page variant, Bookmark, denied title only. No new button style, palette,
font, dependency or handler change beyond the two clear-search actions.
