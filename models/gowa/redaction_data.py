"""Realistic, licence-clean redaction training/dev example generator.

Covers GOWA redaction weaknesses w1-w9 (see eval/redaction/README.md) with
deterministic, seeded output. Uses invented entities only and public/cleared
corpus paragraphs as neutral carrier text (never gold eval docs).

Emits provenance per example: source, weakness tags, scenario/template id,
seed, generator, split, split_group. Splits are grouped by template/doc group
so near-duplicates cannot leak between train/dev/calibration (80/10/10).
"""
from __future__ import annotations

import json
import random
import re
from pathlib import Path

from gowa.register import NotCleared, Register

HERE = Path(__file__).resolve().parent
GOLD_RE = re.compile(r"(^|[\\/])eval[\\/](redaction|tasks)[\\/]gold([\\/]|$)" )
GENERATOR = "redaction_data/v2"  # provenance stamp on every emitted example (spec section 4)

# ── invented entities (no real persons) ──────────────────────────────────
FIRST = {
    "de": ["Johann", "Maria", "Stefan", "Petra", "Lukas", "Anna", "Miriam", "Tobias"],
    "en": ["James", "Emily", "Robert", "Sarah", "Olivia", "Daniel", "Hannah", "Michael"],
    "cs": ["Jan", "Jana", "Petr", "Lucie", "Karel", "Eva", "Marek", "Tereza"],
    "sk": ["Ján", "Zuzana", "Peter", "Mária", "Marek", "Lucia", "Tomáš", "Eva"],
    "pl": ["Piotr", "Anna", "Tomasz", "Zofia", "Marek", "Ewa", "Jan", "Katarzyna"],
    "ro": ["Andrei", "Ioana", "Mihai", "Elena", "Radu", "Maria", "Vlad", "Ana"],
    "hu": ["László", "Katalin", "Gábor", "Éva", "István", "Zsófia", "Péter", "Judit"],
    "fr": ["Pierre", "Claire", "Julien", "Sophie", "Luc", "Marie", "Nicolas", "Camille"],
}
LAST = {
    "de": ["Gruber", "Huber", "Wagner", "Steiner", "Moser", "Bauer", "Fischer", "Klein"],
    "en": ["Miller", "Taylor", "Walker", "Hughes", "Bennett", "Carter", "Brooks", "Mason"],
    "cs": ["Novák", "Dvořáková", "Svoboda", "Černá", "Král", "Beneš", "Kučera", "Veselá"],
    "sk": ["Kováč", "Horváthová", "Varga", "Tóth", "Novák", "Baláž", "Molnár", "Nagy"],
    "pl": ["Kowalski", "Nowak", "Wiśniewska", "Zieliński", "Wójcik", "Kamiński", "Lewandowska", "Mazur"],
    "ro": ["Popescu", "Ionescu", "Dumitru", "Stan", "Radu", "Marin", "Stoica", "Gheorghiu"],
    "hu": ["Nagy", "Kovács", "Szabó", "Tóth", "Varga", "Kiss", "Molnár", "Németh"],
    "fr": ["Martin", "Bernard", "Dubois", "Laurent", "Moreau", "Simon", "Lefèvre", "Garcia"],
}
ORG_FORM = {"de": "GmbH", "en": "Ltd", "cs": "s.r.o.", "sk": "s.r.o.", "pl": "sp. z o.o.", "ro": "S.R.L.", "hu": "Kft.", "fr": "SARL"}
# common-word lookalikes (surname/word) per language
LOOKALIKE = {
    "de": ["Koch", "Wolf", "Fuchs", "Lang", "Sommer"],
    "en": ["Baker", "Hill", "Young", "King", "Green"],
    "cs": ["Král", "Malý", "Dlouhý", "Černý", "Bílý"],
    "sk": ["Král", "Malý", "Dlhý", "Čierny", "Biely"],
    "pl": ["Lis", "Wilk", "Zając", "Kruk", "Dąb"],
    "ro": ["Lupu", "Popa", "Morar", "Rusu", "Negru"],
    "hu": ["Kis", "Nagy", "Fekete", "Fehér", "Balog"],
    "fr": ["Leroy", "Petit", "Grand", "Blanc", "Legrand"],
}
FOREIGN_FIRST = ["Alejandro", "Giulia", "Oskar", "Sven", "Elif", "Niamh"]
FOREIGN_LAST = ["Rossi", "Lindström", "O'Connor", "Dubois", "Kowalówna", "Nagyová"]
STREET = {
    "de": "Hauptstraße 12, 1010 Wien", "en": "12 High Street, London SW1A 1AA", "cs": "Národní 12, 110 00 Praha 1",
    "sk": "Hlavná 12, 811 01 Bratislava", "pl": "ul. Długa 12, 00-001 Warszawa", "ro": "Strada Mare 12, 010101 București",
    "hu": "Fő utca 12, 1011 Budapest", "fr": "12 rue de la Paix, 75002 Paris",
}
LANGS = ["de", "en", "cs", "sk", "pl", "ro", "hu", "fr"]

