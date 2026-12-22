import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAX_TIME = 253402300799000; // Last Unix second in year 9999; rejects epoch milliseconds as seconds.
const SOURCES = new Set(['retry_after', 'rate_limit_reset', 'body_reset_at', 'local_fallback', 'recovery_probe', 'probe_backoff', 'auth', 'local']);
const CODES = new Set(['deferred_rate_limit', 'gmgn_auth_blocked', 'gmgn_admission_state', 'gmgn_admission_busy', 'gmgn_admission_queue_full', 'gmgn_admission_deadline', 'gmgn_admission_cancelled', 'gmgn_admission_config', 'gmgn_admission_superseded']);
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAX_TIME;
const hash = value => createHash('sha256').update(value).digest('hex');

export class GmgnAdmissionError extends Error {
  constructor(code, { retry_at = null, source = 'local', review_required = false } = {}) {
    super(CODES.has(code) ? code : 'gmgn_admission_state');
    this.name = 'GmgnAdmissionError';
    this.code = this.message;
    this.retry_at = finite(retry_at) ? retry_at : null;
    this.source = SOURCES.has(source) ? source : 'local';
    this.review_required = review_required === true;
  }
}

const error = (code, detail) => new GmgnAdmissionError(code, detail);

export function parseGmgnCooldown({ headers, body, now = Date.now() } = {}) {
  if (!finite(now) || now > MAX_TIME - 302000) throw error('gmgn_admission_config');
  const candidates = [];
  const numeric = value => typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : NaN;
  const add = (value, source) => {
    if (finite(value) && value > now && value <= MAX_TIME - 2000) candidates.push({ retry_at: value + 2000, source });
  };
  const header = name => {
    if (typeof headers?.get === 'function') return headers.get(name);
    if (!headers || typeof headers !== 'object') return undefined;
    return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  };
  const retry = header('retry-after');
  const seconds = numeric(retry);
  if (Number.isFinite(seconds) && seconds >= 0) add(now + seconds * 1000, 'retry_after');
  else if (typeof retry === 'string') {
    // Only HTTP-date syntax, never Date.parse's permissive numeric/local-date parsing.
    const text = retry.trim();
    if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) {
      const date = Date.parse(text);
      if (Number.isFinite(date) && new Date(date).toUTCString() === text) add(date, 'retry_after');
    }
  }
  add(numeric(header('x-ratelimit-reset')) * 1000, 'rate_limit_reset');
  add(numeric(body?.reset_at) * 1000, 'body_reset_at');
  add(numeric(body?.data?.reset_at) * 1000, 'body_reset_at');
  const latest = candidates.sort((a, b) => b.retry_at - a.retry_at)[0];
  return latest ? { ...latest, review_required: latest.retry_at - now > 86400000 }
    : { retry_at: now + 302000, source: 'local_fallback', review_required: false };
}

