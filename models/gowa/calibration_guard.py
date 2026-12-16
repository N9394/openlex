#!/usr/bin/env python3
"""Guard against untrustworthy GOWA calibration/release metadata.

A v0b-style failure: calibration came from a synthetic held-out set the model
scored 100% on, producing a confident temperature/threshold that was wrong on
realistic documents (and "unsure -> keep v1" never fired). This guard refuses
such releases.

Checks (offline, no model/network):
  - calibration provenance is recorded (held-out sources, n, synthetic/realistic)
  - held-out n >= 30 per task
  - no task calibrated on a synthetic set that scored 100% (v0b pattern)
  - no task with threshold 1.0 that came from a perfect held-out set
  - temperature/threshold present and sane

Usage:
  python calibration_guard.py --release release/gowa-small-v0
  python calibration_guard.py --model gowa-model.json --calibration calibration.json
Exit 0 when trustworthy, 1 when untrustworthy/missing provenance.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

MIN_HELD_OUT_N = 30


def _load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _as_bool(v) -> bool | None:
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        if v.lower() in ("true", "yes", "1"):
            return True
        if v.lower() in ("false", "no", "0"):
            return False
    return None


def _provenance(model: dict, calibration: dict | None, extra: dict | None) -> dict:
    # explicit provenance wins; fall back to known locations
    for src in (extra, model.get("calibration_provenance"), (calibration or {}).get("provenance"), (calibration or {}).get("_provenance")):
        if isinstance(src, dict):
            return src
    return {}


def check(model: dict, calibration: dict | None = None, provenance: dict | None = None) -> list[str]:
    """Return a list of problems. Empty list means the calibration is acceptable."""
    problems: list[str] = []
    cal = calibration or {}
    prov = _provenance(model, cal, provenance)

    thresholds = model.get("thresholds") or {}
    temperatures = model.get("temperatures") or {}
    global_temp = model.get("temperature")

    # provenance required
    sources = prov.get("held_out_sources")
    held_out_n = prov.get("held_out_n", prov.get("n"))
    synthetic = _as_bool(prov.get("synthetic"))
    realistic = _as_bool(prov.get("realistic"))

    if sources is None:
        problems.append("missing calibration provenance: held_out_sources")
    elif not isinstance(sources, list) or not sources or not all(isinstance(s, str) and s.strip() for s in sources):
        problems.append("calibration provenance held_out_sources must be a non-empty list of source ids")

    if held_out_n is None:
        problems.append("missing calibration provenance: held_out_n")
    else:
        try:
            held_out_n = int(held_out_n)
        except Exception:
            problems.append(f"calibration provenance held_out_n is not an integer: {held_out_n!r}")
            held_out_n = None

    if synthetic is None and realistic is None:
        problems.append("missing calibration provenance: synthetic/realistic flag")
    if synthetic is True and realistic is True:
        problems.append("calibration provenance contradicts itself: synthetic and realistic both true")

    # per-task checks
    tasks = set(thresholds) | set(temperatures) | {k for k in cal.keys() if isinstance(cal.get(k), dict)}
    if not tasks:
        # still require basic model calibration fields
        if not thresholds:
            problems.append("missing thresholds")
        if global_temp is None:
            problems.append("missing temperature")

    for task in sorted(tasks):
        t_entry = cal.get(task) if isinstance(cal.get(task), dict) else {}
        n = t_entry.get("n", held_out_n)
        acc = t_entry.get("accuracy")
        thr = thresholds.get(task, t_entry.get("automate_threshold", t_entry.get("threshold")))
        temp = temperatures.get(task)

        # n check
        if n is None:
            problems.append(f"{task}: missing held-out n")
        else:
            try:
                n_int = int(n)
                if n_int < MIN_HELD_OUT_N:
                    problems.append(f"{task}: held-out n {n_int} < {MIN_HELD_OUT_N} (no threshold is trusted)")
            except Exception:
                problems.append(f"{task}: held-out n is not an integer: {n!r}")

        # v0b-style: synthetic + perfect score
        is_perfect = acc is not None and float(acc) >= 1.0
        is_synthetic = synthetic is True or (realistic is False)
        if is_perfect and is_synthetic:
            problems.append(
                f"{task}: REFUSED v0b-style calibration (synthetic held-out set scored 100%; "
                f"temperature={temp if temp is not None else global_temp!r}, threshold={thr!r})"
            )
        elif is_perfect and synthetic is None and realistic is None:
            problems.append(f"{task}: perfect held-out score but provenance missing synthetic/realistic flag")

        # threshold 1.0 from a perfect set is never trustworthy as "automate"
        if is_perfect and thr is not None and float(thr) >= 1.0:
            problems.append(f"{task}: threshold {thr} comes from a perfect held-out set (untrustworthy / v0b-style)")

        # explicit v0b signature guard
        if thr is not None and temp is not None:
            try:
                if float(thr) >= 1.0 and float(temp) <= 0.2 and is_perfect:
                    problems.append(f"{task}: matches v0b-style signature (temperature {temp}, threshold {thr}, perfect held-out)")
            except Exception:
                pass

        # basic sanity
        if thr is not None:
            try:
                tf = float(thr)
                if not (0.0 < tf <= 1.0):
                    problems.append(f"{task}: threshold out of range: {thr!r}")
            except Exception:
                problems.append(f"{task}: threshold not a number: {thr!r}")
        if temp is not None:
            try:
                tf = float(temp)
                if not (0.0 < tf <= 100.0):
                    problems.append(f"{task}: temperature out of range: {temp!r}")
            except Exception:
                problems.append(f"{task}: temperature not a number: {temp!r}")

    # global temperature sanity
    if global_temp is not None:
        try:
            g = float(global_temp)
            if not (0.0 < g <= 100.0):
                problems.append(f"global temperature out of range: {global_temp!r}")
        except Exception:
            problems.append(f"global temperature not a number: {global_temp!r}")

    # de-duplicate while preserving order
    seen = set()
    out = []
    for p in problems:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def load_release(release: Path) -> tuple[dict, dict | None, dict | None]:
    release = Path(release)
    if release.is_file():
        model = _load_json(release)
        calibration = None
        prov = None
        sibling = release.parent / "calibration.json"
        if sibling.exists():
            calibration = _load_json(sibling)
        prov_path = release.parent / "calibration_provenance.json"
        if prov_path.exists():
            prov = _load_json(prov_path)
        return model, calibration, prov
    model_path = release / "gowa-model.json"
    if not model_path.exists():
        raise FileNotFoundError(f"no gowa-model.json in {release}")
    model = _load_json(model_path)
    calibration = _load_json(release / "calibration.json") if (release / "calibration.json").exists() else None
    prov = _load_json(release / "calibration_provenance.json") if (release / "calibration_provenance.json").exists() else None
    return model, calibration, prov


def check_release(release: Path) -> list[str]:
    model, calibration, prov = load_release(Path(release))
    return check(model, calibration, prov)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Check GOWA calibration/release metadata for v0b-style untrustworthy calibration")
    p.add_argument("--release", help="Release folder or gowa-model.json path")
    p.add_argument("--model", help="gowa-model.json path")
    p.add_argument("--calibration", help="calibration.json path")
    p.add_argument("--provenance", help="calibration_provenance.json path")
    args = p.parse_args(argv)

    if args.release:
        model, calibration, prov = load_release(Path(args.release))
    elif args.model:
        model = _load_json(Path(args.model))
        calibration = _load_json(Path(args.calibration)) if args.calibration else None
        prov = _load_json(Path(args.provenance)) if args.provenance else None
    else:
        p.error("provide --release or --model")

    problems = check(model, calibration, prov)
    if problems:
        print("UNTRUSTWORTHY CALIBRATION")
        for prob in problems:
            print(f" - {prob}")
        return 1
    print("ok: calibration metadata passes guard")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
