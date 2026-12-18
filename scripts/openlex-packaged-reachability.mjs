#!/usr/bin/env node
/**
 * Which direct dependencies of desktop/server are actually reachable from the
 * server the desktop app packages?
 *
 *   node scripts/openlex-packaged-reachability.mjs
 *   node scripts/openlex-packaged-reachability.mjs --json
 *
 * The packaged tree is not just desktop/server/dist: stage-legacy-server.js
 * copies desktop/server-fixes/* over dist paths (fixMap) before the app ships
 * it. This script rebuilds that tree in a temp dir, walks static require() from
 * dist/server.js, and classifies every `dependencies` entry of
 * desktop/server/package.json:
 *
 *   REACHABLE     required statically by reachable code
 *   DYNAMIC-ONLY  not static, but its name appears in reachable code (a
 *                 computed require could load it)
 *   UNVERIFIED    not static, not named, and reachable code has an unresolved
 *                 dynamic require/import that could load anything
 *   DEAD          not static, not named, and no unresolved dynamic load site
 *
 * It also lists packages required by the tree that are NOT direct deps
 * (undeclared/phantom dependencies) and relative requires that did not resolve.
 *
 * No dependency is removed; this is a census. Regex-based static analysis can
 * over-count a require() in a comment or string, which is conservative for
 * removal decisions.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { builtinModules } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = path.join(ROOT, 'desktop', 'server')
const FIXES = path.join(ROOT, 'desktop', 'server-fixes')
const STAGE = path.join(ROOT, 'desktop', 'electron', 'scripts', 'stage-legacy-server.js')
const JSON_OUT = process.argv.includes('--json')
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, '')]))

function die(msg) {
  console.error(`openlex-packaged-reachability: ${msg}`)
  process.exit(1)
}
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')

/** fixMap from stage-legacy-server.js, so this census follows the real staging. */
function readFixMap() {
  const src = fs.readFileSync(STAGE, 'utf8')
  const at = src.indexOf('const fixMap = {')
  if (at < 0) die('fixMap not found in stage-legacy-server.js')
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) {
      return vm.runInNewContext(`(${src.slice(open, i + 1)})`)
    }
  }
  die('unterminated fixMap in stage-legacy-server.js')
}

