# SPDX-License-Identifier: Apache-2.0
"""Local embedding, scoring and event transforms from the reviewed CPU export."""
import math
import re
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# Frequent English function words may still participate in ranking, but cannot
# establish that the pool contains evidence for a request.
FUNCTION_WORDS = frozenset("""
a an the and or but is are was were be been being do does did can could will would
should may might must have has had to by for of at in on into over out from with as
that these those this it its how what when where which who why if then than so
me my we us our you your they them their he she his her about up
""".split())

T_INV = {0: "now", 1: "later", 2: "silent"}

TOKEN_RE = re.compile(r"[a-zA-Z0-9_]+|[\u4e00-\u9fff]")
SYM_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_./:-]{2,}|`[^`]{2,}`")


def gelu(x: np.ndarray) -> np.ndarray:
    return 0.5 * x * (1.0 + np.vectorize(math.erf)(x / math.sqrt(2.0)))


def relu(x: np.ndarray) -> np.ndarray:
    return np.maximum(x, 0.0)


def sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, float(x)))))


def softmax(x: np.ndarray) -> np.ndarray:
    z = x - np.max(x)
    e = np.exp(z)
    return e / np.sum(e)


def _z_norm(arr: np.ndarray) -> np.ndarray:
    if len(arr) <= 1:
        return np.zeros_like(arr, dtype=np.float64)
    return (arr - float(arr.mean())) / max(float(arr.std()), 1e-6)


def tokenize_bilingual(text: str) -> list[str]:
    raw = TOKEN_RE.findall((text or "").lower())
    toks: list[str] = []
    cjk: list[str] = []
    for t in raw:
        if len(t) == 1 and "\u4e00" <= t <= "\u9fff":
            cjk.append(t)
            toks.append(t)
        else:
            for i in range(len(cjk) - 1):
                toks.append(cjk[i] + cjk[i + 1])
            cjk = []
            if len(t) >= 2:
                toks.append(t)
    for i in range(len(cjk) - 1):
        toks.append(cjk[i] + cjk[i + 1])
    return toks


def extract_symbols(text: str) -> set[str]:
    return {m.group(0).strip("`").lower() for m in SYM_RE.finditer(text or "")}


def lexical_scores_raw(sample: dict[str, Any]) -> np.ndarray:
    q_toks = Counter(tokenize_bilingual(sample.get("input_text", "")))
    cands = sample.get("candidates", [])
    if not cands or not q_toks:
        return np.zeros(len(cands), dtype=np.float64)
    df: Counter[str] = Counter()
    cand_tfs: list[Counter[str]] = []
    for c in cands:
        tf = Counter(tokenize_bilingual(c.get("text", "")))
        cand_tfs.append(tf)
        for tok in tf:
            df[tok] += 1
    n_cands = len(cands)
    scores = np.zeros(n_cands, dtype=np.float64)
    for idx, tf in enumerate(cand_tfs):
        sc = 0.0
        for tok in q_toks:
            if tok in tf:
                idf = math.log(1.0 + (n_cands - df[tok] + 0.5) / (df[tok] + 0.5))
                sc += idf * min(tf[tok], 3) * (1.5 if len(tok) >= 2 else 0.4)
        scores[idx] = sc
    return scores


def reciprocal(scores):
    """Equal scores share the average rank. A flat ranking supplies no preference."""
    values, inverse, counts = np.unique(-scores, return_inverse=True, return_counts=True)
    if len(values) < 2:
        return np.zeros_like(scores, dtype=np.float64)
    midpoints = np.cumsum(counts) - 0.5 * (counts - 1)
    return 1.0 / (20.0 + midpoints[inverse])


def fusion_scores(frozen, lexical, symbols):
    # Rank scales need not be calibrated to one another. A zero-overlap item gets
    # no lexical vote. Symbol agreement contributes at most half a first-place vote.
    words = np.where(lexical > 0, reciprocal(lexical), 0.0)
    return reciprocal(frozen) + words + 0.025 * symbols


def assisted_scores(frozen, learned, lexical, symbols):
    return fusion_scores(frozen, lexical, symbols) + 0.5 * reciprocal(learned)


class _Postings:
    """Immutable local row numbers, with no links to prior views or queries."""

    def __init__(self, candidates, positions, symbol_sizes):
        terms, symbols = {}, {}
        for i, pos in enumerate(positions):
            c = candidates[pos]
            for word, tf in Counter(tokenize_bilingual(c["text"])).items():
                terms.setdefault(word, []).append((i, min(tf, 3)))
            names = extract_symbols(c["text"])
            symbol_sizes[pos] = len(names)
            for name in names:
                symbols.setdefault(name, []).append(i)
        self.symbols = symbols
        self.terms = {}
        for word, hits in terms.items():
            indices, frequency = zip(*hits)
            self.terms[word] = (np.array(indices, dtype=np.intp), np.array(frequency, dtype=np.int8))


