# SPDX-License-Identifier: Apache-2.0
"""Offline tests. No teacher or live library needed."""
import copy
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'training/round2'))
import check
import dataset
import evaluate
import measure
import teacher
from common import REV, digest, file_sha, load, write


class Cases(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.d = self.root / 'data'
        dataset.build(self.d, n=4)

    def test_synthetic_pools(self):
        seen = set()
        for split in dataset.SPLITS:
            now = set()
            for track in dataset.TRACKS:
                task, labels = check.pairs(self.d, split, track)
                self.assertTrue(all(x['pool'] is None for x in task['queries']))
                self.assertTrue(any(not a['gold'] for a in labels.values()))
                now.update(task['docs'])
                now.update(a['group'] for a in labels.values())
                if split == 'train':
                    self.assertEqual(sorted(i for a in labels.values() for i in a['gold']),
                                     list(range(len(task['docs']))))
            self.assertFalse(now & seen)
            seen.update(now)
        (self.d / 'train/W-card.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'digest'):
            check.pairs(self.d, 'train', 'W-card')

    def test_redaction_and_split(self):
        self.assertEqual(dataset.concepts('credential /home/privateperson/1234 xyz@domain.com 创建 测试 创建'),
                         '创建 测试')
        self.assertNotIn('verifiability_basis', dataset.FIELDS)
        self.assertEqual(len(dataset.FIELDS), 7)

    def test_teacher_binding_and_conflict(self):
        j = next(teacher.jobs(self.d, 'W-card'))
        self.assertEqual(set(j), {'id', 'track', 'query', 'passages'})
        row = dict(id=j['id'], key=teacher.binding(j, 'rank'),
                   values=[[i, 'rank', .7] for i in range(len(j['passages']))])
        teacher.validate(row, j, 'rank')
        for other in [dict(j, query='other'), dict(j, passages=j['passages'][::-1])]:
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                teacher.validate(row, other, 'rank')
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            teacher.validate(row, j, 'semantic')
        self.assertIsNone(teacher.signal(row['values'], [True] * len(row['values']), 'rank'))
        self.assertIsNone(teacher.signal([[0, 'supersede', .9], [1, 'unrelated', .9]],
                                         [True, False], 'semantic', ['coexist', '']))
        self.assertIsNone(teacher.signal([[0, 'rank', .1], [1, 'rank', .99]], [True, False], 'rank'))

    def pred(self, split):
        task, labels = check.pairs(self.d, split, 'R')
        rows = []
        for r in task['queries']:
            l = labels[r['id']]
            ids = list(dict.fromkeys(l['gold'] + l['judged']))[:3]
            values = dict(raw=ids, supported=ids, conf=.9 if l['gold'] else .2)
            rows.append(dict(id=r['id'], modes={m: values for m in measure.MODES}))
        return dict(split=split, source=digest(task), name='R', model=REV, rows=rows)

    def test_no_calibration_on_test_and_no_missing_rows(self):
        pred = self.pred('test')
        f = self.root / 'cal.json'
        with self.assertRaisesRegex(ValueError, 'development'):
            measure.calibrate(self.d, pred, 'fusion', f)
        measure.calibrate(self.d, self.pred('dev'), 'fusion', f)
        out = measure.report(self.d, pred, 'fusion', load(f), pred, load(f))
        self.assertEqual(out['metrics']['hit3'], 1)
        self.assertEqual(out['metrics']['false_offer'], 0)
        self.assertEqual(out['paired']['ci95'], [0., 0.])
        self.assertFalse(out['eligible_for_deployment'])
        for change in ('drop', 'duplicate', 'action', 'wrong', 'nan'):
            broken = copy.deepcopy(pred)
            row = broken['rows'][0]
            if change == 'drop':
                broken['rows'].pop()
            if change == 'duplicate':
                broken['rows'][1] = row
            if change == 'action':
                row['execute'] = True
            if change == 'wrong':
                row['modes']['fusion']['raw'][0] = 999999
            if change == 'nan':
                row['modes']['fusion']['conf'] = float('nan')
            with self.assertRaises(ValueError):
                measure.report(self.d, broken, 'fusion')

    def test_full_pool_blind_and_zero_embeddings(self):
        task = check.fetch(self.d, 'dev', 'W-card')
        path = self.root / 'temp.npz'
        out = self.root / 'out.json'
        for good in (False, True):
            q = np.zeros((len(task['queries']), 384), np.float32)
            d = np.zeros((len(task['docs']), 384), np.float32)
            q[:, 0] = d[:, 0] = int(good)
            np.savez(path, source=digest(task), model=REV, queries=q, docs=d)
            if not good:
                with self.assertRaisesRegex(ValueError, 'encoding'):
                    measure.rank(self.d, 'dev', 'W-card', path, out)
        (self.d / 'dev/W-card.labels.json').unlink()
        measure.rank(self.d, 'dev', 'W-card', path, out)
        self.assertEqual(len(load(out)['rows']), len(q))

    def test_smoke_cannot_be_selected(self):
        model = dict(track='R', dataset=file_sha(self.d / 'manifest.json'),
                     model='test', cfg=dict(arm='A', smoke_steps=1), dev='dev', files={})
        for mode in measure.MODES:
            for suffix in ('.gate.json', '.dev.json'):
                f = self.root / (mode + suffix)
                write(f, dict(mode=mode, track='R', model='test', dev='dev'))
                model['files'][f.name] = file_sha(f)
        write(self.root / 'model.json', model)
        with self.assertRaisesRegex(ValueError, 'smoke'):
            evaluate.freeze(self.d, 'R', self.root / 'lock.json', [self.root])


if __name__ == '__main__':
    unittest.main()
