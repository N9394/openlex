'use strict'
/**
 * ENGINE_PATHS allowlist <-> sidecar server route drift regression test.
 *
 * Pins the allowed/denied classification of every server family in the
 * 2026-12-16 item-225 route census cross-mapped against engine-paths.js
 * (research/openlex-engine-allowlist-server-drift-census-2026-12-16.md,
 * item 151 candidate D1). ipc-boundary.test.js already pins near-miss /
 * traversal rejection; this file pins *family completeness*: if the
 * allowlist is widened so a previously denied sensitive route becomes
 * reachable, or narrowed so an intended route is dropped, this fails.
 *
 * To change exposure intentionally: update engine-paths.js AND the tables
 * below in the same commit, so the drift is reviewed, not silent.
 *
 *   node --test desktop/electron/test/engine-allowlist-drift.test.js
 */
const test = require('node:test')
const assert = require('node:assert')

const { isAllowedEnginePath } = require('../main/engine-paths')

// ── Allowed families (census A): renderer-legitimate, allowlisted by design.
// A path here that stops being allowed fails the test (narrowing drift).
const ALLOWED = {
  status: ['/api/status'],
  providers: ['/api/providers', '/api/providers/key', '/api/providers/test', '/api/providers/notice', '/api/providers/retention'],
  local: ['/api/local/detect', '/api/local/pull', '/api/local/models', '/api/local/use', '/api/local/remove'],
  spend: ['/api/spend', '/api/spend/cap'],
  policy: ['/api/policy'],
  matters: ['/api/matters', '/api/matters/update', '/api/matters/bind', '/api/matters/policy'],
  library: ['/api/library', '/api/library/folders', '/api/library/folders/remove', '/api/library/sync'],
  mcp: ['/api/mcp', '/api/mcp/servers', '/api/mcp/servers/remove', '/api/mcp/reconnect'],
  workflows: ['/api/workflows/playbooks', '/api/workflows/playbooks/draft', '/api/workflows/run', '/api/workflows/documents'],
  skills: ['/api/skills', '/api/skills/get', '/api/skills/suggest', '/api/skills/draft', '/api/skills/delete'],
  plans: ['/api/plans', '/api/plans/get', '/api/plans/update', '/api/plans/approve', '/api/plans/decide', '/api/plans/run'],
  lists: ['/api/lists', '/api/lists/get', '/api/lists/sources', '/api/lists/rename', '/api/lists/delete', '/api/lists/items', '/api/lists/items/update', '/api/lists/items/delete', '/api/lists/seed', '/api/lists/export'],
  monitors: ['/api/monitors', '/api/monitors/alerts', '/api/monitors/update', '/api/monitors/delete', '/api/monitors/check', '/api/monitors/alerts/read', '/api/monitors/alerts/file'],
  agents: ['/api/agents'],
  commands: ['/api/commands'],
  record: ['/api/record', '/api/record/export', '/api/record/verify'],
  'folder/save': ['/api/folder/save'],
  chat: ['/api/chat'],
  sessions: ['/api/sessions', '/api/session', '/api/session/clear'],
  permissions: ['/api/permissions', '/api/permissions/answer', '/api/permissions/rules'],
  'law/section': ['/api/law/section'],
  activity: ['/api/activity'],
  'sources/law': ['/api/sources/law'],
  'sources/(enable|key)': ['/api/sources/enable', '/api/sources/key'],
  clauses: ['/api/clauses'],
  grids: ['/api/grids', '/api/grids/view', '/api/grids/update', '/api/grids/cell', '/api/grids/delete', '/api/grids/export', '/api/grids/run'],
  decide: ['/api/decide', '/api/decide/config', '/api/decide/key', '/api/decide/test'],
  'web/login': ['/api/web/login'],
  'document/(read|attachment)': ['/api/document/read', '/api/document/attachment'],
  analyse: ['/api/analyse'],
  'analysis(/export)': ['/api/analysis', '/api/analysis/export'],
  'config/(local-memory|agent)': ['/api/config/local-memory', '/api/config/agent'],
  batch: ['/api/batch', '/api/batch/estimate', '/api/batch/start', '/api/batch/stop', '/api/batch/resume', '/api/batches'],
  'workspace/reveal': ['/api/workspace/reveal'],
  saved: ['/api/saved', '/api/saved/item', '/api/saved/update', '/api/saved/delete', '/api/saved/export'],
  'investigation(/export)': ['/api/investigation', '/api/investigation/export'],
  'investigate/presets': ['/api/investigate/presets'],
  'diligence(/export)': ['/api/diligence', '/api/diligence/export'],
  drafts: ['/api/drafts'],
  draft: ['/api/draft', '/api/draft/variables', '/api/draft/fill', '/api/draft/revise', '/api/draft/suggest', '/api/draft/check', '/api/draft/edit', '/api/draft/restore', '/api/draft/export'],
  find: ['/api/find'],
}

