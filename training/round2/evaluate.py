# SPDX-License-Identifier: Apache-2.0
"""Independent stages. Lock all dev choices before copying any blind inputs."""
import argparse
from pathlib import Path
from types import SimpleNamespace

from common import REV, TRACKS, check, digest, file_sha, load, write
import measure

FILES = ('adapter_config.json', 'adapter_model.safetensors', 'complete.json')


def identity(data, track, adapter):
    if adapter is None:
        return REV, None
    meta = load(adapter / 'complete.json')
    cfg = load(adapter.parent / 'run.json')
    check(cfg['track'] == track and cfg['data'] == file_sha(data / 'manifest.json')
          and meta['config'] == digest(cfg) and meta['adapter'] == file_sha(adapter / FILES[1])
          and meta['peft'] == file_sha(adapter / FILES[0]), 'wrong checkpoint')
    return digest([meta['adapter'], meta['peft']]), cfg


def infer(a, split, name):
    import student
    d = a.run / split
    pred = d / (name + '.json')
    emb = d / (name + '.npz')
    if not emb.exists():
        student.embed(SimpleNamespace(data=a.data, track=name, split=split, adapter=a.adapter,
                                      out=emb, batch=a.batch, device=a.device))
    if not pred.exists():
        measure.rank(a.data, split, name, emb, pred)
    result = load(pred)
    task = measure.fetch(a.data, split, name)
    check(result['model'] == identity(a.data, a.track, a.adapter)[0] and result['name'] == name and
          result['source'] == digest(task) and result['split'] == split and len(result['rows']) == len(task['queries']),
          'stale predictions')
    return result


def put(path, payload):
    if path.exists():
        check(digest(load(path)) == digest(payload), 'attempted overwrite')
    else:
        write(path, payload)


def development(a):
    model, cfg = identity(a.data, a.track, a.adapter)
    pred = infer(a, 'dev', a.track)
    for mode in measure.MODES:
        path = a.run / (mode + '.gate.json')
        if not path.exists():
            measure.calibrate(a.data, pred, mode, path)
        gate = load(path)
        check(gate['dev'] == digest(pred), 'stale threshold')
        result = measure.report(a.data, pred, mode, gate)
        put(a.run / (mode + '.dev.json'), result)
        print(a.track, mode, {k: result['metrics'][k] for k in
                              ('before', 'hit3', 'coverage', 'max_top1', 'false_offer')})
    put(a.run / 'model.json', dict(model=model, cfg=cfg, track=a.track, dataset=file_sha(a.data / 'manifest.json'),
                                   dev=digest(pred), files={f.name: file_sha(f) for f in
                                   [a.run / (m + k) for m in measure.MODES for k in ('.gate.json', '.dev.json')]}))


def verify_run(folder, track, data):
    meta = load(folder / 'model.json')
    check(meta['track'] == track and meta['dataset'] == file_sha(data / 'manifest.json'), 'wrong run')
    for mode in measure.MODES:
        for suffix in ('.dev.json', '.gate.json'):
            file = mode + suffix
            check(meta['files'][file] == file_sha(folder / file), 'changed dev result')
        gate = load(folder / (mode + '.gate.json'))
        check(gate['model'] == meta['model'] and gate['dev'] == meta['dev'] and gate['track'] == track
              and gate['mode'] == mode, 'unbound calibration')
    return meta


def freeze(data, track, root, paths):
    records, configs, teachers = {}, [], {}
    for folder in paths:
        meta = verify_run(folder, track, data)
        cfg = meta['cfg']
        key = 'base' if cfg is None else cfg['arm']
        check(key not in records, 'duplicate finalist')
        if cfg is None:
            check(meta['model'] == REV, 'wrong baseline')
        else:
            check(not cfg['smoke_steps'] and cfg['track'] == track and cfg['revision'] == REV,
                  'smoke or wrong model')
            signals = cfg['teachers']
            check(sum(t == 'rank' for t in signals) == int(key in 'BD') and
                  sum(t.startswith('semantic') for t in signals) == int(key in 'CD'), 'wrong signals')
            for t, sha in signals.items():
                k = 'rank' if t == 'rank' else 'semantic'
                check(teachers.setdefault(k, sha) == sha, 'teacher caches differ')
            configs.append({k: v for k, v in cfg.items() if k not in ('arm', 'teachers', 'used')})
        records[key] = digest(meta)
    check('base' in records and 'A' in records and configs and all(c == configs[0] for c in configs), 'unmatched training conditions')
    payload = dict(track=track, configs=configs[0], models=records, teachers=teachers,
                   complete_abcd=set(records) == {'base', 'A', 'B', 'C', 'D'})
    write(root, payload)
    print('sealed', digest(payload), sorted(records))


def locked(a, folder):
    registry = load(a.lock)
    meta = verify_run(folder, a.track, a.data)
    check(registry['track'] == a.track and digest(meta) in registry['models'].values(), 'not a locked model')
    return meta


def predict(a):
    meta = locked(a, a.run)
    check(identity(a.data, a.track, a.adapter)[0] == meta['model'], 'not selected')
    entries = {}
    for name in [a.track] + ([] if a.track == 'W-card' else [a.track + '.history']):
        entries[name] = digest(infer(a, 'test', name))
    put(a.run / 'predictions.json', dict(lock=file_sha(a.lock), model=meta['model'], files=entries))


def sealed_prediction(a, folder, name):
    meta = locked(a, folder)
    record = load(folder / 'predictions.json')
    pred = load(folder / 'test' / (name + '.json'))
    check(record['lock'] == file_sha(a.lock) and record['model'] == pred['model'] == meta['model']
          and record['files'][name] == digest(pred) and pred['split'] == 'test' and pred['name'] == name,
          'unsealed predictions')
    return pred


def score(a):
    candidate = locked(a, a.run)
    reference = locked(a, a.base)
    check(candidate['model'] != reference['model'], 'self comparison')
    for name in [a.track] + ([] if a.track == 'W-card' else [a.track + '.history']):
        pred, base = [sealed_prediction(a, d, name) for d in (a.run, a.base)]
        for mode in ('cosine', 'fusion'):
            gate, other = [load(d / (mode + '.gate.json')) for d in (a.run, a.base)]
            summary = measure.report(a.data, pred, mode, gate, base, other, mode)
            summary.update(complete_abcd=load(a.lock)['complete_abcd'], lock=file_sha(a.lock))
            if not summary['complete_abcd'] and summary['evidence'] == 'synthetic_screen_pass':
                summary['evidence'] = 'incomplete_teachers'
            put(a.out / f'{name}.{mode}.json', summary)
            print(name, mode, summary['evidence'], summary['paired'])


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('action', choices=('dev', 'freeze', 'predict', 'score'))
    p.add_argument('data', type=Path)
    p.add_argument('track', choices=TRACKS)
    p.add_argument('run', type=Path)
    p.add_argument('--adapter', type=Path)
    p.add_argument('--lock', type=Path)
    p.add_argument('--finalists', type=Path, nargs='+')
    p.add_argument('--base', type=Path)
    p.add_argument('--out', type=Path)
    p.add_argument('--device', choices=('cpu', 'cuda'), default='cuda')
    p.add_argument('--batch', type=int, default=32)
    a = p.parse_args()
    if a.action == 'freeze':
        freeze(a.data, a.track, a.run, a.finalists)
    else:
        {'dev': development, 'predict': predict, 'score': score}[a.action](a)
