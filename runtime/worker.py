"""Line-oriented, local CPU worker. Model files and the helper are checked by the parent."""
from collections import namedtuple
import ctypes
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import sqlite3
import sys
import time

import numpy as np

# A model directory must never supply executable Python.
spec = importlib.util.spec_from_file_location("emx_cpu", Path(__file__).with_name("cpu.py"))
PUBLIC = len(sys.argv) > 2 and sys.argv[2] == "--release"
CONFIG = json.loads(Path("config.json").read_text()) if PUBLIC else {}
# Two ordered W workers share the previous four-thread CPU allocation.
# Keep R, T and offline evaluation on their original settings.
ADVICE_ONLY = PUBLIC and sys.argv[3:] == ["--advice-only"]
THREADS = 2 if ADVICE_ONLY else 4
cpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpu)
semantic_spec = importlib.util.spec_from_file_location("emx_semantic", Path(__file__).with_name("semantic.py"))
semantic = importlib.util.module_from_spec(semantic_spec)
semantic_spec.loader.exec_module(semantic)
cross_language = semantic.CrossLanguage()
FROZEN = Path("onnx_exports/frozen_e5_small_doc_encoder")
NAMES = {"r1": "R__prod_v1_r_lora_B", "r2": "R__prod_v2_r_lora_B_soup3_wise07",
         "w1": "W__prod_v1_dual_dora_C_kl"}
TIMING = Path("bundles/T/prod_v1_events_mlp_znorm")
sessions = {}
models = {}
histories = {}
prepared = {}
Projection = namedtuple("Projection", "candidates docs lexical semantic fragments slot stamp", defaults=("R", None))


def advice_gelu(x):
    """Keep the reference input precision and Python libm for every element."""
    source = np.ascontiguousarray(x / math.sqrt(2.0))
    if source.dtype not in (np.dtype("float32"), np.dtype("float64")):
        return cpu.gelu(x)
    # Avoid two full object arrays and their per-value Python allocations.
    values = memoryview(source.ravel())
    y = np.fromiter(map(math.erf, values), dtype=np.float64, count=source.size)
    return 0.5 * x * (1.0 + y.reshape(x.shape))


def gelu_function():
    library = Path(__file__).with_name("erf.dylib")
    if not library.exists():
        return advice_gelu if ADVICE_ONLY else cpu.gelu
    vector_erf = ctypes.CDLL(str(library)).emx_erf
    vector_erf.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
    vector_erf.restype = None

    def gelu(x):
        # Preserve the reference division in the original precision, then
        # evaluate erf in double precision on a separate contiguous array.
        y = np.array(x / math.sqrt(2.0), dtype=np.float64, order="C", copy=True)
        vector_erf(y.ctypes.data, y.size)
        return 0.5 * x * (1.0 + y)

    probe = np.linspace(-10, 10, 257, dtype=np.float32)
    return gelu if np.array_equal(gelu(probe), cpu.gelu(probe)) else cpu.gelu


gelu = gelu_function()


def rank_and_abstain(q, docs, obsolete, head):
    """Adapter ranking and abstention only. The failed relation head is never evaluated."""
    prod = docs * q
    cos = np.sum(prod, axis=-1)
    pairs = np.concatenate([prod, np.abs(q - docs), cos[:, None], obsolete[:, None]], axis=-1)
    h = gelu(pairs @ head["pair_proj.0.weight"].T + head["pair_proj.0.bias"])
    delta = (h @ head["pair_proj.3.weight"].T + head["pair_proj.3.bias"]).squeeze(-1) * 0.5
    scores = (float(head["logit_scale"]) * cos + float(head["obsolete_bias"]) * obsolete
              + float(head["score_bias"]) + delta)
    top = np.argsort(-scores)[:3]
    top_scores = scores[top]
    top_cos = np.sort(cos)[::-1]
    valid = scores[obsolete < 0.5]
    features = np.array([
        top_scores[0], min(20, max(0, float(top_scores[0]) - float(top_scores[min(len(top)-1, 1)]))),
        np.mean(top_scores), np.mean(obsolete[top]), np.max(valid) if len(valid) else -1e4,
        top_cos[0], max(0, float(top_cos[0] - top_cos[min(len(top)-1, 1)])), np.mean(cos)
    ], dtype=np.float32)
    hidden = gelu(features @ head["abstain_head.0.weight"].T + head["abstain_head.0.bias"])
    logit = (hidden @ head["abstain_head.2.weight"].T + head["abstain_head.2.bias"]).squeeze()
    return scores.astype(np.float64), cpu.sigmoid(float(logit))


