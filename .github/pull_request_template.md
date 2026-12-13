## What and why

<!-- Plain-language summary for reviewers. Link the issue if there is one. -->

## Tests run

<!-- Paste the commands and results. Tests are offline; use fake models/data only. -->

- [ ] `cd sidecar && npm ci && node --test test/*.test.js` — result:
- [ ] `node --test desktop/electron/test/*.test.js` — result:
- [ ] Other (client tests, package checks): result:

## Guardrails

- [ ] No real client data, no API keys/secrets, no production endpoints in code, tests or fixtures.
- [ ] No new runtime dependency (or: justified in the description above — needs owner approval).
- [ ] Data-policy impact is stated: this change does / does not send client data anywhere new.
- [ ] Behaviour changes have a test (bug fixes: a test that failed before).
- [ ] CHANGELOG "Unreleased" entry added if user-noticeable.
- [ ] Commits are DCO sign-off (`git commit -s`).

## Security impact

<!-- Anything an IT/security reviewer should look at first: listeners, permissions,
     IPC, file paths, update/install verification, prompt-injection handling. -->
