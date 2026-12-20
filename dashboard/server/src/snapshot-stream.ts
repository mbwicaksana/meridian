import fs from 'node:fs';
import {createGunzip} from 'node:zlib';
import {StringDecoder} from 'node:string_decoder';

// pnl_pct_suspicious covers missing inputs, not an inventory revaluation at
// a stale price. Use the decision recorded at the time, not today's settings.
// A positive-exit veto alone is not a bad mark (e.g. a loss or near-zero P&L).
export function rejectedValuation(row: Record<string, unknown>): boolean {
  if (row.bin_driven_spike === true) return true;
  const audits = row.positive_exit_audits as {peak_candidate?: Record<string,unknown>} | undefined;
  const peak = audits?.peak_candidate;
  const code = peak?.block_code ?? row.positive_exit_block_code;
  if (code === 'cross_source_divergence' || code === 'bin_driven_spike') return true;
  // The agent checks signs before magnitude. Opposite signs can mask a large
  // disagreement under cross_source_not_comparable rather than divergence.
  const diff = peak?.diff_pct_points ?? row.pnl_pct_diff;
  const limit = peak?.sanity_max_diff_pct ?? row.positive_exit_sanity_max_diff_pct;
  return code === 'cross_source_not_comparable' && typeof diff === 'number' &&
    typeof limit === 'number' && limit > 0 && diff > limit;
}

// Closed UTC days may be gzip compressed. Apply all limits to decoded bytes.
export async function* snapshotLines(file: string, maxBytes: number) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) { fs.closeSync(fd); throw Error('Invalid snapshot'); }
  const source = fs.createReadStream(file, {fd, autoClose:true});
  const stream = file.endsWith('.gz') ? source.pipe(createGunzip()) : source;
  if (stream !== source) source.on('error', e => stream.destroy(e));
  try {
    const decoder = new StringDecoder('utf8');
    let bytes = 0, tail = '';
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new RangeError('Snapshot byte limit');
      const lines = (tail + decoder.write(chunk)).split('\n');
      tail = lines.pop()!;
      if (tail.length > 256 * 1024) throw new RangeError('Snapshot line limit');
      for (const line of lines) if (line.length <= 256 * 1024) yield line;
    }
    // Only a newline commits a snapshot, including in a partially written day.
  } finally { stream.destroy(); source.destroy(); }
}
