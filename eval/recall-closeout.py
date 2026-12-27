# SPDX-License-Identifier: Apache-2.0
"""Freeze and rescore the published .5 R development counterexamples, offline."""
from collections import Counter, defaultdict
from hashlib import sha256
from itertools import product
from pathlib import Path
import argparse
import gzip
import json
import math
import re
import runpy
import tempfile


HERE = Path(__file__).resolve().parent
PARTS = runpy.run_path(str(HERE / 'parts-delta.py'))
FIELDS = ('relation', 'form', 'index', 'q', 'lang', 'style')


def digest(raw):
    return sha256(raw).hexdigest()


def load(path):
    return json.loads(Path(path).read_bytes())


def write(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def identity(row):
    return tuple(row[k] for k in FIELDS)


def archive(root, manifest, name):
    item = manifest[name]
    assert re.fullmatch(r'[a-f0-9]{64}\.gz', item['file'])
    candidates = [root / 'verified-transfer' / item['file'], root.parent / 'incoming' / item['file']]
    path = next((p for p in candidates if p.is_file()), None)
    assert path is not None, f'missing authorized delivered archive: {name}'
    packed = path.read_bytes()
    assert len(packed) == item['bytes'] and digest(packed) + '.gz' == item['file']
    raw = gzip.decompress(packed)
    assert len(raw) == item['raw'] <= 3_000_000 and digest(raw) == item['source']
    return raw, dict(name=name, archive=str(path.relative_to(root.parents[3])),
                     sha256=digest(raw), packedSha256=digest(packed), bytes=len(raw))


def ordered_rows(doc):
    rows = defaultdict(dict)
    for row in doc['rows']:
        key = tuple(row[k] for k in ('index', 'q', 'lang', 'style'))
        assert row['reverse'] not in rows[key]
        rows[key][row['reverse']] = {k: row[k] for k in ('ids', 'bytes', 'selected', 'reason')}
    assert len(rows) == 4608 and all(set(r) == {False, True} for r in rows.values())
    return rows


def flags(rows, q, positive):
    assert len(rows) == 2
    refs = [r['ids'] for r in rows]
    target = {4 * q, 4 * q + 1}
    wrong = positive and any(ref // 4 != q or ref % 4 == 3 for ids in refs for ref in ids)
    complete = positive and not wrong and all(target.issubset(ids) for ids in refs)
    return dict(positive=positive, complete=complete, wrong=wrong,
                nonempty=any(refs), partial=positive and not wrong and not complete and any(refs),
                orderSensitive=refs[0] != refs[1])


def build(root, output):
    root, output = Path(root).resolve(), Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    published = load(root / 'full-grid.json')
    assert published['developmentOnly'] and published['conditions'] == 24 and published['calls'] == 221184
    first = load(root.parent / 'operator/r-parts-dev-manifest.json')
    full = load(root / 'mirror-check.json')['manifest']
    anchors = load(root / 'first-pair.json')['versions']
    matrix = list(PARTS['groups']())
    ledger, sources, replay_sources, policies = [], [], [], {}
    strata = defaultdict(Counter)
    totals = Counter()
    with tempfile.TemporaryDirectory(prefix='verify-archives-', dir=output) as temp:
        for policy, relation, form in product(('fusion', 'assisted', 'lora'), ('linked', 'direct'), ('label', 'plain')):
            pair, data, outcomes = {}, {}, {}
            for version in ('x4', 'x5'):
                reused = policy == 'fusion' and relation == 'linked' and form == 'label'
                name = 'parts-linked-' + version + '.json' if reused else f'{version}-{policy}-{relation}-{form}.json'
                raw, source = archive(root, first if reused else full, name)
                sources.append(source)
                if policy == 'fusion':
                    replay_sources.append(source)
                path = Path(temp) / name
                path.write_bytes(raw)
                config, scored, meta = PARTS['table'](path)
                doc = json.loads(raw)
                assert config == dict(fixture=digest((HERE / 'task-parts-development.tsv').read_bytes()),
                                      split='development', relation=relation, form=form)
                assert doc.get('policy', 'fusion') == policy
                assert meta['tree'] == anchors[version]['tree'] and meta['version'] == anchors[version]['version']
                pair[version] = path
                data[version] = ordered_rows(doc)
                outcomes[version] = scored
            recomputed = PARTS['delta'](pair['x4'], pair['x5'])
            assert recomputed['groups'] == published['groups'][f'{policy}-{relation}-{form}']
            policies[f'{policy}-{relation}-{form}'] = {
                key:recomputed['groups'][key] for key in ('present/all', 'absent/all')}
            if policy != 'fusion':
                continue
            for key, old in data['x4'].items():
                index, q, lang, style = key
                domain, axis, docs, _ = matrix[index]
                positive = q in docs
                before = [old[order] for order in (False, True)]
                after = [data['x5'][key][order] for order in (False, True)]
                a, b = flags(before, q, positive), flags(after, q, positive)
                error = 'lost_hit' if a['complete'] and not b['complete'] else (
                    'new_false_delivery' if not positive and not a['nonempty'] and b['nonempty'] else None)
                labels = ['all', 'direction/' + ('en-zh', 'zh-en')[lang], 'axis/' + axis,
                          'relation/' + relation, 'form/' + form, 'style/' + style, 'domain/' + str(domain)]
                for label in labels:
                    bucket = strata[label]
                    bucket['positive' if positive else 'negative'] += 1
                    bucket['beforeComplete'] += a['complete']
                    bucket['afterComplete'] += b['complete']
                    bucket['beforeFalseDelivery'] += not positive and a['nonempty']
                    bucket['afterFalseDelivery'] += not positive and b['nonempty']
                    if error:
                        bucket[error] += 1
                if not error:
                    continue
                totals[error] += 1
                after_reasons = list(dict.fromkeys(r['reason'] for r in after))
                missing = {'action': 'requested_action_absent', 'object': 'requested_object_absent',
                           'split': 'requested_components_split_between_works'}[axis]
                disposition = 'empty' if not b['nonempty'] else 'wrong_group' if b['wrong'] else 'partial'
                ledger.append(dict(relation=relation, form=form, index=index, q=q, lang=lang, style=style,
                    error=error, domain=domain, axis=axis, docs=docs, before=before, after=after,
                    observedOutcome=disposition if positive else missing,
                    observedSelection=after_reasons,
                    mechanism='unknown: archived rows do not contain the numeric comparison proof'))
    assert totals == dict(lost_hit=115, new_false_delivery=68)
    assert strata['all']['afterComplete'] == 1410 and strata['all']['afterFalseDelivery'] == 116
    assert strata['all']['positive'] == strata['all']['negative'] == 9216
    assert len({identity(row) for row in ledger}) == len(ledger) == 183
    fixture = digest((HERE / 'task-parts-development.tsv').read_bytes())
    cases = dict(schemaVersion='einzbern.recall-closeout-cases.v1', split='development', fixture=fixture,
                 budget=1600, sources=replay_sources, cases=ledger)
    write(output / 'frozen-cases.json', cases)
    grouped = {}
    for error in ('lost_hit', 'new_false_delivery'):
        rows = [r for r in ledger if r['error'] == error]
        unique = {tuple(r[k] for k in ('index', 'q', 'lang', 'style')) for r in rows}
        grouped[error] = dict(conditions=len(rows), uniqueQuestionConditions=len(unique),
            repeatedAcrossRelationAndTitle=len(rows) - len(unique),
            outcomes=dict(Counter(r['observedOutcome'] for r in rows)),
            selection=dict(Counter(reason for r in rows for reason in r['observedSelection'])))
    result = dict(schemaVersion='einzbern.recall-closeout-classification.v1',
        candidateScope='published development snapshots only; not the merged closeout candidate',
        frozenCases=digest((output / 'frozen-cases.json').read_bytes()), rows=183, callsToReplay=366,
        comparedCalls=221184, fusionComparedCalls=73728, questionConditionsPerVersion=18432, sources=sources,
        historicalPolicies=policies,
        strata={k:dict(v) for k, v in sorted(strata.items())}, errors=grouped,
        coverage=dict(languageDirections='both', actionObjectAxes='action/object/split',
            titles='plain/label', relation='linked/direct', order='forward/reverse', budget=1600,
            personal='not present in this counterexample matrix', mark='exact project card tag only',
            unlinked='separate control required', shortBudget='separate 310-byte replay required',
            independentGeneralization='unknown; previously read validation sets are regression only'),
        conclusions=dict(thresholds='unchanged', dailyDefault='unchanged',
            causalAttribution='unknown where the original numeric proof was not retained',
            fixedCounterexamples='unknown until a merged candidate replay is supplied'))
    write(output / 'classification.json', result)
    print(json.dumps(dict(output=str(output), errors=dict(totals), callsToReplay=366,
                          casesSha256=result['frozenCases']), ensure_ascii=False))


def read_run(path):
    raw = Path(path).read_bytes()
    doc = json.loads(raw)
    assert doc['schemaVersion'] == 'einzbern.recall-closeout-run.v1' and doc['split'] == 'development'
    assert doc['policy'] in ('frozen', 'lora', 'assisted', 'fusion')
    assert re.fullmatch('[a-f0-9]{40}([a-f0-9]{24})?', doc['candidate'])
    assert type(doc['budget']) is int and 0 < doc['budget'] <= 1600
    assert re.fullmatch('[a-f0-9]{64}', doc['cases'])
    assert doc['fixture'] == digest((HERE / 'task-parts-development.tsv').read_bytes())
    assert doc['sourceFiles'] and all(re.fullmatch('[a-f0-9]{64}', value) for value in doc['sourceFiles'].values())
    assert len(doc['rows']) == 366
    rows = defaultdict(dict)
    samples = list(PARTS['groups']())
    previous_projection = None
    for position, row in enumerate(doc['rows']):
        key = identity(row)
        assert type(row['reverse']) is bool and row['reverse'] not in rows[key]
        assert type(row['bytes']) is int and 0 <= row['bytes'] <= doc['budget']
        assert len(row['ids']) == len(set(row['ids'])) <= 8 and bool(row['ids']) == bool(row['bytes'])
        assert all(type(i) is int for i in row['ids'])
        domain, axis, docs, probes = samples[row['index']]
        assert row['q'] in probes and row['domain'] == domain and row['axis'] == axis
        assert row['direction'] == ('en-zh', 'zh-en')[row['lang']]
        assert all(ref // 4 in docs for ref in row['ids'])
        if row['relation'] == 'linked':
            assert all(ref + 1 in row['ids'] for ref in row['ids'] if ref % 4 == 0)
        assert math.isfinite(row['elapsedMs']) and row['elapsedMs'] >= 0
        assert row['modelMs'] is None or (math.isfinite(row['modelMs']) and row['modelMs'] >= 0)
        projection = tuple(row[k] for k in ('relation', 'form', 'index', 'lang', 'reverse'))
        phase = 'process-first' if position == 0 else (
            'projection-reuse' if projection == previous_projection else 'projection-first')
        assert row['phase'] == phase
        previous_projection = projection
        rows[key][row['reverse']] = row
    assert len(rows) == 183 and all(set(r) == {False, True} for r in rows.values())
    measured = latency(doc['rows'])
    assert measured.keys() == doc['latency'].keys()
    for key, summary in measured.items():
        assert summary.keys() == doc['latency'][key].keys()
        assert all(math.isclose(value, doc['latency'][key][field], rel_tol=1e-12, abs_tol=1e-12)
                   for field, value in summary.items())
    doc['latency'] = measured
    return doc, rows, digest(raw)


def statistics(values):
    assert values and all(math.isfinite(value) and value >= 0 for value in values)
    ordered = sorted(values)
    return dict(n=len(values), mean=sum(values) / len(values),
                **{f'p{int(p * 100)}':ordered[math.ceil(p * len(values)) - 1] for p in (.5, .95, .99)},
                max=ordered[-1])


def latency(rows):
    groups = defaultdict(list)
    for row in rows:
        for key in ('all', row['phase'], 'direction/' + row['direction'], 'axis/' + row['axis'],
                    'relation/' + row['relation'], 'form/' + row['form'], 'style/' + row['style']):
            groups[key].append(row['elapsedMs'])
    return {key:statistics(values) for key, values in groups.items()}


def historical_performance(root):
    root = Path(root).resolve()
    files, windows = {}, []
    for window in (0, 3):
        versions, timings, keys, behavior = {}, [], [], []
        for name in ('subject', 'candidate'):
            path = root / f'{name}-{window}.json'
            raw = path.read_bytes()
            files[path.name] = digest(raw)
            doc = json.loads(raw)
            assert len(doc['rows']) == 576
            assert doc['fixture'] == digest((HERE / 'task-parts-development.tsv').read_bytes())
            assert not path.with_suffix('.err').stat().st_size
            rows = doc['rows']
            assert all(math.isfinite(r['elapsed']) and r['elapsed'] > 0 for r in rows)
            keys.append([tuple(r[k] for k in ('lang', 'index', 'q', 'style', 'reverse')) for r in rows])
            behavior.append([{k:v for k, v in row.items() if k not in ('elapsed', 'calls')} for row in rows])
            timings.append([r['elapsed'] for r in rows[1:]])
            versions[name] = dict(coldFirst=rows[0]['elapsed'], warm=statistics(timings[-1]))
        assert keys[0] == keys[1] and len(set(keys[0])) == 576
        assert behavior[0] == behavior[1]
        a, b = timings
        windows.append(dict(window=window, versions=versions, fasterRequests=sum(x > y for x, y in zip(a, b)),
            meanReductionPercent=100 * (1 - sum(b) / sum(a)),
            p95Change=versions['candidate']['warm']['p95'] - versions['subject']['warm']['p95'],
            p99Change=versions['candidate']['warm']['p99'] - versions['subject']['warm']['p99']))
    return dict(schemaVersion='einzbern.recall-historical-performance.v1',
        arms=['689615f', 'df21ada'], files=files, windows=windows,
        scope='previous local development measurement; no merged closeout or CPU claim',
        verdict='mean improved; both P99 increased and window 3 P95 increased; no demonstrated tail gain')


def summarize(cases, run):
    frozen = load(cases)
    candidate, rows, run_hash = read_run(run)
    assert digest(Path(cases).read_bytes()) == candidate['cases']
    assert frozen['fixture'] == candidate['fixture']
    assert set(rows) == {identity(r) for r in frozen['cases']}
    buckets, details = defaultdict(Counter), []
    for row in frozen['cases']:
        actual = [rows[identity(row)][order] for order in (False, True)]
        assert all(all(record[k] == row[k] for k in ('error', 'axis', 'domain')) for record in actual)
        positive = row['error'] == 'lost_hit'
        baseline = flags(row['after'], row['q'], positive)
        result = flags(actual, row['q'], positive)
        resolved = result['complete'] if positive else not result['nonempty']
        equal = all(a['ids'] == b['ids'] and a['bytes'] == b['bytes']
                    for a, b in zip(row['after'], actual))
        labels = ['all', row['error'], 'direction/' + ('en-zh', 'zh-en')[row['lang']],
                  'axis/' + row['axis'], 'relation/' + row['relation'], 'form/' + row['form'],
                  'style/' + row['style']]
        for label in labels:
            counts = buckets[label]
            counts['n'] += 1
            counts['resolved'] += resolved
            counts['remaining'] += not resolved
            counts['wrongGroup'] += result['wrong']
            counts['partial'] += result['partial']
            counts['empty'] += not result['nonempty']
            counts['sameAsPublishedDot5'] += equal
            counts['orderSensitive'] += result['orderSensitive']
        details.append(dict(case=list(identity(row)), error=row['error'], resolved=resolved,
                            baseline=baseline, actual=result, selections=[r['reason'] for r in actual],
                            comparisons=[r.get('comparison') for r in actual]))
    return dict(schemaVersion='einzbern.recall-closeout-assessment.v1', runSha256=run_hash,
        candidate=candidate['candidate'], policy=candidate['policy'], budget=candidate['budget'],
        cases=candidate['cases'], calls=366, scope='selected published development failures only',
        latency=candidate['latency'], environment=candidate['environment'],
        counts={k:dict(v) for k, v in sorted(buckets.items())}, casesDetail=details,
        independentGeneralization='unknown', releaseAcceptance='not assessed')


def main():
    if not __debug__:
        raise SystemExit('Run without -O; validation assertions are required.')
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = cli.add_subparsers(dest='command', required=True)
    build_cmd = commands.add_parser('freeze', allow_abbrev=False)
    build_cmd.add_argument('--archive-root', type=Path, required=True)
    build_cmd.add_argument('--output', type=Path, required=True)
    assess = commands.add_parser('assess', allow_abbrev=False)
    assess.add_argument('--cases', type=Path, required=True)
    assess.add_argument('--run', type=Path, required=True)
    assess.add_argument('--output', type=Path, required=True)
    performance = commands.add_parser('historical-performance', allow_abbrev=False)
    performance.add_argument('--root', type=Path, required=True)
    performance.add_argument('--output', type=Path, required=True)
    args = cli.parse_args()
    if args.command == 'freeze':
        build(args.archive_root, args.output)
    elif args.command == 'assess':
        result = summarize(args.cases, args.run)
        write(args.output, result)
        print(json.dumps(dict(candidate=result['candidate'], policy=result['policy'], counts=result['counts']['all'])))
    else:
        result = historical_performance(args.root)
        write(args.output, result)
        print(json.dumps(dict(verdict=result['verdict'], windows=len(result['windows']))))


if __name__ == '__main__':
    main()
