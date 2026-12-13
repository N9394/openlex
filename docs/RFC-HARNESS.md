# RFC: The OpenLex harness — Node vs Rust, hooks, learning, provider registry

Status: RFC, 2026-12-14. No implementation in this document; §7 is the
proposed order of work, each slice independently shippable and gated.

Authority: `projects/openlex/product-direction.md` §2 (positioning), §5
(provider registry), §5a (data plugins), §6 (harness, learning, quant
lessons), §7 (Rust decision). This RFC turns §6–§7 into an architecture
grounded in the code that exists today. **Headline finding: the harness
already exists as a working system.** What is missing is specific and
smaller than a rewrite: hook dry-run, a feedback loop, gold gates in CI,
machine-readable provider commitments, and one contract contradiction to
resolve (§2.1). Line references are to `main` at `6d4dc05`.

## 1. Node vs Rust

**Recommendation: keep Node/JavaScript for the harness. Do not rewrite.
Revisit only on a measured trigger (§1.3).** This matches the owner
directive (§7 of product-direction) and the evidence below adds numbers
to it.

### 1.1 Where time actually goes today (measured 2026-12-14, Node 22, this server)

| Path | Measurement |
|---|---|
| CLI tarball | 16.9 MB (`dist/openlex-0.3.4.tar.gz`) |
| `openlex help` cold start | 83 ms |
| DOCX write, 2,000 paragraphs | ≈ 7.6 ms per pass (`docx_write.js`) |
| DOCX text extract, 2,000 paragraphs | ≈ 3.4 ms per pass (`docx_text.js`, native `zlib`) |
| Engine size | `sidecar/src/` ≈ 27,600 lines of JS; sidecar suite 614 tests (602 on main + 12 doctor/install) |
| Rust in repo | **None.** Zero `.rs`/`Cargo.toml`. The only Rust in the product is external binaries: the spawned Qdrant server (`sidecar/src/qdrant.js`) and `llama-server` (`runtime.js:7`) |

The harness is I/O-bound: model round-trips (seconds), HTTP law search,
Qdrant queries, OS OCR via `execFile` (Apple Vision / WinRT / tesseract,
`ocr.js:106`), and ONNX inference (`onnxruntime-node`, already native).
The pure-JS CPU paths — hand-rolled ZIP/XML DOCX reader/writer
(`docx_text.js`, `docx_write.js`), the PII regex stack (`pii_patterns.js`
et al., ~1,500 lines), context compression/sectioning
(`compress.js`) — run in single-digit milliseconds at matter scale.
There is no profiled bottleneck today, and §1.3 defines how one would
have to be proven before Rust enters the conversation.

### 1.2 Where Rust would help, honestly

- **A `napi-rs` addon** for the pure-JS document/PII paths *if* a corpus
  profile shows them dominating wall time (pack ingest of a large matter
  is the plausible candidate: `pack_ingest.js` + clause splitting +
  PII scan over thousands of documents). NAPI-RS runs blocking work on
  the libuv thread pool via `AsyncTask`, keeping the JS thread free
  (napi.rs docs, accessed 2026-12-14), and Node-API gives ABI stability
  across Node versions. Cost per addon: a second toolchain in CI, per-
  platform prebuilds, and a new failure class in the fail-closed PII
  path — justified only by a ≥3× measured win (§1.3).
- **Not** embeddings, OCR, or search: those are already native
  (ONNX Runtime, OS OCR, Rust Qdrant). In-repo Rust there buys nothing.
- **Not** the installer size: Electron + llama.cpp + Qdrant + ONNX models
  dominate the desktop bundle (BGE-M3 alone is 569 MB, `onnx_bge.js`).
  A harness rewrite would not shrink it. If a leaner shell is wanted,
  the directive's answer stands: Tauri later (React UI + Rust shell +
  the existing Node engine as sidecar). Tauri's own docs claim apps "as
  small as 600 KB" using the OS web renderer (v2.tauri.app, accessed
  2026-12-14) — a shell figure, not comparable to our full bundle, and
  no primary benchmark comparing Tauri vs Electron startup/size for an
  app of this shape was found; treat as vendor-stated, not evidence.