function mainSha() {
  try {
    return execFileSync('git', ['rev-parse', 'origin/main'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

const pkgOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0])

/** Resolve a relative require the way Node does for this tree (no package "exports" involved). */
function resolveRelative(from, spec) {
  const base = path.resolve(path.dirname(from), spec)
  for (const c of [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.json`, `${base}.node`, path.join(base, 'index.js'), path.join(base, 'index.json')]) {
    try {
      if (fs.statSync(c).isFile()) return c
    } catch { /* try the next form */ }
  }
  return null
}

function buildPackagedTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-reach-'))
  fs.cpSync(path.join(SERVER, 'dist'), path.join(tmp, 'dist'), { recursive: true })
  const fixMap = readFixMap()
  const applied = []
  for (const [src, dst] of Object.entries(fixMap)) {
    const s = path.join(FIXES, src)
    if (!fs.existsSync(s)) continue
    const d = path.join(tmp, dst)
    fs.mkdirSync(path.dirname(d), { recursive: true })
    fs.copyFileSync(s, d)
    applied.push({ from: `desktop/server-fixes/${src}`, to: `dist/${dst.replace(/^dist\//, '')}` })
  }
  if (!fs.existsSync(path.join(tmp, 'dist', 'server.js'))) die('packaged tree has no dist/server.js')
  return { tmp, applied }
}

function walkTree(entry, base) {
  const visited = new Set()
  const externals = new Map() // package -> Set(packaged-relative files)
  const dynamicSites = []
  const unresolved = []
  const pkgRel = (f) => `dist/${path.relative(base, f).split(path.sep).join('/')}`

  function walk(file) {
    if (visited.has(file)) return
    visited.add(file)
    if (!/\.(?:js|cjs|mjs)$/.test(file)) return
    const src = fs.readFileSync(file, 'utf8')
    const staticRe = /require\(\s*(['"])([^'"]+)\1\s*\)/g
    let m
    while ((m = staticRe.exec(src))) {
      const spec = m[2]
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const next = resolveRelative(file, spec)
        if (next) walk(next)
        else unresolved.push({ file: pkgRel(file), spec })
      } else if (!BUILTINS.has(spec.replace(/^node:/, '')) && !spec.startsWith('node:')) {
        const pkg = pkgOf(spec)
        if (!externals.has(pkg)) externals.set(pkg, new Set())
        externals.get(pkg).add(pkgRel(file))
      }
    }
    // Computed loads: require(x), require(`...${x}`), import(x).
    const dynRe = /\b(require|import)\(\s*(?!['"])/g
    while ((m = dynRe.exec(src))) {
      const line = src.slice(0, m.index).split('\n').length
      const snippet = src.slice(m.index, src.indexOf('\n', m.index) < 0 ? src.length : src.indexOf('\n', m.index)).trim().slice(0, 160)
      dynamicSites.push({ abs: file, file: pkgRel(file), line, snippet })
    }
  }
  walk(entry)
  return { visited: [...visited], externals, dynamicSites, unresolved }
}

/** Static bare requires from every file in the packaged tree, reachable or not. */
function allStaticRequires(base) {
  const found = new Map()
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (!/\.(?:js|cjs|mjs)$/.test(e.name)) continue
      const src = fs.readFileSync(p, 'utf8')
      const re = /require\(\s*(['"])([^'"]+)\1\s*\)/g
      let m
      while ((m = re.exec(src))) {
        if (m[2].startsWith('.') || m[2].startsWith('/') || BUILTINS.has(m[2].replace(/^node:/, ''))) continue
        const pkg = pkgOf(m[2])
        if (!found.has(pkg)) found.set(pkg, new Set())
        found.get(pkg).add(`dist/${path.relative(base, p).split(path.sep).join('/')}`)
      }
    }
  }
  walk(base)
  return found
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8'))
  const direct = Object.keys(pkg.dependencies || {}).sort()
  const { tmp, applied } = buildPackagedTree()
  try {
    const base = path.join(tmp, 'dist')
    const tree = walkTree(path.join(base, 'server.js'), base)
    const allRequires = allStaticRequires(base)
    const hasDynamic = tree.dynamicSites.length > 0
    const rows = direct.map((name) => {
      const requiredBy = [...(tree.externals.get(name) || [])].sort()
      if (requiredBy.length) return { name, verdict: 'REACHABLE', requiredBy, evidence: `${requiredBy.length} requiring file(s)` }
      const namedAtDynamic = tree.dynamicSites.find((d) => fs.readFileSync(d.abs, 'utf8').includes(name))
      if (namedAtDynamic) {
        return { name, verdict: 'DYNAMIC-ONLY', requiredBy: [], evidence: `named in ${namedAtDynamic.file} (computed load)` }
      }
      if (hasDynamic) return { name, verdict: 'UNVERIFIED', requiredBy: [], evidence: `${tree.dynamicSites.length} computed load site(s), none naming it` }
      const orphaned = [...(allRequires.get(name) || [])].sort()
      if (orphaned.length) return { name, verdict: 'DEAD', requiredBy: [], evidence: `only unreachable modules require it: ${orphaned.join(', ')}` }
      return { name, verdict: 'DEAD', requiredBy: [], evidence: 'no static, named or computed load' }
    })
    const counts = rows.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {})
    const directSet = new Set(direct)
    const undeclared = [...tree.externals.keys()].filter((p) => !directSet.has(p)).sort()
      .map((name) => ({ name, requiredBy: [...tree.externals.get(name)].sort() }))
    const out = {
      mainSha: mainSha(),
      packaged: {
        reachableFiles: tree.visited.length,
        fixMapOverridesApplied: applied.length,
        externalPackages: tree.externals.size,
        dynamicLoadSites: tree.dynamicSites.length,
        unresolvedRelativeRequires: tree.unresolved,
      },
      directDependencies: { total: direct.length, counts },
      rows,
      undeclared,
      dynamicSites: tree.dynamicSites.map(({ abs, ...d }) => d),
      fixMapOverrides: applied,
    }
    if (JSON_OUT) {
      console.log(JSON.stringify(out, null, 2))
      return
    }
    console.log(`# Packaged desktop/server dependency reachability\n`)
    console.log(`- origin/main: \`${out.mainSha}\``)
    console.log(`- packaged tree: ${out.packaged.reachableFiles} reachable files, ${out.packaged.fixMapOverridesApplied} server-fixes override(s), ${out.packaged.externalPackages} external package(s)`)
    console.log(`- direct dependencies: ${out.directDependencies.total} — ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`)
    console.log(`- computed load sites: ${out.packaged.dynamicLoadSites}; unresolved relative requires: ${tree.unresolved.length}`)
    console.log('\n| dependency | verdict | requiring files | evidence |')
    console.log('| --- | --- | --- | --- |')
    for (const r of rows.sort((a, b) => a.verdict.localeCompare(b.verdict) || a.name.localeCompare(b.name))) {
      console.log(`| ${r.name} | ${r.verdict} | ${r.requiredBy.length ? r.requiredBy.join('<br>') : '—'} | ${r.evidence} |`)
    }
    console.log(`\n## Undeclared packages required by the tree (${undeclared.length})\n`)
    for (const u of undeclared) console.log(`- ${u.name} (${u.requiredBy.join(', ')})`)
    if (tree.dynamicSites.length) {
      console.log(`\n## Computed load sites (${tree.dynamicSites.length})\n`)
      for (const d of tree.dynamicSites) console.log(`- ${d.file}:${d.line} \`${d.snippet}\``)
    }
    if (tree.unresolved.length) {
      console.log(`\n## Unresolved relative requires (${tree.unresolved.length})\n`)
      for (const u of tree.unresolved) console.log(`- ${u.file}: ${u.spec}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

main()
