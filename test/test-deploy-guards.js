import assert from "node:assert";
import {
  evaluateDownsideCoverageCapGuard,
  formatDeployCooldownError,
  getRealizedRangeCoveragePct,
  resolveDeployRangeSource,
} from "../tools/dlmm.js";

function test(name, fn) {
  try {
    fn();
    console.log(`✅ ${name}`);
  } catch (error) {
    console.error(`❌ ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

function makePriceFn(stepPrices) {
  return (binId) => ({
    toString() {
      if (!(binId in stepPrices)) throw new Error(`missing bin ${binId}`);
      return String(stepPrices[binId]);
    },
  });
}

test("resolveDeployRangeSource returns the exact reviewed contract values", () => {
  assert.strictEqual(resolveDeployRangeSource({}), "auto");
  assert.strictEqual(resolveDeployRangeSource({ downside_pct: 25 }), "explicit_percent");
  assert.strictEqual(resolveDeployRangeSource({ bins_below: 44 }), "explicit_bins");
  assert.strictEqual(resolveDeployRangeSource({ _range_source: " auto " }), "auto");
  assert.strictEqual(resolveDeployRangeSource({ _range_source: "explicit_percent" }), "explicit_percent");
  assert.strictEqual(resolveDeployRangeSource({ _range_source: "explicit_bins" }), "explicit_bins");
});

test("explicit bins intent survives volatility auto-bins overwrite", () => {
  const sourceIntent = resolveDeployRangeSource({ bins_below: 50 });
  assert.strictEqual(sourceIntent, "explicit_bins");
});

test("executor-style source freeze keeps auto requests auto before later bins mutation", () => {
  const args = { amount_y: 1, pool_address: "pool", volatility: 3 };
  const sourceIntent = resolveDeployRangeSource(args);
  args._range_source = sourceIntent;
  args.bins_below = 44;

  assert.strictEqual(sourceIntent, "auto");
  assert.strictEqual(args._range_source, "auto");
  assert.strictEqual(args.bins_below, 44);
});

test("explicit over-cap downside intent is rejected with the operator-facing contract text", () => {
  const result = evaluateDownsideCoverageCapGuard({
    sourceIntent: "explicit_percent",
    configuredMaxDownsideCoveragePct: 20,
    isBidAskSingleSideSol: true,
    downsideCoveragePct: 31,
    activeBinsBelow: 31,
    minSafeBinsBelow: 35,
    activePrice: 10,
    getPriceOfBinByBinId: makePriceFn({ 69: 10 }),
    activeBinId: 100,
    actualBinStep: 100,
    maxPrice: 10,
  });

  assert.deepStrictEqual(result, {
    shouldEnforceCoverageCap: true,
    explicitDownsideIntent: true,
    explicitBinsIntent: false,
    isAutoDerivedRange: false,
    action: "reject",
    reason: "downside_pct 31 exceeds maxDownsideCoveragePct 20. Explicit downside intent over cap is rejected.",
  });
});

test("auto-derived ranges clamp and emit the reviewed observability payload shape", () => {
  const result = evaluateDownsideCoverageCapGuard({
    sourceIntent: "auto",
    configuredMaxDownsideCoveragePct: 20,
    isBidAskSingleSideSol: true,
    downsideCoveragePct: 30,
    activeBinsBelow: 30,
    minSafeBinsBelow: 20,
    activePrice: 10,
    getPriceOfBinByBinId: makePriceFn({
      70: 8.5,
      71: 8.6,
      72: 8.7,
      73: 8.8,
      74: 8.9,
      75: 9,
      76: 9.1,
      77: 9.2,
      78: 9.3,
      79: 9.4,
      80: 9.5,
      81: 9.6,
      82: 9.7,
      83: 9.8,
      84: 9.9,
      85: 10,
    }),
    activeBinId: 100,
    actualBinStep: 100,
    maxPrice: 10,
  });

  assert.strictEqual(result.action, "clamp");
  assert.deepStrictEqual(result.logPayload, {
    source_intent: "auto",
    configured_cap_pct: 20,
    original_bins_below: 30,
    clamped_bins_below: 30,
    original_coverage_pct: 30,
    final_coverage_pct: 15,
  });
  assert.strictEqual(result.finalBinsBelow, 30);
  assert.strictEqual(result.finalCoveragePct, 15);
});

test("null cap stays backward compatible and returns an allow decision without clamp payload", () => {
  const result = evaluateDownsideCoverageCapGuard({
    sourceIntent: resolveDeployRangeSource({}),
    configuredMaxDownsideCoveragePct: null,
    isBidAskSingleSideSol: true,
    downsideCoveragePct: 25,
    activeBinsBelow: 25,
    minSafeBinsBelow: 35,
    activePrice: 10,
    getPriceOfBinByBinId: makePriceFn({ 75: 7.5 }),
    activeBinId: 100,
    actualBinStep: 100,
    maxPrice: 10,
  });

  assert.deepStrictEqual(result, {
    shouldEnforceCoverageCap: false,
    explicitDownsideIntent: false,
    explicitBinsIntent: false,
    isAutoDerivedRange: true,
    action: "allow",
    logPayload: null,
    finalBinsBelow: 25,
    finalCoveragePct: 25,
  });
});

test("exact-equality downside coverage passes through the guard", () => {
  const result = evaluateDownsideCoverageCapGuard({
    sourceIntent: "explicit_bins",
    configuredMaxDownsideCoveragePct: 20,
    isBidAskSingleSideSol: true,
    downsideCoveragePct: 20,
    activeBinsBelow: 20,
    minSafeBinsBelow: 35,
    activePrice: 10,
    getPriceOfBinByBinId: makePriceFn({ 80: 8 }),
    activeBinId: 100,
    actualBinStep: 100,
    maxPrice: 10,
  });

  assert.strictEqual(result.action, "allow");
  assert.strictEqual(result.finalCoveragePct, 20);
});

test("auto clamp rejects when the range would need to drop below MIN_SAFE_BINS_BELOW", () => {
  const result = evaluateDownsideCoverageCapGuard({
    sourceIntent: "auto",
    configuredMaxDownsideCoveragePct: 1,
    isBidAskSingleSideSol: true,
    downsideCoveragePct: 50,
    activeBinsBelow: 36,
    minSafeBinsBelow: 35,
    activePrice: 10,
    getPriceOfBinByBinId: makePriceFn({
      64: 6.4,
      65: 6.5,
      66: 6.6,
      67: 6.7,
      68: 6.8,
      69: 6.9,
      70: 7,
      71: 7.1,
      72: 7.2,
      73: 7.3,
      74: 7.4,
      75: 7.5,
      76: 7.6,
      77: 7.7,
      78: 7.8,
      79: 7.9,
      80: 8,
      81: 8.1,
      82: 8.2,
      83: 8.3,
      84: 8.4,
      85: 8.5,
      86: 8.6,
      87: 8.7,
      88: 8.8,
      89: 8.9,
      90: 9,
      91: 9.1,
      92: 9.2,
      93: 9.3,
      94: 9.4,
      95: 9.5,
      96: 9.6,
      97: 9.7,
      98: 9.8,
      99: 9.9,
      100: 10,
    }),
    activeBinId: 100,
    actualBinStep: 100,
    maxPrice: 10,
  });

  assert.strictEqual(result.action, "reject");
  assert.strictEqual(
    result.reason,
    "Final downside coverage 35 exceeds maxDownsideCoveragePct 1.",
  );
});

test("realized coverage math still derives final coverage from final prices", () => {
  const result = getRealizedRangeCoveragePct({
    activePrice: 10,
    minPrice: 7.5,
    maxPrice: 10,
  });

  assert.deepStrictEqual(result, {
    downsideCoveragePct: 25,
    upsideCoveragePct: 0,
    totalWidthPct: 33.33333333333333,
  });
});

test("deploy cooldown formatter keeps persisted reason text intact for token cooldowns", () => {
  const result = formatDeployCooldownError({
    scope: "token",
    cooldownUntil: "2026-05-29T09:00:00.000Z",
    cooldownReason: "Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)",
    cooldownReasonDetails: { classification: "LOW_YIELD" },
  });

  assert.strictEqual(
    result,
    "Token cooldown active until 2026-05-29T09:00:00.000Z: Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)",
  );
});

if (process.exitCode) process.exit(process.exitCode);
