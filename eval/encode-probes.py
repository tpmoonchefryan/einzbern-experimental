# SPDX-License-Identifier: Apache-2.0
"""Export paired CPU scores for replay. Input and output must stay in a private directory."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
from time import perf_counter
import numpy as np


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_worker():
    path = Path(__file__).resolve().parents[1] / "runtime" / "worker.py"
    spec = importlib.util.spec_from_file_location("ablation_worker", path)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


def extract(folder, rows, lock, w):
    source = json.loads((folder / "projection.json").read_text())
    candidates = [c for c in source["candidates"] if c["status"] == "valid"]
    model = w.Retriever("r1", lock["rev"])
    if model.document != Path("frozen.onnx"):
        raise ValueError("expected frozen documents")
    cache = w.DocumentIndex(folder / "cache.sqlite")
    docs, missing = cache.matrix(model, candidates, source["scope"])
    cache.db.close()
    # Match the resident path, including one query per encode, without using a live socket.
    base = w.cpu.make_session(model.document, 2)
    tuned = w.cpu.make_session(model.query, 2)
    mask = np.zeros(len(docs), dtype=np.float32)
    result = np.lib.format.open_memmap(folder / "scores.npy", mode="w+", dtype=np.float64,
                                       shape=(len(rows), 3, len(docs)))
    stats = []
    for i, row in enumerate(rows):
        start = perf_counter()
        text = [model.query_prefix + row["query"]]
        q0, q = [w.cpu.encode_onnx(sess, model.tokenizer, text, model.length) for sess in (base, tuned)]
        result[i, 0] = docs @ q0[0]
        result[i, 1] = np.sum(docs * q, axis=-1)
        scores, prob = w.rank_and_abstain(q, docs, mask, model.head)
        result[i, 2] = scores
        stats.append([prob, (perf_counter() - start) * 1000])
        if i % 100 == 0:
            print(i, "of", len(rows), flush=True)
    result.flush()
    params = {"projection": sha(folder / "projection.json"), "queries": sha(folder / "queries.json"),
              "rev": lock["rev"], "bundle": lock["sha"], "count": len(docs), "missing": missing,
              "config": model.config, "runs": stats}
    (folder / "paired.json").write_text(json.dumps(params))
    print("complete", len(rows), "per arm", len(docs), "documents", missing, "cache misses")


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[2] != "--release":
        raise SystemExit("usage: encode-probes.py PRIVATE_DIR --release VERIFIED_MODEL_DESCRIPTOR")
    os.umask(0o077)
    folder = Path(sys.argv[1]).resolve()
    if folder.stat().st_mode & 0o077:
        raise ValueError("scratch must be private")
    config = json.loads(Path(sys.argv[3]).read_text())
    os.chdir(config["run"])
    extract(folder, json.loads((folder / "queries.json").read_text()), config, load_worker())
