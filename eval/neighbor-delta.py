# SPDX-License-Identifier: Apache-2.0
"""Verify synthetic near-neighbor experiments. Never join on a score."""
from collections import Counter, defaultdict
from hashlib import sha256
from itertools import product
from pathlib import Path
import argparse
import json
import random


DIRECTIONS = ('en-zh', 'zh-en')
REGIMES = ('present', 'neighbor', 'distant')
STYLES = ('topic', 'conversational', 'wrapped')
SIZES = (2, 8, 16)
CONDITIONS = ('linked', 'mixed', 'personal', 'direct', 'unlinked', 'unmarked', 'small-budget')


def members(size, regime, q):
    if regime == 'neighbor':
        lo = q // (2 * size) * 2 * size
        return range(lo + 1 - q % 2, lo + 2 * size, 2)
    selected = q if regime == 'present' else (q + 16) % 32
    start = selected // size * size
    return range(start, start + size)


def read(path):
    raw = Path(path).read_bytes()
    doc = json.loads(raw)
    split, condition = doc['split'], doc['condition']
    assert split in ('development', 'validation', 'application', 'transfer') and condition in CONDITIONS
    fixture = Path(__file__).with_name('operational-' + split + '.tsv')
    assert sha256(fixture.read_bytes()).hexdigest() == doc['source']
    assert doc['budget'] == (310 if condition == 'small-budget' else 1600)
    samples = defaultdict(dict)
    for row in doc['records']:
        direction, size, regime, q, style = item = tuple(row[k] for k in ('dir', 'size', 'regime', 'q', 'style'))
        order, ids = row['reversed'], row['ids']
        assert type(order) is bool and order not in samples[item]
        assert type(q) is type(size) is int and q in range(32) and size in SIZES
        assert len(set(ids)) == len(ids) <= 8
        assert type(row['bytes']) is int and 0 <= row['bytes'] <= doc['budget']
        assert bool(row['bytes']) == bool(ids)
        assert type(row['selected']) is int and 0 <= row['selected'] <= 8
        for ref in ids:
            assert type(ref) is int and ref // 4 in members(size, regime, q)
            if ref % 4 == 0 and condition not in ('unlinked', 'direct'):
                assert ref + 1 in ids
        samples[item][order] = row
    assert set(samples) == set(product(DIRECTIONS, SIZES, REGIMES, range(32), STYLES))
    assert all(set(rows) == {False, True} for rows in samples.values())
    return (split, condition, doc['source']), sha256(raw).hexdigest(), samples


def flags(rows, q, regime, condition):
    pair = {4 * q, 4 * q + 1}
    refs = [x['ids'] for x in rows.values()]
    target = regime == 'present'
    hit = target and all(pair.issubset(r) for r in refs)
    delivered = any(refs)
    wrong = any(n // 4 != q and n % 4 != 3 for r in refs for n in r)
    return {k: int(v) for k, v in {
        'pair': hit, 'cleanPair': hit and not wrong,
        'includesNote': hit and condition != 'personal' and all(4 * q + 2 in r for r in refs),
        'wrongGroup': target and wrong,
        'nonemptyMiss': target and delivered and not hit,
        'missingTopicDelivery': not target and delivered,
        'personalNote': condition == 'personal' and any(n % 4 == 2 for r in refs for n in r),
        'auxiliary': any(n % 4 == 3 for r in refs for n in r),
        'orderSensitive': rows[False]['ids'] != rows[True]['ids'],
        'eitherEmpty': not all(refs),
    }.items()}


def summarize(rows, interval):
    values = {'n': len(rows)}
    for k in rows[0][1]:
        before = sum(a[k] for _, a, _ in rows)
        after = sum(b[k] for _, _, b in rows)
        gained = sum(b[k] > a[k] for _, a, b in rows)
        lost = sum(b[k] < a[k] for _, a, b in rows)
        stat = dict(before=before, after=after, gained=gained, lost=lost)
        if interval and k in ('cleanPair', 'wrongGroup', 'missingTopicDelivery'):
            cluster = Counter()
            for q, a, b in rows:
                cluster[q // 2] += b[k] - a[k]
            assert set(cluster) == set(range(16))
            totals = [cluster[i] for i in range(16)]
            rng = random.Random(582743)
            pp = sorted(sum(rng.choices(totals, k=16)) * 100 / len(rows) for _ in range(4000))
            stat['topicDeltaPP'] = [round(pp[i], 3) for i in [99, 3899]]
        values[k] = stat
    return values


def compare(left, right):
    config, a, old = read(left)
    actual, b, new = read(right)
    assert config == actual
    split, condition, fixture = config
    grouped = defaultdict(list)
    for key, pair in old.items():
        direction, size, regime, q, style = key
        row = (q, flags(pair, q, regime, condition), flags(new[key], q, regime, condition))
        for side in (direction, 'both'):
            for suffix in ('', f'/{size}', f'/{style}', f'/{size}/{style}'):
                grouped[side + '/' + regime + suffix].append(row)
    return dict(split=split, condition=condition, fixture=fixture, before=a, after=b,
                calls=2 * len(old), distinct=len(old),
                groups={k: summarize(v, k.startswith('both/') and k.count('/') == 1)
                        for k, v in sorted(grouped.items())})


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('run with assertions enabled')
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument('left', type=Path)
    cli.add_argument('right', type=Path)
    args = cli.parse_args()
    print(json.dumps(compare(args.left, args.right), indent=2))