- **Single binary**, if ever required: Node SEA exists (Stability 1.1,
  active development, nodejs.org docs accessed 2026-12-14) and Bun can
  `--compile` to a standalone executable with cross-targets (bun.com
  docs, accessed 2026-12-14). Both are runtime swaps to evaluate then,
  not now; our CommonJS engine with dynamic requires is not SEA-ready
  without work, which is itself a reason not to promise it casually.

**Rewrite cost, stated plainly:** reimplementing the engine, 614 tests,
13 providers, MCP both ways, Word add-in protocol, updater and packaging
is the 6–12 month figure from the directive — a year of lost product
time, a thinner hiring pool, and a fractured plugin story (skills and
playbooks are files; the engine they run on would be new). No evidence
justifies it.

### 1.3 Measured hot-path plan and revisit trigger

Before any Rust work, and as Slice-3 entry criteria (§7):

1. **Corpus benchmark (in CI, Linux):** a fixed synthetic matter pack —
   1,000 DOCX (mixed sizes), 200 PDF, one `.lvpack` ingest — timed per
   path: `docx_text`, `docx_write`, PII scan stack, compression,
   clause split, pack ingest to Qdrant. Published as numbers with the
   corpus pinned (same discipline as the token benchmark, `docs/TOKENS.md`).
2. **Trigger to prototype napi-rs:** any single pure-JS path exceeds
   **20% of end-to-end workflow wall time excluding model latency** on
   the reference corpus, sustained across two runs.
3. **Trigger to adopt:** the addon beats the JS path by **≥3×** on the
   same corpus, ships per-platform prebuilds in the existing tarball/
   AppImage pipeline, and keeps every fail-closed behaviour (checksum,
   redaction gates) bit-identical.
4. **Runtime revisit trigger:** a hard requirement for a single small
   binary that Node SEA/Bun demonstrably cannot meet, measured — not
   asserted.

## 2. Harness architecture

The existing map (`docs/HARNESS.md`, `sidecar/src/harness.js`) is the
base: layered `openlex.json` (built-in → firm workspace → user, section
locks via `"lock": [...]`, mtime-reloaded, invalid layer skipped and
reported). Sections today: `routes, hooks, agents, features, sources,
models, prompts, permissions, spending, judge, panel, prices,
redaction, decide`. The RFC keeps this shape and names the gaps per
directive component.

### 2.1 Event-sourced decision log — EXISTS, fragmented; one contradiction

Today there are four logs, not one event stream:

| Log | Where | Content |
|---|---|---|
| LLM-call audit | `policy.js:154-181` → `~/.lexvault/audit/llm-calls.jsonl` | Metadata per call: `ts, provider, model, matter, region, local, redacted, decision, reason, by, hook, ms, ok` |
| Activity | `activity.js:71-127` → `activity/<matter>.jsonl`, hash-chained (`chain.js:63-69`, SHA-256 prev+h) | Per turn: asked (clipped 200), files, sources, data path per call, result |
| Sessions | `session.js:36-43,93-117` → `sessions/<id>.jsonl` | **Full user/assistant content** (≤40k chars/msg, last 100 exchanges) + sources, data path, judge verdicts |
| Spend | `spend.js:116-195` → `spend/<YYYY-MM>.json` | Per provider/model + per matter; cap throws `SPEND_CAP` |

`record.js` merges audit+activity, verifies the chain, applies retention
(`keepMonths`), exports PDF/CSV/MD (`/api/record*`, `server.js:1057`).

**Contradiction to resolve (owner decision, Slice 1):** the AI record
claims metadata-only, but sessions persist full content. Either sessions
are reclassified as a *content store* with their own retention/encryption
story (they are matter data — treat like the matter folder), or content
leaves the session file. The record must never claim "no content stored"
while sessions exist. Recommendation: reclassify; the record stays
metadata-only and says so precisely.

