# Token efficiency: benchmark, waste report, and what changed

OpenLex has no token meter for local models and its cloud meter prices plain
in/out tokens, so until now nobody could say what a workflow costs in tokens
or where the waste was. `benchmarks/tokens/run.js` closes that gap offline:
it runs the real workflows against a fake model on fixed synthetic documents
and counts the message/content text sent and received, per stage and per
model profile. This page explains how to reproduce it, what the numbers mean, what
the first waste report found, and the safe improvements that came out
of it (measured before/after below; pass 2 added 2026-12-14).

**Token counts only.** Nothing here is a quality or accuracy claim, and no
legal behaviour changed: every suggestion the judge saw before is still seen,
citations and quote verification are untouched, and all existing tests pass.

## Reproduce

```bash
cd sidecar && npm ci && cd ..        # once: the bench drives the real engine
node benchmarks/tokens/run.js                        # all three profiles
node benchmarks/tokens/run.js --profile frontier     # one profile
node benchmarks/tokens/run.js --out results/x.json   # JSON elsewhere
```

(On the pod server: `export PATH=/opt/node22/bin:$PATH` first.) One command
prints a per-stage table and writes `benchmarks/tokens/results/latest.json`
plus a generated waste report, `results/latest-waste.md` (the `results/`
folder is git-ignored; re-running regenerates both). No keys, no network
beyond 127.0.0.1, no paid calls.

Stages per profile: `analyse`, matter `review`, `draft`
(create + variables + check), `investigate` (batch, 2 documents), `judge`
(suggestion pass + answer check), `panel` (debate, 2 rounds × 2 agents +
moderator), `review-word` (agent loop per clause, bench runs 10 clauses where
production caps at 30), and a `retry-probe` (one JSON-repair retry measured
deliberately).

Profiles — the model name drives the real profile/routing machinery:

| Profile | Model | Wire |
|---|---|---|
| `local-small` | `lotus-2-reasoning-q4_k_m` (prompts: `all`) | real local provider (llama.cpp SSE) against the fake |
| `frontier` | `gpt-5` (openai-reasoning profile) | fake OpenAI-compatible endpoint |
| `compact` | `gpt-4o-mini` (small-hosted profile) | fake OpenAI-compatible endpoint |

The bench runs one fresh worker process per profile because the local
provider reads its base URL from the environment at load time.

## What the numbers mean

- A "token" is the engine's own estimator, `ceil(chars/4)`
  (`sidecar/src/compress.js` `estimateTokens`), applied to the message and
  reply text at the fake model (JSON envelope, roles and GET model-list
  surfaces excluded). Real per-model tokenizers differ; treat these as
  consistent relative counts, not billing figures.
- **Every counted model call counts**, including repair retries and
  fall-throughs — that is the point of counting at the fake instead of at
  logical calls. (Exceptions, never counted as calls: the local provider's
  POST surface-detection ping, tallied separately as `probes`, and GET
  model-list/tag surfaces.)
- Prompt assembly, routing, model profiles and quote verification are the
  production code paths; the model replies are fixtures, law sources are
  stubbed, and the decide-model hints and redaction check are disabled.
  Completion tokens therefore reflect fixture reply lengths, not what a real
  model would write, and law-snippet tokens in draft check are
  fixture-sized.
- Frontier vs compact differ only where the model profile changes the
  prompt (e.g. the small-hosted instruction line in agent stages); the fake
  ignores temperature/thinking, so the two hosted profiles track closely.
  The local profile differs structurally: parts instead of full-document
  reads, a scan step, and `prompts: 'all'` (every instruction block on every
  agent call).

## Before / after (base `68327c3`, prompt tokens)

| Profile | Calls | Before | After | Δ |
|---|---|---|---|---|
| frontier | 27 → 27 | 58,871 | 53,961 | −4,910 (−8.3%) |
| compact | 27 → 27 | 59,020 | 54,110 | −4,910 (−8.3%) |
| local-small | 31 → 31 | 65,734 | 60,824 | −4,910 (−7.5%) |

