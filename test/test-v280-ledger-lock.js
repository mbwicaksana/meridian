import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadLessons, runLedgerWorkers } from "./test-v280-ledger-helper.js";

function fixture(t, { collision = false, replacement = false, failWrite = false, stuckGuard = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "v280-ledger-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "lessons.json");
  const lock = `${file}.lock`;
  const guard = `${lock}.reclaim`;
  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));
  let now = Date.parse("2026-09-16T05:00:00.000Z");
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const sleeps = [];
  const descriptors = new Set();
  let injected = false;
  let releaseGuard = false;
  const other = { pid: process.pid, created_at: new Clock().toISOString(), token: "replacement-owner" };
  function replace() {
    fs.renameSync(lock, `${lock}.old`);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify(other));
  }
  const lessons = loadLessons(file, {
    Date: Clock,
    sleepSync(ms) {
      sleeps.push(ms);
      now += ms;
      assert.ok(sleeps.length <= 201, "lock must retain finite deadline");
      if (releaseGuard) { fs.rmdirSync(guard); releaseGuard = false; }
    },
    fs: {
      ...fs,
      openSync(target, ...args) {
        const fd = fs.openSync(target, ...args);
        if (target === path.join(lock, "owner.json")) descriptors.add(fd);
        return fd;
      },
      fsyncSync(fd) {
        if (descriptors.has(fd) && failWrite && !injected) {
          injected = true;
          if (replacement) replace();
          throw Object.assign(new Error("injected owner fsync failure"), { code: "EIO" });
        }
        fs.fsyncSync(fd);
      },
      closeSync(fd) {
        fs.closeSync(fd);
        if (descriptors.delete(fd) && collision && !injected) {
          injected = true;
          if (replacement) replace();
          fs.mkdirSync(guard);
          releaseGuard = !stuckGuard;
        }
      },
    },
  });
  return { directory, file, lock, guard, lessons, sleeps, descriptors, other, replace };
}

test("post-owner-write reclaim collision retries and commits within the original deadline", t => {
  const h = fixture(t, { collision: true });
  const result = h.lessons.beginPerformancePending("position", "attempt", "2026-09-16T05:00:00.000Z");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.created, true);
  assert.ok(h.sleeps.length > 0);
  assert.ok(h.sleeps.reduce((a, b) => a + b, 0) <= 5000);
  assert.equal(h.descriptors.size, 0);
  assert.equal(fs.existsSync(h.lock), false);
  assert.equal(fs.existsSync(h.guard), false);
  assert.equal(JSON.parse(fs.readFileSync(h.file)).performance_pending.length, 1);
});

test("release is bound to caller token, not another owner in the same process", t => {
  const h = fixture(t);
  const ownership = h.lessons.acquireLessonsLock();
  assert.equal(typeof ownership?.token, "string");
  const original = JSON.parse(fs.readFileSync(path.join(h.lock, "owner.json")));
  assert.equal(original.token, ownership.token);
  h.replace();
  h.lessons.releaseLessonsLock(ownership);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.lock, "owner.json"))), h.other);
  assert.throws(() => h.lessons.releaseLessonsLock(), /owner|token/i);
  assert.equal(fs.existsSync(h.lock), true);
});

test("error cleanup does not remove a replacement owner's lock", t => {
  const h = fixture(t, { replacement: true, failWrite: true });
  assert.throws(() => h.lessons.acquireLessonsLock(), /injected owner fsync failure/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.lock, "owner.json"))), h.other);
  assert.equal(h.descriptors.size, 0);
});

test("post-write collision preserves a replacement live owner and times out", t => {
  const h = fixture(t, { collision: true, replacement: true });
  assert.throws(() => h.lessons.acquireLessonsLock(), /Timed out/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.lock, "owner.json"))), h.other);
  assert.ok(h.sleeps.length > 0 && h.sleeps.length <= 201);
});

test("stuck post-write reclaim guard cannot extend the acquisition deadline", t => {
  const h = fixture(t, { collision: true, stuckGuard: true });
  assert.throws(() => h.lessons.acquireLessonsLock(), /Timed out/);
  assert.ok(h.sleeps.length > 0 && h.sleeps.length <= 201);
});

test("owner write failure closes fd and removes only its incomplete lock", t => {
  const h = fixture(t, { failWrite: true });
  assert.throws(() => h.lessons.acquireLessonsLock(), /injected owner fsync failure/);
  assert.equal(h.descriptors.size, 0);
  assert.equal(fs.existsSync(h.lock), false);
  assert.equal(fs.existsSync(h.guard), false);
});

test("legacy live owners remain protected and dead owners remain reclaimable", t => {
  for (const live of [true, false]) {
    const h = fixture(t);
    fs.mkdirSync(h.lock);
    const owner = { pid: live ? process.pid : 2147483647, created_at: "2020-01-01T00:00:00.000Z" };
    fs.writeFileSync(path.join(h.lock, "owner.json"), JSON.stringify(owner));
    if (live) {
      assert.throws(() => h.lessons.acquireLessonsLock(), /Timed out/);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.lock, "owner.json"))), owner);
    } else {
      const ownership = h.lessons.acquireLessonsLock();
      h.lessons.releaseLessonsLock(ownership);
      assert.equal(fs.existsSync(h.lock), false);
    }
  }
});

test("abandoned ownerless directory recovers but recent ownerless directory is protected", t => {
  for (const old of [true, false]) {
    const h = fixture(t);
    fs.mkdirSync(h.lock);
    const stamp = new Date(old ? "2020-01-01T00:00:00.000Z" : "2026-09-16T05:00:00.000Z");
    fs.utimesSync(h.lock, stamp, stamp);
    if (old) {
      h.lessons.releaseLessonsLock(h.lessons.acquireLessonsLock());
      assert.equal(fs.existsSync(h.lock), false);
    } else {
      assert.throws(() => h.lessons.acquireLessonsLock(), /Timed out/);
      assert.equal(fs.existsSync(h.lock), true);
    }
  }
});

test("worker failure terminates and joins peers before fixture cleanup", async t => {
  const h = fixture(t);
  await assert.rejects(runLedgerWorkers(h.file, { failWorker: true }), /worker 0 exited/);
  fs.rmSync(h.directory, { recursive: true, force: true });
});

test("release ownership check and removal are serialized with the reclamation guard", t => {
  const h = fixture(t);
  let removals = 0;
  const lessons = loadLessons(h.file, { fs: {
    ...fs,
    rmSync(target, options) {
      if (target === h.lock) {
        assert.equal(fs.existsSync(h.guard), true);
        removals += 1;
      }
      return fs.rmSync(target, options);
    },
  } });
  const ownership = lessons.acquireLessonsLock();
  lessons.releaseLessonsLock(ownership);
  assert.equal(removals, 1);
  assert.equal(fs.existsSync(h.guard), false);
});

test("failed loader or mutator releases its lock without changing the ledger", t => {
  const h = fixture(t);
  const before = fs.readFileSync(h.file, "utf8");
  assert.throws(() => h.lessons.mutateLedger(() => { throw new Error("mutator failed"); }), /mutator failed/);
  assert.equal(fs.existsSync(h.lock), false);
  assert.throws(() => h.lessons.mutateLedger(() => {}, () => { throw new Error("loader failed"); }), /loader failed/);
  assert.equal(fs.existsSync(h.lock), false);
  assert.equal(fs.readFileSync(h.file, "utf8"), before);
});
