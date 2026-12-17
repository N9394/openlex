# Token benchmark

Offline benchmark: runs analyse / review / draft / investigate / judge /
panel (plus the Word clause-review loop and a JSON-repair probe) against a
fake model on fixed synthetic documents and records prompt/completion
tokens per stage and per model profile (small local / frontier / compact).

```bash
node run.js                                  # all profiles, table + JSON
node run.js --profile frontier               # one profile
node run.js --out results/x.json --keep      # keep worker data dirs
```

No keys or network beyond 127.0.0.1. Output: printed table,
`results/latest.json`, and `results/latest-waste.md` (generated, git-ignored).
Tokens are the engine estimator `ceil(chars/4)` over exact fake-model bytes;
every HTTP hit counts. Token counts only — no quality claims.

See `docs/TOKENS.md` for the before/after table, the waste findings, and
how to interpret the numbers.

## Regression gate (CI)

`scripts/check-token-baseline.mjs` runs this bench and compares
per-profile/per-stage prompt tokens against the pinned
`baseline.json` (fail if any stage grows >10%, or stages appear/disappear).
CI runs it as the `token-bench` job. After an intentional prompt change:

```bash
node scripts/check-token-baseline.mjs --update   # re-pin baseline.json
```
