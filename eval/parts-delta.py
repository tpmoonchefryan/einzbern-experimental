# SPDX-License-Identifier: Apache-2.0
"""Reconstruct the complete bilingual substitution grid; score actual delivered IDs."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
import pathlib
import re
import sys


def groups():
    for domain in range(8):
        for anchor, pair in product(range(4), [0, 2]):
            offset = 16 * domain
            same = [offset + 4 * anchor + j for j in range(4)]
            alternate = [offset + 4 * (anchor ^ 1) + j for j in range(4)]
            varying = [offset + 4 * j + anchor for j in range(4)]
            yield domain, "action", same[pair:pair + 2], same
            yield domain, "object", varying[pair:pair + 2], varying
            yield domain, "split", [same[pair], alternate[pair + 1]], same[pair:pair+2] + alternate[pair:pair+2]


def table(path):
    data = pathlib.Path(path).read_bytes()
    doc = json.loads(data)
    assert doc["split"] in ("development", "check")
    assert doc["relation"] in ("linked", "direct") and doc["form"] in ("plain", "label")
    assert re.fullmatch("[a-f0-9]{64}", doc["installTreeDigest"])
    fixture = pathlib.Path(__file__).with_name("task-parts-" + doc["split"] + ".tsv")
    assert doc["fixture"] == sha256(fixture.read_bytes()).hexdigest()
    assert doc["budget"] == 1600
    rows = {}
    for row in doc["rows"]:
        key = tuple(row[k] for k in ("index", "q", "lang", "style", "reverse"))
        assert all(type(x) is int for x in key[:3]) and type(key[4]) is bool and key not in rows
        assert type(row["bytes"]) is int and 0 <= row["bytes"] <= 1600
        assert type(row["selected"]) is int and 0 <= row["selected"] <= 8
        ids = row["ids"]
        assert isinstance(ids, list) and len(set(ids)) == len(ids) <= 8 and bool(ids) == bool(row["bytes"])
        assert all(type(ref) is int for ref in ids)
        if doc["relation"] == "linked":
            assert all(ref + 1 in ids for ref in ids if ref % 4 == 0)
        rows[key] = ids
    outcomes = {}
    for index, (domain, axis, docs, probes) in enumerate(groups()):
        for q, lang, style in product(probes, range(2), ("topic", "alias", "lookup")):
            values = [rows.pop((index, q, lang, style, order)) for order in (False, True)]
            refs = [ref for group in values for ref in group]
            assert all(ref // 4 in docs for ref in refs)
            direction = ("en-zh", "zh-en")[lang]
            positive = q in docs
            target = {4*q, 4*q + 1}
            wrong = positive and any(ref // 4 != q or ref % 4 == 3 for ref in refs)
            hit = positive and not wrong and all(target.issubset(sample) for sample in values)
            outcomes[index, q, lang, style] = (
                ("present" if positive else "absent", axis, direction, style, str(domain)),
                {"cleanPair": hit, "wrong": wrong, "nonempty": bool(refs),
                 "partial": positive and not wrong and not hit and bool(refs),
                 "orderSensitive": values[0] != values[1]})
    assert not rows and len(outcomes) == 4608
    keys = ("fixture", "split", "relation", "form")
    return ({k: doc[k] for k in keys}, outcomes,
            dict(sha256=sha256(data).hexdigest(), tree=doc["installTreeDigest"], version=doc["version"]))


def delta(before, after):
    config, a, source = table(before)
    candidate, b, result = table(after)
    assert config == candidate and a.keys() == b.keys()
    totals = {}
    for key in a:
        labels, old = a[key]
        assert labels == b[key][0]
        new = b[key][1]
        status, axis, direction, style, domain = labels
        for subset in ("all", axis, direction, style, "domain-" + domain):
            bucket = totals.setdefault(f"{status}/{subset}", {"n": 0})
            bucket["n"] += 1
            for field, u in old.items():
                v = new[field]
                bucket.setdefault(field, Counter()).update(
                    dict(before=int(u), after=int(v), gained=int(v and not u), lost=int(u and not v)))
    for label in ("present", "absent"):
        assert totals[label + "/all"]["n"] == 2304
        for axis in ("action", "object", "split"):
            assert totals[label + "/" + axis]["n"] == 768
    return {**config, "left": source, "right": result, "callsEach": 9216, "groups": totals}


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 3:
        raise SystemExit("Pass two complete runs. Do not disable assertions.")
    print(json.dumps(delta(sys.argv[1], sys.argv[2]), indent=2))
