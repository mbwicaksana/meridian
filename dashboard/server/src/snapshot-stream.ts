import fs from 'node:fs';
import {createGunzip} from 'node:zlib';
import {StringDecoder} from 'node:string_decoder';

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