def session(path):
    if path not in sessions:
        sessions[path] = cpu.make_session(path, THREADS)
    return sessions[path]


def arrays(path):
    with np.load(path, allow_pickle=False) as data:
        return dict(data)


def failure_code(exc):
    """Do not disclose SQLite messages, source paths or any model input."""
    if isinstance(exc, ValueError) and str(exc) == "damaged_vector":
        return "index_corrupt"
    if isinstance(exc, sqlite3.Error):
        primary = getattr(exc, "sqlite_errorcode", 0) & 255
        if primary in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            return "index_busy"
        if primary in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
            return "index_corrupt"
        return "index_storage"
    return "worker_failure"


class DocumentIndex:
    """Exact dense retrieval over the current request only. Cached rows never grant visibility."""

    def __init__(self, path, max_rows=524288):
        if not isinstance(max_rows, int) or max_rows < 1:
            raise ValueError("invalid embedding cache bound")
        self.path = path
        self.max_rows = max_rows
        self._db = None
        self.stage = "model"

    def _trim(self, db):
        # Fixed-size document vectors, oldest insertions first. A rowid range
        # seek avoids scanning the table or rewriting timestamps on every hit.
        # Holes left by corruption repair can only reduce the retained count.
        db.execute("DELETE FROM embeddings WHERE rowid <= (SELECT max(rowid) FROM embeddings) - ?",
                   (self.max_rows,))

    @property
    def db(self):
        # Open inside the request error boundary. A lock during startup must
        # not kill a worker or turn into an unclassified transport failure.
        if self._db is None:
            previous = self.stage
            self.stage = "index_open"
            db = sqlite3.connect(self.path, timeout=2.5)
            try:
                # The three independent workers must not race to switch
                # journal modes on a new file. Respect the existing mode.
                db.execute("CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, vector BLOB, digest BLOB)")
                # A previous release may have left an oversized database.
                # Do not acquire the writer lock to open an ordinary read.
                if db.execute("SELECT 1 FROM embeddings WHERE rowid <= "
                              "(SELECT max(rowid) FROM embeddings) - ? LIMIT 1", (self.max_rows,)).fetchone():
                    with db:
                        self._trim(db)
            except Exception:
                db.close()
                raise
            self._db = db
            self.stage = previous
        return self._db

    def matrix(self, model, candidates, scope):
        self.stage = "index_read"
        # No text, paths or bare user IDs in SQLite. Revision + content invalidate independently.
        texts = [f"{model.doc_prefix}[status={c['status']}] {c['text']}" for c in candidates]
        keys = [hashlib.sha256(json.dumps([scope, model.index_id, c["ref"], c["revision"], text],
                                         ensure_ascii=False).encode()).hexdigest()
                for c, text in zip(candidates, texts)]
        result = np.empty((len(keys), 384), dtype=np.float32)
        missing = []
        for i, key in enumerate(keys):
            row = self.db.execute("SELECT vector,digest FROM embeddings WHERE id=?", (key,)).fetchone()
            if row is None:
                missing.append(i)
                continue
            data, digest = row
            if (not isinstance(data, bytes) or len(data) != 1536 or
                    hashlib.sha256(key.encode() + data).digest() != digest or
                    not np.isfinite(np.frombuffer(data, dtype="<f4")).all()):
                # Do not delete another worker's replacement of this row.
                self.stage = "index_repair"
                try:
                    with self.db:
                        self.db.execute("DELETE FROM embeddings WHERE id=? AND vector IS ? AND digest IS ?",
                                        (key, data, digest))
                except sqlite3.Error as error:
                    # Failed cleanup must not turn proven corruption into a
                    # retryable lock. Never serve this row on either path.
                    raise ValueError("damaged_vector") from error
                raise ValueError("damaged_vector")
            result[i] = np.frombuffer(data, dtype="<f4")
        # Group similar lengths to avoid padding the entire library to its longest clauses.
        if len(missing) > 24:
            missing.sort(key=lambda i: len(texts[i]))
        for start in range(0, len(missing), 24):
            batch = missing[start:start + 24]
            self.stage = "index_encode"
            encoded = cpu.encode_onnx(session(model.document), model.tokenizer,
                                      [texts[i] for i in batch], min(model.length, 320))
            if encoded.shape != (len(batch), 384) or not np.isfinite(encoded).all():
                raise ValueError("invalid_embedding")
            # Keep inference and hashing outside the single SQLite writer.
            values = []
            for i, vector in zip(batch, encoded, strict=True):
                result[i] = vector
                data = vector.astype("<f4").tobytes()
                values.append((keys[i], data, hashlib.sha256(keys[i].encode() + data).digest()))
            self.stage = "index_write"
            with self.db:
                self.db.executemany("INSERT OR IGNORE INTO embeddings VALUES (?,?,?)", values)
                self._trim(self.db)
        self.stage = "ranking"
        return result, len(missing)

    def projected_matrix(self, model, candidates, scope, previous, remap):
        if not candidates:
            return np.empty((0, 384), dtype=np.float32), 0, None
        # External commits (including damage/repair) force the normal digest
        # and finite checks. Use the version from *before* the read so a
        # concurrent commit cannot certify vectors read before that commit.
        self.stage = "index_read"
        db = self.db
        version = db.execute("PRAGMA data_version").fetchone()[0]
        stamp = (db, model.index_id, version, db.total_changes)
        if previous is None or previous.stamp != stamp:
            docs, encoded = self.matrix(model, candidates, scope)
        else:
            reused = np.flatnonzero(remap >= 0)
            new = np.ones(len(candidates), dtype=bool)
            new[remap[reused]] = False
            additions = [candidates[i] for i in np.flatnonzero(new)]
            vectors, encoded = self.matrix(model, additions, scope)
            docs = np.empty((len(candidates), 384), dtype=np.float32)
            docs[remap[reused]] = previous.docs[reused]
            docs[new] = vectors
        return docs, encoded, (db, model.index_id, version, db.total_changes)