The whole delta is the judge stage: 8,857 → 3,947 prompt tokens (−55.4%) on
every profile, calls unchanged. Details under "Improvements".

Before-numbers were captured by running this same bench on a clean tree at
`68327c3`, before the production edits; the bench records the HEAD commit
and whether the worktree was dirty in every JSON it writes. To re-derive
them, restore base `judge.js`/`spend.js` in a scratch copy
(`git show 68327c3:sidecar/src/judge.js > sidecar/src/judge.js`, likewise
for `spend.js`) and re-run — the judge stage returns to 8,857 (the small
difference from the delta above is the clarified judge-prompt wording).
A stage that
errors now fails the bench with a non-zero exit instead of silently
lowering the totals.

## Pass 2 (2026-12-14): clause-scoped Word review, marked prefixes, draft dedupe, cache pricing, CI gate

The bench `review-word` stage now runs 10 clauses (production caps at 30).
Before-numbers are the same bench on the pre-pass-2 tree at the same
10 clauses (the bench change is token-neutral on the old code: the extra
`clauseIndex` option is ignored there).

| Profile | Calls | Before | After | Δ |
|---|---|---|---|---|
| frontier | 35 → 34 | 110,777 | 49,200 | −61,577 (−55.6%) |
| compact | 35 → 34 | 111,126 | 49,547 | −61,579 (−55.4%) |
| local-small | 39 → 38 | 131,116 | 69,956 | −61,160 (−46.6%) |

Per stage (frontier; other profiles track it closely except where noted):

| Stage | Before | After | Δ |
|---|---|---|---|
| analyse | 7,085 | 7,085 | 0 (frontier; local-small 8,947 → 9,037, shared-prefix 131 → 701) |
| review | 12,184 | 12,260 | +76 (+0.6% wording; shared-prefix 187 → 981) |
| draft | 547 (5 calls) | 509 (4 calls) | −38, one call fewer |
| investigate | 11,636 | 11,636 | 0 |
| judge | 3,947 | 3,947 | 0 (gating not implemented — see below) |
| panel | 4,344 | 4,344 | 0 |
| review-word | 70,970 (7,097/call) | 9,355 (936/call) | −86.8% |
| retry-probe | 64 | 64 | 0 |

`review-word` on local-small: 87,865 → 26,578 (−69.8%; 8,786 → 2,658 per
clause). Linear extrapolation to production's 30-clause cap (bench calls are
one per clause; real runs vary with tool hops): frontier ≈212,910 → ≈28,065
prompt tokens for the Word stage alone.

What changed:

1. **Word review is clause-scoped** (`server.js` `/api/document/analyze`,
   `agent.js` `opts.clauseIndex`, `review.js` `clausePrompt`). The clause
   under review rides in the user turn — verbatim text labelled by section
   index and paragraph offset — and the system prompt carries only the
   document map (headings) behind the cache mark. The full document is no
   longer re-injected per clause; other sections stay reachable by index
   through `get_range_text`/`get_clause_analysis`, which the clause prompt
   already told the model to use. Re-fetching the scoped section is
   suppressed as already-in-context. Anchor backfill, per-suggestion clause
   grounding (whole-document scan), quote handling and tracked-change
   output are unchanged: `readSections` is still populated only by real
   tool hops, exactly as before, and the judge sees the same evidence.