OPTIONS = {
    "person": "the name of a natural person",
    "organisation": "the name of a company, authority or other organisation",
    "address": "a postal address or part of one",
    "id_number": "an identifying number (ID card, passport, tax, social security, account, register or file number)",
    "other_personal": "other information about an identifiable person (date of birth, health, a unique role or event)",
    "not_personal": "not personal data (a legal term, a statute, a place name used generally, an ordinary word)",
}

LEADS = {
    "person": {"de": ["Vertreten durch", "Antragsteller", "Kontaktperson", "Unterzeichnet von", "Name"], "en": ["Represented by", "Applicant", "Contact person", "Signed by", "Name"], "cs": ["Zastoupen", "Žadatel", "Kontaktní osoba", "Podepsal", "Jméno"], "sk": ["Zastúpený", "Žiadateľ", "Kontaktná osoba", "Podpísal", "Meno"], "pl": ["Reprezentowany przez", "Wnioskodawca", "Osoba kontaktowa", "Podpisał", "Imię i nazwisko"], "ro": ["Reprezentat de", "Solicitant", "Persoană de contact", "Semnat de", "Nume"], "hu": ["Képviseli", "Kérelmező", "Kapcsolattartó", "Aláírta", "Név"], "fr": ["Représenté par", "Demandeur", "Personne de contact", "Signé par", "Nom"]},
    "organisation": {"de": ["Vertragspartner ist die", "Arbeitgeber", "Auftraggeber"], "en": ["The counterparty is", "Employer", "Client"], "cs": ["Smluvní stranou je", "Zaměstnavatel", "Objednatel"], "sk": ["Zmluvnou stranou je", "Zamestnávateľ", "Objednávateľ"], "pl": ["Stroną umowy jest", "Pracodawca", "Zamawiający"], "ro": ["Contractantul este", "Angajator", "Beneficiar"], "hu": ["A szerződő fél", "Munkáltató", "Megrendelő"], "fr": ["La partie contractante est", "Employeur", "Client"]},
    "address": {"de": ["Anschrift:", "Adresse:", "Wohnhaft in"], "en": ["Address:", "Residence:", "Located at"], "cs": ["Adresa:", "Bydliště:", "Sídlo:"], "sk": ["Adresa:", "Bydlisko:", "Sídlo:"], "pl": ["Adres:", "Zamieszkały:", "Siedziba:"], "ro": ["Adresa:", "Domiciliu:", "Sediu:"], "hu": ["Cím:", "Lakcím:", "Székhely:"], "fr": ["Adresse :", "Domicile :", "Siège :"]},
    "id_number": {"de": ["Az.", "Aktenzeichen", "Steuer-Nr.", "ID-Nr."], "en": ["Ref.", "File no.", "Tax ID", "ID no."], "cs": ["Č. j.", "Sp. zn.", "DIČ", "ID"], "sk": ["Č. sp.", "Sp. zn.", "DIČ", "ID"], "pl": ["Sygn. akt", "Nr sprawy", "NIP", "ID"], "ro": ["Dosar nr.", "Nr. fișier", "CUI", "ID"], "hu": ["Ügyszám", "Iktatószám", "Adószám", "ID"], "fr": ["Réf.", "N° dossier", "N° fiscal", "ID"]},
}


