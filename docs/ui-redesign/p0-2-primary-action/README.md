# P0-2 primary-action discipline — before/after screenshots

Evidence for the playbook slice P0-2 PR: at most one `.btn-primary` per
rendered view-state on desktop. Audit basis (PrismNoir task `537541de94e5`,
upstream main `8d68e43`): 75 `btn-primary` sites in 33 files classified as
5 SOLE · 35 ALT-STATE (mutually exclusive branches) · 27 VIOLATION (can
co-render with another primary) · 8 LIST-MULTIPLIED (repeat per card/message).
This PR demotes 17 sites in the VIOLATION/LIST groups to the existing
`.btn-secondary` class; SOLE/ALT-STATE sites are untouched.

**How these were captured (headless Chrome):** a scratch harness page (not
shipped) loads the production-built CSS bundle (`vite build` output) and
renders each violation group with the verbatim production class strings
(sidebar New conversation + Send, Setup recommendation pair, Saved header +
Save, Record toggle in the `!matter && !all` state, MaDashboard header +
Create, MaPartyEditor Add + Run Analysis, ModelPicker Use/Download +
LocalMemorySetting, MaDeal page action + checkpoint action with a checkpoint
pending, and repeated feed cards). `before-*` uses the pre-change classes,
`after-*` the post-change classes, light and dark.

**Measured (real Tab keypresses, computed styles):** before — 21
primary-styled tab stops, every group with competing gold buttons. After —
the 11 demoted enabled controls' computed `background-color` equals the
`.btn-secondary` reference exactly (both themes); every kept primary equals
the `.btn-primary` reference; exactly one primary per group. The disabled
Record segment (not tabbable) is visible in the screenshots: before it is a
faded primary, after a faded secondary.

**Axe:** harness page before/after × light/dark (axe-core via scratch
install, not a repo dependency): 0 critical, 0 serious in all four runs;
identical moderate findings before/after (harness scaffolding only:
landmark/region).

**Demotion map** (kept primary in bold in the PR body): G1 Research sidebar
New conversation; G2 Setup Recommended pair; G3 Saved header; G4 Record
this-matter segment logic (`!all` → `!all && matter`); G5 MaDashboard header;
G6 MaPartyEditor Add; G7 ModelPicker Download + LocalMemorySetting Use this;
G8 MaDeal page actions while a checkpoint is pending (conditional);
LIST BatchCard Start, Panel start, SourceKeyCard Sign-in (Save stays),
DraftCard Change + Fill in (Keep my edits stays), Admin invite Accept.
