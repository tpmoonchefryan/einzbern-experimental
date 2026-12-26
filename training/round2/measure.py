# SPDX-License-Identifier: Apache-2.0
"""Blind full-pool rankings, dev-only calibration and paired, project-clustered evaluation."""
import argparse
from collections import Counter, defaultdict
import math
from pathlib import Path
import sys

import numpy as np

from check import fetch, pairs
from common import REV, check, digest, load, write

MODES = ('cosine', 'fusion', 'lexical')
LIMIT = .10


def vectors(path, task):
    with np.load(path, allow_pickle=False) as z:
        check(str(z['source']) == digest(task), 'wrong embedding set')
        q, d, model = z['queries'], z['docs'], str(z['model'])
    for mat, n in ((q, len(task['queries'])), (d, len(task['docs']))):
        check(mat.shape == (n, 384) and np.isfinite(mat).all() and
              np.allclose(np.linalg.norm(mat, axis=1), 1, atol=1e-3), 'invalid encoding')
    return q, d, model


def rank(root, split, name, path, out):
    # Reads inputs only. No pool sampling and no selection based on labels.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'runtime'))
    import cpu
    task = fetch(root, split, name)
    q, d, model = vectors(path, task)
    docs = [dict(text=s) for s in task['docs']]
    index = cpu.LexicalIndex(docs)
    result = []
    for r, vector in zip(task['queries'], q):
        subset = r['pool']
        ids = np.arange(len(docs)) if subset is None else np.array(subset)
        scores = (d if subset is None else d[ids]) @ vector
        lex, symbols, supported = index.score(r['text'], subset)
        fused = cpu.fusion_scores(scores, lex, symbols)
        modes = {}
        for kind, values in zip(MODES, (scores, fused, lex)):
            pos = np.argsort(-values, kind='stable')[:3]
            top = ids[pos].tolist()
            if kind == 'cosine':
                visible = top
                confidence = float(scores[pos[0]])
            else:
                matched = index.matches(r['text'], top) if supported else []
                visible = (top if matched else []) if task['track'] == 'R' else matched
                confidence = float(values[pos[0]] if kind == 'lexical' else scores[pos[0]])
            modes[kind] = dict(raw=top, supported=visible, conf=confidence)
        result.append(dict(id=r['id'], modes=modes))
    write(out, dict(source=digest(task), split=split, name=name, model=model, rows=result))


def validated(root, pred, mode):
    task, answers = pairs(root, pred['split'], pred['name'])
    check(pred['source'] == digest(task) and len(task['queries']) == len(pred['rows']), 'missing predictions')
    result = []
    for inp, row in zip(task['queries'], pred['rows']):
        check(row['id'] == inp['id'] and set(row) == {'id', 'modes'} and set(row['modes']) == set(MODES),
              'misaligned output or unapproved action')
        candidate = row['modes'][mode]
        top, visible = candidate['raw'], candidate['supported']
        check(set(candidate) == {'raw', 'supported', 'conf'} and len(set(top)) == len(top) == 3
              and all(type(i) is int and 0 <= i < len(task['docs']) and
                      (inp['pool'] is None or i in inp['pool']) for i in top)
              and visible == [i for i in top if i in visible] and math.isfinite(candidate['conf']),
              'invalid or ineligible prediction')
        result.append(dict(**answers[inp['id']], **candidate))
    return result


def calibrate(root, pred, mode, out):
    check(pred['split'] == 'dev' and '.history' not in pred['name'], 'development only')
    rows = validated(root, pred, mode)
    by_conf = defaultdict(list)
    no_match = sum(not r['gold'] for r in rows)
    check(no_match > 0 and no_match < len(rows), 'missing controls')
    for row in rows:
        by_conf[row['conf']].append(row)
    check(by_conf, 'no predictions')
    hits, errors, best = 0, 0, (0, 0, math.nextafter(max(by_conf), math.inf))
    for conf in sorted(by_conf, reverse=True):
        for row in by_conf[conf]:
            hits += bool(set(row['gold']) & set(row['supported']))
            errors += not row['gold'] and bool(row['supported'])
        if errors / no_match > LIMIT:
            break
        best = max(best, (hits, -errors, conf))
    write(out, dict(track=pred['name'], model=pred['model'], mode=mode, conf=best[2],
                    dev=digest(pred), hits=best[0], false_suggestions=-best[1], negatives=no_match))


def outcomes(root, pred, mode, gate=None):
    threshold = -math.inf
    if gate:
        check(gate['model'] == pred['model'] and gate['mode'] == mode and
              gate['track'] == pred['name'].split('.')[0] and math.isfinite(gate['conf']), 'threshold mismatch')
        threshold = gate['conf']
    rows = validated(root, pred, mode)
    for r in rows:
        r['out'] = r['supported'] if r['conf'] >= threshold else []
        for field, dest in [('raw', 'pre'), ('out', 'hit')]:
            r[dest] = int(bool(set(r[field]) & set(r['gold'])))
    return rows


