"""Read legacy and archived snapshots once, preferring the original during rotation."""
import gzip
import re


def snapshot_files(directory):
    days = {}
    for path in directory.glob('snapshots-*.jsonl*'):
        if not re.fullmatch(r'snapshots-\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?', path.name):
            continue
        day = path.name[10:20]
        if day not in days or path.suffix != '.gz':
            days[day] = path
    return [days[day] for day in sorted(days)]


def open_snapshot(path, **kwargs):
    if path.suffix == '.gz':
        return gzip.open(path, 'rt', **kwargs)
    return path.open(**kwargs)