class Retriever:
    def __init__(self, profile, revision):
        self.profile = profile
        if PUBLIC:
            key = {"r1": "r", "w1": "w", "frozen": "frozen"}[profile]
            self.config = CONFIG.get(key, {})
            tokenizer = Path("tokenizer.json")
            self.query = Path(key + ".onnx")
            self.document = self.query if self.config.get("dual_side") else Path("frozen.onnx")
            self.head = arrays(key + ".npz") if self.config else None
        else:
            directory = Path("onnx_exports") / NAMES[profile] if profile != "frozen" else FROZEN
            self.config = {} if profile == "frozen" else json.loads((directory / "onnx_bundle_config.json").read_text())
            tokenizer = directory / "tokenizer/tokenizer.json"
            self.query = directory / ("encoder_hybrid_fp16_int8.onnx" if profile == "r2" else "encoder_emb_fp16.onnx")
            self.document = self.query if self.config.get("dual_side") else FROZEN / "encoder_emb_fp16.onnx"
            self.head = arrays(directory / "task_heads_numpy.npz") if self.config else None
        template = self.config.get("input_template", {})
        self.tokenizer = cpu.Tokenizer.from_file(str(tokenizer))
        self.length = int(template.get("max_length", 512))
        self.doc_prefix = template.get("doc_prefix", "passage: ")
        self.query_prefix = template.get("query_prefix", "query: ")
        self.index_id = hashlib.sha256(json.dumps([revision, str(self.document), self.doc_prefix,
            self.length, hashlib.sha256(tokenizer.read_bytes()).hexdigest(),
            "status-320-v1"]).encode()).hexdigest()

    def project(self, req, index, mode, scope, previous):
        candidates = req["candidates"]
        # Only exact rows in the newly authorized pool may reuse work. A
        # revision alone does not bind status or content. Never carry over
        # cached comparison evidence, fragments or candidate lists.
        remap = None
        if previous is not None:
            current = {row["ref"]: i for i, row in enumerate(candidates)}
            remap = np.full(len(previous.candidates), -1, dtype=np.intp)
            for old, row in enumerate(previous.candidates):
                i = current.get(row["ref"])
                if i is not None and candidates[i] == row:
                    remap[old] = i
        docs, encoded, stamp = index.projected_matrix(self, candidates, scope, previous, remap)
        if self.document != self.query:
            sessions.pop(self.document, None)
        lexical = None
        if mode in ("assisted", "fusion"):
            lexical = cpu.LexicalIndex(candidates, previous.lexical if previous else None, remap)
        fragments = (semantic.CandidateFragments() if mode == "fusion" and req["slot"] == "R"
                     and 2 <= len(candidates) <= 64 else None)
        return Projection(candidates, docs, lexical, {}, fragments, req["slot"], stamp), encoded

    def rank(self, req, index, mode, scope, generation=None, skip=(), retain=None):
        encoded = 0
        lexical_index = include = None
        if generation:
            # A generation can be named only on the private parent/worker pipe.
            key = (self.profile, scope, generation, mode)
            if "candidates" in req:
                prior = prepared.get((self.profile, scope, retain, mode))
                if prior and prior.slot != req["slot"]:
                    prior = None
                prepared[key], encoded = self.project(req, index, mode, scope, prior)
            projection = prepared[key]
            if projection.slot != req["slot"]:
                raise ValueError("invalid projection")
            # Mirror the parent's two entries, even on a cache hit.
            for old in list(prepared):
                if old[0] == self.profile and old != key and old[2] != retain:
                    del prepared[old]
            candidates, docs, lexical_index = projection.candidates, projection.docs, projection.lexical
            semantic_cache, fragments = projection.semantic, projection.fragments
            if skip:
                omitted = set(skip)
                include = [i for i, row in enumerate(candidates) if row["ref"] not in omitted]
                candidates = [candidates[i] for i in include]
                docs = docs[include]
        else:
            candidates = req["candidates"]
            if candidates:
                docs, encoded = index.matrix(self, candidates, scope)
        if not candidates:
            if req["trace_id"] == "preload":
                session(self.query)
            return dict(ranked=[], abstain=True, index_id=self.index_id, indexed=0, encoded=0)
        query = cpu.encode_onnx(session(self.query), self.tokenizer,
                                [self.query_prefix + req["input_text"]], self.length)
        obsolete = np.array([c["status"] == "obsolete" for c in candidates], dtype=np.float32)
        abstain = False
        extra = {}
        if self.head is not None:
            score, prob = rank_and_abstain(query, docs, obsolete, self.head)
            threshold = float(self.config.get("abstain_prob_threshold", 0.5))
            extra.update(abstain_probability=prob, threshold=threshold)
            abstain = prob >= threshold
        else:
            score = (docs @ query[0]).astype(np.float64)
        order = None
        # Pure adapter scoring never executes lexical or symbolic ranking, even for preselection.
        if mode == "fusion":
            if self.profile != "frozen" or lexical_index is None:
                raise ValueError("unsupported fusion policy")
            raw, symbols, supported = lexical_index.score(req["input_text"], include)
            dense = score
            score = cpu.fusion_scores(dense, raw, symbols)
            order = np.argsort(-score, kind="stable")
            top = order[:3]
            visible = top if include is None else [include[i] for i in top]
            discount = req["slot"] == "R" and not skip and len(candidates) >= 24
            matches = lexical_index.matches(req["input_text"], visible,
                                            discount_common=discount) if supported else []
            abstain = not matches
            if abstain and req["slot"] == "R" and not skip:
                def encode(texts):
                    return cpu.encode_onnx(session(self.query), self.tokenizer,
                                           [self.query_prefix + t for t in texts], min(self.length, 320))
                candidate_vectors = fragments.vectors if fragments else None
                extra["cross_language"] = cross_language.evidence(
                    req["input_text"], query[0], dense, candidates, encode, semantic_cache, req.get("subject"),
                    candidate_vectors=candidate_vectors)
                if generation and req.get("compare_groups") is True:
                    scores = cross_language.evidence(
                        req["input_text"], query[0], dense, candidates, encode, semantic_cache, complete=True,
                        candidate_vectors=candidate_vectors)
                    if scores:
                        extra["group_scores"] = scores
            if req["slot"] == "W":
                extra["matched_refs"] = [lexical_index.rows[i]["ref"] for i in matches]
            extra["unsupported"] = abstain
        elif mode == "assisted":
            if self.profile != "r1" or lexical_index is None:
                raise ValueError("unsupported assisted policy")
            frozen = cpu.encode_onnx(session(self.document), self.tokenizer,
                                     [self.query_prefix + req["input_text"]], self.length)
            raw, symbols, supported = lexical_index.score(req["input_text"], include)
            score = cpu.assisted_scores(docs @ frozen[0], score, raw, symbols)
            extra["unsupported"] = not supported
            abstain = abstain or not supported
        elif mode == "hybrid":
            score = self.fuse(req, score, obsolete, docs)
            if self.profile == "r2":
                abstain = False  # reference hybrid profile uses --disable-abstain
        if generation:
            if order is None:
                order = np.argsort(-score)
            return dict(ranked=[], order=order.tolist(), scores=np.round(score, 5).tolist(),
                        abstain=bool(abstain), index_id=self.index_id, indexed=len(docs),
                        encoded=encoded, **extra)
        ranked = [{"ref": candidates[i]["ref"], "revision": candidates[i]["revision"],
                   "score": round(float(score[i]), 5)} for i in np.argsort(-score)]
        if self.profile == "r2" and mode == "hybrid":
            tau = self.config["split_conformal_taus"]["0.10"]
            extra["abstention_disabled"] = True
            extra["conformal_selected_refs"] = [x["ref"] for x in ranked[:3] if x["score"] >= tau]
        return dict(ranked=ranked, abstain=bool(abstain), index_id=self.index_id, indexed=len(docs),
                    encoded=encoded, **extra)

    def fuse(self, req, scores, obsolete, docs):
        weights = self.config["dplus_fusion_config"]
        candidates = req["candidates"]
        text = req["input_text"]
        cosine = np.zeros(len(candidates))
        if weights["w_cos"]:
            # R v1 combines the adapted query with a second, frozen-E5 query.
            if self.document != (Path("frozen.onnx") if PUBLIC else FROZEN / "encoder_emb_fp16.onnx"):
                raise ValueError("incompatible_document_index")
            frozen_query = cpu.encode_onnx(session(self.document), self.tokenizer,
                                           [self.query_prefix + text], self.length)
            cosine = cpu._z_norm((docs @ frozen_query[0]).astype(np.float64))
        terms = cpu.extract_symbols(text)
        symbol = np.zeros(len(candidates))
        if terms:
            for i, c in enumerate(candidates):
                match = cpu.extract_symbols(c["text"])
                if match:
                    symbol[i] = len(terms & match) / math.sqrt(len(terms) * len(match))
        lexical = cpu._z_norm(cpu.lexical_scores_raw(req))
        return fuse_scores(weights, candidates, text, scores, cosine, lexical, symbol, obsolete)