def metrics(rows):
    pos = [r for r in rows if r['gold']]
    neg = [r for r in rows if not r['gold']]
    by_group = defaultdict(list)
    top = Counter()
    relations = defaultdict(list)
    facets = defaultdict(list)
    for r in pos:
        by_group[r['group']].append(r)
        top[r['raw'][0]] += 1
        facets[r['facet']].append(r['hit'])
        for i, relation in zip(r['gold'], r['relation']):
            relations[relation].append(i in r['out'])
    swaps = []
    for group in by_group.values():
        for i, r in enumerate(group):
            other = group[(i + 1) % len(group)]
            if set(other['gold']).isdisjoint(r['gold']):
                swaps.append(other['raw'][0] in r['gold'])
    mean = lambda a: float(np.mean(a)) if a else None
    return dict(positive=len(pos), negative=len(neg), groups=len(by_group),
                before=mean([r['pre'] for r in pos]), hit3=mean([r['hit'] for r in pos]),
                coverage=mean([bool(r['out']) for r in pos]),
                recall3=mean([len(set(r['gold']) & set(r['out'])) / len(r['gold']) for r in pos]),
                precision3=mean([i in r['gold'] for r in rows for i in r['out']]),
                false_offer=mean([bool(r['out']) for r in neg]), swap_stuck=mean(swaps), swaps=len(swaps),
                max_top1=max(top.values()) / len(pos) if pos else None,
                by_relation={k: [sum(v), len(v)] for k, v in relations.items()},
                by_facet={k: [sum(v), len(v)] for k, v in facets.items()})


def compare(candidate, reference):
    check(len(candidate) == len(reference), 'unpaired')
    clusters = defaultdict(list)
    for a, b in zip(candidate, reference):
        check(a['group'] == b['group'] and a['gold'] == b['gold'], 'unpaired targets')
        if a['gold']:
            clusters[a['group']].append(a['hit'] - b['hit'])
    check(clusters, 'no positives')
    units = np.array([(sum(x), len(x)) for x in clusters.values()])
    picks = np.random.default_rng(42).integers(len(units), size=(5000, len(units)))
    resample = units[picks].sum(axis=1)
    ci = np.percentile(resample[:, 0] / resample[:, 1], [2.5, 97.5])
    flat = [x for v in clusters.values() for x in v]
    return dict(delta=float(np.mean(flat)), ci95=ci.tolist(), gains=flat.count(1), losses=flat.count(-1))


def report(root, pred, mode, gate=None, base=None, base_gate=None, base_mode=None):
    current = outcomes(root, pred, mode, gate)
    scores = metrics(current)
    result = dict(name=pred['name'], split=pred['split'], mode=mode, model=pred['model'],
                  digest=digest(pred), calibration=digest(gate), metrics=scores,
                  eligible_for_deployment=False, evidence='diagnostic')
    if base:
        check(base['source'] == pred['source'] and base['split'] == pred['split']
              and base['name'] == pred['name'], 'different evaluation sets')
        prior = outcomes(root, base, base_mode or mode, base_gate)
        ref = metrics(prior)
        delta = compare(current, prior)
        result.update(paired=delta, reference=ref, reference_model=base['model'], reference_digest=digest(base))
        if (pred['split'] == 'test' and '.history' not in pred['name'] and gate and base_gate
                and base['model'] == REV and pred['model'] != REV and mode == (base_mode or mode) and scores['groups'] >= 100
                and scores['swaps'] and scores['negative'] >= 100):
            gates = dict(improvement=delta['delta'] >= .02 and delta['ci95'][0] > 0,
                         no_collapse=scores['max_top1'] <= .02 and scores['swap_stuck'] <= .03,
                         coverage=scores['coverage'] >= max(.50, ref['coverage'] - .02),
                         before=scores['before'] >= ref['before'] - .01,
                         recall=scores['recall3'] >= ref['recall3'] - .01,
                         no_match=scores['false_offer'] <= min(LIMIT, ref['false_offer'] + .01),
                         subgroups=all(v[0] / v[1] >= ref[key][k][0] / v[1] - .03
                                       for key in ('by_facet', 'by_relation')
                                       for k, v in scores[key].items() if v[1] >= 50))
            result.update(gates=gates, evidence='synthetic_screen_pass' if all(gates.values()) else 'failed')
    return result


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('action', choices=('rank', 'calibrate', 'score'))
    p.add_argument('data', type=Path)
    p.add_argument('input', type=Path)
    p.add_argument('out', type=Path)
    p.add_argument('--name')
    p.add_argument('--split', choices=('dev', 'test'), default='dev')
    p.add_argument('--mode', choices=MODES, default='cosine')
    p.add_argument('--gate', type=Path)
    p.add_argument('--base', type=Path)
    p.add_argument('--base-mode', choices=MODES)
    p.add_argument('--base-gate', type=Path)
    a = p.parse_args()
    if a.action == 'rank':
        rank(a.data, a.split, a.name, a.input, a.out)
    elif a.action == 'calibrate':
        calibrate(a.data, load(a.input), a.mode, a.out)
    else:
        write(a.out, report(a.data, load(a.input), a.mode, a.gate and load(a.gate),
                            a.base and load(a.base), a.base_gate and load(a.base_gate), a.base_mode))