class LexicalIndex:
    """Map postings to one private projection before any counting or scoring."""

    def __init__(self, candidates, previous=None, remap=None):
        self.size = len(candidates)
        self.rows = candidates
        self.symbol_sizes = np.zeros(self.size)
        self.parts = []
        new = np.ones(self.size, dtype=bool)
        if previous is not None:
            # Keep at most three dense blocks plus one fresh block. Rebuild
            # sparse blocks so even long update histories retain at most
            # twice the current row count, without a chain of parents.
            largest = sorted(previous.parts, key=lambda part: len(part[1]), reverse=True)
            for postings, old in largest[:3]:
                positions = np.full(len(old), -1, dtype=np.intp)
                visible = old >= 0
                positions[visible] = remap[old[visible]]
                kept = positions >= 0
                if 2 * np.count_nonzero(kept) < len(old):
                    continue
                new[positions[kept]] = False
                self.symbol_sizes[positions[kept]] = previous.symbol_sizes[old[kept]]
                self.parts.append((postings, positions))
        additions = np.flatnonzero(new)
        if len(additions):
            self.parts.append((_Postings(candidates, additions, self.symbol_sizes), additions))

    def _hits(self, word):
        for postings, positions in self.parts:
            hits = postings.terms.get(word)
            if hits is None:
                continue
            indices, frequency = hits
            mapped = positions[indices]
            kept = mapped >= 0
            yield mapped[kept], frequency[kept]

    def matches(self, text, candidates, *, discount_common=False):
        words = {w for w in tokenize_bilingual(text) if len(w) >= 2} - FUNCTION_WORDS
        # Require more support from one passage as queries get longer.
        threshold = 3 if len(words) >= 8 else min(len(words), 2)
        if not threshold:
            return []

        def enough(i):
            overlap = words.intersection(tokenize_bilingual(self.rows[i]["text"]))
            if len(overlap) < threshold:
                return False
            if not discount_common or len(overlap) * 2 >= len(words):
                return True
            # Widely repeated boilerplate alone cannot establish support in a large pool.
            counts = (sum(len(ids) for ids, _ in self._hits(t)) for t in overlap)
            return sum(count * 5 < self.size for count in counts) >= threshold

        return [i for i in candidates if enough(i)]

    def score(self, text, include=None):
        # IDF and normalization are defined on the surviving optional pool after pins.
        keep = None
        count = self.size
        if include is not None:
            keep = np.zeros(self.size, dtype=bool)
            keep[include] = True
            count = len(include)
        raw = np.zeros(self.size)
        supported = False
        for word in dict.fromkeys(tokenize_bilingual(text)):
            hits = list(self._hits(word))
            df = sum(len(ids) if keep is None else np.count_nonzero(keep[ids]) for ids, _ in hits)
            if not df:
                continue
            if len(word) >= 2:
                supported = True
            idf = math.log(1.0 + (count - df + 0.5) / (df + 0.5))
            for indices, frequency in hits:
                raw[indices] += idf * frequency * (1.5 if len(word) >= 2 else 0.4)
        names = extract_symbols(text)
        overlap = np.zeros(self.size)
        for name in names:
            for postings, positions in self.parts:
                if name in postings.symbols:
                    mapped = positions[postings.symbols[name]]
                    overlap[mapped[mapped >= 0]] += 1
        mask = overlap > 0
        overlap[mask] /= np.sqrt(len(names) * self.symbol_sizes[mask])
        if include is not None:
            return raw[include], overlap[include], supported
        return raw, overlap, supported


def make_session(onnx_path: Path, threads: int) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])


def encode_onnx(sess: ort.InferenceSession, tok: Tokenizer, texts: list[str], max_len: int) -> np.ndarray:
    tok.enable_truncation(max_length=max_len)
    pad_id = tok.token_to_id("<pad>")
    if pad_id is None:
        pad_id = tok.token_to_id("[PAD]") or 0
    tok.enable_padding(pad_id=pad_id)
    encs = tok.encode_batch(texts)
    input_ids = np.array([e.ids for e in encs], dtype=np.int64)
    attention_mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
    return sess.run(None, {"input_ids": input_ids, "attention_mask": attention_mask})[0].astype(np.float32)


def extract_t_event_vec(ef: dict[str, Any] | None, mask_host: bool = False) -> np.ndarray:
    ef = ef or {}
    host = str(ef.get("host") or "")
    return np.array([
        min(float(ef.get("turn_idx", 0)) / 50.0, 2.0),
        min(float(ef.get("turns_since_last_recall", 10)) / 20.0, 2.0),
        1.0 if ef.get("prev_tool_error") else 0.0,
        min(float(ef.get("error_streak", 0)) / 5.0, 2.0),
        min(float(ef.get("already_shown_count", 0)) / 10.0, 2.0),
        1.0 if ef.get("has_recall_output") else 0.0,
        min(float(ef.get("new_min_ids_in_output", 0)) / 5.0, 2.0),
        0.0 if mask_host else (1.0 if "claude" in host.lower() else 0.0),
    ], dtype=np.float32)


def _cjk_ratio(text: str) -> float:
    s = text or ""
    if not s:
        return 0.0
    cjk = sum(1 for ch in s if "\u4e00" <= ch <= "\u9fff")
    alpha = sum(1 for ch in s if ch.isascii() and ch.isalpha())
    denom = cjk + alpha
    return (cjk / denom) if denom > 0 else 0.0