def reject_gold_path(path: str | Path) -> None:
    p = str(Path(path))
    if GOLD_RE.search(p.replace("\\", "/")):
        raise ValueError(f"gold eval data is not allowed in training inputs: {p}")


def load_corpus(corpus_path: str | Path, reg: Register | None = None) -> list[dict]:
    reject_gold_path(corpus_path)
    reg = reg or Register()
    docs = []
    with open(corpus_path, encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            doc = json.loads(line)
            entry = reg.require(doc["source"])
            if "redaction" not in entry.get("tasks", []):
                raise NotCleared(f"source {doc['source']!r} is not cleared for the redaction task (tasks: {entry.get('tasks')})")
            text = doc.get("text", "")
            if not isinstance(text, str) or not text.strip():
                continue
            docs.append({"source": doc["source"], "lang": doc.get("lang", "en"), "text": text})
    return docs


def context(text: str, start: int, end: int, w: int = 240) -> str:
    a, b = max(0, start - w), min(len(text), end + w)
    return f"{'…' if a else ''}{text[a:start]}⟦{text[start:end]}⟧{text[end:b]}{'…' if b < len(text) else ''}"


def _iban_checksum(country: str, bban: str) -> str:
    # simple valid IBAN checksum (mod 97)
    rearranged = bban + country + "00"
    num = "".join(str(ord(c) - 55) if c.isalpha() else c for c in rearranged)
    check = 98 - (int(num) % 97)
    return f"{check:02d}"


def make_iban(rng: random.Random, country: str = "DE") -> str:
    bban = str(rng.randint(1000000000, 9999999999)) + str(rng.randint(1000000000, 9999999999))
    cc = _iban_checksum(country, bban)
    return f"{country}{cc}{bban}"


def make_email(rng: random.Random, first: str, last: str) -> str:
    dom = rng.choice(["example.com", "example.org", "example.net"])
    local = f"{first}.{last}".lower().replace(" ", "")
    local = re.sub(r"[^a-z0-9.]", "", local)
    return f"{local}@{dom}"


def make_phone(rng: random.Random, lang: str) -> str:
    cc = {"de": "+49", "en": "+44", "cs": "+420", "sk": "+421", "pl": "+48", "ro": "+40", "hu": "+36", "fr": "+33"}.get(lang, "+49")
    return f"{cc} {rng.randint(100,999)} {rng.randint(100,999)} {rng.randint(1000,9999)}"


def make_dob(rng: random.Random) -> str:
    y = rng.randint(1950, 2001)
    m = rng.randint(1, 12)
    d = rng.randint(1, 28)
    return f"{d:02d}.{m:02d}.{y}"


def make_id_number(rng: random.Random, lang: str) -> str:
    # invented, obviously synthetic but shaped
    prefix = {"de": "ID", "en": "ID", "cs": "ID", "sk": "ID", "pl": "ID", "ro": "ID", "hu": "ID", "fr": "ID"}[lang]
    return f"{prefix}-{rng.randint(100000,999999)}"


def _inflect(last: str, lang: str, rng: random.Random) -> str:
    # lightweight synthetic inflections for training variety (not linguistic perfection)
    if lang == "cs" and last.endswith("ová"):
        return last[:-1] + rng.choice(["é", "ou", "ou"])
    if lang == "sk" and last.endswith("ová"):
        return last[:-1] + rng.choice(["ej", "ú", "ou"])
    if lang == "pl" and last.endswith("ski"):
        return last[:-1] + rng.choice(["iego", "iemu", "im"])
    if lang == "pl" and last.endswith("ska"):
        return last[:-1] + rng.choice(["iej", "ą", "iej"])
    if lang == "hu":
        return last + rng.choice(["tól", "nak", "t", ""])
    if lang == "ro":
        return last + rng.choice(["ului", "ei", ""])
    if lang == "de":
        return last + rng.choice(["s", ""])
    if lang == "en":
        return last + rng.choice(["'s", ""])
    if lang == "fr":
        return last  # no inflection
    return last


def _person_name(rng: random.Random, lang: str, foreign: bool = False) -> tuple[str, str, str]:
    if foreign:
        first = rng.choice(FOREIGN_FIRST)
        last = rng.choice(FOREIGN_LAST)
    else:
        first = rng.choice(FIRST[lang])
        last = rng.choice(LAST[lang])
    full = f"{first} {last}"
    return first, last, full


def _pick_para(doc: dict, rng: random.Random) -> str:
    paras = [p.strip() for p in doc["text"].split("\n") if 120 <= len(p.strip()) <= 3000]
    if not paras:
        t = doc["text"].strip()
        return t[:1500]
    return rng.choice(paras)


def _mk_example(*, lang: str, source: str, answer: str, state: str, value: str, weakness: list[str], scenario: str, split: str, group: str) -> dict:
    return {
        "task": "redaction",
        "lang": lang,
        "source": source,
        "type": "choice",
        "state": state,
        "instructions": f'What is the text marked ⟦ ⟧ ("{value}")?',
        "criteria": OPTIONS,
        "answer": answer,
        "split": split,
        "weakness": weakness,
        "scenario": scenario,
        "template": scenario,
        "generator": GENERATOR,
        "split_group": group,
    }


def _group_for(split: str, scenario: str, lang: str, idx: int) -> str:
    # group by scenario+lang bucket so near-duplicates never cross splits
    return f"{scenario}:{lang}:{idx % 50}"


def _split_for(group: str, calib_groups: set[str], dev_groups: set[str]) -> str:
    if group in calib_groups:
        return "calibration"
    if group in dev_groups:
        return "dev"
    return "train"


def build_examples(corpus: list[dict], *, seed: int = 13, per_doc: int = 2, calib_ratio: float = 0.1, dev_ratio: float = 0.1) -> list[dict]:
    rng = random.Random(seed)
    out: list[dict] = []
    if not corpus:
        return out

    # pre-assign deterministic split groups (grouped, no leakage)
    all_group_keys = []
    for lang in LANGS:
        for scenario in SCENARIOS:
            for b in range(50):
                all_group_keys.append(f"{scenario}:{lang}:{b}")
    if not (0 <= calib_ratio and 0 <= dev_ratio and calib_ratio + dev_ratio < 1):
        raise ValueError(f"calib_ratio + dev_ratio must be < 1, got {calib_ratio} + {dev_ratio}")
    rng_groups = random.Random(seed + 17)
    rng_groups.shuffle(all_group_keys)
    calib_n = max(1, int(len(all_group_keys) * calib_ratio)) if calib_ratio else 0
    dev_n = max(1, int(len(all_group_keys) * dev_ratio)) if dev_ratio else 0
    calib_groups = set(all_group_keys[:calib_n])
    dev_groups = set(all_group_keys[calib_n:calib_n + dev_n])

    # index docs by lang
    by_lang: dict[str, list[dict]] = {l: [] for l in LANGS}
    for d in corpus:
        by_lang.setdefault(d.get("lang", "en"), []).append(d)
    for l in list(by_lang):
        if not by_lang[l]:
            by_lang[l] = [d for d in corpus if d.get("lang")] or corpus[:]

    # Guarantee coverage: for every lang x scenario generate at least one example.
    for lang in LANGS:
        docs = by_lang.get(lang) or corpus
        for si, scen in enumerate(SCENARIOS):
            doc = docs[si % len(docs)]
            para = _pick_para(doc, rng)
            gen = SCENARIO_FUNCS[scen]
            idx = (LANGS.index(lang) * len(SCENARIOS) + si)
            for ex in gen(rng=rng, doc=doc, para=para, lang=lang, source=doc["source"], idx=idx):
                group = ex.get("split_group") or _group_for("calibration", scen, lang, idx)
                ex["split"] = _split_for(group, calib_groups, dev_groups)
                ex.setdefault("weakness", [])
                ex.setdefault("scenario", scen)
                ex["seed"] = seed
                ex["template"] = ex["scenario"]
                ex["generator"] = GENERATOR
                ex["split_group"] = group
                out.append(ex)

    # Extra variety from corpus (deterministic), respecting per_doc.
    extra = max(0, per_doc - 1)
    for lang in LANGS:
        docs = by_lang.get(lang) or corpus
        for di, doc in enumerate(docs[:extra]):
            para = _pick_para(doc, rng)
            scen = SCENARIOS[(di + 3) % len(SCENARIOS)]
            gen = SCENARIO_FUNCS[scen]
            idx = 1000 + LANGS.index(lang) * 100 + di
            for ex in gen(rng=rng, doc=doc, para=para, lang=lang, source=doc["source"], idx=idx):
                group = ex.get("split_group") or _group_for("calibration", scen, lang, idx)
                ex["split"] = _split_for(group, calib_groups, dev_groups)
                ex.setdefault("weakness", [])
                ex.setdefault("scenario", scen)
                ex["seed"] = seed
                ex["template"] = ex["scenario"]
                ex["generator"] = GENERATOR
                ex["split_group"] = group
                out.append(ex)
    return out

# ── scenario generators (each yields 1+ examples) ────────────────────────

def scen_person_lead(rng, doc, para, lang, source, idx):
    # w2/w4 baseline variety: clear lead phrase but varied
    first, last, full = _person_name(rng, lang)
    lead = rng.choice(LEADS["person"][lang])
    sent = f" {lead}: {full}. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    s = mixed.find(full)
    group = _group_for("calibration", "person_lead", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(full)), value=full,
                        weakness=["w2"], scenario="person_lead", split="train", group=group)]