**Proposed:** one append-only event schema v1 over the existing files —
`{v:1, id, ts, matter, kind, actor, …}` with kinds `model.call,
tool.call, permission.decision, hook.decision, citation.check,
judge.verdict, route.chosen, feedback.*` (§3), written by the same call
sites that write audit/activity today. Add external anchoring of the
hash chain (signed timestamp or firm SIEM/syslog export) — `chain.js:14`
already names this as future work. Replay = `record.js verify()` +
export, which exists. Event schema versioning is new; field writes today
are ad-hoc per module.

### 2.2 Hook engine — EXISTS (7 points); dry-run is greenfield

`hooks.js` (171 lines) implements firm rules at seven decision points —
`before_model, before_tool, after_tool, before_answer, on_suggestion,
before_web, after_workflow` — with actions `allow|deny|warn|flag` and
three rule types: inline `rule` (match on tool/role/provider/host/
privileged/matter/regex/minChars…), `command` (local program, JSON on
stdin, exit 2 = deny, 10 s timeout, `onError` configurable), and
`decide` (System One yes/no ≥ threshold; all decide tasks are off by
default today, `decide_tasks.js`). Every deny/warn/flag is audited
(event, hook index, action — never content).

Enforcement strength varies, verified in code:

| Hook | Site | Strength |
|---|---|---|
| `before_model` | `llm.js:62-66` | Strong — deny skips the candidate |
| `before_tool` | `agent.js:664-670` | Strong — deny fed back to the model |
| `before_web` | `web/guard.js:113` via tools+sources | Strong |
| `on_suggestion` | `server.js:1817-1822` | Strong — deny drops the suggestion |
| `before_answer` | `server.js:1808-1815` | **Partial — answer has already streamed; deny emits `withheld` after the fact** |
| `after_tool`, `after_workflow` | `agent.js:686`, `server.js:605` | Observe-only |

Typed schema: actions today are `allow|deny|warn|flag`. The directive
asks for `block/warn/flag/ask/transform`. Mapping: block = deny ✓,
warn ✓, flag ✓, ask = permissions cascade (`permissions.js:68-144` —
sandbox-refuse → firm deny → always-ask `delete_file` → firm ask →
allow → user ask → defaults; 5-min timeout, non-interactive = deny) —
the hook engine should be able to *delegate* to ask rather than bypass
it. Transform has a working precedent outside hooks: redaction
pseudonymisation with stream restore (`redact.js`, `llm.js:133-163`) —
formalise as a hook action kind in Slice 2, not a new mechanism.

**Absent (Slice 1):** any test/simulate/dry-run for hooks. Unit tests
exist (`sidecar/test/hooks.test.js:66-121`) but no firm-facing way to
ask "what would this rule do to this event?" without running it live.
Proposal: `openlex hooks test` / `GET /api/hooks/simulate` evaluating
the same pure `hooks.js` decision function over sample events, returning
per-rule match/action traces. The GUI builder (NL → rule + generated
test) is a later, optional layer on top of the same simulator — never
instead of it.

Two hardening notes for the owner: (a) command hooks fail **open** by
default (`onError` default allow) — for a firm-locked security rule the
directive should be fail-closed; (b) `before_answer` needs pre-stream
enforcement (buffer-then-check for deny-class rules) or an honest label
that it is a post-hoc withhold. Both are Slice-1/2 items, not new
architecture.

### 2.3 Provider registry + policy engine — EXISTS hardcoded; commitments are prose

`providers/catalog.js:34-253` hardcodes 13 providers (`local,
local-server, bedrock` eu-central-1, `mistral, scaleway, ovhcloud,
stackit, ionos, azure, vertex` europe-west1, `openrouter` ZDR/EU preset,
`anthropic, openai, custom`) with per-provider `region, ctx,
defaultModel, usParent, company, keyHelp, about{en,de}`. Retention
commitments live only as prose in `about` (e.g. Mistral "30 days").
One provider has machine enforcement: Bedrock retention
(`bedrock_retention.js` sets `{"mode":"none"}`, remembered in
`bedrock-retention.json`); `cloud_notice.js` shows per-service
plain-language notices in EN/DE, re-shown on version bump.

