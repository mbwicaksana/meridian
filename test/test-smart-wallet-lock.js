/**
 * Tests for smart-wallet-refresh.js lock acquisition with PID liveness check.
 *
 * Production bug: a crash / SIGKILL during refresh left .smart-wallet-refresh.lock
 * permanently in place, so every subsequent cron run failed with
 * "Refresh already running — skipped". Observed live for 6 days, 24+ runs missed.
 *
 * Fix: when the lock exists, parse the recorded PID and probe with kill(pid, 0).
 * If the PID is dead, reclaim the lock. If alive, back off (real contention).
 *
 * Tests use a temp lock path so they don't interfere with the real refresh
 * process. They exercise the same logic that ships in smart-wallet-refresh.js.
 *
 * Run: node test/test-smart-wallet-lock.js
 */

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

// ─── Replica of the production lock logic ────────────────────────
// We test against this replica (parameterized by lock path) and then
// use source-pattern checks to verify the production file matches.
function makeLockHelpers(lockPath) {
  function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === "EPERM") return true;
      return false;
    }
  }

  function readLockPid() {
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const pid = Number.parseInt(raw.trim(), 10);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  function acquireRefreshLock() {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") return false;
      const pid = readLockPid();
      if (pid != null && isProcessAlive(pid)) return false;
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
      try {
        fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
        return true;
      } catch {
        return false;
      }
    }
  }

  function releaseRefreshLock() {
    try {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }

  return { isProcessAlive, readLockPid, acquireRefreshLock, releaseRefreshLock };
}

// ─── Test fixtures ──────────────────────────────────────────────
// Each test gets a fresh temp lock path so they're independent.
function tempLockPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swlock-test-"));
  return {
    path: path.join(dir, ".smart-wallet-refresh.lock"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

// A guaranteed-dead PID. PID 1 is init (always alive), so use a high number
// that's almost certainly unused. We verify this is dead before trusting tests.
function findDeadPid() {
  for (const pid of [9999999, 8888888, 7777777, 6666666]) {
    try {
      process.kill(pid, 0);
      // alive, try next
    } catch (error) {
      if (error.code === "ESRCH") return pid;
    }
  }
  throw new Error("could not find a dead PID for testing");
}

const DEAD_PID = findDeadPid();
const LIVE_PID = process.pid;

// ═══════════════════════════════════════════════════════════════════
// MODULE: isProcessAlive helper
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 isProcessAlive helper");

test("returns true for current process PID", () => {
  const { isProcessAlive } = makeLockHelpers("/tmp/unused-test-lock");
  assert.strictEqual(isProcessAlive(process.pid), true);
});

test("returns false for known-dead PID", () => {
  const { isProcessAlive } = makeLockHelpers("/tmp/unused-test-lock");
  assert.strictEqual(isProcessAlive(DEAD_PID), false);
});

test("returns false for invalid PID values", () => {
  const { isProcessAlive } = makeLockHelpers("/tmp/unused-test-lock");
  assert.strictEqual(isProcessAlive(0), false);
  assert.strictEqual(isProcessAlive(-1), false);
  assert.strictEqual(isProcessAlive(NaN), false);
  assert.strictEqual(isProcessAlive(null), false);
  assert.strictEqual(isProcessAlive(undefined), false);
  assert.strictEqual(isProcessAlive("123"), false); // non-integer input
});

test("returns true for init/PID 1 (always alive on Linux)", () => {
  const { isProcessAlive } = makeLockHelpers("/tmp/unused-test-lock");
  // PID 1 is always alive on Linux. On non-Linux this test may need adjustment.
  if (process.platform === "linux") {
    assert.strictEqual(isProcessAlive(1), true);
  }
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: readLockPid
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 readLockPid");

test("returns null when lock file does not exist", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), null);
  } finally { cleanup(); }
});

test("parses valid PID from lock file", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "12345");
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), 12345);
  } finally { cleanup(); }
});

test("trims whitespace from lock file content", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "  98765  \n");
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), 98765);
  } finally { cleanup(); }
});

test("returns null for malformed lock file content", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "not-a-pid");
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), null);
  } finally { cleanup(); }
});

test("returns null for empty lock file", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "");
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), null);
  } finally { cleanup(); }
});

test("returns null for negative or zero PID", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "0");
    const { readLockPid } = makeLockHelpers(lockPath);
    assert.strictEqual(readLockPid(), null);
    fs.writeFileSync(lockPath, "-42");
    assert.strictEqual(readLockPid(), null);
  } finally { cleanup(); }
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: acquireRefreshLock — happy path & contention
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 acquireRefreshLock");

test("acquires when no lock exists", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    const { acquireRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), true);
    assert.ok(fs.existsSync(lockPath), "lock file should exist after acquire");
    assert.strictEqual(fs.readFileSync(lockPath, "utf8"), String(process.pid));
  } finally { cleanup(); }
});

test("rejects when live process holds the lock", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    // Simulate another live process holding the lock — use our own PID
    fs.writeFileSync(lockPath, String(LIVE_PID));
    const { acquireRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), false, "should not steal a live lock");
    // Lock content unchanged — original PID still recorded
    assert.strictEqual(fs.readFileSync(lockPath, "utf8"), String(LIVE_PID));
  } finally { cleanup(); }
});

test("RECLAIMS stale lock from dead PID (the actual bug)", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    // Reproduce the production zombie: lock with dead PID
    fs.writeFileSync(lockPath, String(DEAD_PID));
    const { acquireRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(
      acquireRefreshLock(),
      true,
      "should reclaim lock when its PID is dead",
    );
    // Lock now contains our PID, not the dead one
    assert.strictEqual(fs.readFileSync(lockPath, "utf8"), String(process.pid));
  } finally { cleanup(); }
});