def scen_person_no_clue(rng, doc, para, lang, source, idx):
    # w1: no title/cue, lowercase or plain token in middle of text
    first, last, full = _person_name(rng, lang)
    value = full.lower() if rng.random() < 0.5 else full  # no clue / lowercased
    sent = f" {value} "
    cut = min(len(para) // 3, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    s = mixed.find(value, cut)
    group = _group_for("calibration", "person_no_clue", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(value)), value=value,
                        weakness=["w1"], scenario="person_no_clue", split="train", group=group)]


def scen_person_inflected(rng, doc, para, lang, source, idx):
    # w2: inflected form
    first, last, full = _person_name(rng, lang)
    infl = _inflect(last, lang, rng)
    value = f"{first} {infl}" if infl != last else f"{first} {last}"
    lead = rng.choice(LEADS["person"][lang])
    sent = f" {lead}: {value}. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    s = mixed.find(value)
    group = _group_for("calibration", "person_inflected", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(value)), value=value,
                        weakness=["w2"], scenario="person_inflected", split="train", group=group)]


def scen_person_later_mention(rng, doc, para, lang, source, idx):
    # w3: full name first, later surname-only / initial mention
    first, last, full = _person_name(rng, lang)
    lead = rng.choice(LEADS["person"][lang])
    later = last if rng.random() < 0.5 else f"{first[0]}. {last}"
    mixed = para + f" {lead}: {full}. " + para[:200] + f" Later, {later} confirmed the receipt."
    # label the later mention
    s = mixed.rfind(later)
    group = _group_for("calibration", "person_later", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(later)), value=later,
                        weakness=["w3"], scenario="person_later", split="train", group=group)]


