# SPDX-License-Identifier: Apache-2.0
"""Session-isolated T proxy experiment. This file has no reminder or deployment API."""
import argparse
from pathlib import Path

import numpy as np
import torch
from torch import nn

from check import fetch
from common import ACTIONS, check, write

SEEDS = (17, 29, 42, 71, 101)


def matrix(events):
    x = np.asarray([e['x'] for e in events], np.float32)
    check(x.ndim == 2 and x.shape[1] == 7, 'unexpected input')
    return np.minimum(x / np.array([50, 20, 1, 5, 10, 1, 5], np.float32), 2)


def features(events, prior, mode):
    x = matrix(events)
    mu, sd = prior
    memory, y = {}, []
    for row, event in zip(x, events):
        if mode == 'prior':
            y.append((row - mu) / sd)
            continue
        key = event['session'] if mode == 'session' else '*'
        seq = memory.setdefault(key, [])
        seq.append(row)
        n = len(seq)
        center = (n * np.mean(seq, axis=0) + 5 * mu) / (n + 5)
        scale = (n * (np.std(seq, axis=0) if n > 1 else sd) + 5 * sd) / (n + 5)
        y.append((row - center) / np.maximum(scale, 1e-4))
    return torch.as_tensor(np.clip(y, -4, 4), dtype=torch.float32)


def rule(events):
    previous, out = {}, []
    for event in events:
        turn, since, error, _, shown, output, cues = event['x']
        key = event['session']
        action = 2
        if not (shown or output) and (error or cues):
            action = int(since < 2 or previous.get(key) == turn)
        out.append(action)
        previous[key] = turn
    return np.array(out)


def score(y, pred):
    cm = np.bincount(3 * y + pred, minlength=9).reshape(3, 3)
    f1 = 2 * cm.diagonal() / np.maximum(cm.sum(0) + cm.sum(1), 1)
    return dict(n=len(y), macro_f1=float(f1.mean()), per_class=dict(zip(ACTIONS, f1.tolist())),
                confusion=cm.tolist(), later_hits=int(cm[1, 1]), later_total=int(cm[1].sum()),
                false_now=int(cm[1:, 0].sum()))


def experiment(root, splits, out):
    torch.set_num_threads(1)
    train = fetch(root, 'train', 'T')
    target = torch.tensor([r['action'] for r in fetch(root, 'train', 'T.labels')])
    prior = matrix(train).mean(0), matrix(train).std(0).clip(min=1e-4)
    weights = len(target) / (3 * torch.bincount(target).float())
    result = dict(proxy_only=True, eligible_for_reminders=False, direct_outcomes=0, folds={})
    for split in splits:
        events = fetch(root, split, 'T')
        check(not {r['session'] for r in train} & {r['session'] for r in events}, 'session overlap')
        labels = fetch(root, split, 'T.labels')
        y = np.array([r['action'] for r in labels])
        arms = dict(rule=rule(events), silent=np.full_like(y, 2))
        for mode in ('session', 'prior', 'stream'):
            x, ev = [features(rows, prior, mode) for rows in [train, events]]
            for seed in SEEDS:
                torch.manual_seed(seed)
                net = nn.Sequential(nn.Linear(7, 32), nn.ReLU(), nn.Linear(32, 3))
                opt = torch.optim.AdamW(net.parameters(), lr=.003)
                for _ in range(220):
                    opt.zero_grad()
                    nn.functional.cross_entropy(net(x), target, weight=weights).backward()
                    opt.step()
                arms[f'{mode}-{seed}'] = net(ev).argmax(1).numpy()
        report = {}
        for topic in ('all', 'observed', 'cooldown', 'duplicate'):
            mask = np.array([topic in ('all', r['basis']) for r in labels])
            if mask.any():
                report[topic] = {k: score(y[mask], pred[mask]) for k, pred in arms.items()}
        result['folds'][split] = report
    write(out, result)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('data', type=Path)
    p.add_argument('out', type=Path)
    p.add_argument('--final', action='store_true')
    args = p.parse_args()
    experiment(args.data, ['test', 'other_host'] if args.final else ['dev'], args.out)
