# SPDX-License-Identifier: Apache-2.0
"""Recompute paired retrieval arms on the same candidates. No query or text in results."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import numpy as np


def read_json(folder, name, expected=None):
    data = (folder / name).read_bytes()
    if expected and hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("changed input " + name)
    return json.loads(data)


def rank(scores, target):
    order = np.argsort(-scores)
    place = int(np.flatnonzero(order == target)[0]) + 1 if target is not None else None
    return {"rank": place, "top": order[:3].tolist()}


def score(folder, w, path):
    paired = read_json(folder, "paired.json")
    cfg = paired["config"]
    pool = read_json(folder, "projection.json", paired["projection"])["candidates"]
    rows = read_json(folder, "queries.json", paired["queries"])
    valid = [c for c in pool if c["status"] == "valid"]
    labels = {c["ref"]: i for i, c in enumerate(valid)}
    scores = np.load(folder / "scores.npy", mmap_mode="r", allow_pickle=False)
    if len(labels) != paired["count"] or scores.shape != (len(rows), 3, len(valid)):
        raise ValueError("candidate mismatch")
    lex = w.cpu.LexicalIndex(valid)
    weights = cfg["dplus_fusion_config"]
    mask = np.zeros(len(valid))
    norm = w.cpu._z_norm
    with path.open("x") as dest:
        for i, row in enumerate(rows):
            text = row["query"]
            prob = paired["runs"][i][0]
            target = None if row["target"] is None else labels[row["target"]]
            frozen, adapter, head = scores[i]
            raw, symbol, supported = lex.score(text)
            base, words = norm(frozen), norm(raw)

            def fuse(dense, cosine, lexical, symbols):
                return w.fuse_scores(weights, valid, text, dense, cosine, lexical, symbols, mask)

            hybrid = fuse(head, base, words, symbol)
            arms = {"rrf": w.cpu.assisted_scores(frozen, head, raw, symbol),
                    "no_learned": w.cpu.assisted_scores(frozen, np.zeros_like(head), raw, symbol),
                    "rrf_no_head": w.cpu.assisted_scores(frozen, adapter, raw, symbol),
                    "base": frozen, "adapter": adapter, "head": head,
                    "lexical": raw, "hybrid": hybrid,
                    "no_head": fuse(adapter, base, words, symbol),
                    "no_base": fuse(head, 0.0, words, symbol),
                    "no_words": fuse(head, base, 0.0, symbol),
                    "no_symbols": fuse(head, base, words, 0.0)}
            if not all(np.isfinite(a).all() for a in arms.values()):
                raise ValueError("nonfinite scores")
            out = {k: rank(a, target) for k, a in arms.items()}
            dest.write(json.dumps({"i": i, "prob": prob, "supported": bool(supported),
                                   "abstain": prob >= cfg["abstain_prob_threshold"],
                                   "arms": out}) + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: score-probes.py PRIVATE_DIR OUTPUT")
    os.umask(0o077)
    module = Path(__file__).resolve().parents[1] / "runtime" / "worker.py"
    spec = importlib.util.spec_from_file_location("score_worker", module)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    score(Path(sys.argv[1]), worker, Path(sys.argv[2]))