// ── Denied families (census B): server routes deliberately NOT reachable
// from the renderer via engine IPC. Widening the allowlist to admit any of
// these must be a deliberate, reviewed edit (update this table too).
// sensitivity: HIGH = secret/config/policy/write/exec/download/auth;
// MED = bounded read/export; LOW = read-only status.
const DENIED = {
  'hub/*': ['/api/hub/info', '/api/hub/events', '/api/hub/ack'],
  'config/token': ['/api/config/token'],
  'config/judge': ['/api/config/judge'],
  'config/workspace': ['/api/config/workspace'],
  'harness/*': ['/api/harness', '/api/harness/config'],
  'redaction/*': ['/api/redaction', '/api/redaction/check', '/api/redaction/settings'],
  'document/{map,section,analyze}': ['/api/document/map', '/api/document/section', '/api/document/analyze'],
  'panel/*': ['/api/panel', '/api/panels'],
  'download/{model,pack}': ['/api/download/model', '/api/download/pack'],
  'update/*': ['/api/update/check', '/api/update/apply'],
  'packs/license/jurisdictions': ['/api/packs', '/api/license/status', '/api/jurisdictions'],
  'mail/file': ['/api/mail/file'],
  'review/export': ['/api/review/export'],
  'calendar/config': ['/api/calendar/config'],
  'workspace/open-ics': ['/api/workspace/open-ics'],
  'decide/{gowa,tasks}': ['/api/decide/gowa', '/api/decide/tasks'],
  'matters/{overview,recall}': ['/api/matters/overview', '/api/matters/recall', '/api/matters/overview/export'],
  'workspace/folder (reads)': ['/api/workspace', '/api/folder'],
  'health/features/models/prompts/setup': ['/api/health', '/api/features', '/api/models', '/api/prompts', '/api/setup/status'],
}

// sources management surface: only sources/law + sources/(enable|key) are
// allowed; the paired list/add/remove/search/test stays denied (census C2
// asymmetry, pinned as-is). Forging this widened set is drift too.
const DENIED_SOURCES_MANAGE = [
  '/api/sources', '/api/sources/add', '/api/sources/remove', '/api/sources/search', '/api/sources/test',
]

test('every allowlisted server family stays allowed (narrowing drift guard)', () => {
  const failures = []
  for (const [family, paths] of Object.entries(ALLOWED)) {
    for (const p of paths) {
      if (!isAllowedEnginePath(p)) failures.push(`${family}: ${p}`)
    }
  }
  assert.deepStrictEqual(failures, [], `allowlist narrowed:\n${failures.join('\n')}`)
})

test('no denied sensitive server family becomes reachable (widening drift guard)', () => {
  const failures = []
  for (const [family, paths] of Object.entries(DENIED)) {
    for (const p of paths) {
      if (isAllowedEnginePath(p)) failures.push(`${family}: ${p}`)
    }
  }
  assert.deepStrictEqual(failures, [], `allowlist widened to a denied family (intentional? update engine-paths.js AND this table):\n${failures.join('\n')}`)
})

test('sources management surface stays denied (asymmetric by design)', () => {
  for (const p of DENIED_SOURCES_MANAGE) {
    assert.ok(!isAllowedEnginePath(p), `expected deny: ${p}`)
  }
})

test('base-token families do not admit arbitrary subpaths (anchoring guard)', () => {
  // agents/record/decide/batch are anchored to $-terminated forms; deeper
  // arbitrary subpaths must stay denied even though the base is allowed.
  for (const p of ['/api/agents/foo', '/api/record/foo', '/api/batch/foo', '/api/decide/foo', '/api/matters/foo', '/api/providers/foo']) {
    assert.ok(!isAllowedEnginePath(p), `expected deny: ${p}`)
  }
})

test('query strings do not widen or narrow the classification', () => {
  for (const p of ['/api/status?backend=x', '/api/providers/key?probe=1', '/api/decide/config?x=1']) {
    assert.ok(isAllowedEnginePath(p), `expected allow with query: ${p}`)
  }
  for (const p of ['/api/config/token?x=1', '/api/hub/info?x=1', '/api/decide/gowa?x=1']) {
    assert.ok(!isAllowedEnginePath(p), `expected deny with query: ${p}`)
  }
})
