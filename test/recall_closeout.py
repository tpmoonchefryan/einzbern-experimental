# SPDX-License-Identifier: Apache-2.0
"""Validate offline R evidence parsing; no model, network or live library."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('closeout', ROOT / 'eval/recall-closeout.py')
closeout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(closeout)


def fixture():
    cases, counts = [], dict(lost_hit=0, new_false_delivery=0)
    for index, (domain, axis, docs, probes) in enumerate(closeout.PARTS['groups']()):
        for q in probes:
            error = 'lost_hit' if q in docs else 'new_false_delivery'
            for lang in (0, 1):
                for style in ('topic', 'alias', 'lookup'):
                    if counts[error] == dict(lost_hit=115, new_false_delivery=68)[error]:
                        continue
                    counts[error] += 1
                    empty = dict(ids=[], bytes=0, selected=0, reason='ranked')
                    cases.append(dict(relation='linked', form='label', index=index, q=q, lang=lang,
                        style=style, error=error, domain=domain, axis=axis, docs=docs, after=[empty, empty]))
    assert counts == dict(lost_hit=115, new_false_delivery=68)
    return dict(schemaVersion='einzbern.recall-closeout-cases.v1', split='development',
        fixture=closeout.digest((ROOT / 'eval/task-parts-development.tsv').read_bytes()), budget=1600, cases=cases)


def run(cases, cases_hash):
    rows, previous = [], None
    for case in cases['cases']:
        for reverse in (False, True):
            projection = (case['relation'], case['form'], case['index'], case['lang'], reverse)
            phase = 'process-first' if not rows else (
                'projection-reuse' if previous == projection else 'projection-first')
            previous = projection
            rows.append({k:case[k] for k in (*closeout.FIELDS, 'error', 'axis', 'domain')} |
                dict(reverse=reverse, direction=('en-zh', 'zh-en')[case['lang']], ids=[], bytes=0,
                     selected=0, reason='ranked', elapsedMs=len(rows) + 1., modelMs=0., phase=phase))
    return dict(schemaVersion='einzbern.recall-closeout-run.v1', split='development', policy='fusion',
        candidate='0' * 40, budget=1600, cases=cases_hash, fixture=cases['fixture'],
        sourceFiles={'policies/resident.mjs':'0' * 64}, rows=rows,
        latency=closeout.latency(rows), environment={'resourceIsolation':'test double only'})


class CloseoutEvidence(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='recall-closeout-', dir=ROOT / 'test')
        self.addCleanup(self.temp.cleanup)
        self.cases_path, self.run_path = [Path(self.temp.name) / name for name in ('cases.json', 'run.json')]
        self.cases = fixture()
        closeout.write(self.cases_path, self.cases)
        self.result = run(self.cases, closeout.digest(self.cases_path.read_bytes()))
        self.save()

    def save(self):
        closeout.write(self.run_path, self.result)

    def test_selected_denominators_and_empty_abstention_are_separate(self):
        report = closeout.summarize(self.cases_path, self.run_path)
        self.assertEqual(report['counts']['lost_hit']['n'], 115)
        self.assertEqual(report['counts']['lost_hit']['remaining'], 115)
        self.assertEqual(report['counts']['new_false_delivery']['n'], 68)
        self.assertEqual(report['counts']['new_false_delivery']['resolved'], 68)
        self.assertEqual(report['independentGeneralization'], 'unknown')

    def test_a_summary_cannot_replace_the_actual_tail_samples(self):
        self.result['latency']['all']['p99'] = 1
        self.save()
        with self.assertRaises(AssertionError):
            closeout.read_run(self.run_path)

    def test_wrong_order_duplicate_and_outside_library_ref_are_rejected(self):
        original = json.dumps(self.result)
        for change in ('duplicate', 'outside', 'phase'):
            self.result = json.loads(original)
            if change == 'duplicate':
                self.result['rows'][1] = self.result['rows'][0]
            elif change == 'outside':
                self.result['rows'][0].update(ids=[9999], bytes=10)
            else:
                self.result['rows'][0]['phase'] = 'projection-reuse'
            self.save()
            with self.assertRaises(AssertionError):
                closeout.read_run(self.run_path)

    def test_recovering_one_pair_cannot_hide_a_wrong_auxiliary_record(self):
        q = self.cases['cases'][0]['q']
        correct = [{'ids':[4 * q + 1, 4 * q]}] * 2
        wrong = [{'ids':[4 * q + 1, 4 * q, 4 * q + 3]}] * 2
        self.assertTrue(closeout.flags(correct, q, True)['complete'])
        self.assertFalse(closeout.flags(wrong, q, True)['complete'])
        self.assertTrue(closeout.flags(wrong, q, True)['wrong'])


if __name__ == '__main__':
    unittest.main()
