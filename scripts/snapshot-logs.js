import fs from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';

export function snapshotNames(dir) {
  const names = new Set(fs.readdirSync(dir));
  return [...names].filter(name => /^snapshots-\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?$/.test(name) &&
    !(name.endsWith('.gz') && names.has(name.slice(0, -3)))).sort();
}

export function snapshotStream(file, size = fs.statSync(file).size) {
  const stream = fs.createReadStream(file, size ? {end:size - 1} : {});
  if (!file.endsWith('.gz')) return stream;
  const decoded = createGunzip();
  stream.on('error', error => decoded.destroy(error));
  return stream.pipe(decoded);
}

export function snapshotText(file) {
  const data = fs.readFileSync(file);
  return (file.endsWith('.gz') ? gunzipSync(data) : data).toString('utf8');
}