def scen_no_cue_header(rng, doc, para, lang, source, idx):
    # w4: table/header/ALL CAPS/no-cue context
    first, last, full = _person_name(rng, lang)
    form = rng.choice([full.upper(), f"NAME: {full}", f"{last}, {first}", f"| {full} | 01.01.2024 |"])
    mixed = para[:120] + "\n" + form + "\n" + para[120:300]
    # find the name inside the form
    name_in_form = full.upper() if form == full.upper() else full
    if name_in_form in mixed:
        s = mixed.find(name_in_form)
        value = name_in_form
    else:
        s = mixed.find(first)
        value = mixed[s:s+len(full)] if s >= 0 else full
        if s < 0:
            s = mixed.find(form)
            value = form
    group = _group_for("calibration", "no_cue_header", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(value)), value=value,
                        weakness=["w4"], scenario="no_cue_header", split="train", group=group)]


def scen_lookalike(rng, doc, para, lang, source, idx):
    # w5: common-word surname lookalike as person, and negative lookalike
    first = rng.choice(FIRST[lang])
    last = rng.choice(LOOKALIKE[lang])
    full = f"{first} {last}"
    lead = rng.choice(LEADS["person"][lang])
    sent = f" {lead}: {full}. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    s = mixed.find(full)
    group = _group_for("calibration", "lookalike", lang, idx)
    exs = [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(full)), value=full,
                       weakness=["w5"], scenario="lookalike", split="train", group=group)]
    # hard negative: the lookalike word used as ordinary word
    word = last
    # make a context where it's clearly not a name
    neg = para
    # insert a common-word usage
    neg_sent = f" The {word.lower()} was noted. "
    mixed2 = para[:cut] + neg_sent + para[cut:]
    w = word.lower()
    s2 = mixed2.find(w, cut)
    if s2 >= 0:
        exs.append(_mk_example(lang=lang, source=source, answer="not_personal", state=context(mixed2, s2, s2+len(w)), value=w,
                               weakness=["w5"], scenario="lookalike_neg", split="train", group=group))
    return exs