2. **Matter review checklist / analyse outline are marked system prefixes**
   (`workflows.js` `reviewPrompt`, `analysis.js` `analysePrompt`). These
   workflows are stateless per part, so the checklist must still be sent on
   every call — the raw repeat (792 tokens over the bench's 4 parts) is
   unchanged, but it now sits behind `CACHE_MARK` in the system prompt
   instead of the user turn, and the user turn references it by check id.
   That is what the shared-prefix column shows (review 187 → 981;
   analyse local-small 131 → 701): explicit-breakpoint providers bill the
   repeats at cache-read rates. Cost: +76 raw tokens of wording (+0.6%).
3. **Draft check asks both questions in one call** (`draft.js` `check`):
   clause consistency and unlawful/void now share one call, so the clause
   is sent twice overall (query extraction must precede the law lookup it
   feeds; then the merged call) and the law snippets once (was twice).
   Every check is kept: an unlawful answer still overrides `supported` →
   `issue`, and `judge` stays null on `no_match`, as before. Bench saving
   is small (547 → 509) because the fixture law snippet is one line; with
   real multi-snippet law packs the saved copy is the whole snippet set.
4. **Stable-prefix cache marks everywhere safe** (`prompts.js` `build`):
   the system prompt now carries `CACHE_MARK` after the stable parts
   (core + model notes + profile/skill), before tool index, document
   context and turn blocks. Local models strip the mark (unchanged
   behaviour); Anthropic/Bedrock send explicit breakpoints; others rely on
   automatic prefix caching. Provider minimums (Anthropic, fetched
   2026-12-14 from the prompt-caching docs): the cacheable prefix must be
   ≥512 tokens (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5 and peers), ≥1,024
   (Sonnet 5/4.6, Opus 4.8, Sonnet 4, …), ≥2,048 (Opus 4.7) or ≥4,096 (Opus
   4.6/4.5, Haiku 4.5). Marks below the minimum are processed without
   caching — enabling, not a guaranteed saving.
5. **Cache reads/writes are priced when a rate exists** (`spend.js`,
   `prices.json`). Price entries may carry `cacheRead`/`cacheWrite`
   (per-million-token rates; also accepted `cache_read_input`/
   `cache_creation_input`, and in `openlex.json` firm prices). Built-in
   rates exist only for the Anthropic list-price entries, from Anthropic's
   published prompt-caching pricing (fetched 2026-12-14: 5-minute writes
   1.25× base input; reads 0.1×, except Opus 5.5 at $0.20/MTok). Every
   other entry has no cache rate: cache tokens are tallied
   (`cacheReadTokens`/`cacheWriteTokens`) and shown, but never priced by
   guesswork (`cachePriced` stays false, cost math unchanged). Anthropic
   reports `input_tokens` excluding cache tokens; OpenAI-shape usages
   count cached tokens inside `prompt_tokens`, so there the cached share
   is moved out of full-price input before pricing. Rows also carry
   `cacheCost` (EUR) when priced, and the desktop spend details show cache
   read/write tokens per model.
6. **CI token gate** (`benchmarks/tokens/check-gate.js`, `baseline.json`,
   `ci.yml` job `tokens`): the frontier-profile bench (the fast subset —
   the bench itself takes ~1–2 s) must not regress any stage beyond
   **+2% of its baseline prompt tokens, with a 50-token floor**, and a
   stage error fails the gate. Verified both ways locally: the gate passes
   on the after-numbers and fails on the before-numbers (review-word
   70,970 vs the 9,355 baseline). Raising the baseline is a deliberate,
   PR-visible act.

**Judge gating — measured, not implemented (owner decision).** The judge
stage costs 3,947 prompt tokens over 2 calls in the bench (frontier), and
analyse spends 1 of its 2 calls checking its own fixes. Skipping judge
calls (e.g. only when suggestions exist, or above a confidence threshold)
could save at most those judge-involving tokens — the quality risk is that
the judge is precisely the check that catches invented citations and bad
fixes, and any heuristic gate would skip some of the cases that need it.
No gating was implemented; the decision is the owner's.

## Waste report (measured, before the fixes)

- **Duplicated passage inside the judge payload — 4,940 tokens.** The judge
  payload carried the aggregate document passage at the top level and then
  repeated it as every unresolved suggestion's `document_passage`. In the
  bench (4 unresolved suggestions; ~4,800-char read passage, 4,940 chars
  including anchors) that was 4 × 1,235 = 4,940 wasted tokens in a single
  call. **Fixed** (see below).
- **System prompts are the floor cost of every call.** Judge system prompts
  measured 1,122 tokens across the judge stage's 2 calls (proofreader
  ~830 + answer check ~292, before edits). The Word-review agent loop is the
  extreme: 14,006 system tokens over 2 clause calls on the frontier profile
  (document text sits in the system prompt by design as a cacheable marked
  prefix) and 17,426 on local-small (`prompts: 'all'` sends every block).
  Analyse on a hosted model similarly puts the full document in the system
  prompt (6,304 tokens, marked cacheable — intentional).
