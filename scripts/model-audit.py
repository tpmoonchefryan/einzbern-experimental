# SPDX-License-Identifier: Apache-2.0
"""Offline inspection of the approved training export. Emit only runtime data."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import zipfile

import numpy as np
import onnx
from onnx import TensorProto, numpy_helper

if not __debug__:
    raise RuntimeError("Optimized Python disables the audit assertions")
os.umask(0o077)
root, dest = map(Path, sys.argv[1:])
dest.mkdir(parents=True, exist_ok=False)
checksum = (root / "SHA256SUMS").read_bytes()
assert hashlib.sha256(checksum).hexdigest() == "736e475515ea9d792776c142a4879c0cf44b9017ea846f66dd3a64045ac6a8d5"
hashes = {line[66:]: line[:64] for line in checksum.decode().splitlines()}
base = "intfloat/multilingual-e5-small"
revision = "614241f622f53c4eeff9890bdc4f31cfecc418b3"
unsafe = re.compile(rb"(?i)(?:/(?:users|home|root|content|private/var)/|[A-Z]:\\Users\\|"
                    rb"[\w.+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN [A-Z ]*PRIVATE KEY|"
                    rb"(?:work|workspace|minutes|project):[a-f0-9]{24}|"
                    rb"(?:gh[pousr]_|sk-|github_pat_)[a-z0-9_-]{20,}|"
                    rb"\bTCRN-[A-Z]+-(?:MIN|STORY|INIT|EPIC)-\d+|sanitized_data/|teacher_cache/)")
seen = set()


def source(name):
    file = root / name
    assert file.resolve().is_relative_to(root.resolve()) and file.is_file() and not file.is_symlink()
    with file.open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == hashes[name], name
    seen.add(name)
    return file


def read(name):
    return json.loads(source(name).read_bytes())


def scan(data):
    assert not unsafe.search(data), "possible private identifier in artifact"


def tensor(t, mask=False):
    assert t.data_location == TensorProto.DEFAULT and not t.external_data and not t.string_data
    assert not t.doc_string and not t.metadata_props
    a = numpy_helper.to_array(t)
    assert a.dtype.kind in "bifu"
    # The exported attention mask uses a single negative infinity per layer.
    assert np.isfinite(a).all() or (mask and a.shape == (1,) and np.isneginf(a[0]))
    t.ClearField("raw_data")


def graph(name, output):
    path = source("onnx_exports/" + name + "/encoder_emb_fp16.onnx")
    onnx.checker.check_model(str(path))
    model = onnx.load(path, load_external_data=False)
    graph = model.graph
    assert not (model.metadata_props or model.functions or model.training_info or model.doc_string)
    assert not (graph.sparse_initializer or graph.doc_string or graph.metadata_props)
    assert [i.name for i in graph.input] == ["input_ids", "attention_mask"]
    assert len(graph.output) == 1 and graph.output[0].type.tensor_type.elem_type == TensorProto.FLOAT
    assert len(graph.node) == 1304 and len(graph.initializer) == 197
    for node in graph.node:
        assert node.domain == "" and not node.doc_string and not node.metadata_props
        for attr in node.attribute:
            assert attr.type in (attr.INT, attr.INTS, attr.FLOAT, attr.FLOATS, attr.TENSOR, attr.STRING)
            if attr.type == attr.TENSOR:
                tensor(attr.t, node.op_type == "Constant" and "/attention/self/" in node.name)
    for t in graph.initializer:
        tensor(t)
    scan(model.SerializeToString())
    # Copy the byte-identical source, never the inspection graph with tensor bodies removed.
    data = path.read_bytes()
    assert hashlib.sha256(data).hexdigest() == hashes[str(path.relative_to(root))]
    (dest / output).write_bytes(data)


rank = {"logit_scale", "obsolete_bias", "score_bias"}
for layer in ("pair_proj.0", "pair_proj.3", "abstain_head.0", "abstain_head.2"):
    rank.update([layer + ".weight", layer + ".bias"])


def weights(name, output, expected):
    path = source(name)
    with zipfile.ZipFile(path) as raw, np.load(path, allow_pickle=False) as pack:
        assert not raw.comment and len(pack.files) == len(set(pack.files))
        select = {}
        for key in pack.files:
            assert key in expected or (expected == rank and re.fullmatch(r"relation_head\.[03]\.(weight|bias)", key))
            array = pack[key]
            assert array.dtype == np.float32 and np.isfinite(array).all()
            if key in expected:
                select[key] = array
        assert set(select) == expected
        np.savez(dest / output, **select)


summary = read("metrics/dataset_summary.json")["privacy_audit_data"]
assert summary["passed"] and summary["violation_count"] == 0
teachers = read("manifest.json")["teachers"]
registry = read("hf_model_registry.json")
for slot, name in (("semantic", "Qwen/Qwen4-35B-A3B-FP8"), ("reranker", "Qwen/Qwen3-Reranker-8B")):
    teacher = teachers[slot]
    assert teacher["model_id"] == name and teacher["license"] == "apache-2.0"
    assert registry[name]["sha"] == teacher["revision"]
assert registry[base]["license"] == "mit" and registry[base]["sha"] == revision
source("src/prepare_data.py")
source("src/run_exp53_dplus_stage2_and_prod_v1.py")
source("src/run_exp55b_qwen4_chrono_error_and_online_znorm.py")
frozen = "frozen_e5_small_doc_encoder"
f_cfg = read("onnx_exports/" + frozen + "/doc_encoder_config.json")
assert (f_cfg["base_model_id"], f_cfg["base_model_revision"], f_cfg["license"]) == (base, revision, "mit")
graph(frozen, "frozen.onnx")
vocab = read("onnx_exports/" + frozen + "/tokenizer/tokenizer.json")["model"]["vocab"]
assert len(vocab) == 250002
config = {}
for key, name, arm in [("r", "R__prod_v1_r_lora_B", "B_reranker"),
                       ("w", "W__prod_v1_dual_dora_C_kl", "C_qwen4_kl")]:
    folder = "onnx_exports/" + name + "/"
    cfg = read(folder + "onnx_bundle_config.json")
    assert (cfg["base_model_id"], cfg["base_model_revision"], cfg["base_model_license"]) == (base, revision, "mit")
    assert cfg["training"]["arm"] == arm and cfg["dual_side"] == (key == "w")
    config[key] = {k: cfg[k] for k in ("dual_side", "abstain_prob_threshold", "dplus_fusion_config")}
    tok = source(folder + "tokenizer/tokenizer.json").read_bytes()
    data = json.loads(tok)
    assert data["model"]["vocab"] == vocab
    assert [t["content"] for t in data["added_tokens"]] == ["<s>", "<pad>", "</s>", "<unk>", "<mask>"]
    if key == "r":
        (dest / "tokenizer.json").write_bytes(tok)
    else:
        assert (dest / "tokenizer.json").read_bytes() == tok
    graph(name, key + ".onnx")
    weights(folder + "task_heads_numpy.npz", key + ".npz", rank)
timing = "bundles/T/prod_v1_events_mlp_znorm/"
config["timing"] = read(timing + "bundle_config.json")["online_znorm_config"]
assert config["timing"]["mask_host_dim"] and len(config["timing"]["prior_mean_7"]) == 7
weights(timing + "events_mlp_numpy.npz", "t.npz", {"0.weight", "0.bias", "2.weight", "2.bias"})
(dest / "config.json").write_text(json.dumps(config, allow_nan=False, sort_keys=True) + "\n")
for file in dest.iterdir():
    if file.suffix != ".onnx":
        scan(file.read_bytes())
print(json.dumps(dict(checkedSources=len(seen), graphs=3, numericHeads=3, privateMarkers=0,
                      distinctVocabulary=len(vocab), trainingAudit=summary["passed"], files=len(list(dest.iterdir())))))
