import assert from "assert";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { buildPortfolioSnapshot, calculatePortfolioDelta, formatPortfolioReport, validatePortfolioSnapshot } from "../portfolio-report.js";

const wallet = "9F2tYxNgnTx1ewyXVykTZNZMRy9GUKUiPN3smu4WVHo2";
const balance = {
  wallet,
  sol: 4,
  sol_price: 80,
  total_usd: 328,
  tokens: [
    { symbol: "SOL", balance: 4, usd: 320 },
    { symbol: "USDC", balance: 8, usd: 8 },
  ],
};
const scan = {
  wallet,
  complete: true,
  partial: false,
  scan_complete: true,
  source_observed_at: "2026-07-29T16:54:59.000Z",
  total_positions: 1,
  positions: [{
    position: "Position111",
    total_value_true_usd: 70,
    unclaimed_fees_true_usd: 2,
    valuation_complete: true,
  }],
};

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (error) {
    console.error(`FAIL: ${name}\n  ${error.message}`);
    process.exitCode = 1;
  }
}

test("snapshot combines free balances, LP balances, and fees once", () => {
  const snapshot = buildPortfolioSnapshot(balance, scan, "2026-07-29T16:55:00.000Z");
  assert.equal(snapshot.free_wallet_usd, 328);
  assert.equal(snapshot.position_value_usd, 70);
  assert.equal(snapshot.unclaimed_fees_usd, 2);
  assert.equal(snapshot.used_value_usd, 72);
  assert.equal(snapshot.total_value_usd, 400);
  assert.equal(snapshot.free_sol_equivalent, 4.1);
  assert.equal(snapshot.used_sol_equivalent, 0.9);
  assert.equal(snapshot.total_sol_equivalent, 5);
  assert.equal(snapshot.open_positions, 1);
});

test("delta separates USD, SOL-equivalent, and SOL price movement", () => {
  const previous = buildPortfolioSnapshot(balance, { ...scan, source_observed_at: "2026-07-28T16:54:59.000Z" }, "2026-07-28T16:55:00.000Z");
  const current = {
    ...previous,
    captured_at: "2026-07-29T16:55:00.000Z",
    free_wallet_usd: 368,
    total_value_usd: 440,
    free_sol_equivalent: 3.68,
    used_sol_equivalent: 0.72,
    total_sol_equivalent: 4.4,
    sol_price_usd: 100,
  };
  const delta = calculatePortfolioDelta(current, previous);
  assert.equal(delta.usd.absolute, 40);
  assert.equal(delta.usd.percent, 10);
  assert.equal(delta.sol.absolute, -0.6);
  assert.equal(delta.sol.percent, -12);
  assert.equal(delta.sol_price.absolute, 20);
  assert.equal(delta.sol_price.percent, 25);
  assert.equal(delta.elapsed_ms, 86_400_000);
});

test("first run and wallet rotation do not create false comparisons", () => {
  const snapshot = buildPortfolioSnapshot(balance, scan, "2026-07-29T16:55:00.000Z");
  assert.equal(calculatePortfolioDelta(snapshot, null), null);
  assert.equal(calculatePortfolioDelta(snapshot, { ...snapshot, wallet: "another-wallet" }), null);
  assert.match(formatPortfolioReport(snapshot), /Baseline created/);
});

test("zero prior value leaves percent unavailable", () => {
  const current = buildPortfolioSnapshot(balance, scan, "2026-07-29T16:55:00.000Z");
  const previous = {
    ...current,
    captured_at: "2026-07-28T16:55:00.000Z",
    free_sol: 0,
    free_wallet_usd: 0,
    position_value_usd: 0,
    unclaimed_fees_usd: 0,
    used_value_usd: 0,
    total_value_usd: 0,
    free_sol_equivalent: 0,
    used_sol_equivalent: 0,
    total_sol_equivalent: 0,
    open_positions: 0,
  };
  const delta = calculatePortfolioDelta(current, previous);
  assert.equal(delta.usd.percent, null);
  assert.equal(delta.sol.percent, null);
  assert.equal(delta.sol_price.percent, 0);
});

