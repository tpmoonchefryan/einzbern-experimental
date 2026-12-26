# SPDX-License-Identifier: Apache-2.0
"""Train anchored retrieval adapters and export blind embeddings. No classifier on passage identity."""
import argparse
import contextlib
import random
import time
from pathlib import Path

import numpy as np
import torch
from peft import LoraConfig, PeftModel, get_peft_model
from torch.nn import functional as F
from transformers import AutoModel, AutoTokenizer

import teacher
from check import fetch, pairs
from common import BASE, REV, TRACKS, check, digest, file_sha, load, write

DOC = 'passage: [status=valid] '
QUERY = 'query: '
STRATEGIES = ('anchor', 'free', 'lower', 'query', 'dual')


def encoder(device):
    tok = AutoTokenizer.from_pretrained(BASE, revision=REV)
    net = AutoModel.from_pretrained(BASE, revision=REV, dtype=torch.float32).to(device).eval()
    return tok, net


def encode(tok, net, texts, query):
    prefix = QUERY if query else DOC
    inputs = tok([prefix + s for s in texts], padding=True, truncation=True,
                 max_length=512 if query else 320, return_tensors='pt').to(net.device)
    with torch.autocast(device_type=net.device.type, dtype=torch.bfloat16, enabled=net.device.type == 'cuda'):
        h = net(**inputs).last_hidden_state
    mask = inputs.attention_mask.unsqueeze(-1).float()
    return F.normalize((h.float() * mask).sum(1) / mask.sum(1), dim=-1)


@torch.no_grad()
def matrix(tok, net, texts, query, batch):
    return torch.cat([encode(tok, net, texts[i:i + batch], query) for i in range(0, len(texts), batch)])


def examples(root, track, sources, caches):
    data, documents, skipped, counts = [], [], {}, {}
    for name in sources:
        task, labels = pairs(root, 'train', name)
        offset = len(documents)
        documents.extend(task['docs'])
        for r in task['queries']:
            ident = r['id']
            label = labels[ident]
            if not label['gold']:
                # Incomplete/no-match supervision is never a positive or a made-up negative.
                skipped[name] = skipped.get(name, 0) + 1
                continue
            idx = label['judged']
            gold = [i in label['gold'] for i in idx]
            aux = {}
            for kind, cache in caches.items():
                if ident in cache:
                    relations = dict(zip(label['gold'], label['relation']))
                    weights = teacher.signal(cache[ident], gold, kind,
                                             [relations.get(i, '').removesuffix('_related') for i in idx])
                    if weights is not None:
                        aux[kind] = weights
                        counts[kind] = counts.get(kind, 0) + 1
            data.append((r['text'], [offset + j for j in idx], gold, aux, .25 if name.endswith('.history') else 1.))
    check(all(counts.get(k, 0) > 0 for k in caches), 'no usable teacher signal')
    return data, documents, dict(used=counts, excluded_no_match=skipped)


def loss(scores, gold, aux):
    logp = F.log_softmax(scores / .03, dim=0)
    target = torch.as_tensor(gold, device=scores.device, dtype=torch.float32)
    total = -(target * logp).sum() / target.sum()
    for kind, signal in aux.items():
        t = torch.as_tensor(signal, device=scores.device, dtype=torch.float32)
        valid = t >= 0
        if kind == 'rank':
            term = F.kl_div(F.log_softmax(scores / .05, dim=0), F.softmax(t / .15, dim=0), reduction='sum')
        else:
            # A separate binary comparison for valid semantic pairs, independent of reranker scale.
            pos, neg = scores[valid & (t == 1)], scores[valid & (t == 0)]
            term = F.softplus((neg[None, :] - pos[:, None]) / .03).mean()
        total = total + .2 * term
    return total