def fuse_scores(weights, candidates, text, scores, cosine, lexical, symbol, obsolete):
    wn, wl = weights["w_n"], weights["w_lex"]
    if abs(cpu._cjk_ratio(text) - np.mean([cpu._cjk_ratio(c["text"]) for c in candidates[:8]])) >= 0.35:
        wn += wl
        wl = 0.0
    return (wn * cpu._z_norm(scores) + weights["w_cos"] * cosine + wl * lexical
            + weights["w_sym"] * symbol - weights["w_obs"] * obsolete)


def timing(req, scope):
    if "timing" not in models:
        cfg = CONFIG["timing"] if PUBLIC else json.loads((TIMING / "bundle_config.json").read_text())["online_znorm_config"]
        models["timing"] = (cfg, arrays("t.npz" if PUBLIC else TIMING / "events_mlp_numpy.npz"))
    cfg, weights = models["timing"]
    features = req["event_features"]
    key = (scope, features["host"].lower())
    if key not in histories and len(histories) >= 128:
        del histories[next(iter(histories))]
    n, mean, m2 = histories.get(key, (0, np.zeros(7), np.zeros(7)))
    x = cpu.extract_t_event_vec(features, mask_host=cfg.get("mask_host_dim", True))
    n += 1
    delta = x[:7] - mean
    mean += delta / n
    m2 += delta * (x[:7] - mean)
    histories[key] = (n, mean, m2)
    wt = n / (n + cfg.get("m_prior", 5.0))
    prior = np.array(cfg["prior_std_7"])
    mu = wt * mean + (1 - wt) * np.array(cfg["prior_mean_7"])
    sd = wt * (np.sqrt(m2 / n) if n > 1 else prior) + (1 - wt) * prior
    clip = cfg.get("clip", 4)
    x[:7] = np.clip((x[:7] - mu) / np.maximum(sd, 1e-4), -clip, clip)
    x[7] = 0
    hidden = cpu.relu(x @ weights["0.weight"].T + weights["0.bias"])
    probs = cpu.softmax(hidden @ weights["2.weight"].T + weights["2.bias"])
    action = cpu.T_INV[int(np.argmax(probs))]
    return dict(action=action, ranked=[], abstain=action == "silent", event_count=n)


