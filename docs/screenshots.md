# Screenshots

Captured 2026-12-14 from the desktop client in a plain browser against the
real engine with a **fake model** (`desktop/client/e2e/stack.mjs`): no paid
calls, no real keys, no client data. The matter ("2026-014 · Alpine share
deal") and every answer are test-harness fixtures — the "answer" is the fake
model's fixed test text (§879 ABGB table), shown to demonstrate layout only.
**Illustrative, not legal advice, and no quality claim about any real model.**
This refresh was captured at merged main `d73563b` (after PR #124 P0-1 focus
ring, #126 P0-2 primary action, #127 P0-3 empty states, #129/#130/#131),
full `screens.mjs` matrix, Linux/headless-Chrome harness — macOS/Windows
claims are harness-emulated only; for the packaged app on macOS/Windows use
the [UI manual checklist](UI-CHECKLIST.md).

## Gallery

### Chat — empty matter

![Empty chat in a matter](images/chat-empty.png)

Example questions are one-click text actions; the data status line sits
under the composer ("€0.00 this month · About data").

### Chat — answer (fake model)

![Chat answer with assessment table and data line](images/chat-answer.png)

Note the honest footers the app itself renders: where the text went
("Sent to GPT (OpenAI) — names and numbers hidden, checked by you") and that
this answer was *not* double-checked against sources. A real model's output
would differ; nothing here is a benchmark.

### Command palette (Ctrl/Cmd-K)

![Command palette listing slash commands](images/command-palette.png)

`/analyse`, `/investigate`, `/draft`, `/diligence`, `/model`, `/data` —
keyboard-first, Esc closes.

### Data rules (`/data`)

![Where client data may go dialog](images/data-rules.png)

Local-only by default; per-service opt-ins listed by region. The redaction
check toggle sits at the bottom (dialog scrolls).

### Law sources (`/law`)

![Where OpenLex looks up the law dialog](images/law-sources.png)

Sources with key/sign-in state per entry; fully-offline option at the top.

### Settings — AI

![AI settings dialog with provider list](images/settings-ai.png)

Local options first ("Most private: nothing leaves this computer"), then
EU-hosted and own-account cloud providers. No key is ever shown in captures.

### More tools

![More tools page with tool cards](images/more-tools.png)

Analyse, investigate, draft, due diligence, review grid, plans, matter desk,
hub.

### Word pane (350 px, fake Office.js host)

![Word task pane with redaction summary and answer table](images/word-pane.png)

The pane served by the engine in a stand-in Word host: question, redaction
summary ("0 hidden — checked by you"), answer table, and the data line
("Your data: Sent to GPT (OpenAI) — names and numbers hidden…"). Real Word
behaviour is covered by the [manual checklist](UI-CHECKLIST.md), not this
harness.

## Regenerate

Needs Node 22+, the built client (`desktop/client/dist`), engine dependencies
(`sidecar/node_modules`) and a Chromium/Chrome binary:

```bash
cd desktop/client
PATH=/opt/node22/bin:$PATH \
CHROMIUM_PATH=/path/to/chromium \
node e2e/screens.mjs /tmp/openlex-screens
```

Output: one folder per pass (`app-en-light`, `app-de-light`, `app-en-dark`,
`word-light`, `word-dark`), PNGs named `<step>__<width>x<height>.png`, plus
`layout-report.json` (horizontal-scroll flag and sub-24px targets per shot).

**Harness drift fixed in PR#63 (2026-12-13):** the answer step now dismisses
the redaction-check dialog before waiting for the answer table (15 s clear
failure instead of a 60 s timeout), each pass gets a fresh fake-model stack,
one failing step cannot abort the rest, and page/console errors are recorded
per pass. The 2026-12-14 refresh run completed the full matrix at `d73563b`
(with PR #124/#126/#127/#129/#130/#131 merged) with **no failed steps**
(`layout-report.json.__failures` empty, 146 shots checked): no horizontal
scroll and no primary targets under 24 px in any gallery shot. Two dialogs
still flag small *inline* text buttons (16 px high) in the `/data` and `/law`
dialogs — visible in the gallery as-is; that is the current UI at this head,
not a capture defect (same inlineTiny remainder as the prior refresh).
