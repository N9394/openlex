# UI manual checklist — 15 minutes (macOS + Windows)

For humans testing a **packaged** build (not the `desktop/client` harness).
Harness screenshots live in [screenshots.md](screenshots.md); this page covers
what a browser harness cannot show: installers, the real Electron shell,
real Word, and uninstall.

Rules for every capture: **synthetic documents only** — never a client file,
never a real name, amount, or matter. Do not paste keys into issues.
Bugs go to [GitHub issues](../README.md) with the template; anything that
lets client data leave the machine against the matter rule goes through
private vulnerability reporting in [SECURITY.md](../SECURITY.md) instead.

## Before you start (~1 min)

- [ ] Note the exact build: version, OS + version, app vs Word add-in.
- [ ] Use a throwaway matter named e.g. "UI check — synthetic".

## Checks (~15 min total)

| # | Check | Do this | Capture | Pass when |
|---|---|---|---|---|
| 1 | Install (macOS) | Open the dmg/pkg; if Gatekeeper warns, note the exact wording and which step unblocks it (install line vs right-click Open) | Screenshot of the warning | Warning is understandable; no dead end |
| 2 | Install (Windows) | Run the installer; note any SmartScreen wording the same way | Screenshot of the warning | As above; the Word add-in registers without admin rights if the docs promise that |
| 3 | First run | Launch, complete setup (local model or own key — never paste a real key into a shareable capture), open the synthetic matter | First screen + setup screen | No blank screen > a few seconds; choices are labelled with consequences |
| 4 | Resize | Drag the window small (min), wide, and half-screen; open sidebar, dialogs, settings | One narrow + one wide screenshot | No sideways scroll; nothing clipped; icon sidebar still usable |
| 5 | Dark mode | Switch to dark, revisit chat, settings, dialogs, Word pane | Chat + settings in dark | Text readable; no white flashes; dialogs stay dark |
| 6 | German | Switch UI language to Deutsch; check chat, settings, data dialog, law sources | One German chat + one settings shot | No mixed-language screens; nothing cut off by longer words |
| 7 | Cmd/Ctrl-K | Press Cmd-K (macOS) / Ctrl-K (Windows); type `/`, then `data`, then `law` | Palette screenshot per state | Palette opens in <1s, filters as you type, Esc closes |
| 8 | Settings | Open Settings → AI (model/key health), language, data rules; change nothing you cannot change back | Settings screenshot (no keys visible) | Key fields masked; data-rule wording matches behaviour |
| 9 | Word add-in | In real Word: open pane, select text, ask a question, apply a suggested edit as tracked change, check the review grid | Pane at ~350px wide + answer shot | Pane fits narrow width; edits arrive as tracked changes/comments, not silent rewrites |
| 10 | Outlook pane (if used) | Open a synthetic mail, summarise, draft reply | Pane screenshot (fake mail only) | No real address/content in capture |
| 11 | Data line | Send one question with a cloud model and one with local-only matter rule | The line under each answer | Each answer states where data went; privileged/local-only never leaves |
| 12 | AI record | Ctrl/Cmd-K → AI record → export PDF and CSV | Record summary (metadata only) | Export opens; contains no document text; "record intact" state clear |
| 13 | Uninstall | Uninstall the app; relaunch Word; check add-in gone and no orphan processes | Screenshot only if something remains | Clean removal; user data handling matches the docs' promise |

## Report format

One issue per defect: build + OS, steps, expected/actual, screenshot(s),
and whether it blocks first run. Layout defects: include the window size.
Security defects (data leaving against the rule, keys visible): stop,
do not post publicly — private reporting per SECURITY.md.