- **Repeated document text across calls.** Shared-prefix repeats (a request
  re-sending verbatim head text from an earlier request in the same stage):
  review-word 7,007 tokens (second clause re-sends the document prefix —
  production's 30-clause cap multiplies this), panel on local-small 4,395 /
  frontier 1,545 (peer texts in later rounds + repeated staged blocks),
  investigate 80–141. The matter-review checklist is re-sent with every
  document part: 792 tokens of repeat copies in the bench's 4 parts.
- **Judge passes re-send the work.** Analyse spends 1 of its 2 calls
  checking its own fixes; investigate's finish step sends findings to the
  comparison call and their quotes to the check call; the agent loop adds an
  answer-check call whenever evidence exists. These are deliberate safety
  passes — listed so their cost is visible, not proposed for removal.
- **Retrieval chunks sent twice.** Draft `check` sends the same clause three
  times (query extract ≤3,000 chars, verdict ≤6,000, unlawful second check
  ≤3,000) and the same law snippets in both law-facing calls. Stateless
  calls each need their inputs, so this is a candidate for shorter slices,
  not an elimination.
- **Retries re-bill the whole prompt.** The retry probe: one malformed reply
  = 2 calls, the second re-sending the full original messages plus the bad
  reply. Small in the probe (64 prompt tokens) because the prompt is tiny;
  on a 12,000-char review part a failed parse doubles that part's cost.
- **Fallbacks: none fired** (the fake never errors). In production a
  provider fall-through multiplies HTTP hits invisibly at the logical-call
  level — another reason this bench counts at the HTTP boundary.

Not changed, deliberately: checklist/outline-per-part repeats, panel peer
clips, draft-check triple-send and judge gating all change what a model
sees and need an owner decision on the legal-behaviour trade-off before
anyone optimises them. They are documented here as the next candidates.

## Improvements shipped with this bench

1. **Judge payload dedupe** (`sidecar/src/judge.js`). A suggestion whose own
   clause could not be resolved no longer repeats the aggregate passage;
   the judge prompt now tells the judge that such suggestions refer to the
   top-level `document_passage`, and the judge sees exactly the same text
   once. Measured: repeated copies 4,940 → 0 tokens; judge stage
   8,857 → 3,947 (−55.4%; the clarified prompt wording adds ~24 tokens).
   Regression test:
   `sidecar/test/token_efficiency.test.js`.
2. **Cache marks on the judge system prompts** (`sidecar/src/judge.js`).
   Both judge prompts are byte-identical on every call, so they now end
   with the existing `CACHE_MARK`: Anthropic/Bedrock send an explicit
   `cache_control` breakpoint, other providers strip the mark and rely on
   automatic prefix caching. Eligible prefix: ~882 tokens per suggestion
   judge call, ~292 per answer check (measured as system tokens above).
   Honest caveat: several providers only cache prefixes ≥ ~1,024 tokens,
   so realised savings today are provider- and prompt-size-dependent; this
   is the enabling step, and — with improvement 3 — now measurable.
3. **Cache tokens visible in the spend meter** (`sidecar/src/spend.js`).
   `tokens()` parses `cache_read_input_tokens` / `cache_creation_input_tokens`
   (Anthropic/Bedrock) and `prompt_tokens_details.cached_tokens` (OpenAI)
   and surfaces them as `cacheRead`/`cacheWrite`; `record()` accumulates
   `cacheReadTokens`/`cacheWriteTokens` per model in the meter. Cost math
   is deliberately unchanged (still priced on plain in/out tokens), so
   caps and totals behave exactly as before — but a cache that works now
   shows up in `spend.status()` instead of being silently dropped.

## Limits

Estimator, not a tokenizer; fixture replies, not model behaviour; synthetic
documents (a padded office lease and supply agreement with known verbatim
quotes); stubbed law sources and decide/redaction features disabled (above);
one fixed workload per profile. Re-run after prompt changes — the bench is
the regression check, and `results/latest.json` is regenerated, never
committed.