Policy (`policy.js:42-57,83-132`): `local-only` default, `allow-list`
with providers, `redact`, `regions` prefix match; privileged matters
**cannot be loosened** — this invariant is the policy engine's core and
must survive every extension below.

**Proposal (Slice 1):** extend each catalog entry with machine-readable,
dated commitment fields — `regions[], retentionDays, zdr (bool|null),
trainingOnCustomerData, dpaUrl, subprocessorListUrl, certifications[],
privateNetworking, cmek, verifiedAsOf` — rendered by the existing
Settings UI and the trust center from the same data. `null` means
"not verified", never guessed. The firm policy then selects on fields
(allowed regions, max retention) instead of hand-maintained lists.
Plugin providers (Slice 3) register through the same schema; unknown
ids stay rejected at validation (`routing.js:38-46`).

### 2.4 Model routing — EXISTS

`routing.js:34,91-115`: eight roles (`plan, analyze, write, judge,
extract, translate, summarize, draft`); candidate order rule → agent →
role → active → fallback; policy-skipped candidates dropped; **no
mid-stream switching** (retryable fallthrough only before streaming,
`llm.js:42-47`); spend cap enforced pre-call (`llm.js:87-110`, incl.
blocked-model list and redaction `assertChecked`). Prices come from
harness `prices` → user `prices.json` → built-in dated estimates
(`prices.json`, `asOf` + source, deliberately high defaults).

Gaps: routing does not yet use measured outcomes (judge overturn rate,
cost per accepted suggestion) — that is the calibration loop in §3, and
it must stay advisory/offline until gold gates (§2.6) prove a change.
Per-role cost/latency budgets exist as spend caps, not as routing
objectives; keep it that way until measured.

### 2.5 Plugin / skill / agent model — four surfaces exist; no unified manifest

| Surface | Today | File |
|---|---|---|
| Skills | `SKILL.md` frontmatter (name/title/description/triggers/tools/output), bundled 9 + firm `<workspace>/skills/`, firm wins; invoked `/<name>`; builder never auto-saves | `skills.js`, `sidecar/skills/` |
| Agents | Profiles: instructions, tools allow-list, routes, depth, skills; Panel = parallel/debate/review with moderator citing only brought sources | `agents.js`, `panel.js` |
| Commands | 26 built-in slash commands, per-surface (`tui|word|app`); a command beats a same-name skill | `commands.js:25-52` |
| Sources (the plugin-shaped one) | `openlex.json → sources`: `http|mcp|folder`, policy-gated (`source:<name>`), `before_web`-checked, test/add/remove management; built-in law connectors toggled by `{type:"connector",enabled}` | `sources.js` |
| MCP | Client (`mcp-servers.json`, tools as `mcp__<server>__<tool>`, remote needs policy `mcp:<server>`) **and** server (stdio, off by default, every call audited), plus Streamable-HTTP connector variant | `mcp/client.js`, `mcp/server.js`, `connectors/mcp_http.js` |
| Playbooks/workflows | JSON checklists, bundled 5 + firm overrides; verbatim-quote verification drops unverified findings; MD+CSV out | `workflows.js`, `playbooks/` |
| Recipes | **Stub:** `const RECIPES = {}` (`recipes.js:8`), wired and empty | populate or delete (Slice 1 decision) |

**Proposal (Slice 3):** generalise the `sources` pattern into one plugin
manifest — `id, name, version, publisher, capabilities[]
(search|get|in-force|changed-since|cite|tool|skill|agent), permissions[],
jurisdictions, auth, rateLimits, termsUrl, cacheTtl, provenance,
signature` — loaded from firm/user layers with the same sandbox
protections that already guard `openlex.json`/`skills/`/`playbooks/`
(`permissions.js:43-49`). Firm-private plugins are local directories;
community plugins are signed manifests, **never npm auto-install at
startup** (the supply-chain difference from OpenCode's plugin model is
deliberate for legal data). Kill switch = `features` section exists today;
plugin-level disable rides the same mechanism. `openlex plugin
add/test/list` mirrors `sources test/add/remove` which already works.

