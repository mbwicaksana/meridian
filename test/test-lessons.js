/**
 * Source-level inspection tests for lessons.js critical fixes.
 * Run: node test/test-lessons.js
 *
 * Tests:
 * 1.  Atomic writer uses unique same-directory temp + rename
 * 2.  Atomic writer flushes file and directory
 * 3.  load() logs error on corrupt JSON
 * 4.  generateLessonId() exists and uses crypto.randomUUID
 * 5.  import crypto module
 * 6.  No Date.now() used directly as lesson id
 * 7.  evolveThresholds uses atomic write for user-config
 * 8.  evolveThresholds logs error on persist failure
 * 9.  generateLessonId uses 'lesson_' prefix + UUID
 * 10. Ledger mutations are serialized and release locks in finally
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

const LESSONS_SRC = readFileSync(path.join(ROOT, "lessons.js"), "utf8");
const ATOMIC_WRITE_SRC = readFileSync(path.join(ROOT, "utils/atomic-write.js"), "utf8");

// ═══════════════════════════════════════════════════════════════════
// TEST 1: Atomic write (tmp+rename)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: atomic write (tmp+rename)");

test("lessons.js uses the shared unique atomic writer", () => {
  assert.ok(
    LESSONS_SRC.includes("atomicWriteJson(LESSONS_FILE, data)"),
    "ledger mutation should use atomicWriteJson"
  );
  assert.ok(
    ATOMIC_WRITE_SRC.includes("crypto.randomUUID()") && ATOMIC_WRITE_SRC.includes('fs.openSync(tmp, "wx"'),
    "atomic writer should create a unique exclusive temporary file"
  );
  assert.ok(
    ATOMIC_WRITE_SRC.includes("fs.renameSync(tmp, filePath)"),
    "atomic writer should rename the temporary file into place"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 2: save() includes fsyncSync
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: save() fsyncSync");

test("atomic writer flushes file and containing directory", () => {
  assert.ok(
    ATOMIC_WRITE_SRC.includes("fs.fsyncSync(fd)") && ATOMIC_WRITE_SRC.includes("fs.fsyncSync(dirFd)"),
    "atomic writer should fsync the temporary file and directory"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 3: load() logs error on corrupt JSON
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: load() error logging on corrupt JSON");

test("lessons.js load() logs error on corrupt JSON", () => {
  const loadStart = LESSONS_SRC.indexOf("function load(");
  const loadEnd = LESSONS_SRC.indexOf("function save(");
  const loadBlock = LESSONS_SRC.slice(loadStart, loadEnd);
  const catchIdx = loadBlock.indexOf("catch");
  assert.ok(catchIdx !== -1, "load() should have a try/catch block");
  const catchBlock = loadBlock.slice(catchIdx);
  assert.ok(
    catchBlock.includes("lessons_error"),
    "load() catch block should log 'lessons_error' on corrupt JSON"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 4: generateLessonId() exists and uses crypto.randomUUID
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: generateLessonId uses crypto.randomUUID");

test("lessons.js uses generateLessonId() instead of Date.now()", () => {
  assert.ok(
    LESSONS_SRC.includes("function generateLessonId()"),
    "generateLessonId function should be defined"
  );
  const fnStart = LESSONS_SRC.indexOf("function generateLessonId()");
  const fnBlock = LESSONS_SRC.slice(fnStart, fnStart + 200);
  assert.ok(
    fnBlock.includes("crypto.randomUUID"),
    "generateLessonId should use crypto.randomUUID"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 5: import crypto module
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: crypto import");

test("lessons.js import crypto module", () => {
  assert.ok(
    LESSONS_SRC.includes("import crypto"),
    "lessons.js should import crypto module at the top"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 6: No Date.now() used directly as lesson id
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: no Date.now() as lesson id");

test("lessons.js no Date.now() in lesson id", () => {
  assert.ok(
    !LESSONS_SRC.includes("id: Date.now()"),
    "lessons.js should NOT use 'id: Date.now()' — use generateLessonId() instead"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 7: evolveThresholds uses atomic write for user-config
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: evolveThresholds atomic config write");

test("lessons.js evolveThresholds uses atomic write for user-config", () => {
  const evolveStart = LESSONS_SRC.indexOf("export function evolveThresholds(");
  const evolveEnd = LESSONS_SRC.indexOf("// ─── Evolve: maxVolatility");
  const evolveBlock = LESSONS_SRC.slice(evolveStart, evolveEnd);
  assert.ok(
    evolveBlock.includes("tmpConfigPath"),
    "evolveThresholds should define a tmpConfigPath"
  );
  assert.ok(
    evolveBlock.includes("renameSync"),
    "evolveThresholds should use renameSync for atomic config write"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 8: evolveThresholds logs error on persist failure
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: evolveThresholds persist failure logging");

test("lessons.js evolveThresholds logs error on persist failure", () => {
  const evolveStart = LESSONS_SRC.indexOf("export function evolveThresholds(");
  const evolveEnd = LESSONS_SRC.indexOf("// ─── Evolve: maxVolatility");
  const evolveBlock = LESSONS_SRC.slice(evolveStart, evolveEnd);
  const persistIdx = evolveBlock.indexOf("tmpConfigPath");
  const persistBlock = evolveBlock.slice(persistIdx);
  const catchIdx = persistBlock.indexOf("catch");
  assert.ok(catchIdx !== -1, "persist block should have a try/catch");
  const catchBlock = persistBlock.slice(catchIdx);
  assert.ok(
    catchBlock.includes("evolve_error"),
    "persist failure catch should log 'evolve_error'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 9: generateLessonId uses 'lesson_' prefix + UUID
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: generateLessonId prefix + UUID");

test("lessons.js generateLessonId uses UUID", () => {
  const fnStart = LESSONS_SRC.indexOf("function generateLessonId()");
  const fnEnd = LESSONS_SRC.indexOf("// ─── Record Position Performance");
  const fnBlock = LESSONS_SRC.slice(fnStart, fnEnd);
  assert.ok(
    fnBlock.includes("lesson_"),
    "generateLessonId should return a 'lesson_' prefixed id"
  );
  assert.ok(
    fnBlock.includes("crypto.randomUUID"),
    "generateLessonId should incorporate crypto.randomUUID"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 10: save() catch block logs error
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js: save() catch block error logging");

test("lessons.js serializes mutations and releases its lock in finally", () => {
  const mutateStart = LESSONS_SRC.indexOf("function mutateLedger(");
  const mutateEnd = LESSONS_SRC.indexOf("function saveMutation(");
  const mutateBlock = LESSONS_SRC.slice(mutateStart, mutateEnd);
  assert.ok(
    mutateBlock.includes("acquireLessonsLock()")
      && mutateBlock.includes("finally")
      && mutateBlock.includes("releaseLessonsLock()"),
    "ledger mutations should hold and reliably release the writer lock"
  );
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("═".repeat(50));

if (failed > 0) {
  process.exit(1);
}
