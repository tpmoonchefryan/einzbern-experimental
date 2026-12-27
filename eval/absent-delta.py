# SPDX-License-Identifier: Apache-2.0
"""Compare exactly the same 6,912 grouped synthetic queries. No transfer questions."""
import hashlib
import json
import pathlib
import sys
from itertools import product


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load(path):
    raw = pathlib.Path(path).read_bytes()
    doc = json.loads(raw)
    split = doc["split"]
    assert split in {"development", "validation"} and doc["condition"] in {"linked", "direct"}
    assert doc["budget"] == 1600
    absent = "absent" if split == "development" else "absent-validation"
    for key, name in [("source", split), ("absent", absent)]:
        expected = pathlib.Path(__file__).with_name(f"operational-{name}.tsv")
        assert doc[key] == digest(expected.read_bytes())
    rows = {}
    for row in doc["records"]:
        assert row["reversed"] is False
        key = tuple(row[k] for k in ("dir", "size", "first", "regime", "q", "style"))
        direction, size, start, category, q, _ = key
        assert all(type(n) is int for n in (size, start, q))
        assert key not in rows and type(row["related"]) is bool
        assert row["related"] == (category in {"action", "entity"} and start <= 2 * (q % 16) < start + size)
        ids = row["ids"]
        assert type(row["bytes"]) is int and 0 <= row["bytes"] <= doc["budget"] and bool(ids) == bool(row["bytes"])
        assert type(row["selected"]) is int and 0 <= row["selected"] <= 8
        assert len(set(ids)) == len(ids) <= 8 and all(type(i) is int and start <= i // 4 < start + size for i in ids)
        if doc["condition"] == "linked":
            assert all(i + 1 in ids for i in ids if i % 4 == 0)
        rows[key] = ids
    expected = set()
    for direction, size in product(("zh-en", "en-zh"), (2, 8, 16)):
        for start in range(0, 32, size):
            for q, style in product(range(start, start + size), ("topic", "wrapped", "conversational")):
                expected.add((direction, size, start, "present", q, style))
            for q, style in product(range(48), ("topic", "wrapped", "instructions")):
                kind = ("action", "entity", "unrelated")[q // 16]
                expected.add((direction, size, start, kind, q, style))
    assert len(expected) == 6912 and set(rows) == expected
    return (split, doc["condition"]), rows, digest(raw)


def summarize(left, right):
    groups = {}
    for key in sorted(left):
        direction, size, start, category, q, _ = key
        positive = category == "present"
        near = category in {"action", "entity"} and start <= 2 * (q % 16) < start + size
        labels = (["present"] if positive else ["absent", category if near else "distant"])
        for side in ("both", direction):
            for band in ("all", str(size)):
                for label in labels:
                    name = f"{side}/{band}/{label}"
                    group = groups.setdefault(name, {"n": 0, "metric": "cleanPair" if positive else "anyDelivery",
                        "before": 0, "after": 0, "added": 0, "removed": 0, "wrongGroup": [0, 0]})
                    group["n"] += 1
                    outcomes = []
                    for i, ids in enumerate((left[key], right[key])):
                        wrong = positive and any(ref // 4 != q for ref in ids)
                        group["wrongGroup"][i] += int(wrong)
                        outcomes.append(not wrong and {4 * q, 4 * q + 1} <= set(ids) if positive else bool(ids))
                    a, b = outcomes
                    group["before"] += a
                    group["after"] += b
                    group["added"] += b and not a
                    group["removed"] += a and not b
    assert [groups[f"both/all/{k}"]["n"] for k in ("present", "absent", "action", "entity", "distant")] == [
        576, 6336, 288, 288, 5760]
    return groups


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 3:
        raise SystemExit("Run without -O and pass two result files.")
    before, a, ha = load(sys.argv[1])
    after, b, hb = load(sys.argv[2])
    assert before == after
    split, condition = before
    print(json.dumps({"condition": condition, "split": split, "digests": [ha, hb], "metrics": summarize(a, b)}, indent=2))
