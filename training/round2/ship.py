# SPDX-License-Identifier: Apache-2.0
"""Export only the approved training inputs. The builder, test keys and provenance stay local."""
import argparse
import gzip
import hashlib
import io
from pathlib import Path
import tarfile

from check import verify
from common import SPLITS, TRACKS, check, file_sha, load, write

SCRIPTS = ('common.py', 'check.py', 'teacher.py', 'student.py', 'timing.py', 'measure.py', 'evaluate.py')
RANK = (*TRACKS, 'R.history', 'W-minutes.history')


def archive(path, files):
    pins = {}
    with path.open('xb') as out, gzip.GzipFile(filename='', mode='wb', fileobj=out, mtime=0) as stream:
        with tarfile.open(fileobj=stream, mode='w|') as tar:
            for name, body in sorted(files.items()):
                spec = tarfile.TarInfo(name)
                spec.mode, spec.size = 0o600, len(body)
                tar.addfile(spec, io.BytesIO(body))
                pins[name] = hashlib.sha256(body).hexdigest()
    with tarfile.open(path) as tar:
        check(sorted(tar.getnames()) == sorted(pins), 'wrong members')
        for member in tar:
            check(member.isfile() and hashlib.sha256(tar.extractfile(member).read()).hexdigest()
                  == pins[member.name], 'archive integrity')
    return dict(bytes=path.stat().st_size, sha256=file_sha(path), members=pins)


def ship(root, out):
    counts = verify(root, (*SPLITS, 'other_host'))
    out.mkdir(parents=True, exist_ok=False)
    folder = Path(__file__).resolve().parent
    code = {f'training/round2/{x}': (folder / x).read_bytes() for x in SCRIPTS}
    code['runtime/cpu.py'] = (folder.parents[1] / 'runtime/cpu.py').read_bytes()
    code['LICENSE'] = (folder.parents[1] / 'LICENSE').read_bytes()
    pins = load(root / 'manifest.json')
    # Preserve the same manifest digest for training, prediction and local scoring.
    code['data/manifest.json'] = (root / 'manifest.json').read_bytes()
    bundles = {}
    for split, label in zip(SPLITS, ['TRAIN', 'DEV', 'BLIND-INPUTS']):
        bodies = dict(code) if split == 'train' else {}
        for name in (RANK if split == 'test' else (*RANK, 'T')):
            for suffix in (['.json'] if split == 'test' else ['.json', '.labels.json']):
                key = split + '/' + name + suffix
                data = (root / key).read_bytes()
                check(hashlib.sha256(data).hexdigest() == pins['hashes'][key], 'tampered data')
                bodies['data/' + key] = data
        filename = label + '.tar.gz'
        bundles[filename] = archive(out / filename, bodies)
    write(out / 'inventory.json', dict(files=bundles, counts=counts))
    for p in sorted(out.glob('*.tar.gz')):
        print(p.name, file_sha(p), p.stat().st_size)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('data', type=Path)
    p.add_argument('out', type=Path)
    a = p.parse_args()
    ship(a.data, a.out)
