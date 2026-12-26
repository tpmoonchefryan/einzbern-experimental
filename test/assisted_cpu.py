# SPDX-License-Identifier: Apache-2.0
"""Run with the verified CPU interpreter and -IB. No model files or network required."""
import importlib.util
import math
from pathlib import Path
import unittest
import numpy as np

path = Path(__file__).resolve().parents[1] / "runtime" / "cpu.py"
spec = importlib.util.spec_from_file_location("cpu", path)
cpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpu)


class AssistedScores(unittest.TestCase):
    def test_reference_contrast_uses_fixed_anchors_and_current_scope_only(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        worker = semantic.CrossLanguage()
        rng = np.random.default_rng(1202)
        q = semantic.unit(rng.normal(size=12))
        seen = []
        def encode(texts):
            values = semantic.unit(rng.normal(size=(len(texts),12)))
            seen.append(values)
            return values
        rows = [{"ref": name, "status": status, "text": "Title with an operational description"}
                for name, status in [("w","valid"),("m","valid"),("o","obsolete")]]
        cache = {}
        dense = np.array([.8,.7,.6])
        def get():
            return worker.evidence("已经确认的项目决定", q, dense, rows, encode, cache)
        result = get()
        self.assertEqual(set(cache), {"w", "m"})
        self.assertEqual(len(seen), 3)
        self.assertEqual(get(), result)
        self.assertEqual(len(seen), 3)
        normq = semantic.unit(q - seen[1].mean(axis=0))
        for item in result:
            doc = cache[item["ref"]]
            a = semantic.unit(seen[0] - seen[0].mean(axis=0)) @ normq
            b = semantic.unit(seen[1] - seen[1].mean(axis=0)) @ doc
            self.assertAlmostEqual(item['score'], float(doc @ normq), places=5)
            self.assertAlmostEqual(item['background_peak'], max(a.max(), b.max()), places=5)
            self.assertAlmostEqual(item['background_rms'], max(.05, np.sqrt((a*a).mean()),
                                                               np.sqrt((b*b).mean())), places=5)
        get_again = worker.evidence("已经确认的项目决定", q, dense, rows, encode, {})
        self.assertEqual(len(seen),4)
        self.assertNotEqual(result,get_again)
        self.assertEqual(worker.evidence("ABC-1",q,dense,rows,encode,cache),[])

    def test_advice_gelu_exact_for_noncontiguous_views_and_singletons(self):
        module = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(module)
        module.loader.exec_module(worker)
        rng = np.random.default_rng(882713)
        for dtype in [np.float32, np.float64]:
            batch = rng.normal(size=(138, 128)).astype(dtype)
            batch[0, :6] = [-0., 0., 1e-30, -1e-27, 1e6, -1e8]
            for data in [batch, batch[::-1, ::2], batch[:1, :1], batch.T, batch[0]]:
                observed = worker.advice_gelu(data)
                expected = cpu.gelu(data)
                self.assertEqual(observed.dtype, expected.dtype)
                self.assertEqual(observed.shape, expected.shape)
                self.assertEqual(observed.tobytes(), expected.tobytes())

    def test_fusion_needs_no_adapter_and_card_matches_are_local(self):
        lex = cpu.LexicalIndex([{"text": "termA 参考"}, {"text": "other"}, {"text": "参"}])
        raw, sym, ok = lex.score("termA 参考")
        self.assertTrue(ok)
        self.assertEqual(lex.matches("参考", [1, 0, 2]), [0])
        self.assertEqual(lex.matches("参考 unknown", [1, 0, 2]), [])
        self.assertEqual(lex.matches("参考 termA", [1, 0, 2]), [0])
        self.assertEqual(lex.matches("参", [1, 0, 2]), [])
        scores = np.array([0.8, 0.2, 0.4])
        self.assertEqual(cpu.fusion_scores(scores, raw, sym).argmax(), 0)
        np.testing.assert_allclose(cpu.fusion_scores(scores, raw, sym),
                                   cpu.assisted_scores(scores, np.zeros(3), raw, sym))
        self.assertEqual(lex.matches("how to", [0, 1]), [])
        self.assertEqual(lex.matches("参考 termA alpha bravo charlie delta echo foxtrot", [0]), [])
        self.assertFalse(lex.score("termA 参考", [1, 2])[-1])

    def test_common_words_alone_cannot_suppress_mixed_language_recheck(self):
        rows = [{"text": "ordinary system report about office hours"} for _ in range(24)]
        rows.append({"text": "invoices include prepaid fees"})
        index = cpu.LexicalIndex(rows)
        query = "ordinary system report on new invoices with prepaid fees"
        self.assertEqual(index.matches(query, [0, 24]), [0, 24])
        self.assertEqual(index.matches(query, [0, 24], discount_common=True), [24])
        self.assertEqual(index.matches("ordinary system report", [0], discount_common=True), [0])

    def test_index_matches_reference_after_exclusions(self):
        candidates = [{"text": text} for text in (
            "工具 Alpha CLI alpha alpha alpha repo/path", "命令行 --flag 连接", "quiet", "Beta.baz")]
        index = cpu.LexicalIndex(candidates)
        for indices in (None, [0, 2, 3], [1], [], [1, 0]):
            current = candidates if indices is None else [candidates[i] for i in indices]
            for query in ("工具 Alpha CLI", "命令行 --flag", "quiet", "Beta.baz", "无", "", "repo/path"):
                with self.subTest(indices=indices, query=query):
                    raw, overlap, supported = index.score(query, indices)
                    ref = cpu.lexical_scores_raw({"input_text": query, "candidates": current})
                    np.testing.assert_allclose(raw, ref, rtol=1e-12)
                    want = cpu.extract_symbols(query)
                    terms = [cpu.extract_symbols(c["text"]) for c in current]
                    expected = [len(want & t) / math.sqrt(len(want) * len(t)) if want and t else 0 for t in terms]
                    np.testing.assert_allclose(overlap, expected)
                    tokens = set(cpu.tokenize_bilingual(query))
                    self.assertEqual(supported, any(len(word) > 1 for c in current
                                                    for word in tokens.intersection(cpu.tokenize_bilingual(c["text"]))))

    def test_ties_and_flat_scores_do_not_break_permutation_symmetry(self):
        scores = np.array([4., 0., 4., -2.])
        np.testing.assert_allclose(cpu.reciprocal(scores), [1/21.5, 1/23, 1/21.5, 1/24])
        zeros = np.zeros(4)
        np.testing.assert_equal(cpu.assisted_scores(zeros, zeros, zeros, zeros), zeros)
        expected = cpu.assisted_scores(scores, -scores, scores.clip(0), zeros)
        perm = [1, 0, 3, 2]
        changed = scores[perm]
        np.testing.assert_allclose(cpu.assisted_scores(changed, -changed, changed.clip(0), zeros), expected[perm])


if __name__ == "__main__":
    unittest.main()