### 2.6 Evaluation / gold sets — runtime gates exist; gold gates are NOT in CI

Runtime (all live today): judge pass per suggestion batch
(`judge.js`: verified|rewrite|drop, temp-0, anchor+citation bound;
unavailable judge degrades to "unverified" note, never silent);
number/date/§-ref rule checks (`judge_rules.js`); citation verification
against the pack directory (`citation.js`, never flags the unverifiable);
redaction-check gate refusing online calls without a confirmed check
(`redaction_check.js`, `llm.js`); System One decide tasks (`decide_tasks.js`:
redaction, injection, claim_support, routing, relevance, clause_type —
all off, local-only, never blocking, never replacing lawyer/judge;
GOWA weights do not exist yet, `gowa.js:49-61` manifest is empty).

Offline: GOWA task gold sets in 8 languages with documented gates
(injection: flagged ≥80%, false flags ≤3%; `models/gowa/eval/tasks/`),
an end-to-end redaction gold set with per-entity weakness tags
(`models/gowa/eval/redaction/`), and LegalBench (20 cases, 6 categories,
objective score + judge-graded substance, `benchmarks/legalbench/`).
The runner calls the same app functions, so thresholds are measured
with the real code — good design, already done.

**The gap is wiring:** CI runs the sidecar suite, layout/redaction e2e
(with fake model), UI audits, packaging and install smoke — but **no CI
step runs LegalBench, the GOWA task eval, or the redaction gold set**
(verified by grep over `.github/ bin/ scripts/`). Slice 2 wires all
three as gates with their documented thresholds; a red gate blocks
release exactly like a failing unit test. Walk-forward = re-run on
every harness/prompt/model-price change, which CI-on-PR gives us once
wired. Calibration reporting (ECE / coverage) exists only in the offline
Python eval (`eval.py`); surface it in the eval output, not the UI,
until a gate consumes it. **No accuracy claim leaves this repo without
an out-of-sample, gated number** — the leaderboard is a measurement,
not marketing copy.

### 2.7 AI record — EXISTS

`record.js` merges the metadata logs, verifies the hash chain, applies
`keepMonths` retention, exports PDF/CSV/MD; per-answer data line shows
provider/model/region/redaction in the UI (`explain.js` narration +
session `data{}` fields). Slice-1/2 work: event-schema unification
(§2.1), the session-content honesty fix, and adding `feedback.*` events
(§3) so the record shows not just what was sent, but what the lawyer
did with it.

## 3. Learning behaviour

Explicit feedback only. No silent training on client data — this is a
product invariant, not a preference.

**Today: one narrow loop works; the main loop is open.** Redaction
learning is real: confirm-time `learnRedaction` persists per-matter
hide/keep terms (≤1000/≤500, `matters.js:89-136`), consumed by the
detector (`redact.js:194,200`); the Word pane writes terms the same way.
Document memory (facts/glossary/suggestion ledger in per-document
SQLite, `memory.js`) is injected into the loop (top-3 facts + ledger
status, `agent.js:113-127`). File versioning exists (`workspace.js:85-100`,
20 per file, restorable).

**The gap:** suggestion accept/reject never reaches the ledger.
`registerSuggestion` inserts with status `open` (`agent.js:991,1080`);
no `UPDATE suggestions SET status…` exists anywhere in `sidecar/src`.
In Word, Accept/Reject updates pane-local state only (`taskpane.js:1958-1971`).
Weights, style, judge behaviour and routing learn nothing from lawyer
decisions. This is the single most valuable learning gap to close —
and closing it is plumbing, not ML.

**Proposal (Slice 2), in order:**

