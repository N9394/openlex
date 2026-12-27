# OpenLex local API

The OpenLex engine is one local process that every front end shares: the Word add-in, the Outlook add-in, the desktop app and the `openlex` CLI. They all see the same matters, data policy, model provider, firm library, clause library and audit log. Nothing here needs a network connection, except calls the data policy allows (cloud models, web sources).

This page documents the API for people building their own integrations, such as a DMS plug-in, a script or another editor.

## Finding the engine

The engine writes `~/.lexvault/run/sidecar.json` while it runs (mode 0600, removed on exit):

```json
{ "url": "https://127.0.0.1:18001", "version": "0.2.0", "ca": "/Users/me/.lexvault/certs/cert.pem", "pid": 4242, "startedAt": "…" }
```

- `url` is HTTPS when the localhost certificate exists (Office.js needs it) and HTTP otherwise.
- `ca` is the certificate to trust for that URL. Pass it as the CA, and don't disable verification.
- If `pid` is no longer running, the file is stale.

To start the engine yourself, run `openlex serve` or `npm start` in `sidecar/`. The desktop app starts it automatically when Word isn't already running it.

## Access rules

- **Same machine only.** The engine binds to 127.0.0.1.
- **Addressed to this machine.** The `Host` header must be `127.0.0.1`, `localhost` or `[::1]` with the engine's port; anything else gets 421. This stops DNS-rebinding pages, which send their own site name.
- **No browser pages.** Any request with a foreign `Origin` header is refused (403), and so is a request the browser marks as cross-site (`Sec-Fetch-Site: cross-site` or `same-site`) without a trusted `Origin`. Local processes send neither header and are allowed to read (POSTs need the token, next bullet). Extra trusted origins (for example a desktop dev server) are listed in `OPENLEX_TRUSTED_ORIGINS`.
- **Changing anything needs the hub token.** Every `POST /api/…` request must send `Authorization: Bearer <token>`, where the token is the content of `~/.lexvault/run/hub.token` (0600, same OS user) — answering a permission prompt, saving a provider key, changing the data policy, adding a connector or choosing a model included. The panes served by the engine itself are exempt (the browser sends their same-origin `Origin` and `Sec-Fetch-Site`, which a web page cannot forge); GET reads stay open to local programs. `/api/hub/*` follows the same rule, including its GET event stream. Two GETs that do work instead of only reading follow the write rule too: `GET /api/matters/recall?summary=1` (it runs the model) and the keychain lookup behind `GET /api/decide/config`'s `hasKey` (unauthenticated callers get an env/cache-only answer and no helper is spawned).
- **The data policy applies to every route.** Each model, web and connector call is checked against the matter's policy and written to `~/.lexvault/audit/llm-calls.jsonl`, with metadata only and never content. Each line is chained to the one before it, so changes show (see *AI record*).

Pass `matterId` to run a request under a matter's policy. Without it, the default policy applies.

## Streaming responses

Long-running routes answer with Server-Sent Events: `Content-Type: text/event-stream`, one JSON object per `data:` line, and a blank line between events. The last event is always `{"type":"done",…}` or `{"type":"error","message":…}`.

## Endpoints