def train(a):
    root, track = a.data, a.track
    check(a.micro > 0 and a.batch % a.micro == 0 and a.epochs > 0, 'invalid microbatch')
    check(a.steps >= 0 and a.lr > 0, 'invalid run')
    caches, pins = {}, {}
    for needed, key, path in [(a.arm in 'BD', 'rank', a.rank), (a.arm in 'CD', a.semantic_kind, a.semantic)]:
        check(needed == bool(path), 'teacher selection does not match arm')
        if needed:
            caches[key] = teacher.cache(root, track, key, path)
            pins[key] = file_sha(path)
    names = [track]
    if a.history_only:
        check(track != 'W-card', 'no historical card labels')
        names = [track + '.history']
    elif track != 'W-card' and not a.synthetic_only:
        names.append(track + '.history')
    data, docs, stats = examples(root, track, names, caches)
    dual = (track == 'W-minutes' and a.strategy != 'query') or a.strategy == 'dual'
    cfg = dict(base=BASE, revision=REV, track=track, arm=a.arm, seed=a.seed, rank=8,
               strategy=a.strategy, dual=dual, lr=a.lr, epochs=a.epochs, effective_batch=a.batch,
               micro=a.micro, teachers=pins, data=file_sha(root / 'manifest.json'), tasks=names,
               train_count=len(data), smoke_steps=a.steps, code=file_sha(Path(__file__)), **stats)
    torch.manual_seed(a.seed)
    tok, base = encoder(a.device)
    lora = LoraConfig(r=8, lora_alpha=16, lora_dropout=0., bias='none', target_modules=['query', 'value'],
                      layers_to_transform=list(range(8)) if a.strategy == 'lower' else None,
                      layers_pattern='layer' if a.strategy == 'lower' else None)
    net = get_peft_model(base, lora).eval()  # disable base dropout in all arms, gradients still enabled
    params = [p for p in net.parameters() if p.requires_grad]
    check(params and all('lora_' in k for k, p in net.named_parameters() if p.requires_grad), 'unfrozen base')
    opt = torch.optim.AdamW(params, lr=a.lr, weight_decay=.01)
    out = a.out
    out.mkdir(parents=True, exist_ok=True)
    start = 0
    if (out / 'run.json').exists():
        check(a.resume and load(out / 'run.json') == cfg, 'incompatible run')
        done = sorted(p for p in out.glob('step-*') if (p / 'complete.json').is_file())
        if done:
            ckpt = done[-1]
            meta = load(ckpt / 'complete.json')
            check(meta['config'] == digest(cfg) and meta['state'] == file_sha(ckpt / 'state.pt'), 'bad checkpoint')
            # Only locally generated tensor state. Saved optimizer moments are never distributed.
            state = torch.load(ckpt / 'state.pt', map_location=a.device, weights_only=True)
            with torch.no_grad():
                for p, saved in zip(params, state['params'], strict=True):
                    p.copy_(saved)
            opt.load_state_dict(state['optimizer'])
            start = meta['step']
    else:
        write(out / 'run.json', cfg)
    jobs = []
    for epoch in range(a.epochs):
        order = list(range(len(data)))
        random.Random(a.seed + epoch).shuffle(order)
        jobs.extend(order[i:i+a.batch] for i in range(0, len(data), a.batch))
    if a.steps:
        jobs = jobs[:a.steps]
        use = sorted({j for batch in jobs for i in batch for j in data[i][1]})
        remap = {i: j for j, i in enumerate(use)}
        docs = [docs[i] for i in use]
        for i in {i for batch in jobs for i in batch}:
            q, idx, *tail = data[i]
            data[i] = (q, [remap[x] for x in idx], *tail)
    check(start <= len(jobs), 'invalid step')
    if start == len(jobs):
        return
    with net.disable_adapter():
        frozen = matrix(tok, net, docs, False, max(a.micro, 8))
    print(cfg, flush=True)
    clock = time.monotonic()
    for step, batch in enumerate(jobs[start:], start + 1):
        opt.zero_grad(set_to_none=True)
        value = 0.
        for lo in range(0, len(batch), a.micro):
            sub = [data[i] for i in batch[lo:lo + a.micro]]
            texts = [row[0] for row in sub]
            ids = [i for row in sub for i in row[1]]
            with torch.no_grad(), net.disable_adapter():
                anchor = encode(tok, net, texts, True)
            q = encode(tok, net, texts, True)
            d0 = frozen[ids]
            d = encode(tok, net, [docs[i] for i in ids], False) if dual else d0
            terms, offset = [], 0
            for j, (_, idx, gold, aux, weight) in enumerate(sub):
                doc = d[offset:offset+len(idx)]
                prior = d0[offset:offset+len(idx)]
                offset += len(idx)
                scores = doc @ q[j]
                term = loss(scores, gold, aux)
                if a.strategy != 'free':
                    penalty = 1 - q[j] @ anchor[j]
                    if dual:
                        penalty = penalty + (1 - (doc * prior).sum(-1)).mean()
                    base = F.softmax((prior @ anchor[j]) / .05, dim=0)
                    kl = F.kl_div(F.log_softmax(scores / .05, dim=0), base, reduction='sum')
                    term = term + 5 * penalty + .5 * kl
                terms.append(weight * term)
            combined = torch.stack(terms).sum() / len(batch)
            check(torch.isfinite(combined).item(), 'non-finite objective')
            combined.backward()
            value += combined.item()
        torch.nn.utils.clip_grad_norm_(params, 1., error_if_nonfinite=True)
        opt.step()
        if step % 25 == 0 or step == 1 or step == len(jobs):
            print(step, len(jobs), round(value, 5), round(time.monotonic() - clock, 2), flush=True)
        if step % 100 == 0 or step == len(jobs) or step % ((len(data) + a.batch - 1) // a.batch) == 0:
            ckpt = out / f'step-{step:06}'
            ckpt.mkdir(exist_ok=True)
            net.save_pretrained(ckpt, safe_serialization=True, save_embedding_layers=False)
            torch.save(dict(params=[p.detach().cpu() for p in params], optimizer=opt.state_dict()), ckpt / 'state.pt')
            write(ckpt / 'complete.json', dict(config=digest(cfg), step=step, state=file_sha(ckpt / 'state.pt'),
                                                adapter=file_sha(ckpt / 'adapter_model.safetensors'),
                                                peft=file_sha(ckpt / 'adapter_config.json')))


def embed(a):
    task = fetch(a.data, a.split, a.track)
    tok, net = encoder(a.device)
    dual, model = False, REV
    if a.adapter:
        cfg = load(a.adapter.parent / 'run.json')
        meta = load(a.adapter / 'complete.json')
        check(cfg['track'] == task['track'] and cfg['data'] == file_sha(a.data / 'manifest.json')
              and digest(cfg) == meta['config'] and meta['adapter'] == file_sha(a.adapter / 'adapter_model.safetensors')
              and meta['peft'] == file_sha(a.adapter / 'adapter_config.json'), 'adapter mismatch')
        check(a.split != 'test' or not cfg['smoke_steps'], 'smoke cannot be a finalist')
        net = PeftModel.from_pretrained(net, a.adapter).eval()
        dual, model = cfg['dual'], digest([meta['adapter'], meta['peft']])
    q = matrix(tok, net, [r['text'] for r in task['queries']], True, a.batch).cpu().numpy()
    with (net.disable_adapter() if a.adapter and not dual else contextlib.nullcontext()):
        d = matrix(tok, net, task['docs'], False, a.batch).cpu().numpy()
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with a.out.open('xb') as f:
        np.savez(f, queries=q, docs=d, source=digest(task), model=model)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    modes = p.add_subparsers(required=True)
    tr = modes.add_parser('train')
    em = modes.add_parser('embed')
    for cmd in (tr, em):
        cmd.add_argument('data', type=Path)
        cmd.add_argument('track')
        cmd.add_argument('out', type=Path)
        cmd.add_argument('--batch', type=int, default=16)
        cmd.add_argument('--device', choices=['cpu', 'cuda'], default='cuda')
    tr.add_argument('--arm', required=True, choices=list('ABCD'))
    tr.add_argument('--rank', type=Path)
    tr.add_argument('--semantic', type=Path)
    tr.add_argument('--semantic-kind', choices=['semantic', 'semantic-bf16'], default='semantic')
    tr.add_argument('--strategy', choices=STRATEGIES, default='anchor')
    tr.add_argument('--micro', type=int, default=4)
    tr.add_argument('--lr', type=float, default=3e-5)
    tr.add_argument('--epochs', type=int, default=2)
    tr.add_argument('--seed', type=int, default=42)
    tr.add_argument('--steps', type=int, default=0, help='smoke mode only')
    sources = tr.add_mutually_exclusive_group()
    sources.add_argument('--synthetic-only', action='store_true')
    sources.add_argument('--history-only', action='store_true')
    tr.add_argument('--resume', action='store_true')
    tr.set_defaults(run=train)
    em.add_argument('--adapter', type=Path)
    em.add_argument('--split', choices=['dev', 'test'], default='dev')
    em.set_defaults(run=embed)
    a = p.parse_args()
    check(a.track.split('.')[0] in TRACKS and (a.run is embed or a.track in TRACKS), 'invalid track')
    a.run(a)
