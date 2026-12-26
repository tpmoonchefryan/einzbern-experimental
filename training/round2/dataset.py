# SPDX-License-Identifier: Apache-2.0
"""Build a new private round. No library discovery, live documents or network access."""
import argparse
import datetime as dt
import json
import random
import re
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path

from common import (ACTIONS, FIELDS, SPLITS, TRACKS, WORDS, check, digest, file_sha, load, write)


def moment(value):
    return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(dt.timezone.utc)


def save_task(root, subdir, name, docs, rows):
    """Candidate order and IDs are independent of gains. None means the complete corpus."""
    data, answers = [], {}
    for q, pool, group, facet, gold, rel, known in rows:
        ident = digest([name, q, pool, group])[:24]
        check(ident not in answers, 'duplicate example')
        check(len(set(gold)) == len(gold) and set(gold) <= set(known), 'unjudged target')
        check(len(known) == len(set(known)) and (pool is None or set(known) <= set(pool)), 'bad shortlist')
        check(len(rel) == len(gold) and all(0 <= i < len(docs) for i in known), 'bad gain')
        data.append(dict(id=ident, text=q, pool=pool))
        answers[ident] = dict(group=group, facet=facet, gold=gold, relation=rel, judged=known)
    write(root / subdir / (name + '.json'), dict(track=name.split('.')[0], docs=docs, queries=data))
    write(root / subdir / (name + '.labels.json'), answers)
    return dict(rows=len(rows), docs=len(docs), positive=sum(bool(x[4]) for x in rows),
                groups=len(set(x[2] for x in rows)), facets=dict(Counter(x[3] for x in rows)))


# Different names, expressions and prompt constructions in each partition.
TOPICS = [
    ('认证', '核实登录凭据来源', '登入被拒', '访问身份无法确认', '无人值守的身份验证', 'sign-in failed'),
    ('快照', '校验分卷与恢复点', '备份不全', '存档有卷缺失', '还原时找不齐所有分片', 'restore from an incomplete backup'),
    ('索引', '检查文档增量和重建水位', '检索看不到新条目', '搜索仍然命中旧记录', '查找刚录入的内容没有结果', 'missing search results'),
    ('发布', '比对签名与附件摘要', '新版本校验失败', '下载包的指纹有差异', '来源验证没有通过', 'verify release assets'),
    ('并发', '按队列和租约限制写入', '多进程争用锁', '两个任务抢同一资源', '多个写入者互相阻塞', 'parallel writers collide'),
    ('断点', '核对分片游标与已提交批次', '中断后有重复', '重新开始时多跑了一段', '任务恢复后如何避免重复处理', 'resume interrupted work'),
    ('路由', '复核通道与宿主入口', '安装后进错服务', '入口指向另一套引擎', '客户端请求到了旧服务', 'wrong backend after install'),
    ('配额', '预估余额和单位消耗', '可用时长不足', '用量即将超限', '资源不够完成本次运行', 'usage limit reached'),
]
CONDITIONS = [('单机', '本机', '本地', '桌面端'), ('联机', '远端', '云上', '在线实例'), ('离线', '断网', '无网络', '隔离机')]
STAGES = [('执行前', '启动前', '尚未开始', '准备阶段'), ('结束后', '收尾', '已完成', '退出阶段')]
PREFIX = ('Amber Cedar Indigo Moss Quartz Birch Coral Dune', 'Flint Glow Ivory Jade Luna Mint Pearl Reef',
          'Arbor Brook Comet Elm Fern Hazel Maple Rain')
SUFFIX = 'Anchor Beam Crane Delta Echo Field Grove Hill Isle Lake Moon Nest Peak Ridge Shore Vale'.split()


