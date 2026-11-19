/**
 * Tests for screening.js token-age fix (ms vs seconds for created_at).
 * Source-level inspection pattern: reads screening.js source and asserts
 * that the fix patterns are present.
 *
 * Run: node test/test-screening-filters.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const SCREENING_PATH = path.join(ROOT, "tools", "screening.js");

// ─── Test harness ──────────────────────────────────────────────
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

// ─── Load source once ───────────────────────────────────────────
const src = fs.readFileSync(SCREENING_PATH, "utf8");

console.log("\n════════════════════════════════════════════════════");
console.log("screening.js token-age fix (ms vs seconds for created_at)");
console.log("════════════════════════════════════════════════════");

// 1. Detect ms vs seconds for created_at
test("screening.js detects ms vs seconds for created_at", () => {
  // The detection threshold: timestamps > 1e12 are in milliseconds
  assert.ok(
    src.includes("> 1e12"),
    "screening.js should detect ms vs seconds using '> 1e12' threshold"
  );
});

// 2. rawCreatedAt variable exists in getRawPoolScreeningRejectReason
test("screening.js rawCreatedAt variable exists", () => {
  const fnIdx = src.indexOf("function getRawPoolScreeningRejectReason(");
  assert.ok(fnIdx > -1, "getRawPoolScreeningRejectReason function should exist");
  const fnSlice = src.slice(fnIdx, fnIdx + 1200);
  assert.ok(
    fnSlice.includes("rawCreatedAt"),
    "getRawPoolScreeningRejectReason should declare a 'rawCreatedAt' variable"
  );
});

// 3. Converts seconds to ms via '* 1000'
test("screening.js converts seconds to ms", () => {
  const fnIdx = src.indexOf("function getRawPoolScreeningRejectReason(");
  const fnSlice = src.slice(fnIdx, fnIdx + 1200);
  assert.ok(
    fnSlice.includes("* 1000"),
    "getRawPoolScreeningRejectReason should convert seconds to ms via '* 1000'"
  );
  // Also ensure conversion is gated by the > 1e12 detection
  assert.ok(
    fnSlice.includes("rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000"),
    "createdAt conversion should use ternary: rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000"
  );
});

// 4. token_age_hours uses same ms/seconds detection
test("screening.js token_age_hours uses same detection", () => {
  const ageIdx = src.indexOf("token_age_hours:");
  assert.ok(ageIdx > -1, "token_age_hours field should exist");
  const ageSlice = src.slice(ageIdx, ageIdx + 400);
  assert.ok(
    ageSlice.includes("> 1e12"),
    "token_age_hours calculation should use '> 1e12' detection for ms vs seconds"
  );
  assert.ok(
    ageSlice.includes("* 1000"),
    "token_age_hours calculation should convert seconds to ms via '* 1000'"
  );
});

// 5. createdAt fallback handles null
test("screening.js createdAt fallback handles null", () => {
  const fnIdx = src.indexOf("function getRawPoolScreeningRejectReason(");
  const fnSlice = src.slice(fnIdx, fnIdx + 1200);
  assert.ok(
    fnSlice.includes("rawCreatedAt != null"),
    "createdAt should guard against null using 'rawCreatedAt != null' check"
  );
  assert.ok(
    fnSlice.includes(": null"),
    "createdAt fallback should yield null when rawCreatedAt is null"
  );
});

// 6. minTokenAgeHours filter uses converted createdAt (not raw)
test("screening.js minTokenAgeHours filter uses converted createdAt", () => {
  const minAgeIdx = src.indexOf("s.minTokenAgeHours != null");
  assert.ok(minAgeIdx > -1, "minTokenAgeHours filter block should exist");
  const minAgeSlice = src.slice(minAgeIdx, minAgeIdx + 300);
  // The comparison must use the converted 'createdAt', not 'rawCreatedAt'
  assert.ok(
    minAgeSlice.includes("createdAt > maxCreatedAt"),
    "minTokenAgeHours filter should compare converted 'createdAt > maxCreatedAt'"
  );
  assert.ok(
    !minAgeSlice.includes("rawCreatedAt > maxCreatedAt"),
    "minTokenAgeHours filter must NOT use rawCreatedAt in the comparison"
  );
  // Sanity: the converted variable 'createdAt' must be defined before this block
  const convertedIdx = src.indexOf("rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000");
  assert.ok(
    convertedIdx > -1 && convertedIdx < minAgeIdx,
    "converted createdAt must be defined BEFORE the minTokenAgeHours filter block"
  );
});

// ─── minVolatility floor check tests ──────────────────────────────
console.log("\n── minVolatility floor check ──");

test("screening.js getRawPoolScreeningRejectReason checks minVolatility floor", () => {
  const fnIdx = src.indexOf("function getRawPoolScreeningRejectReason(");
  assert.ok(fnIdx > -1, "getRawPoolScreeningRejectReason function should exist");
  const fnSlice = src.slice(fnIdx, fnIdx + 3000);
  assert.ok(
    fnSlice.includes("s.minVolatility"),
    "getRawPoolScreeningRejectReason should check s.minVolatility"
  );
  assert.ok(
    fnSlice.includes("below minVolatility"),
    "getRawPoolScreeningRejectReason should return a reason mentioning 'below minVolatility'"
  );
});

test("screening.js eligible filter checks minVolatility floor", () => {
  const eligibleIdx = src.indexOf("const eligible = pools");
  assert.ok(eligibleIdx > -1, "eligible filter should exist");
  const eligibleSlice = src.slice(eligibleIdx, eligibleIdx + 3000);
  assert.ok(
    eligibleSlice.includes("cfgMinVolatility"),
    "eligible filter should check cfgMinVolatility"
  );
  assert.ok(
    eligibleSlice.includes("< min ${cfgMinVolatility} (dead pool)"),
    "eligible filter should preserve the numeric minimum-volatility rejection reason"
  );
});

test("screening.js minVolatility check is after isUsableVolatility", () => {
  const fnIdx = src.indexOf("function getRawPoolScreeningRejectReason(");
  const fnSlice = src.slice(fnIdx, fnIdx + 3000);
  const volUsableIdx = fnSlice.indexOf("isUsableVolatility(volatility)");
  const minVolIdx = fnSlice.indexOf("s.minVolatility");
  assert.ok(volUsableIdx > -1, "isUsableVolatility check should exist");
  assert.ok(minVolIdx > -1, "minVolatility check should exist");
  assert.ok(
    minVolIdx > volUsableIdx,
    "minVolatility floor check should come AFTER isUsableVolatility check"
  );
});

// ─── GMGN Stage2 cache tests ─────────────────────────────────────
console.log("\n── GMGN Stage2 cache tests ──");

const GMGN_PATH = path.join(ROOT, "tools", "gmgn.js");
const gmgnSrc = fs.readFileSync(GMGN_PATH, "utf8");

test("gmgn.js has _tokenInfoCache Map", () => {
  assert.ok(
    gmgnSrc.includes("_tokenInfoCache"),
    "gmgn.js should define _tokenInfoCache Map for Stage2 caching"
  );
  assert.ok(
    /_tokenInfoCache\s*=\s*new Map\(\)/.test(gmgnSrc),
    "_tokenInfoCache should be a new Map()"
  );
});

test("gmgn.js has TOKEN_INFO_CACHE_MS TTL constant", () => {
  assert.ok(
    gmgnSrc.includes("TOKEN_INFO_CACHE_MS"),
    "gmgn.js should define TOKEN_INFO_CACHE_MS cache TTL"
  );
  assert.ok(
    /TOKEN_INFO_CACHE_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/.test(gmgnSrc),
    "TOKEN_INFO_CACHE_MS should be 5 minutes (5 * 60 * 1000)"
  );
});

test("gmgn.js Stage2 checks cache before gmgnFetch", () => {
  const stage2Idx = gmgnSrc.indexOf("Stage 2: token info filter");
  assert.ok(stage2Idx > -1, "Stage2 block not found");
  const stage2Block = gmgnSrc.slice(stage2Idx, gmgnSrc.indexOf("// ── Stage 3:", stage2Idx));
  const cacheCheckIdx = stage2Block.indexOf("_tokenInfoCache.get(mint)");
  const fetchIdx = stage2Block.indexOf('gmgnFetch("/v1/token/info"');
  assert.ok(cacheCheckIdx > -1, "Stage2 should check cache before fetching");
  assert.ok(fetchIdx > -1, "Stage2 should still have gmgnFetch for cache miss");
  assert.ok(
    cacheCheckIdx < fetchIdx,
    "Cache check should come BEFORE gmgnFetch call"
  );
});

test("gmgn.js Stage2 caches both pass and fail results", () => {
  const stage2Idx = gmgnSrc.indexOf("Stage 2: token info filter");
  const stage2Block = gmgnSrc.slice(stage2Idx, gmgnSrc.indexOf("// ── Stage 3:", stage2Idx));
  assert.ok(
    stage2Block.includes("both pass and fail"),
    "Stage2 should cache both pass and fail results"
  );
});

test("gmgn.js Stage2 has cache size limit (200)", () => {
  const stage2Idx = gmgnSrc.indexOf("Stage 2: token info filter");
  const stage2Block = gmgnSrc.slice(stage2Idx, gmgnSrc.indexOf("// ── Stage 3:", stage2Idx));
  assert.ok(
    stage2Block.includes(">= 200"),
    "Stage2 cache should have size limit of 200 entries"
  );
  assert.ok(
    stage2Block.includes("keys().next().value"),
    "Stage2 cache should evict oldest entry on overflow"
  );
});

test("gmgn.js Stage2 evicts cache on error", () => {
  const stage2Idx = gmgnSrc.indexOf("Stage 2: token info filter");
  const stage2Block = gmgnSrc.slice(stage2Idx, gmgnSrc.indexOf("// ── Stage 3:", stage2Idx));
  assert.ok(
    stage2Block.includes("_tokenInfoCache.delete(mint)"),
    "Stage2 should evict cache entry on fetch error"
  );
});

// ─── PnL log suppression test ────────────────────────────────────
console.log("\n── PnL log suppression test ──");

const DLMM_PATH = path.join(ROOT, "tools", "dlmm.js");
const dlmmSrc = fs.readFileSync(DLMM_PATH, "utf8");

test("dlmm.js does not log 'No positions returned' for empty PnL API response", () => {
  const fetchFnIdx = dlmmSrc.indexOf("async function fetchDlmmPnlForPool(");
  assert.ok(fetchFnIdx > -1, "fetchDlmmPnlForPool function not found");
  const fetchFnBlock = dlmmSrc.slice(fetchFnIdx, fetchFnIdx + 800);
  assert.ok(
    !fetchFnBlock.includes("No positions returned"),
    "fetchDlmmPnlForPool should NOT log 'No positions returned' — suppress noise for empty API responses"
  );
});

// ─── Results ────────────────────────────────────────────────────
console.log("\n══════════════════════════════════════════════════");
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("══════════════════════════════════════════════════");

if (failures.length > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ❌ ${f.name}: ${f.error}`);
  }
  process.exit(1);
}
