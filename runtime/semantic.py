# SPDX-License-Identifier: Apache-2.0
"""Cross-script evidence for frozen R only. No queries or source text on disk."""
from difflib import SequenceMatcher
import hashlib
import json
import re

import numpy as np

# Center both sides independently to discount language and formatting.
# These are fixed background sentences, not labels or records from a project.
REFERENCE = (
    ("Daily travel times between two cities", "两座城市之间的日常通行时间"),
    ("Weather conditions for an outdoor festival", "露天庆典当天的天气状况"),
    ("Species of trees found in mountains", "山地森林里的常见树种"),
    ("Planning the layout of a new kitchen", "新厨房的布局设计"),
    ("A summary of the economic history of the region", "本地区经济发展史概况"),
    ("A practical guide to maintaining a motor vehicle", "机动车日常保养的实用指南"),
    ("Terms for joining a neighborhood sports club", "加入社区运动俱乐部的条件"),
    ("Common patterns in scientific writing", "科研论文中常见的写作方式"),
    ("Information about the winter school program", "学校寒假课程的相关信息"),
    ("Management of medical supplies in hospitals", "医院的医用物资管理"),
    ("Important milestones for a product launch", "产品上市的重要时间节点"),
    ("Standards for reporting business expenses", "企业费用报告标准"),
    ("Converting a document to a different file format", "文档格式转换的具体步骤"),
    ("Rules for changing system configuration", "修改系统配置时的操作规则"),
    ("Collecting performance data from test results", "根据测试结果收集性能数据"),
    ("Identifying common errors in code reviews", "在代码审查中发现常见错误"),
)

HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
WORDS = re.compile(r"[A-Za-z]{3,}")


def language(text):
    # Short identifiers and mixed commands should use normal pins and lexical fallback.
    han = len(HAN.findall(text))
    words = len(WORDS.findall(text))
    if han >= 6 and han >= 2 * words:
        return 1
    if not han and words >= 4:
        return 0
    return None


def unit(vectors):
    return vectors / np.maximum(np.linalg.norm(vectors, axis=-1, keepdims=True), 1e-8)


def shared_subject(left, right, side):
    """Only a contiguous phrase already present in both short, plain texts."""
    if left == right or max(len(left), len(right)) > 384:
        return
    token = HAN if side else re.compile(r"[A-Za-z]+")
    allowed = r"[\u3400-\u4dbf\u4e00-\u9fff，。！：、\s]+" if side else r"[A-Za-z .,!?':\s-]+"
    if not all(re.fullmatch(allowed, s) for s in (left, right)):
        return
    a, b = list(token.finditer(left)), list(token.finditer(right))
    rows = [[m.group().casefold() for m in line] for line in (a, b)]
    i, j, n = SequenceMatcher(None, *rows, autojunk=False).find_longest_match()
    if n < (6 if side else 4):
        return
    phrase = left[a[i].start():a[i + n - 1].end()]
    other = right[b[j].start():b[j + n - 1].end()]
    if phrase.casefold() == other.casefold() and language(phrase) == side:
        return phrase


def fragments(text, side):
    """Bounded, literal spans. Never translate, complete or store a query."""
    if not text or len(text) > 160:
        return []
    if side:
        # A Chinese modifier commonly precedes 的. Do not split identifiers.
        left, marker, right = text.rpartition("的")
        return [left] if marker and len(left) >= 2 and len(right) >= 2 and HAN.fullmatch(left[0]) else []
    tokens = list(re.finditer(r"[a-zA-Z]+", text))
    if not 4 <= len(tokens) <= 32:
        return []
    return [text[tokens[round(len(tokens) * i / 4)].start():].strip(" .?!") for i in (1, 2, 3)]


