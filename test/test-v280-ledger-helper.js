import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import { spawn } from "node:child_process";

// Extract actual accounting/locking source without importing runtime dependencies.
const source = fs.readFileSync(new URL("../lessons.js", import.meta.url), "utf8");
const capSource = fs.readFileSync(new URL("../accounting-primitives.js", import.meta.url), "utf8");
const atomicSource = fs.readFileSync(new URL("../utils/atomic-write.js", import.meta.url), "utf8");
function slice(text, start, end) {
  const first = text.indexOf(start);
  const last = text.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `Missing source boundary: ${start}`);
  return text.slice(first, last).replace(/^export /gm, "");
}
function fn(text, name) {
  const match = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m").exec(text);
  assert.ok(match, `Missing source function: ${name}`);
  const end = text.indexOf("\n}", match.index);
  assert.ok(end > match.index);
  return text.slice(match.index, end + 2).replace(/^export /, "");
}
const code = [
  slice(source, "const LESSONS_LOCK =", "export const MIN_EVOLVE_POSITIONS"),
  slice(capSource, "const RFC3339_PATTERN", "function utcEpoch"),
  ...["utcEpoch", "parseRfc3339", "usdToExactCents"].map(name => fn(capSource, name)),
  fn(atomicSource, "atomicWriteJson"),
  fn(source, "processIsAbsent"),
  slice(source, "function readLockOwner(", "// \u2500\u2500\u2500 Record Position Performance"),
  slice(source, "export async function recordPerformance(", "  // Durable accounting is complete;"),
  slice(source, "  return { success: true, recorded: true, idempotent: false, entry: durableEntry };", "\n/**"),
  ...["derivLesson", "isFiniteNum", "sanitizeLessonText", "addLesson", "clearPerformance"].map(name => fn(source, name)),
  "({ acquireLessonsLock, releaseLessonsLock, mutateLedger, beginPerformancePending, recordPerformance,",
  "listPerformancePending, hasValidPerformanceForPosition, resolvePerformancePendingFailure, addLesson, clearPerformance });",
].join("\n");
assert.equal(/\bimport\s*(?:\(|[{\"'*])|\brequire\s*\(/.test(code), false);

export function loadLessons(file, overrides = {}) {
  const context = vm.createContext({
    fs, path, crypto, Date, process: { pid: process.pid, kill: process.kill }, LESSONS_FILE: file,
    sleepSync: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    log() {}, getTrackedPosition: () => null, POSITION_POLICY_EVIDENCE_FIELDS: [],
    cloneFilterSnapshot: value => value == null ? null : structuredClone(value),
    normalizeOutcomeCode: () => "TEST", buildFirstBaseMintShadowSettlement: () => null,
    ensureTradeHistoryRecord: () => ({ status: "existing" }), rebuildTradeHistoryViews() {},
    pushHiveLesson() {}, MAX_MANUAL_LESSON_LENGTH: 400, ...overrides,
  }, { codeGeneration: { strings: false, wasm: false } });
  return new vm.Script(code, { filename: "extracted:lessons-ledger" }).runInContext(context, { timeout: 1000 });
}

export const ledgerSourceSha256 = crypto.createHash("sha256").update(source).digest("hex");
export const plain = value => JSON.parse(JSON.stringify(value));

export async function runLedgerWorkers(file, { failWorker = false } = {}) {
  const children = [];
  const completions = [];
  let timer;
  try {
    for (let index = 0; index < 8; index += 1) {
      const child = spawn(process.execPath, [new URL("test-v280-ledger-worker.js", import.meta.url).pathname,
        file, String(index), failWorker && index === 0 ? "fail" : "run"], { env: {}, stdio: "inherit" });
      children.push(child);
      completions.push(new Promise((resolve, reject) => {
        let failure;
        child.once("error", error => { failure = error; });
        child.once("close", (code, signal) => {
          if (failure || code !== 0) reject(failure || new Error(`worker ${index} exited ${code}/${signal}`));
          else resolve();
        });
      }));
    }
    await Promise.race([
      Promise.all(completions),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ledger workers timed out")), 15_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(completions);
  }
  return children.length;
}