test("invalid wallet and position data fail closed", () => {
  const capture = "2026-07-29T16:55:00.000Z";
  assert.throws(() => buildPortfolioSnapshot(balance, { ...scan, complete: false }, capture), /incomplete/);
  assert.throws(() => buildPortfolioSnapshot(balance, { ...scan, wallet: "other" }, capture), /does not match/);
  assert.throws(() => buildPortfolioSnapshot({ ...balance, tokens: [{ symbol: "SOL", balance: 4, usd: null }] }, scan, capture), /USD value/);
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    positions: [{ ...scan.positions[0], total_value_true_usd: null }],
  }, capture), /Position Position111 value/);
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    positions: [{ ...scan.positions[0], price_missing_raw: true }],
  }, capture), /missing a required token price/);
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    positions: [{ ...scan.positions[0], valuation_complete: false }],
  }, capture), /valuation is incomplete/);
  const { valuation_complete: _omitted, ...positionWithoutValuationEvidence } = scan.positions[0];
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    positions: [positionWithoutValuationEvidence],
  }, capture), /valuation is incomplete/);
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    total_positions: 2,
    positions: [scan.positions[0], { ...scan.positions[0] }],
  }, capture), /duplicate position identity/);
  assert.throws(() => buildPortfolioSnapshot(balance, {
    ...scan,
    source_observed_at: "2026-07-29T16:40:00.000Z",
  }, capture), /stale/);
});

test("persisted snapshots are validated before comparison", () => {
  const current = buildPortfolioSnapshot(balance, scan, "2026-07-29T16:55:00.000Z");
  assert.equal(validatePortfolioSnapshot({ ...current, total_value_usd: "not-a-number" }), null);
  assert.equal(validatePortfolioSnapshot({ ...current, schema_version: 99 }), null);
  assert.equal(validatePortfolioSnapshot({ ...current, total_value_usd: current.total_value_usd + 1 }), null);
  assert.equal(calculatePortfolioDelta(current, { ...current, total_value_usd: null }), null);
  assert.match(formatPortfolioReport(current, { ...current, total_value_usd: null }), /Baseline created/);
});

test("formatted report contains required valuation and comparison fields", () => {
  const previous = buildPortfolioSnapshot(balance, { ...scan, source_observed_at: "2026-07-28T16:54:59.000Z" }, "2026-07-28T16:55:00.000Z");
  const current = buildPortfolioSnapshot(balance, scan, "2026-07-29T16:55:00.000Z");
  const report = formatPortfolioReport(current, previous);
  for (const expected of ["Free wallet", "Liquid SOL", "LP balances", "Unclaimed fees", "Used in LP", "Estimated total", "Portfolio USD", "Portfolio SOL-eq", "SOL price", "0.00 USD", "Comparison period: 24.0h", "deposits and withdrawals"]) {
    assert.ok(report.includes(expected), `missing ${expected}`);
  }
});

test("cron and delivery persistence contracts are wired", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const indexSource = fs.readFileSync(path.join(root, "index.js"), "utf8");
  const stateSource = fs.readFileSync(path.join(root, "state.js"), "utf8");
  assert.match(indexSource, /cron\.schedule\(`55 23 \* \* \*`/);
  assert.match(indexSource, /timezone: "Asia\/Jakarta"/);
  assert.ok(indexSource.includes("portfolioReportTask"));
  assert.ok(indexSource.includes("stopCronJobs();\n  stopPolling();"));
  assert.ok(indexSource.indexOf("delivery?.ok !== true") < indexSource.indexOf("setPortfolioReportSnapshot(snapshot)"));
  assert.ok(stateSource.includes("_portfolioReportSnapshots"));
  assert.ok(stateSource.includes("save(state)"));
});

console.log(`\n${passed} portfolio report tests passed`);
