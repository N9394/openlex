"""Classify every npm advisory in a packaged server tree by runtime reachability.

The headline `npm audit` count mixes packages that run in production with
packages only pulled in by dead code or build tooling. This census walks the
static `require()` graph from the packaged entrypoint, expands each required
package through the lockfile dependency graph, and labels every vulnerable
package REACHABLE, LITERAL-REQUIRE-NOT-IN-ENTRY-GRAPH or UNREACHABLE with the
require chain as evidence. Read-only: it never edits the target tree.

The packaged build stages `desktop/server-fixes/` over `desktop/server/dist/`
(see `desktop/electron/scripts/stage-legacy-server.js`), so by default the walk
reads the overrides in place of their dist targets. Usage, from the repo root:

    python3 scripts/openlex_advisory_reachability.py --json /tmp/reachability.json

Pass --no-server-fixes to reproduce the un-staged dist tree.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import deque
from pathlib import Path
from typing import Any

NODE_BUILTINS = frozenset(
    {
        "assert",
        "buffer",
        "child_process",
        "cluster",
        "crypto",
        "dgram",
        "dns",
        "events",
        "fs",
        "fs/promises",
        "http",
        "http2",
        "https",
        "module",
        "net",
        "os",
        "path",
        "perf_hooks",
        "querystring",
        "readline",
        "stream",
        "string_decoder",
        "timers",
        "tls",
        "tty",
        "url",
        "util",
        "v8",
        "vm",
        "worker_threads",
        "zlib",
    }
)

REQUIRE_RE = re.compile(r"""require\s*\(\s*(['"])([^'"]+)\1\s*\)""")
DYNAMIC_REQUIRE_RE = re.compile(r"""require\s*\(\s*(?!['"])""")


def package_name(specifier: str) -> str:
    """Return the npm package name for a module specifier (scope-aware)."""
    parts = specifier.split("/")
    if specifier.startswith("@") and len(parts) >= 2:
        return "/".join(parts[:2])
    return parts[0]


def run_audit(server_dir: Path) -> dict[str, Any]:
    """Run `npm audit --omit=dev --package-lock-only --json` and parse its report."""
    proc = subprocess.run(
        ["npm", "audit", "--omit=dev", "--package-lock-only", "--json"],
        cwd=server_dir,
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    # npm exits 1 when advisories exist; the JSON report is still on stdout.
    if not proc.stdout.strip():
        raise RuntimeError(f"npm audit produced no JSON: {proc.stderr[:500]}")
    report: dict[str, Any] = json.loads(proc.stdout)
    return report


def load_lockfile(server_dir: Path) -> dict[str, Any]:
    """Load desktop/server/package-lock.json."""
    with (server_dir / "package-lock.json").open(encoding="utf-8") as handle:
        lock: dict[str, Any] = json.load(handle)
    return lock


def resolve_dependency(packages: dict[str, Any], from_path: str, name: str) -> str | None:
    """Resolve a dependency name from a lockfile package path using npm's lookup order."""
    base = from_path
    while True:
        candidate = f"{base}/node_modules/{name}" if base else f"node_modules/{name}"
        if candidate in packages:
            return candidate
        if not base:
            return None
        idx = base.rfind("/node_modules/")
        base = base[:idx] if idx >= 0 else ""


def resolve_relative(dist_dir: Path, from_file: Path, specifier: str) -> Path | None:
    """Resolve a relative require to an existing file inside dist/, or None."""
    target = (from_file.parent / specifier).resolve()
    try:
        target.relative_to(dist_dir.resolve())
    except ValueError:
        return None
    candidates = [target, target.with_suffix(".js"), target / "index.js"]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def load_fix_map(stage_script: Path) -> dict[str, str]:
    """Parse the fixMap of the staging script: dist target -> server-fixes file name."""
    text = stage_script.read_text(encoding="utf-8", errors="replace")
    try:
        start = text.index("const fixMap = {")
        end = text.index("}", start)
    except ValueError:
        return {}
    block = text[start:end]
    return {
        target.removeprefix("dist/"): name
        for name, target in re.findall(r"'([^']+)'\s*:\s*'([^']+)'", block)
    }


def build_overlay(fixes_dir: Path, stage_script: Path) -> dict[str, Path]:
    """Resolve each staged override to the file that ships in its place."""
    overlay: dict[str, Path] = {}
    for target, name in sorted(load_fix_map(stage_script).items()):
        source = fixes_dir / name
        if source.is_file():
            overlay[target] = source
    return overlay


def read_tree_file(path: Path, root: Path, overlay: dict[str, Path]) -> str:
    """Read a tree file, returning the staged override when one exists."""
    try:
        key = path.relative_to(root).as_posix()
    except ValueError:
        key = ""
    source = overlay.get(key, path)
    return source.read_text(encoding="utf-8", errors="replace")


def walk_entry_graph(
    dist_dir: Path, entry: Path, overlay: dict[str, Path] | None = None
) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Walk relative requires from the entrypoint; return bare specifiers and dynamic requires."""
    bare: dict[str, list[str]] = {}
    dynamic: dict[str, list[str]] = {}
    seen: set[Path] = set()
    queue: deque[Path] = deque([entry])
    while queue:
        current = queue.popleft()
        if current in seen:
            continue
        seen.add(current)
        text = read_tree_file(current, dist_dir, overlay or {})
        for lineno, line in enumerate(text.splitlines(), start=1):
            if DYNAMIC_REQUIRE_RE.search(line):
                location = str(current.relative_to(dist_dir))
                dynamic.setdefault(location, []).append(f"{lineno}:{line.strip()[:120]}")
            for match in REQUIRE_RE.finditer(line):
                specifier = match.group(2)
                if specifier.startswith("."):
                    resolved = resolve_relative(dist_dir, current, specifier)
                    if resolved is not None:
                        queue.append(resolved)
                elif specifier not in NODE_BUILTINS:
                    site = f"{current.relative_to(dist_dir)}:{lineno}"
                    bare.setdefault(specifier, []).append(site)
    return bare, dynamic


def literal_require_sites(dist_dir: Path, name: str, overlay: dict[str, Path] | None = None) -> list[str]:
    """Grep dist/ for literal require sites of one package, excluding its own node_modules."""
    pattern = re.compile(r"""require\s*\(\s*(['"])""" + re.escape(name) + r"""(/[^'"]*)?\1\s*\)""")
    sites: list[str] = []
    for js_file in sorted(dist_dir.rglob("*.js")):
        text = read_tree_file(js_file, dist_dir, overlay or {})
        for lineno, line in enumerate(text.splitlines(), start=1):
            if pattern.search(line):
                sites.append(f"{js_file.relative_to(dist_dir)}:{lineno}")
    return sites


def transitive_closure(
    packages: dict[str, Any], entries: dict[str, str]
) -> tuple[set[str], dict[str, tuple[str, str]]]:
    """Expand entry packages through lockfile deps; return closure and predecessor map."""
    closure: set[str] = set()
    prev: dict[str, tuple[str, str]] = {}
    queue: deque[str] = deque()
    for package_path in entries.values():
        if package_path not in closure:
            closure.add(package_path)
            queue.append(package_path)
    while queue:
        current = queue.popleft()
        deps = packages.get(current, {}).get("dependencies", {}) or {}
        for dep_name in deps:
            resolved = resolve_dependency(packages, current, dep_name)
            if resolved is None or resolved in closure:
                continue
            closure.add(resolved)
            prev[resolved] = (current, dep_name)
            queue.append(resolved)
    return closure, prev


def chain_to(prev: dict[str, tuple[str, str]], start: str, target: str) -> list[str]:
    """Reconstruct the dependency chain from a required top-level package to target."""
    chain: list[str] = []
    current = target
    while current != start:
        chain.append(current)
        if current not in prev:
            return []
        current = prev[current][0]
    chain.append(start)
    chain.reverse()
    return chain


def main() -> int:
    """Run the census and print a Markdown table plus counts."""
    parser = argparse.ArgumentParser(description=__doc__)
    repo_root = Path(__file__).resolve().parent.parent
    parser.add_argument("--server-dir", default=repo_root / "desktop/server", type=Path)
    parser.add_argument("--fixes-dir", default=repo_root / "desktop/server-fixes", type=Path)
    parser.add_argument(
        "--stage-script",
        default=repo_root / "desktop/electron/scripts/stage-legacy-server.js",
        type=Path,
    )
    parser.add_argument(
        "--no-server-fixes",
        action="store_true",
        help="Ignore the server-fixes overrides (un-staged dist tree)",
    )
    parser.add_argument("--entry", default="dist/server.js")
    parser.add_argument("--json", type=Path, default=None, help="Optional machine-readable output")
    args = parser.parse_args()

    server_dir: Path = args.server_dir
    dist_dir = server_dir / "dist"
    entry = server_dir / args.entry
    if not entry.is_file():
        print(f"FATAL: entrypoint not found: {entry}", file=sys.stderr)
        return 2

    audit = run_audit(server_dir)
    lock = load_lockfile(server_dir)
    packages: dict[str, Any] = lock.get("packages", {})
    vulns: dict[str, Any] = audit.get("vulnerabilities", {})

    overlay = (
        {}
        if args.no_server_fixes or not args.stage_script.is_file()
        else build_overlay(args.fixes_dir, args.stage_script)
    )
    bare, dynamic = walk_entry_graph(dist_dir, entry, overlay)
    entries: dict[str, str] = {}
    unresolved: list[str] = []
    for specifier in sorted(bare):
        top = package_name(specifier)
        path = resolve_dependency(packages, "", top)
        if path is None:
            unresolved.append(specifier)
        else:
            entries[specifier] = path

    closure, prev = transitive_closure(packages, entries)

    rows: list[dict[str, Any]] = []
    counts: dict[str, dict[str, int]] = {}
    for name in sorted(vulns):
        info = vulns[name]
        severity = info.get("severity", "unknown")
        package_path = resolve_dependency(packages, "", name)
        if package_path is not None and package_path in closure:
            classification = "REACHABLE"
            starts = [p for p in set(entries.values()) if p in chain_to(prev, p, package_path)]
            evidence = "unresolved-chain"
            if starts:
                start = starts[0]
                chain = chain_to(prev, start, package_path)
                sites = [
                    site
                    for spec, site_list in bare.items()
                    if entries.get(spec) == start
                    for site in site_list
                ]
                evidence = f"{sites[0] if sites else '?'} -> " + " -> ".join(
                    p.replace("node_modules/", "") for p in chain
                )
        else:
            sites = literal_require_sites(dist_dir, name, overlay)
            if sites:
                classification = "LITERAL-REQUIRE-NOT-IN-ENTRY-GRAPH"
                evidence = sites[0]
            else:
                classification = "UNREACHABLE"
                evidence = "no literal require in dist/, not in entry closure"
        rows.append(
            {
                "package": name,
                "severity": severity,
                "direct": bool(info.get("isDirect")),
                "classification": classification,
                "evidence": evidence,
            }
        )
        counts.setdefault(severity, {}).setdefault(classification, 0)
        counts[severity][classification] += 1

    print("| package | severity | direct | classification | evidence |")
    print("|---|---|---|---|---|")
    for row in rows:
        print(
            f"| {row['package']} | {row['severity']} | {'yes' if row['direct'] else 'no'} "
            f"| {row['classification']} | {row['evidence']} |"
        )
    print()
    print(
        f"entry bare specifiers: {len(bare)} "
        f"({len(entries)} resolved, {len(unresolved)} unresolved)"
    )
    if unresolved:
        print(f"unresolved specifiers (route 3 UNVERIFIED): {', '.join(sorted(set(unresolved)))}")
    print(f"lockfile closure from entrypoint: {len(closure)} packages")
    for severity in ("critical", "high", "moderate", "low", "unknown"):
        if severity in counts:
            print(f"{severity}: {json.dumps(counts[severity], sort_keys=True)}")
    print(f"dynamic require sites in entry graph: {sum(len(v) for v in dynamic.values())}")
    for file_name, sites in sorted(dynamic.items()):
        for site in sites[:3]:
            print(f"  dynamic: {file_name}:{site}")
    fixes_label = f"{len(overlay)} applied" if overlay else "no (un-staged dist tree)"
    print(f"server-fixes overrides: {fixes_label}")

    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(
                {
                    "server_dir": str(server_dir),
                    "entry": args.entry,
                    "rows": rows,
                    "counts": counts,
                    "bare_specifiers": sorted(bare),
                    "unresolved": sorted(set(unresolved)),
                    "closure_size": len(closure),
                    "dynamic_requires": dynamic,
                    "server_fixes_overrides": sorted(overlay),
                },
                indent=2,
                sort_keys=True,
            ),
            encoding="utf-8",
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
