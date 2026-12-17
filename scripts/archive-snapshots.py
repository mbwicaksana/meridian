"""Lossless local rotation. Dry-run unless --apply; gzip -dk restores a day."""
import argparse
import datetime as dt
import gzip
import hashlib
import os
from pathlib import Path
import stat
import tempfile
from snapshot_logs import snapshot_files


def archive(source):
    target = source.with_name(source.name + '.gz')
    before = source.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or target.exists():
        raise ValueError(f'Unexpected source or existing archive: {source.name}')
    digest = hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=source.parent, prefix='.rotate-') as tmp:
        with source.open('rb') as raw, gzip.GzipFile(fileobj=tmp, mode='wb', compresslevel=3, mtime=0) as out:
            while chunk := raw.read(1024 * 1024):
                digest.update(chunk)
                out.write(chunk)
        tmp.flush()
        os.fsync(tmp.fileno())
        with gzip.open(tmp.name, 'rb') as check:
            if hashlib.file_digest(check, 'sha256').digest() != digest.digest():
                raise ValueError('Decompressed content mismatch')
        after = source.lstat()
        if (after.st_ino, after.st_size, after.st_mtime_ns) != (before.st_ino, before.st_size, before.st_mtime_ns):
            raise ValueError('Source changed while archiving')
        os.link(tmp.name, target)  # exclusive publication on the same filesystem
    fd = os.open(source.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
        source.unlink()
        os.fsync(fd)
    finally:
        os.close(fd)
    print(source.name, before.st_size, target.stat().st_size, digest.hexdigest(), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--before', type=dt.date.fromisoformat, required=True, help='Exclusive UTC date; keep at least 30 days')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if args.before > dt.datetime.now(dt.timezone.utc).date() - dt.timedelta(days=30):
        parser.error('Keep the most recent 30 days uncompressed')
    for source in snapshot_files(Path(__file__).resolve().parents[1] / 'logs'):
        if source.suffix == '.jsonl' and dt.date.fromisoformat(source.name[10:20]) < args.before:
            if args.apply:
                archive(source)
            else:
                print('Would archive', source.name, source.stat().st_size)
