# Token efficiency: benchmark, waste report, and what changed

OpenLex has no token meter for local models and its cloud meter prices plain
in/out tokens, so until now nobody could say what a workflow costs in tokens
or where the waste was. `benchmarks/tokens/run.js` closes that gap offline:
it runs the real workflows against a fake model on fixed synthetic documents
and counts the message/content text sent and received, per stage and per
model profile. This page explains how to reproduce it, what the numbers mean, what
the first waste report found, and the three safe improvements that came out
of it (measured before/after below).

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
moderator), `review-word` (agent loop per clause, bench runs 2 clauses where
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