1. **Feedback events.** `suggestion.decided {suggestionId, decision:
   accept|reject|edit, reasonCode?, matterId, clauseType?}` appended to
   the activity log; ledger `status` updated via one endpoint used by
   both the desktop UI and the Word pane. Reason codes are a fixed enum
   (wrong law, wrong clause type, style, too aggressive, …) + free text
   capped. Edit distance (accepted-after-edit vs original) recorded as
   numbers, not document text.
2. **Firm memory v1.** Retrieval over *accepted* work: the firm library
   (Qdrant `firm_library`, `library.js`) already exists with matter
   scoping; add provenance-tagged retrieval of accepted clauses/playbook
   outcomes into `extract`/`write` roles, each hit carrying
   `{matterId, decidedBy, decidedAt, source}` into the AI record.
   Privilege: privileged-matter material never enters retrievable memory
   for other matters — same cannot-loosen invariant as policy (§2.3).
3. **Playbook/skill evolution.** `draftPlaybook` already builds
   checklists from precedents with quote-proven standards. Add the
   lifecycle: draft → firm review → versioned publish (diff + rollback
   via the existing `keepVersion` mechanism) → gold-gate re-run (§2.6)
   before the new version serves traffic. Skills get the same treatment
   via file versioning in the workspace.
4. **Routing/abstention calibration (offline first).** Judge overturn
   rate, decide-task hint accuracy, and abstention coverage measured in
   the eval harness; only gated improvements change live thresholds.
   Show the firm what was learned: a Settings panel listing learned
   redaction terms, feedback counts and memory entries per matter, each
   deletable (matter deletion already cascades; make per-item delete
   explicit). Retention follows `record.json keepMonths`; export =
   record export. Deletion is real deletion (SQLite row + files), and
   the UI says when a delete cannot reach already-sent cloud calls —
   honesty over tidiness.

**Privacy invariants:** feedback and memory live in `~/.lexvault` only;
nothing trains weights from client data (the offline GOWA pipeline in
`models/gowa/` trains on its own gold corpora, opt-in and separate);
no feedback event carries more document text than the existing clipped
fields. Any future on-device fine-tune is a new RFC with owner approval.

## 4. Quant lessons → legal harness features

| Quant lesson | OpenLex feature | State |
|---|---|---|
| Evidence pack per decision | AI record export (PDF/CSV/MD) + per-answer data line + sources in session | Exists (`record.js`, `explain.js`); unify schema (§2.1) |
| Pre-registered gates | Citation exists + in force + jurisdiction match, else abstain/drop | Exists at runtime (`citation.js`, `workflows.js` quote drop); gold thresholds documented, not CI-enforced → Slice 2 |
| Calibration / abstention | Judge `verified|rewrite|drop`; decide hints never verdicts; unsure → lawyer/stronger model | Exists; ECE/coverage offline only → surface in eval output |
| Walk-forward / regression | Gold suites re-run on every harness change | Harnesses exist, CI wiring absent → Slice 2 |
| Decision records | Audit fields `by, hook, reason, decision` per call; permissions audited | Exists; add external chain anchoring (§2.1) |
| Monitoring / drift | Law-change monitors exist; model/provider/prompt drift = gold re-run + spend/price `asOf` dating | Partial; price drift already dated (`prices.json asOf`) |
| No accuracy claims | Leaderboard/evals are measurements; claims need gated out-of-sample numbers | Policy exists in docs; enforce in CI gating, keep marketing honest |

## 5. OpenCode patterns: adopt / adapt / skip

Primary sources accessed 2026-12-14 (opencode.ai docs, models.dev,
anomalyco/opencode on GitHub; publisher pages for Harvey/Legora/Spellbook).
OpenCode's current docs describe V2 naming (`permissions`, `plugins`,
`ctx.tool.hook("execute.before")`); V1 pages use older names — noted
where it matters.

