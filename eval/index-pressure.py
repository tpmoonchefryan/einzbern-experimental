# SPDX-License-Identifier: Apache-2.0
"""Offline SQLite contention probe. Synthetic embeddings, real cache connections.
Run with the CPU interpreter, -IB, then the root of an extracted engine's emx tree.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
from time import perf_counter, sleep
from types import SimpleNamespace

import numpy as np


def load(root):
    spec = importlib.util.spec_from_file_location("indexed_worker", root / "runtime/worker.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    worker.session = lambda *_: None
    worker.cpu.encode_onnx = lambda _a, _b, texts, _c: vectors(texts)
    return worker


def vectors(texts):
    return np.stack([np.tile(np.frombuffer(sha256(t.encode()).digest(), dtype=np.uint8), 12)
                     for t in texts]).astype(np.float32)


def populate(worker, path, kind, begin, release):
    # Card and R intentionally share rows, while the minute model uses a separate index id.
    rows = [dict(ref=f"ref-{i}", revision="1", status="valid", text=f"test entry {i}")
            for i in range(24)]
    if kind == "minutes":
        rows = rows[16:]
    elif kind == "card":
        rows = rows[:16]
    model = SimpleNamespace(index_id="dual" if kind == "minutes" else "frozen",
                            doc_prefix="passage: ", document=None, tokenizer=None, length=320)
    begin.wait(timeout=20)
    started = perf_counter()
    obj = None
    try:
        obj = worker.DocumentIndex(path)
        values, encoded = obj.matrix(model, rows, "test-scope")
        assert np.array_equal(values, vectors(["passage: [status=valid] " + r["text"] for r in rows]))
        again, missed = obj.matrix(model, rows, "test-scope")
        assert not missed and np.array_equal(values, again)
        result = dict(kind=kind, ok=True, encoded=encoded)
    except sqlite3.Error as error:
        result = dict(kind=kind, ok=False, reason=error.sqlite_errorname,
                      classified=worker.failure_code(error) if hasattr(worker, "failure_code") else "worker_failure")
    finally:
        if obj is not None:
            # A failed lazy connection must not be reopened while collecting a failure.
            conn = vars(obj).get("_db", vars(obj).get("db"))
            if conn is not None:
                conn.close()
    result["ms"] = round(1000 * (perf_counter() - started))
    result["released"] = release.is_set()
    return result


def verify(path):
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        rows = list(conn.execute("SELECT id, vector, digest FROM embeddings"))
        for key, blob, digest in rows:
            assert len(blob) == 1536 and sha256(key.encode() + blob).digest() == digest
        return len(rows), conn.execute("PRAGMA journal_mode").fetchone()[0]


def run(worker, root, pool, label, pause=0):
    path = root / (label + ".sqlite")
    locker = None
    if pause:
        worker.DocumentIndex(path).db.close()
        locker = sqlite3.connect(path)
        locker.execute("BEGIN IMMEDIATE")
    begin, release = threading.Barrier(4), threading.Event()
    handles = [pool.submit(populate, worker, path, kind, begin, release)
               for kind in ("R", "minutes", "card")]
    try:
        begin.wait(timeout=20)
        if pause:
            sleep(pause)
    finally:
        if locker:
            locker.rollback()
            locker.close()
        release.set()
    outcomes = [handle.result(timeout=20) for handle in handles]
    count, mode = verify(path)
    success = all(item["ok"] for item in outcomes)
    assert not success or count == 32
    if not success:
        retries = [pool.submit(populate, worker, path, kind, begin, release)
                   for kind in ("R", "minutes", "card")]
        begin.wait(timeout=20)
        assert all(job.result(timeout=20)["ok"] for job in retries)
        assert verify(path)[0] == 32
    return dict(label=label, pauseSec=pause, initialSuccess=success, initialRows=count,
                mode=mode, attempts=outcomes, recoveryChecked=not success)


if __name__ == "__main__":
    module = load(Path(sys.argv[1]).resolve())
    rounds = int(sys.argv[2]) if len(sys.argv) > 2 else 64
    assert 1 <= rounds <= 512
    with tempfile.TemporaryDirectory(prefix="emx-index-") as scratch, ThreadPoolExecutor(3) as executor:
        cases = [run(module, Path(scratch), executor, f"cold-{i}") for i in range(rounds)]
        for seconds in (.25, 1.5, 4):
            cases.append(run(module, Path(scratch), executor, f"held-{seconds}", seconds))
        print(json.dumps(cases))
