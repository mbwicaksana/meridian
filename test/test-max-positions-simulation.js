import assert from "node:assert/strict";
import { simulateCapacity, simulateEqualAllocation } from "../scripts/simulate-max-positions.js";

const rows = [
  { position: "a", pair: "A", start: 0, end: 10, pnlUsd: 10, pnlPct: 10 },
  { position: "b", pair: "B", start: 1, end: 10, pnlUsd: 5, pnlPct: 5 },
  { position: "c", pair: "C", start: 2, end: 10, pnlUsd: -5, pnlPct: -5 },
  { position: "d", pair: "D", start: 3, end: 10, pnlUsd: 20, pnlPct: 20 },
  { position: "e", pair: "E", start: 10, end: 20, pnlUsd: 1, pnlPct: 1 },
];

const cap3 = simulateCapacity(rows, 3);
const cap4 = simulateCapacity(rows, 4);
const cap2 = simulateCapacity(rows, 2);
assert.equal(cap2.accepted.trades, 3);
assert.equal(cap2.skipped.trades, 2);
assert.equal(cap3.accepted.trades, 4);
assert.equal(cap3.skipped.trades, 1);
assert.equal(cap3.skippedRows[0].position, "d");
assert.equal(cap4.accepted.trades, 5);
assert.equal(cap4.accepted.total_pnl_usd, 31);
assert.equal(cap3.accepted.total_pnl_usd, 11);

const alloc3 = simulateEqualAllocation(rows, 3, 1000);
const alloc4 = simulateEqualAllocation(rows, 4, 1000);
const alloc2 = simulateEqualAllocation(rows, 2, 1000);
assert.equal(alloc2.accepted_trades, 3);
assert.equal(alloc2.skipped_trades, 2);
assert.equal(alloc3.accepted_trades, 4);
assert.equal(alloc4.accepted_trades, 5);
assert.ok(alloc4.final_capital_usd > alloc3.final_capital_usd);
assert.equal(alloc3.skipped_trades, 1);
assert.ok(alloc3.largest_simulated_loss_usd < 0);
assert.ok(alloc3.max_realized_drawdown_pct > 0);

const outOfOrderCloses = [
  { position: "late", pair: "LATE", start: 0, end: 20, pnlUsd: -10, pnlPct: -10 },
  { position: "early", pair: "EARLY", start: 1, end: 10, pnlUsd: 10, pnlPct: 10 },
];
const chronological = simulateEqualAllocation(outOfOrderCloses, 3, 1000);
assert.equal(chronological.acceptedRows[0].position, "late");
assert.equal(chronological.acceptedRows[1].position, "early");
assert.ok(chronological.max_realized_drawdown_usd > 0, "drawdown must use close-time order, not deploy order");

console.log("max-position simulation tests passed");
