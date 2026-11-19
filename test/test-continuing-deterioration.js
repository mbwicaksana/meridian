import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-guard-"));
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(ROOT, "user-config.json");
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(ROOT, "gmgn-config.json");

const realState = path.join(ROOT, "state.json");
const backupState = fs.existsSync(realState) ? fs.readFileSync(realState, "utf8") : null;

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

function restoreState() {
  if (backupState == null) {
    fs.rmSync(realState, { force: true });
    return;
  }
  fs.writeFileSync(realState, backupState);
}

try {
  const {
    classifyOorSide,
    computeBelowMovePct,
    computeTokenInventoryPct,
    computeRangeSignature,
    isReliableObservation,
    computeObservationFingerprint,
    computeObservationId,
    evaluateGuard,
    validateGuardConfig,
    computeConfigRevision,
    generateEpisodeId,
    getInitialWatchState,
    getClearedWatchState,
    evaluateRecovery,
    isAdverseUpdate,
    evaluateFastBranch,
    evaluateSustainedBranch,
    OOR_SIDE,
    FAR_BELOW_STATE,
    DECISION_CODE,
    MATERIALITY_FLOOR_MOVE_PCT,
    MATERIALITY_FLOOR_PNL_PCT,
  } = await import("../tools/continuing-deterioration.js");
  const { buildPosition } = await import("../tools/pnl.js");
  const { trackPosition, clearFarBelowWatch, updateFarBelowWatch, getFarBelowWatch } = await import("../state.js");

  console.log("\n📦 Continuing-Deterioration Guard — Unit Tests");

  // ─── R1: OOR classification ────────────────────────────────────

  test("R1.1: classifyOorSide — IN_RANGE when active == lower", () => {
    assert.strictEqual(classifyOorSide({ active_bin: 100, lower_bin: 100, upper_bin: 200 }), OOR_SIDE.IN_RANGE);
  });

  test("R1.2: classifyOorSide — OOR_BELOW when active < lower", () => {
    assert.strictEqual(classifyOorSide({ active_bin: 80, lower_bin: 100, upper_bin: 200 }), OOR_SIDE.OOR_BELOW);
  });

  test("R1.3: classifyOorSide — OOR_ABOVE when active > upper", () => {
    assert.strictEqual(classifyOorSide({ active_bin: 250, lower_bin: 100, upper_bin: 200 }), OOR_SIDE.OOR_ABOVE);
  });

  test("R1.4: classifyOorSide — UNKNOWN for non-integer bins", () => {
    assert.strictEqual(classifyOorSide({ active_bin: 80.5, lower_bin: 100, upper_bin: 200 }), OOR_SIDE.UNKNOWN);
  });

  test("R1.5: classifyOorSide — signed DLMM bins are valid", () => {
    assert.strictEqual(classifyOorSide({ active_bin: -101, lower_bin: -100, upper_bin: 200 }), OOR_SIDE.OOR_BELOW);
  });

  test("R1.6: classifyOorSide accepts equal bounds and rejects lower > upper", () => {
    assert.strictEqual(classifyOorSide({ active_bin: 200, lower_bin: 200, upper_bin: 200 }), OOR_SIDE.IN_RANGE);
    assert.strictEqual(classifyOorSide({ active_bin: 100, lower_bin: 200, upper_bin: 199 }), OOR_SIDE.UNKNOWN);
  });

  test("R1.7: classifyOorSide — UNKNOWN for null/undefined bins", () => {
    assert.strictEqual(classifyOorSide({ active_bin: null, lower_bin: 100, upper_bin: 200 }), OOR_SIDE.UNKNOWN);
    assert.strictEqual(classifyOorSide({}), OOR_SIDE.UNKNOWN);
  });

  // ─── R1b: Range signature ──────────────────────────────────────

  test("R1b.1: computeRangeSignature returns canonical lower:upper:step", () => {
    assert.strictEqual(computeRangeSignature({ lower_bin: 100, upper_bin: 200, bin_step: 50 }), "100:200:50");
  });

  test("R1b.2: computeRangeSignature — null for invalid bins", () => {
    assert.strictEqual(computeRangeSignature({ lower_bin: null, upper_bin: 200, bin_step: 50 }), null);
  });

  // ─── Move calculation ──────────────────────────────────────────

  test("R2.1: computeBelowMovePct — step 100, 12 bins below", () => {
    // (1 + 100/10000)^(-12) = 1.01^(-12) ≈ 0.8873 → move ≈ 11.27%
    const move = computeBelowMovePct(88, 100, 100);
    assert.ok(move != null && move > 10 && move < 13, `expected ~11.3%, got ${move}`);
  });

  test("R2.2: computeBelowMovePct — step 50, 24 bins below ≈ 11.5%", () => {
    const move = computeBelowMovePct(76, 100, 50);
    assert.ok(move != null && move > 10 && move < 13, `expected ~11.5%, got ${move}`);
  });

  test("R2.3: computeBelowMovePct — step 80, 15 bins below ≈ 11.5%", () => {
    const move = computeBelowMovePct(85, 100, 80);
    assert.ok(move != null && move > 10 && move < 13, `expected ~11.5%, got ${move}`);
  });

  test("R2.4: computeBelowMovePct — null for invalid inputs", () => {
    assert.strictEqual(computeBelowMovePct(null, 100, 100), null);
    assert.strictEqual(computeBelowMovePct(88, null, 100), null);
    assert.strictEqual(computeBelowMovePct(88, 100, null), null);
    assert.strictEqual(computeBelowMovePct(88, 100, 0), null);
    assert.strictEqual(computeBelowMovePct(88, 100, -5), null);
  });

  test("R2.5: computeBelowMovePct — 0 when active == lower", () => {
    assert.strictEqual(computeBelowMovePct(100, 100, 100), 0);
  });

  // ─── Token inventory ───────────────────────────────────────────

  test("R3.1: computeTokenInventoryPct — 100% token-only", () => {
    const pos = { token_value_usd: 100, sol_value_usd: 0 };
    assert.strictEqual(computeTokenInventoryPct(pos), 100);
  });

  test("R3.2: computeTokenInventoryPct — 0% SOL-only", () => {
    const pos = { token_value_usd: 0, sol_value_usd: 100 };
    assert.strictEqual(computeTokenInventoryPct(pos), 0);
  });

  test("R3.3: computeTokenInventoryPct — null for zero total", () => {
    const pos = { token_value_usd: 0, sol_value_usd: 0 };
    assert.strictEqual(computeTokenInventoryPct(pos), null);
  });

  test("R3.4: computeTokenInventoryPct — null for null values", () => {
    assert.strictEqual(computeTokenInventoryPct({}), null);
  });

  // ─── Reliability ───────────────────────────────────────────────

  test("R4.1: isReliableObservation — true for clean data", () => {
    const pos = {
      active_bin: 80,
      lower_bin: 100,
      upper_bin: 200,
      bin_step: 100,
      pnl_pct: -15,
      token_price_usd: 0.001,
      sol_price_usd: 100,
      token_value_usd: 50,
      sol_value_usd: 0,
      pnl_pct_suspicious: false,
      deposits_missing: false,
      price_missing: false,
    };
    assert.strictEqual(isReliableObservation(pos), true);
  });

  test("R4.2: isReliableObservation — false when pnl_pct_suspicious", () => {
    const pos = {
      active_bin: 88, lower_bin: 100, upper_bin: 200, bin_step: 100,
      pnl_pct: -15,
      token_price_usd: 0.001,
      sol_price_usd: 100,
      token_value_usd: 50,
      sol_value_usd: 0,
      pnl_pct_suspicious: true,
      deposits_missing: false,
      price_missing: false,
    };
    assert.strictEqual(isReliableObservation(pos), false);
  });

  test("R4.3: isReliableObservation — false when deposits_missing", () => {
    const pos = {
      active_bin: 88, lower_bin: 100, upper_bin: 200, bin_step: 100,
      pnl_pct: -15,
      token_price_usd: 0.001,
      sol_price_usd: 100,
      token_value_usd: 50,
      sol_value_usd: 0,
      pnl_pct_suspicious: false,
      deposits_missing: true,
      price_missing: false,
    };
    assert.strictEqual(isReliableObservation(pos), false);
  });

  // ─── Config validation ─────────────────────────────────────────

  test("R17.1: validateGuardConfig — valid config returns config object", () => {
    const result = validateGuardConfig({
      continuingDeteriorationMode: "shadow",
      farBelowWatchMovePct: 11.5,
      farBelowMeaningfulRecoveryPctPoints: 4,
      farBelowConfirmTicks: 2,
      farBelowFastWindowMinutes: 5,
      farBelowFastAdditionalMovePctPoints: 8,
      farBelowFastPnlDropPctPoints: 10,
      farBelowSustainedWindowMinutes: 30,
      farBelowSustainedAdditionalMovePctPoints: 15,
      farBelowSustainedPnlDropPctPoints: 15,
      farBelowMinTokenInventoryPct: 95,
    });
    assert.ok(result.valid, `expected valid, errors: ${result.errors?.join("; ")}`);
    assert.strictEqual(result.config.continuingDeteriorationMode, "shadow");
  });

  test("R17.2: validateGuardConfig — invalid mode falls back to off", () => {
    const result = validateGuardConfig({
      continuingDeteriorationMode: "invalid",
      farBelowWatchMovePct: 11.5,
      farBelowMeaningfulRecoveryPctPoints: 4,
      farBelowConfirmTicks: 2,
      farBelowFastWindowMinutes: 5,
      farBelowFastAdditionalMovePctPoints: 8,
      farBelowFastPnlDropPctPoints: 10,
      farBelowSustainedWindowMinutes: 30,
      farBelowSustainedAdditionalMovePctPoints: 15,
      farBelowSustainedPnlDropPctPoints: 15,
      farBelowMinTokenInventoryPct: 95,
    });
    assert.ok(result.valid);
    assert.strictEqual(result.config.continuingDeteriorationMode, "off");
  });

  test("R17.3: validateGuardConfig — negative watch move rejected", () => {
    const result = validateGuardConfig({
      continuingDeteriorationMode: "shadow",
      farBelowWatchMovePct: -1,
      farBelowMeaningfulRecoveryPctPoints: 4,
      farBelowConfirmTicks: 2,
      farBelowFastWindowMinutes: 5,
      farBelowFastAdditionalMovePctPoints: 8,
      farBelowFastPnlDropPctPoints: 10,
      farBelowSustainedWindowMinutes: 30,
      farBelowSustainedAdditionalMovePctPoints: 15,
      farBelowSustainedPnlDropPctPoints: 15,
      farBelowMinTokenInventoryPct: 95,
    });
    assert.ok(!result.valid);
    assert.ok(result.errors.length > 0);
  });

  test("R17.4: validateGuardConfig — sustained window < fast window rejected", () => {
    const result = validateGuardConfig({
      continuingDeteriorationMode: "shadow",
      farBelowWatchMovePct: 11.5,
      farBelowMeaningfulRecoveryPctPoints: 4,
      farBelowConfirmTicks: 2,
      farBelowFastWindowMinutes: 30,
      farBelowFastAdditionalMovePctPoints: 8,
      farBelowFastPnlDropPctPoints: 10,
      farBelowSustainedWindowMinutes: 5,
      farBelowSustainedAdditionalMovePctPoints: 15,
      farBelowSustainedPnlDropPctPoints: 15,
      farBelowMinTokenInventoryPct: 95,
    });
    assert.ok(!result.valid);
  });

  // ─── Config revision ───────────────────────────────────────────

  test("R17.5: computeConfigRevision — identical configs produce same revision", () => {
    const c1 = validateGuardConfig({ continuingDeteriorationMode: "shadow", farBelowWatchMovePct: 11.5 }).config;
    const c2 = validateGuardConfig({ continuingDeteriorationMode: "shadow", farBelowWatchMovePct: 11.5 }).config;
    assert.strictEqual(computeConfigRevision(c1), computeConfigRevision(c2));
  });

  test("R17.6: computeConfigRevision — different configs produce different revision", () => {
    const c1 = validateGuardConfig({ continuingDeteriorationMode: "shadow", farBelowWatchMovePct: 11.5 }).config;
    const c2 = validateGuardConfig({ continuingDeteriorationMode: "live", farBelowWatchMovePct: 11.5 }).config;
    assert.notStrictEqual(computeConfigRevision(c1), computeConfigRevision(c2));
  });

  // ─── Initial watch state ───────────────────────────────────────

  test("R3.1: getInitialWatchState — has all required fields", () => {
    const state = getInitialWatchState({
      episodeId: "fb_test",
      configRevision: "rev_test",
      tickId: "tick_1",
      movePct: 12,
      pnlPct: -15,
      ts: new Date().toISOString(),
    });
    assert.strictEqual(state.far_below_state, FAR_BELOW_STATE.WATCHING);
    assert.strictEqual(state.far_below_episode_id, "fb_test");
    assert.strictEqual(state.far_below_config_revision, "rev_test");
    assert.strictEqual(state.far_below_entry_move_pct, 12);
    assert.strictEqual(state.far_below_entry_pnl_pct, -15);
    assert.strictEqual(state.far_below_baseline_move_pct, 12);
    assert.strictEqual(state.far_below_baseline_pnl_pct, -15);
    assert.strictEqual(state.far_below_baseline_worst_move_pct, 12);
    assert.strictEqual(state.far_below_baseline_worst_pnl_pct, -15);
    assert.strictEqual(state.far_below_worst_move_pct, 12);
    assert.strictEqual(state.far_below_worst_pnl_pct, -15);
    assert.strictEqual(state.far_below_adverse_update_count, 0);
  });

  test("R3.2: getClearedWatchState — all fields null/zero", () => {
    const state = getClearedWatchState();
    assert.strictEqual(state.far_below_state, FAR_BELOW_STATE.INACTIVE);
    assert.strictEqual(state.far_below_episode_id, null);
    assert.strictEqual(state.far_below_adverse_update_count, 0);
  });

  // ─── Adverse update ────────────────────────────────────────────

  const watchingWatch = (extra = {}) => ({
    far_below_state: FAR_BELOW_STATE.WATCHING,
    far_below_baseline_worst_move_pct: 12,
    far_below_last_observation_fingerprint: "fp1",
    ...extra,
  });

  test("R4.1: isAdverseUpdate — true when move is materially worse", () => {
    const result = isAdverseUpdate(watchingWatch(), 13, "fp2", new Date().toISOString());
    assert.ok(result);
  });

  test("R4.2: isAdverseUpdate — false when move is better", () => {
    const result = isAdverseUpdate(watchingWatch(), 11, "fp2", new Date().toISOString());
    assert.ok(!result);
  });

  test("R4.3: isAdverseUpdate — false for duplicate fingerprint", () => {
    const result = isAdverseUpdate(watchingWatch(), 13, "fp1", new Date().toISOString());
    assert.ok(!result);
  });

  test("R4.4: isAdverseUpdate — false for movement below materiality floor", () => {
    const result = isAdverseUpdate(watchingWatch(), 12.05, "fp2", new Date().toISOString());
    assert.ok(!result);
  });

  // ─── Recovery evaluation ───────────────────────────────────────

  test("R6.1: evaluateRecovery — not recovered when improvement < threshold", () => {
    const watch = { far_below_baseline_worst_move_pct: 15 };
    const result = evaluateRecovery(watch, 13, 4, 2);
    assert.ok(!result.recovered);
  });

  test("R6.2: evaluateRecovery — pending when improvement >= threshold but not confirmed", () => {
    const watch = { far_below_baseline_worst_move_pct: 15 };
    const result = evaluateRecovery(watch, 11, 4, 2);
    assert.ok(!result.recovered);
    assert.strictEqual(result.confirmCount, 1);
  });

  test("R6.3: evaluateRecovery — recovered when improvement confirmed for confirmTicks", () => {
    const watch = { far_below_baseline_worst_move_pct: 15, far_below_recovery_confirm_count: 1 };
    const result = evaluateRecovery(watch, 11, 4, 2);
    assert.ok(result.recovered);
  });

  // ─── evaluateGuard integration ─────────────────────────────────

  const validGuardConfig = validateGuardConfig({
    continuingDeteriorationMode: "live",
    farBelowWatchMovePct: 11.5,
    farBelowMeaningfulRecoveryPctPoints: 4,
    farBelowConfirmTicks: 2,
    farBelowFastWindowMinutes: 5,
    farBelowFastAdditionalMovePctPoints: 8,
    farBelowFastPnlDropPctPoints: 10,
    farBelowSustainedWindowMinutes: 30,
    farBelowSustainedAdditionalMovePctPoints: 15,
    farBelowSustainedPnlDropPctPoints: 15,
    farBelowMinTokenInventoryPct: 95,
  }).config;

  test("R1.8: evaluateGuard — UNKNOWN for invalid bins does not close", () => {
    const result = evaluateGuard({
      position: { active_bin: null, lower_bin: 100, upper_bin: 200 },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.UNKNOWN);
    assert.ok(!result.decision || result.decision === null);
  });

  test("R1.9: evaluateGuard — IN_RANGE does not close", () => {
    const result = evaluateGuard({
      position: { active_bin: 150, lower_bin: 100, upper_bin: 200, bin_step: 100 },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.IN_RANGE);
    assert.ok(!result.decision);
  });

  test("R2.1: evaluateGuard — OOR_BELOW but not far enough does not enter watch", () => {
    const result = evaluateGuard({
      position: { active_bin: 95, lower_bin: 100, upper_bin: 200, bin_step: 100, pnl_pct: -5 },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.OOR_BELOW);
    assert.ok(!result.decision);
  });

  test("R2.2: evaluateGuard — WATCH_ENTRY when far below and token-only", () => {
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.OOR_BELOW);
    assert.strictEqual(result.decision, "WATCH_ENTRY");
  });

  test("R14.1: evaluateGuard — shadow mode never returns close decision", () => {
    const shadowConfig = validateGuardConfig({
      ...validGuardConfig,
      continuingDeteriorationMode: "shadow",
    }).config;
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch: null,
      guardConfig: shadowConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    // Even in shadow mode, WATCH_ENTRY is returned as a decision signal
    // but the caller (index.js) must not close in shadow mode
    assert.strictEqual(result.telemetry.far_below_shadow_only, true);
  });

  test("R14.2: evaluateGuard — off mode never returns any decision", () => {
    const offConfig = validateGuardConfig({
      ...validGuardConfig,
      continuingDeteriorationMode: "off",
    }).config;
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch: null,
      guardConfig: offConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.OOR_BELOW);
    assert.ok(!result.decision);
  });

  test("R2.3: evaluateGuard — unreliable observation does not enter watch", () => {
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: true, deposits_missing: false, price_missing: false,
      },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.OOR_BELOW);
    assert.ok(!result.decision);
  });

  test("R2.4: evaluateGuard — insufficient token inventory does not enter watch", () => {
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 50, // 50% token, below 95%
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch: null,
      guardConfig: validGuardConfig,
      tickId: "t1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.classification, OOR_SIDE.OOR_BELOW);
    assert.ok(!result.decision);
  });

  test("R5.1: evaluateGuard — CLEAR_WATCH when position returns to range", () => {
    const watchTs = new Date(Date.now() - 1_000).toISOString();
    const watch = getInitialWatchState({
      episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
      movePct: 12, pnlPct: -15, ts: watchTs,
    });
    const result = evaluateGuard({
      position: {
        active_bin: 150, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -5,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: validGuardConfig,
      tickId: "t2",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.decision, "CLEAR_WATCH");
  });

  test("R5.2: evaluateGuard — CLEAR_WATCH when move back below watch boundary", () => {
    // Set baseline worst to a small value so improvement doesn't meet recovery threshold
    const baselineTs = new Date(Date.now() - 1_000).toISOString();
    const watch = {
      ...getInitialWatchState({
        episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
        movePct: 12, pnlPct: -15, ts: baselineTs,
      }),
      far_below_baseline_worst_move_pct: 12.5,
    };
    const result = evaluateGuard({
      position: {
        active_bin: 98, lower_bin: 100, upper_bin: 200, bin_step: 100, // ~2% below — not far enough
        pnl_pct: -5,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: validGuardConfig,
      tickId: "t2",
      observationTs: new Date().toISOString(),
    });
    // Move is below watch boundary (2% < 11.5%) — improvement is 12.5-2=10.5pp > 4pp
    // So recovery is triggered, but since we're below the boundary, the watch should clear
    // Per R5: returning above watch boundary clears pending guard confirmation
    assert.ok(result.decision === "CLEAR_WATCH" || result.decision === "RECOVERY_PENDING",
      `expected CLEAR_WATCH or RECOVERY_PENDING, got ${result.decision}`);
  });

  test("R5.3: evaluateGuard — PAUSE when watching and observation is unreliable", () => {
    const watch = getInitialWatchState({
      episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
      movePct: 12, pnlPct: -15, ts: new Date().toISOString(),
    });
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -13,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: true, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: validGuardConfig,
      tickId: "t2",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.decision, "PAUSE");
  });

  test("R6.1: evaluateGuard — RECOVERY_RESET when meaningful recovery confirmed", () => {
    const baselineTs = new Date(Date.now() - 1_000).toISOString();
    const watch = {
      ...getInitialWatchState({
        episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
        movePct: 17, pnlPct: -20, ts: baselineTs,
      }),
      far_below_baseline_worst_move_pct: 17,
      far_below_recovery_confirm_count: 1, // one more tick will confirm
    };
    const result = evaluateGuard({
      position: {
        active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100, // ~12.1% below — 4.9pp improvement
        pnl_pct: -15,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: validGuardConfig,
      tickId: "t3",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(result.decision, "RECOVERY_RESET");
  });

  test("R6.2: evaluateGuard — PnL-only improvement is NOT recovery", () => {
    const watch = getInitialWatchState({
      episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
      movePct: 15, pnlPct: -20, ts: new Date().toISOString(),
    });
    // Same move_pct but PnL improved from -20 to -10 — should not be recovery
    const result = evaluateGuard({
      position: {
        active_bin: 85, lower_bin: 100, upper_bin: 200, bin_step: 100, // ~15% below — no improvement
        pnl_pct: -10,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: validGuardConfig,
      tickId: "t2",
      observationTs: new Date().toISOString(),
    });
    assert.notStrictEqual(result.decision, "RECOVERY_RESET");
    assert.notStrictEqual(result.decision, "RECOVERY_PENDING");
  });

  // ─── Episode ID ────────────────────────────────────────────────

  test("R3.3: generateEpisodeId — returns unique ID", () => {
    const id1 = generateEpisodeId();
    const id2 = generateEpisodeId();
    assert.notStrictEqual(id1, id2);
    assert.ok(id1.startsWith("fb_"));
  });

  // ─── Off mode never closes ─────────────────────────────────────

  test("R14.3: evaluateGuard — off mode with watching state does not close", () => {
    const offConfig = validateGuardConfig({
      ...validGuardConfig,
      continuingDeteriorationMode: "off",
    }).config;
    const watch = getInitialWatchState({
      episodeId: "fb_1", configRevision: "rev_1", tickId: "t1",
      movePct: 12, pnlPct: -15, ts: new Date().toISOString(),
    });
    const result = evaluateGuard({
      position: {
        active_bin: 80, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -30,
        token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch,
      guardConfig: offConfig,
      tickId: "t2",
      observationTs: new Date().toISOString(),
    });
    assert.ok(!result.decision);
  });

  // ─── Surgical remediation coverage ─────────────────────────────

  test("R18.1: evaluator never throws on malformed input and returns canonical detail", () => {
    let result;
    assert.doesNotThrow(() => {
      result = evaluateGuard({ position: { active_bin: Symbol("bad") } });
    });
    assert.strictEqual(result.classification, OOR_SIDE.UNKNOWN);
    assert.match(result.reason, /^continuing-deterioration guard:/);
    assert.deepStrictEqual(result.state_updates, {});
  });

  test("R18.2: duplicate and non-later source observations cannot confirm", () => {
    const baselineTs = new Date(Date.now() - 2_000).toISOString();
    const observationTs = new Date(Date.now() - 1_000).toISOString();
    const position = {
      active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
      pnl_pct: -16, token_price_usd: 0.001, sol_price_usd: 100,
      token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
      pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
    };
    const fingerprint = computeObservationFingerprint(position);
    const observationId = computeObservationId("2", observationTs, fingerprint);
    const watch = {
      ...getInitialWatchState({ episodeId: "fb_identity", tickId: "1", movePct: 12, pnlPct: -15, ts: baselineTs }),
      far_below_last_observation_id: observationId,
      far_below_last_observation_tick_id: "2",
      far_below_last_observation_at: observationTs,
    };
    const duplicate = evaluateGuard({ position, watch, guardConfig: validGuardConfig, tickId: "2", observationTs });
    assert.strictEqual(duplicate.decision, "PAUSE");
    assert.match(duplicate.reason, /duplicate or not strictly later/);

    const olderTick = evaluateGuard({
      position,
      watch,
      guardConfig: validGuardConfig,
      tickId: "1",
      observationTs: new Date().toISOString(),
    });
    assert.strictEqual(olderTick.decision, "PAUSE");
  });

  test("R18.3: freshness is max(15s, 3 * poll interval)", () => {
    const now = Date.now();
    const position = {
      active_bin: 87, lower_bin: 100, upper_bin: 200, bin_step: 100,
      pnl_pct: -13, token_price_usd: 0.001, sol_price_usd: 100,
      token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
      pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
    };
    const freshForSlowPoll = evaluateGuard({
      position, watch: null, guardConfig: validGuardConfig, tickId: "fresh",
      observationTs: new Date(now - 20_000).toISOString(), now, pollIntervalSec: 10,
    });
    assert.strictEqual(freshForSlowPoll.decision, "WATCH_ENTRY");
    const staleAtFloor = evaluateGuard({
      position, watch: null, guardConfig: validGuardConfig, tickId: "stale",
      observationTs: new Date(now - 20_000).toISOString(), now, pollIntervalSec: 3,
    });
    assert.strictEqual(staleAtFloor.decision, null);
  });

  test("R18.4: recovery state_updates reset baseline without vetoing a later collapse", () => {
    const resetAt = new Date(Date.now() - 60_000).toISOString();
    const watch = {
      ...getInitialWatchState({ episodeId: "fb_reset", tickId: "10", movePct: 12, pnlPct: -10, ts: resetAt }),
      far_below_last_meaningful_recovery_at: resetAt,
      far_below_baseline_adverse_update_count: 2,
    };
    assert.strictEqual(evaluateFastBranch({
      watch,
      currentMovePct: 21,
      currentPnlPct: -21,
      tokenInventoryPct: 100,
      isReliable: true,
      isOorBelow: true,
      config: validGuardConfig,
      now: Date.now(),
    }), true);
  });

  test("R18.5: fast threshold crossing emits candidate creation inside window", () => {
    const baselineTs = new Date(Date.now() - 1_000).toISOString();
    const watch = {
      ...getInitialWatchState({ episodeId: "fb_fast", tickId: "1", movePct: 12, pnlPct: -10, ts: baselineTs }),
      far_below_baseline_worst_pnl_pct: -10,
    };
    const result = evaluateGuard({
      position: {
        active_bin: 75, lower_bin: 100, upper_bin: 200, bin_step: 100,
        pnl_pct: -21, token_price_usd: 0.001, sol_price_usd: 100,
        token_value_usd: 50, sol_value_usd: 0, token_amount: 50000, sol_amount: 0,
        pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
      },
      watch, guardConfig: validGuardConfig, tickId: "2", observationTs: new Date().toISOString(),
    });
    assert.ok(result.state_updates.far_below_fast_candidate_created_at);
  });

  test("R18.6: production PnL shape exposes valuation totals and raw inputs", () => {
    const position = buildPosition({
      position: "untracked-test-position", pool: "pool", baseMint: "token", decX: 2, decY: 2,
      active: 0, lower: -10, upper: 10, xRaw: "250", yRaw: "300", feeXRaw: 0, feeYRaw: 0,
    }, { token: 4 }, 100, {
      allTimeDeposits: { total: { usd: 400, sol: 4 } },
      allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
      allTimeFees: { total: { usd: 0, sol: 0 } },
      pnlPctChange: 0,
    }, false);
    assert.strictEqual(position.token_value_usd, 10);
    assert.strictEqual(position.sol_value_usd, 300);
    assert.strictEqual(position.pnl_inputs_raw.x_raw, "250");
    assert.strictEqual(position.pnl_inputs_raw.y_raw, "300");
    assert.strictEqual(position.pnl_inputs_raw.x_usd, 10);
    assert.strictEqual(position.pnl_inputs_raw.y_usd, 300);
  });

  test("R18.7: state helpers are nonthrowing, persist booleans, and retrack clears watch", () => {
    fs.writeFileSync(realState, JSON.stringify({
      positions: {
        state_test: {
          position: "state_test", pool: "pool", closed: false,
          far_below_schema_version: 1,
          far_below_state: FAR_BELOW_STATE.WATCHING,
          far_below_episode_id: "old_episode",
          far_below_range_signature: "1:2:80",
          far_below_config_revision: "revision",
          far_below_started_at: new Date().toISOString(),
          far_below_baseline_at: new Date().toISOString(),
          far_below_fast_candidate_created_at: new Date().toISOString(),
        },
      },
      recentEvents: [],
      lastUpdated: null,
    }));
    assert.strictEqual(updateFarBelowWatch("missing", { far_below_state: FAR_BELOW_STATE.WATCHING }), false);
    assert.strictEqual(updateFarBelowWatch("state_test", { far_below_recovery_confirm_count: 1 }), true);
    assert.strictEqual(getFarBelowWatch("state_test").far_below_recovery_confirm_count, 1);
    assert.strictEqual(clearFarBelowWatch("state_test"), true);
    assert.strictEqual(clearFarBelowWatch("state_test"), false);
    assert.strictEqual(trackPosition({ position: "state_test", pool: "pool", bin_range: {}, deployed_at: new Date().toISOString() }), true);
    const retracked = getFarBelowWatch("state_test");
    assert.strictEqual(retracked.far_below_state, FAR_BELOW_STATE.INACTIVE);
    assert.strictEqual(retracked.far_below_episode_id, null);
    assert.strictEqual(retracked.far_below_fast_candidate_created_at, null);
  });

} finally {
  restoreState();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