test("reclaims lock when PID is malformed (corrupted lock file)", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    // Lock file present but content is garbage — treat as stale
    fs.writeFileSync(lockPath, "garbage-pid");
    const { acquireRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), true);
    assert.strictEqual(fs.readFileSync(lockPath, "utf8"), String(process.pid));
  } finally { cleanup(); }
});

test("reclaims lock when PID is empty string", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, "");
    const { acquireRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), true);
  } finally { cleanup(); }
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: full lock lifecycle (acquire → release → re-acquire)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 full lock lifecycle");

test("releaseRefreshLock removes the lock file", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    const { acquireRefreshLock, releaseRefreshLock } = makeLockHelpers(lockPath);
    acquireRefreshLock();
    assert.ok(fs.existsSync(lockPath));
    releaseRefreshLock();
    assert.ok(!fs.existsSync(lockPath), "lock should be gone after release");
  } finally { cleanup(); }
});

test("releaseRefreshLock is idempotent (no error on missing lock)", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    const { releaseRefreshLock } = makeLockHelpers(lockPath);
    // Should not throw
    releaseRefreshLock();
    releaseRefreshLock();
  } finally { cleanup(); }
});

test("acquire → release → acquire works cleanly", () => {
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    const { acquireRefreshLock, releaseRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), true);
    releaseRefreshLock();
    assert.strictEqual(acquireRefreshLock(), true, "should re-acquire after release");
  } finally { cleanup(); }
});

test("zombie scenario then normal scenario both work", () => {
  // End-to-end reproduction of the production bug + recovery:
  // 1. Stale lock from dead PID exists on disk
  // 2. New process acquires (reclaim path)
  // 3. New process releases cleanly
  // 4. Subsequent process acquires fresh
  const { path: lockPath, cleanup } = tempLockPath();
  try {
    fs.writeFileSync(lockPath, String(DEAD_PID));
    const { acquireRefreshLock, releaseRefreshLock } = makeLockHelpers(lockPath);
    assert.strictEqual(acquireRefreshLock(), true, "step 1: reclaim zombie");
    releaseRefreshLock();
    assert.strictEqual(acquireRefreshLock(), true, "step 2: fresh acquire");
    releaseRefreshLock();
  } finally { cleanup(); }
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: source-pattern wiring (verify production file matches)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 smart-wallet-refresh.js — source wiring");

const refreshSrc = fs.readFileSync(path.join(ROOT, "smart-wallet-refresh.js"), "utf8");

test("smart-wallet-refresh.js defines isProcessAlive helper", () => {
  assert.ok(
    /function\s+isProcessAlive\s*\(/.test(refreshSrc),
    "isProcessAlive helper must exist",
  );
  assert.ok(
    /process\.kill\(pid,\s*0\)/.test(refreshSrc),
    "isProcessAlive should probe with process.kill(pid, 0)",
  );
});

test("smart-wallet-refresh.js handles EPERM as alive", () => {
  // EPERM means process exists but is owned by another user — treat as alive
  // so we don't try to steal someone else's lock.
  assert.ok(
    /error\.code === "EPERM"/.test(refreshSrc),
    "should treat EPERM as 'alive' (different uid, not dead)",
  );
});

test("smart-wallet-refresh.js defines readLockPid helper", () => {
  assert.ok(
    /function\s+readLockPid\s*\(/.test(refreshSrc),
    "readLockPid helper must exist",
  );
  assert.ok(
    /Number\.parseInt\(.*\.trim\(\),\s*10\)/.test(refreshSrc),
    "readLockPid should parse trimmed integer",
  );
});

test("acquireRefreshLock checks EEXIST and reclaims stale lock", () => {
  assert.ok(
    /error\.code !== "EEXIST"/.test(refreshSrc),
    "should treat non-EEXIST errors as hard failures",
  );
  assert.ok(
    /isProcessAlive\(pid\)/.test(refreshSrc),
    "should call isProcessAlive on the recorded PID",
  );
  assert.ok(
    /Reclaiming stale refresh lock/.test(refreshSrc),
    "should log when reclaiming a stale lock",
  );
});

test("acquireRefreshLock retries write after unlink (atomic re-acquire)", () => {
  // The flow: caught EEXIST → PID dead → unlink → fs.writeFileSync wx again.
  // Verify both unlink and second writeFileSync exist in the EEXIST branch.
  const eexistBlock = refreshSrc.match(
    /if \(error\.code !== "EEXIST"\)[\s\S]*?(?=\n}\n\nfunction releaseRefreshLock)/,
  );
  assert.ok(eexistBlock, "should be able to extract the EEXIST handler block");
  assert.ok(/fs\.unlinkSync\(LOCK_PATH\)/.test(eexistBlock[0]), "unlink stale lock");
  assert.ok(
    (eexistBlock[0].match(/fs\.writeFileSync\(LOCK_PATH/g) || []).length >= 1,
    "retry the write after unlink",
  );
});

test("releaseRefreshLock unchanged (still safe + idempotent)", () => {
  assert.ok(
    /function releaseRefreshLock\(\) \{[\s\S]*?fs\.unlinkSync\(LOCK_PATH\)/.test(refreshSrc),
    "releaseRefreshLock should still unlink the lock",
  );
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ❌ ${f.name}`);
    console.log(`     ${f.error}`);
  }
  process.exit(1);
}
console.log("✅ All tests passed");
process.exit(0);
