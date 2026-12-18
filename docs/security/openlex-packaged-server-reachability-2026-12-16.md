# Packaged desktop/server dependency reachability

Date: 2026-12-16
Pinned to: `origin/main` @ `e0f33bf0f678ab705d83a2a88c3a904cd7a80413`
Tool: `node scripts/openlex-packaged-reachability.mjs` (no new dependencies)

## What was measured

The desktop app ships `desktop/server/dist` with `desktop/server-fixes/*` copied over it by
`stage-legacy-server.js` (`fixMap`). The census rebuilds that packaged tree in a temp dir,
walks static `require()` from `dist/server.js`, and classifies every entry in
`desktop/server/package.json` `dependencies`.

- Reachable files: 75
- `server-fixes` overrides applied: 35
- External packages required by reachable code: 19
- Direct dependencies: 34 -> **REACHABLE 19, DEAD 15** (computed load sites: 0)
- Undeclared packages required by the tree: 0

## Reachable (19)

`@prisma/client`, `bcrypt`, `bcryptjs`, `bottleneck`, `cookie-parser`, `cors`, `docx`,
`dotenv`, `express`, `express-rate-limit`, `helmet`, `jsonwebtoken`, `mammoth`, `morgan`,
`multer`, `pdf-parse`, `pdfkit`, `undici`, `zod`.

`docx` is reachable **only** through `server-fixes` overrides (`ma_route.js`,
`research_route.js`, `workshop_route.js`). A check of `dist/` alone would wrongly call it dead.

## Not reachable from the packaged entrypoint (15)

`@types/diff-match-patch`, `cheerio`, `diff-match-patch`, `nodemailer`, `passport`,
`passport-google-oauth20`, `passport-saml`, `puppeteer-core`, `qrcode`, `speakeasy`,
`sql.js`, `stripe`, `swagger-jsdoc`, `swagger-ui-express`, `tesseract.js`.

Three of these are required only by modules that are themselves unreachable:

- `cheerio` -> `dist/services/crawler/parsers/{bailii,generic,ris}.js`
- `sql.js` -> `dist/services/rag/directoryValidator.js`
- `swagger-jsdoc`, `swagger-ui-express` -> `dist/config/swagger.js`

The rest have no static require anywhere in the packaged tree.

## Limits

- "DEAD" means unreachable from the packaged `dist/server.js`, not proven unused by every
  entrypoint. Standalone scripts under `dist/scripts/` or orphaned modules may still use them;
  removal needs a per-package check of all entrypoints.
- The walk is regex-based; a `require()` in a comment or string can over-count reachability,
  which is conservative for removals.
- No computed load sites were found, so every non-static dependency is DEAD rather than
  UNVERIFIED.
- Three relative requires do not resolve in the staged tree: `researchChatService.js` ->
  `./routeAnalytics`, and `server.js` -> `../../electron/sidecars/pack_ingest` (twice). They
  are recorded, not fixed, here.

## Next

Per-package removal candidates, with a check of `dist/scripts/` and any other entrypoint:
`puppeteer-core`, `passport-saml`, `passport-google-oauth20`, `passport`, `nodemailer`,
`stripe`, `qrcode`, `speakeasy`, `tesseract.js`, `diff-match-patch`, `@types/diff-match-patch`.
`cheerio`/`sql.js`/swagger need the orphaned modules deleted first. No dependency was removed
by this census.
