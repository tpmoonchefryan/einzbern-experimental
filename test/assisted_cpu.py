# SPDX-License-Identifier: Apache-2.0
"""Run with the verified CPU interpreter and -IB. No model files or network required."""
import importlib.util
from hashlib import sha256
import math
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
import numpy as np

path = Path(__file__).resolve().parents[1] / "runtime" / "cpu.py"
spec = importlib.util.spec_from_file_location("cpu", path)
cpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpu)


class AssistedScores(unittest.TestCase):
    def test_prepared_views_keep_exact_rows_and_recheck_external_damage(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        model = worker.Retriever.__new__(worker.Retriever)
        vars(model).update(profile="frozen", index_id="test", query=None, document=None,
                           tokenizer=None, doc_prefix="passage: ", query_prefix="query: ", head=None, length=320)
        worker.models["frozen"] = model
        worker.session = lambda _: None

        def encode(_session, _tokenizer, texts, _limit):
            vectors = [np.frombuffer(sha256(t.encode()).digest() * 12, dtype=np.uint8) for t in texts]
            return np.array(vectors, dtype=np.float32)

        worker.cpu.encode_onnx = encode
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        db = Path(root.name) / "vectors.sqlite"
        cache = worker.DocumentIndex(db)
        self.addCleanup(lambda: cache.db.close())
        matrix = cache.matrix
        lookups = []

        def observed(model, candidates, scope):
            lookups.append([c["ref"] for c in candidates])
            return matrix(model, candidates, scope)

        cache.matrix = observed

        def request(generation, retain, rows=None, scope="one", slot="W"):
            req = dict(slot=slot, input_text="private transfer", trace_id="test")
            if rows is not None:
                req["candidates"] = rows
            return worker.respond(dict(profile="frozen", mode="fusion", scope=scope, generation=generation,
                                       retain=retain, request=req, bundle="test"), cache)

        rows = [dict(ref=str(i), text=f"public entry {i}", revision="1", status="valid") for i in range(20)]
        rows.append(dict(ref="role", text="private transfer", revision="1", status="valid"))
        self.assertEqual(request("a", None, rows)["matched_refs"], ["role"])
        changed = [dict(rows[0], revision="2"), dict(rows[1], text="changed"), dict(rows[2], status="obsolete"),
                   dict(ref="extra", text="other", revision="1", status="valid"), *reversed(rows[3:-1])]
        other = request("b", "a", changed)
        self.assertEqual(lookups[-1], ["0", "1", "2", "extra"])
        self.assertEqual(other["encoded"], 4)
        self.assertEqual(other["matched_refs"], [])
        prior = worker.prepared["frozen", "one", "a", "fusion"]
        current = worker.prepared["frozen", "one", "b", "fusion"]
        self.assertIsNot(prior.semantic, current.semantic)
        np.testing.assert_array_equal(current.docs, matrix(model, changed, "one")[0])
        self.assertEqual(request("a", "b")["matched_refs"], ["role"])
        self.assertEqual(request("b", "a")["matched_refs"], [])
        self.assertEqual(len(lookups), 2)
        with self.assertRaises(ValueError):
            request("b", "a", slot="R")
        with self.assertRaises(KeyError):
            request("b", "a", scope="two")
        self.assertEqual(request("c", "b", changed, "two")["encoded"], len(changed))
        self.assertEqual(len(worker.prepared), 2)
        with self.assertRaises(KeyError):
            request("a", "c")
        writer = sqlite3.connect(db)
        self.addCleanup(writer.close)
        with writer:
            writer.execute("UPDATE embeddings SET digest=zeroblob(32)")
        with self.assertRaisesRegex(ValueError, "damaged_vector"):
            request("d", "c", changed, "two")
        self.assertEqual(len(worker.prepared), 2)

    def test_shared_vector_cache_is_bounded_and_rebuilds_only_misses(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        model = SimpleNamespace(index_id="one", doc_prefix="passage: ", document=None, tokenizer=None, length=320)
        worker.session = lambda _: None
        worker.cpu.encode_onnx = lambda _a, _b, texts, _c: np.ones((len(texts), 384), dtype=np.float32)
        rows = [dict(ref=str(i), text="fixture", revision="1", status="valid") for i in range(4)]
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / "index.sqlite"
            older = worker.DocumentIndex(db)
            self.assertEqual(older.matrix(model, rows, "library")[1], 4)
            older.db.close()
            a = worker.DocumentIndex(db, max_rows=3)
            b = worker.DocumentIndex(db, max_rows=3)
            try:
                self.assertEqual(a.db.execute("SELECT count(*) FROM embeddings").fetchone()[0], 3)
                self.assertEqual(a.matrix(model, rows[1:], "library")[1], 0)
                self.assertEqual(b.matrix(model, rows[:1], "library")[1], 1)
                self.assertEqual(a.matrix(model, [rows[2], dict(rows[3], revision="2")], "library")[1], 1)
                self.assertEqual(b.db.execute("SELECT count(*) FROM embeddings").fetchone()[0], 3)
                self.assertEqual(b.matrix(model, rows[-1:], "other-library")[1], 1)
                self.assertEqual(a.matrix(model, rows, "library")[0].shape, (4, 384))
                self.assertEqual(b.db.execute("SELECT count(*) FROM embeddings").fetchone()[0], 3)
            finally:
                a.db.close()
                b.db.close()

    def test_busy_codes_preserve_cause_but_never_infer_a_lock_from_text(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        self.assertEqual(worker.failure_code(ValueError("database is locked")), "worker_failure")
        self.assertEqual(worker.failure_code(sqlite3.OperationalError("database is locked")), "index_storage")
        for code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_BUSY | (2 << 8)):
            error = sqlite3.OperationalError("private")
            error.sqlite_errorcode = code
            self.assertEqual(worker.failure_code(error), "index_busy")
        with tempfile.TemporaryDirectory() as root:
            cache = worker.DocumentIndex(Path(root) / "absent" / "index.sqlite")
            self.assertIsNone(cache._db)
            with self.assertRaises(sqlite3.Error) as error:
                cache.db
            self.assertEqual(worker.failure_code(error.exception), "index_storage")
            self.assertIsNone(cache._db)
            (Path(root) / "absent").mkdir()
            cache.db.close()

    def test_derived_vectors_reject_nonfinite_and_preserve_other_keys(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        cache = worker.DocumentIndex(":memory:")
        self.addCleanup(lambda: cache.db.close())
        model = SimpleNamespace(index_id="one", doc_prefix="passage: ", document=None, tokenizer=None, length=320)
        worker.session = lambda _: None
        worker.cpu.encode_onnx = lambda *_: np.ones((1, 384), dtype=np.float32)
        rows = [dict(ref="r", text="fixture", revision="1", status="valid")]
        cache.matrix(model, rows, "one")
        key = cache.db.execute("SELECT id FROM embeddings").fetchone()[0]
        cache.matrix(model, rows, "two")
        fake = np.full((384,), np.nan, dtype="<f4").tobytes()
        with cache.db:
            cache.db.execute("UPDATE embeddings SET vector=?,digest=? WHERE id=?",
                             (fake, sha256(key.encode() + fake).digest(), key))
        with self.assertRaisesRegex(ValueError, "damaged_vector"):
            cache.matrix(model, rows, "one")
        self.assertEqual(cache.matrix(model, rows, "two")[1], 0)
        self.assertEqual(cache.matrix(model, rows, "one")[1], 1)

    def test_locked_cleanup_cannot_mask_known_corruption(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        model = SimpleNamespace(index_id="one", doc_prefix="passage: ", document=None, tokenizer=None, length=320)
        worker.session = lambda _: None
        worker.cpu.encode_onnx = lambda *_: np.ones((1, 384), dtype=np.float32)
        rows = [dict(ref="r", text="fixture", revision="1", status="valid")]
        with tempfile.TemporaryDirectory() as root:
            db_path = Path(root) / "index.sqlite"
            cache = worker.DocumentIndex(db_path)
            writer = sqlite3.connect(db_path)
            try:
                cache.matrix(model, rows, "one")
                cache.db.execute("PRAGMA busy_timeout=1")
                with cache.db:
                    cache.db.execute("UPDATE embeddings SET digest=zeroblob(32)")
                writer.execute("BEGIN IMMEDIATE")
                with self.assertRaisesRegex(ValueError, "damaged_vector") as error:
                    cache.matrix(model, rows, "one")
                self.assertEqual(worker.failure_code(error.exception), "index_corrupt")
                self.assertEqual(worker.failure_code(error.exception.__cause__), "index_busy")
                self.assertEqual(cache.stage, "index_repair")
                self.assertFalse(cache.db.in_transaction)
                writer.rollback()
                self.assertEqual(cache.db.execute("SELECT COUNT(*) FROM embeddings").fetchone()[0], 1)
                with self.assertRaisesRegex(ValueError, "damaged_vector"):
                    cache.matrix(model, rows, "one")
                self.assertEqual(cache.matrix(model, rows, "one")[1], 1)
            finally:
                writer.close()
                cache.db.close()

    def test_subject_stays_inside_both_plain_texts(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        subject = semantic.shared_subject
        topic = "the return date for borrowed instruments"
        self.assertEqual(subject("Check " + topic, "Confirm " + topic + ".", 0), topic)
        self.assertEqual(subject("核实手风琴归还时间", "手风琴归还时间已经商定。", 1), "手风琴归还时间")
        for a, b, side in [
            (topic, topic, 0), ("Check " + topic, "Confirm " + topic + " ID-23", 0),
            ("Check " + topic, "Confirm " + topic + "_ref", 0), ("核实归还时间", "归还时间已经商定", 1),
            ("check " + topic, "confirm " + topic + "a" * 420, 0), ("核实" + topic, "检查" + topic, 0),
            ("Check the return date for a drum", "the return. Date for a drum", 0),
        ]:
            self.assertIsNone(subject(a, b, side))

    def test_group_margin_compares_literal_parts_on_both_sides_without_caching(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        model = semantic.CrossLanguage()
        a, b = "replacing lamps on rental bicycles", "出租自行车车灯的更换"
        view = []

        def encode(rows):
            view.append(rows)
            return np.array([[1., 0.] if t in {a, b} else [0., 1.] for t in rows])

        self.assertIsNone(model.comparison_evidence(a, b, [], encode))
        model.means = [np.zeros(2), np.zeros(2)]
        self.assertEqual(model.comparison_evidence(a, b, [], encode),
                         {"score": 1., "margin": 1., "alignment": 0., "others": []})
        self.assertEqual(len(view), 2)
        self.assertLessEqual(len(view[0]), 10)
        self.assertLessEqual(len(view[1]), 32)
        self.assertTrue(all(piece in a or piece in b for piece in view[0]))
        for piece in ("更换", "rental bicycles"):
            def tied(batch):
                values = encode(batch)
                if piece in batch:
                    values[batch.index(piece)] = [1., 0.]
                return values
            self.assertEqual(model.comparison_evidence(b, a, [], tied)["margin"], 0.)
        for left, right in [(b, b), (a, a), (a + " #ID", b), (a, b * 20), ("", b)]:
            self.assertIsNone(model.comparison_evidence(left, right, [], encode))
        other = "出租自行车车灯的回收"
        self.assertEqual(model.comparison_evidence(a, b, [other, b, other], encode),
                         {"score": 1., "margin": 1., "alignment": 0., "others": [0., 1., 0.]})
        self.assertEqual(len(model.comparison_evidence(a, b, [other] * 20, encode)["others"]), 20)
        self.assertLessEqual(len(view[-2]), 30)
        view.clear()
        skipped = model.comparison_evidence(a, b, [b, other], encode, minimum_lead=.025)
        self.assertEqual(len(view), 1)
        self.assertEqual(skipped, {"score": 1., "margin": 1., "alignment": None, "others": [1., 0.]})
        computed = model.comparison_evidence(a, b, [other], encode, minimum_lead=.025)
        self.assertEqual(len(view), 3)
        self.assertEqual(computed["alignment"], 0.)
        for bad in ([other] * 21, [a], [None], [other + " #1"], [""], [b * 30], other):
            self.assertIsNone(model.comparison_evidence(a, b, bad, encode))
        self.assertEqual(set(vars(model)), {"means", "backgrounds"})

    def test_term_direction_and_smallest_independent_contribution(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        sentence = np.array([1., 0., 0.])
        terms = np.array([[.8, .6, 0.], [.8, 0., .6]])
        self.assertEqual(semantic.alignment(sentence, sentence, terms, terms[::-1]), .5)
        tied = np.array([terms[0], terms[0]])
        self.assertEqual(semantic.alignment(sentence, sentence, terms, tied), -.5)
        self.assertEqual(semantic.alignment(sentence, sentence, tied, tied), 0.)
        self.assertEqual(semantic.alignment(sentence, sentence, np.zeros_like(terms), terms), 0.)

        a, b = "replacing lamps on rental bicycles", "出租自行车车灯的更换"
        removed = semantic.omissions(a, 0)
        self.assertEqual(len(removed), 4)
        self.assertIn("replacing lamps on bicycles", removed)
        self.assertNotIn("replacing lamps rental bicycles", removed)
        self.assertTrue(all("的" in t for t in semantic.omissions(b, 1)))
        model = semantic.CrossLanguage()
        model.means = [np.zeros(3), np.zeros(3)]
        calls = []

        def encode(batch):
            calls.append(tuple(batch))
            return np.stack([sentence if t in (a, b) else terms[len(t) % 2] for t in batch])

        first = model.comparison_evidence(a, b, [], encode)
        second = model.comparison_evidence(b, a, [], encode)
        self.assertEqual(first, second)
        self.assertEqual(calls[1], calls[3])
        self.assertLessEqual(len(calls[1]), 32)
        self.assertEqual(set(vars(model)), {"means", "backgrounds"})
        for left, right in [("one", b), (a, "的" * 10), ("very " * 11, b), (a, "检修" * 12)]:
            self.assertIsNone(model.term_alignment(left, right, sentence, sentence, encode))
        self.assertEqual(len(calls), 4)

    def test_only_candidate_batches_can_be_reused_within_a_projection(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        model = semantic.CrossLanguage()
        model.means = [np.zeros(3), np.zeros(3)]
        a, b = "replacing lamps on rental bicycles", "出租自行车车灯的更换"
        calls = []

        def encode(batch):
            self.assertTrue(batch)
            calls.append(tuple(batch))
            return np.array([[1., 0., 0.] if s in (a, b) else [0., len(s) % 2, 1.] for s in batch])

        for query, title in [(a, b), (b, a)]:
            original = model.comparison_evidence(query, title, [], encode)
            for _ in range(2):
                cache = semantic.CandidateFragments()
                calls.clear()
                for _ in range(2):
                    self.assertEqual(original, model.comparison_evidence(query, title, [], encode,
                                                                       candidate_vectors=cache.vectors))
                # Two passes over each query. One pass over the title and its omissions.
                self.assertEqual(len(calls), 6)
                self.assertEqual(calls[:4:2], calls[4:])
                self.assertEqual(calls[0][0], query)
                self.assertEqual(calls[1][0], title)
                self.assertEqual(calls[2], tuple(semantic.omissions(query, int(query == b))))
                self.assertEqual(calls[3], tuple(semantic.omissions(title, int(title == b))))
                self.assertEqual(cache.count, len(calls[1]) + len(calls[3]))
                self.assertEqual(len(cache.batches), 2)
                self.assertTrue(all(type(k) is bytes and len(k) == 32 for k in cache.batches))
                self.assertNotIn(query, repr(vars(cache)))
                self.assertNotIn(title, repr(vars(cache)))
                calls.clear()
                for _ in range(2):
                    model.phrase_margin(query, title, int(query == b), None, np.array([1., 0., 0.]),
                                        encode, cache.vectors)
                self.assertEqual(len(calls), 3)
                self.assertEqual(calls[0], calls[2])
                self.assertTrue(query in calls[0] and query not in calls[1])

        # Reuse must preserve the result order, including duplicate headings.
        cache = semantic.CandidateFragments()
        for batch in [[a, b], [b, a], [a, a], ["a\0b"], ["a", "b"]]:
            cache.vectors(batch, encode)
        self.assertEqual(len(cache.batches), 5)
        for n in range(70):
            cache.vectors([str(n)], encode)
        self.assertEqual(len(cache.batches), 64)
        cache = semantic.CandidateFragments()
        for n in range(17):
            cache.vectors([str(n)] * 32, encode)
        self.assertEqual(cache.count, 512)
        self.assertEqual(len(cache.batches), 16)
        self.assertEqual(set(vars(model)), {"means", "backgrounds"})

    def test_comparison_without_current_projection_does_not_use_other_headings(self):
        spec = importlib.util.spec_from_file_location("worker", path.with_name("worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        profile, subject, title = "frozen", "replacing lamps on rental bicycles", "出租自行车车灯的更换"
        rows = [{"ref": ref, "status": state, "text": text} for ref, state, text in [
            ("work:a", "valid", title + "的工作流程\n另一个摘要"),
            ("work:b", "obsolete", "停车场的维护"),
            ("minutes:b", "valid", "小汽车的租用")]]
        cache = worker.semantic.CandidateFragments()
        worker.models[profile] = SimpleNamespace(query=None, query_prefix="", tokenizer=None, length=320)
        worker.session = lambda _: None
        worker.prepared[profile, "one", "v1", "fusion"] = worker.Projection(rows, None, None, {}, cache)
        worker.cross_language.means = [np.zeros(2), np.zeros(2)]
        calls = []

        def encode(_sess, _tokenizer, batch, _length):
            calls.append(tuple(batch))
            return np.array([[1., 0.] if t in (subject, title) else [0., 1.] for t in batch])

        worker.cpu.encode_onnx = encode
        request = dict(slot="R", heading=title, alternatives=[], subject=subject)
        message = dict(mode="comparison_evidence", scope="one", generation="v1", profile=profile, request=request)
        first = worker.respond(message, SimpleNamespace())
        self.assertEqual(len(calls), 4)
        batches = list(calls)
        calls.clear()
        self.assertEqual(first, worker.respond(message, SimpleNamespace()))
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(title not in row for row in calls))
        before = set(cache.batches)
        for extra in [dict(scope="two"), dict(generation="v2"), dict(scope=None, generation=None)]:
            calls.clear()
            self.assertEqual(first, worker.respond({**message, **extra}, SimpleNamespace()))
            self.assertEqual(calls, batches)
        for other in ("另一个摘要", "停车场的维护", "小汽车的租用", "其他地点的维护"):
            self.assertFalse(worker.semantic.visible_headings(rows, [title, other]))
            call = {**message, "request": {**request, "alternatives": [other]}}
            worker.respond(call, SimpleNamespace())
        self.assertEqual(set(cache.batches), before)

    def test_complete_evidence_is_bounded_separate_and_all_or_empty(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        worker = semantic.CrossLanguage()
        rows = [{"status": "valid", "ref": str(i), "text": f"Procedure for returning a rental bicycle {i}"}
                for i in range(65)]
        calls = []

        def encode(texts):
            calls.extend(texts)
            return np.array([[1., 0.] if s.startswith("Procedure") else [0., 0.] for s in texts])

        def run(items, complete=True):
            return worker.evidence("租借的自行车归还流程", np.array([1., 0.]),
                                   -np.arange(len(items), dtype=float), items, encode, cache,
                                   complete=complete)

        cache = {}
        self.assertEqual(run(rows), [])
        self.assertEqual(run(rows[:12]), [])
        for change in [{"text": "不同语言混合的条目"}, {"status": "withdrawn"}, {"text": "Short"}]:
            self.assertEqual(run(rows[:63] + [{**rows[63], **change}]), [])
        self.assertFalse(calls)
        short = run(rows[:64], False)
        self.assertEqual(len(short), 12)
        all_scores = run(rows[:64])
        self.assertEqual([row["ref"] for row in all_scores], [str(i) for i in range(64)])
        for row in all_scores:
            self.assertEqual(set(row), {"ref", "score", "background_peak", "background_rms"})
        self.assertEqual(run(rows[:64], False), short)
        self.assertEqual(run(rows[:13]), all_scores[:13])
        self.assertEqual(sum(t.startswith("Procedure") for t in calls), 64)

    def test_shared_topic_numeric_contrast_is_ephemeral_and_scoped(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        worker = semantic.CrossLanguage()
        topic = "the procedure for replacing rental bicycle batteries"
        rows = [{"status": "valid", "ref": str(i), "text": text} for i, text in enumerate([
            "Review " + topic, "Confirm " + topic + ".", "The schedule for the annual design meeting"])]
        seen = []

        def encode(texts):
            seen.extend(texts)
            return np.array([[0., 1.] if "meeting" in text else [1., 0.] if topic in text else [0., 0.]
                             for text in texts])

        def run(cache):
            return worker.evidence("租借的自行车电池更换流程", np.array([1., 0.]), np.array([.9, .8, .6]),
                                   rows, encode, cache)
        cache = {}
        result = run(cache)
        self.assertEqual(result[0]["subject"], dict(score=1., lead=.3, background_peak=0., background_rms=.05))
        self.assertFalse(any("subject" in entry for entry in result[1:]))
        self.assertNotIn(topic, repr(result))
        self.assertEqual(result, run(cache))
        self.assertEqual(seen.count(topic), 1)
        run({})
        self.assertEqual(seen.count(topic), 2)
        query = "租借的自行车电池更换流程"
        def focused(focus):
            return worker.evidence(query, np.array([1., 0.]), np.array([.9, .8, .6]),
                                   rows, encode, cache, focus)
        before = set(cache)
        self.assertEqual(focused(query)[0]["subject"]["phrase_margin"], 2.)
        self.assertEqual(focused(query)[0]["subject"]["phrase_margin"], 2.)
        self.assertEqual(seen.count("租借"), 2)
        self.assertEqual(set(cache), before)
        self.assertNotIn("租借", repr(cache))
        self.assertNotIn("batteries", repr(focused(query)))
        self.assertNotIn("租借", repr(focused(query)))
        self.assertEqual(focused("另一个主题的安排"), result)
        worker.means = [np.zeros(2), np.zeros(2)]
        self.assertEqual(worker.phrase_margin(query, topic, 1, np.array([1., 0.]), np.array([1., 0.]),
                                            lambda texts: np.array([[1., 0.] for _ in texts])), 0.)
        self.assertEqual(semantic.fragments("a" * 161, 0), [])
        self.assertEqual(semantic.fragments("的时间表", 1), [])
        self.assertEqual(semantic.fragments("one or two", 0), [])

    def test_plain_heading_measurement_is_local_and_never_returns_text(self):
        spec = importlib.util.spec_from_file_location("semantic", path.with_name("semantic.py"))
        semantic = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(semantic)
        worker = semantic.CrossLanguage()
        title = "Replacing the storage cabinet lock"
        query = "办公室的柜门锁更换方式"
        texts = [title + "\nCheck the hardware catalogue", "The selected part number is X275", "File the travel expense report"]
        records = [{"ref": str(i), "status": "valid", "text": t} for i, t in enumerate(texts)]
        seen = []

        def encode(inputs):
            seen.extend(inputs)
            return np.array([[1., 0.] if t in (texts[0], texts[1], title) else [0., 1.] if t == texts[2]
                             else [0., 0.] for t in inputs])
        cache = {}
        def measure(focus):
            return worker.evidence(query, np.array([1., 0.]), np.array([.9, .8, .3]),
                                   records, encode, cache, focus)
        self.assertFalse(any("heading" in r for r in measure(None)))
        self.assertFalse(any("heading" in r for r in measure("柜门锁更换方式")))
        votes = measure(query)
        self.assertEqual(votes[0]["heading"], dict(score=1., phrase_margin=2.))
        self.assertNotIn(title, repr(votes))
        self.assertNotIn(query, repr(votes))
        self.assertEqual(votes, measure(query))
        self.assertEqual(seen.count(title), 1)
        self.assertEqual(seen.count("办公室"), 2)
        self.assertNotIn("办公室", repr(cache))
        for line in [title, title + "\n", title + " A123\nSummary", title + "\nLine two\nLine three",
                     "a b c\nSummary", "word " * 80 + "\nSummary"]:
            self.assertIsNone(semantic.heading_pair([dict(records[0], text=line), records[1]], 0))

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

    def test_incremental_postings_match_a_rebuild_after_visibility_changes_and_pins(self):
        rows = [{"text": f"ordinary report 工具 repo/path section-{i}"} for i in range(32)]
        rows.append({"text": "private role 维护"})
        old = cpu.LexicalIndex(rows)
        for i in range(12):
            before = {row["text"]: j for j, row in enumerate(rows)}
            rows = [*reversed(rows[:-1]), {"text": f"other role 维护 item-{i}"}]
            rows[i] = {"text": f"changed 工具 repo/path example-{i}"}
            remap = np.full(len(before), -1, dtype=np.intp)
            for j, row in enumerate(rows):
                if row["text"] in before:
                    remap[before[row["text"]]] = j
            index = cpu.LexicalIndex(rows, old, remap)
            rebuilt = cpu.LexicalIndex(rows)
            self.assertLessEqual(len(index.parts), 4)
            self.assertLessEqual(sum(len(ids) for _, ids in index.parts), 2 * len(rows))
            self.assertIs(index.parts[0][0], old.parts[0][0])
            for query in ["private", "role 维护", "ordinary changed 工具 repo/path", f"example-{i} 工具", "report"]:
                for keep in (None, [16, 0, 1], [len(rows) - 1], []):
                    scores, symbols, supported = index.score(query, keep)
                    want, overlap, valid = rebuilt.score(query, keep)
                    np.testing.assert_array_equal(scores, want)
                    np.testing.assert_array_equal(symbols, overlap)
                    self.assertEqual(supported, valid)
                self.assertEqual(index.matches(query, range(len(rows)), discount_common=True),
                                 rebuilt.matches(query, range(len(rows)), discount_common=True))
            old = index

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
