# SPDX-License-Identifier: Apache-2.0
"""Cross-script evidence for frozen R only. No queries or source text on disk."""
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


class CrossLanguage:
    """Re-encode at most twelve visible candidates as queries for a symmetric comparison."""

    def __init__(self):
        self.means = None
        self.backgrounds = None

    def evidence(self, text, query, dense, candidates, encode, cache):
        source = language(text)
        if source is None:
            return []
        target = 1 - source
        top = np.argsort(-dense, kind="stable")[:12]
        subset = [candidates[i] for i in top
                  if candidates[i]["status"] == "valid" and language(candidates[i]["text"]) == target]
        if not subset:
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
        # Strong independent agreement must beat the full pool, including the other script.
        if len(top) > 1 and result[0]["ref"] == candidates[top[0]]["ref"]:
            result[0]["dense"] = round(float(dense[top[0]]), 6)
            result[0]["gap"] = round(float(dense[top[0]] - dense[top[1]]), 6)
        if len(top) > 2 and len(result) >= 2 and (
                {candidates[i]["ref"] for i in top[:2]} == {r["ref"] for r in result[:2]}):
            # The JS policy must still verify that both records share a current decision.
            result[0]["pair_gap"] = round(float(dense[top[1]] - dense[top[2]]), 6)
            result[0]["pair_floor"] = round(float(dense[top[1]]), 6)
        return result