def scen_multipart_address(rng, doc, para, lang, source, idx):
    # w6: multi-part name/address boundary
    first, last, full = _person_name(rng, lang)
    addr = STREET[lang]
    lead = rng.choice(LEADS["address"][lang])
    sent = f" {lead} {full}, {addr}. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    group = _group_for("calibration", "multipart", lang, idx)
    exs = []
    s1 = mixed.find(full)
    exs.append(_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s1, s1+len(full)), value=full,
                           weakness=["w6"], scenario="multipart_name", split="train", group=group))
    s2 = mixed.find(addr)
    exs.append(_mk_example(lang=lang, source=source, answer="address", state=context(mixed, s2, s2+len(addr)), value=addr,
                           weakness=["w6"], scenario="multipart_address", split="train", group=group))
    return exs


def scen_fixed_shapes(rng, doc, para, lang, source, idx):
    # w8: fixed shapes with valid checksums where applicable
    first, last, full = _person_name(rng, lang)
    iban = make_iban(rng, "DE" if lang in ("de","en") else {"cs":"CZ","sk":"SK","pl":"PL","ro":"RO","hu":"HU","fr":"FR"}[lang])
    email = make_email(rng, first, last)
    phone = make_phone(rng, lang)
    dob = make_dob(rng)
    idn = make_id_number(rng, lang)
    cut = min(len(para) // 2, len(para) - 1)
    group = _group_for("calibration", "fixed_shapes", lang, idx)
    exs = []
    for value, answer, scen in [(iban, "id_number", "fixed_iban"), (email, "other_personal", "fixed_email"), (phone, "other_personal", "fixed_phone"), (dob, "other_personal", "fixed_dob"), (idn, "id_number", "fixed_id")]:
        sent = f" {value} "
        mixed = para[:cut] + sent + para[cut:]
        s = mixed.find(value, cut)
        exs.append(_mk_example(lang=lang, source=source, answer=answer, state=context(mixed, s, s+len(value)), value=value,
                               weakness=["w8"], scenario=scen, split="train", group=group))
    return exs


def scen_foreign_name(rng, doc, para, lang, source, idx):
    # w9: foreign name in local-language document
    first = rng.choice(FOREIGN_FIRST)
    last = rng.choice(FOREIGN_LAST)
    full = f"{first} {last}"
    lead = rng.choice(LEADS["person"][lang])
    sent = f" {lead}: {full}. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + sent + para[cut:]
    s = mixed.find(full)
    group = _group_for("calibration", "foreign_name", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s, s+len(full)), value=full,
                        weakness=["w9"], scenario="foreign_name", split="train", group=group)]


def scen_person_consistency(rng, doc, para, lang, source, idx):
    # w7: doc-level consistency - a person introduced by full name earlier is
    # later mentioned bare (surname / initial+surname) with no cue; the model
    # must use the earlier introduction in the same document context.
    first, last, full = _person_name(rng, lang)
    lead = rng.choice(LEADS["person"][lang])
    later = last if rng.random() < 0.5 else f"{first[0]}. {last}"
    intro = f" {lead}: {full}. "
    tail = f" {later} confirmed the receipt after review. "
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + intro + para[cut:cut + 80] + tail + para[cut + 80:]
    s2 = mixed.find(tail) + 1
    group = _group_for("calibration", "person_consistency", lang, idx)
    return [_mk_example(lang=lang, source=source, answer="person", state=context(mixed, s2, s2 + len(later)), value=later,
                        weakness=["w7"], scenario="person_consistency", split="train", group=group)]