| Pattern (source) | OpenLex today | Verdict |
|---|---|---|
| Config-as-code with `$schema`, JSONC, layered merge, `{env:}`/`{file:}` substitution (opencode.ai/docs/config) | Layered `openlex.json`, no schema/versioning, hand-rolled validation per module | **Adapt:** add JSON Schema + version field + migrations for `openlex.json` sections (Slice 2); keep firm-lock semantics (OpenCode has no equivalent — ours is stronger for firms) |
| Agents as `.md` files, frontmatter modes primary/subagent/all (docs/agents) | Agent profiles in `openlex.json` (`agents.js`) | **Adapt:** allow `.md` agent files under `<workspace>/agents/` mapping onto the same profile schema (Slice 3); subagent modes already exist via Panel/delegate |
| Skills as `SKILL.md` + scripts/references (docs/skills) | Same format already (`skills.js`) | **Adopted already.** Keep `~/.claude/skills`-style compat locations only if firms ask |
| Commands as `.md` templates with `$ARGUMENTS`, `agent`/`model` frontmatter (docs/commands) | 26 code-registered commands; skills double as `/name` | **Adapt:** template commands for firms (Slice 3) over the existing registry; command-beats-skill precedence stays |
| Providers from a live catalog (models.dev: context/price/dates), custom providers in config (docs/providers, docs/models) | Hardcoded catalog, 13 providers | **Adapt:** generated catalog *fields* (models.dev-style, incl. dated prices) but curated for residency/retention (§2.3); no auto-trust of remote catalog entries in a legal data path |
| MCP: local stdio + remote URL, OAuth default, `mcp add/list`, disable-without-connect (docs/mcp-servers) | Both ways exist; remote law connectors via Streamable HTTP; no OAuth flow for remote MCP | **Adopted mostly;** add OAuth for remote MCP servers in Slice 3 |
| Sessions + shared background server, `run` headless, SDK in-process (docs/cli, docs/build/sdk) | Engine server + CLI + HTTP API (`docs/LOCAL_API.md`); sessions are per-file JSONL | **Adapt:** headless `openlex research/run` commands (Slice 3, directive §5a); SDK = the HTTP API, documented, not a second surface |
| Plugin API: npm/local packages, server hooks `execute.before/after` (docs/build/plugins) | `hooks.js` decision points + `sources` pattern; no plugin loader | **Adapt with a security change:** manifest + firm-signed plugins (§2.5), no silent npm install |
| Permissions: ordered rules, last-match-wins, default `ask` (docs/permissions) | Cascade with sandbox-refuse first, default ask, audited (`permissions.js`) | **Equivalent already;** document the cascade in HARNESS.md in those terms. Ours adds sandbox deny-first, which legal work needs |
| Themes in `cli.json` (not main config); keybinds customisable, leader `ctrl+x` (docs/themes, docs/keybinds) | Theme is frontend-local-storage; keybinds hardcoded | **Adapt (small):** theme + keybinds into user config layer (Slice 2 quick win) |

Legal comparables (publisher pages, 2026-12-14): Harvey playbooks hold
standard/fallback/unacceptable positions per clause and deliver tracked
changes in Word with the contract language cited behind every flag
(harvey.ai/platform/contract-intelligence); Legora describes skills
encoding "your processes and standards as reusable instructions" and
automated playbooks in Word (legora.com/product/agent,
legora.com/product/word-add-in); Spellbook similar (spellbook.com/review).
OpenLex already matches the shape (playbooks + tracked changes +
citations); the differentiator remains openness, local/sovereign
deployment, and the audit record — not a feature copied from any of them.

## 6. What we deliberately do not borrow

- **Auto-installed npm plugins at startup.** In a legal data path, code
  execution is a firm decision (signed manifest, sandbox, kill switch).
- **A remote model catalog as truth.** Prices/dates yes; residency and
  retention only from dated, verified fields (§2.3).
- **Silent learning.** No feedback loop runs without events the firm can
  inspect and delete (§3).
- **Chat-only home / hidden provenance.** Already banned by the design
  directive; the harness record is the antidote.

## 7. Roadmap: three slices, each gated

### Slice 1 — smallest: hook simulate + provider commitments + honesty fixes
- `openlex hooks test` / simulate endpoint over the existing decision
  function, with per-rule traces; unit tests proving simulate ≡ live on
  fixture events (incl. deny, command exit-2, decide-below-threshold).
