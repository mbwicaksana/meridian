import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { resolveInside } from "./security.js";

const MAX_JSON = 16 * 1024 * 1024;
const MAX_SCAN_BYTES = 512 * 1024 * 1024;
export const ASSESSMENT_TTL_MS = 30_000;
export const MAX_ASSESSMENT_JOBS = 5_000;
const signature = (s: fs.Stats) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeMs, s.ctimeMs].join(":");

const parsers: (Worker | undefined)[] = [];
let nextParser = 0;
let sequence = 0;
const pending = new Map<number, { worker: Worker; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
/** Two read/parse workers, with one bounded I/O batch queued by a refresh. */
type Artifact = { value: Record<string, unknown>; status: string; bytes: number; stamp: string };
async function parse(file: string, maxBytes: number, charts: boolean | string): Promise<Artifact> {
  const index = nextParser++ % 2;
  let parser = parsers[index];
  if (!parser) {
    parser = new Worker(`const { parentPort } = require('node:worker_threads'), fs = require('node:fs');
      parentPort.on('message', ({ id, file, maxBytes, charts }) => {
        let fd, stamp = 'missing';
        try {
        const signature = s => [s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeMs,s.ctimeMs].join(':');
        const initial = fs.lstatSync(file); stamp = signature(initial);
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(fd), size = before.size;
        if (!before.isFile() || before.nlink !== 1 || signature(before) !== stamp) throw Error('Unsafe artifact');
        if (size > maxBytes) { parentPort.postMessage({ id, value: { value: {}, status: 'oversized', bytes: 0, stamp } }); return; }
        const bytes = Buffer.alloc(size + 1); let total = 0;
        while (total < bytes.length) { const n = fs.readSync(fd, bytes, total, bytes.length - total, total); if (!n) break; total += n; }
        const s = fs.fstatSync(fd);
        if (total !== size || signature(s) !== stamp) throw Error('Changed artifact');
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid artifact');
        if (charts !== true && value?.horizons) {
          if (typeof charts === 'string') value.horizons = { [charts]: value.horizons[charts] };
          for (const h of Object.values(value.horizons)) if (h && typeof h === 'object') delete h.chart;
        }
        parentPort.postMessage({ id, value: { value, status: 'available', bytes: size, stamp } });
      } catch (e) { parentPort.postMessage({ id, value: { value: {}, status: e.code === 'ENOENT' ? 'missing' : 'corrupt_or_unsafe', bytes: 0, stamp } }); }
      finally { if (fd !== undefined) fs.closeSync(fd); }
      });`, { eval: true });
    parser.on("message", (message) => {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.invalid) request?.reject(new Error("Invalid JSON")); else request?.resolve(message.value);
      if (!pending.size) for (const worker of parsers) worker?.unref();
    });
    const currentParser = parser;
    const failed = () => {
      if (parsers[index] !== currentParser) return;
      for (const [id, request] of pending) if (request.worker === currentParser) {
        request.reject(new Error("Parser unavailable")); pending.delete(id);
      }
      parsers[index] = undefined;
    };
    parser.on("error", failed);
    parser.on("exit", failed);
    parser.unref();
    parsers[index] = parser;
  }
  const worker = parser, id = sequence++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { void worker.terminate(); }, 5000);
    pending.set(id, {
      worker,
      resolve(value) { clearTimeout(timer); resolve(value as Artifact); },
      reject(error) { clearTimeout(timer); reject(error); },
    });
    worker.ref(); worker.postMessage({ id, file, maxBytes, charts });
  });
}

export async function batches<T, R>(items: T[], visit: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await visit(items[index]);
      await yieldTurn();
    }
  }));
  return result;
}

/** A refresh's read set, including missing artifacts and directory generations.
 * No observations are dependencies: the producer's authenticated summary binding
 * is the economics authority. All opened ancestors are pinned against symlinks.
 */
export class AssessmentEvidence {
  private readonly dependencies = new Map<string, string>();
  private readonly directories = new Map<string, Promise<fs.promises.FileHandle>>();
  private bytes = 0;
  truncated = false;
  changed = false;
  constructor(private readonly root: string) {}

  private async stamp(file: string) {
    try {
      const stat = await fs.promises.lstat(file);
      return file !== this.root && !file.startsWith(`${this.root}${path.sep}`) && stat.isDirectory()
        ? [stat.dev, stat.ino, stat.mode].join(":") : signature(stat);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
  }
  async track(file: string) {
    const current = await this.stamp(file), previous = this.dependencies.get(file);
    if (previous !== undefined && previous !== current) this.changed = true;
    this.dependencies.set(file, current);
    return current;
  }
  async current() {
    if (this.changed) return false;
    try {
      return (await batches([...this.dependencies], async ([file, before]) => before === await this.stamp(file))).every(Boolean);
    } catch { return false; }
  }
  generation() { return [...this.dependencies].sort(([a], [b]) => a.localeCompare(b)); }

  private directory(target: string): Promise<fs.promises.FileHandle> {
    const existing = this.directories.get(target);
    if (existing) return existing;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const opening = (async () => {
      if (target === "/") return fs.promises.open("/", flags | fs.constants.O_DIRECTORY);
      const parent = await this.directory(path.dirname(target));
      await this.track(target);
      return fs.promises.open(`/proc/self/fd/${parent.fd}/${path.basename(target)}`, flags | fs.constants.O_DIRECTORY);
    })();
    this.directories.set(target, opening);
    return opening;
  }

  async close() {
    await Promise.all([...this.directories.values()].map(async (opening) => {
      try { await (await opening).close(); } catch { /* Missing/unsafe directories have no handle. */ }
    }));
    this.directories.clear();
  }

  async names(relative: string) {
    let handle;
    try {
      handle = await this.directory(resolveInside(this.root, relative));
      return (await fs.promises.readdir(`/proc/self/fd/${handle.fd}`)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.changed = true;
      return [];
    }
  }

  async read(relative: string, charts: boolean | string = true, maxBytes = MAX_JSON): Promise<{ value: Record<string, unknown>; status: string; bytes?: number }> {
    if (this.truncated) return { value: {}, status: "scan_budget_exceeded" };
    try {
      const target = resolveInside(this.root, relative);
      const parent = await this.directory(path.dirname(target));
      const loaded = await parse(`/proc/self/fd/${parent.fd}/${path.basename(target)}`, Math.min(maxBytes, MAX_JSON), charts);
      const previous = this.dependencies.get(target);
      if (previous !== undefined && previous !== loaded.stamp) this.changed = true;
      this.dependencies.set(target, loaded.stamp);
      this.bytes += loaded.bytes;
      if (this.bytes > MAX_SCAN_BYTES) { this.truncated = true; return { value: {}, status: "scan_budget_exceeded" }; }
      return { value: loaded.value, status: loaded.status, bytes: loaded.bytes };
    } catch (error) {
      return { value: {}, status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "corrupt_or_unsafe" };
    }
  }
}