def synthetic(split, track, n=128):
    z = SPLITS.index(split)
    products = [a + ' ' + b for a in PREFIX[z].split() for b in SUFFIX][:n]
    rng = random.Random('round-2.1/' + split + '/' + track)
    items = [(p, t, c, side) for p in range(n) for t in range(8) for c in range(3) for side in range(2)]
    rng.shuffle(items)
    ix = {key: i for i, key in enumerate(items)}
    docs, rows = [], []
    for p, t, c, side in items:
        role = (STAGES[side][0] if track == 'R' else
                (('决定', '并行例外')[side] if track == 'W-minutes' else ('操作经验', '故障排查')[side]))
        label, task = TOPICS[t][:2]
        kind = ('工单', '纪要', '经验卡')[(t + c + p) % 3] if track == 'R' else ''
        docs.append(f'{kind}{role} · {products[p]} {CONDITIONS[c][0]} · {label}。{task}。')
    for p, product in enumerate(products):
        group = digest([split, product])[:18]
        # Every training passage is a positive at least once. Evaluation uses a
        # balanced sample of targets and the complete, shuffled shared pool.
        for c in range(3):
            for t in range(8):
                if split != 'train' and (p + t + c) % 4:
                    continue
                env = CONDITIONS[c][z + 1]
                text = TOPICS[t][z + 2]
                for side in (0, 1) if track == 'R' else (0,):
                    marker = STAGES[side][z + 1] if track == 'R' else ('拟修订原决定并保留配套例外' if track == 'W-minutes' else '新经验')
                    templates = [f'{product} {env} {marker} 遇到{text}，核对哪些依据？',
                                 f'{marker}｜{text}。环境为{env}，涉及 {product}，查一下相关记录。',
                                 f'请找出 {product} 在{env}的{marker}适用项。问题是{text}。']
                    q = templates[z]
                    facet = 'paraphrase'
                    if (p + t) % 5 == 0:
                        q = f'{product} [{env}] {marker} / {TOPICS[t][-1]}'
                        facet = 'mixed'
                    elif (p + c) % 4 == 0:
                        q += f' 关注{TOPICS[t][0]}，仅限{CONDITIONS[c][0]}。'
                        facet = 'literal'
                    gold = [ix[p, t, c, side]]
                    rel = ['applicable']
                    if track != 'R':
                        gold.append(ix[p, t, c, 1])
                        rel = ['supersede' if track == 'W-minutes' else 'related', 'coexist']
                    # Same topic under another condition, same name, and same
                    # condition with a different topic. No permanent negative roles.
                    hard = [ix[p, t, (c + 1) % 3, side], ix[p, (t + 1) % 8, c, side],
                            ix[(p + 1) % n, t, c, side], ix[p, t, (c - 1) % 3, 1 - side]]
                    if track == 'R':
                        hard.append(ix[p, t, c, 1 - side])
                    known = gold + hard
                    while len(known) < 12:
                        j = rng.randrange(len(docs))
                        if j not in known:
                            known.append(j)
                    rng.shuffle(known)
                    rows.append((q, None, group, facet, gold, rel, known))
            # Counterfactuals leave the corpus untouched. Deliberately share anchors.
            noise = ('花期预测', '烘焙温度', '天文观测', '植被识别', '拼写检查', '颜色分级',
                     '行程规划', '工具翻译', '支付退款', '页面边距', '出行预算', '录音音量')
            extra = noise[4 * z + (p + c) % 4]
            mode = ('实验室沙箱', '只读镜像站', '封存冷备库')[z]
            label = TOPICS[(p + c) % 8][0]
            for text, tag in [(f'{product} {env} 新问题涉及{extra}。', 'off_topic'),
                              (f'{product} {label} 在{mode}的处理，排除{env}方案。', 'wrong_scope')]:
                known = [ix[p, (p + c) % 8, k, j] for k in range(3) for j in range(2)]
                known.extend(rng.sample([i for i in range(len(docs)) if i not in known], 6))
                rng.shuffle(known)
                rows.append((text, None, group, tag, [], [], known))
    rng.shuffle(rows)
    return docs, rows


# Historical text is never emitted. Keep ordered occurrences of common concepts
# from a fixed vocabulary. Reject collisions, ambiguous negatives and lost targets.
TERMS = re.compile('|'.join(w if not w.isascii() else rf'(?<![a-z]){w}(?![a-z])' for w in WORDS))


@lru_cache(maxsize=32768)
def concepts(text):
    return ' '.join(dict.fromkeys(TERMS.findall(text.lower())))[:1000].strip()


def source(path, audit):
    pins = load(audit)['inputDigests']
    data = {}
    for slot in 'rwt':
        for split in SPLITS:
            name = f'{slot}_real_{split}.jsonl'
            check(file_sha(path / name) == pins[name], 'historical input differs from audit')
            data[slot, split] = [json.loads(line) for line in (path / name).read_text().splitlines()]
    return data