def comparison_fragments(text, side):
    """Literal pieces only. Contrast both halves and an explicit modifier, if present."""
    if len(text) > 160:
        return []
    plain = r"[\u3400-\u4dbf\u4e00-\u9fff，。？！、 ]+" if side else r"[A-Za-z .,!?'-]+"
    if not re.fullmatch(plain, text) or language(text) != side:
        return []
    tokens = list((HAN if side else re.compile(r"[A-Za-z]+")).finditer(text))
    middle = round(len(tokens) / 2)
    pieces = [text[:tokens[middle - 1].end()], text[tokens[middle].start():]]
    if side:
        left, mark, right = text.rpartition("的")
        if mark and min(len(left), len(right)) >= 2:
            pieces += [left, right]
    else:
        mark = re.search(r"\b(of|for|on|in|at|by|to|from)\b", text, re.I)
        if mark and min(mark.start(), len(text) - mark.end()) > 2:
            pieces += [text[:mark.start()], text[mark.end():]]
    return list(dict.fromkeys(part.strip(" .?!，。！？") for part in pieces if part.strip(" .?!，。！？")))


FUNCTION_WORDS = frozenset((
    "a an the and of for on in at by to from with into before after during near between "
    "above under around upon about through over without onto our this using when how what "
    "where which why has have are were can may does your was you"
).split())


def omissions(text, side):
    """Local perturbations only. Never search for a modified question or title."""
    if side:
        spans = [(i, i + n) for n in (2, 3) for i in range(len(text) - n + 1)
                 if "的" not in text[i:i+n] and all(HAN.fullmatch(c) for c in text[i:i+n])]
    else:
        spans = [m.span() for m in re.finditer("[A-Za-z]+", text)
                 if m.group().lower() not in FUNCTION_WORDS]
    return [" ".join((text[:i] + text[j:]).split()) for i, j in spans]


def alignment(english, chinese, words, runs):
    """Can each English content word be distinguished from the topic as a whole?"""
    # Project out the full sentence. Otherwise every deletion gets credit
    # for all the unchanged text. Use the same orientation on both sides.
    x = unit(words - (words @ english)[:, None] * english)
    y = unit(runs - (runs @ chinese)[:, None] * chinese)
    matches = x @ y.T
    # An omission that matches everything provides no distinguishing evidence.
    baseline = np.maximum(matches.mean(axis=1, keepdims=True), matches.mean(axis=0, keepdims=True))
    return round(float((matches - baseline).max(axis=1).min()), 6)


def visible_headings(rows, titles):
    """A label may be removed from a work title, but not taken from a summary."""
    headings = [r["text"].partition("\n")[0] for r in rows
                if r["status"] == "valid" and r["ref"].startswith("work:")]
    return 1 <= len(titles) <= 21 and all(
        isinstance(t, str) and t and len(t) <= 160 and any(t in heading for heading in headings)
        for t in titles)


class CandidateFragments:
    """RAM only, one immutable R projection. No queries or scoring decisions."""
    def __init__(self):
        self.batches = {}
        self.count = 0

    def vectors(self, texts, encode):
        # Batch order and boundaries affect floating-point padding. Keep them
        # identical on a miss and hit. Never retain a slice of a query batch.
        key = hashlib.sha256(json.dumps(texts, ensure_ascii=False).encode()).digest()
        if key in self.batches:
            return self.batches[key]
        vectors = encode(texts)
        if len(self.batches) < 64 and self.count + len(texts) <= 512:
            self.batches[key] = vectors
            self.count += len(texts)
        return vectors


def uncached_vectors(texts, encode):
    # A displaced projection must use the same two batch shapes as a live one.
    return encode(texts)


def compare_sides(request, candidate, encode, candidate_vectors):
    if candidate_vectors is None:
        batch = encode(request + candidate)
        return batch[:len(request)], batch[len(request):]
    left = encode(request) if request else None
    right = candidate_vectors(candidate, encode) if candidate else None
    return left, right


def heading_pair(rows, side):
    """Recognize a single short, plain heading next to a one-line record."""
    if len(rows) != 2 or sum(t["text"].count("\n") for t in rows) != 1:
        return None
    row = next(t for t in rows if "\n" in t["text"])
    title, summary = row["text"].split("\n")
    plain = r"[\u3400-\u4dbf\u4e00-\u9fff，。、 ]+" if side else r"[A-Za-z .,!?'-]+"
    if (not summary.strip() or len(row["text"]) > 384 or len(title) > 160 or
            not re.fullmatch(plain, title) or language(title) != side):
        return None
    return row["ref"], title