def respond(msg, index):
    start = time.perf_counter()
    req = msg["request"]
    profile = msg["profile"]
    if msg.get("mode") == "comparison_evidence":
        if ADVICE_ONLY or profile != "frozen" or req["slot"] != "R" or profile not in models:
            raise ValueError("invalid comparison")
        model = models[profile]
        index.stage = "ranking"

        def encode(texts):
            return cpu.encode_onnx(session(model.query), model.tokenizer,
                                   [model.query_prefix + t for t in texts], min(model.length, 320))

        projection = prepared.get((profile, msg.get("scope"), msg.get("generation"), "fusion"))
        candidate_vectors = semantic.uncached_vectors
        if projection and projection.fragments and semantic.visible_headings(
                projection.candidates, [req["heading"], *req["alternatives"]]):
            candidate_vectors = projection.fragments.vectors
        return cross_language.comparison_evidence(req["subject"], req["heading"], req["alternatives"], encode,
                                                  minimum_lead=req.get("minimum_lead"),
                                                  candidate_vectors=candidate_vectors)
    if profile == "timing":
        result = timing(req, msg["scope"])
    else:
        if profile not in models:
            models[profile] = Retriever(profile, msg["revision"])
        index.stage = "ranking"
        result = models[profile].rank(req, index, msg["mode"], msg["scope"],
                                      msg.get("generation"), msg.get("skip", []), msg.get("retain"))
    reason = "ABSTAIN" if result["abstain"] else "RANKED"
    if result.get("unsupported"):
        reason = "NO_TERM_SUPPORT"
    if profile == "timing":
        reason = "EVENT_" + result["action"].upper()
    return dict(trace_id=req["trace_id"], slot=req["slot"], bundle_id=msg["bundle"],
                reason_code=reason,
                elapsed_ms=round((time.perf_counter() - start) * 1000, 3), **result)


if __name__ == "__main__":
    cache = DocumentIndex(sys.argv[1])
    for line in sys.stdin:
        request_id = None
        cache.stage = "model"
        try:
            message = json.loads(line)
            request_id = message["id"]
            response = respond(message, cache)
            print(json.dumps({"id": request_id, "result": response}, allow_nan=False), flush=True)
        except Exception as exc:
            code = failure_code(exc)
            print(json.dumps({"id": request_id, "error": code, "stage": cache.stage}), flush=True)