async function processIdentity(pid) {
  try {
    // Linux stat field 22 is process birth in boot ticks; comm may itself contain ')'.
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!/^\d+$/.test(fields[19])) throw error('gmgn_admission_state');
    return { birth: fields[19], dead: fields[0] === 'Z' || fields[0] === 'X' };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return { dead: true };
    throw error('gmgn_admission_state');
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(error('gmgn_admission_cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const REQUEST_WEIGHTS = new Set([1, 2, 5]); // Includes token_kline (2).

function validState(s) {
  const owner = o => o && Number.isSafeInteger(o.pid) && o.pid > 0 && typeof o.birth === 'string' && /^\d+$/.test(o.birth)
    && typeof o.boot === 'string' && o.boot.length > 0 && o.boot.length <= 128;
  const ticket = q => q && typeof q.id === 'string' && /^[a-f0-9-]{36}$/.test(q.id) && owner(q.owner)
    && REQUEST_WEIGHTS.has(q.weight) && finite(q.delay) && (q.deadline === null || finite(q.deadline))
    && (q.remaining === null || finite(q.remaining));
  return s && [1, 2].includes(s.version)
    && (s.version === 1 || (Number.isSafeInteger(s.cooldown_epoch) && s.cooldown_epoch >= 0
      && (!s.active || typeof s.active.rateLimitRecorded === 'boolean')))
    && finite(s.tokens) && s.tokens <= 5 && finite(s.clock?.wall) && finite(s.clock?.mono)
    && typeof s.clock.boot === 'string' && s.clock.boot.length > 0 && finite(s.spacing) && (s.age === null || finite(s.age))
    && typeof s.auth === 'boolean' && typeof s.recovery === 'boolean'
    && (s.cooldown === null || (finite(s.cooldown.remaining) && finite(s.cooldown.retry_at) && SOURCES.has(s.cooldown.source)
      && typeof s.cooldown.review_required === 'boolean'))
    && Array.isArray(s.queue) && s.queue.length <= 256 && s.queue.every(ticket)
    && new Set(s.queue.map(q => q.id)).size === s.queue.length
    && (s.active === null || (ticket(s.active) && typeof s.active.probe === 'boolean'
      && finite(s.active.dispatchedAt) && finite(s.active.previousSpacing) && (s.active.previousAge === null || finite(s.active.previousAge))))
    && (!s.active?.probe || s.recovery) && (!s.cooldown || s.recovery);
}

/** One installation/origin/credential partition. No application configuration or network imports. */
export function createGmgnAdmission({ rootDir, partition, clock, random = Math.random, queueLimit = 256, pollMs = 25, lockTimeoutMs = 2000 } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || typeof partition !== 'string' || !/^[a-f0-9]{64}$/.test(partition)
    || !Number.isInteger(queueLimit) || queueLimit < 1 || queueLimit > 256 || !finite(pollMs) || pollMs < 1 || pollMs > 1000
    || !finite(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 10000 || typeof random !== 'function') throw error('gmgn_admission_config');
  const dir = path.join(rootDir, '.gmgn-admission');
  const file = path.join(dir, `${partition}.sqlite`);
  let db, initialization, closed = false, identity, clockImpl;
  let outstanding = 0;
  let acquisitions = 0;
  let leases = 0;
  let cleanups = 0;

  const stamp = () => {
    const value = { wall: clockImpl.now(), mono: clockImpl.monotonic(), boot: clockImpl.bootId };
    if (!finite(value.wall) || !finite(value.mono) || typeof value.boot !== 'string' || !value.boot || value.boot.length > 128) throw error('gmgn_admission_state');
    return value;
  };
  const privateFile = async (target, optional = false) => {
    try {
      let stat = await fs.lstat(target);
      const until = performance.now() + lockTimeoutMs;
      // Atomic first publication briefly has its private staging hardlink too.
      while (stat.nlink === 2 && performance.now() < until) {
        await sleep(pollMs);
        stat = await fs.lstat(target);
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) throw error('gmgn_admission_state');
      return stat;
    } catch (err) { if (optional && err.code === 'ENOENT') return null; throw err; }
  };
  const checkFiles = async () => {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid()) throw error('gmgn_admission_state');
    if (dirInode && (stat.ino !== dirInode.ino || stat.dev !== dirInode.dev)) throw error('gmgn_admission_state');
    const current = await privateFile(file);
    if (db && (current.ino !== dbInode.ino || current.dev !== dbInode.dev)) throw error('gmgn_admission_state');
    for (const suffix of ['-journal', '-wal', '-shm']) await privateFile(file + suffix, true);
  };
  let dbInode;
  let dirInode;

  async function initialize() {
    if (closed) throw error('gmgn_admission_state');
    if (initialization) return initialization;
    initialization = (async () => {
      const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      const proc = await processIdentity(process.pid);
      identity = { pid: process.pid, birth: proc.birth, boot };
      clockImpl = clock || { now: Date.now, monotonic: () => Number(process.hrtime.bigint() / 1000000n), bootId: boot };
      // Reject symlinks in all ancestor components, not merely the final DB filename.
      let ancestor = '/';
      for (const part of path.resolve(rootDir).split('/').filter(Boolean)) {
        ancestor = path.join(ancestor, part);
        const stat = await fs.lstat(ancestor);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw error('gmgn_admission_state');
      }
      try { await fs.mkdir(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid()) throw error('gmgn_admission_state');
      dirInode = stat;
      if (!await privateFile(file, true)) {
        // A missing record after initialization is data loss, not a clean installation.
        if (await privateFile(`${file}.initialized`, true) && !await privateFile(file, true)) throw error('gmgn_admission_state');
        for (const suffix of ['-journal', '-wal', '-shm']) {
          if (await privateFile(file + suffix, true) && !await privateFile(file, true)) throw error('gmgn_admission_state');
        }
        const temp = path.join(dir, `${randomUUID()}.init`);
        let setup;
        try {
          const handle = await fs.open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          await handle.close();
          setup = new DatabaseSync(temp);
          setup.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE admission (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL, digest TEXT NOT NULL) STRICT;');
          const value = JSON.stringify({ version: 2, cooldown_epoch: 0, tokens: 0, clock: stamp(), spacing: 0, age: null, cooldown: null, recovery: false, auth: false, active: null, queue: [] });
          setup.prepare('INSERT INTO admission VALUES(1, ?, ?)').run(value, hash(value));
          setup.close(); setup = null;
          // A complete committed initial record becomes visible atomically. Empty/truncated existing DBs never initialize anew.
          try { await fs.link(temp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
        } finally {
          setup?.close();
          await fs.unlink(temp).catch(() => {});
        }
        const directory = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
      }
      await checkFiles();
      dbInode = await privateFile(file);
      db = new DatabaseSync(file);
      const until = performance.now() + lockTimeoutMs;
      for (;;) {
        try { db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;'); break; }
        catch (err) {
          if (!busy(err)) throw err;
          if (performance.now() >= until) throw error('gmgn_admission_busy');
          await sleep(pollMs);
        }
      }
      if (!await privateFile(`${file}.initialized`, true)) {
        try {
          const marker = await fs.open(`${file}.initialized`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try { await marker.sync(); } finally { await marker.close(); }
          const directory = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { await directory.sync(); } finally { await directory.close(); }
        } catch (err) { if (err.code !== 'EEXIST') throw err; }
        await privateFile(`${file}.initialized`);
      }
    })().catch(err => {
      if (err.code === 'gmgn_admission_busy') { db?.close(); db = null; initialization = null; throw err; }
      throw error('gmgn_admission_state');
    });
    return initialization;
  }

  function load() {
    const rows = db.prepare('SELECT id, value, digest FROM admission').all();
    if (rows.length !== 1 || rows[0].id !== 1 || rows[0].value.length > 262144 || hash(rows[0].value) !== rows[0].digest) throw error('gmgn_admission_state');
    const state = JSON.parse(rows[0].value);
    if (!validState(state)) throw error('gmgn_admission_state');
    // Preserve v1 safety state, but invalidate authority with unknown ban history.
    // The enclosing transaction commits v2 atomically; old v1 writers fail closed.
    if (state.version === 1) {
      state.version = 2;
      state.cooldown_epoch = 1;
      if (state.active) state.active.rateLimitRecorded = Boolean(state.cooldown?.remaining > 0);
    }
    return state;
  }
  function recordRateLimit(s) {
    if (s.active?.rateLimitRecorded) return;
    if (s.cooldown_epoch >= Number.MAX_SAFE_INTEGER) throw error('gmgn_admission_state');
    s.cooldown_epoch++;
    if (s.active) s.active.rateLimitRecorded = true;
  }
  const ownerKey = owner => `${owner.boot}:${owner.pid}:${owner.birth}`;
  const jitter = () => { const n = random(); return Math.floor((Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1) * 5000); };
  function cooldown(s, reset, now) {
    if (!reset || !finite(reset.retry_at) || !SOURCES.has(reset.source)) throw error('gmgn_admission_config');
    const remaining = Math.max(0, reset.retry_at - now.wall);
    if (!s.cooldown || remaining >= s.cooldown.remaining) s.cooldown = {
      remaining, retry_at: reset.retry_at, source: reset.source, review_required: reset.review_required === true,
    };
    s.recovery = true;
  }
  function tick(s, now, dead) {
    // hrtime is a shared Linux boot-monotonic axis. Wall jumps never supply refill/expiry elapsed.
    // A new boot/monotonic rollback loses balance and retains all remaining waits conservatively.
    const previousBoot = s.clock.boot;
    const sameClock = previousBoot === now.boot && now.mono >= s.clock.mono;
    const elapsed = sameClock ? now.mono - s.clock.mono : 0;
    s.tokens = sameClock ? Math.min(5, s.tokens + elapsed * 0.004) : 0;
    s.spacing = Math.max(0, s.spacing - elapsed);
    if (s.age !== null) s.age = sameClock ? Math.min(MAX_TIME, s.age + elapsed) : 0;
    if (s.cooldown) {
      s.cooldown.remaining = Math.max(0, s.cooldown.remaining - elapsed, s.cooldown.retry_at - now.wall);
      s.cooldown.retry_at = Math.min(MAX_TIME, now.wall + s.cooldown.remaining);
    }
    s.clock = now;
    s.queue = s.queue.filter(q => {
      if (q.remaining !== null) q.remaining = Math.max(0, q.remaining - elapsed);
      return !dead.has(ownerKey(q.owner)) && previousBoot === now.boot
        && (q.deadline === null || (q.deadline > now.wall && q.remaining > 0));
    });
    if (s.active && dead.has(ownerKey(s.active.owner))) {
      if (s.active.probe) cooldown(s, { retry_at: now.wall + 30000 + jitter(), source: 'probe_backoff' }, now);
      s.active = null; // Never refund a dead owner's reservation: dispatch may have occurred.
    }
  }
  function summary(s) {
    const probe = Boolean(s.active?.probe);
    return { cooldown_epoch: s.cooldown_epoch, blocked: s.auth || (s.cooldown?.remaining > 0) || probe,
      retry_at: s.auth ? null : s.cooldown?.remaining > 0 ? s.cooldown.retry_at : null,
      source: s.auth ? 'auth' : probe ? 'recovery_probe' : s.cooldown?.source || 'local',
      review_required: s.cooldown?.review_required || false, probe, active: Boolean(s.active), queued: s.queue.length, tokens: s.tokens };
  }
  function blocked(s) {
    if (s.auth) return error('gmgn_auth_blocked', { source: 'auth' });
    if (s.cooldown?.remaining > 0 || s.active?.probe) return error('deferred_rate_limit', summary(s));
    return null;
  }
  const busy = err => err?.code === 'ERR_SQLITE_ERROR' && /(?:busy|locked)/i.test(err.message);

  // No await occurs between BEGIN and COMMIT, so local users cannot interleave connection transactions.
  async function transaction(action, signal, deadlineAt) {
    if (outstanding >= 260) throw error('gmgn_admission_busy');
    outstanding++;
    const until = performance.now() + lockTimeoutMs;
    const checkDeadline = now => {
      const deadline = typeof deadlineAt === 'function' ? deadlineAt() : deadlineAt;
      if (deadline !== undefined && !finite(deadline)) throw error('gmgn_admission_config');
      if (deadline !== undefined && now.wall >= deadline) throw error('gmgn_admission_deadline');
    };
    try {
      if (signal?.aborted) throw error('gmgn_admission_cancelled');
      await initialize();
      for (;;) {
        if (signal?.aborted) throw error('gmgn_admission_cancelled');
        const now = stamp();
        checkDeadline(now);
        let begun = false;
        try {
          await checkFiles();
          const snapshot = load();
          const owners = new Map([...snapshot.queue, ...(snapshot.active ? [snapshot.active] : [])].map(q => [ownerKey(q.owner), q.owner]));
          const dead = new Set();
          await Promise.all([...owners].map(async ([key, owner]) => {
            if (key === ownerKey(identity)) return;
            if (owner.boot !== identity.boot) { dead.add(key); return; }
            const current = await processIdentity(owner.pid);
            if (current.dead || current.birth !== owner.birth) dead.add(key);
          }));
          // No busy_timeout: a contested BEGIN/COMMIT yields to the event loop within the bounded budget.
          db.exec('BEGIN IMMEDIATE'); begun = true;
          const state = load();
          const current = stamp();
          tick(state, current, dead);
          if (signal?.aborted) throw error('gmgn_admission_cancelled');
          checkDeadline(current);
          const result = action(state, current);
          const value = JSON.stringify(state);
          db.prepare('UPDATE admission SET value=?, digest=? WHERE id=1').run(value, hash(value));
          db.exec('COMMIT'); begun = false;
          return result;
        } catch (err) {
          if (begun) { try { db.exec('ROLLBACK'); } catch {} }
          if (!busy(err)) throw err instanceof GmgnAdmissionError ? err : error('gmgn_admission_state');
          if (performance.now() >= until) throw error('gmgn_admission_busy');
          await sleep(Math.min(pollMs, Math.max(1, until - performance.now())), signal);
        }
      }
    } finally { outstanding--; }
  }

  async function acquire({ weight, minDelayMs = 2500, signal, deadlineAt, getDeadlineAt, caller, expectedEpoch } = {}) {
    if (!REQUEST_WEIGHTS.has(weight) || !finite(minDelayMs) || (deadlineAt !== undefined && !finite(deadlineAt))
      || (getDeadlineAt !== undefined && (typeof getDeadlineAt !== 'function' || deadlineAt !== undefined))
      || (expectedEpoch !== undefined && (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0))
      || (signal !== undefined && !(signal instanceof AbortSignal))) throw error('gmgn_admission_config');
    const id = randomUUID();
    let queued = false;
    let deadlineMono;
    const requestStarted = performance.now();
    const requestedWall = clock ? clock.now() : Date.now();
    const remaining = deadlineAt === undefined ? null : Math.max(0, deadlineAt - requestedWall);
    if (acquisitions >= queueLimit) throw error('gmgn_admission_queue_full');
    acquisitions++;
    try {
      for (;;) {
        // Shared transport consumers have independent budgets, including later joiners.
        // Their live aggregate deadline is local; only ordinary fixed deadlines are persisted.
        const result = await transaction((s, now) => {
          if (deadlineAt !== undefined) {
            deadlineMono ??= now.mono + remaining;
            if (now.mono >= deadlineMono || performance.now() - requestStarted >= remaining) {
              s.queue = s.queue.filter(q => q.id !== id);
              return { rejection: error('gmgn_admission_deadline') };
            }
          }
          const rejection = blocked(s);
          if (rejection) { s.queue = s.queue.filter(q => q.id !== id); return { rejection }; }
          if (expectedEpoch !== undefined && expectedEpoch !== s.cooldown_epoch) return { rejection: error('gmgn_admission_superseded') };
          // Optional telemetry never queues ahead of trading or takes a recovery probe.
          const wait = Math.max(s.spacing, s.age === null ? 0 : minDelayMs - s.age, (weight - s.tokens) * 250, 0);
          if ((caller === 'volume_shadow' || caller === 'price_shadow') && (s.active || s.queue.length || s.recovery || wait > 0)) {
            return { rejection: error('gmgn_admission_busy') };
          }
          let ticket = s.queue.find(q => q.id === id);
          if (!ticket) {
            if (queued) return { rejection: error('gmgn_admission_deadline') };
            if (s.queue.length >= queueLimit) return { rejection: error('gmgn_admission_queue_full') };
            ticket = { id, owner: identity, weight, delay: minDelayMs, deadline: deadlineAt ?? null, remaining };
            s.queue.push(ticket);
          }
          if (s.queue[0].id !== id || s.active) return { wait: pollMs };
          if (wait > 0) return { wait: Math.min(pollMs, Math.max(1, Math.ceil(wait))) };
          s.queue.shift();
          s.active = { ...ticket, probe: s.recovery, rateLimitRecorded: false, dispatchedAt: now.wall, previousSpacing: s.spacing, previousAge: s.age };
          s.tokens = Math.max(0, s.tokens - weight);
          s.spacing = minDelayMs;
          s.age = 0;
          return { lease: { id, probe: s.active.probe, dispatchedAt: now.wall, cooldown_epoch: s.cooldown_epoch } };
        }, signal, getDeadlineAt || deadlineAt);
        queued ||= Boolean(result.wait || result.lease);
        if (result.rejection) throw result.rejection;
        if (result.lease) {
          let released = false;
          let pendingReset;
          let releaseRetry = false;
          let retrying = false;
          leases++;
          return { ...result.lease,
            // The previous body has settled. Keep the same probe owner through backoff,
            // but atomically charge every retry as a new dispatch reservation.
            retry: async ({ signal, deadlineAt, getDeadlineAt } = {}) => {
              if ((signal !== undefined && !(signal instanceof AbortSignal)) ||
                  (deadlineAt !== undefined && !finite(deadlineAt)) ||
                  (getDeadlineAt !== undefined && (typeof getDeadlineAt !== 'function' || deadlineAt !== undefined))) {
                throw error('gmgn_admission_config');
              }
              if (!result.lease.probe || released || retrying || pendingReset) throw error('gmgn_admission_state');
              const retryWall = clock ? clock.now() : Date.now();
              const retryMono = clock ? clock.monotonic() : Number(process.hrtime.bigint() / 1000000n);
              const retryBudget = deadlineAt === undefined ? null : Math.max(0, deadlineAt - retryWall);
              const retryDeadline = getDeadlineAt || (retryBudget === null ? undefined : () => {
                const wall = clock ? clock.now() : Date.now();
                const mono = clock ? clock.monotonic() : Number(process.hrtime.bigint() / 1000000n);
                return Math.min(deadlineAt, wall + Math.max(0, retryBudget - (mono - retryMono)));
              });
              retrying = true;
              try {
                for (;;) {
                  const next = await transaction((s, now) => {
                    if (released || s.active?.id !== id || !s.active.probe || ownerKey(s.active.owner) !== ownerKey(identity)) {
                      throw error('gmgn_admission_state');
                    }
                    if (s.auth) throw error('gmgn_auth_blocked', { source: 'auth' });
                    if (s.cooldown?.remaining > 0) throw error('deferred_rate_limit', summary(s));
                    if (expectedEpoch !== undefined && expectedEpoch !== s.cooldown_epoch) throw error('gmgn_admission_superseded');
                    const wait = Math.max(s.spacing, s.age === null ? 0 : minDelayMs - s.age, (weight - s.tokens) * 250, 0);
                    if (wait > 0) return { wait: Math.min(pollMs, Math.max(1, Math.ceil(wait))) };
                    s.active.previousSpacing = s.spacing;
                    s.active.previousAge = s.age;
                    s.active.dispatchedAt = now.wall;
                    s.active.rateLimitRecorded = false;
                    s.tokens = Math.max(0, s.tokens - weight);
                    s.spacing = minDelayMs;
                    s.age = 0;
                    return { dispatchedAt: now.wall };
                  }, signal, retryDeadline);
                  if (!next.wait) return next;
                  await (clockImpl.sleep || sleep)(next.wait, signal);
                }
              } finally { retrying = false; }
            },
            defer: reset => {
              if (!reset || !finite(reset.retry_at) || !SOURCES.has(reset.source)) return Promise.reject(error('gmgn_admission_config'));
              if (!pendingReset || reset.retry_at >= pendingReset.retry_at) pendingReset = { retry_at: reset.retry_at, source: reset.source, review_required: reset.review_required === true };
              return transaction((s, now) => {
                if (!released && s.active?.id === id && ownerKey(s.active.owner) === ownerKey(identity)) {
                  recordRateLimit(s);
                  cooldown(s, pendingReset, now);
                }
                return summary(s);
              });
            },
            release: async (outcome = { type: 'failure' }) => {
              if (!['success', 'failure', 'auth', 'cancelled', 'not_dispatched', 'rate_limit'].includes(outcome?.type)) throw error('gmgn_admission_config');
              if (released) return;
              const persist = () => transaction((s, now) => {
                if (s.active?.id !== id || ownerKey(s.active.owner) !== ownerKey(identity)) return;
                const active = s.active;
                if (pendingReset || outcome.type === 'rate_limit') recordRateLimit(s);
                if (pendingReset) cooldown(s, pendingReset, now);
                if (outcome.type === 'auth') s.auth = true;
                else if (outcome.type === 'not_dispatched') {
                  s.tokens = Math.min(5, s.tokens + weight);
                  s.spacing = Math.max(0, active.previousSpacing - (s.age || 0));
                  s.age = active.previousAge === null ? null : Math.min(MAX_TIME, active.previousAge + (s.age || 0));
                } else if (outcome.type === 'rate_limit') {
                  if (!s.cooldown || s.cooldown.remaining <= 0) cooldown(s, parseGmgnCooldown({ now: now.wall }), now);
                } else if (active.probe) {
                  if (outcome.type === 'success' && (!s.cooldown || s.cooldown.remaining <= 0)) { s.recovery = false; s.cooldown = null; }
                  else if (outcome.type !== 'success') cooldown(s, { retry_at: now.wall + 30000 + jitter(), source: 'probe_backoff' }, now);
                }
                s.active = null;
              });
              try { await persist(); } catch (err) {
                if (err.code === 'gmgn_admission_busy' && !releaseRetry) {
                  releaseRetry = true;
                  // Transport has confirmed settlement. Retry persistence only, never a network attempt.
                  const retry = async () => {
                    try { await persist(); } catch (failure) {
                      if (failure.code === 'gmgn_admission_busy') { setTimeout(retry, pollMs).unref(); return; }
                      releaseRetry = false;
                      return; // Unknown/corrupt persistence retains occupancy for operator review.
                    }
                    if (!released) { released = true; leases--; }
                    releaseRetry = false;
                  };
                  setTimeout(retry, pollMs).unref();
                }
                throw err;
              }
              if (!released) { released = true; leases--; }
            },
          };
        }
        await (clockImpl.sleep || sleep)(result.wait, signal);
      }
    } catch (err) {
      if (queued) {
        const remove = () => transaction(s => { s.queue = s.queue.filter(q => q.id !== id); });
        // If cleanup contends, keep trying asynchronously. Never strand a live PID's abandoned FIFO ticket.
        try { await remove(); } catch (cleanupError) {
          if (cleanupError.code === 'gmgn_admission_busy') {
            cleanups++;
            const retry = async () => {
              try { await remove(); } catch (failure) {
                if (failure.code === 'gmgn_admission_busy' && !closed) { setTimeout(retry, pollMs).unref(); return; }
              }
              cleanups--;
            };
            setTimeout(retry, pollMs).unref();
          }
        }
      }
      throw err instanceof GmgnAdmissionError ? err : error('gmgn_admission_state');
    } finally { acquisitions--; }
  }

  return {
    acquire,
    monotonic: () => clock ? clock.monotonic() : Number(process.hrtime.bigint() / 1000000n),
    status: () => transaction(s => summary(s)),
    preflight: async () => {
      const result = await transaction(s => ({ rejection: blocked(s), status: summary(s) }));
      if (result.rejection) throw result.rejection;
      return result.status;
    },
    defer: reset => transaction((s, now) => {
      cooldown(s, reset, now);
      // Standalone evidence is a new refusal, not another header/body update of a lease.
      if (s.cooldown_epoch >= Number.MAX_SAFE_INTEGER) throw error('gmgn_admission_state');
      s.cooldown_epoch++;
      return summary(s);
    }),
    close: async () => {
      if (outstanding || acquisitions || leases || cleanups) throw error('gmgn_admission_busy');
      if (db) { db.close(); db = null; }
      closed = true;
    },
  };
}