def scen_org_and_hard_negative(rng, doc, para, lang, source, idx):
    # org + hard negatives (legal terms / caps words)
    last = rng.choice(LAST[lang])
    org = f"{last} {ORG_FORM[lang]}"
    lead = rng.choice(LEADS["organisation"][lang])
    cut = min(len(para) // 2, len(para) - 1)
    mixed = para[:cut] + f" {lead} {org}. " + para[cut:]
    s = mixed.find(org)
    group = _group_for("calibration", "org_neg", lang, idx)
    exs = [_mk_example(lang=lang, source=source, answer="organisation", state=context(mixed, s, s+len(org)), value=org,
                       weakness=["w5"], scenario="org", split="train", group=group)]
    # hard negative: capitalized legal/common word from actual para
    caps = list(re.finditer(r"(?<![.!?]\s)(?<!^)\b([A-ZÄÖÜÁČĎÉĚÍŇÓŘŠŤÚŮÝŽĽĹŔÔŁŚŹŻĆŃĂÂÎȘȚŐŰ][\wäöüáčďéěíňóřšťúůýžľĺŕôłśźżćńăâîșțőű-]{3,})\b", para))
    for m in caps[:1]:
        v = m.group(1)
        exs.append(_mk_example(lang=lang, source=source, answer="not_personal", state=context(para, m.start(1), m.end(1)), value=v,
                               weakness=["w5"], scenario="hard_negative", split="train", group=group))
    return exs


SCENARIOS = [
    "person_lead", "person_no_clue", "person_inflected", "person_later",
    "no_cue_header", "lookalike", "multipart", "fixed_shapes", "foreign_name", "org_neg", "person_consistency",
]
SCENARIO_FUNCS = {
    "person_lead": scen_person_lead,
    "person_no_clue": scen_person_no_clue,
    "person_inflected": scen_person_inflected,
    "person_later": scen_person_later_mention,
    "no_cue_header": scen_no_cue_header,
    "lookalike": scen_lookalike,
    "multipart": scen_multipart_address,
    "fixed_shapes": scen_fixed_shapes,
    "foreign_name": scen_foreign_name,
    "org_neg": scen_org_and_hard_negative,
    "person_consistency": scen_person_consistency,
}


def stats(examples: list[dict]) -> dict:
    out = {"total": len(examples), "by_lang": {}, "by_split": {}, "by_weakness": {}, "by_scenario": {}}
    for ex in examples:
        out["by_lang"][ex["lang"]] = out["by_lang"].get(ex["lang"], 0) + 1
        out["by_split"][ex["split"]] = out["by_split"].get(ex["split"], 0) + 1
        out["by_scenario"][ex["scenario"]] = out["by_scenario"].get(ex["scenario"], 0) + 1
        for w in ex.get("weakness", []):
            key = f"{ex['lang']}:{w}"
            out["by_weakness"][key] = out["by_weakness"].get(key, 0) + 1
    return out


def render_stats_table(examples: list[dict]) -> str:
    # compact table by language/weakness/split
    langs = sorted({ex["lang"] for ex in examples})
    weaks = sorted({w for ex in examples for w in ex.get("weakness", [])})
    splits = sorted({ex["split"] for ex in examples})
    lines = []
    lines.append("| lang | " + " | ".join(weaks) + " | " + " | ".join(splits) + " | total |")
    lines.append("|---|" + "|".join(["---"] * len(weaks)) + "|" + "|".join(["---"] * len(splits)) + "|---|")
    for lang in langs:
        row = [lang]
        for w in weaks:
            row.append(str(sum(1 for ex in examples if ex["lang"] == lang and w in ex.get("weakness", []))))
        for sp in splits:
            row.append(str(sum(1 for ex in examples if ex["lang"] == lang and ex["split"] == sp)))
        row.append(str(sum(1 for ex in examples if ex["lang"] == lang)))
        lines.append("| " + " | ".join(row) + " |")
    # totals
    row = ["**total**"]
    for w in weaks:
        row.append(str(sum(1 for ex in examples if w in ex.get("weakness", []))))
    for sp in splits:
        row.append(str(sum(1 for ex in examples if ex["split"] == sp)))
    row.append(str(len(examples)))
    lines.append("| " + " | ".join(row) + " |")
    return "\n".join(lines)
