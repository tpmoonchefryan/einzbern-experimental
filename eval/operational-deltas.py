# SPDX-License-Identifier: Apache-2.0
"""Compare fully paired operational R runs. Collapse reversed document order."""
from collections import defaultdict
from hashlib import sha256
from itertools import product
from pathlib import Path
import argparse
import json
import random


DIRECTIONS = ['en-zh', 'zh-en']
STYLES = ['topic', 'paraphrase']
TESTS = ['full', 'competition', 'without-card', 'without-summary', 'unlinked']


def read(path):
    raw = path.read_bytes()
    rows = json.loads(raw)
    assert len(rows) == 4096
    kind = rows[0]['test']
    assert kind in TESTS
    identity = rows[0].get('split')
    if identity is not None:
        assert identity in ('development', 'validation', 'application')
        fixture = Path(__file__).with_name('operational-' + identity + '.tsv')
        assert sha256(fixture.read_bytes()).hexdigest() == rows[0]['fixture']
    else:
        assert not any('fixture' in r or 'deliveredRefs' in r for r in rows)
    both = kind == 'competition'
    pool = (8 if both else 3 if kind == 'without-card' else 4)
    seen = set()
    groups = defaultdict(dict)
    for r in rows:
        d, doc, q, style = (r[k] for k in ('dir', 'doc', 'q', 'style'))
        assert r.get('split') == identity and r.get('fixture') == rows[0].get('fixture')
        if identity is not None:
            assert len(r['deliveredRefs']) == 64 and len(bytes.fromhex(r['deliveredRefs'])) == 32
        assert type(doc) is type(q) is int and r['test'] == kind and r['indexed'] == pool
        key = (d, doc, q, style)
        assert key not in seen
        seen.add(key)
        assert r['adjacent'] is (q == (doc ^ 1))
        target = q == doc or (both and q == (doc ^ 1))
        assert r['target'] is target
        assert all(type(r[k]) is bool for k in ('work', 'current', 'card'))
        assert not r['work'] or r['current'] or kind == 'unlinked'
        assert kind != 'without-card' or not r['card']
        assert all(type(r[k]) is int for k in ('n', 'selected', 'unrelated', 'bytes'))
        assert 0 <= r['bytes'] <= 1600 and (r['n'] == 0) == (r['bytes'] == 0)
        assert 0 <= r['n'] <= pool and 0 <= r['selected'] <= pool
        assert 0 <= r['unrelated'] <= r['n']
        assert r['n'] == r['work'] + r['current'] + r['card'] + r['unrelated']
        if 'foreign' in r:
            assert type(r['foreign']) is int and 0 <= r['foreign'] <= r['unrelated']
            assert (both and target) or r['foreign'] == 0
        group = (d, doc // 2 if both else doc, q, style)
        groups[group][doc % 2 if both else 0] = r
    assert seen == set(product(DIRECTIONS, range(32), range(32), STYLES))
    assert all(len(g) == (2 if both else 1) for g in groups.values())
    assert len({('foreign' in r) for r in rows}) == 1
    return (kind, identity), sha256(raw).hexdigest(), groups


def measures(rows):
    target = rows[0]['target']
    # Missing topics are wrong if *either* ordering injected a result. A
    # correct target must include both records under *both* orderings.
    pair = all(r['current'] and r['work'] for r in rows)
    sample = {k: int(v) for k, v in {
        'hit': target and pair,
        'hitWithCard': target and pair and all(r['card'] for r in rows),
        'unwanted': not target and any(r['n'] for r in rows),
        'otherWhenPresent': target and any(r['n'] and not (r['current'] and r['work']) for r in rows),
        'extraWhenPresent': target and any(r['unrelated'] for r in rows),
        'empty': all(r['n'] == 0 for r in rows),
        'orderDependent': len({(r['n'], r['bytes'], r['selected'], r.get('deliveredRefs'),
            *((r['work'], r['current'], r['card']) if target else ())) for r in rows}) > 1,
    }.items()}
    sample['entries'] = sum(r['n'] for r in rows) / len(rows)
    sample['bytes'] = sum(r['bytes'] for r in rows) / len(rows)
    if 'foreign' in rows[0]:
        sample['foreign'] = int(any(r['foreign'] for r in rows))
    return sample


def summarize(rows, intervals):
    report = dict(n=len(rows))
    for k in sorted(set(rows[0][1]) & set(rows[0][2])):
        before = [a[k] for _, a, b in rows]
        after = [b[k] for _, a, b in rows]
        report[k] = dict(before=sum(before), after=sum(after),
                         gained=sum(b > a for a, b in zip(before, after)),
                         lost=sum(b < a for a, b in zip(before, after)))
        if not intervals or k not in ('hit', 'unwanted'):
            continue
        # Keep near topics, directions, prompts and candidate orders together.
        # This is sensitivity to query composition, not a release interval.
        clusters = defaultdict(int)
        for topic, a, b in rows:
            clusters[topic] += b[k] - a[k]
        assert len(clusters) == 16
        rng = random.Random(581009)
        values = [clusters[q] for q in range(16)]
        draws = sorted(100 * sum(rng.choices(values, k=16)) / len(rows) for _ in range(4000))
        report[k]['topicDeltaPP'] = [round(draws[n], 3) for n in (99, 3899)]
    return report


def compare(before, after):
    (kind, identity), left, a = read(before)
    (name, split), right, b = read(after)
    assert kind == name and identity == split and a.keys() == b.keys()
    results = defaultdict(list)
    for key in sorted(a):
        d, doc, q, style = key
        old = [a[key][i] for i in sorted(a[key])]
        new = [b[key][i] for i in sorted(b[key])]
        mode = 'target' if old[0]['target'] else 'absent'
        groups = [mode, mode + '/' + style]
        if kind != 'competition' and old[0]['adjacent']:
            groups.append('nearAbsent')
        for direction, group in product((d, 'both'), groups):
            results[direction + '/' + group].append((q // 2, measures(old), measures(new)))
    return dict(test=kind, split=identity, before=left, after=right, callsPerRun=4096, distinct=len(a),
                groups={k: summarize(v, k.startswith('both/')) for k, v in sorted(results.items())})


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('run with assertions enabled')
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument('before', type=Path)
    cli.add_argument('after', type=Path)
    args = cli.parse_args()
    print(json.dumps(compare(args.before, args.after), indent=2))
