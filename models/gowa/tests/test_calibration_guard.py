"""Calibration/release guard: blocks v0b-style synthetic-perfect calibration.

    cd models/gowa && python -m pytest tests -q
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from calibration_guard import check, check_release  # noqa: E402


def v0b_model():
    # v0b pattern: synthetic held-out scored 100%, yielding a confident but
    # wrong temperature and a threshold that never escalates.
    return {
        "format": "gowa-decision-v1",
        "name": "GOWA small",
        "version": "gowa-small-v0b",
        "temperature": 0.14,
        "temperatures": {"redaction": 0.14},
        "thresholds": {"redaction": 1.0},
        "max_error": 0.02,
    }


def v0b_calibration():
    return {
        "redaction": {
            "n": 80,
            "accuracy": 1.0,
            "ece": 0.0,
            "temperature": 0.14,
            "automate_threshold": 1.0,
            "automate_coverage": 0.0,
            "automate_error": None,
            "automate_n": 80,
        }
    }


def good_provenance():
    return {
        "held_out_sources": ["cuad", "ledgar", "openlex_seed"],
        "held_out_n": 120,
        "synthetic": False,
        "realistic": True,
        "notes": "held-out from realistic public/legal templates; no gold eval docs",
    }


def test_v0b_style_synthetic_perfect_is_rejected():
    problems = check(v0b_model(), v0b_calibration(), {
        "held_out_sources": ["synthetic_redaction"],
        "held_out_n": 80,
        "synthetic": True,
        "realistic": False,
    })
    assert problems, "v0b-style calibration must be rejected"
    text = "\n".join(problems)
    assert "v0b-style" in text.lower() or "synthetic" in text.lower()
    assert "100" in text or "perfect" in text.lower()
    assert any("redaction" in p for p in problems)


def test_missing_provenance_is_rejected():
    # No provenance at all: the guard must refuse (cannot trust calibration).
    problems = check(v0b_model(), v0b_calibration(), None)
    assert problems
    assert any("provenance" in p.lower() for p in problems)


def test_perfect_score_without_synthetic_flag_is_rejected():
    problems = check(v0b_model(), v0b_calibration(), {
        "held_out_sources": ["some_source"],
        "held_out_n": 80,
        # synthetic/realistic flag missing
    })
    assert any("synthetic/realistic" in p.lower() or "provenance" in p.lower() for p in problems)


def test_threshold_one_from_perfect_set_flagged():
    model = v0b_model()
    cal = v0b_calibration()
    prov = good_provenance()
    prov["synthetic"] = False
    prov["realistic"] = True
    # even with realistic provenance, a perfect held-out yielding threshold 1.0 is flagged
    problems = check(model, cal, prov)
    assert any("threshold 1.0" in p.lower() or "perfect" in p.lower() for p in problems)


def test_small_held_out_n_rejected():
    model = {
        "temperature": 1.0,
        "temperatures": {"routing": 1.0},
        "thresholds": {"routing": 0.9},
    }
    cal = {"routing": {"n": 10, "accuracy": 0.95, "temperature": 1.0, "automate_threshold": 0.9, "automate_coverage": 0.5, "automate_error": 0.01, "automate_n": 10}}
    prov = good_provenance()
    prov["held_out_n"] = 10
    problems = check(model, cal, prov)
    assert any("n 10" in p and "30" in p for p in problems)


def test_good_calibration_passes():
    model = {
        "format": "gowa-decision-v1",
        "name": "GOWA small",
        "version": "gowa-small-v1",
        "temperature": 1.2,
        "temperatures": {"redaction": 1.1, "routing": 1.3},
        "thresholds": {"redaction": 0.93, "routing": 0.88},
        "max_error": 0.02,
    }
    cal = {
        "redaction": {"n": 120, "accuracy": 0.96, "ece": 0.02, "temperature": 1.1, "automate_threshold": 0.93, "automate_coverage": 0.62, "automate_error": 0.02, "automate_n": 120},
        "routing": {"n": 80, "accuracy": 0.95, "ece": 0.03, "temperature": 1.3, "automate_threshold": 0.88, "automate_coverage": 0.55, "automate_error": 0.01, "automate_n": 80},
    }
    problems = check(model, cal, good_provenance())
    assert problems == []


def test_check_release_reads_folder(tmp_path: Path):
    model = {
        "temperature": 1.0,
        "temperatures": {"routing": 1.0},
        "thresholds": {"routing": 0.9},
    }
    cal = {"routing": {"n": 60, "accuracy": 0.94, "temperature": 1.0, "automate_threshold": 0.9, "automate_coverage": 0.5, "automate_error": 0.02, "automate_n": 60}}
    (tmp_path / "gowa-model.json").write_text(json.dumps(model))
    (tmp_path / "calibration.json").write_text(json.dumps(cal))
    (tmp_path / "calibration_provenance.json").write_text(json.dumps(good_provenance()))
    assert check_release(tmp_path) == []
