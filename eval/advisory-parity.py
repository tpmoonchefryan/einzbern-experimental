# SPDX-License-Identifier: Apache-2.0
"""Compare W CPU thread settings on verified local weights and synthetic requests.

Use Python -IB in the verified model directory. No user input or model code
is loaded. Never put this test or its data in a formal evaluation denominator.
"""
import gc
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import numpy as np

if not (sys.flags.isolated and sys.dont_write_bytecode and __debug__):
    raise RuntimeError("use python -IB without -O")
ROOT = Path(__file__).resolve().parents[1]
SUBJECTS = ("转交记录与部署", "授权条件和复核", "road transport events", "billing",
            "分发签名和安装包", "Planning a seminar", "实验调度与日志", "迁移与回切",
            "Run the backup on a local device", "What about consent flags?",
            "Autumn weather", "scientific data processing", "保存与读回",
            "Build releases from a frozen local artifact", "query: check the release")
QUERIES = [f"{SUBJECTS[i % len(SUBJECTS)]} run-{i} "
           + ("变更 审计 Review item " * (150 if i % 101 == 0 else i % 5))
           for i in range(512)]


def run(profile, kind, advice):
    file = ROOT / "runtime" / "worker.py"
    spec = importlib.util.spec_from_file_location("worker", file)
    worker = importlib.util.module_from_spec(spec)
    args = sys.argv
    try:
        sys.argv = [str(file), ":memory:", "--release"] + (["--advice-only"] if advice else [])
        spec.loader.exec_module(worker)
    finally:
        sys.argv = args
    assert worker.THREADS == (2 if advice else 4)
    index = worker.DocumentIndex(":memory:")
    mode = "fusion" if kind == "card" else "lora"
    digests, vectors = [], []
    calls = 0
    encode = worker.cpu.encode_onnx

    def check(*args):
        nonlocal calls
        v = encode(*args)
        assert np.isfinite(v).all()
        vectors.extend(hashlib.sha256(r.tobytes()).hexdigest() for r in v)
        calls += 1
        return v

    worker.cpu.encode_onnx = check
    for i, text in enumerate(QUERIES):
        g = i // 128
        req = {"slot": "W", "trace_id": "q_" + str(i), "input_text": text}
        if i % 128 == 0:
            req["candidates"] = [
                {"ref": "item_" + str(k), "revision": "rev_" + str(g), "status": "valid",
                 "kind": kind, "text": f"run-{k} {SUBJECTS[(k + g) % len(SUBJECTS)]} " +
                 ("long text 变更 " * (94 if k == 2 else (k % 3)))}
                for k in range((1, 23, 57, 256)[g])]
        msg = {"id": str(i), "request": req, "profile": profile, "mode": mode, "bundle": "offline",
               "scope": "test/" + str(g), "generation": "gen-" + str(g), "revision": "test"}
        result = worker.respond(msg, index)
        del result["elapsed_ms"]
        assert result["indexed"] == (1, 23, 57, 256)[g]
        assert len(result["order"]) == len(result["scores"]) == result["indexed"]
        raw = json.dumps(result, allow_nan=False, sort_keys=True, ensure_ascii=False).encode()
        digests.append(hashlib.sha256(raw).hexdigest())
    index.db.close()
    worker.cpu.encode_onnx = encode
    worker.sessions.clear()
    worker.models.clear()
    worker.prepared.clear()
    return digests, vectors, calls


if __name__ == "__main__":
    summary = {}
    for name, slot in [("w1", "minutes"), ("frozen", "card")]:
        base = run(name, slot, False)
        gc.collect()
        test = run(name, slot, True)
        assert len(base[1]) == 512 + 337
        summary[slot] = {"requests": len(base[0]), "vectors": len(base[1]), "calls": base[2],
                         "differentResults": sum(x != y for x, y in zip(base[0], test[0], strict=True)),
                         "differentVectors": sum(x != y for x, y in zip(base[1], test[1], strict=True))}
        gc.collect()
    print(json.dumps(summary, indent=2))
    assert all(not s["differentResults"] and not s["differentVectors"] for s in summary.values())
