# SPDX-License-Identifier: Apache-2.0
"""Join complete, synthetic R reports by case. No access to a runtime or trial."""
import argparse
import hashlib
import json
import random
from collections import defaultdict
from pathlib import Path


def load(file, suite):
    raw = Path(file).read_bytes()
    doc = json.loads(raw)
    small = suite == 'paired'
    rows = doc if small else doc['rows']
    assert rows and (small or len(rows) == doc['count'])
    result = {}
    for r in rows:
        if small:
            assert r['style'] in ('topic', 'paraphrase')
            assert r['target'] == (r['doc'] == r['q']) and r['adjacent'] == ((r['q'] ^ 1) == r['doc'])
            key = (r['dir'], r['doc'], r['q'], r['style'])
            assert not r['work'] or r['current']
            regime = 'target' if r['target'] else 'absent'
            topic, n = r['q'] // 2, r['n']
            hit = r['target'] and r['current'] and r['work']
            subjects = [regime, regime + '/' + r['style']]
            if r['adjacent']:
                subjects.append('adjacent')
        else:
            regime = r['regime']
            key = (r['direction'], r['size'], r['topic'], r['regime'], r['variant'])
            topic, n = r['topic'], r['delivered']
            hit = r['hit']
            subjects = [regime, regime + '/' + str(r['size'])]
            if regime.endswith('absent'):
                assert not hit
            if suite != 'plain':
                assert not hit or r['decision']
        direction = key[0]
        assert direction in ('zh-en', 'en-zh') and key not in result
        assert 0 <= r['bytes'] <= 1600 and (n == 0) == (r['bytes'] == 0) and n >= int(hit)
        result[key] = (topic, subjects, (int(hit), int(n > 0 and not hit), n, r['bytes']))
    if small:
        count = max(k[2] for k in result) + 1
        assert count in (24, 32)
        assert set(result) == {(d, doc, q, style)
                               for d in ('zh-en', 'en-zh') for doc in range(count)
                               for q in range(count) for style in ('topic', 'paraphrase')}
    else:
        assert len(result) == (2304 if suite == 'cards' else 5760)
    return hashlib.sha256(raw).hexdigest(), result


def cluster_interval(data, metric, samples):
    # Resample all variants and languages of the same query topic together.
    # Document pools overlap. This measures sensitivity to the topic mix,
    # not uncertainty on unseen users or a confidence bound for a release.
    rng = random.Random(554483)
    values = defaultdict(int)
    sizes = defaultdict(int)
    for topic, left, right in data:
        values[topic] += right[metric] - left[metric]
        sizes[topic] += 1
    group_size = set(sizes.values())
    assert len(group_size) == 1
    v = list(values.values())
    if not any(v):
        return [0, 0]
    effects = sorted(sum(rng.choices(v, k=len(v))) for _ in range(samples))
    return [round(100 * effects[i] / len(data), 2) for i in (samples // 40, samples * 39 // 40)]


def summarize(data):
    left, right = zip(*[(l, r) for _, l, r in data])
    report = dict(n=len(data), queryGroups=len(set(t for t, _, _ in data)))
    for i, metric in enumerate(['hit', 'wrong', 'entries', 'bytes']):
        change = [b[i] - a[i] for a, b in zip(left, right)]
        report[metric] = dict(before=sum(a[i] for a in left), after=sum(a[i] for a in right),
                              gained=sum(d > 0 for d in change), lost=sum(d < 0 for d in change))
        if i < 2:
            report[metric]['groupDeltaPP'] = cluster_interval(data, i, 2000)
    return report


def compare(before, after, suite):
    a, base = load(before, suite)
    b, candidate = load(after, suite)
    assert base.keys() == candidate.keys()
    by_group = defaultdict(list)
    for k, (topic, subjects, left) in base.items():
        new_topic, new_subjects, right = candidate[k]
        assert (topic, subjects) == (new_topic, new_subjects)
        for group in subjects:
            for direction in (k[0], 'both'):
                by_group[direction + '/' + group].append((topic, left, right))
    return dict(suite=suite, left=a, right=b, paired=len(base),
                groups={k: summarize(group) for k, group in sorted(by_group.items())})


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('run with assertions enabled')
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument('suite', choices=['paired', 'plain', 'links', 'cards'])
    cli.add_argument('before', type=Path)
    cli.add_argument('after', type=Path)
    args = cli.parse_args()
    print(json.dumps(compare(args.before, args.after, args.suite), indent=2))