def history(data, slot, split, blocked, stats):
    docs, index, rows, seen = [], {}, [], set()
    rng = random.Random('concepts/' + slot + split)
    for rec in data[slot, split]:
        if rec.get('source_subtype') == 'real_host_trajectory':
            stats['exposure_only'] += 1
            continue
        if rec['task_family_id'] in blocked:
            stats['family_overlap'] += 1
            continue
        q = concepts(rec['input_text'])
        if len(q.split()) < 3 or q in seen or q in blocked:
            stats['ambiguous_query'] += 1
            continue
        positive = set(rec['gold_positive_refs'])
        pool, gold = {}, {}
        for c in rec['candidates']:
            if (c['status'] != 'valid' or moment(c['recorded_at']) > moment(rec['as_of'])
                    or c['project'] != rec['project'] or c['ref'] in blocked):
                stats['ineligible_docs'] += 1
                continue
            text = concepts(c['text'])
            if len(text.split()) < 3 or text in blocked or text == q:
                continue
            if c['ref'] in positive:
                gold[text] = c['relation_type']
            pool[text] = pool.get(text, 0) + 1
        if len(positive) != len(gold) or any(pool[t] != 1 for t in gold):
            stats['lost_or_colliding_positive'] += 1
            continue
        candidates = [t for t in pool if pool[t] == 1]
        if len(candidates) < 5 or (not gold and not rec['should_abstain']):
            stats['incomplete_pool'] += 1
            continue
        seen.add(q)
        rng.shuffle(candidates)
        for t in candidates:
            if t not in index:
                index[t] = len(docs)
                docs.append(t)
        ids = [index[t] for t in candidates]
        rows.append((q, ids, digest(rec['task_family_id'])[:18], 'weak_history',
                     [index[t] for t in gold], list(gold.values()), ids))
    return docs, rows


def events(data, root):
    groups = defaultdict(list)
    for split in SPLITS:
        for r in data['t', split]:
            groups[r['host'], r['task_family_id']].append(r)
    for g in groups.values():
        g.sort(key=lambda r: (moment(r['as_of']), r['trace_id']))
    dates = sorted(moment(r['as_of']) for (h, _), g in groups.items() if h == 'codex' for r in g)
    t1, t2 = (dates[int(len(dates) * x)] for x in (0.7, 0.8))
    bins = defaultdict(list)
    for (host, key), g in groups.items():
        check(host in ('codex', 'claude-code'), 'unknown host')
        first, last = (moment(g[i]['as_of']) for i in (0, -1))
        fold = ('other_host' if host != 'codex' else 'train' if last < t1 else
                'dev' if first >= t1 and last < t2 else 'test' if first >= t2 else 'quarantine')
        for r in g:
            ef = r['event_features']
            x = [ef[k] for k in FIELDS]
            check(all(type(v) in (int, bool) and 0 <= v < 10**7 for v in x), 'bad event feature')
            source = {'observed_immediate_recheck_new_cue': 'observed', 'observed_deferred_recheck': 'observed',
                      'verifiable_recent_recall_cooldown_no_new_error': 'cooldown',
                      'verifiable_duplicate_already_shown': 'duplicate'}[ef['verifiability_basis']]
            bins[fold].append((moment(r['as_of']), digest([host, key])[:18], x, ACTIONS.index(r['gold_action']), source))
    report = {}
    for fold, rows in sorted(bins.items()):
        report[fold] = dict(n=len(rows), groups=len(set(r[1] for r in rows)),
                            sources=dict(Counter(r[4] for r in rows)), counts=dict(Counter(ACTIONS[r[3]] for r in rows)))
        if fold == 'quarantine':
            continue
        rows.sort(key=lambda r: r[0])
        report[fold]['start'] = str(rows[0][0].date())
        report[fold]['end'] = str(rows[-1][0].date())
        write(root / fold / 'T.json', [dict(session=g, x=x) for _, g, x, _, _ in rows])
        write(root / fold / 'T.labels.json', [dict(action=y, basis=b) for _, _, _, y, b in rows])
    return report


def build(root, archive=None, audit=None, n=128):
    root.mkdir(parents=True, exist_ok=False)
    stats = {}
    for split in SPLITS:
        for track in TRACKS:
            stats[split + '/' + track] = save_task(root, split, track, *synthetic(split, track, n))
    if archive:
        data = source(archive, audit)
        # Guard against both cross-slot target reuse and shared candidate contents.
        blocked = set()
        for split in reversed(SPLITS):
            for k, name in [('r', 'R.history'), ('w', 'W-minutes.history')]:
                dropped = Counter()
                docs, rows = history(data, k, split, blocked, dropped)
                stats[split + '/' + name] = save_task(root, split, name, docs, rows)
                stats[split + '/' + name]['filtered'] = dict(dropped)
            for k in 'rw':
                for row in data[k, split]:
                    blocked.update([row['task_family_id'], concepts(row['input_text'])])
                    for c in row['candidates']:
                        blocked.update([c['ref'], concepts(c['text'])])
        stats['T'] = events(data, root)
    write(root / 'manifest.json', dict(schema=2, summary=stats, hashes={
        str(p.relative_to(root)): file_sha(p) for p in sorted(root.glob('*/*.json'))}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('out', type=Path)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--audit', type=Path)
    args = parser.parse_args()
    build(args.out, args.archive, args.audit)