### Status and setup
| Method | Path | What |
|---|---|---|
| GET | `/health` | Liveness. |
| GET | `/api/status` | Model/provider state: `{ model: { name, provider, local, loaded, error, health } }`. `health` is the one model-health object (F-04/F-05/F-23) the chip, chat errors, model dialog and Diagnose all read: `{ state: ready\|installed-not-running\|not-installed\|remote, reachable, providerId, modelId, modelTitle, sizeGb, owner: openlex\|ollama\|remote, port11434Owner, reasonCode, reason: {en, de}, llmError, checkedAt }`. `owner` names who holds port 11434 (our supervisor proxy is `openlex`, never Ollama). |
| GET | `/api/features` | The feature switches from `openlex.json` (`{ features: { grid: true, plans: true, translate: false, … } }`). Front ends hide what a firm turned off: the desktop app hides the Review grid (`grid`) and Plans (`plans`) under "More tools", the Word pane its menu entries (see [HARNESS.md](HARNESS.md#features)). |
| GET | `/api/setup/status`, `/api/license/status` | First-run and licence state. |

### Asking and drafting
| Method | Path | Body / query | What |
|---|---|---|---|
| POST | `/api/chat` | `{ message, text?, docId, sessionId?, matterId?, interactive?, allow?, yes?, files?, folder?, folderConfirmed? }` | Runs the agent on a document (`text`) or a free question. `sessionId` (optional): the conversation the turn belongs to (default: the document's, `docId`); the terminal app and the desktop app send one per matter conversation, so every window can list and continue it. SSE events: `step`, `reasoning`, `law` (sources found), `text` (answer, possibly streamed in pieces), `suggestion` (a proposed change: `{ type, severity, summary, anchor, proposed_text, basis, verdict }`), `scorecard`, `note`, `model` (see *What OpenLex is doing*), `permission` / `permission_result` (see *Permissions*), `done`. `files` (optional): the names of the files whose text is in `text`, for the activity log. |
| GET | `/api/sessions` | `?matterId=&limit=` | The conversations of a matter from every window (terminal app, Word pane, desktop app), newest first: `{ sessions: [{ id, title, matterId, clients, turns, updatedAt }] }`. Without `matterId`: those without a matter. |
| GET | `/api/session` | `?id=` | One conversation: `{ id, matterId, messages: [{ role, content, at, client, matterId, sources?, data?, online?, stopped?, agent? }] }`. `sources` = the law the answer used, `data` / `online` = where its data went (as the `model` events said). Never document text. |
| POST | `/api/session/clear` | `{ sessionId }` or `{ docId }` | Forgets one conversation (in every window). |
| POST | `/api/document/analyze` | `{ text, styles?, docId, side?, playbook?, focus?, interactive? }` | Contract review, clause by clause (the Word pane's "Review this contract"). `side`: whom you act for (`neutral`, `ours`, `supplier`, `customer`, `landlord`, `tenant`, `employer`, `employee`, `discloser`, `recipient`, or a short free text). `playbook`: a firm checklist name (as in `/api/workflows/playbooks`). `focus`: topics (`liability`, `termination`, `payment`, `warranty`, `ip`, `confidentiality`, `data`, `law`, or short free text). SSE: per clause a `step` with `kind: "clause"`, `position` (0-based), `total` and `detail.clause`; the agent's own `step`s; `model`; `suggestion` (with `clause: { index, heading, position }`); `warning` (e.g. the checklist could not be loaded, or only the first 30 parts are reviewed); `error` with `recoverable: true` when one clause failed and the review goes on; `permission` when `interactive: true`; finally `done` with `{ comments, stopped, total }`. Closing the connection stops after the current clause. |
| POST | `/api/review/export` | `{ title, side?, findings: [{ clause, summary, severity, status, basis, checked, proposed }], format: "docx"\|"pdf", docId?, matterId? }` | Writes the review (summary by severity, accepted/rejected counts, each finding with its legal basis) into the matter's folder in your files folder. Returns `{ file }`. |
| GET | `/api/law/section` | `?chunk_id=` | Full text of a law chunk from the local packs: `{ source_name, section, content }`. |
| GET | `/api/activity` | `?matterId=&limit=20` | What OpenLex did for each recent request of a matter (no `matterId`: requests without a matter), newest first. See *What OpenLex is doing*. |

### What OpenLex is doing (for front ends)

So a front end can tell a lawyer, at every moment, what is happening, where data goes and what an answer is based on, the streams carry these fields (all additive; older clients ignore them):

- **`model`** — once per AI call, before anything is sent: `{ type: "model", provider, label, model, local, region, redacted, role? }`. `local: true` means the call stayed on this computer; `redacted: true` means client names were replaced before sending; `region` is the provider's pinned region (e.g. `eu-central-1`) or `null`. Metadata only, never content. Sent on `/api/chat`, `/api/workflows/run`, `/api/grids/run` and `/api/plans/run`.
- **`step`** carries **`plain`**: one sentence for the lawyer, made by the engine (`sidecar/src/explain.js`) so every front end says the same thing — never a tool name, JSON or a model id ("Searching Austrian law: “Gewährleistung Frist”", "Reading clause 4 (Liability)", "Checking RIS, Austria's official law database: “MRG”", "Not done — you said no: saving “a.csv” in your files folder"). Unknown steps get a general sentence ("Working on your question"), never the raw text. When the step sends something outside this computer (search words to RIS or EUR-Lex, a web address, a remote connector) it also carries **`online: true`** and **`onlineTo`** (who received it, in words: "RIS (Austria's federal law database)", "www.example.org", "your connector “dms”"). Housekeeping steps a front end may skip carry `quiet: true`; steps that did not work out carry `failed: true`. The same fields are added to agent `progress` events in `/api/plans/run`. The step also keeps its `text` and `kind` — `tool`, `writing`, `retry`, `judge`, `judged` (with `verified`, `total`), `timeout`, `rethink`, `delegate`, `blocked`, `not_allowed`, `declined`, `tool_failed` (with `offline`), `model_unavailable`, `law_search`, `dropped` — and for tool steps `tool` plus `detail`: the safe, short arguments worth showing (`query`, `jurisdiction`, `clause: { index, heading }`, `host` of a web address, `file` name, `celex`, `article`, `format`, …). Never content, never a full URL, never a command line. In `/api/plans/run`, the agent's steps arrive as `progress` events with the same `kind` / `tool` / `detail`.
- **`GET /api/activity`** — one record per request: `{ at, kind (question | review | chronology | translate | compare | grid | plan), asked, client, files?, looked: [{ tool, detail } | { document }], sources: ["ABGB § 933", …], data: [{ provider, label, model, local, region, redacted, calls }], suggestions, saved?, ms, result (done | stopped | failed), error? }`. Kept in `~/.lexvault/activity/<matter>.jsonl` (`limit` up to 200 per call; the file keeps everything unless the AI record's retention setting says otherwise). Records written now also carry `rid` (the request id) and `matter`. The question is stored (the conversation session stores it anyway); answers and document text are not. Each line is chained (see *AI record*).

The `plain` sentences come from `sidecar/src/explain.js` (ported from the terminal app's `sidecar/tui/explain.mjs`, which moves to the engine module later). Front ends build the "where your data went" line from the `model` events and the `online`/`onlineTo` fields ("Sent to Claude (Anthropic, EU) — names hidden · 2 times · Looked up online: RIS").

### AI record

What the AI did, in plain words, merged from the audit log and the activity logs — for a lawyer to show a client, a data protection officer or a bar auditor. Never any client content. Guide: [The AI record](guides/ai-record.md). Code: `sidecar/src/record.js`, `sidecar/src/chain.js`.

| Method | Path | Body / query | What it does |
|---|---|---|---|
| GET | `/api/record` | `?matterId=&from=YYYY-MM-DD&to=YYYY-MM-DD&left=1&service=&kind=&limit=50&cursor=&verify=1` | Entries, newest first, and the summary of the whole selection: `{ matter, filters, summary, total, entries, nextCursor, verify: { ok, text, fingerprint, checkedAt }, line }`. `left=1`: only entries where something left this computer. `service`: a provider id (`anthropic`) or part of a service name; `web` = online lookups. `kind`: `request`, `call`, `lookup`, `permission`, `blocked` or a request kind (`question`, `review` …). `cursor`: the `nextCursor` of the previous page. `verify=0` skips the check. `line` is the one-line summary front ends show ("12 requests · 3 sent to Claude (Anthropic, EU), names hidden · 2 online lookups · 1 permission denied · record intact ✓"). |
| GET | `/api/record/verify` | — | Checks every chain: `{ ok, text, checkedAt, fingerprint, files: [{ name, file, ok, entries, head, broken: { line, why } \| null, notes: [] }] }`. |
| POST | `/api/record/export` | `{ matterId?, from?, to?, left?, format: "pdf"\|"csv"\|"md", titles? }` | Writes the record into the matter's folder (all matters: `records/` in the workspace) as `ai-record-YYYY-MM-DD-HH-MM.<format>`: an explanation page ("What this record shows and what it never contains"), the summary, the table, the check result and the fingerprint. `titles: false` leaves out what was asked. Returns `{ file, format, entries, verified, fingerprint }`. |
| GET / POST | `/api/record/settings` | `{ keepMonths: N \| null }` | Retention: keep the last N months (1–600), or everything (`null`, the default). Saving applies it at once; the engine also applies it at start and daily. Returns `{ keepMonths, applied: [{ name, removed: { count, from, to } } \| { name, error }] }`. |

**An entry.** `{ id, type: request|call|lookup|permission|blocked, kind, at, title, asked, window, matterId, matter, documents, files, outcome: done|stopped|failed, result, ms, took, ai: [{ provider, service, local, region, namesHidden, calls, failed }], lookups: [{ name, local, count }], permissions: [{ what, decision: allowed|denied, by, asked }], blocked: [{ what, why }], routine, left, calls, lines: [] }`. `lines` are the detail sentences every front end shows as they are ("AI: Claude (Anthropic, EU) — sent outside this computer, names hidden · 3 calls", "Permission to save a file: denied — decided by you"). The audit lines of a request are grouped under it by its request id (`rid`, on both the activity record and the audit lines written while it ran); older lines without one by matter and time. Audit lines that belong to no request (a law-update check, a connection test, another program using OpenLex) are entries of their own; runs of the same thing within ten minutes are folded into one ("(3×)").

**Summary.** `{ requests, entries, aiCalls, localCalls, left: { entries, calls, services: [{ service, provider, region, entries, calls, hiddenCalls, namesHidden: all|some|none }] }, online: { lookups, sources }, permissions: { asked, allowed, denied }, blocked, text }`. Permission decisions made by the standard settings (reading, searching) are counted per entry (`routine`), not as permissions.

**Never content.** The record shows the request title as the activity log keeps it (the first 200 characters of the question, or the checklist name), service names, regions, hosts, file names of saved results, counts and times. It never shows document text, prompts, answers, search words or full web addresses; `test/record.test.js` feeds secret strings through a request and checks they appear in no entry and no export.

**Chain format.** Every line of `~/.lexvault/audit/llm-calls.jsonl` and of each `~/.lexvault/activity/<matter>.jsonl` ends with `"prev":"<h of the line before, or null>","h":"<sha256>"}`, where `h` is the SHA-256 of the exact line text without its `,"h":"…"` part. A line whose text is changed, a removed line and two swapped lines all break the chain, and verify names the first broken line. Chain markers (`"chain":"start"`, also chained lines):

- `"why":"sealed"`, `"earlier":{ "lines": N, "sha256": … }` — the N unchained lines just above the marker (written before tamper-evidence existed, or by an older version) are covered by one hash. The engine seals at start; a writer also seals any unchained lines it finds at the end of a file before appending. Lines sealed after chained lines are reported as a note by verify.
- `"why":"retention"`, `"removed":{ "count", "from", "to" }`, `"continues":"<h of the last removed line>"` — only as the first line of a file: older lines were removed under the retention setting; the next line links to `continues`. Retention refuses to touch a file whose chain is broken.

The engine keeps each file's last `h` (and the file size) in memory, so writing stays one append; when the size differs (another process wrote) it re-reads the end of the file. **This detects changes; it does not prevent them**: the logs are local files, and whoever can write them can rewrite the whole chain. The export's fingerprint (a hash over every file's last `h` and line count) lets a later copy be compared with an earlier one. A periodic signed seal (the fingerprint signed or time-stamped outside this computer) can be added later on top of this format.

### Permissions
Before each tool call the engine decides: allow, ask the lawyer, or refuse (rules in `openlex.json` → `permissions`, see [HARNESS.md](HARNESS.md)). When it must ask, the running stream (`/api/chat`, `/api/plans/run`) carries

```json
{ "type": "permission", "id": "perm_3f…", "tool": "write_file", "title": "OpenLex wants to save a file",
  "summary": "Save obligations.csv in Acme/", "detail": { "path": "Acme/obligations.csv", "content": "party,… (412 characters)" },
  "risk": "writes a file", "matterId": "m_8f2c", "choices": ["once", "always_matter", "always", "deny"],
  "always": "write_file", "firmRule": false }
```

and the run waits until someone answers. `risk` is one of `writes a file`, `runs a command`, `sends data to the web`, `uses a connector`, `changes your calendar`. `always` is the rule an "Always allow" answer would save. When the request is settled the stream carries `{ "type": "permission_result", "id", "decision", "by": "lawyer"|"timeout"|"disconnect" }`.

In a working folder (see *Working folder* below) the event also names the folder, and "always" means this folder: `"choices": ["once", "always_folder", "deny"]`, `"folder": "~/Clients/Alpine"`, `"alwaysFolder": "write_file:~/Clients/Alpine/**"`. Deleting a file (`delete_file`) is offered `["once", "deny"]` only, every time. A file tool aimed outside the working folder and the workspace is refused without a `permission` event; the stream carries a `step` with `kind: "outside"`.

Prompt injection ([SECURITY.md](../SECURITY.md#prompt-injection)): after the run read a document, file, page or source, the event may carry `"caution"` (one sentence: the request came up while reading …; it is then asked even if a general allow rule exists). When the arguments look like client data leaving, it also carries `"warning"` (one sentence) and `"exfil"` (kinds: `matter-name`, `placeholder`, `verbatim`, `encoded`), and `choices` has no "always". Front ends show both sentences above the risk line.

Only a caller that sends `interactive: true` is asked. Everyone else (scripts, `--json`, the MCP server, monitors) gets **deny** for anything that would be asked, unless a rule allows it or the request pre-approves it: `allow: ["write_file:Acme/**"]` (patterns, this run only) or `yes: true` (every ask, this run only). Deny rules always win. No answer within 5 minutes or a closed connection = deny.

### Working folder

A front end started in a folder (the terminal app, `openlex ask`) sends it with each request: `folder` (absolute path) on `/api/chat`, `/api/workflows/run`, `/api/grids/run` and `/api/plans/run`. Without it everything works as before (file tools in the workspace only). With it:

- `read_file`, `list_directory` and `search_local_files` work in that folder; relative paths start there. Word (`.docx`), PDF and text files are read as text. Listings stop at 100 files and searches after a fixed number of files, and say so.
- The folder and the workspace are the only places a file tool reaches — checked on the path as written and after resolving symlinks, case-insensitively on macOS and Windows. Hidden files and folders, system folders, the data folder and the firm's configuration are protected.
- Saving, adding to, renaming (`rename_file`) and deleting (`delete_file`, a copy is kept in the workspace history) ask first.
- The whole home folder or the filesystem root needs `folderConfirmed: true` (the front end asked the lawyer); otherwise the stream ends with an `error`. A folder that does not exist, a file, the data folder or a system folder is an `error` too.
- For review and chronology, `folder` also adds the folder's documents (as before).

| Method | Path | Body | What |
|---|---|---|---|
| GET | `/api/folder` | `?path=` | Can this be a working folder? `{ ok, path, short, broad: null\|"home"\|"root", documents, truncated }` or `{ ok: false, error }` (a plain sentence). `documents` counts Word, PDF and text files (not for a broad folder). |
| POST | `/api/folder/save` | `{ path, content, folder?, folderConfirmed?, matterId?, decision? }` | A front end saves something itself (the terminal app's `/save`) under the same rules as `write_file`. Without `decision` and when the rules say ask: `{ ask: <permission event> }`; send again with `decision: "once"` or `"always_folder"`. Refused: 403 `{ error }`. Saved: `{ saved, short }`. |

| Method | Path | Body | What |
|---|---|---|---|
| POST | `/api/permissions/answer` | `{ id, decision: "once"\|"deny"\|"always"\|"always_matter" }` | Answers a waiting request. `always*` also saves the rule (`saved` in the reply). 404 when it was already settled. |
| GET | `/api/permissions` | | The firm's and your rules, whether the firm locked them, the built-in defaults, and requests waiting for an answer. |
| POST | `/api/permissions/rules` | `{ action: "allow"\|"ask"\|"deny"\|"remove", pattern, matterId? }` | Edits your layer (per matter: `allow` and `remove` only). Publishes `permissions-changed` on the hub. |

### Matters
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/matters` | `?all=1`, `?docId=` | List matters, the active one, and the matter bound to a document. |
| POST | `/api/matters` | `{ title, number?, client?, privileged?, redactTerms? }` | Create. Privileged matters are always local-only. |
| POST | `/api/matters/update` | `{ id, patch }` | Rename, close, set redact terms… |
| POST | `/api/matters/bind` | `{ id, docId, title? }` | Bind a document (Word doc, e-mail, file) to a matter. |
| POST | `/api/matters/policy` | `{ id, rule }` | Set the matter's data policy (see below). |
| GET | `/api/matters/overview` | `?id=`, `&format=text\|md` | The matter at a glance, built from what OpenLex already stores (no model call). See below. |
| GET | `/api/matters/recall` | `?id=&q=`, `&limit=`, `&summary=1`, `&format=text` | Search everything stored for the matter (keyword + recency, no model call). `summary=1` adds a short AI answer written from the hits only, under the matter's data policy; when the policy blocks it, `summaryError` says why and the hits still come back. Because a summary runs the model, `summary=1` needs a pane request or the hub token (401 without one); plain recall stays open. |
| POST | `/api/matters/overview/export` | `{ id, format: "docx"\|"pdf"\|"md" }` | Writes a "Matter memo" (`matter-memo-YYYY-MM-DD.<format>`) into the matter's workspace folder; returns `{ file }`. |

**Overview.** `{ matter, generatedAt, cards: [{ id, title, items, more, empty }] }`. The cards, in this order: `summary` (Summary), `documents` (Documents), `findings` (Key findings and risks, high first), `deadlines` (Deadlines: overdue checklist items, then upcoming dates, next first, then periods without a date; past dates are left out), `decisions` (Decisions and approvals: plan approvals, checkpoint decisions, checklist items marked done), `questions` (Open questions: plan checkpoints waiting for you, blocked items, clauses that seem to be missing, fixes rejected by the second check), `notes` (Notes: the agent's remembered facts and `notes.md` in the matter folder), `sources` (Sources used: law found for risks, saved web pages and downloads), `activity` (Recent activity: runs, conversations, and the usage log grouped per day; the log holds no content; the card carries `link: { label: "Open the AI record", action: "record", api: "/api/record?matterId=…", cli: "openlex record --matter …" }`, see *AI record*). An item is `{ title, detail?, quote?, location?, level?, date?, overdue?, status?, at, from: { kind, label, file?, document? } }`: `from` says where it came from (which analysis, review, checklist, plan, note or conversation) and `at` when. `more` counts items left off the card; recall finds them. Recall hits have the same shape plus `card`, `cardTitle` and `score`, and also cover details the cards leave out (obligations, key terms, grid answers, conversation turns).

### Data policy and models
| Method | Path | Body | What |
|---|---|---|---|
| GET/POST | `/api/policy` | `{ rule }` | Default policy. A rule is `{ mode: "local-only" }`, or `{ mode: "allow-list", providers: ["anthropic","web","mcp:dms"], redact?: true, regions?: ["eu"] }`. |
| GET | `/api/providers` | | Catalog plus active provider: local, anthropic, openai, azure, mistral, openrouter, bedrock, vertex, custom. Each provider carries `modelChoices` (friendly id/label/note entries for the one-click selector) and its resolved model, key presence and display label. |
| GET | `/api/providers/models` | `?provider=<id\|all>&refresh=1` | Scraped model list for one provider, or every endpoint with `provider=all`. Returns `{ provider, models: [{ id, label, note?, free, context?, priceIn?, priceOut?, provider?, providerLabel? }], source, fetchedAt, cached, error?, errors? }`. OpenRouter uses `/api/v1/models`, OpenAI-compatible providers their `/models`, Anthropic `/v1/models`; results are cached for 6 hours in `~/.lexvault/models-cache/<provider>.json`. A provider that cannot be scraped returns its saved catalog choices; `all` includes only endpoints that answered (or had a live cached list). Free OpenRouter endpoints have `free: true`; they are routed with a relaxed privacy rule (see the picker warning and cloud notice), while paid models keep the strict EU/ZDR route. |
| POST | `/api/providers` | `{ active?, provider?, overrides? }` | Choose a provider. Overrides can set `baseUrl`, `model`, `ctx`, `region`, `project`, `apiVersion`, `nativeTools`, and `local` (custom only). |
| POST | `/api/providers/key` | `{ provider, key }` (`key: null` removes it) | Stores the key in the OS keychain. Keys are never returned. |
| POST | `/api/providers/test` | `{ provider }` | One tiny call, still subject to the policy. |

### Firm data
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/library` | | Indexed folders and counts. |
| POST | `/api/library/folders` | `{ path, matterId? }` | Add a folder, firm-wide or for one matter, and index it. |
| POST | `/api/library/folders/remove` | `{ path }` | Remove a folder. |
| POST | `/api/library/sync` | | Re-index now (incremental). |
| GET | `/api/clauses` | `?matterId=&type=&q=` | Clause library: counts per type and the firm's clauses, most-used wording first. |
| POST | `/api/mail/file` | `{ matterId, subject, from, to, date, body }` | File an e-mail into a matter. It becomes searchable and part of the matter's workflows. |

### Workflows
| Method | Path | Body | What |
|---|---|---|---|
| GET | `/api/workflows/playbooks` | | Review checklists: built-in plus `playbooks/*.json` in the workspace. |
| GET | `/api/workflows/documents` | `?matterId=` | Documents in the matter's folders, plus supported translation languages. |
| POST | `/api/workflows/run` | `{ type: "review", matterId, playbook?, folder? }` | Checklist review of every document. A finding is kept only if its quote is verbatim in the document. |
| | | `{ type: "chronology", matterId, folder? }` | Dated events, with each date checked against the quote. |
| | | `{ type: "translate", file, target, glossary?, matterId? }` | Word translation, side-by-side review file, and per-paragraph number and glossary checks. |
| | | `{ type: "compare", fileA, fileB, rate?, matterId? }` | Paragraph and word diff, with changes rated by materiality. |
| | | `{ type: "analyse", files \| file \| docId, matterId? }` | Document analysis (below). `docId` analyses the Word document the pane has mapped. |

All workflows stream `progress` events and end with `{ type: "done", files, stats }`. The output files are written to the matter's workspace folder. A `file` can be an absolute path or a file name inside the matter's folders.

**Analyse.** One document at a time, in the document's language: what it is, the parties and its purpose; key terms; deadlines and dates with importance (dated ones first, next first; a date must be the one its quote states, otherwise it stays a period); obligations per party; risks rated high, medium or low with a one-line why and a suggested fix; notable clauses and clauses that seem to be missing. Every finding carries a verbatim quote and a location (`§ 9 Liability · page 2`, computed from where the quote sits); findings whose quote is not in the document are dropped and counted. Law is searched only for high and medium risks: the local law packs always, RIS and EUR-Lex only when the matter's policy allows `web`. A second pass (the `judge` role) checks each suggested fix: kept, corrected, or removed (then shown as an open question). Also: the kind of document, 3–5 key points and the governing law; legal terms explained in plain words (only terms that are in the document); the overall risk (30 per high, 15 per medium, 5 per low risk, max 100) and readability; missing clauses with their importance. Large documents follow the model (see [docs/LARGE_DOCUMENTS.md](LARGE_DOCUMENTS.md)): a cloud model reads the whole document when it fits its window with headroom (as a cached prefix), otherwise the document is read in parts, each with the document's outline. Progress steps: `read`, `plan` (how it is read: `mode` full or parts), `analyse`, `verify`, `law`, `judge`, `write`. The `done` event adds `summary` (a few plain lines) and `analyses` (the structured results). Files: `analysis-<document>.md` (readable), `.docx` (Word report with locations and sources) and `.json` (`{ kind: "analysis", version: 2, id, document, summary, keyTerms, deadlines, obligations, risks, clauses, glossary, overall, readability, stats }`), which the matter overview reads.

### Documents in the chat, analysis cards, exports, batches
| Method | Path | Body | What |
|---|---|---|---|
| POST | `/api/document/read` | `{ name, data (base64) }` or `{ file }`, `matterId?`, `sessionId?` | Attach a document: read on this computer (Word, PDF with on-device OCR for scans, Excel `.xlsx`, e-mail `.eml` with its attachments, HTML, RTF, text). Goes through the permissions broker (`read_attachment`, allowed unless a firm rule denies it). → `{ attachment: { id, name, kind, pages, ocrPages, tokens, outline, strategy: { mode, kind, cache, text }, where: { local, text } } }`. Files above the size limit (~100 MB, `OPENLEX_MAX_FILE_MB` or `maxFileMB` in the agent settings) get 413 with one plain sentence. |
| GET | `/api/document/attachment` | `?id=&offset=&limit=` | An attached document's text (the document reader). |
| POST | `/api/chat` | `attachments: [id, …]` | Ask about attached documents. A `strategy` event says how they are read: `{ type: "strategy", mode: "full" \| "parts", kind, cache, text }`. |
| POST | `/api/analyse` | `{ attachments \| files \| text+name, matterId?, sessionId?, focus?, interactive? }` | The full analysis as a chat turn (SSE): `step` events with `plain` words, `model`, then `{ type: "analysis", analysis }` per document and `done`. With `sessionId` the turn is kept in the conversation (`results: [{ kind: "analysis", id }]` on the answer). |
| GET | `/api/analysis` | `?id=an_…` | A stored analysis. |
| POST | `/api/analysis/export` | `{ id, format: "docx" \| "pdf" \| "csv" \| "md" }` | Writes the export into the matter folder → `{ file, name, mime, bytes, data (base64) }`. CSV: UTF-8 with BOM, one row per finding, formula-like cells neutralised. |
| GET / POST | `/api/config/agent` | `{ depth?, applyMode?, autopilot?, answerLang?, uiLang? }` | The agent settings. GET → the saved settings (also `presets`, `configPath`). POST changes only the fields sent. `answerLang`: `auto` (default: the document's language, else the question's) · `de` · `en` (always answer in German / English; quotes stay verbatim). `uiLang`: `en` · `de` · `null` (follow the system). An unknown value → 400. A `lang` sent with `/api/chat` does not change the answer language. |
| GET / POST | `/api/config/local-memory` | `{ gb }` or `{ auto: true }` | "Memory for the local AI": the GB the local model may use → its context size (llama.cpp `--ctx-size`, Ollama `num_ctx`), the pages that fit, the options this computer allows, plain explanations (`?lang=de`). |
| POST | `/api/batch/estimate` | `{ files \| folder \| attachments, matterId?, kind? }` | Size of a batch: pages, tokens, the service and (for known prices) the estimated cost, `needsConfirm` for a big cloud run, and one sentence to show. |
| POST | `/api/batch/start` | `{ files \| folder \| attachments, matterId?, confirmed?, focus?, kind?, options?, sessionId?, message? }` | Read documents one by one in the background. `kind`: `analyse` (default, the full analysis), `investigate` (`options.question`: the question, or a preset word `liability`, `exit`, `obligations`, `advantages`) or `diligence` (`options.perspective`: `buyer` \| `seller`, `options.dealType`: `share_purchase` \| `asset_purchase` \| `merger` \| `joint_venture`). After the last document the overall result is in `batch.result` (`{ kind: "investigation" \| "diligence", id }`). With `sessionId` the batch is kept in the conversation (`results: [{ kind: "batch", id }]`). A big cloud run without `confirmed: true` → 409 with the estimate. |
| GET | `/api/batch`, `/api/batches` | `?id=` / `?matterId=` | Progress per file (`waiting`, `reading`, `done`, `failed`, `skipped`) with each analysis id. |
| POST | `/api/batch/stop`, `/api/batch/resume` | `{ id }` | Stop (the document being read is read again on resume) and resume, also after OpenLex was closed. |
| GET | `/api/investigation` | `?id=inv_…` | An investigation: the answer across the documents, what they share, where they differ, gaps, per document the quoted findings with place and law, what the check removed. |
| POST | `/api/investigation/export` | `{ id, format: "docx" \| "pdf" \| "csv" \| "md" }` | Export into the matter folder → `{ file, name, mime, bytes, data (base64) }`. |
| GET | `/api/diligence` | `?id=dd_…` | Due diligence: red flags per document (tiers `deal_breaker`, `price_affecting`, `standard`, `informational`, each quoted), the review grid id (`gridId`, also on the Review grid page), what the data room lacks, a short summary. |
| POST | `/api/diligence/export` | `{ id, format: "xlsx" \| "csv" \| "docx" \| "pdf" \| "md" }` | Excel: red flags, the grid and its sources as sheets. |
| POST | `/api/draft` | `{ instruction, attachments?, files?, matterId?, sessionId? }` | `/draft`: a first draft from the instructions (attached documents as precedents or facts); without instructions the attached document becomes the draft. → `{ draft: { id, title, versions: [{ n, text, note, at }], variables, checks } }`. |
| GET | `/api/draft`, `/api/drafts` | `?id=dr_…` / `?matterId=` | A draft with every version / the drafts of a matter. |
| POST | `/api/draft/revise` | `{ id, instruction, section? }` | Change the draft (or the passage `section`, text from the current version) → `{ draft, before, after, whole }`; a new version. |
| POST | `/api/draft/suggest`, `/api/draft/check` | `{ id, section?, jurisdiction? }` | Three to five improvements as instructions / a law check of the passage: query in the law's language, the law found, `status` (`supported` \| `issue` \| `no_match`), a second check whether it is unlawful. |
| POST | `/api/draft/variables`, `/api/draft/fill` | `{ id }` / `{ id, values: { "<current>": "<new>" } }` | Fill-ins: placeholders and filled-in values (kept only when in the text word for word) / replace every occurrence (a new version). |
| POST | `/api/draft/edit`, `/api/draft/restore`, `/api/draft/export` | `{ id, text }` / `{ id, n }` / `{ id, format: "docx" \| "pdf" \| "md" }` | Keep the lawyer's own edit, bring back version `n`, export. |
| GET / POST | `/api/saved` | `?matterId=&q=&kind=` / `{ matterId, kind, title, content, tags, source }` or `{ matterId, attachment }` | Saved with a matter (the old Vault): answers, notes, clauses, templates, drafts, documents, tool results. `kind` one of `answer`, `note`, `clause`, `template`, `draft`, `document`, `analysis`, `investigation`, `diligence`. |
| POST | `/api/saved/update`, `/api/saved/delete`, `/api/saved/export` | `{ id, patch }` / `{ id }` / `{ id, format }` or `{ matterId, q?, kind?, format: "csv" \| "docx" }` | Edit (title, content, tags, favourite), delete, export one item or the list. |
| GET | `/api/find` | `?q=&matterId=&lang=&limit=` | The app's search (Ctrl+K): matters, conversations (every question), saved items, drafts, documents in the matter folders, commands → `{ groups: [{ kind, items: [{ id, title, detail, target }] }] }`. | The agent can run the same workflow through the `analyse_document` tool; the bundled `/analyse` skill uses it.

### Lists
Checklists and trackers per matter. Every change is written to the list's audit trail (who, when, field, from → to); "who" is the OS user unless `by` is given.
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/lists` | `?matterId=` | Lists with open and overdue counts. |
| GET | `/api/lists/get` | `?id=` | One list with items and audit trail. Item: `{ id, text, owner, due, status: open\|done\|blocked\|n/a, note, source? }`. |
| GET | `/api/lists/sources` | `?matterId=` | Chronology and review CSVs in the matter folder that can seed a list. |
| POST | `/api/lists` | `{ matterId, title, items? }` | Create. |
| POST | `/api/lists/items`, `/api/lists/items/update`, `/api/lists/items/delete` | `{ id, item }`, `{ id, itemId, patch }`, `{ id, itemId }` | Add, change, remove an item. |
| POST | `/api/lists/seed` | `{ id, file, all? }` | Add items from a chronology CSV (future dates → due items) or a review CSV (high-risk findings; `all` for every finding), with the source document and quote. No duplicates. |
| POST | `/api/lists/export` | `{ id }` | `.xlsx` (items + audit trail), `.csv` and `.ics` (open items with a due date, all-day events). |
| POST | `/api/lists/rename`, `/api/lists/delete` | `{ id, title }`, `{ id }` | |

### Monitors
Watches on official sources: `eurlex` (new EU acts whose title matches `query`), `ris` (new Austrian federal gazette entries), `rss` (any RSS/Atom feed), `page` (a public page; alerts when its text changes). The first check sets the baseline; alerts are only for items that appear afterwards. Topics filter the items (by the decision model when configured, else by words). A check needs "web" allowed by the data policy, and only the monitor's own query or URL leaves the machine. Due monitors are checked every 15 minutes while the engine runs (`OPENLEX_MONITORS=0` turns that off); new alerts are pushed to the hub as `monitor-alert`.
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/monitors` | `?matterId=` | Monitors with last run and last error. |
| POST | `/api/monitors` | `{ title, matterId, source: { type, query\|url, lang? }, topics?, everyHours?, summarize? }` | Create (at most hourly). |
| POST | `/api/monitors/update`, `/api/monitors/delete` | `{ id, patch }`, `{ id }` | A new source resets the baseline. |
| POST | `/api/monitors/check` | `{ id? }` | Check one now, or every due monitor. |
| GET | `/api/monitors/alerts` | `?matterId=&unread=1` | Alerts, newest first. |
| POST | `/api/monitors/alerts/read`, `/api/monitors/alerts/file` | `{ ids }`, `{ id }` | Mark read; file an alert into its matter folder as a note with its source. |

### Plans
The model proposes a plan for a goal from capabilities OpenLex already has; nothing runs until the lawyer approves. Step kinds: `review`, `chronology`, `grid`, `translate`, `compare`, `research`, `skill`, and `checkpoint` (the run pauses until the lawyer decides). Unusable steps (unknown kind, a document not in the matter, an unknown skill or playbook) are dropped with a note; steps after a checkpoint always wait for it.
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/plans` | `?matterId=` | List plans. |
| GET | `/api/plans/get` | `?id=` | One plan with its steps (`status`: pending, running, waiting, done, failed, skipped). |
| POST | `/api/plans` | `{ goal, matterId, documents? }` | Propose a plan (status `proposed`). |
| POST | `/api/plans/update` | `{ id, steps?, goal? }` | The lawyer's edits, re-validated. Only before running. |
| POST | `/api/plans/approve` | `{ id }` | Approve. |
| POST | `/api/plans/run` | `{ id }` | SSE. Runs or resumes; independent steps run side by side on hosted models, one at a time locally. Ends with `done` (`status`: done, failed, waiting, paused, stopped; `report` path; the `waiting` checkpoint). |
| POST | `/api/plans/decide` | `{ id, stepId, decision: continue\|stop, note? }` | The lawyer's decision at a checkpoint. `stop` skips the rest and writes the report. |

### Skills
A skill is a `SKILL.md` file (frontmatter `name`, `title`, `description`, `triggers`, optional `tools` allow-list and `output`, then instructions). Bundled starters live in `sidecar/skills/`; the firm's own go in the workspace `skills/<name>/SKILL.md` and replace a bundled one with the same name. In `/api/chat`, a message starting with `/<name>` (or `skill: "<name>"` in the body) runs the agent with that skill: a `skill` event comes first. Without one, a `skill_suggestion` event may propose a match (decision model when configured, else keywords; `suggestSkill: false` turns it off).
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/skills` | | All skills (bundled + firm; invalid files listed with `error`). |
| GET | `/api/skills/get` | `?name=` | One skill plus its `SKILL.md` text. |
| GET | `/api/skills/suggest` | `?q=` | Best-matching skill for a request, or `null`. |
| POST | `/api/skills` | `{ content }` | Save a firm skill from `SKILL.md` text (validated). |
| POST | `/api/skills/draft` | `{ request, examples?, name? }` | The model drafts a `SKILL.md` from a plain-language request. Never saved automatically. |
| POST | `/api/skills/delete` | `{ name }` | Delete a firm skill (bundled ones can only be overridden). |
| POST | `/api/workflows/playbooks/draft` | `{ files?, matterId?, title, focus? }` | Review checklist from the firm's precedents; a check's firm `standard` is kept only with a verbatim quote from them. |
| POST | `/api/workflows/playbooks` | `{ name, playbook }` | Save a playbook to the workspace `playbooks/` folder. |

### Law sources and data sources
The law sources OpenLex connects to (RIS Austria, EUR-Lex, German federal law, Slov-Lex, e-Sbírka, Ansvar) and the firm's own databases and subscriptions (see [SOURCES.md](SOURCES.md)).

| Method | Path | Body / query | What it does |
|---|---|---|---|
| GET | `/api/sources/law` | `?matterId=` | The law sources, one entry each: `{ id, label, country, description, licence, licenceUrl, homepage, needsKey, optionalKey, keyHelp, guide, signIn, nightCopy, gateway, testPhase, enabled, hasKey, managedByFirm, state, status }`. `nightCopy` is `true`/`false` for a source that can keep a local copy (RIS Austria), else `null`. `state`: `ready` · `needs_key` · `needs_setup` (needs a free key or a copy on this computer, words in `status`) · `offline` (the data policy keeps the matter offline) · `off` · `manual` (HU, CY, ZA: no automated access; `pages` to open in the browser). Also: `statusDe`, `labelDe`, `descriptionDe`, `keyHelpDe` (German words), `kind` (`law` · `caselaw` · `law+caselaw` · `manual`), `jurisdictions`, `community`, `optIn`, `recommended` (Ansvar: suggested first where it covers the country), `local` (`{ items: [{ part, label, bytes, updated, stale, licence }], parts, jobs }` for a source that can be kept on this computer). `uses` (number): with `?matterId=`, how many lookups this source answered in that matter, counted from the AI record (`law_source` lines that succeeded; checks and failed calls do not count); `null` without a matter. `gateway` (boolean): a third-party service with its own account (Ansvar), as opposed to an official or community source. `jurisdictions` (array of country codes, `EU`, `INT`): what the source covers. Matters have no countries of their own, so none are returned. The answer also has `offline: { on, countries }` (the "Work fully offline" switch). `status` is the line to show as is ("RIS Austria: connected, free", "Ansvar: sign in or paste your key: how to get it"). `guide` is the web address of the source's section in SOURCES.md (show it as "how to get it" when `state` is `needs_key`); `signIn` is true when the source offers a browser sign-in (Ansvar). |
| GET | `/api/sources` | `?matterId=` | `law` (as above) plus the firm's configured sources (type, kind, local/remote, problems) and presets. |
| POST | `/api/sources/law/search` | `{ query, jurisdiction?, kind?, sources?, lang?, date?, matterId? }` | Search law sources under the data policy → `{ results, searched, skipped, notes?, notice? }` (`notes`: `[{ source, note }]`, a plain sentence to show with that source's results, for example "RIS only allows live lookups 20:00–05:00 and on weekends; using your local copy from 2026-10-31"; (`notice`: "Check the official version before relying on it.", whenever there are results; show it with them). Each result: `{ source, sourceLabel, ref, title, citation, url, snippet, date, inForce, jurisdiction, licence, retrieved }`; `skipped` reasons are plain sentences. |
| POST | `/api/sources/law/get` | `{ source, ref, article?, lang?, date?, matterId? }` | One document or section: `{ source, sourceLabel, ref, title, citation, url, text, licence, retrieved, note?, notice }`. |
| POST | `/api/sources/law/download` | `{ name, part?, confirm?, history? }` | Keep a source (or one country of it: `part`) on this computer. Without `confirm`: `{ plan: { label, bytes, size, estimate, from, updated?, stale?, note? } }`, nothing downloaded. With `confirm: true`: starts the download in the background → `{ job }`. |
| GET | `/api/sources/law/download` | `?name=&part=` | `{ job: { state: running · done · failed · cancelled, done, total, message, error? } }`. |
| POST | `/api/sources/law/download/remove` | `{ name, part? }` | Delete that copy from this computer. `/api/sources/law/download/cancel` stops a running one. |
| POST | `/api/sources/law/offline` | `{ on, countries?, confirm?, plan? }` | "Work fully offline": `plan: true` (or `on: true` without `confirm`) → `{ on, countries, downloads: [plan…], total: { size } }`; `on: true, confirm: true` → starts the downloads and turns the switch on; `on: false` → online again (copies stay until removed). |
| POST | `/api/sources/law/nightcopy` | `{ name, on }` | Keep a local copy of a source that allows live look-ups only at certain hours (`ris`): what was asked for during the day is fetched in the allowed hours. |
| POST | `/api/sources/law/signin` | `{ name, open? }` | Start the browser sign-in of a source that offers one (`ansvar`) → `{ source, state: "pending", flow: "device" \| "browser", userCode?, url, pageUrl, expiresAt, opened }`. Show `userCode` and `pageUrl`; the engine opens `url` in the browser unless `open` is false, waits for the sign-in and keeps the tokens in the OS keychain. |
| GET | `/api/sources/law/signin` | `?name=` | Where that sign-in is: `state` `pending` · `done` · `failed` (with `error`, one plain sentence) · `cancelled` · `none`. |
| POST | `/api/sources/law/signin/cancel` | `{ name }` | Stop a sign-in that is waiting. |
| POST | `/api/sources/enable` | `{ name, on }` | Switch a law source on or off (your layer; refused when the firm locks `sources`). |
| POST | `/api/sources/search` | `{ query, kind?, jurisdiction?, sources?, matterId? }` | Search the firm's allowed sources in parallel → `{ results, searched, skipped }`. |
| POST | `/api/sources/test` | `{ name, query? }` | One quick query (a law source or a firm source). |
| POST | `/api/sources/add`, `/api/sources/remove` | `{ name, source? }`, `{ name }` | Add a preset or definition to your layer; remove it. |
| POST | `/api/sources/key` | `{ name, key }` | Store the source's key in the OS keychain (`null` removes it). Works for law sources too (`ansvar`, `esbirka`). |

### Review grid
Rows are documents, columns are questions, and every cell is an answer with a verbatim quote from its document.
| Method | Path | Body / query | What |
|---|---|---|---|
| GET | `/api/grids` | `?matterId=` | List grids. |
| POST | `/api/grids` | `{ matterId, title, columns, documents? }` | Create. Without `documents`, the matter's folders are used. A column is `{ label, prompt, type: text\|yesno\|choice\|date\|number, options?, dependsOn?: [columnId], reference?: file }`. |
| GET | `/api/grids/view` | `?id=` | Rows with cells in column order. A cell is `{ value, quote, location, status, locked? }`; status is `ok`, `unverified` (quote not in the document), `invalid` (doesn't fit the type), `not_found`, `edited` or `error`. |
| POST | `/api/grids/run` | `{ id, documents?, columns?, force? }` | SSE. Fills missing, failed and stale cells (a dependent column is stale when its input changed); `force` recomputes every unlocked cell. Events: `progress` (`step: cell` with the new value, `step: document`), `done` with stats. |
| POST | `/api/grids/cell` | `{ id, document, column, value?, locked? }` | The lawyer's own value (locks the cell), or lock/unlock. |
| POST | `/api/grids/update` | `{ id, patch: { title?, columns?, documents? } }` | Change columns or rows; cells of removed ones are dropped. |
| POST | `/api/grids/export` | `{ id }` | Writes `.xlsx` (grid + sources sheet) and `.csv` to the matter's workspace folder. |
| POST | `/api/grids/delete` | `{ id }` | Delete the grid (documents are not touched). |

### Decision models (Jev / Kev compatible)
Any endpoint that speaks the System One API (`POST {url}/v1/systemone`): a local Kev server, your own decision model, or Jev. It returns typed answers with calibrated probabilities instead of text. An endpoint on this machine or the local network counts as local; anything else needs `decide` on the matter's allow-list (and an approved region when the policy has regions).
| Method | Path | Body | What |
|---|---|---|---|
| GET/POST | `/api/decide/config` | `{ url, model?, region? }` or `{ clear: true }` | Configure the endpoint. Remote endpoints must use https. GET also reports `hasKey`; unauthenticated reads answer it from the environment/cache only (no keychain helper is spawned), pane/hub-token reads may consult the store. |
| POST | `/api/decide/key` | `{ key }` | Optional bearer key, stored in the OS keychain. |
| POST | `/api/decide` | `{ state, questions, matterId? }` | `questions: { id: { type: noul\|choice\|score, instructions, criteria } }`. Returns `answers` as the endpoint sent them, plus `summary: { id: { answer, p, confidence } }`. |
| POST | `/api/decide/test` | | One tiny call, still subject to the policy. |

### Agents, Panel, the judge

- `GET /api/agents[?lang=de]` → `{ agents, templates, groups, depths, where: { locked, firm } }` — profiles with the source groups they use; templates for the form.
- `POST /api/agents/save` `{ agent: { name?, title, description, instructions, groups | tools, model?, depth }, scope?: 'user'|'firm', rename? }` · `POST /api/agents/delete` `{ name, scope? }` · `POST /api/agents/propose` `{ sessionId, matterId? }` → `{ proposal }` (nothing saved).
- `POST /api/panel/estimate` `{ mode: parallel|debate|review, agents: [{ name, side?, label? }], rounds?, moderator?, matterId? }` → `{ estimate: { calls, cloudCalls, eur, agents[], needsConfirm, overCap, capReached, notes, text } }`.
- `POST /api/panel/run` (SSE) — the same body plus `question`, `confirmed: true` (required when `needsConfirm`), `sessionId?`, `attachments?`, `interactive?`. Events: `panel_estimate`, `panel_start`, `panel_note`, `panel_round`, `panel_lane` `{ lane, status: working|speaking|done|failed|stopped, plain }`, `panel_text`, `panel_turn`, `model` (with `lane`), `law`, `panel_summary`, `panel_result`, `text` (Markdown), `done`.
- `GET /api/panel?id=` · `GET /api/panels[?matterId=]` · `POST /api/panel/export` `{ id, format: docx|pdf|md }`.
- `GET /api/config/judge` → `{ enabled, locked, origin }` · `POST /api/config/judge` `{ enabled }` (403 when the firm locked it). `/api/chat` streams `judge` `{ ran, ok?, reason?: off|no-sources, notes? }`.

### Connectors (MCP) and web
| Method | Path | Body | What |
|---|---|---|---|
| GET | `/api/mcp` | | Configured MCP servers and their tools. |
| POST | `/api/mcp/servers` | `{ name, config }` | Add or update a server: `{ command, args }` (stdio) or `{ url, remote: true }`. |
| POST | `/api/mcp/servers/remove` | `{ name }` | Remove a server. |
| POST | `/api/web/login` | `{ url }` | Opens a visible browser for the lawyer to sign in. The session is kept and the password never is. |

### Hub (app ↔ Word, needs the hub token)
| Method | Path | What |
|---|---|---|
| GET | `/api/hub/info` | Who is connected. |
| GET | `/api/hub/events?from=myapp` | SSE stream of hub events: `insert-text`, `open-in-app`, `provider-changed` (also after a key is saved), `policy-changed`, `matter-changed`, `permissions-changed`. Events name the front end that caused them (`from`: `word`, `tui`, `cli`, or the `X-OpenLex-Client` header), so a change made in the terminal reaches Word and the other way round. |
| POST | `/api/hub/events` | `{ type, data }`. Publish an event, for example `{ "type": "insert-text", "data": { "text": "…" } }` puts text at the cursor in Word. |

### Workspace and packs
`GET /api/workspace`, `POST /api/workspace/reveal`, `POST /api/config/workspace`, `GET /api/packs`, `POST /api/packs/ingest`, `POST /api/packs/delete`, `GET /api/jurisdictions`, and `POST /api/download/{model,pack}` manage the local workspace folder, law packs and model downloads.

## MCP server

`sidecar/src/mcp/server.js` exposes OpenLex law search to MCP clients (Claude, Cursor, opencode …) over stdio. The firm library is exposed only when `~/.lexvault/mcp-expose.json` contains `{ "firmLibrary": true }`. See the README.

## Environment

Every `LEXVAULT_*` variable can also be given as `OPENLEX_*`, for example `OPENLEX_DATA_DIR`. The old names keep working.

| Variable | Effect |
|---|---|
| `LEXVAULT_DATA_DIR` | Data folder (default `~/.lexvault`). |
| `OPENLEX_WORKSPACE` | Default workspace folder (default `~/LexVault`). The Settings choice still wins. |
| `OPENLEX_PERMISSION_TIMEOUT_MS` | How long a permission request waits for the lawyer before it counts as "no" (default 300000, 5 minutes). |
| `LEXVAULT_SIDECAR_PORT` | Port (default 18001). |
| `OPENLEX_KEY_<PROVIDER>` | API key override, for example `OPENLEX_KEY_ANTHROPIC`. |
| `OPENLEX_TRUSTED_ORIGINS` | Extra allowed `Origin`s, comma-separated. |
| `OPENLEX_OCR=0` / `OPENLEX_OCR_LANGS` | Turns OCR off, or sets the OCR languages. |
| `LEXVAULT_KEEPALIVE=1` | Keeps the engine running when Word and Outlook are closed. |
| `OPENLEX_ALLOW_INSECURE_TLS=1` (alias `LEXVAULT_ALLOW_INSECURE_TLS=1`) | **Development only — never production.** Disables TLS certificate verification for OpenLex's own HTTPS clients (license, model/pack downloads, updates), e.g. against a self-signed local license server. Certificate verification is on by default and stays on even if the generic `NODE_TLS_REJECT_UNAUTHORIZED=0` is set; only this explicit OpenLex-specific switch turns it off (with a warning in the log). |
| `OPENLEX_UPDATE_PUBLIC_KEY_PEM` (alias `LEXVAULT_UPDATE_PUBLIC_KEY_PEM`; `LEXVAULT_*` wins when both are set) | Ed25519 public key (PEM) for verifying signed plugin-update manifests. When a manifest carries a `signature`, it must verify against this key or the update is refused; with no key configured a signed manifest is refused as unverifiable, and an unsigned manifest still proceeds with a warning (transitional — the server does not sign yet). |
