# Redaction gold set 2 (gold2) — independent second shard

Preregistered 2026-12-14 by Polar (PrismNoir researcher agent), before any
baseline run on this shard. Companion result note:
`state/results/88027ffe9085.md` in the PrismNoir repo.

## Provenance and independence (read before counting this shard)

- Author: Polar (AI researcher agent in the PrismNoir pod), 2026-12-14.
  The author of gold set 1 (`../gold/`) is not this author.
- Synthetic: every document, person, organisation, address, phone number
  and e-mail address below is invented. E-mail addresses use only
  `@example.com`. No real persons, no client data, no copied text.
- Not copied or rephrased from the 48 gold-1 documents or from the training
  templates in `models/gowa/convert.py` / `models/gowa/seed/`: entity names,
  document scenarios and sentences were written fresh for this shard.
  Common legal vocabulary (statute names, court names, contract furniture)
  inevitably overlaps with gold 1; similarity is measured in the census
  (shared PERSON/ORG surfaces and shared sentence 8-grams vs gold 1) and
  reported in the result note.
- NOT native-reviewed and NOT second-person reviewed yet. This is an
  explicit limitation: per `../README.md` ("a second person reviews a
  sample before the numbers count") this shard cannot count toward the
  release gate until a native/second-person review happens. It is a
  draft independent shard, not a passed gate.
- IDs carry valid checksums generated with `../make_ids.py` (same policy
  as gold 1). File layout, inline markup `[[KIND|tags|surface]]`, kinds and
  tags match gold 1 exactly.
- Document ids use the `-1NN` range (`de-101`, `de-102`, ...) so this shard
  can never be confused with gold-1 ids (`de-001`...`de-010`).

## Coverage quotas (preregistered; deviations recorded in the result note)

Structure: 2 documents per language x 8 languages (de/en/cs/sk/pl/ro/hu/fr)
= 16 documents. Each document: 150-600 plain words (validator rule),
at least 8 NOT (lookalike) spans, at least one split-line address or
multi-part name (w6), at least one foreign name (w9), at least two
lowercase/no-clue mentions (w1), at least two inflected mentions (w2).

Totals over the shard (scaled from gold 1's quotas for 48 docs to 16 docs,
i.e. roughly one third, with w1/w9 floors kept):

| tag | meaning | quota |
|---|---|---|
| w1 | no clue / lowercase | >= 24 |
| w2 | inflected form | >= 32 |
| w3 | later mention / initials | >= 48 |
| w4 | no cue context (table/header/signature/ALL CAPS) | >= 32 |
| w5 | lookalike kinds on entities (NOT spans carry no tags) | >= 32 |
| w6 | boundary / multi-part / split over lines | >= 24 |
| w8 | fixed shapes (IBAN, e-mail, phone, IDs, DOB) | >= 64 |
| w9 | foreign name | >= 16 |
| NOT | lookalikes that must stay visible | >= 128 (8/doc) |
| entities (non-NOT/OPT) | | >= 320 |

Deviation note (w7): there is no w7. The weakness table in `../README.md`
and the tag sets in `../validate_gold.py` / `../run.js` define exactly
w1-w6, w8, w9. "w1-w9" in task language is read as "all defined weakness
tags".

## Doctypes (2 per language)

de-101 contract, de-102 minutes; en-101 lease, en-102 email_thread;
cs-101 employment, cs-102 power_of_attorney; sk-101 statement_of_claim,
sk-102 lease; pl-101 invoice, pl-102 minutes; ro-101 employment,
ro-102 lease; hu-101 lease, hu-102 statement_of_claim;
fr-101 power_of_attorney, fr-102 minutes.

## Validation

`../validate_gold.py` hard-codes `gold/` and gold 1's 48-document quotas,
so it cannot validate this shard as-is. The census script
(`88027ffe9085-census.py`, PrismNoir `state/results/`) reuses the same
checks (markup, kinds/tags, word counts, NOT>=8, unmarked-repeat scan,
checksum validation via `../make_ids.py`) with only the directory,
expected-document counts (2/language) and the quotas above changed.
Baseline: `node ../run.js --gold .` with no `--model` (v1 + candidates;
oracle printed by the runner is the harness ceiling, not shipped v1).
Never train on this shard.
