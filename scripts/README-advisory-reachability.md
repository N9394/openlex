# Advisory reachability census

`openlex_advisory_reachability.py` classifies every `npm audit` advisory of
`desktop/server` as REACHABLE, LITERAL-REQUIRE-NOT-IN-ENTRY-GRAPH or
UNREACHABLE from the packaged server entrypoint. It expands the static
`require()` graph through `package-lock.json` and reads the
`desktop/server-fixes/` overrides exactly as the packaged build stages them
(`desktop/electron/scripts/stage-legacy-server.js`). Read-only: no installs,
no lockfile edits.

```sh
python3 scripts/openlex_advisory_reachability.py --json /tmp/reachability.json
python3 scripts/openlex_advisory_reachability.py --no-server-fixes   # un-staged dist tree
```

Requires Python 3.10+ and `npm`. Output: a Markdown table (package, severity,
direct, classification, require-chain evidence) plus counts per severity and
class, entry-closure size, unresolved specifiers and dynamic-require sites.
