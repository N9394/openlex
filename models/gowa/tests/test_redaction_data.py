"""Realistic redaction generator: determinism, weakness coverage, no-gold-leak, grouped split.

    cd models/gowa && python -m pytest tests -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402

from gowa.register import Register  # noqa: E402
import redaction_data as rd  # noqa: E402


def sample_corpus():
    # small public/cleared carrier corpus (invented/fixture text, not gold eval)
    return [
        {"source": "openlex_seed", "lang": lang, "text": (
            "This is a sample legal paragraph for testing. It contains enough text to be used as a carrier. "
            "The clause describes obligations and rights between the parties. "
            "Another sentence follows to make the paragraph sufficiently long for context windows."
        )} for lang in ["de", "en", "cs", "sk", "pl", "ro", "hu", "fr"]
    ]


def test_deterministic_seeded_output():
    corpus = sample_corpus()
    a = rd.build_examples(corpus, seed=13, per_doc=2)
    b = rd.build_examples(corpus, seed=13, per_doc=2)
    assert a == b
    c = rd.build_examples(corpus, seed=99, per_doc=2)
    assert a != c


def test_weakness_coverage_all_languages():
    corpus = sample_corpus()
    exs = rd.build_examples(corpus, seed=13, per_doc=2)
    assert exs
    langs = {e["lang"] for e in exs}
    assert langs == {"de", "en", "cs", "sk", "pl", "ro", "hu", "fr"}
    # every weakness w1-w9 appears per language
    for lang in langs:
        seen = set()
        for e in exs:
            if e["lang"] == lang:
                seen.update(e.get("weakness", []))
        for w in ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9"]:
            assert w in seen, f"{lang} missing {w}"


def test_provenance_and_grouped_split():
    corpus = sample_corpus()
    exs = rd.build_examples(corpus, seed=13, per_doc=2)
    for e in exs:
        assert e["source"] == "openlex_seed"
        assert isinstance(e.get("weakness"), list) and e["weakness"]
        assert isinstance(e.get("scenario"), str) and e["scenario"]
        assert isinstance(e.get("split_group"), str) and e["split_group"]
        assert e.get("split") in ("train", "dev", "calibration")
        # explicit provenance (dataset spec section 4)
        assert e.get("seed") == 13
        assert e.get("template") == e["scenario"]
        assert e.get("generator") == rd.GENERATOR
        # register compliance
        Register().require(e["source"])
    # grouped split: same split_group never appears in different splits
    groups = {}
    for e in exs:
        groups.setdefault(e["split_group"], set()).add(e["split"])
    leaked = {g: s for g, s in groups.items() if len(s) > 1}
    assert not leaked, f"split leakage across groups: {list(leaked)[:3]}"
    # both splits exist
    splits = {e["split"] for e in exs}
    assert splits == {"train", "dev", "calibration"}


def test_licence_guard_requires_redaction_cleared_source(tmp_path):
    # include:yes but not cleared for redaction (cuad feeds clause_type only)
    bad = tmp_path / "cuad.jsonl"
    bad.write_text(json.dumps({"source": "cuad", "lang": "en", "text": "x " * 60}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError):
        rd.load_corpus(bad, Register())
    # include:no source is refused outright
    nc = tmp_path / "ai4.jsonl"
    nc.write_text(json.dumps({"source": "ai4privacy", "lang": "en", "text": "x " * 60}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError):
        rd.load_corpus(nc, Register())
    # redaction-cleared source passes
    ok = tmp_path / "ok.jsonl"
    ok.write_text(json.dumps({"source": "eurlex_texts", "lang": "de", "text": "x " * 60}) + "\n", encoding="utf-8")
    assert rd.load_corpus(ok, Register())[0]["source"] == "eurlex_texts"


def test_trainer_split_holds_out_dev_and_calibration():
    from gowa.data import split_examples
    rows = [{"split": s} for s in ("train", "dev", "calibration", "train")]
    tr, ho = split_examples(rows)
    assert [r["split"] for r in tr] == ["train", "train"]
    assert [r["split"] for r in ho] == ["dev", "calibration"]


def test_no_gold_leak_guard():
    with pytest.raises(ValueError):
        rd.reject_gold_path("models/gowa/eval/redaction/gold/de.jsonl")
    with pytest.raises(ValueError):
        rd.reject_gold_path("/tmp/models/gowa/eval/tasks/gold/injection.jsonl")
    with pytest.raises(ValueError):
        rd.load_corpus("models/gowa/eval/redaction/gold/en.jsonl", Register())
    # safe path is fine
    rd.reject_gold_path("models/gowa/seed/redaction.jsonl")


def test_stats_table_renders():
    corpus = sample_corpus()
    exs = rd.build_examples(corpus, seed=13, per_doc=2)
    table = rd.render_stats_table(exs)
    assert "| lang |" in table
    assert "total" in table.lower()
    for lang in ["de", "en", "cs", "sk", "pl", "ro", "hu", "fr"]:
        assert f"| {lang} |" in table


def test_convert_redaction_stats_offline_seed_corpus(monkeypatch, capsys):
    # offline command path: uses seed files only when no corpus given
    import convert
    class A: corpus=None; seed=13; per_doc=1
    exs = convert.redaction_stats(A())
    out = capsys.readouterr().out
    assert "total=" in out
    assert len(exs) > 0
