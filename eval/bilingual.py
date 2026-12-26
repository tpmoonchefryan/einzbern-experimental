# SPDX-License-Identifier: Apache-2.0
"""Paired synthetic retrieval controls. Use a local, verified CPU export and no host data."""
import argparse
import importlib.util
import json
import subprocess
from collections import Counter
from pathlib import Path

import numpy as np

SOURCE = Path(__file__).resolve()
INPUT = SOURCE.with_suffix(".tsv")
spec = importlib.util.spec_from_file_location("emx_cpu", SOURCE.parents[1] / "runtime/cpu.py")
cpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpu)
spec = importlib.util.spec_from_file_location("emx_semantic", SOURCE.parents[1] / "runtime/semantic.py")
semantic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(semantic)

ZH = ["{}", "关于{}，之前是怎么决定的？", "查找{}的相关记录", "交接前请复核{}的要求",
      "整理最近的讨论，重点是{}。", "当前任务涉及{}，请查一下旧方案"]
EN = ["{}", "What was decided about {}?", "Find previous records on {}",
      "Check the requirements for {} before handoff", "Review earlier discussions on {}",
      "The current task concerns {}. Look up the previous policy."]
# Unrelated to the regular topics. Included only as distractors for large pools.
OBJECTS = ["wind tunnel", "submarine", "research vessel", "art gallery", "restaurant stove",
           "city bridge", "cricket pitch", "lighthouse", "bicycle path", "nursery",
           "copper mine", "forest trail", "ski slope", "orchard", "chess club", "ballet stage"]
ACTIONS = ["painting", "measuring", "cleaning", "maintaining", "locating", "modeling",
           "inspecting", "photographing", "designing", "restoring", "managing", "closing"]


OBJECTS_ZH = "风洞 潜水艇 科考船 艺术馆 餐厅炉灶 城市桥梁 板球场 灯塔 自行车道 苗圃 铜矿 森林步道 滑雪道 果园 棋社 芭蕾舞台".split()
ACTIONS_ZH = "涂装 测量 清洗 维护 定位 建模 巡查 拍摄 设计 修复 管理 关闭".split()


def make_samples():
    topics = [line.split("\t") for line in INPUT.read_text().splitlines()]
    assert len(topics) == len({row[0] for row in topics}) == len({row[1] for row in topics}) == 96
    for source, target, direction, templates in [(1, 0, "zh-en", ZH), (0, 1, "en-zh", EN)]:
        passages = [row[target] for row in topics]
        for i, row in enumerate(topics):
            for variant, template in enumerate(templates):
                yield direction, i, variant, template.format(row[source]), passages


def encode(root, out):
    tokenizer = cpu.Tokenizer.from_file(str(root / "tokenizer.json"))
    session = cpu.make_session(root / "frozen.onnx", 2)
    corpus = {}
    examples = []
    for direction, i, variant, query, docs in make_samples():
        if direction not in corpus:
            if direction == "zh-en":
                extra = [f"Field notes on {action} the {obj} at site {site}"
                         for action in ACTIONS for obj in OBJECTS for site in range(8)]
            else:
                extra = [f"第{site}号场地的{obj}{action}现场记录"
                         for action in ACTIONS_ZH for obj in OBJECTS_ZH for site in range(8)]
            corpus[direction] = docs + extra
        examples.append((direction, i, variant, query))

    def batch(texts, length):
        return np.vstack([cpu.encode_onnx(session, tokenizer, texts[i:i+16], length)
                          for i in range(0, len(texts), 16)])

    scores = {}
    for direction, docs in corpus.items():
        d = batch(["passage: [status=valid] " + t for t in docs], 320)
        q = batch(["query: " + t for k, _, _, t in examples if k == direction], 512)
        scores[direction] = q @ d.T
        scores[direction + "queries"] = q
        scores[direction + "passages"] = batch(["query: " + t for t in docs], 320)
    scores["means"] = np.stack([batch(["query: " + t for t in side], 320).mean(axis=0)
                                for side in zip(*semantic.REFERENCE)])
    out.mkdir(parents=True, exist_ok=True)
    np.savez(out / "scores.npz", **scores)
    (out / "synthetic.json").write_text(json.dumps({"examples": examples, "corpus": corpus}, ensure_ascii=False))


def conditions(folder, split):
    data = json.loads((folder / "synthetic.json").read_text())
    scores = dict(np.load(folder / "scores.npz"))
    offsets = Counter()
    for lang, i, v, query in data["examples"]:
        q = scores[lang + "queries"][offsets[lang]]
        sim = scores[lang][offsets[lang]]
        offsets[lang] += 1
        if (i < 32) != (split == "dev"):
            continue
        docs = data["corpus"][lang]
        # Match positives and absent-target controls on query, pool size and distractor order.
        shuffle = np.random.default_rng(90401 + i)
        others = [int(t) for t in shuffle.permutation(96) if t != i]
        for size in (4, 24, 95, len(docs) - 1):
            confounders = (others + list(range(96, len(docs))))[:size]
            for missing in (False, True):
                target = None if missing else i
                ids = confounders.copy()
                if not missing:
                    ids[(i * 7 + 3) % size] = i
                yield lang, i, v, query, size, target, ids, sim[ids], docs, scores, q


def evaluate(folder, split):
    # Reuse the worker's exact scoring code with independently precomputed embeddings.
    worker = semantic.CrossLanguage()
    cache = {}
    records = folder / (split + ".jsonl")
    with records.open("w") as stream:
        for lang, i, v, query, size, target, ids, sim, docs, scores, q in conditions(folder, split):
            worker.means = scores["means"]
            if lang not in cache:
                vectors = scores[lang + "passages"]
                cache[lang] = ({text: k for k, text in enumerate(docs)}, vectors, {},
                               [{"text": text, "status": "valid", "ref": k} for k, text in enumerate(docs)])
            index, embeddings, memory, all_rows = cache[lang]
            pool = [all_rows[k] for k in ids]
            top = np.argsort(-sim, kind="stable")[:3]
            lexical = cpu.LexicalIndex([pool[k] for k in top]).matches(query, range(3))
            assert not lexical, "cross-script control has unexpected lexical support"
            evidence = worker.evidence(query, q, sim, pool,
                                       lambda texts: embeddings[[index[t] for t in texts]], memory)
            row = dict(lang=lang, topic=i, variant=v, size=size, target=target, evidence=evidence,
                       dense=ids[top[0]], score=float(sim[top[0]]), gap=float(sim[top[0]]-sim[top[1]]))
            print(json.dumps(row), file=stream)
    subprocess.run(["node", SOURCE.with_suffix(".mjs"), records], check=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", type=Path)
    ap.add_argument("--encode", type=Path, help="verified CPU export with tokenizer.json and frozen.onnx")
    ap.add_argument("--split", choices=("dev", "test"), default="dev")
    args = ap.parse_args()
    if args.encode:
        encode(args.encode, args.folder)
    evaluate(args.folder, args.split)
