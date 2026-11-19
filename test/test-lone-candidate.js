import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
  }
}

console.log("\n📦 lone candidate logic");

test("index.js imports degenScore for lone-candidate logic", () => {
  const importLine = INDEX_SRC.split("\n").find((line) => line.includes('from "./tools/screening.js"')) || "";
  assert.ok(importLine.includes("degenScore"), "index.js should import degenScore");
});

test("getLoneCandidateSkipReason computes degen score", () => {
  const fnStart = INDEX_SRC.indexOf("function getLoneCandidateSkipReason(");
  const fnBlock = INDEX_SRC.slice(fnStart, fnStart + 1400);
  assert.ok(fnBlock.includes("const score = degenScore(pool);"), "lone candidate logic should compute degen score");
  assert.ok(fnBlock.includes("loneCandidateMinDegen"), "lone candidate logic should read loneCandidateMinDegen");
});

test("lone candidate no longer hard-requires smart wallets when narrative/degen is strong", () => {
  assert.ok(INDEX_SRC.includes("only candidate has no narrative and Degen Score"), "new gate should depend on Degen Score threshold");
  assert.ok(INDEX_SRC.includes("score < minDegen") || INDEX_SRC.includes("score < ${minDegen}"), "new gate should compare Degen Score against threshold");
});

test("hard filters still remain before degen fallback", () => {
  const fnStart = INDEX_SRC.indexOf("function getLoneCandidateSkipReason(");
  const fnBlock = INDEX_SRC.slice(fnStart, fnStart + 1600);
  assert.ok(fnBlock.includes("if (pool.is_wash) return"), "wash filter should remain");
  assert.ok(fnBlock.includes("if (pool.is_rugpull && smartWalletCount === 0) return"), "rugpull filter should remain");
  assert.ok(fnBlock.includes("if (pool.is_pvp && smartWalletCount === 0) return"), "PVP filter should remain");
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
