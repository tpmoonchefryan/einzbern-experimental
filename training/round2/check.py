# SPDX-License-Identifier: Apache-2.0
"""Validate the pinned files before any teacher, student or scorer consumes them."""
import argparse
import itertools
from collections import Counter
from pathlib import Path
import re

from common import TRACKS, WORDS, check, digest, file_sha, load


def fetch(root, split, name):
    pins = load(root / 'manifest.json')['hashes']
    key = split + '/' + name + '.json'
    path = root / key
    check(path.is_file() and not path.is_symlink() and file_sha(path) == pins[key], 'wrong digest ' + key)
    return load(path)


def pairs(root, split, name):
    data = fetch(root, split, name)
    answers = fetch(root, split, name + '.labels')
    check(data['track'] == name.split('.')[0] and data['track'] in TRACKS, 'wrong task')
    check(len(data['queries']) == len(answers) and len(answers) > 0, 'empty or incomplete dataset')
    return data, answers


def verify(root, splits):
    used, report = {}, {}
    check(load(root / 'manifest.json')['schema'] == 2, 'wrong schema')
    for split in splits:
        assets = set()
        events = fetch(root, split, 'T')
        labels = fetch(root, split, 'T.labels')
        check(len(events) == len(labels) and events, 'event coverage')
        for event, label in zip(events, labels):
            check(set(event) == {'x', 'session'} and len(event['x']) == 7
                  and re.fullmatch('[0-9a-f]{18}', event['session'])
                  and all(type(x) in (int, bool) and 0 <= x < 10**7 for x in event['x']), 'event leakage')
            check(set(label) == {'basis', 'action'} and label['action'] in (0, 1, 2)
                  and label['basis'] in ('observed', 'cooldown', 'duplicate'), 'invalid proxy')
            assets.add(event['session'])
        report[split + '/T'] = len(events)
        if split != 'other_host':
            for name in (*TRACKS, 'R.history', 'W-minutes.history'):
                data, ans = pairs(root, split, name)
                docs, rows = data['docs'], data['queries']
                seen, coverage = set(), Counter()
                check(len(docs) == len(set(docs)), 'duplicate passages')
                synthetic = not name.endswith('.history')
                if synthetic:
                    check(len(docs) >= 6000, 'pool too small')
                for r in rows:
                    check(set(r) == {'id', 'text', 'pool'} and r['id'] not in seen, 'query leakage')
                    seen.add(r['id'])
                    a = ans[r['id']]
                    check(r['id'] == digest([name, r['text'], r['pool'], a['group']])[:24], 'mismatched key')
                    assets.add(a['group'])
                    gold, known = a['gold'], a['judged']
                    check(len(gold) == len(set(gold)) == len(a['relation']) and set(gold) < set(known)
                          and len(set(known)) == len(known) and all(type(i) is int and 0 <= i < len(docs)
                                                                  for i in known), 'bad labels')
                    if synthetic:
                        check(r['pool'] is None and len(known) == 12, 'narrowed synthetic pool')
                    else:
                        check(r['pool'] == known, 'bad historical pool')
                    coverage.update(gold)
                if synthetic and split == 'train':
                    check(len(coverage) == len(docs) and set(coverage.values()) == {1}, 'fixed positive roles')
                for text in itertools.chain(docs, (r['text'] for r in rows)):
                    if not synthetic:
                        check(set(text.split()) <= set(WORDS), 'unapproved historical text')
                    assets.add(text.casefold())
                report[split + '/' + name] = len(rows)
        for prior, other in used.items():
            check(assets.isdisjoint(other), f'overlap between {prior} and {split}')
        used[split] = assets
    return report


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('data', type=Path)
    p.add_argument('splits', nargs='+', choices=('train', 'dev', 'test', 'other_host'))
    a = p.parse_args()
    print(verify(a.data, a.splits))