class CrossLanguage:
    """Re-encode at most twelve visible candidates as queries for a symmetric comparison."""

    def __init__(self):
        self.means = None
        self.backgrounds = None

    def term_alignment(self, en, zh, english, chinese, encode, source=0, candidate_vectors=None):
        words, runs = omissions(en, 0), omissions(zh, 1)
        if not 2 <= len(words) <= 10 or len(runs) < 2 or len(words) + len(runs) > 32:
            return None
        if source and candidate_vectors is not None:
            y, x = compare_sides(runs, words, encode, candidate_vectors)
        else:
            x, y = compare_sides(words, runs, encode, candidate_vectors)
        return alignment(english, chinese, unit(x - self.means[0]), unit(y - self.means[1]))

    def comparison_evidence(self, subject, title, alternatives, encode, *, minimum_lead=None, candidate_vectors=None):
        """Challenge a proposed pair. The policy alone determines eligibility and links."""
        source = language(subject)
        if (self.means is None or source is None or language(title) != 1 - source or
                not isinstance(alternatives, list) or len(alternatives) > 20 or
                any(not isinstance(t, str) or not comparison_fragments(t, 1 - source) for t in alternatives)):
            return None
        query = comparison_fragments(subject, source)
        heading = comparison_fragments(title, 1 - source)
        if min(len(query), len(heading)) < 2:
            return None
        left, right = compare_sides([subject, *query], [title, *heading, *alternatives], encode, candidate_vectors)
        a = unit(left - self.means[source])
        b = unit(right - self.means[1 - source])
        full = float(a[0] @ b[0])
        rival_start = 1 + len(heading)
        strongest = max(float(np.max(a[1:] @ b[0])), float(np.max(b[1:rival_start] @ a[0])))
        others = [round(float(v @ a[0]), 6) for v in b[rival_start:]]
        score, margin = round(full, 6), round(full - strongest, 6)
        support = None
        # A positive floor only applies to a proposed addition. If the first
        # batch alone cannot satisfy it, omit the expensive second batch.
        # Return all observed scores. The caller always checks both leads.
        if minimum_lead is None or (others and margin >= minimum_lead and
                                    round(score - max(others), 6) >= minimum_lead):
            en, zh, english, chinese = (title, subject, b[0], a[0]) if source else (subject, title, a[0], b[0])
            support = self.term_alignment(en, zh, english, chinese, encode, source, candidate_vectors)
        return {"score": score, "margin": margin, "alignment": support, "others": others}

    def phrase_margin(self, focus, phrase, source, base, shared, encode, candidate_vectors=None):
        target = 1 - source
        a, b = fragments(focus, source), fragments(phrase, target)
        if not a and not b:
            return None
        left, right = compare_sides(a + ([] if base is not None else [focus]), b, encode, candidate_vectors)
        if base is None:
            base = unit(left[-1] - self.means[source])
        full = float(shared @ base)
        margin = 0.
        if a:
            variants = unit(left[:len(a)] - self.means[source])
            margin += full - float(np.max(variants @ shared))
        if b:
            variants = unit(right - self.means[target])
            margin += full - float(np.max(variants @ base))
        return round(margin, 6)

    def evidence(self, text, query, dense, candidates, encode, cache, focus=None, *,
                 complete=False, candidate_vectors=None):
        source = language(text)
        if source is None:
            return []
        target = 1 - source
        if complete and not 12 < len(candidates) <= 64:
            return []
        top = np.argsort(-dense, kind="stable")
        if not complete:
            top = top[:12]
        subset = [candidates[i] for i in top
                  if candidates[i]["status"] == "valid" and language(candidates[i]["text"]) == target]
        if not subset or (complete and len(subset) != len(candidates)):
            return []
        if self.means is None:
            anchors = [encode(list(side)) for side in zip(*REFERENCE)]
            self.means = [rows.mean(axis=0) for rows in anchors]
            self.backgrounds = [unit(rows - mean) for rows, mean in zip(anchors, self.means, strict=True)]
        missing = [row for row in subset if row["ref"] not in cache]
        if missing:
            # The cache belongs to one validated immutable generation, never to a global ref.
            values = encode([row["text"] for row in missing])
            for row, value in zip(missing, values, strict=True):
                cache[row["ref"]] = unit(value - self.means[target])
        docs = np.stack([cache[row["ref"]] for row in subset])
        centered = unit(query - self.means[source])
        scores = docs @ centered
        # Compare in both directions against the fixed, unrelated sentences.
        # The scale is a reference RMS, not a probability or a trained threshold.
        # No new inference or persistent cache entries are needed.
        forward = self.backgrounds[target] @ centered
        reverse = docs @ self.backgrounds[source].T
        peaks = np.maximum(np.max(forward), np.max(reverse, axis=1))
        scales = np.maximum(0.05, np.sqrt(np.maximum(np.mean(forward ** 2),
                                                     np.mean(reverse ** 2, axis=1))))
        result = sorted(({"ref": row["ref"], "score": round(float(score), 6),
                          "background_peak": round(float(peak), 6),
                          "background_rms": round(float(scale), 6)}
                         for row, score, peak, scale in zip(subset, scores, peaks, scales, strict=True)),
                        key=lambda item: -item["score"])
        # An exhaustive score table is independent of ordinary top-12
        # evidence. It may only be used to compare complete linked groups.
        if complete:
            return result
        # Strong independent agreement must beat the full pool, including the other script.
        if len(top) > 1 and result[0]["ref"] == candidates[top[0]]["ref"]:
            result[0]["dense"] = round(float(dense[top[0]]), 6)
            result[0]["gap"] = round(float(dense[top[0]] - dense[top[1]]), 6)
        if len(top) > 2 and len(result) >= 2 and (
                {candidates[i]["ref"] for i in top[:2]} == {r["ref"] for r in result[:2]}):
            # The JS policy must still verify that both records share a current decision.
            result[0]["pair_gap"] = round(float(dense[top[1]] - dense[top[2]]), 6)
            result[0]["pair_floor"] = round(float(dense[top[1]]), 6)
        # A similar opening and a repeated topic can otherwise count twice.
        # Summarize the shared text only. Links, eligibility, and the final
        # decision belong to the engine. Do not emit text or retain a query.
        if 3 <= len(result) == len(candidates):
            by_ref = {row["ref"]: i for i, row in enumerate(candidates)}
            pair = tuple(sorted(by_ref[item["ref"]] for item in result[:2]))
            key = ("shared", *pair)
            phrase = None
            if key not in cache:
                phrase = shared_subject(*(candidates[i]["text"] for i in pair), target)
                cache[key] = None if not phrase else unit(encode([phrase])[0] - self.means[target])
            shared = cache[key]
            if shared is not None:
                comparison = self.backgrounds[source] @ shared
                best = max(float(dense[i]) for i in pair)
                other = max(float(dense[i]) for i in range(len(candidates)) if i not in pair)
                result[0]["subject"] = {
                    "score": round(float(shared @ centered), 6),
                    "lead": round(best - other, 6),
                    "background_peak": round(float(max(forward.max(), comparison.max())), 6),
                    "background_rms": round(float(max(.05, np.sqrt(max(np.mean(forward ** 2),
                                                                        np.mean(comparison ** 2))))), 6),
                }
                # This evidence can only veto an otherwise eligible choice.
                # Reuse the document embedding but never memoize query spans.
                if (focus and focus in text and len(focus) <= 160 and language(focus) == source
                        and result[0]["score"] >= .20):
                    phrase = phrase or shared_subject(*(candidates[i]["text"] for i in pair), target)
                    margin = self.phrase_margin(focus, phrase, source, centered if focus == text else None,
                                                shared, encode, candidate_vectors)
                    if margin is not None:
                        result[0]["subject"]["phrase_margin"] = margin
            elif (focus and focus == text and len(focus) <= 160 and result[0]["score"] >= .24 and
                  result[1]["score"] >= .20 and result[0]["score"] - result[2]["score"] >= .05):
                heading = heading_pair([candidates[i] for i in pair], target)
                if heading:
                    ref, title = heading
                    key = ("heading", ref)
                    if key not in cache:
                        cache[key] = unit(encode([title])[0] - self.means[target])
                    vector = cache[key]
                    margin = self.phrase_margin(focus, title, source, centered, vector, encode, candidate_vectors)
                    if margin is not None:
                        item = next(row for row in result[:2] if row["ref"] == ref)
                        item["heading"] = {"score": round(float(vector @ centered), 6),
                                           "phrase_margin": margin}
        return result
