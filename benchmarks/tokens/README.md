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

## Regression gate

```bash
node ../../scripts/check-token-baseline.mjs          # PASS/FAIL vs pinned baseline
node ../../scripts/check-token-baseline.mjs --threshold 5   # allow +5% per stage/total (default)
```

Compares per-profile per-stage `promptTokens` to `baseline.json` (pinned
at commit `312fe77`, all 3 profiles, 8 stages each). Exit 1 if any stage or
profile total exceeds baseline by more than the threshold. Re-pin the
baseline only by running the benchmark on the new commit and committing
the refreshed `baseline.json` in the same PR as the prompt change.