- Catalog commitment fields (§2.3) with `verifiedAsOf`; Settings/trust
  surface renders them; unknown ⇒ `null`, displayed as unverified.
- Resolve the session-content contradiction (§2.1): reclassify sessions
  as content store, fix record wording, document retention.
- Decide `recipes.js`: populate with two recipes or delete the stub.
- **Acceptance:** new tests green; `hooks test` output matches live
  decisions on the fixture set; existing suite (614) still green; docs
  (`HARNESS.md`) updated in the same PR, incl. provider-id drift fix.

### Slice 2 — feedback loop + gold gates in CI + pre-stream before_answer
- `suggestion.decided` events + ledger status endpoint (desktop + Word);
  Settings "learned" panel with per-matter delete.
- CI gates: LegalBench, GOWA task eval (flagged ≥80%, FP ≤3%), redaction
  gold — thresholds as documented in their READMEs; red gate blocks.
- `before_answer` deny enforced pre-stream (buffer for deny-class rules
  only); hook `ask` delegates to permissions cascade; transform action
  formalised from the redaction precedent.
- `openlex.json` schema v1 + migration path; theme/keybinds into config.
- **Acceptance:** accept/reject in Word updates the ledger (e2e test);
  gold gates run in CI on a deliberately broken fixture and go red;
  pre-stream deny never emits partial answer text (test); suite green.

### Slice 3 — plugins, firm memory, calibration surface
- Plugin manifest/loader (§2.5) generalising `sources`; first-party law
  connectors migrate behind it; sandbox + permission-scope tests;
  remote MCP OAuth; headless `openlex research`.
- Firm memory v1 (§3.2) with provenance into the AI record; playbook
  version lifecycle with gold-gate promotion.
- Calibration report (judge overturn, decide-task accuracy, coverage)
  from eval output; routing changes only via gated PRs.
- Corpus benchmark (§1.3); napi-rs prototype **only if** the trigger
  fires, judged by the ≥3× rule.
- **Acceptance:** plugin cannot exceed declared capabilities (tests);
  privileged material never retrievable cross-matter (test); benchmark
  numbers published either way; no accuracy claim without the gate.

## 8. Open questions for the owner

1. Sessions: content store with retention (recommended §2.1) — or strip
   content and keep transcripts in the matter folder?
2. Command-hook failure default: fail-closed for firm-locked rules
   (recommended), fail-open elsewhere?
3. Funding shape for Slice 1 vs 2 order — simulate-first (Slice 1) is
   the directive's suggestion; gold-gate wiring may matter more to the
   first paid pilot's IT review.
4. Plugin signing: firm-local trust (recommended) vs OpenLex-signed
   community tier — affects Slice 3 scope.

## Sources (accessed 2026-12-14)

OpenCode: opencode.ai/docs/{config,agents,skills,commands,plugins,
build/plugins,build/plugins/server,permissions,providers,models,
mcp-servers,cli,build/api,build/sdk,themes,cli/keybinds},
opencode.ai/config.json, models.dev, github.com/anomalyco/opencode.
Node/Rust: napi.rs + /docs/concepts/async-task +
/docs/more/async-concurrency; nodejs.org/api/single-executable-applications.html
(Node v26 docs, SEA Stability 1.1); bun.com/docs/compiler/{executables,size};
v2.tauri.app + /concept/{architecture,size}; electronjs.org/docs/latest/tutorial/application-distribution.
Legal: harvey.ai/platform/{contract-intelligence,knowledge} + blog
2025-09-30; legora.com/product/{word-add-in,agent}; spellbook.com/review
+ /integrations/microsoft-word. Vendor-stated figures (Tauri size,
napi-rs overhead) are labelled as such where used; no primary
benchmark numbers for Tauri-vs-Electron or napi-rs overhead were found.
Code references: `main` @ `6d4dc05`, measured locally 2026-12-14 (§1.1).
