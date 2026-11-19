import assert from "node:assert";
import {
  ACTIVE_POSITION_TIER_MAX_POSITIONS,
  REMAINING_SLOTS_MAX_POSITIONS,
  REMAINING_SLOTS_MIN_POSITIONS,
  isValidDeploySizingMode,
  resolveDeploySizing,
} from "../deploy-sizing.js";

const walletAddress = "Wallet1111111111111111111111111111111111111";
const now = new Date().toISOString();
const balance = {
  wallet: walletAddress,
  sol: 4,
  sol_price: 80,
  total_usd: 328,
  tokens: [
    { symbol: "SOL", balance: 4, usd: 320 },
    { symbol: "USDC", balance: 8, usd: 8 },
  ],
};
const position = {
  position: "Position111",
  pool: "Pool111",
  base_mint: "Mint111",
  total_value_true_usd: 70,
  unclaimed_fees_true_usd: 2,
  valuation_complete: true,
};
const scan = {
  wallet: walletAddress,
  complete: true,
  partial: false,
  scan_complete: true,
  source_observed_at: now,
  total_positions: 1,
  positions: [position],
};
const sizingConfig = {
  activePositionTierSizingEnabled: true,
  maxPositions: ACTIVE_POSITION_TIER_MAX_POSITIONS,
  maxDeployAmount: 10,
  fallbackMaxDeployAmount: 0.7,
  deployAmountSol: 0.5,
  gasReserve: 0.1,
  positionSizePct: 1,
};
const remainingSlotsConfig = {
  ...sizingConfig,
  activePositionTierSizingEnabled: false,
  maxPositions: 4,
};
const threePositionConfig = {
  ...remainingSlotsConfig,
  maxPositions: 3,
};
const twoPositionConfig = {
  ...remainingSlotsConfig,
  maxPositions: 2,
};

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}\n  ${error.message}`);
    process.exitCode = 1;
  }
}

function positions(count, reservedSlots = 0) {
  return Array.from({ length: count }, (_, index) => ({
    ...position,
    position: index >= count - reservedSlots ? `reserved:${index}` : `Position${index}`,
    pool: index >= count - reservedSlots ? `reserved:${index}` : `Pool${index}`,
    base_mint: index >= count - reservedSlots ? `reserved:${index}` : `Mint${index}`,
    _live_deploy_reservation: index >= count - reservedSlots,
  }));
}

function resolve(sol, activePositions, config = sizingConfig, walletOverrides = {}, reservedSlots = 0) {
  const currentPositions = positions(activePositions, reservedSlots);
  return resolveDeploySizing({
    ...balance,
    ...walletOverrides,
    sol,
  }, {
    ...scan,
    total_positions: activePositions,
    positions: currentPositions,
  }, config, now);
}

test("active counts zero through three use the bootstrap-quarter tier", () => {
  for (let active = 0; active <= 3; active++) {
    const result = resolve(4, active);
    assert.equal(result.status, "active_position_tier_allocation", `active=${active}`);
    assert.equal(result.active_positions, active, `active=${active}`);
    assert.equal(result.allocation_tier, "bootstrap_quarter", `active=${active}`);
    assert.equal(result.allocation_divisor, 4, `active=${active}`);
    assert.equal(result.raw_amount_sol, 0.975, `active=${active}`);
    assert.equal(result.amount_sol, 0.97, `active=${active}`);
  }
});

test("active counts four through seven use the retained-capital tier", () => {
  for (let active = 4; active <= 7; active++) {
    const result = resolve(4, active);
    assert.equal(result.status, "active_position_tier_allocation", `active=${active}`);
    assert.equal(result.active_positions, active, `active=${active}`);
    assert.equal(result.allocation_tier, "retained_capital", `active=${active}`);
    assert.equal(result.allocation_divisor, 1, `active=${active}`);
    assert.equal(result.raw_amount_sol, 3.9, `active=${active}`);
    assert.equal(result.amount_sol, 3.9, `active=${active}`);
  }
});

test("eight active positions block further deployment", () => {
  const result = resolve(4, 8);
  assert.equal(result.status, "blocked");
  assert.equal(result.active_positions, 8);
  assert.equal(result.block_code, "max_positions_reached");
  assert.equal(result.allocation_tier, null);
});

test("legacy mode divides by the exact remaining slots", () => {
  const expected = [
    { divisor: 4, amount: 0.97 },
    { divisor: 3, amount: 1.3 },
    { divisor: 2, amount: 1.95 },
    { divisor: 1, amount: 3.9 },
  ];
  for (let active = 0; active < expected.length; active++) {
    const result = resolve(4, active, remainingSlotsConfig);
    assert.equal(result.status, "remaining_slots_allocation", `active=${active}`);
    assert.equal(result.allocation_tier, "remaining_slots", `active=${active}`);
    assert.equal(result.allocation_divisor, expected[active].divisor, `active=${active}`);
    assert.equal(result.amount_sol, expected[active].amount, `active=${active}`);
  }
});

test("three-position mode divides by 3, 2, then 1", () => {
  const expected = [
    { divisor: 3, amount: 1.3 },
    { divisor: 2, amount: 1.95 },
    { divisor: 1, amount: 3.9 },
  ];
  for (let active = 0; active < expected.length; active++) {
    const result = resolve(4, active, threePositionConfig);
    assert.equal(result.status, "remaining_slots_allocation", `active=${active}`);
    assert.equal(result.allocation_divisor, expected[active].divisor, `active=${active}`);
    assert.equal(result.amount_sol, expected[active].amount, `active=${active}`);
  }
});

test("three-position mode blocks the fourth position", () => {
  const result = resolve(4, 3, threePositionConfig);
  assert.equal(result.status, "blocked");
  assert.equal(result.block_code, "max_positions_reached");
});

test("two-position mode divides by 2, then 1", () => {
  const expected = [
    { divisor: 2, amount: 1.95 },
    { divisor: 1, amount: 3.9 },
  ];
  for (let active = 0; active < expected.length; active++) {
    const result = resolve(4, active, twoPositionConfig);
    assert.equal(result.status, "remaining_slots_allocation", `active=${active}`);
    assert.equal(result.allocation_divisor, expected[active].divisor, `active=${active}`);
    assert.equal(result.amount_sol, expected[active].amount, `active=${active}`);
  }
});

test("two-position mode blocks the third position", () => {
  const result = resolve(4, 2, twoPositionConfig);
  assert.equal(result.status, "blocked");
  assert.equal(result.block_code, "max_positions_reached");
});

test("sizing mode validator accepts only approved pairs", () => {
  assert.equal(isValidDeploySizingMode(false, 2), true);
  assert.equal(isValidDeploySizingMode(false, 3), true);
  assert.equal(isValidDeploySizingMode(false, 4), true);
  assert.equal(isValidDeploySizingMode(true, 8), true);
  assert.equal(isValidDeploySizingMode(false, 1), true);
  assert.equal(isValidDeploySizingMode(false, 5), true);
  for (const [enabled, max] of [[false, 0], [false, -1], [true, 2], [true, 3], [true, 4], [true, 7], [null, 4], [false, 3.5]]) {
    assert.equal(isValidDeploySizingMode(enabled, max), false, `${enabled}/${max}`);
  }
});

test("legacy mode blocks the fifth position", () => {
  const result = resolve(4, 4, remainingSlotsConfig);
  assert.equal(result.status, "blocked");
  assert.equal(result.block_code, "max_positions_reached");
});

test("zero active positions with ten SOL authorize 2.47 SOL", () => {
  const result = resolve(10, 0);
  assert.equal(result.deployable_free_sol, 9.9);
  assert.equal(result.raw_amount_sol, 2.475);
  assert.equal(result.canonical_amount_sol, 2.47);
});

test("tier boundary switches from divisor four at three to divisor one at four", () => {
  const before = resolve(4, 3);
  const after = resolve(4, 4);
  assert.equal(before.allocation_divisor, 4);
  assert.equal(before.amount_sol, 0.97);
  assert.equal(after.allocation_divisor, 1);
  assert.equal(after.amount_sol, 3.9);
});

test("closing from five active positions to three returns to divisor four", () => {
  const five = resolve(4, 5);
  const three = resolve(4, 3);
  assert.equal(five.allocation_tier, "retained_capital");
  assert.equal(five.amount_sol, 3.9);
  assert.equal(three.allocation_tier, "bootstrap_quarter");
  assert.equal(three.amount_sol, 0.97);
});

test("live reserved slot participates in tier selection and telemetry", () => {
  const result = resolve(4, 4, sizingConfig, {}, 1);
  assert.equal(result.open_positions, 4);
  assert.equal(result.active_positions, 4);
  assert.equal(result.reserved_position_slots, 1);
  assert.equal(result.allocation_tier, "retained_capital");
  assert.equal(result.allocation_divisor, 1);
});

test("multiple live reserved slots participate in tier selection", () => {
  const result = resolve(3, 4, sizingConfig, {}, 2);
  assert.equal(result.active_positions, 4);
  assert.equal(result.reserved_position_slots, 2);
  assert.equal(result.allocation_tier, "retained_capital");
  assert.equal(result.allocation_divisor, 1);
  assert.equal(result.deployable_free_sol, 2.9);
  assert.equal(result.amount_sol, 2.9);
});

test("reserve is subtracted once before tier division", () => {
  const bootstrap = resolve(4, 3, { ...sizingConfig, gasReserve: 0.13 });
  const retained = resolve(4, 4, { ...sizingConfig, gasReserve: 0.13 });
  assert.equal(bootstrap.raw_amount_sol, (4 - 0.13) / 4);
  assert.equal(bootstrap.amount_sol, 0.96);
  assert.equal(retained.raw_amount_sol, 4 - 0.13);
  assert.equal(retained.amount_sol, 3.87);
});

test("flooring never rounds canonical amount upward", () => {
  for (const active of [0, 4]) {
    const result = resolve(10, active);
    assert.equal(result.amount_sol, Math.floor(result.raw_amount_sol * 100) / 100);
    assert.ok(result.amount_sol <= result.raw_amount_sol);
  }
});

test("max deploy amount caps both allocation tiers", () => {
  const config = { ...sizingConfig, maxDeployAmount: 2 };
  assert.equal(resolve(50, 0, config).amount_sol, 2);
  assert.equal(resolve(50, 4, config).amount_sol, 2);
});

test("canonical amount below minimum blocks in both tiers", () => {
  for (const [sol, active] of [[2.09, 0], [0.59, 4]]) {
    const result = resolve(sol, active);
    assert.equal(result.status, "blocked", `active=${active}`);
    assert.equal(result.amount_sol, null, `active=${active}`);
    assert.equal(result.block_code, "canonical_amount_below_minimum", `active=${active}`);
  }
});

test("both tiers authorize canonical amount exactly at minimum", () => {
  assert.equal(resolve(2.1, 0).amount_sol, 0.5);
  assert.equal(resolve(0.6, 4).amount_sol, 0.5);
});

test("portfolio valuation is not sizing authority", () => {
  const result = resolve(4, 3, sizingConfig, {
    sol_price: null,
    total_usd: null,
    tokens: null,
  });
  assert.equal(result.status, "active_position_tier_allocation");
  assert.equal(result.amount_sol, 0.97);
  assert.equal("portfolio_sol_equivalent" in result, false);
});

test("incomplete position valuation does not change free-SOL sizing", () => {
  const result = resolveDeploySizing(balance, {
    ...scan,
    positions: [{ ...position, valuation_complete: false }],
  }, sizingConfig, now);
  assert.equal(result.status, "active_position_tier_allocation");
  assert.equal(result.amount_sol, 0.97);
});

test("identity scan failures remain fail closed", () => {
  const cases = [
    [{ ...scan, complete: false }, "position_scan_incomplete"],
    [{ ...scan, source_observed_at: "2020-01-01T00:00:00.000Z" }, "position_scan_incomplete"],
    [{ ...scan, wallet: "OtherWallet" }, "position_scan_wallet_mismatch"],
    [{ ...scan, total_positions: 2, positions: [position, { ...position }] }, "position_identity_invalid"],
    [{ ...scan, positions: [{ ...position, base_mint: null }] }, "position_identity_invalid"],
  ];
  for (const [badScan, code] of cases) {
    const result = resolveDeploySizing(balance, badScan, sizingConfig, now);
    assert.equal(result.status, "blocked");
    assert.equal(result.block_code, code);
  }
});

test("config-driven capacity five divides by remaining slots including reservations", () => {
  const config = { ...remainingSlotsConfig, maxPositions: 5 };
  for (let active = 0; active < 5; active++) {
    const result = resolve(5.1, active, config);
    assert.equal(result.allocation_divisor, 5 - active);
    assert.equal(result.amount_sol, Math.floor((5 / (5 - active)) * 100) / 100);
  }
  assert.equal(resolve(5.1, 2, config, {}, 1).allocation_divisor, 3);
  assert.equal(resolve(5.1, 5, config).status, "blocked");
  assert.equal(resolve(5.1, 0, { ...config, maxPositions: 1 }).allocation_divisor, 1);
  assert.equal(resolve(5.1, 0, { ...config, maxPositions: 8 }).allocation_divisor, 8);
});

test("invalid configuration blocks", () => {
  assert.equal(resolve(4, 1, { ...sizingConfig, maxPositions: 0 }).block_code, "sizing_config_invalid");
  assert.equal(resolve(4, 1, { ...sizingConfig, maxPositions: 4 }).block_code, "sizing_config_invalid");
  assert.equal(resolve(4, 1, { ...remainingSlotsConfig, maxPositions: 1.5 }).block_code, "sizing_config_invalid");
  assert.equal(resolve(4, 1, { ...remainingSlotsConfig, maxPositions: Infinity }).block_code, "sizing_config_invalid");
  assert.equal(resolve(4, 1, { ...remainingSlotsConfig, activePositionTierSizingEnabled: null }).block_code, "sizing_config_invalid");
});

test("obsolete fallback-only configuration does not control canonical sizing", () => {
  const result = resolve(4, 3, {
    ...sizingConfig,
    fallbackMaxDeployAmount: null,
    positionSizePct: null,
  });
  assert.equal(result.status, "active_position_tier_allocation");
  assert.equal(result.amount_sol, 0.97);
});

console.log(`\n${passed} deploy sizing tests passed`);
